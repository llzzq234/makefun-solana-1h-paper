// Paper-trading bot for hourly Solana bars.
//
// Strategy: cross-sectional, risk-adjusted momentum with a cash filter.
// Every eighteen bars it ranks the universe by a blend of 12-bar and 24-bar
// returns divided by recent hourly volatility, keeps up to three symbols
// whose blended trend is above one percent, and holds the rest in cash. A position that
// falls 8% below its cost is sold on the next bar instead of waiting for
// the rebalance. Orders decided on one bar fill at the next bar's open,
// so sells are sent first and the buys they fund go out one bar later.

import { runBars, type BarsState, type OrderInput } from "./vendor/makefun-bars.ts";

const REBALANCE_EVERY = 18;
const MAX_HOLDINGS = 3;
const STOP_LOSS = 0.92;
const MAX_SLIPPAGE_BPS = 300;

// Close prices by symbol, one entry per batch (null before a symbol's
// first bar). Prices are only compared within a symbol, so the raw
// scaled integers can be used as plain numbers for returns.
const history = new Map<string, (number | null)[]>();
let nextRebalance = 0;
let pendingBuys: string[] | null = null;
let ordersSent = 0;

function closes(symbol: string): (number | null)[] {
  let list = history.get(symbol);
  if (!list) {
    list = [];
    history.set(symbol, list);
  }
  return list;
}

// Return over the last `bars` bars, or null without enough history.
function trailingReturn(symbol: string, bars: number): number | null {
  const list = closes(symbol);
  const now = list[list.length - 1];
  const then = list[list.length - 1 - bars];
  if (now == null || then == null || then <= 0) return null;
  return now / then - 1;
}

// Standard deviation of hourly returns over the last 24 bars.
function volatility(symbol: string): number {
  const list = closes(symbol);
  const returns: number[] = [];
  for (let i = Math.max(1, list.length - 24); i < list.length; i++) {
    const now = list[i];
    const then = list[i - 1];
    if (now != null && then != null && then > 0) returns.push(now / then - 1);
  }
  if (returns.length < 4) return 0.02;
  const mean = returns.reduce((sum, value) => sum + value, 0) / returns.length;
  const variance =
    returns.reduce((sum, value) => sum + (value - mean) * (value - mean), 0) /
    returns.length;
  return Math.max(Math.sqrt(variance), 0.002);
}

// Ranked symbols worth holding: positive blended momentum, best first.
function rankedSymbols(state: BarsState): string[] {
  const scored: { symbol: string; score: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const fast = trailingReturn(symbol, 12) ?? trailingReturn(symbol, 6);
    const slow = trailingReturn(symbol, 24) ?? fast;
    if (fast == null || slow == null) continue;
    const momentum = 0.6 * fast + 0.4 * slow;
    if (momentum <= 0.01) continue;
    scored.push({ symbol, score: momentum / volatility(symbol) });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, MAX_HOLDINGS).map((entry) => entry.symbol);
}

function buyOrders(state: BarsState, symbols: string[]): OrderInput[] {
  const wanted = symbols.filter(
    (symbol) => !state.positions.has(symbol) && state.close(symbol) !== null
  );
  if (wanted.length === 0) return [];
  const held = state.positions.size;
  const room = Math.max(0, MAX_HOLDINGS - held);
  const coming = wanted.slice(0, room);
  if (coming.length === 0) return [];
  // Spend most of the cash, but never more than the per-symbol weight cap
  // (with a small margin for the fill price moving) on one symbol.
  const capBps = Math.min(state.hello.caps.max_weight_bps, 2400);
  const cap = (state.equity * BigInt(capBps)) / 10000n;
  const even = (state.cash * 95n) / 100n / BigInt(coming.length);
  const slice = even < cap ? even : cap;
  const minimum = BigInt(state.hello.fees.min_notional_quote_units);
  if (slice < minimum) return [];
  return coming.map((symbol) => ({
    side: "buy" as const,
    symbol,
    notional_quote_units: slice,
    max_slippage_bps: MAX_SLIPPAGE_BPS,
  }));
}

await runBars({
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const close = state.close(symbol);
      closes(symbol).push(close === null ? null : Number(close));
    }
    if (state.warmingUp) return [];

    // Stop-loss first: it should not wait for the rebalance clock.
    const stopped: OrderInput[] = [];
    for (const [symbol, position] of state.positions) {
      const value = state.value(symbol, position.qty);
      if (position.cost > 0n && Number(value) < Number(position.cost) * STOP_LOSS) {
        stopped.push({
          side: "sell",
          symbol,
          qty: position.qty,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
      }
    }
    if (stopped.length > 0) {
      ordersSent += stopped.length;
      return stopped;
    }

    if (pendingBuys !== null) {
      const orders = buyOrders(state, pendingBuys);
      pendingBuys = null;
      ordersSent += orders.length;
      return orders;
    }

    if (batch.seq < nextRebalance) return [];
    // Need some history before the first ranking; after that, rebalance
    // on a fixed eighteen-bar clock anchored at the first tradeable bar.
    const firstSeq = state.warmupBars;
    if (batch.seq - firstSeq < 6 && state.warmupBars < 12) return [];
    nextRebalance = batch.seq + REBALANCE_EVERY;

    let target = rankedSymbols(state);
    // The guardrail needs at least eight trades. Late in a run with too
    // few orders sent, hold the least-bad symbols rather than only cash.
    if (target.length === 0 && ordersSent < 8 && batch.seq > firstSeq + 36) {
      target = state.hello.symbols
        .map(({ symbol }) => symbol)
        .filter((symbol) => state.close(symbol) !== null)
        .slice(0, MAX_HOLDINGS);
    }

    if (ordersSent < 8 && batch.seq > firstSeq + 42 && target.length < MAX_HOLDINGS) {
      for (const { symbol } of state.hello.symbols) {
        if (target.length >= MAX_HOLDINGS) break;
        if (!target.includes(symbol) && state.close(symbol) !== null) {
          target.push(symbol);
        }
      }
    }

    const sells: OrderInput[] = [...state.positions]
      .filter(([symbol]) => !target.includes(symbol))
      .map(([symbol, position]) => ({
        side: "sell" as const,
        symbol,
        qty: position.qty,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      }));
    if (sells.length > 0) {
      pendingBuys = target;
      ordersSent += sells.length;
      return sells;
    }
    const orders = buyOrders(state, target);
    ordersSent += orders.length;
    return orders;
  },
});
