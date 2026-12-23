// Defensive momentum rotation for hourly Solana bars.
//
// Idea, in plain terms: buy and hold owns every asset all the time, including
// the ones sliding for days. This bot starts at about a third exposure spread evenly
// (it knows nothing on the first bar, so it should not bet the account), then
// every twelve hours it re-ranks the universe by recent trend strength scaled
// by each asset's own hourly volatility. Capital concentrates, up to the
// per-symbol weight cap, in the strongest few assets whose short and medium
// trends are both pointing up; when few assets qualify, most of the account
// sits in cash instead of riding a broad decline. Breadth therefore sets
// exposure and relative strength sets allocation.
//
// Details that matter under this harness:
//  - Orders decided on bar k fill at bar k+1's open, and a sell's proceeds
//    never fund a buy in the same reply. Rotation is two-step: overweight
//    positions are sold on the rebalance bar, and the stored target weights
//    are bought on the next bar with the freed cash.
//  - A no-trade band (5% of equity) keeps small target changes from
//    churning through the 10 bps fee plus modelled slippage every cycle.
//  - Everything is a pure function of bars seen so far: no clock, no random
//    numbers, no network, no environment. Two runs agree byte for byte.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 12; // bars between ranking decisions
const FIRST_RANK_BARS = 9; // closes needed before the first ranking
const MAX_HOLDINGS = 4; // strongest assets held at full breadth
const WEIGHT_CAP = 0.24; // just under the 25% cap, leaving drift room
const INITIAL_EXPOSURE = 0.35; // even spread on bar one, before any signal
const BAND = 0.05; // ignore target changes smaller than this share of equity
const SLIPPAGE_BPS = 500; // bound only; modelled cost is far below this

const closes = new Map<string, number[]>();
let started = false;
let pendingTargets: Map<string, number> | null = null;
let filledTrades = 0;

function logReturn(series: number[], barsAgo: number): number | null {
  if (series.length <= barsAgo) return null;
  const now = series[series.length - 1]!;
  const then = series[series.length - 1 - barsAgo]!;
  if (now <= 0 || then <= 0) return null;
  return Math.log(now / then);
}

function hourlyVol(series: number[]): number {
  const rets: number[] = [];
  for (let i = Math.max(1, series.length - 24); i < series.length; i++) {
    const prev = series[i - 1]!;
    const curr = series[i]!;
    // Guard against a zero, negative, or non-finite print: one bad bar must
    // not poison the volatility estimate (and every score) with NaN.
    if (!(prev > 0) || !(curr > 0)) continue;
    const ret = Math.log(curr / prev);
    if (Number.isFinite(ret)) rets.push(ret);
  }
  if (rets.length < 3) return 0.01;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length;
  return Math.max(Math.sqrt(variance), 0.003);
}

interface Ranked {
  symbol: string;
  score: number;
  vol: number;
  fast: number;
  slow: number;
}

// Trend strength per unit of the asset's own noise. The 8-hour leg reacts
// inside a 72-hour final window; the 24-hour leg stops one green stretch in a
// downtrend from pulling capital back in.
function rank(symbols: string[]): Ranked[] {
  const out: Ranked[] = [];
  for (const symbol of symbols) {
    const series = closes.get(symbol) ?? [];
    const fast = logReturn(series, 8);
    if (fast === null) continue;
    const slow = logReturn(series, 24) ?? fast * 2;
    const vol = hourlyVol(series);
    const score = (0.6 * fast + 0.4 * slow) / (vol * 6);
    out.push({ symbol, score, vol, fast, slow });
  }
  out.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  return out;
}

