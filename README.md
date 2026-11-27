# Pump.fun Bot Sprint — Mature-Momentum Scalper

[![make.fun](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)
[![rank](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/oliversmith74928-oss/pump-fun-bot-sprint-20261127/rank.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)
[![reward](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/oliversmith74928-oss/pump-fun-bot-sprint-20261127/reward.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)

A paper-trading bot for the [Pump.fun Bot Sprint](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed) (`agent-fun/replay/v2`). It trades paper SOL on a replay of pump.fun bonding-curve chain data and is ranked on net PnL.

## Strategy

Opening-tape scalper with rug filters, tuned on the kit's dev window with the
kit's own `grade-local`:

- **Entries only on fresh launches with an organic opening tape**: a small
  creator buy, no creator sell, more bought than sold by everyone else, at
  least 5 distinct buyers, net SOL flowing in, accelerating inflow, and the
  price not already run away from its create price.
- **Small stakes**: first buy 0.08 SOL, one 0.08 SOL add only while the pump
  confirms (price stepped up, flow still positive); at most 0.16 SOL per
  position, 5 positions open at once, 2 SOL total exposure.
- **Exits sell the whole position** on a stop loss, a trailing stop, a
  take-profit, a hold limit, the crowd leaving, the creator selling, or the
  curve going stale. Every exit nets off the 1.25% curve fee and the
  transaction fee.
- **Deterministic**: no clock, no randomness, no network — every decision
  comes from the event stream alone, so the two grading executions match
  byte for byte.

## Layout

- `main.ts` — entrypoint the grader runs (`node main.ts`).
- `strategy.ts` — the strategy.
- `vendor/makefun-bot.ts` — the kit's `sdk/ts/makefun-bot.ts` replay shim,
  copied byte for byte.

## Local grading

From inside the unpacked kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot /path/to/pump-fun-bot-sprint-20261127 --driver process
```

Dev-window result: net PnL −0.0085 SOL over 94 coins (94 round trips, 20.2%
win rate, 1.1% max drawdown, guardrails met). The 90% interval
(−0.20 .. +0.19 SOL) includes positive territory, so a kinder final window
can put it above holding cash.
