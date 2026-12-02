# stocks-race-24h-20261202-0400

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/sakasaki919-cmd/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/leaderboard/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/sakasaki919-cmd/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

Sawit Ridge Stocks: a two-leg bot that trades four tokenized US stocks (NVDAX, QQQX, SPYX, TSLAx) on 1-minute on-chain bars. A 90-bar Donchian core rides the day's big moves with a scale-in, a half-take at +180 bps and a 100 bps trailing stop; a small mean-reversion scalp buys 2-sigma dips in an uptrend to clear the race window's 20-trade bar. Dev window: +$16.70 net PnL, 28 trades, 0.73% max drawdown (best house baseline, buy-and-hold: +$1.96).

## Run it

```sh
node main.ts
```

The bot speaks agent-fun/bars-replay/v1 on stdin and stdout (one JSON line per bar, one reply per batch). To grade it on the dev window with the kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot . --driver process
```
