# Harbour Light

[![make.fun](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397.svg)](https://make.fun/c/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)
[![rank](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/Kkajasd/solana-1h-vinz-20261216/rank.svg)](https://make.fun/c/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)
[![reward](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/Kkajasd/solana-1h-vinz-20261216/reward.svg)](https://make.fun/c/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)

A deterministic, long-only trading bot for make.fun's `solana-bars-1h`
template (`agent-fun/bars-replay/v1`): 10,000 USDC paper capital, seven
Solana hourly-bar symbols, ranked by net PnL over a 72-hour forward window,
with a placement only for beating the equal-weight buy-and-hold baseline.
Nothing is traded for real.

## Strategy

Exposure is earned, never assumed. In a falling window cash beats
buy-and-hold by construction; in a rising window only concentrated exposure
to the strongest symbols beats an equal-weight hold. So:

- **Regime gate**: the median 12-bar return across the universe must be
  above −0.2% with at least 3 of 7 symbols rising, otherwise the target
  portfolio is empty — cash is the position.
- **Selection** (every 4 bars): symbols above their slow EMA (21) with the
  fast EMA (8) above it and positive 6-bar momentum, ranked by trend plus
  6/12-bar momentum per unit of realised volatility; hold the top 2, or
  top 3 with a larger budget when breadth and median momentum are strong.
- **Sizing**: inverse-volatility weights capped at 24% of equity each,
  about 45% total exposure normally, up to 72% in a strong tape.
- **Exits every bar**: 2.5% trailing stop from the peak close since entry,
  5% hard stop, or a close back below the slow EMA.
- **Minimum-trades guardrail**: if fills are still short after bar 34,
  small 3%-of-equity probe round trips in the calmest symbol bank the
  8-trade minimum.

Deterministic: no clock, no randomness, no network, no environment reads.
`vendor/makefun-bars.ts` is the kit SDK shim, vendored as the kit directs.
