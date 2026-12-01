# Six-Hour Pump.fun Paper Trading Sprint

[![make.fun · u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/oliversmith74928-oss/pump-fun-paper-sprint-20261201/rank.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/leaderboard)
[![reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/oliversmith74928-oss/pump-fun-paper-sprint-20261201/reward.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

Entry for the make.fun bounty [Six-Hour Pump.fun Paper Trading Sprint](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05) ($2).

## The bot

`main.ts` (Node 22, no dependencies besides the vendored `vendor/makefun-bot.ts`
shim) is a dip-buy mean-reversion paper bot for pump.fun bonding curves. It
buys a sharp dip — 22–50% below the recent high, price under its EMA(21),
buyers still stepping in — in 0.15 SOL tranches, and sells the bounce on a
+15% take-profit, a −8% stop-loss, a stale-trade exit after 500 slots, or a
recovery back above the EMA. At most 5 open positions, 2 new entries per
batch. Fully deterministic: no clock, no environment, no randomness.

```sh
node main.ts  # the harness speaks agent-fun/replay/v2 on stdin/stdout
```

## How it works

Per mint the bot tracks trade ticks and an EMA(21) of the marginal price
(virtual SOL / virtual tokens). The `hello` handshake opens the run; each
`batch` carries one slot of events and the bot answers with the orders
decided on that slot.
