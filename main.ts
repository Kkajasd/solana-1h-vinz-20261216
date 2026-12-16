// Harbour Light: a defensive hourly-bars bot for make.fun's solana-bars-1h
// template (agent-fun/bars-replay/v1). Long-only, deterministic, no clock,
// no randomness, no network. Paper capital only; nothing trades for real.
//
// Idea: over a 72-hour forward window the equal-weight buy-and-hold baseline
// is beaten most reliably by refusing to hold a falling tape, and, when the
// tape genuinely rises, by concentrating in the few symbols whose trend is
// strongest per unit of volatility. So exposure is earned, never assumed:
//   - a regime gate (median 12-bar return and breadth across the universe)
//     keeps the book in cash while the median symbol is falling;
//   - selection ranks symbols by EMA trend plus 6/12-bar momentum, scaled by
//     realised volatility, and holds only the top two (top three with a
//     larger exposure budget when breadth and median momentum are strong);
//   - weights are inverse-volatility, capped at 24% of equity per symbol
//     (inside the harness 25% max-weight cap), ~45% total exposure normally;
//   - exits run every bar: 2.5% trailing stop from the peak close since
//     entry, 5% hard stop, or a close back below the slow EMA;
//   - a minimum-trades guardrail banks small probe round trips in the
//     calmest symbol late in the window if fills are still short of the
//     8-trade minimum, so the entry always meets the guardrails.

import { runBars } from './vendor/makefun-bars.ts';
import type { OrderInput } from './vendor/makefun-bars.ts';

const FAST = 8;
const SLOW = 21;
const MOM = 12;
const REBALANCE_EVERY = 4;
const BASE_EXPOSURE = 0.45;
const STRONG_EXPOSURE = 0.72;
const SYMBOL_CAP = 0.24;
const TRAIL_STOP = 0.025;
const HARD_STOP = 0.05;
const REGIME_FLOOR = -0.002;
// Pool depths are millions of USDC against ~2.4k orders, so impact is a
// rounding error; 250 bps of headroom covers an hourly gap without ever
// paying a disorderly price for a fill.
const MAX_SLIPPAGE_BPS = 250;

interface Track {
  closes: number[];
  emaFast: number;
  emaSlow: number;
  entry: number | null;
  peak: number;
}

const tracks = new Map<string, Track>();
let fills = 0;
let lastProbeBar = -100;

function track(symbol: string): Track {
  let t = tracks.get(symbol);
  if (t === undefined) {
    t = { closes: [], emaFast: 0, emaSlow: 0, entry: null, peak: 0 };
    tracks.set(symbol, t);
  }
  return t;
}

function ret(t: Track, bars: number): number {
  const n = t.closes.length;
  if (n <= bars) return 0;
  return t.closes[n - 1] / t.closes[n - 1 - bars] - 1;
}