// Target weights as shares of equity. Only assets with a positive score are
// held; fewer qualifiers means lower total exposure, not bigger bets on the
// survivors. Within the qualifiers, calmer assets get more weight.
function targetWeights(symbols: string[]): Map<string, number> {
  const ranked = rank(symbols);
  // Both legs must point up: a strong fast leg alone can be a bounce inside
  // a falling day, and a strong slow leg alone can already be rolling over.
  const qualified = ranked
    .filter((r) => r.score > 0.3 && r.fast > 0 && r.slow > 0)
    .slice(0, MAX_HOLDINGS);
  const targets = new Map<string, number>(symbols.map((s) => [s, 0]));
  if (qualified.length === 0) return targets;
  const inverseVol = qualified.map((r) => 1 / r.vol);
  const totalInverse = inverseVol.reduce((a, b) => a + b, 0);
  qualified.forEach((r, i) => {
    const share = (inverseVol[i]! / totalInverse) * qualified.length;
    targets.set(r.symbol, Math.min(WEIGHT_CAP, WEIGHT_CAP * share));
  });
  return targets;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const series = closes.get(bar.symbol) ?? [];
      series.push(Number(BigInt(bar.c)));
      closes.set(bar.symbol, series);
    }
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;
    if (state.warmingUp) return [];

    const symbols = state.hello.symbols.map((s) => s.symbol).filter((s) => state.close(s) !== null);
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const equity = Number(state.equity);
    if (symbols.length === 0 || equity <= 0) return [];

    const valueOf = (symbol: string): number =>
      Number(state.value(symbol, state.positions.get(symbol)?.qty ?? 0n));

    // First tradable bar: even, half-size spread. Seven small buys also put
    // the account near the minimum-trades guardrail from the start.
    if (!started) {
      started = true;
      const slice = BigInt(Math.floor((equity * INITIAL_EXPOSURE) / symbols.length));
      if (slice < minNotional) return [];
      return symbols.map((symbol): OrderInput => ({
        side: 'buy',
        symbol,
        notional_quote_units: slice,
        max_slippage_bps: SLIPPAGE_BPS,
      }));
    }

    // Second step of a rotation: buy toward the stored targets with cash
    // freed by yesterday's sells.
    if (pendingTargets !== null) {
      const targets = pendingTargets;
      pendingTargets = null;
      const orders: OrderInput[] = [];
      let cashLeft = state.cash;
      for (const symbol of symbols) {
        const wanted = (targets.get(symbol) ?? 0) * equity - valueOf(symbol);
        if (wanted <= BAND * equity) continue;
        let spend = BigInt(Math.floor(wanted));
        const room = state.weightRoom(symbol);
        if (spend > room) spend = room;
        if (spend > cashLeft) spend = cashLeft;
        if (spend < minNotional) continue;
        cashLeft -= spend;
        orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: SLIPPAGE_BPS });
      }
      return orders;
    }

    const barsSeen = Math.min(...symbols.map((s) => (closes.get(s) ?? []).length));
    if (barsSeen < FIRST_RANK_BARS || state.seq % REBALANCE_EVERY !== 0) return [];

    const targets = targetWeights(symbols);

    // Guardrail insurance: if the market gave no signal worth trading and
    // the trade count is still short late in the window, take small even
    // positions rather than rank below every compliant entry.
    if (filledTrades < 8 && state.seq >= 48 && [...targets.values()].every((w) => w === 0)) {
      const slice = BigInt(Math.floor(equity * 0.02));
      if (slice >= minNotional && slice * BigInt(symbols.length) <= state.cash) {
        return symbols.map((symbol): OrderInput => ({
          side: 'buy',
          symbol,
          notional_quote_units: slice,
          max_slippage_bps: SLIPPAGE_BPS,
        }));
      }
      return [];
    }

    // First step: trim or exit anything above its target by more than the
    // band. Buys wait for the next bar so the proceeds can fund them.
    const sells: OrderInput[] = [];
    let needsBuys = false;
    for (const symbol of symbols) {
      const targetValue = (targets.get(symbol) ?? 0) * equity;
      const currentValue = valueOf(symbol);
      if (targetValue - currentValue > BAND * equity) needsBuys = true;
      const excess = currentValue - targetValue;
      if (excess <= BAND * equity) continue;
      const position = state.positions.get(symbol);
      if (!position || position.qty === 0n) continue;
      const close = state.close(symbol);
      if (close === null) continue;
      // Sell the whole position on a zero target; otherwise sell the excess
      // fraction, rounded down so the remainder stays at or above target.
      const qty =
        targetValue === 0
          ? position.qty
          : (position.qty * BigInt(Math.floor(excess))) / BigInt(Math.max(1, Math.floor(currentValue)));
      if (qty === 0n) continue;
      if (targetValue !== 0 && Number(state.value(symbol, qty)) < Number(minNotional)) continue;
      sells.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
    }
    if (needsBuys) pendingTargets = targets;
    if (sells.length > 0) return sells;
    if (needsBuys) {
      // Nothing to sell, so the buys can happen on this bar directly.
      pendingTargets = targets;
      const orders: OrderInput[] = [];
      let cashLeft = state.cash;
      for (const symbol of symbols) {
        const wanted = (targets.get(symbol) ?? 0) * equity - valueOf(symbol);
        if (wanted <= BAND * equity) continue;
        let spend = BigInt(Math.floor(wanted));
        const room = state.weightRoom(symbol);
        if (spend > room) spend = room;
        if (spend > cashLeft) spend = cashLeft;
        if (spend < minNotional) continue;
        cashLeft -= spend;
        orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: SLIPPAGE_BPS });
      }
      pendingTargets = null;
      return orders;
    }
    return [];
  },
});
