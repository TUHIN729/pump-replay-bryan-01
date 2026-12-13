// Lantern Sniper — a deterministic paper-trading bot for agent-fun/replay/v2.
//
// Idea: pump.fun launches mostly die, but a minority catch a clean, broad-based
// bid in their first minutes. This bot only buys when that bid is already
// visible in the replay itself: many distinct buyers, buy flow dominating sell
// flow, the creator has not sold, no single wallet dominates the flow, and the
// price is rising but has not already run away from its first print. It sizes
// at the harness cap (1% of real reserve) because that cap keeps every
// position small against the 10 SOL bankroll, then exits fast: take-profit,
// a trailing stop once a trade is working, a hard stop, a momentum-death
// exit, and a short time stop. No clock, no network, no randomness: every
// decision comes from batch events, marks, fills and slot/timestamp fields.

type Json = Record<string, unknown>;

const LAMPORTS = 1_000_000_000;

// ---- strategy parameters (tuned on the dev window, kept round on purpose) ----
const P = {
  minAgeSec: 15, // let the first sniper burst print before judging a launch
  maxAgeSec: 2400, // after 40 min a "launch" is no longer a launch
  minRealSol: 2.0, // depth floor: below this the 1% cap is dust and exits slip
  maxRealSol: 62.0, // near completion the curve is crowded; leave the last leg
  flowWindowSec: 45, // recent-flow window for entry confirmation
  minFlowBuySol: 0.7, // absolute recent buy flow required
  minFlowBuyFracOfReal: 0.1, // ...or this share of real reserve, whichever is larger
  minBuySellRatio: 2.2, // recent buys must dominate recent sells
  minDistinctBuyers: 5, // broad bid, not one wallet painting the tape
  minWindowTrades: 8,
  maxSingleBuyShare: 0.45, // one wallet >45% of buy flow = bundled, skip
  minPriceRiseWindow: 0.03, // price must be up over the flow window
  maxPriceVsFirst: 2.7, // do not chase a coin already 2.7x its first print
  maxDrawdownFromPeak: 0.12, // entry only near the highs, not into a dump
  maxBuySol: 0.62, // absolute position cap (the 1%-of-reserve cap binds first usually)
  minBuySol: 0.012, // guardrail round trip is 0.01 SOL; stay above it
  buySlippageBps: 700,
  sellSlippageBps: 2500, // exits must fill; a rejected exit is the real risk
  takeProfit: 0.45, // +45% estimated, fees included in cost; the trail does most exits
  trailArmGain: 0.14, // trailing stop arms at +14%
  trailDrop: 0.08, // ...and fires 8% below the best estimated value
  stopLoss: -0.09,
  timeStopSec: 450,
  momentumDeathRatio: 2.5, // recent sells > 2.5x recent buys while held
  cooldownSec: 240, // per-coin rest after an exit before any re-entry
  maxEntriesPerMint: 2,
};

interface FlowTrade {
  ts: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface Coin {
  mint: string;
  creator: string;
  createdTs: number | null;
  complete: boolean;
  virtualQuote: number; // lamports, as float (reserves fit safely)
  virtualToken: number;
  realQuote: number;
  firstPrice: number | null;
  peakPrice: number;
  priceHist: { ts: number; price: number }[];
  flow: FlowTrade[];
  creatorSold: boolean;
  trades: number;
  entries: number;
  lastExitTs: number;
}

interface Holding {
  tokens: bigint;
  costLamports: bigint;
  entryTs: number;
  bestGain: number;
}

const coins = new Map<string, Coin>();
const holdings = new Map<string, Holding>();
const pendingBuy = new Set<string>();
const pendingSell = new Set<string>();
const pendingById = new Map<string, { mint: string; side: string }>();
let cashLamports = 0n;
let maxOpen = 5;
let maxOrderBps = 100;
let maxOrdersPerBatch = 16;
let nowTs = 0;
let orderSeq = 0;

function coin(mint: string): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint,
      creator: "",
      createdTs: null,
      complete: false,
      virtualQuote: 0,
      virtualToken: 0,
      realQuote: 0,
      firstPrice: null,
      peakPrice: 0,
      priceHist: [],
      flow: [],
      creatorSold: false,
      trades: 0,
      entries: 0,
      lastExitTs: -1e9,
    };
    coins.set(mint, c);
  }
  return c;
}

function price(c: Coin): number {
  return c.virtualToken > 0 ? c.virtualQuote / c.virtualToken : 0;
}

function pruneFlow(c: Coin): void {
  const cutoff = nowTs - Math.max(P.flowWindowSec, 90);
  let i = 0;
  while (i < c.flow.length && c.flow[i].ts < cutoff) i++;
  if (i > 0) c.flow.splice(0, i);
  const hCut = nowTs - 300;
  let j = 0;
  while (j < c.priceHist.length && c.priceHist[j].ts < hCut) j++;
  if (j > 0) c.priceHist.splice(0, j);
}

interface FlowStats {
  buySol: number;
  sellSol: number;
  buyers: number;
  trades: number;
  biggestBuy: number;
}

