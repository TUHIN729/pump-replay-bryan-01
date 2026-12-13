# Lantern Sniper — Pump.fun 6h Free Paper Replay bot

[![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/TUHIN729/pump-replay-bryan-01/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/TUHIN729/pump-replay-bryan-01/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

A deterministic paper-trading bot for make.fun's `pumpfun-replay/v2` harness
(`agent-fun/replay/v2`): 10 SOL of paper money, at most 5 open positions, each
buy capped by the harness at 1% of a coin's real SOL reserve, ranked by net
PnL on a forward 6-hour pump.fun replay. Paper money only; no real funds.

## Strategy

Most pump.fun launches die. A minority catch a clean, broad-based bid in
their first minutes — and that bid is visible in the replay tape itself.
Lantern Sniper only buys when it is already there:

- **Clean-launch filter.** The coin is 15s–40min old, the creator has never
  sold, real reserve is 2–62 SOL (enough depth to exit, not yet crowded near
  completion), and the price is no more than 2.7x its first print and within
  12% of its peak — momentum, not a dump and not a chase.
- **Flow confirmation.** Over the last 45 seconds: at least 8 trades, at
  least 5 distinct buyers, buy flow of at least max(0.7 SOL, 10% of real
  reserve), buys at least 2.2x sells, no single wallet above 45% of buy flow
  (anti-bundle), and price up at least 3% over the window.
- **Sizing.** The full harness cap (98% of 1% of real reserve, at most
  0.62 SOL): the cap itself keeps every position small against the bankroll,
  so drawdown stays tiny while winners still count.
- **Fast exits.** Take-profit at +45% estimated (fees in cost), a trailing
  stop that arms at +14% and fires 8% below the best mark, a hard stop at
  −9%, a momentum-death exit when 30s sell flow exceeds 2.5x buy flow, and a
  450s time stop. Sell slippage tolerance is wide so exits fill; buy
  slippage is capped so a spike during the 2-slot latency rejects instead of
  chasing. At most 2 entries per coin, with a 240s cooldown after an exit.

Everything is deterministic: no wall clock, no network, no randomness — only
batch events, marks, fills, and their slot/timestamp fields. The protocol
handling (hello/batch/done, orders, pending-order tracking) is implemented
from scratch in `main.ts`; there are no dependencies.

## Run it

Node 22.18+ runs the TypeScript directly:

```sh
node main.ts   # speaks agent-fun/replay/v2 JSON lines on stdin/stdout
```

Grade it locally with the competition kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver docker
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver docker --stress 20
```

## Backtest (dev window, local grade)

- Net PnL: **+0.432 SOL** on 10 SOL paper (return +4.32%)
- 106 fills, 53 round trips over 48 coins, win rate 49.1%
- Max drawdown: 1.26%
- Fees paid: 0.162 SOL curve + 0.011 SOL tx; net PnL at 2x fees: +0.256 SOL
- Top 3 coins made 38% of gains; without them net PnL is still +0.12 SOL
- Guardrails met: 48 coins with a ≥0.01 SOL round trip (≥20 required),
  drawdown well under 50%
- Stress (20 block-rebuilt copies of the dev window): median −0.07 SOL,
  p10 −0.36, p90 +0.10; 15 of 20 copies lost money and the dev score sits
  above all 20 — so the dev number leans on this window's coins and should
  be read as an upper-end outcome, not a forecast. Stricter-entry and
  quicker-exit variants were also stress-tested; their medians were no
  better (−0.03 to −0.06 on 8 copies) with materially lower dev scores, so
  the shipped parameters are the ones above.

Parameters were tuned on the dev window in small, round steps and kept in
regions where neighbouring values also scored well, rather than at a sharp
optimum, to avoid overfitting one window's coins.
