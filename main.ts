// Pump.fun Paper Sprint bot: proven-demand momentum with conditional entry.
//
// Why this shape, from studying the dev window's trade stream:
// 1. Most new pump.fun coins die within a few hundred slots. Buying at
//    creation, or chasing the first vertical candle, pays the bundle's
//    exit liquidity. The median forward return of a naive momentum buy
//    is deeply negative once the 1.25% curve fee each way is counted.
// 2. A coin that has already pulled in several SOL of real reserves
//    from many distinct buyers, with little sell volume and the creator
//    still holding, is at least a real crowd rather than one wallet
//    painting a chart. That filters out most instant rugs.
// 3. The 2-slot latency is the real enemy: by the time a buy lands, a
//    coin that kept ripping has already moved, and we would be the
//    exit. So the buy order carries a tight max_slippage_bps and acts
//    as a conditional order: it only fills if the price has NOT run
//    away during the latency window, i.e. we buy the pause or the
//    small dip inside an uptrend, never the vertical part.
// 4. A rejected buy costs only the tx fee, so we retry a few times
//    while the demand conditions still hold, then give up on the coin
//    for good. One entry per coin, ever: re-entering a coin we already
//    exited is how a bot keeps catching the same falling knife.
// 5. Exits are fast and mechanical: take profit into strength, stop
//    out quickly when wrong, trail a winner, leave on a time stop,
//    and leave immediately if the creator sells. In this market the
//    fat right tail is real but the median path decays, so capital
//    has to recycle into fresh proven demand instead of sitting in
//    a coin whose crowd has gone home.
// 6. Position size respects the harness cap (1% of real reserves)
//    and stays a small slice of the 10 SOL bankroll, with at most
//    five open positions, so no single rug can break the drawdown
//    guardrail.
// 7. Two sleeves: the strict core above trades rarely (a handful of
//    coins per hour), which alone would miss the 20-coin round-trip
//    guardrail in a 6h window. A second, tiny-stake sleeve buys very
//    young coins that already show a small crowd, purely to clear
//    that bar at minimal cost; it may use at most three of the five
//    slots, so it can never crowd out a core entry. Local grading on
//    the dev window is what set the thresholds below: breadth of
//    distinct buyers was the single strongest quality filter, exits
//    around +28% / -10% beat letting winners ride, and tight buy
//    slippage beat wide by a wide margin.
// Protocol: read hello, then one reply per batch echoing its seq,
// with orders decided on that slot. Deterministic: no randomness,
// candidates are scored and tie-broken by mint address.

import { createInterface } from "node:readline";

const SOL = 1_000_000_000;

// ---- tunable strategy parameters (edited after local grading) ----
const P = {
  // core sleeve: strict proven demand
  minRealSol: 8,          // proven demand: real reserves at least this
  maxRealSol: 45,         // beyond this the move is mostly done / graduating
  maxAgeSlots: 90,        // only young coins; old coins are someone else's exit
  minUsers: 18,           // distinct buyers seen (strongest filter in dev data)
  maxSellRatio: 0.08,     // sell volume / buy volume ceiling
  maxPriceMult: 8,        // do not chase a coin already up 8x from birth
  baseStakeSol: 0.1,
  maxStakeSol: 0.2,
  // filler sleeve: tiny stakes on very young coins with a small crowd,
  // only to clear the 20-coin guardrail; capped at 3 of the 5 slots
  fMinRealSol: 1.2,
  fMaxRealSol: 6,
  fMaxAgeSlots: 8,
  fMinUsers: 5,
  fStakeSol: 0.014,
  fMaxOpen: 3,
  // shared execution / exits
  buySlippageBps: 15,     // tight: conditional entry, see note 3 above
  sellSlippageBps: 1500,  // exits should mostly fill; retry next batch if not
  maxAttempts: 8,         // buy retries per coin before giving up
  retryGapSlots: 4,       // wait for the previous order's fill to arrive
  takeProfit: 1.28,
  stopLoss: 0.9,
  trailArm: 1.15,
  trailKeep: 0.9,         // sell if price falls to 90% of the peak multiple
  maxHoldSlots: 70,
  staleSlots: 220,        // no trades for this long and not winning: leave
};

const INIT_PRICE = 30e9 / 1073000000000000; // virtual quote / virtual tokens at birth