function flowStats(c: Coin, windowSec: number): FlowStats {
  const cutoff = nowTs - windowSec;
  let buySol = 0;
  let sellSol = 0;
  let trades = 0;
  let biggestBuy = 0;
  const buyers = new Set<string>();
  for (const t of c.flow) {
    if (t.ts < cutoff) continue;
    trades++;
    if (t.buy) {
      buySol += t.sol;
      buyers.add(t.user);
      if (t.sol > biggestBuy) biggestBuy = t.sol;
    } else {
      sellSol += t.sol;
    }
  }
  return { buySol, sellSol, buyers: buyers.size, trades, biggestBuy };
}

function priceAgo(c: Coin, windowSec: number): number | null {
  const target = nowTs - windowSec;
  let best: number | null = null;
  for (const h of c.priceHist) {
    if (h.ts <= target) best = h.price;
    else break;
  }
  return best;
}

function entrySignal(c: Coin): boolean {
  if (c.complete || c.createdTs === null) return false;
  const age = nowTs - c.createdTs;
  if (age < P.minAgeSec || age > P.maxAgeSec) return false;
  if (c.creatorSold) return false;
  if (c.entries >= P.maxEntriesPerMint) return false;
  if (nowTs - c.lastExitTs < P.cooldownSec) return false;
  const realSol = c.realQuote / LAMPORTS;
  if (realSol < P.minRealSol || realSol > P.maxRealSol) return false;
  const p = price(c);
  if (p <= 0 || c.firstPrice === null) return false;
  if (p / c.firstPrice > P.maxPriceVsFirst) return false;
  if (c.peakPrice > 0 && p < c.peakPrice * (1 - P.maxDrawdownFromPeak)) return false;
  const f = flowStats(c, P.flowWindowSec);
  if (f.trades < P.minWindowTrades) return false;
  if (f.buyers < P.minDistinctBuyers) return false;
  const needBuy = Math.max(P.minFlowBuySol, P.minFlowBuyFracOfReal * realSol);
  if (f.buySol < needBuy) return false;
  if (f.buySol < P.minBuySellRatio * (f.sellSol + 0.02)) return false;
  if (f.biggestBuy > P.maxSingleBuyShare * f.buySol) return false;
  const ago = priceAgo(c, P.flowWindowSec);
  if (ago === null || ago <= 0) return false;
  if (p / ago - 1 < P.minPriceRiseWindow) return false;
  return true;
}

function estimatedGain(c: Coin, h: Holding): number {
  const p = price(c);
  if (p <= 0 || h.costLamports <= 0n) return 0;
  // Mark value less the ~1.25% curve fee a sell would pay; own price impact
  // is second-order at these sizes (<=1% of real reserve in, similar out).
  const value = Number(h.tokens) * p * 0.9875;
  return value / Number(h.costLamports) - 1;
}

function exitReason(c: Coin, h: Holding): string | null {
  const gain = estimatedGain(c, h);
  if (gain > h.bestGain) h.bestGain = gain;
  if (gain >= P.takeProfit) return "take-profit";
  if (gain <= P.stopLoss) return "stop-loss";
  if (h.bestGain >= P.trailArmGain && gain <= h.bestGain - P.trailDrop) return "trailing";
  const held = nowTs - h.entryTs;
  if (held >= P.timeStopSec) return "time-stop";
  if (held >= 45) {
    const f = flowStats(c, 30);
    if (f.sellSol > P.momentumDeathRatio * (f.buySol + 0.02) && f.sellSol > 0.25) {
      return "momentum-death";
    }
  }
  return null;
}

function applyEvent(e: Json): void {
  const mint = String(e.mint ?? "");
  if (!mint) return;
  const c = coin(mint);
  const ts = Number(e.timestamp ?? 0);
  if (ts > nowTs) nowTs = ts;
  if (e.event === "CreateEvent") {
    c.creator = String(e.creator ?? "");
    c.createdTs = ts;
    c.virtualQuote = Number(e.virtual_quote_reserves ?? 0);
    c.virtualToken = Number(e.virtual_token_reserves ?? 0);
    c.realQuote = 0;
  } else if (e.event === "TradeEvent") {
    c.virtualQuote = Number(e.virtual_quote_reserves ?? 0);
    c.virtualToken = Number(e.virtual_token_reserves ?? 0);
    c.realQuote = Number(e.real_quote_reserves ?? 0);
    c.trades++;
    const p = price(c);
    if (p > 0) {
      if (c.firstPrice === null) c.firstPrice = p;
      if (p > c.peakPrice) c.peakPrice = p;
      const last = c.priceHist[c.priceHist.length - 1];
      if (!last || ts > last.ts) c.priceHist.push({ ts, price: p });
      else last.price = p;
    }
    const isBuy = e.is_buy === true;
    const user = String(e.user ?? "");
    if (!isBuy && c.creator && user === c.creator) c.creatorSold = true;
    c.flow.push({ ts, buy: isBuy, sol: Number(e.quote_amount ?? 0) / LAMPORTS, user });
    pruneFlow(c);
  } else if (e.event === "CompleteEvent") {
    c.complete = true;
  }
}

