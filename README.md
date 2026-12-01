# 2-Sprint: 6-Hour Solana — Young-Mint Momentum Bot

![Competition](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)
![Rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/veneraxyz/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7-entry-v1/rank.svg)
![Reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/veneraxyz/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7-entry-v1/reward.svg)

Competition: [2-Sprint: 6-Hour Solana on make.fun](https://make.fun/competitions/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

## Strategy

Paper-trading bot for the pumpfun-replay/v2 harness (recorded pump.fun events, score = net PnL in SOL).

- **Young-mint momentum entries:** buys recently created mints whose recent tape shows net SOL inflow, several distinct buyers, a price rising toward its window high, and non-decelerating inflow — sized at most 1% of the mint's real SOL reserves, max 5 open positions, staged in tranches only while strength continues.
- **Fast exits:** stop-loss, take-profit, trailing stop from the peak mark, a momentum-stall exit when short-window flow turns negative, and a maximum hold — every position is sold whole.
- **Guardrails:** small pacing probe round trips keep the traded-mint count healthy; total exposure is capped so drawdown stays contained.

Runs as `node main.ts` on Node 22, stdlib only plus the vendored SDK shim in `vendor/makefun-bot.ts`.
