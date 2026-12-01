// Six-Hour Pump.fun Paper Trading Sprint — dip-buy mean-reversion bot.
//
// Idea (own design): pump.fun bonding curves run up, then retrace sharply
// while buyers are still stepping in. Buy that dip in small tranches and
// sell the bounce: take profit on a partial rebound, cut on a stop, or exit
// when the trade goes stale. Everything is a pure function of the hello and
// batch messages the harness sends: no clock, no environment, no randomness,
// so the two graded executions produce byte-identical action logs.
//
// Per mint we track trade ticks (slot, marginal price, real SOL, side, size)
// and an EMA(21) of the price as the mean-reversion reference. Entries need:
// a 22-50% drawdown from the recent high (1800 slots), price below the EMA,
// the last trade a buy, at least 3 buys in the last 6 trades with non-negative
// net flow, and at least 2 SOL of real reserves. Exits: +15% take-profit on
// liquidation value vs cost, -8% stop-loss, stale after 500 slots, or price
// back above the EMA with a gain. At most 5 open positions, 2 new entries per
// batch, 0.15 SOL tranches up to 0.4 SOL per position — small enough to rotate
// through many distinct mints inside the sprint window.
//
// The hello handshake opens the run, each batch carries one slot of events,
// and onBatch answers with the orders decided on that slot.

import { runBot } from "./vendor/makefun-bot.ts";
import type { Batch, BotState, OrderInput, Pubkey } from "./vendor/makefun-bot.ts";

const EMA_LEN = 21;
const HIGH_WINDOW = 1800; // slots to look back for the recent high
const DD_MIN = 0.22; // enter at least 22% below the recent high
const DD_MAX = 0.5; // ...but not more than 50% (a collapse, not a dip)
const FLOW_TRADES = 6;
const MIN_BUYS = 3;
const MIN_REAL_SOL = 2_000_000_000n; // 2 SOL of real reserves at decision time
const TRANCHE = 150_000_000n; // 0.15 SOL per buy
const MAX_POSITION = 400_000_000n; // 0.4 SOL per mint at most
const MIN_BUY = 10_000_000n; // 0.01 SOL: the round-trip minimum
const ADD_BAND = 0.05; // add a tranche while price stays within 5% of entry
const TAKE_PROFIT = 0.15;
const STOP_LOSS = -0.08;
const MAX_HOLD_SLOTS = 500;
const COOLDOWN_SLOTS = 250;
const BUY_SLIPPAGE_BPS = 500;
const SELL_SLIPPAGE_BPS = 3000;
const MAX_ENTRIES_PER_BATCH = 2;
const FEE_BPS = 125n; // 95 protocol + 30 creator bps on the curve
const BPS = 10_000n;

interface Tick {
  slot: number;
  price: number; // virtual SOL / virtual tokens: the marginal price
  realSol: bigint;
  isBuy: boolean;
  sol: bigint;
}

interface MintBook {
  ticks: Tick[];
  ema: number;
  emaSeeded: boolean;
  entryPrice: number;
  entrySlot: number;
  committed: bigint; // lamports committed to buys on this position
  coolUntil: number;
  exiting: boolean;
}

const books = new Map<Pubkey, MintBook>();

function bookFor(mint: Pubkey): MintBook {
  let b = books.get(mint);
  if (b === undefined) {
    b = { ticks: [], ema: 0, emaSeeded: false, entryPrice: 0, entrySlot: -1, committed: 0n, coolUntil: -1, exiting: false };
    books.set(mint, b);
  }
  return b;
}

/** Buy cap for this mint now, with a margin: the harness checks it against reserves shifted by our own flow. */
function buyCap(state: BotState, mint: Pubkey): bigint {
  return (state.maxBuyLamports(mint) * 97n) / 100n;
}

