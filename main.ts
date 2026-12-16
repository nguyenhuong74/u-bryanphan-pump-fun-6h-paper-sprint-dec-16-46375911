// Pump.fun 6H paper sprint entry: "patient momentum, hard exits".
//
// Paper money only, on the make.fun pumpfun-replay harness: the hello message
// sets capital and caps, each batch carries one slot of chain events, and the
// bot answers with orders for that slot. Nothing here reads the clock, the
// environment, the network or Math.random, so two runs of the same batch
// stream produce byte-identical orders.
//
// Idea, in one paragraph: most fresh pump.fun coins die, a minority trend for
// tens of minutes. So do not buy launches. Wait until a coin has real depth
// (its real SOL reserve makes the per-order size cap meaningful), many
// distinct buyers, a clear uptrend over roughly five minutes that is not yet
// a vertical blow-off, and buy-side flow dominating recent volume. Size each
// position near the harness size cap but never above a fixed fraction of
// capital, hold at most the allowed number of positions, one round trip per
// coin, and leave by rule: take profit, a trailing stop once in profit, a
// hard stop loss, a flow-reversal exit, a time stop, or selling into strength
// as the curve nears completion. Fees are about 1.25% a side plus a fixed tx
// fee, so the strategy trades rarely and in sizes where the fixed fee is
// small, and it never re-enters a coin it already traded.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

// ---- sizing and risk constants (lamports unless noted) --------------------
const MAX_STAKE = (LAMPORTS_PER_SOL * 50n) / 100n; // 0.50 SOL per position
const MIN_STAKE = (LAMPORTS_PER_SOL * 3n) / 100n; // 0.03 SOL: guardrail is 0.01
const BUY_SLIPPAGE_BPS = 800;
const SELL_SLIPPAGE_BPS = 3000; // exits value certainty over the last percent

// ---- entry filters ---------------------------------------------------------
const MIN_REAL_SOL = 3; // depth: also makes the 1%-of-reserve cap >= 0.03 SOL
const MAX_REAL_SOL = 40; // past this the curve is close to completion
const MIN_AGE_SLOTS = 120; // ~48s: let the launch scramble settle
const MAX_AGE_SLOTS = 30_000; // ~3.3h: stale coins rarely start a fresh leg
const MIN_TRADES = 25;
const MIN_BUYERS = 12;
const MIN_MOMENTUM = 0.08; // +8% over the lookback window
const MAX_MOMENTUM = 1.2; // +120%: beyond this it is a blow-off, not a trend
const MIN_BUY_SHARE = 0.62; // of recent SOL volume
const MIN_RECENT_VOL_SOL = 0.8;
const MAX_PULLBACK_FROM_PEAK = 0.25;

// ---- exit rules ------------------------------------------------------------
const TAKE_PROFIT = 1.35; // sell all at +35% from decision price
const TRAIL_ARM = 1.18; // trailing stop arms at +18%
const TRAIL_DROP = 0.86; // ...and fires 14% below the peak since entry
const STOP_LOSS = 0.82; // hard stop at -18%
const SOFT_TIME_SLOTS = 4_500; // ~30min: leave if not meaningfully in profit
const HARD_TIME_SLOTS = 9_000; // ~60min: leave regardless, free the slot
const NEAR_COMPLETE_SOL = 78; // sell into strength before migration

interface Tick {
  slot: number;
  price: number;
  buySol: number;
  sellSol: number;
}

interface Coin {
  bornSlot: number;
  trades: number;
  buyers: Set<string>;
  lastPrice: number;
  peakPrice: number;
  realSol: number;
  ticks: Tick[]; // recent trades, oldest first, capped
  attempted: boolean; // a buy was sent (one round trip per coin)
  cooldownUntil: number;
  entrySlot: number; // decision slot of our buy, -1 when flat
  entryPrice: number;
  peakSinceEntry: number;
}

const coins = new Map<string, Coin>();
let firstSlot = -1;
let lastEntrySlot = -1;
let roundTripsStarted = 0;

