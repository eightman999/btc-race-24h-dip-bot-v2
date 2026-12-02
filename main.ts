// Dip-buy strategy on the bars-replay wire. Each batch first folds the new fills and closes into
// local state, then for every symbol either exits its open position or, once the cooldown has
// passed, buys a dip: a buy when the latest close is at least DIP_PCT below the close
// DIP_LOOKBACK bars back, spending STAKE clamped to the weight cap, the cash on hand and the
// minimum notional; a sell of the whole position once it is up TAKE_PROFIT_PCT, down
// STOP_LOSS_PCT or has been held for MAX_HELD_BATCHES batches.
//
// The exit compares the latest close against the price the entry buy actually filled at, carried
// by batch.fills — not against the position's cost basis. state.positions' cost is the quote
// spend with the trading fee folded in, so per unit it sits a fee fraction above the traded
// price; measuring the move from it would shrink the take-profit and stop-loss distances by the
// fee and couple them to how the buy was sized. The fill price is the real executed price —
// slippage and impact included, fee excluded — so a percentage move against it means the market
// price moved that much since entry.
import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const STAKE = 350_000_000n;
const DIP_LOOKBACK = 30;
const DIP_PCT = 0.003;
const TAKE_PROFIT_PCT = 0.014;
const STOP_LOSS_PCT = 0.006;
const MAX_HELD_BATCHES = 240;
const COOLDOWN_BATCHES = 30;
const SLIPPAGE_BPS = 100;

/** Every bar's close, in arrival order. */
const closeHistory: number[] = [];
/** Price of the most recent filled buy — the basis for the exit thresholds; null while flat. */
let entryFillPrice: number | null = null;
/** Batch seq at which the open position was first seen (start of the holding clock). */
let positionStartSeq: number | null = null;
/** Batch seq of the most recent sell fill (start of the cooldown clock). */
let lastExitBatchSeq: number | null = null;

/** True when a held position should be sold: take-profit hit, stop-loss hit or held too long. */
function shouldExitPosition(latestClose: number, entryPrice: number, batchesHeld: number): boolean {
  return (
    latestClose >= entryPrice * (1 + TAKE_PROFIT_PCT) ||
    latestClose <= entryPrice * (1 - STOP_LOSS_PCT) ||
    batchesHeld >= MAX_HELD_BATCHES
  );
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy') {
        entryFillPrice = Number(fill.price);
      } else {
        entryFillPrice = null;
        positionStartSeq = null;
        lastExitBatchSeq = batch.seq;
      }
    }
    for (const bar of batch.bars) closeHistory.push(Number(bar.c));

    if (state.warmingUp) return [];

    const orders: OrderInput[] = [];
    const closeCount = closeHistory.length;
    const latestClose = closeCount > 0 ? closeHistory[closeCount - 1]! : null;
    for (const symbolInfo of state.hello.symbols) {
      const position = state.positions.get(symbolInfo.symbol);
      if (position !== undefined && position.qty > 0n) {
        if (positionStartSeq === null) positionStartSeq = state.seq;
        if (
          entryFillPrice !== null &&
          latestClose !== null &&
          shouldExitPosition(latestClose, entryFillPrice, state.seq - positionStartSeq)
        ) {
          orders.push({ side: 'sell', symbol: symbolInfo.symbol, qty: position.qty, max_slippage_bps: SLIPPAGE_BPS });
        }
      } else {
        positionStartSeq = null;
        const cooldownOver = lastExitBatchSeq === null || state.seq - lastExitBatchSeq >= COOLDOWN_BATCHES;
        if (
          cooldownOver &&
          closeCount > DIP_LOOKBACK &&
          latestClose !== null &&
          latestClose <= closeHistory[closeCount - 1 - DIP_LOOKBACK]! * (1 - DIP_PCT)
        ) {
          const weightCap = (BigInt(state.hello.caps.max_weight_bps) * state.equity) / 10_000n;
          const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
          let stake = STAKE;
          if (weightCap < stake) stake = weightCap;
          if (state.cash < stake) stake = state.cash;
          if (stake >= minNotional) {
            orders.push({ side: 'buy', symbol: symbolInfo.symbol, notional_quote_units: stake, max_slippage_bps: SLIPPAGE_BPS });
          }
        }
      }
    }
    return orders;
  },
});