function decide(batch: Json): Json[] {
  const orders: Json[] = [];
  const touched = new Set<string>();
  for (const e of (batch.events as Json[]) ?? []) {
    applyEvent(e);
    touched.add(String(e.mint ?? ""));
  }
  for (const m of (batch.marks as Json[]) ?? []) {
    const c = coin(String(m.mint ?? ""));
    c.virtualQuote = Number(m.virtual_quote_reserves ?? c.virtualQuote);
    c.virtualToken = Number(m.virtual_token_reserves ?? c.virtualToken);
    c.realQuote = Number(m.real_quote_reserves ?? c.realQuote);
    touched.add(c.mint);
  }
  for (const f of (batch.fills as Json[]) ?? []) {
    const id = String(f.client_id ?? "");
    const pend = pendingById.get(id);
    if (pend) {
      pendingById.delete(id);
      if (pend.side === "buy") pendingBuy.delete(pend.mint);
      else pendingSell.delete(pend.mint);
    }
  }
  const account = (batch.account as Json) ?? {};
  cashLamports = BigInt(String(account.cash_lamports ?? "0"));
  const seen = new Set<string>();
  for (const pos of (account.positions as Json[]) ?? []) {
    const mint = String(pos.mint ?? "");
    const tokens = BigInt(String(pos.token_amount ?? "0"));
    if (tokens <= 0n) continue;
    seen.add(mint);
    const prev = holdings.get(mint);
    holdings.set(mint, {
      tokens,
      costLamports: BigInt(String(pos.cost_lamports ?? "0")),
      entryTs: prev?.entryTs ?? nowTs,
      bestGain: prev?.bestGain ?? -1,
    });
  }
  for (const mint of [...holdings.keys()]) {
    if (!seen.has(mint)) {
      holdings.delete(mint);
      const c = coins.get(mint);
      if (c) c.lastExitTs = nowTs;
    }
  }

  // Exits first: freeing a slot matters more than opening a new one.
  for (const [mint, h] of holdings) {
    if (orders.length >= maxOrdersPerBatch) break;
    if (pendingSell.has(mint)) continue;
    const c = coins.get(mint);
    if (!c || c.complete) continue;
    if (exitReason(c, h)) {
      const id = `s${++orderSeq}`;
      orders.push({
        side: "sell",
        client_id: id,
        mint,
        token_amount: h.tokens.toString(),
        max_slippage_bps: P.sellSlippageBps,
      });
      pendingSell.add(mint);
      pendingById.set(id, { mint, side: "sell" });
    }
  }

  // Entries: only coins that traded in this batch can newly qualify.
  let committed = holdings.size + pendingBuy.size;
  if (committed < maxOpen) {
    const candidates: { c: Coin; score: number }[] = [];
    for (const mint of touched) {
      if (holdings.has(mint) || pendingBuy.has(mint)) continue;
      const c = coins.get(mint);
      if (!c) continue;
      if (entrySignal(c)) {
        const f = flowStats(c, P.flowWindowSec);
        candidates.push({ c, score: f.buySol / (f.sellSol + 0.05) + f.buyers * 0.1 });
      }
    }
    candidates.sort((a, b) => b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));
    for (const { c } of candidates) {
      if (committed >= maxOpen || orders.length >= maxOrdersPerBatch) break;
      const capSol = (c.realQuote / LAMPORTS) * (maxOrderBps / 10_000);
      const sizeSol = Math.min(capSol * 0.98, P.maxBuySol, Number(cashLamports) / LAMPORTS / 4);
      if (sizeSol < P.minBuySol) continue;
      const lamports = BigInt(Math.floor(sizeSol * LAMPORTS));
      const id = `b${++orderSeq}`;
      orders.push({
        side: "buy",
        client_id: id,
        mint: c.mint,
        quote_lamports: lamports.toString(),
        max_slippage_bps: P.buySlippageBps,
      });
      pendingBuy.add(c.mint);
      pendingById.set(id, { mint: c.mint, side: "buy" });
      c.entries++;
      committed++;
    }
  }
  return orders;
}

async function main(): Promise<void> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of process.stdin) {
    buffer += decoder.decode(chunk as Uint8Array, { stream: true });
    let nl = buffer.indexOf("\n");
    while (nl >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      nl = buffer.indexOf("\n");
      if (!line) continue;
      const msg = JSON.parse(line) as Json;
      if (msg.type === "hello") {
        const caps = (msg.caps as Json) ?? {};
        maxOpen = Number(caps.max_open_positions ?? 5);
        maxOrderBps = Number(caps.max_order_bps_of_real_reserve ?? 100);
        maxOrdersPerBatch = Number(caps.max_orders_per_batch ?? 16);
        const capital = (msg.capital as Json) ?? {};
        cashLamports = BigInt(String(capital.lamports ?? "0"));
      } else if (msg.type === "batch") {
        const orders = decide(msg);
        process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
      } else if (msg.type === "done") {
        return;
      }
    }
  }
}

await main();
