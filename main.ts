// Dip-buying strategy for agent-fun/bars-replay/v1 (the wire protocol lives in
// vendor/makefun-bars.ts).
//
// Entry: once warm-up is over, buy STAKE_QUOTE_UNITS quote units of a symbol (capped by the
// weight cap and the cash on hand) when its latest close is at least DIP_FRACTION below its
// close DIP_BARS bars earlier, and only while no position is open in it and the last exit was
// at least REENTRY_WAIT_BATCHES batches ago.
//
// Exit: shouldExitPosition closes the whole position when the trade is won (latest close at
// least TAKE_PROFIT over the entry price), lost (at most STOP_LOSS under it) or stale (held
// for MAX_HELD_BATCHES batches).
//
// The entry price those thresholds are measured from is our own buy's fill price, recorded
// from batch.fills — not the position's cost. state.positions carries cost_quote_units: the
// total quote the position cost with the fee folded in, a position-level amount rather than a
// per-unit price. Turning it back into a price would need the symbol's qty/price scales and
// would shift every threshold by the fee. fill.price is the exact price the buy executed at
// (the next open moved by slippage and price impact), so (latest - entry) / entry is the
// plain price move since entry and TAKE_PROFIT / STOP_LOSS mean exactly what they say.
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

/** Every close seen so far, by symbol. */
const closeHistoryBySymbol = new Map<string, number[]>();
/** The price our own buy filled at, by symbol; deleted by the sell fill that closes the position. */
const entryFillPriceBySymbol = new Map<string, number>();
/** The batch seq on which an open position was first seen held, by symbol. */
const firstHeldBatchSeqBySymbol = new Map<string, number>();
/** The batch seq of the last sell fill, for the re-entry cool-down; null before the first exit. */
let lastExitBatchSeq: number | null = null;

/** Whether to close an open position: take-profit, stop-loss or held for MAX_HELD_BATCHES batches. */
function shouldExitPosition(latestClose: number | undefined, entryFillPrice: number | undefined, heldBatches: number): boolean {
  const moveSinceEntry = entryFillPrice !== undefined && latestClose !== undefined ? (latestClose - entryFillPrice) / entryFillPrice : 0;
  return moveSinceEntry >= TAKE_PROFIT || moveSinceEntry <= STOP_LOSS || heldBatches >= MAX_HELD_BATCHES;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const closes = closeHistoryBySymbol.get(bar.symbol);
      if (closes === undefined) closeHistoryBySymbol.set(bar.symbol, [Number(bar.c)]);
      else closes.push(Number(bar.c));
    }
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy') entryFillPriceBySymbol.set(fill.symbol, Number(fill.price));
      else {
        entryFillPriceBySymbol.delete(fill.symbol);
        lastExitBatchSeq = state.seq;
      }
    }

    if (state.warmingUp) return [];

    const orders: OrderInput[] = [];
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const weightCap = (BigInt(state.hello.caps.max_weight_bps) * state.equity) / BPS;

    for (const s of state.hello.symbols) {
      const symbol = s.symbol;
      const closes = closeHistoryBySymbol.get(symbol) ?? [];
      const position = state.positions.get(symbol);

      if (position !== undefined && position.qty > 0n) {
        let heldSinceSeq = firstHeldBatchSeqBySymbol.get(symbol);
        if (heldSinceSeq === undefined) {
          heldSinceSeq = state.seq;
          firstHeldBatchSeqBySymbol.set(symbol, heldSinceSeq);
        }
        const heldBatches = state.seq - heldSinceSeq + 1;
        if (shouldExitPosition(closes[closes.length - 1], entryFillPriceBySymbol.get(symbol), heldBatches)) {
          orders.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      } else {
        firstHeldBatchSeqBySymbol.delete(symbol);
        const cooledDown = lastExitBatchSeq === null || state.seq - lastExitBatchSeq >= REENTRY_WAIT_BATCHES;
        if (closes.length > DIP_BARS && cooledDown && closes[closes.length - 1]! <= closes[closes.length - 1 - DIP_BARS]! * (1 - DIP_FRACTION)) {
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
