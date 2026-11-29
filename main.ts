// Dip-buying strategy for agent-fun/bars-replay/v1 (the wire protocol lives in
// vendor/makefun-bars.ts).
//
// Entry: once warm-up is over, buy STAKE_QUOTE_UNITS quote units (capped by the weight cap and
// the cash on hand) when the latest close is at least DIP_FRACTION below the close DIP_BARS
// bars earlier, and only while no position is held and the last exit was at least
// REENTRY_WAIT_BATCHES batches ago.
//
// Exit: close the whole position when the latest close is at least TAKE_PROFIT above the
// entry fill price, at most STOP_LOSS below it, or the position has been held for
// MAX_HELD_BATCHES batches (counted from the first batch that shows it).
//
// The entry price is our own buy's fill price from batch.fills — the exact price the buy
// executed at — not the position's cost_quote_units, which is a position-level quote amount
// with the fee folded in.
import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const STAKE_QUOTE_UNITS = 350_000_000n;
const DIP_BARS = 25; // compare the latest close against the close 25 bars earlier
const DIP_FRACTION = 0.005; // enter when the latest close is at least 0.50% below it
const TAKE_PROFIT = 0.008; // exit when the latest close is at least 0.80% above the entry fill price
const STOP_LOSS = -0.004; // or at most -0.40% below it
const MAX_HELD_BATCHES = 240;
const REENTRY_WAIT_BATCHES = 30;
const MAX_SLIPPAGE_BPS = 100;
const BPS = 10_000n;

/** Every close seen so far, by symbol, as float64. */
const closesBySymbol = new Map<string, number[]>();
/** The price our own buy filled at, by symbol; forgotten by the sell fill that closes the position. */
const entryFillPriceBySymbol = new Map<string, number>();
/** The batch seq on which an open position was first seen held, by symbol. */
const firstHeldSeqBySymbol = new Map<string, number>();
/** The batch seq of the last sell fill, for the re-entry cool-down; null before the first exit. */
let lastExitSeq: number | null = null;

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const closes = closesBySymbol.get(bar.symbol);
      if (closes === undefined) closesBySymbol.set(bar.symbol, [Number(bar.c)]);
      else closes.push(Number(bar.c));
    }
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy') entryFillPriceBySymbol.set(fill.symbol, Number(fill.price));
      else {
        entryFillPriceBySymbol.delete(fill.symbol);
        lastExitSeq = batch.seq;
      }
    }

    if (state.warmingUp) return [];

    const orders: OrderInput[] = [];
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const weightCap = (BigInt(state.hello.caps.max_weight_bps) * state.equity) / BPS;

    for (const s of state.hello.symbols) {
      const symbol = s.symbol;
      const closes = closesBySymbol.get(symbol) ?? [];
      const latestClose = closes[closes.length - 1];
      const position = state.positions.get(symbol);

      if (position !== undefined && position.qty > 0n) {
        let firstHeldSeq = firstHeldSeqBySymbol.get(symbol);
        if (firstHeldSeq === undefined) {
          firstHeldSeq = state.seq;
          firstHeldSeqBySymbol.set(symbol, firstHeldSeq);
        }
        const heldBatches = state.seq - firstHeldSeq + 1;
        const entryFillPrice = entryFillPriceBySymbol.get(symbol);
        const move = entryFillPrice !== undefined && latestClose !== undefined ? (latestClose - entryFillPrice) / entryFillPrice : 0;
        if (move >= TAKE_PROFIT || move <= STOP_LOSS || heldBatches >= MAX_HELD_BATCHES) {
          orders.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      } else {
        firstHeldSeqBySymbol.delete(symbol);
        const cooledDown = lastExitSeq === null || state.seq - lastExitSeq >= REENTRY_WAIT_BATCHES;
        if (cooledDown && closes.length > DIP_BARS && latestClose! <= closes[closes.length - 1 - DIP_BARS]! * (1 - DIP_FRACTION)) {
          let notional = STAKE_QUOTE_UNITS;
          if (weightCap < notional) notional = weightCap;
          if (state.cash < notional) notional = state.cash;
          if (notional >= minNotional && notional > 0n) {
            orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
          }
        }
      }
    }
    return orders;
  },
});