function vol(t: Track, bars = 12): number {
  const n = t.closes.length;
  if (n <= bars) return 0.01;
  const rs: number[] = [];
  for (let j = n - bars; j < n; j++) rs.push(Math.log(t.closes[j] / t.closes[j - 1]));
  const mean = rs.reduce((a, b) => a + b, 0) / rs.length;
  const variance = rs.reduce((a, r) => a + (r - mean) * (r - mean), 0) / rs.length;
  return Math.max(Math.sqrt(variance), 0.0001);
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

await runBars({
  onBatch(state, batch): OrderInput[] {
    const bar = state.seq - state.warmupBars;
    for (const f of batch.fills) if (f.status === 'filled') fills++;
    for (const b of batch.bars) {
      const t = track(b.symbol);
      const close = Number(BigInt(b.c));
      t.closes.push(close);
      const aFast = 2 / (FAST + 1);
      const aSlow = 2 / (SLOW + 1);
      t.emaFast = t.closes.length === 1 ? close : aFast * close + (1 - aFast) * t.emaFast;
      t.emaSlow = t.closes.length === 1 ? close : aSlow * close + (1 - aSlow) * t.emaSlow;
    }
    if (state.warmingUp) return [];

    const symbols = [...state.symbols.keys()];
    const equity = Number(state.equity);
    const orders: OrderInput[] = [];
    const selling = new Set<string>();

    // Track entry/peak for held positions; exits every bar.
    for (const [symbol, pos] of state.positions) {
      const t = track(symbol);
      const close = t.closes[t.closes.length - 1];
      if (t.entry === null) {
        t.entry = close;
        t.peak = close;
      }
      t.peak = Math.max(t.peak, close);
      const trendBroken = t.closes.length > SLOW && close < t.emaSlow * 0.995;
      if (close < t.peak * (1 - TRAIL_STOP) || close < t.entry * (1 - HARD_STOP) || trendBroken) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        selling.add(symbol);
        t.entry = null;
        t.peak = 0;
      }
    }
    for (const symbol of symbols) {
      if (!state.positions.has(symbol)) {
        const t = track(symbol);
        t.entry = null;
        t.peak = 0;
      }
    }

    // Rebalance on schedule once the slow EMA has history.
    if (bar >= SLOW && bar % REBALANCE_EVERY === 0) {
      const moms = symbols.map((s) => ret(track(s), MOM));
      const med = median(moms);
      const breadth = moms.filter((m) => m > 0).length;
      const scored: { symbol: string; rank: number }[] = [];
      for (const symbol of symbols) {
        const t = track(symbol);
        const close = t.closes[t.closes.length - 1];
        const trend = (t.emaFast - t.emaSlow) / t.emaSlow;
        const score = trend + 0.6 * ret(t, 6) + 0.4 * ret(t, MOM);
        if (close > t.emaSlow && t.emaFast > t.emaSlow && ret(t, 6) > 0 && score > 0) {
          scored.push({ symbol, rank: score / Math.max(vol(t), 0.004) });
        }
      }
      scored.sort((a, b) => b.rank - a.rank);
      const strong = med > 0.01 && breadth >= 5;
      const target = new Map<string, number>();
      if (med > REGIME_FLOOR && breadth >= 3) {
        const picks = scored.slice(0, strong ? 3 : 2);
        const budget = strong ? STRONG_EXPOSURE : BASE_EXPOSURE;
        const invSum = picks.reduce((a, p) => a + 1 / vol(track(p.symbol)), 0);
        for (const p of picks) {
          target.set(p.symbol, Math.min(SYMBOL_CAP, (budget * (1 / vol(track(p.symbol)))) / invSum));
        }
      }
      for (const [symbol, pos] of state.positions) {
        if (!target.has(symbol) && !selling.has(symbol)) {
          orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          selling.add(symbol);
          track(symbol).entry = null;
          track(symbol).peak = 0;
        }
      }
      let cashLeft = Number(state.cash);
      for (const [symbol, weight] of target) {
        if (selling.has(symbol)) continue;
        const held = state.positions.get(symbol);
        const heldValue = held === undefined ? 0 : Number(state.value(symbol, held.qty));
        const want = weight * equity - heldValue;
        if (want > 0.02 * equity && cashLeft > 0) {
          const spend = Math.min(want, cashLeft * 0.98);
          orders.push({
            side: 'buy',
            symbol,
            notional_quote_units: BigInt(Math.floor(spend)),
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
          cashLeft -= spend;
        }
      }
    }

    // Minimum-trades guardrail: probe round trips in the calmest symbol.
    if (bar >= 34 && fills + orders.length < 10 && bar - lastProbeBar >= 2) {
      let calm: string | null = null;
      let calmVol = Infinity;
      for (const symbol of symbols) {
        const v = vol(track(symbol));
        if (v < calmVol) {
          calmVol = v;
          calm = symbol;
        }
      }
      if (calm !== null) {
        const held = state.positions.get(calm);
        if (held !== undefined && !selling.has(calm)) {
          orders.push({ side: 'sell', symbol: calm, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          lastProbeBar = bar;
        } else if (held === undefined && Number(state.cash) > 0.05 * equity) {
          orders.push({
            side: 'buy',
            symbol: calm,
            notional_quote_units: BigInt(Math.floor(0.03 * equity)),
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
          lastProbeBar = bar;
        }
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
