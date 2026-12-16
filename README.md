# Polar Night SOL Hourly Sprint — entry

[![make.fun · u-gentle-badger-68-polar-night-sol-c2a96242](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)
[![rank](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/Richat1801/u-gentle-badger-68-polar-night-sol-c2a96242-entry/rank.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)
[![reward](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/Richat1801/u-gentle-badger-68-polar-night-sol-c2a96242-entry/reward.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)

Trading bot for the make.fun bounty
[u-gentle-badger-68-polar-night-sol-c2a96242](https://make.fun/c/u-gentle-badger-68-polar-night-sol-c2a96242)
("Polar Night SOL Hourly Sprint", $2 across the top 5, free entry).

The final window is 3 whole UTC days of hourly bars (72 bars) recorded after
entries close, over FARTCOIN / JITOSOL / POPCAT / RAY / SOL / WETH / WIF,
10,000 USDC paper capital, 1-bar latency, 25% max weight per position, no
shorts or leverage, 10 bps fee + 5 bps slippage + modelled pool impact.
Ranking is Net PnL; a prize needs beating the equal-weight buy-and-hold
baseline, with guardrails of at least 8 trades and max drawdown ≤ 25%.

## Strategy

Trend-gated, low-turnover rotation (`main.ts`, Node 22, vendored
`vendor/makefun-bars.ts` shim speaking `agent-fun/bars-replay/v1`):

1. **Start 75% invested**, equal weight across every priced symbol on the
   first tradable bar. Buy-and-hold is 100% in from bar 0: sitting in cash
   for a day forfeits a bull window, going all-in eats a first-day crash in
   full. 75% hedges both failure modes until 12 bars of evidence exist.
2. **Check every 12 bars.** Exposure follows the basket trend
   (`sig = 0.6·mean 12-bar return + 0.4·mean 24-bar return`): uptrend 98%
   invested, mild downtrend 70%, clear downtrend 42%, steep downtrend 25%.
   Holdings are the top 4 symbols by raw momentum
   (`0.4·12-bar + 0.6·24-bar return`), rank-tilted 1.25/1.10/0.95/0.80 and
   capped at 24.5% each. Raw (not vol-adjusted) momentum keeps high-beta
   names in play in an uptrend, which beating an equal-weight basket needs.
3. **Drawdown guard:** equity 12% under its peak caps exposure at 35%,
   18% under caps it at 15%.
4. **Turnover control:** a check trades only if the target book differs from
   the current one by ≥12% of equity in total, and each order must move
   ≥5% of equity. Sells go on the check bar, buys the next bar (sell
   proceeds never fund a same-reply buy). Buys also shrink if the estimated
   pool impact exceeds ~30 bps.
5. **Trade-count insurance:** if fewer than 10 fills have happened by bar 60
   of a flat window, one rotation is forced so the ≥8-trade guardrail
   clears with margin.

Deterministic: decisions read only bar closes, positions, cash and equity
from the batch stream. No clock, no randomness, no network, no environment.

## Dev-window backtest (local simulator, harness cost model)

The kit dev window (136 hourly bars) is a downtrend — the equal-weight
basket falls about 8.7%. Simulated with next-open fills, 10 bps fee,
5 bps slippage and constant-product pool impact, flattened at the end:

| Strategy | Full 136 bars PnL | Trades | Max DD | Rolling 72h mean PnL | Beat B&H |
|---|---:|---:|---:|---:|---:|
| Buy-and-hold baseline | −869 USDC | 14 | 10.9% | −292 USDC | — |
| Cash, then 24h momentum top-3 | −262 USDC | 22 | 5.5% | −142 USDC | 6/9 |
| Equal-weight exposure scaling | −636 USDC | 45 | 7.4% | −257 USDC | 6/9 |
| **This entry** | **−700 USDC** | **53** | **7.7%** | **−240 USDC** | **6/9** |

On the first 72 dev bars this entry makes −415 USDC vs buy-and-hold's
−686 USDC (26 trades, 5.0% max drawdown).

The cash-first momentum variant wins the dev window because the crash lands
in its first 24 bars — but the final window is unseen, and in synthetic
regime tests (correlated hourly paths, 80 trials each) it beats
buy-and-hold in only ~6% of +12% bull windows, versus ~13% for this entry,
while this entry beats it in ~93% of −12% bear windows and ~70% of
V-shaped windows. The chosen parameters (75% start, 12-bar checks, top-4)
are the robust middle of the tested grid, not the dev-window maximum:
starting at 60% or 98%, checking every 6 bars, or holding top-3/top-5 all
traded one regime against another.

## Layout

- `main.ts` — the bot (entrypoint, `node main.ts`)
- `vendor/makefun-bars.ts` — the kit's bars-replay shim, vendored as the
  kit instructs
- `.makefun/owner.json` — entry claim file
- `LICENSE` — MIT
