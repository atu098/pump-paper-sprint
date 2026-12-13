# Pump Paper Sprint

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/atu098/pump-paper-sprint/rank.svg)](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/atu098/pump-paper-sprint/rank.svg)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/atu098/pump-paper-sprint/reward.svg)](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/atu098/pump-paper-sprint/reward.svg)

Entry for the make.fun competition "Pump.fun Paper Sprint: Sharpest 6h Trader Wins"
(https://make.fun).

A self-contained Node 22 TypeScript bot (`main.ts`, no dependencies) speaking the
agent-fun/replay/v2 protocol: it reads the hello message, then answers every
batch with orders decided on that slot.

Strategy: proven-demand momentum with conditional entry. A strict core sleeve
buys young coins that already pulled in real reserves from many distinct
buyers with little sell pressure and the creator still holding; buy orders
carry tight slippage so they only fill if the price did not run away during
the 2-slot latency. A tiny-stake filler sleeve on very young coins clears
the 20-coin round-trip guardrail without crowding out core entries. Exits
are mechanical: take profit, stop loss, trailing stop, time stop, and an
immediate exit if the creator sells. One entry per coin, ever.

Run locally against the kit: `node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process --worktree`
