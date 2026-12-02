import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const STAKE = 350_000_000n;
const DIP_LOOKBACK = 30;
const DIP_PCT = 0.003;
const TAKE_PROFIT_PCT = 0.014;
const STOP_LOSS_PCT = 0.006;
const MAX_HELD_BATCHES = 240;
const COOLDOWN_BATCHES = 30;
const SLIPPAGE_BPS = 100;

const closes: number[] = [];
let entryPrice: number | null = null;
let positionSeq: number | null = null;
let lastExitSeq: number | null = null;

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        entryPrice = Number(f.price);
      } else {
        entryPrice = null;
        positionSeq = null;
        lastExitSeq = batch.seq;
      }
    }
    for (const b of batch.bars) closes.push(Number(b.c));

    if (state.warmingUp) return [];

    const orders: OrderInput[] = [];
    const n = closes.length;
    const latest = n > 0 ? closes[n - 1]! : null;
    for (const s of state.hello.symbols) {
      const pos = state.positions.get(s.symbol);
      if (pos !== undefined && pos.qty > 0n) {
        if (positionSeq === null) positionSeq = state.seq;
        if (
          entryPrice !== null &&
          latest !== null &&
          (latest >= entryPrice * (1 + TAKE_PROFIT_PCT) ||
            latest <= entryPrice * (1 - STOP_LOSS_PCT) ||
            state.seq - positionSeq >= MAX_HELD_BATCHES)
        ) {
          orders.push({ side: 'sell', symbol: s.symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
        }
      } else {
        positionSeq = null;
        const cooldownOk = lastExitSeq === null || state.seq - lastExitSeq >= COOLDOWN_BATCHES;
        if (
          cooldownOk &&
          n > DIP_LOOKBACK &&
          latest !== null &&
          latest <= closes[n - 1 - DIP_LOOKBACK]! * (1 - DIP_PCT)
        ) {
          const weightCap = (BigInt(state.hello.caps.max_weight_bps) * state.equity) / 10_000n;
          const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
          let stake = STAKE;
          if (weightCap < stake) stake = weightCap;
          if (state.cash < stake) stake = state.cash;
          if (stake >= minNotional) {
            orders.push({ side: 'buy', symbol: s.symbol, notional_quote_units: stake, max_slippage_bps: SLIPPAGE_BPS });
          }
        }
      }
    }
    return orders;
  },
});