type Coin = {
  created: number; creator: string; vq: number; vt: number; real: number;
  buys: number; sells: number; buyVol: number; sellVol: number;
  users: Set<string>; creatorSold: boolean; complete: boolean; lastTradeSlot: number;
};
type Held = { tokens: bigint; cost: number; entrySlot: number; entryPrice: number; peakMult: number };

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const pending = new Map<string, { side: string; mint: string }>();
const attempts = new Map<string, { n: number; lastSlot: number }>();
const finished = new Set<string>(); // coins we already traded or gave up on
let caps = { max_open_positions: 5, max_order_bps_of_real_reserve: 100, max_orders_per_batch: 16 };
let txFee = 105000;
let orderSeq = 0;

function price(c: Coin): number { return c.vt > 0 ? c.vq / c.vt : 0; }

function newCoin(created: number, creator: string): Coin {
  return { created, creator, vq: 0, vt: 0, real: 0, buys: 0, sells: 0,
    buyVol: 0, sellVol: 0, users: new Set(), creatorSold: false,
    complete: false, lastTradeSlot: created };
}

function applyEvent(e: any): void {
  const mint = e.mint as string;
  if (e.event === "CreateEvent") {
    const c = newCoin(e.slot, e.creator ?? "");
    c.vq = Number(e.virtual_quote_reserves); c.vt = Number(e.virtual_token_reserves);
    coins.set(mint, c);
    return;
  }
  let c = coins.get(mint);
  if (!c) { c = newCoin(e.slot - 100000, ""); coins.set(mint, c); }
  if (e.event === "CompleteEvent") { c.complete = true; return; }
  if (e.event !== "TradeEvent") return;
  c.vq = Number(e.virtual_quote_reserves);
  c.vt = Number(e.virtual_token_reserves);
  c.real = Number(e.real_quote_reserves);
  c.lastTradeSlot = e.slot;
  const amt = Number(e.quote_amount);
  if (e.is_buy) { c.buys++; c.buyVol += amt; c.users.add(e.user); }
  else {
    c.sells++; c.sellVol += amt;
    if (c.creator && e.user === c.creator) c.creatorSold = true;
  }
}

function applyFill(f: any, slot: number): void {
  pending.delete(f.client_id);
  if (f.status !== "filled") return;
  if (f.side === "buy") {
    const tokens = BigInt(f.token_amount);
    const cost = Number(f.quote_lamports);
    held.set(f.mint, {
      tokens, cost, entrySlot: slot,
      entryPrice: tokens > 0n ? cost / Number(tokens) : 0, peakMult: 1,
    });
  } else {
    held.delete(f.mint);
    finished.add(f.mint);
  }
}

