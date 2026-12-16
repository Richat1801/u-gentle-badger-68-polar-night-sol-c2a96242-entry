// Polar Night SOL Hourly Sprint entry: a trend-gated, low-turnover rotation bot
// for the agent-fun/bars-replay/v1 hello/batch/orders protocol.
//
// Why this shape (the final window is 3 unseen UTC days = 72 hourly bars, the
// prize needs Net PnL above the equal-weight buy-and-hold baseline, guardrails
// are >= 8 trades and max drawdown <= 25%):
//
//   1. Start 75% invested, equal weight across every priced symbol on the
//      first tradable bar. Buy-and-hold is 100% in from bar 0, so sitting in
//      cash for a day forfeits a bull window outright; going 100% in forfeits
//      nothing in a bull but eats a first-day crash in full. 75% is the hedge
//      between those two failure modes, and the first check tops it up or
//      cuts it once 12 bars of evidence exist.
//   2. Every 12 bars, set a target portfolio:
//        - Exposure from the basket trend: sig = 0.6 * (mean 12-bar return)
//          + 0.4 * (mean 24-bar return) across the universe. sig >= 0 keeps
//          98% invested; mild downtrend 70%; clear downtrend 42%; steep
//          downtrend 25%. This is the main edge over buy-and-hold in bear and
//          inverted-V windows: stop holding the whole basket into a slide.
//        - Holdings: the top 4 symbols by raw momentum
//          (0.4 * 12-bar return + 0.6 * 24-bar return), rank-tilted
//          1.25 / 1.10 / 0.95 / 0.80 and capped at 24.5% each (under the
//          2500 bps weight cap). Raw, not vol-adjusted, momentum keeps the
//          high-beta names in play when the trend is up, which is what
//          beating an equal-weight basket in a bull window requires.
//        - Drawdown guard: equity 12% under its peak caps exposure at 35%,
//          18% under caps it at 15%, keeping the 25% guardrail out of reach
//          even if the trend signal lags a crash.
//   3. Turnover control: a check only trades when the target differs from
//      the current book by at least 12% of equity in total (L1), and each
//      individual order must move at least 5% of equity. At 10 bps fee +
//      5 bps slippage + pool impact per side, churn is a real cost; the
//      12-bar cadence plus these bands keep a 72-bar window to a handful
//      of rebalances. Sells go out on the check bar, buys on the next bar
//      (a sell's proceeds never fund a same-reply buy in this protocol).
//
// Deterministic: decisions read only bar closes, positions, cash and equity
// from the batch stream. No clock, no randomness, no network, no environment.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const INIT_EXPOSURE = 0.75;
const FULL_EXPOSURE = 0.98;
const CHECK_EVERY = 12;
const TOP_N = 4;
const RANK_TILT = [1.25, 1.1, 0.95, 0.8];
const WEIGHT_CAP = 0.245;
const MIN_MOVE_L1 = 0.12;
const MIN_ORDER_FRAC = 0.05;
const MAX_SLIPPAGE_BPS = 600;

/** Latest close per symbol as of each batch seq (null before its first bar). */
const history = new Map<string, (number | null)[]>();
/** Target weights chosen on a check bar whose sells are in flight; buys next bar. */
let pendingBuys: Map<string, number> | null = null;
let peakEquity = 0;
let started = false;
/** Orders the market actually filled, counted from each batch's fills. */
let filledTrades = 0;

/** Trailing return of a symbol over up to `lookback` bars ending at seq. */
function trailingReturn(symbol: string, seq: number, lookback: number): number {
  const closes = history.get(symbol);
  if (!closes) return 0;
  const now = closes[seq];
  if (now === null || now === undefined || now <= 0) return 0;
  for (let back = Math.min(lookback, seq); back >= 1; back--) {
    const then = closes[seq - back];
    if (then !== null && then !== undefined && then > 0) return now / then - 1;
  }
  return 0;
}

function meanReturn(state: BarsState, seq: number, lookback: number): number {
  let sum = 0;
  let count = 0;
  for (const { symbol } of state.hello.symbols) {
    if (state.close(symbol) === null) continue;
    sum += trailingReturn(symbol, seq, lookback);
    count++;
  }
  return count === 0 ? 0 : sum / count;
}

/** Target weight per symbol (sums to the chosen exposure) for a check bar. */
function targetWeights(state: BarsState, seq: number): Map<string, number> {
  const sig = 0.6 * meanReturn(state, seq, 12) + 0.4 * meanReturn(state, seq, 24);
  let exposure = FULL_EXPOSURE;
  if (sig < -0.04) exposure = 0.25;
  else if (sig < -0.015) exposure = 0.42;
  else if (sig < 0) exposure = 0.7;

  const equity = Number(state.equity);
  if (peakEquity > 0 && equity > 0) {
    const drawdown = 1 - equity / peakEquity;
    if (drawdown > 0.18) exposure = Math.min(exposure, 0.15);
    else if (drawdown > 0.12) exposure = Math.min(exposure, 0.35);
  }

  const scored = state.hello.symbols
    .map(({ symbol }) => ({
      symbol,
      score: 0.4 * trailingReturn(symbol, seq, 12) + 0.6 * trailingReturn(symbol, seq, 24),
      priced: state.close(symbol) !== null,
    }))
    .filter((x) => x.priced)
    .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));

  const picks = scored.slice(0, Math.min(TOP_N, state.hello.caps.max_open_positions));
  const tiltTotal = picks.reduce((sum, _p, i) => sum + (RANK_TILT[i] ?? 0.8), 0);
  const weights = new Map<string, number>();
  picks.forEach((pick, i) => {
    weights.set(pick.symbol, Math.min(WEIGHT_CAP, (exposure * (RANK_TILT[i] ?? 0.8)) / tiltTotal));
  });
  // Redistribute whatever the per-symbol cap clipped to picks with room left.
  for (let pass = 0; pass < 3; pass++) {
    const placed = [...weights.values()].reduce((a, b) => a + b, 0);
    const excess = exposure - placed;
    if (excess < 0.005) break;
    const room = picks.map((p) => p.symbol).filter((s) => (weights.get(s) ?? 0) < WEIGHT_CAP - 0.001);
    if (room.length === 0) break;
    for (const symbol of room) {
      weights.set(symbol, Math.min(WEIGHT_CAP, (weights.get(symbol) ?? 0) + excess / room.length));
    }
  }
  return weights;
}

