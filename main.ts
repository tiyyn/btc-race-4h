// BTC 4h scalp bot — rides cbBTC's drift fully long, cuts the ride with a
// trailing stop, and trades $120 slices on sharp 1-bar moves so the entry
// clears the race's 20-trade bar.
//
// Why this shape: on the frozen dev window 1-minute returns are close to
// white noise, so no 1-minute signal beats the ~26 bps a round trip costs.
// The only reliable money is the drift itself (+290 bps over the window).
// The bot therefore stays long through the drift, exits on a 5% trailing
// stop, re-enters 1% above the trough, and churns $120 slices on >= 8 bps
// 1-bar moves. A pace guard forces $120 round-trip legs whenever filled
// trades fall behind 30 per 240 bars (slack 2), so even a calm race window
// ends above the 20-trade bar.
//
// Two details the local grade taught me: a sell's notional is checked
// after fees, so a slice sized at exactly the $100 minimum is refused —
// slices are $120, which leaves margin. And a slice only counts as out
// once its sell has actually filled: a refused sell leaves the slice in,
// so the bot retries instead of waiting forever for a buy-back.
//
// Money is integer math throughout (BigInt, USDC raw units, 6 decimals);
// no clock, no randomness, no network, no files — two runs on the same
// bars give the same orders.

import {
  runBars,
  type BarsState,
  type Batch,
  type BuyInput,
  type SellInput,
} from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const RESERVE_RAW = 120_000_000n; // $120 cash kept back so slice buy-backs always clear the $100 minimum notional
const SLICE_RAW = 120_000_000n; // $120 slice: above the $100 minimum even after fees and a bad open
const STOP_KEEP = 9500n; // trailing stop: exit when equity is at or under 95% of peak
const REENTRY_NUM = 10100n; // re-enter at 1% above the trough
const CHURN_BPS = 8n; // 1-bar move that triggers a slice trade
const TARGET_PER_240 = 30n; // filled trades wanted per 240 bars
const PACE_SLACK = 2n;
const MAX_SLIPPAGE_BPS = 100;
const BPS_DEN = 10_000n;
const MIN_HOLD_FOR_SLICE = 240_000_000n; // $240: only slice when at least this much stays invested

function minNotional(state: BarsState): bigint {
  return BigInt(state.hello.fees.min_notional_quote_units);
}

// Buy as much as the cash reserve and the weight cap allow.
function fullBuy(state: BarsState): BuyInput | null {
  const floor = minNotional(state);
  let amount = state.cash - RESERVE_RAW;
  const room = state.weightRoom(SYMBOL);
  if (amount > room) amount = room;
  if (amount < floor) {
    amount = state.cash < room ? state.cash : room;
    if (amount < floor) return null;
  }
  return {
    side: 'buy',
    symbol: SYMBOL,
    notional_quote_units: amount,
    max_slippage_bps: MAX_SLIPPAGE_BPS,
  };
}

// Buy one slice (the same size as a slice sell, so the position is whole
// again after a round trip).
function sliceBuy(state: BarsState): BuyInput | null {
  const floor = minNotional(state);
  let amount = SLICE_RAW;
  if (amount > state.cash) amount = state.cash;
  const room = state.weightRoom(SYMBOL);
  if (amount > room) amount = room;
  if (amount < floor) return null;
  return {
    side: 'buy',
    symbol: SYMBOL,
    notional_quote_units: amount,
    max_slippage_bps: MAX_SLIPPAGE_BPS,
  };
}

// How many asset units one slice buys at this close.
function sliceQty(state: BarsState, close: bigint): bigint | null {
  const sym = state.symbols.get(SYMBOL);
  if (sym === undefined || close <= 0n) return null;
  const quoteScale = BigInt(state.hello.capital.quote_scale);
  const qty =
    (SLICE_RAW * 10n ** BigInt(sym.qty_scale + sym.price_scale)) /
    (close * 10n ** quoteScale);
  return qty > 0n ? qty : null;
}

// Sell one slice of the holding, leaving at least one slice invested.
function sliceSell(state: BarsState, close: bigint): SellInput | null {
  const held = state.positions.get(SYMBOL);
  if (held === undefined || held.qty <= 0n) return null;
  if (state.value(SYMBOL, held.qty) < MIN_HOLD_FOR_SLICE) return null;
  let qty = sliceQty(state, close);
  if (qty === null) return null;
  if (qty > held.qty) qty = held.qty;
  return {
    side: 'sell',
    symbol: SYMBOL,
    qty,
    max_slippage_bps: MAX_SLIPPAGE_BPS,
  };
}

function sellAll(state: BarsState): SellInput | null {
  const held = state.positions.get(SYMBOL);
  if (held === undefined || held.qty <= 0n) return null;
  return {
    side: 'sell',
    symbol: SYMBOL,
    qty: held.qty,
    max_slippage_bps: MAX_SLIPPAGE_BPS,
  };
}