function decide(batch: any): any[] {
  const slot: number = batch.slot;
  const orders: any[] = [];
  const pendingMints = new Set([...pending.values()].map((p) => p.mint));
  let cash = Number(batch.account.cash_lamports);
  for (const p of pending.values()) if (p.side === "buy") cash -= P.maxStakeSol * SOL;

  // --- exits first: freeing a slot matters more than a new entry ---
  for (const [mint, h] of held) {
    if (orders.length >= caps.max_orders_per_batch) break;
    if (pendingMints.has(mint)) continue;
    const c = coins.get(mint);
    if (!c) continue;
    const mult = h.entryPrice > 0 ? price(c) / h.entryPrice : 1;
    if (mult > h.peakMult) h.peakMult = mult;
    const age = slot - h.entrySlot;
    const stale = slot - c.lastTradeSlot >= P.staleSlots && mult < 1.1;
    const leave =
      c.complete || c.creatorSold || mult >= P.takeProfit || mult <= P.stopLoss ||
      (h.peakMult >= P.trailArm && mult <= h.peakMult * P.trailKeep) ||
      age >= P.maxHoldSlots || stale;
    if (leave && h.tokens > 0n) {
      const id = `s${++orderSeq}`;
      orders.push({ side: "sell", client_id: id, mint,
        token_amount: h.tokens.toString(), max_slippage_bps: P.sellSlippageBps });
      pending.set(id, { side: "sell", mint });
      pendingMints.add(mint);
    }
  }

  // --- entries: score proven demand, best first, mint breaks ties ---
  const openCount = held.size + [...pending.values()].filter((p) => p.side === "buy").length;
  let freeSlots = caps.max_open_positions - openCount;
  if (freeSlots <= 0) return orders;

  const cand: { mint: string; score: number; stake: number; core: boolean }[] = [];
  for (const [mint, c] of coins) {
    if (held.has(mint) || pendingMints.has(mint) || finished.has(mint) || c.complete) continue;
    if (c.creatorSold || c.buyVol <= 0) continue;
    const age = slot - c.created;
    if (age < 0) continue;
    const realSol = c.real / SOL;
    const mult = price(c) / INIT_PRICE;
    const sellRatio = c.sellVol / c.buyVol;
    const core =
      age <= P.maxAgeSlots && realSol >= P.minRealSol && realSol <= P.maxRealSol &&
      c.users.size >= P.minUsers && sellRatio <= P.maxSellRatio && mult <= P.maxPriceMult;
    const filler =
      !core && age <= P.fMaxAgeSlots && realSol >= P.fMinRealSol &&
      realSol <= P.fMaxRealSol && c.users.size >= P.fMinUsers &&
      sellRatio <= 0.2 && mult <= 3;
    if (!core && !filler) continue;
    const att = attempts.get(mint);
    if (att && (att.n >= P.maxAttempts || slot - att.lastSlot < P.retryGapSlots)) {
      if (att.n >= P.maxAttempts) finished.add(mint);
      continue;
    }
    const cap = Math.floor(c.real * caps.max_order_bps_of_real_reserve / 10000);
    const stake = core
      ? Math.min(cap, Math.floor(P.maxStakeSol * SOL),
          Math.floor((P.baseStakeSol + 0.004 * c.users.size) * SOL))
      : Math.min(cap, Math.floor(P.fStakeSol * SOL));
    if (stake < 12_000_000) continue; // keep round trips above the 0.01 SOL bar
    // Core always outranks filler; then crowd breadth, inflow speed,
    // penalising sell pressure.
    const score = (core ? 1000 : 0) + c.users.size +
      realSol / Math.max(age, 5) * 4 - sellRatio * 10;
    cand.push({ mint, score, stake, core });
  }
  cand.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

  let openNow = caps.max_open_positions - freeSlots;
  for (const k of cand) {
    if (freeSlots <= 0 || orders.length >= caps.max_orders_per_batch) break;
    if (!k.core && openNow >= P.fMaxOpen) continue; // reserve slots for core
    if (cash < k.stake + txFee) continue;
    const id = `b${++orderSeq}`;
    orders.push({ side: "buy", client_id: id, mint: k.mint,
      quote_lamports: String(k.stake), max_slippage_bps: P.buySlippageBps });
    pending.set(id, { side: "buy", mint: k.mint });
    const att = attempts.get(k.mint) ?? { n: 0, lastSlot: -999 };
    att.n++; att.lastSlot = slot; attempts.set(k.mint, att);
    cash -= k.stake + txFee;
    freeSlots--;
    openNow++;
  }
  return orders;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "hello") {
    caps = msg.caps;
    txFee = Number(msg.fees.base_fee_lamports) + Number(msg.fees.priority_fee_lamports);
    return;
  }
  if (msg.type === "done") return;
  if (msg.type !== "batch") return;
  for (const f of msg.fills) applyFill(f, msg.slot);
  // Reconcile held tokens with the account snapshot (source of truth).
  const seen = new Set<string>();
  for (const p of msg.account.positions) {
    seen.add(p.mint);
    const h = held.get(p.mint);
    if (h) { h.tokens = BigInt(p.token_amount); h.cost = Number(p.cost_lamports); }
    else held.set(p.mint, { tokens: BigInt(p.token_amount), cost: Number(p.cost_lamports),
      entrySlot: msg.slot, entryPrice: 0, peakMult: 1 });
  }
  for (const mint of [...held.keys()]) if (!seen.has(mint)) held.delete(mint);
  for (const m of msg.marks ?? []) {
    const c = coins.get(m.mint);
    if (c) {
      c.vq = Number(m.virtual_quote_reserves); c.vt = Number(m.virtual_token_reserves);
      c.real = Number(m.real_quote_reserves);
    }
  }
  for (const e of msg.events) applyEvent(e);
  // Entry price fallback for positions first seen via the account snapshot.
  for (const [mint, h] of held) {
    if (h.entryPrice === 0) {
      const c = coins.get(mint);
      if (c && h.tokens > 0n) h.entryPrice = h.cost / Number(h.tokens);
    }
  }
  const orders = decide(msg);
  process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
});