/** What selling `tokens` would pay, curve fees deducted, against the curve's recorded reserves. */
function liquidationValue(state: BotState, mint: Pubkey, tokens: bigint): bigint {
  const c = state.curves.get(mint);
  if (c === undefined) return 0n;
  const vq = c.virtual_quote_reserves;
  const vt = c.virtual_token_reserves;
  const rq = c.real_quote_reserves;
  if (vt + tokens === 0n) return 0n;
  let q = (tokens * vq) / (vt + tokens);
  if (q > rq) q = rq;
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  const touched: Pubkey[] = [];
  for (const e of batch.events) {
    if (e.event !== "TradeEvent") continue;
    const b = bookFor(e.mint);
    const vt = BigInt(e.virtual_token_reserves);
    const price = vt === 0n ? 0 : Number(BigInt(e.virtual_quote_reserves)) / Number(vt);
    b.ticks.push({ slot, price, realSol: BigInt(e.real_quote_reserves), isBuy: e.is_buy, sol: BigInt(e.sol_amount) });
    if (b.ticks.length > 300) b.ticks.splice(0, b.ticks.length - 300);
    // EMA(21) over trade prices, seeded on the first tick.
    if (!b.emaSeeded) {
      b.ema = price;
      b.emaSeeded = true;
    } else {
      const k = 2 / (EMA_LEN + 1);
      b.ema += k * (price - b.ema);
    }
    if (touched[touched.length - 1] !== e.mint && !touched.includes(e.mint)) touched.push(e.mint);
  }

  // A resolved sell frees the mint; a buy that never filled forgets its entry.
  for (const f of batch.fills) {
    const b = books.get(f.mint);
    if (b === undefined) continue;
    if (f.side === "sell") {
      b.exiting = false;
      if (!state.positions.has(f.mint)) {
        b.committed = 0n;
        b.entrySlot = -1;
        b.coolUntil = slot + COOLDOWN_SLOTS;
      }
    } else if (f.status !== "filled" && !state.positions.has(f.mint)) {
      let stillPending = false;
      for (const o of state.pending.values()) if (o.order.mint === f.mint) stillPending = true;
      if (!stillPending) {
        b.committed = 0n;
        b.entrySlot = -1;
      }
    }
  }

  const orders: OrderInput[] = [];
  const cap = state.hello.caps.max_orders_per_batch;
  const tx = state.txFeeLamports();
  const pendingMints = new Set<Pubkey>();
  for (const o of state.pending.values()) pendingMints.add(o.order.mint);

  // 1. Exits and adds on held positions, in mint order (deterministic).
  const held = [...state.positions.keys()].sort();
  for (const mint of held) {
    if (orders.length >= cap) break;
    const h = state.positions.get(mint)!;
    const b = bookFor(mint);
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    if (b.exiting) continue;
    const value = liquidationValue(state, mint, h.token_amount);
    const gain = h.cost_lamports > 0n ? Number(value - h.cost_lamports) / Number(h.cost_lamports) : 0;
    const ticks = b.ticks;
    const price = ticks.length > 0 ? ticks[ticks.length - 1]!.price : 0;
    const entrySlot = b.entrySlot < 0 ? slot : b.entrySlot;
    const tp = gain >= TAKE_PROFIT;
    const sl = gain <= STOP_LOSS;
    const stale = slot - entrySlot >= MAX_HOLD_SLOTS;
    const reverted = price >= b.ema && gain > 0.02;
    if (tp || sl || stale || reverted) {
      if (pendingMints.has(mint)) continue;
      orders.push({ side: "sell", mint, token_amount: h.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
      b.exiting = true;
      continue;
    }
    // Add a tranche while the dip holds near the first entry price.
    if (pendingMints.has(mint) || b.committed >= MAX_POSITION) continue;
    if (b.entryPrice <= 0 || Math.abs(price / b.entryPrice - 1) > ADD_BAND) continue;
    let amount = MAX_POSITION - b.committed;
    if (amount > TRANCHE) amount = TRANCHE;
    const sizeCap = buyCap(state, mint);
    if (amount > sizeCap) amount = sizeCap;
    if (amount < MIN_BUY) continue;
    if (state.freeCashLamports() - amount - tx < 0n) continue;
    orders.push({ side: "buy", mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
    b.committed += amount;
    pendingMints.add(mint);
  }

  // 2. New entries on coins that traded in this batch's slot.
  let entries = 0;
  let open = state.committedPositionCount();
  for (const mint of touched) {
    if (orders.length >= cap || entries >= MAX_ENTRIES_PER_BATCH) break;
    if (open >= state.hello.caps.max_open_positions) break;
    if (state.positions.has(mint) || pendingMints.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const b = bookFor(mint);
    if (slot < b.coolUntil) continue;
    const ticks = b.ticks;
    if (ticks.length < FLOW_TRADES) continue;
    const last = ticks[ticks.length - 1]!;
    if (last.realSol < MIN_REAL_SOL) continue;
    // Recent high within the window.
    let hi = 0;
    for (let i = ticks.length - 1; i >= 0; i--) {
      const t = ticks[i]!;
      if (slot - t.slot > HIGH_WINDOW) break;
      if (t.price > hi) hi = t.price;
    }
    if (hi <= 0) continue;
    const dd = 1 - last.price / hi;
    if (dd < DD_MIN || dd > DD_MAX) continue;
    if (last.price > b.ema * 0.99) continue; // must sit below the mean
    // Buyers still stepping in.
    let buys = 0;
    let net = 0n;
    for (let i = ticks.length - FLOW_TRADES; i < ticks.length; i++) {
      const t = ticks[i]!;
      if (t.isBuy) {
        buys++;
        net += t.sol;
      } else {
        net -= t.sol;
      }
    }
    if (buys < MIN_BUYS || net < 0n) continue;
    if (!last.isBuy) continue;
    let amount = TRANCHE;
    const sizeCap = buyCap(state, mint);
    if (amount > sizeCap) amount = sizeCap;
    if (amount < MIN_BUY) continue;
    if (state.freeCashLamports() - amount - tx < 0n) continue;
    orders.push({ side: "buy", mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
    b.entryPrice = last.price;
    b.entrySlot = slot;
    b.committed = amount;
    b.exiting = false;
    pendingMints.add(mint);
    entries++;
    open++;
  }
  return orders;
}

await runBot({
  onHello(_state) {
    // The hello handshake opens the run; nothing to set up before the first batch.
  },
  onBatch,
});