function coinFor(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = {
      bornSlot: slot,
      trades: 0,
      buyers: new Set<string>(),
      lastPrice: 0,
      peakPrice: 0,
      realSol: 0,
      ticks: [],
      attempted: false,
      cooldownUntil: 0,
      entrySlot: -1,
      entryPrice: 0,
      peakSinceEntry: 0,
    };
    coins.set(mint, c);
  }
  return c;
}

/** Price (SOL per token, scaled) a fixed number of slots ago, or 0 if unknown. */
function priceAgo(c: Coin, slot: number, lookback: number): number {
  const target = slot - lookback;
  let best = 0;
  for (const t of c.ticks) {
    if (t.slot > target) break;
    best = t.price;
  }
  return best;
}

/** Buy share and total SOL volume over the last `window` slots. */
function recentFlow(c: Coin, slot: number, window: number): { share: number; vol: number } {
  let buy = 0;
  let sell = 0;
  for (let i = c.ticks.length - 1; i >= 0; i--) {
    const t = c.ticks[i];
    if (t.slot < slot - window) break;
    buy += t.buySol;
    sell += t.sellSol;
  }
  const vol = buy + sell;
  return { share: vol > 0 ? buy / vol : 0, vol };
}

/**
 * Score a candidate coin, or return -1 to pass. `relax` (0..1) loosens the
 * filters when the bot has been idle a long time, so the run still reaches a
 * healthy number of distinct coins instead of sitting in cash all window.
 */