/** Current weight of a held symbol, as a fraction of equity. */
function currentWeight(state: BarsState, symbol: string): number {
  const held = state.positions.get(symbol);
  if (!held || state.equity === 0n) return 0;
  return Number(state.value(symbol, held.qty)) / Number(state.equity);
}

function buyOrders(state: BarsState, weights: Map<string, number>): OrderInput[] {
  const orders: OrderInput[] = [];
  const equity = Number(state.equity);
  let cashLeft = state.cash;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  for (const [symbol, weight] of weights) {
    const deficit = weight - currentWeight(state, symbol);
    if (deficit <= MIN_ORDER_FRAC) continue;
    let notional = BigInt(Math.floor(deficit * equity));
    const room = state.weightRoom(symbol);
    if (notional > room) notional = room;
    if (notional > cashLeft) notional = cashLeft;
    // Pool-impact brake: the modelled constant-product impact grows with
    // size against the pool depth. Normal depths make it a few bps at this
    // capital, but if a pool thins out, shrink the buy so the estimated
    // impact stays under ~30 bps rather than paying a fat tail for size.
    const impact = state.impactBps(symbol, notional);
    if (impact !== null && impact > 30n) {
      notional = (notional * 30n) / impact;
    }
    if (notional < minNotional) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
    cashLeft -= notional;
    if (orders.length >= state.hello.caps.max_orders_per_bar) break;
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const closes = history.get(symbol) ?? [];
      const close = state.close(symbol);
      closes[batch.seq] = close === null ? null : Number(close);
      history.set(symbol, closes);
    }
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;
    const equityNow = Number(state.equity);
    if (equityNow > peakEquity) peakEquity = equityNow;
    if (state.warmingUp) return [];

    const rel = batch.seq - state.warmupBars;

    if (pendingBuys !== null) {
      const weights = pendingBuys;
      pendingBuys = null;
      return buyOrders(state, weights);
    }

    if (!started) {
      const priced = state.hello.symbols.map((s) => s.symbol).filter((s) => state.close(s) !== null);
      if (priced.length === 0) return [];
      started = true;
      const slice = BigInt(Math.floor((INIT_EXPOSURE * Number(state.cash)) / priced.length));
      const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
      if (slice < minNotional) return [];
      return priced
        .slice(0, state.hello.caps.max_orders_per_bar)
        .map((symbol): OrderInput => ({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS }));
    }

    if (rel === 0 || rel % CHECK_EVERY !== 0) return [];

    const weights = targetWeights(state, batch.seq);
    let l1 = 0;
    for (const { symbol } of state.hello.symbols) {
      l1 += Math.abs((weights.get(symbol) ?? 0) - currentWeight(state, symbol));
    }
    if (l1 < MIN_MOVE_L1) {
      // Guardrail insurance: the minimum is 8 trades. The initial 7 buys plus
      // any rebalance normally clear it easily, but a dead-flat window could
      // in principle never trigger a check trade. Late in the window, force
      // one honest rotation (trim the weakest held name toward target) so
      // the count clears with margin instead of relying on flattening fills.
      if (rel >= 60 && filledTrades < 10 && state.positions.size >= 2) {
        let weakest: string | null = null;
        let weakestScore = Infinity;
        for (const symbol of state.positions.keys()) {
          const score = trailingReturn(symbol, batch.seq, 24);
          if (score < weakestScore) {
            weakestScore = score;
            weakest = symbol;
          }
        }
        if (weakest !== null) {
          const held = state.positions.get(weakest)!;
          pendingBuys = weights;
          return [{ side: 'sell', symbol: weakest, qty: held.qty / 2n, max_slippage_bps: MAX_SLIPPAGE_BPS }];
        }
      }
      return [];
    }

    const sells: OrderInput[] = [];
    for (const [symbol, held] of state.positions) {
      const excess = currentWeight(state, symbol) - (weights.get(symbol) ?? 0);
      if (excess <= MIN_ORDER_FRAC) continue;
      const current = currentWeight(state, symbol);
      const fraction = Math.min(1, excess / current);
      const qty = (held.qty * BigInt(Math.floor(fraction * 1_000_000))) / 1_000_000n;
      if (qty > 0n) sells.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      if (sells.length >= state.hello.caps.max_orders_per_bar) break;
    }
    if (sells.length > 0) {
      pendingBuys = weights;
      return sells;
    }
    return buyOrders(state, weights);
  },
});
