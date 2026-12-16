# Patient Momentum, Hard Exits — Pump.fun 6H Paper Sprint

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/nguyenhuong74/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/nguyenhuong74/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` harness
(`pumpfun-forward-6h`, ranked by net PnL). Paper money only — no real funds,
no network, no secrets, no clock, no randomness.

## Strategy

Most fresh pump.fun coins die; a minority trend for tens of minutes. This bot
therefore never buys a launch. It waits for evidence, then acts by rule:

- **Entry** — a coin must have real depth (real SOL reserve between 3 and
  40 SOL, so the harness's 1%-of-reserve order cap allows a meaningful
  stake), at least 25 trades and 12 distinct buyers, a +8% to +120% move over
  roughly five minutes (a trend, not a vertical blow-off), buy-side flow of at
  least 62% of recent volume, and no deep pullback from its peak. Candidates
  touched in the same slot are ranked by a bounded score (momentum, flow,
  depth, buyer breadth) and the best fill the free position slots.
- **Sizing** — near the per-order size cap, capped at 0.50 SOL per position
  and floored at 0.03 SOL, so fixed transaction fees stay small relative to
  the stake. At most the harness's open-position cap, one round trip per coin.
- **Exits** — sell everything on any of: +35% take profit; a trailing stop
  (armed at +18%, fires 14% below the peak since entry); a −18% hard stop;
  a flow reversal (recent volume mostly sells and price well off its peak);
  the curve nearing completion (≥78 SOL real reserve, sell into strength);
  or a time stop (~30 minutes if not meaningfully in profit, ~60 minutes
  regardless) so slots keep recycling toward the 20-coin guardrail.
- **Pace guard** — if entries lag the elapsed window, the entry filters relax
  gradually so the bot still trades a healthy number of distinct coins
  instead of sitting in cash.
- **Retries** — a rejected or failed buy does not burn the coin; it may be
  retried after a cooldown. Exits use wide slippage tolerance because
  certainty of leaving matters more than the last percent.

## How to run

The grader runs the entrypoint directly (Node 22.18+ strips the types):

```sh
node main.ts
```

It speaks the `agent-fun/replay/v2` protocol on stdin/stdout via the vendored
SDK shim in `vendor/makefun-bot.ts` (the kit's `sdk/ts/makefun-bot.ts`,
unmodified): it reads the `hello` message, then one `batch` per slot, and
replies with that slot's `orders`.

To grade it locally against the competition kit (from the kit directory):

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver process --worktree
```

## Layout

- `main.ts` — the strategy (original code, no dependencies).
- `vendor/makefun-bot.ts` — the kit's bot shim, vendored unmodified.
- `.makefun/owner.json` — the payout wallet claim file.
- `LICENSE` — MIT.
