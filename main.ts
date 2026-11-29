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

const closes = new Map<string, number[]>();
const entryPrice = new Map<string, number>();
const firstHeldSeq = new Map<string, number>();
let lastExitSeq: number | null = null;

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const list = closes.get(bar.symbol);
      if (list === undefined) closes.set(bar.symbol, [Number(bar.c)]);
      else list.push(Number(bar.c));
    }
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy') entryPrice.set(fill.symbol, Number(fill.price));
      else {
        entryPrice.delete(fill.symbol);
        lastExitSeq = state.seq;
      }
    }

    if (state.warmingUp) return [];

    const orders: OrderInput[] = [];
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const weightCap = (BigInt(state.hello.caps.max_weight_bps) * state.equity) / BPS;

    for (const s of state.hello.symbols) {
      const symbol = s.symbol;
      const list = closes.get(symbol) ?? [];
      const position = state.positions.get(symbol);

      if (position !== undefined && position.qty > 0n) {
        let firstSeq = firstHeldSeq.get(symbol);
        if (firstSeq === undefined) {
          firstSeq = state.seq;
          firstHeldSeq.set(symbol, firstSeq);
        }
        const heldBatches = state.seq - firstSeq + 1;
        const entry = entryPrice.get(symbol);
        const latest = list[list.length - 1];
        const ret = entry !== undefined && latest !== undefined ? (latest - entry) / entry : 0;
        if (ret >= TAKE_PROFIT || ret <= STOP_LOSS || heldBatches >= MAX_HELD_BATCHES) {
          orders.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      } else {
        firstHeldSeq.delete(symbol);
        const cooledDown = lastExitSeq === null || state.seq - lastExitSeq >= REENTRY_WAIT_BATCHES;
        if (list.length > DIP_BARS && cooledDown && list[list.length - 1]! <= list[list.length - 1 - DIP_BARS]! * (1 - DIP_FRACTION)) {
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