function entryScore(c: Coin, slot: number, relax: number): number {
  const age = slot - c.bornSlot;
  if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) return -1;
  if (c.realSol < MIN_REAL_SOL || c.realSol > MAX_REAL_SOL) return -1;
  if (c.trades < MIN_TRADES * (1 - 0.4 * relax)) return -1;
  if (c.buyers.size < MIN_BUYERS * (1 - 0.4 * relax)) return -1;
  if (c.lastPrice <= 0 || c.peakPrice <= 0) return -1;
  if (c.lastPrice < c.peakPrice * (1 - MAX_PULLBACK_FROM_PEAK)) return -1;

  const ref = priceAgo(c, slot, 750); // ~5 minutes ago
  if (ref <= 0) return -1;
  const momentum = c.lastPrice / ref - 1;
  if (momentum < MIN_MOMENTUM * (1 - 0.6 * relax) || momentum > MAX_MOMENTUM) return -1;

  const flow = recentFlow(c, slot, 250); // ~100 seconds
  if (flow.vol < MIN_RECENT_VOL_SOL * (1 - 0.5 * relax)) return -1;
  if (flow.share < MIN_BUY_SHARE - 0.1 * relax) return -1;

  // Prefer strong-but-not-vertical momentum, one-sided flow, real depth and
  // a broad buyer base. All terms are bounded so no single one dominates.
  const momTerm = Math.min(momentum, 0.6);
  const depthTerm = Math.min(c.realSol, 40) / 40;
  const breadthTerm = Math.min(c.buyers.size, 60) / 60;
  return momTerm * 2 + (flow.share - 0.5) * 2 + depthTerm * 0.5 + breadthTerm * 0.5;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const orders: OrderInput[] = [];
    const touched = new Set<string>();

    // A rejected or failed buy never became a position: allow a later retry
    // after a cooldown instead of burning the coin forever.
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status !== 'filled') {
        const c = coins.get(f.mint);
        if (c !== undefined && c.entrySlot >= 0 && state.positions.get(f.mint) === undefined) {
          c.attempted = false;
          c.entrySlot = -1;
          c.cooldownUntil = slot + 750;
          roundTripsStarted = Math.max(0, roundTripsStarted - 1);
        }
      }
    }

    for (const e of batch.events) {
      const c = coinFor(e.mint, e.slot);
      touched.add(e.mint);
      if (e.event === 'TradeEvent') {
        const vq = Number(BigInt(e.virtual_quote_reserves));
        const vt = Number(BigInt(e.virtual_token_reserves));
        if (vt > 0) c.lastPrice = vq / vt;
        c.realSol = Number(BigInt(e.real_quote_reserves)) / 1e9;
        c.trades += 1;
        if (e.is_buy && c.buyers.size < 300) c.buyers.add(e.user);
        if (c.lastPrice > c.peakPrice) c.peakPrice = c.lastPrice;
        const sol = Number(BigInt(e.quote_amount)) / 1e9;
        c.ticks.push({
          slot: e.slot,
          price: c.lastPrice,
          buySol: e.is_buy ? sol : 0,
          sellSol: e.is_buy ? 0 : sol,
        });
        if (c.ticks.length > 400) c.ticks.splice(0, c.ticks.length - 400);
      }
    }

    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    // ---- exits first: freeing a slot is worth more than a new idea -------
    for (const [mint, holding] of state.positions) {
      if (pendingMints.has(mint)) continue;
      const c = coins.get(mint);
      if (c === undefined || c.entryPrice <= 0) continue;
      const curve = state.curves.get(mint);
      if (curve !== undefined && curve.complete) continue; // harness closes it
      if (c.lastPrice > c.peakSinceEntry) c.peakSinceEntry = c.lastPrice;
      const held = slot - c.entrySlot;
      const ratio = c.lastPrice / c.entryPrice;
      const flow = recentFlow(c, slot, 250);
      const flowReversed =
        held > 300 && flow.vol >= 0.5 && flow.share < 0.3 && c.lastPrice < c.peakSinceEntry * 0.85;
      const shouldSell =
        ratio >= TAKE_PROFIT ||
        (c.peakSinceEntry >= c.entryPrice * TRAIL_ARM &&
          c.lastPrice <= c.peakSinceEntry * TRAIL_DROP) ||
        ratio <= STOP_LOSS ||
        flowReversed ||
        c.realSol >= NEAR_COMPLETE_SOL ||
        (held >= SOFT_TIME_SLOTS && ratio < 1.1) ||
        held >= HARD_TIME_SLOTS;
      if (shouldSell && orders.length < state.hello.caps.max_orders_per_batch) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        pendingMints.add(mint);
      }
    }

    // ---- entries ----------------------------------------------------------
    // Pace guard: the guardrail wants round trips on at least 20 coins. If
    // entries are lagging the elapsed window, relax the filters gradually.
    const elapsed = slot - firstSlot;
    const paceTarget = elapsed / 1_500; // one entry per ~10 minutes of slots
    const idle = lastEntrySlot < 0 ? elapsed : slot - lastEntrySlot;
    let relax = 0;
    if (roundTripsStarted < paceTarget) relax = Math.min(1, (paceTarget - roundTripsStarted) / 4);
    if (idle > 3_000) relax = Math.max(relax, Math.min(1, (idle - 3_000) / 6_000));

    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    // Sells sent above do not free a committed slot until they fill, so they
    // are not counted here; the harness cap is respected either way.
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();

    const candidates: { mint: string; score: number }[] = [];
    for (const mint of touched) {
      const c = coins.get(mint);
      if (c === undefined || c.attempted || slot < c.cooldownUntil) continue;
      if (state.positions.has(mint) || pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const score = entryScore(c, slot, relax);
      if (score >= 0) candidates.push({ mint, score });
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

    for (const { mint } of candidates) {
      if (slotsFree <= 0) break;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      const cap = state.maxBuyLamports(mint);
      let stake = (cap * 95n) / 100n;
      if (stake > MAX_STAKE) stake = MAX_STAKE;
      if (stake < MIN_STAKE) continue;
      if (free < stake + tx) continue;
      const c = coins.get(mint);
      if (c === undefined) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: stake,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      c.attempted = true;
      c.entrySlot = slot;
      c.entryPrice = c.lastPrice;
      c.peakSinceEntry = c.lastPrice;
      lastEntrySlot = slot;
      roundTripsStarted += 1;
      free -= stake + tx;
      slotsFree -= 1;
    }

    return orders;
  },
});
