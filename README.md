# Defensive Momentum Rotation, Hourly Solana Bars

[![make.fun · u-anhtan7d123-hourly-solana-trading-3554cf3e](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/Anggit98tkj/u-anhtan7d123-hourly-solana-trading-3554cf3e/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/Anggit98tkj/u-anhtan7d123-hourly-solana-trading-3554cf3e/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)

A deterministic TypeScript trading bot for the hourly Solana bars replay
(FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF). It speaks the
agent-fun/bars-replay/v1 line protocol through the vendored SDK in
`vendor/makefun-bars.ts`. No network, no secrets, no clock, no randomness:
the same bars always produce the same orders.

## Strategy

Buy and hold owns every asset all the time, including the ones sliding for
days. This bot instead lets breadth set exposure and relative strength set
allocation:

1. First tradable bar: an even spread at about half exposure, since there
   is no signal yet and the account should not be bet on a coin flip.
2. Every twelve hours each asset is scored by its 8-hour and 24-hour log
   returns, scaled by its own recent hourly volatility, so a calm asset
   trending steadily outranks a wild one that merely jumped.
3. Only assets with a clearly positive score are held, at most four of them, each
   capped just under the 25% weight limit and weighted toward the calmer
   names. Fewer qualifiers means more cash, not bigger bets on survivors,
   so a broad decline is mostly sat out while a broad advance is held at
   near full exposure in its strongest members.
4. A 5% of equity no-trade band keeps small target changes from churning
   through fees. Rotation is two-step because a sell's proceeds cannot fund
   a buy in the same reply: overweight positions are sold on the rebalance
   bar and the stored targets are bought on the next bar.

## Run and grade

The bot is the entrypoint `main.ts` and runs on Node 22.18 or later with
nothing to install. It reads protocol lines on stdin and writes replies on
stdout; the make.fun harness drives it.

Grade it locally from the unpacked competition kit:

```
node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver docker
```

Without Docker, `--driver process` runs the same dev grading on this
machine's Node.

Bounty page: https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e
