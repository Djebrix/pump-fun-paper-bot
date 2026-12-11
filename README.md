# Pump.fun Paper Bot — Burst-Rider

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/Djebrix/pump-fun-paper-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/Djebrix/pump-fun-paper-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

A deterministic paper-trading bot for the [Pump.fun 6h Paper Sprint: Free Entry Trading Bot Arena](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81). Paper money only — no real funds, no leverage, no shorts.

## Strategy: Burst-Rider

The bot rides early buy bursts on fresh pump.fun bonding curves over a 6-hour forward window, then exits on a fixed plan:

- **Entry — the burst.** A coin qualifies 10–900 slots after creation when its last 40 slots show ≥6 buys from ≥4 distinct wallets, ≥0.4 SOL of buys, a buy share ≥65%, buy flow accelerating into the last 15 slots, and a price 5–80% above launch while sitting within 8% of its 40-slot high. Conviction blends buy share, inflow size, price rise and buyer breadth; stake is 0.03–0.20 SOL, capped by the 1%-of-real-reserve buy cap and free cash. At most 2 entries per coin, 300-slot cooldown after an exit.
- **Exits — the plan.** Half sold at +45% vs cost; everything sold on a −28% stop loss, a trailing stop (arms at +60%, sells on −25% off peak), a dump signal (sell flow ≥2× buy flow while price is ≥10% off its high), or a time exit (1500 slots held, under +10%).
- **Rotation — scouts.** To bank round trips on ≥20 distinct coins, the bot takes small 0.02 SOL scout positions (max 2 open) on the highest-buy-flow coins under relaxed filters whenever breadth is short and no burst entry fired — same exit plan, shorter 400-slot time limit.

## Robustness

- Stdlib + Node builtins only; the replay-protocol shim (`vendor/makefun-bot.ts`) is vendored byte-identical from the competition kit.
- Fully deterministic: no clock, no environment, no randomness — the same input produces the same replies byte for byte.
- A malformed line or batch can never kill the run: it is skipped and the bot still answers every readable batch with a valid reply (possibly empty). Replies stay under the 64 KiB limit and the per-batch order cap.

## Run

```sh
node main.ts   # speaks agent-fun/replay/v2 on stdin/stdout (Node 22+)
```

Entry point: `main.ts` at the repository root.