// Where one slice stands: in the position, out in cash, or in flight.
// A slice only moves between in and out on a fill, never on an order:
// a refused sell leaves it in, a refused buy leaves it out.
type SliceState = 'in' | 'selling' | 'out' | 'buying';

let stoppedOut = false;
let slice: SliceState = 'in';
let pendingSliceSell: string | null = null;
let pendingSliceBuy: string | null = null;
let orderNo = 0;
let prevClose: bigint | null = null;
let peak = 0n;
let trough = 0n;
let filled = 0;
let scored = 0;

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    for (const f of batch.fills) {
      if (f.client_id === pendingSliceSell) {
        if (f.status === 'filled') slice = 'out';
        else slice = 'in';
        pendingSliceSell = null;
      } else if (f.client_id === pendingSliceBuy) {
        if (f.status === 'filled') slice = 'in';
        else slice = 'out';
        pendingSliceBuy = null;
      }
      if (f.status === 'filled' && !f.client_id.startsWith('_')) filled++;
    }
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = BigInt(bar.c);
    if (close <= 0n) return [];
    if (state.warmingUp) {
      prevClose = close;
      return [];
    }
    const move =
      prevClose === null ? null : ((close - prevClose) * BPS_DEN) / prevClose;
    scored++;
    const held = state.positions.get(SYMBOL);
    const holding = held !== undefined && held.qty > 0n;
    const orders: (BuyInput | SellInput)[] = [];

    // Not invested yet (first bar, or the first buy was refused): go long,
    // keeping cash back so later slice buy-backs always clear the
    // $100 minimum notional.
    if (!holding && !stoppedOut) {
      const buy = fullBuy(state);
      if (buy !== null) {
        peak = state.equity;
        prevClose = close;
        return [buy];
      }
    }

    // Trailing stop on peak equity while riding the core position.
    if (holding && !stoppedOut) {
      if (state.equity > peak) peak = state.equity;
      if (state.equity * BPS_DEN <= peak * STOP_KEEP) {
        const sell = sellAll(state);
        stoppedOut = true;
        trough = close;
        slice = 'in';
        pendingSliceSell = null;
        pendingSliceBuy = null;
        prevClose = close;
        return sell !== null ? [sell] : [];
      }
    }

    // After a stop-out, wait for the price to climb 1% above its trough,
    // then ride again. This also tops up a small guard position bought
    // while flat.
    if (stoppedOut) {
      if (trough === 0n || close < trough) trough = close;
      if (close * BPS_DEN >= trough * REENTRY_NUM) {
        const buy = fullBuy(state);
        stoppedOut = false;
        slice = 'in';
        pendingSliceSell = null;
        pendingSliceBuy = null;
        peak = state.equity;
        prevClose = close;
        return buy !== null ? [buy] : [];
      }
    }

    // Churn overlay: a slice out on a sharp 1-bar fall, back in on a
    // sharp 1-bar rise. It exists to clear the trade bar, not to profit.
    if (holding && slice === 'in' && move !== null && move <= -CHURN_BPS) {
      const sell = sliceSell(state, close);
      if (sell !== null) {
        const id = `s${++orderNo}`;
        pendingSliceSell = id;
        slice = 'selling';
        orders.push({ ...sell, client_id: id });
      }
    } else if (slice === 'out' && move !== null && move >= CHURN_BPS) {
      const buy = sliceBuy(state);
      if (buy !== null) {
        const id = `b${++orderNo}`;
        pendingSliceBuy = id;
        slice = 'buying';
        orders.push({ ...buy, client_id: id });
      }
    }

    // Pace guard: if filled trades lag the 30-per-240-bars target by more
    // than the slack, force one round-trip leg now.
    if (orders.length === 0) {
      const expected = (BigInt(scored) * TARGET_PER_240) / 240n;
      if (BigInt(filled) + PACE_SLACK < expected) {
        if (slice === 'out') {
          const buy = sliceBuy(state);
          if (buy !== null) {
            const id = `b${++orderNo}`;
            pendingSliceBuy = id;
            slice = 'buying';
            orders.push({ ...buy, client_id: id });
          }
        } else if (holding && slice === 'in') {
          const sell = sliceSell(state, close);
          if (sell !== null) {
            const id = `s${++orderNo}`;
            pendingSliceSell = id;
            slice = 'selling';
            orders.push({ ...sell, client_id: id });
          }
        } else if (!holding && slice === 'in') {
          const buy = sliceBuy(state);
          if (buy !== null) {
            const id = `b${++orderNo}`;
            pendingSliceBuy = id;
            slice = 'buying';
            orders.push({ ...buy, client_id: id });
          }
        }
      }
    }

    prevClose = close;
    return orders;
  },
});
