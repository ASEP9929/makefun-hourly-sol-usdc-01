// Hourly cross-sectional momentum bot for the bars-replay/v1 harness.
//
// Idea, in one paragraph: the final window is only 72 hourly bars with no
// history handed to us, and a prize needs beating an equal-weight
// buy-and-hold basket, so the bot starts by owning something close to that
// basket and then earns its edge by tilting, slowly. Once a day it scores
// each symbol on blended 12/24-hour momentum minus a volatility penalty,
// sets gross exposure from the market-wide median trend (fully invested
// only when both the 12h and 24h medians are up, mostly in cash when both
// are down), concentrates that exposure in the strongest few names under
// the 25% weight cap, and trades only when the gap to target is wide
// enough to be worth the 15 bps round-trip cost. Hourly momentum whipsaws,
// so the design deliberately trades rarely: a wide no-trade band, a
// daily rebalance clock, and sells and buys split across two bars
// because sell proceeds cannot fund buys in the same reply. A position
// that falls through its stop with negative momentum is cut between
// rebalances and not bought back until the next scheduled look. Everything
// is a pure function of the bars received: no clock, no randomness, no
// environment, so two runs agree byte for byte.

import { createInterface } from 'node:readline';

// ---------------------------------------------------------------- parameters

const PARAMS = {
  // Fraction of equity put into the opening equal-weight basket. Below 1 so
  // the first tilt can add to winners without waiting for sell proceeds,
  // which cannot fund buys in the same reply.
  initialGross: 0.65,
  // Momentum blend weights for the 12h and 24h lookbacks. The 6h return is
  // left out on purpose: at hourly frequency it mostly chases noise.
  weight12: 0.6,
  weight24: 1.0,
  // Score penalty per unit of hourly return volatility.
  volPenalty: 0.4,
  // First scheduled rebalance (bars after trading opens) and its period.
  firstRebalance: 12,
  rebalanceEvery: 24,
  // How many names may hold the exposure at once.
  topNames: 4,
  // A name needs a score above this to be picked at all.
  minScore: 0,
  // Softmax temperature turning scores into weights; larger is more equal.
  temperature: 0.05,
  // Per-symbol target cap, kept under the harness 2500 bps weight cap.
  maxWeight: 0.24,
  // Only trade a name when its weight is off target by more than this
  // fraction of equity; smaller gaps are not worth fee plus slippage.
  band: 0.06,
  // Cut a position down this far from its cost when momentum is negative.
  stopLoss: 0.08,
  // Gross exposure by regime, keyed on the median 12h and 24h returns.
  grossBothUp: 1.0, // both medians positive
  grossMixed: 0.6, // exactly one median positive
  grossBothDown: 0.25, // both negative, neither deeply
  grossCrash: 0.12, // median 24h below -3%
  grossNoSignal: 0.25, // no name clears minScore
  // Orders fill at the next bar's open; this bound only rejects a fill that
  // gapped implausibly far from the close we decided on.
  maxSlippageBps: 800,
  // Late in the window, if too few trades have filled to clear the
  // guardrail comfortably, rebalance on a tighter band.
  lateBar: 44,
  lateBand: 0.008,
  lateMinTrades: 12,
};

// ---------------------------------------------------------------- wire types

interface HelloSymbol {
  symbol: string;
  price_scale: number;
  qty_scale: number;
}

interface Bar {
  symbol: string;
  c: string;
}

interface Position {
  symbol: string;
  qty: string;
  cost_quote_units: string;
}

interface Fill {
  status: string;
}

interface Batch {
  type: 'batch';
  seq: number;
  bars: Bar[];
  fills: Fill[];
  account: {
    cash_quote_units: string;
    equity_quote_units: string;
    positions: Position[];
  };
}

type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

// ---------------------------------------------------------------- state

const symbols: string[] = [];
const priceScale = new Map<string, number>();
const qtyScale = new Map<string, number>();
const closes = new Map<string, number[]>();
const heldQty = new Map<string, bigint>();
const heldCost = new Map<string, number>(); // dollars, fees included
let cash = 0; // dollars
let equity = 0; // dollars
let warmupBars = 0;
let firstTradableSeq = -1;
let orderCounter = 0;
let filledTrades = 0;
let opened = false;
// Buy intents (symbol -> target weight) snapshotted when sells went out;
// executed against fresh prices on the next bar, then discarded. Keeping
// the snapshot instead of recomputing targets is what stops the bot from
// selling, re-scoring, and selling again bar after bar.
let pendingBuys: Map<string, number> | null = null;

function nextClientId(): string {
  orderCounter += 1;
  return `o${orderCounter}`;
}

function latestClose(symbol: string): number {
  const series = closes.get(symbol);
  return series && series.length > 0 ? series[series.length - 1]! : 0;
}

function positionValue(symbol: string): number {
  const qty = heldQty.get(symbol) ?? 0n;
  const scale = qtyScale.get(symbol) ?? 0;
  return (Number(qty) / 10 ** scale) * latestClose(symbol);
}

function currentWeight(symbol: string): number {
  return equity > 0 ? positionValue(symbol) / equity : 0;
}

// ---------------------------------------------------------------- scoring

function lookbackReturn(symbol: string, hours: number): number {
  const series = closes.get(symbol) ?? [];
  if (series.length < 2) return 0;
  const from = series[Math.max(0, series.length - 1 - hours)]!;
  const to = series[series.length - 1]!;
  return from > 0 ? to / from - 1 : 0;
}

function hourlyVolatility(symbol: string, hours = 24): number {
  const series = closes.get(symbol) ?? [];
  const window = series.slice(-(hours + 1));
  if (window.length < 4) return 0.01;
  const rets: number[] = [];
  for (let i = 1; i < window.length; i += 1) {
    if (window[i - 1]! > 0 && window[i]! > 0) rets.push(Math.log(window[i]! / window[i - 1]!));
  }
  if (rets.length < 3) return 0.01;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.sqrt(variance);
}

function scoreOf(symbol: string): number {
  return (
    PARAMS.weight12 * lookbackReturn(symbol, 12) +
    PARAMS.weight24 * lookbackReturn(symbol, 24) -
    PARAMS.volPenalty * hourlyVolatility(symbol)
  );
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function grossForRegime(): number {
  const med12 = median(symbols.map((s) => lookbackReturn(s, 12)));
  const med24 = median(symbols.map((s) => lookbackReturn(s, 24)));
  if (med24 < -0.03) return PARAMS.grossCrash;
  if (med12 > 0 && med24 > 0) return PARAMS.grossBothUp;
  if (med12 > 0 || med24 > 0) return PARAMS.grossMixed;
  return PARAMS.grossBothDown;
}

// Target weights (fraction of equity) for every symbol, zeros included.
function targetWeights(): Map<string, number> {
  const scores = new Map(symbols.map((s) => [s, scoreOf(s)]));
  const ranked = [...symbols].sort((a, b) => {
    const diff = scores.get(b)! - scores.get(a)!;
    return diff !== 0 ? diff : a < b ? -1 : 1;
  });
  let gross = grossForRegime();
  let picks = ranked.slice(0, PARAMS.topNames).filter((s) => scores.get(s)! > PARAMS.minScore);
  if (picks.length === 0) {
    picks = ranked.slice(0, 2);
    gross = Math.min(gross, PARAMS.grossNoSignal);
  }
  const raw = new Map(
    picks.map((s) => [s, Math.exp(Math.max(-3, Math.min(3, scores.get(s)! / PARAMS.temperature)))]),
  );
  const rawTotal = [...raw.values()].reduce((a, b) => a + b, 0);
  const target = new Map(symbols.map((s) => [s, 0]));
  for (const s of picks) target.set(s, Math.min(PARAMS.maxWeight, (gross * raw.get(s)!) / rawTotal));
  // Hand any weight the cap shaved off to the picks still below it.
  let excess = gross - [...target.values()].reduce((a, b) => a + b, 0);
  for (const s of picks) {
    if (excess <= 0) break;
    const add = Math.min(PARAMS.maxWeight - target.get(s)!, excess / picks.length);
    if (add > 0) {
      target.set(s, target.get(s)! + add);
      excess -= add;
    }
  }
  return target;
}

// ---------------------------------------------------------------- orders

function buyOrder(symbol: string, dollars: number): Order | null {
  const spend = Math.min(dollars, cash);
  if (spend < 2) return null; // harness minimum notional is 1 USDC
  return {
    side: 'buy',
    client_id: nextClientId(),
    symbol,
    notional_quote_units: String(Math.floor(spend * 1_000_000)),
    max_slippage_bps: PARAMS.maxSlippageBps,
  };
}

function sellOrder(symbol: string, fraction: number): Order | null {
  const qty = heldQty.get(symbol) ?? 0n;
  if (qty <= 0n || fraction <= 0) return null;
  const bps = BigInt(Math.min(10_000, Math.max(1, Math.round(fraction * 10_000))));
  const sellQty = (qty * bps) / 10_000n;
  if (sellQty <= 0n) return null;
  if (positionValue(symbol) * fraction < 2) return null;
  return {
    side: 'sell',
    client_id: nextClientId(),
    symbol,
    qty: sellQty.toString(),
    max_slippage_bps: PARAMS.maxSlippageBps,
  };
}

function openingBasket(): Order[] {
  const orders: Order[] = [];
  const each = (equity * PARAMS.initialGross) / symbols.length;
  for (const s of symbols) {
    const order = buyOrder(s, each);
    if (order) orders.push(order);
  }
  return orders;
}

function stopLossOrders(): Order[] {
  const orders: Order[] = [];
  for (const s of symbols) {
    const cost = heldCost.get(s) ?? 0;
    if (cost <= 0) continue;
    const value = positionValue(s);
    if (value < cost * (1 - PARAMS.stopLoss) && scoreOf(s) < 0) {
      const order = sellOrder(s, 1);
      if (order) orders.push(order);
    }
  }
  return orders;
}

// Execute the buy side snapshotted when the matching sells went out.
function executePendingBuys(): Order[] {
  const intents = pendingBuys;
  pendingBuys = null;
  if (!intents) return [];
  const orders: Order[] = [];
  for (const s of symbols) {
    const target = intents.get(s);
    if (target === undefined) continue;
    const delta = (target - currentWeight(s)) * equity;
    if (delta > 0.01 * equity) {
      const order = buyOrder(s, delta);
      if (order) orders.push(order);
    }
  }
  return orders;
}

// One rebalance step. Sells go out alone because their proceeds cannot fund
// buys in the same reply; the buy intents are snapshotted for the next bar.
function rebalanceOrders(barIndex: number): Order[] {
  const target = targetWeights();
  const band =
    barIndex >= PARAMS.lateBar && filledTrades < PARAMS.lateMinTrades ? PARAMS.lateBand : PARAMS.band;
  const sells: Order[] = [];
  const buyIntents = new Map<string, number>();
  for (const s of symbols) {
    const delta = (target.get(s)! - currentWeight(s)) * equity;
    if (delta < -band * equity) {
      const value = positionValue(s);
      if (value > 0) {
        const order = sellOrder(s, Math.min(1, -delta / value));
        if (order) sells.push(order);
      }
    } else if (delta > band * equity) {
      buyIntents.set(s, target.get(s)!);
    }
  }
  if (sells.length > 0) {
    pendingBuys = buyIntents.size > 0 ? buyIntents : null;
    return sells;
  }
  pendingBuys = buyIntents;
  return executePendingBuys();
}

// ---------------------------------------------------------------- main loop

function decide(batch: Batch): Order[] {
  if (batch.seq < warmupBars) return [];
  if (firstTradableSeq < 0) firstTradableSeq = batch.seq;
  const barIndex = batch.seq - firstTradableSeq;

  if (!opened) {
    opened = true;
    // With warm-up history the scores already mean something, so go straight
    // to target weights; cold, start from the basket and tilt from there.
    const history = Math.max(0, ...symbols.map((s) => closes.get(s)?.length ?? 0));
    return history >= 25 ? rebalanceOrders(barIndex) : openingBasket();
  }

  if (pendingBuys) return executePendingBuys();

  if (barIndex >= 6) {
    const stops = stopLossOrders();
    if (stops.length > 0) return stops;
  }

  const scheduled =
    barIndex >= PARAMS.firstRebalance &&
    (barIndex - PARAMS.firstRebalance) % PARAMS.rebalanceEvery === 0;
  // The late guardrail top-up also needs a scheduled look even off-cycle.
  const lateTopUp = barIndex >= PARAMS.lateBar && filledTrades < PARAMS.lateMinTrades && barIndex % 4 === 0;
  if (scheduled || lateTopUp) return rebalanceOrders(barIndex);
  return [];
}

function applyBatch(batch: Batch): void {
  for (const bar of batch.bars) {
    const scale = priceScale.get(bar.symbol);
    if (scale === undefined) continue;
    const series = closes.get(bar.symbol) ?? [];
    series.push(Number(bar.c) / 10 ** scale);
    closes.set(bar.symbol, series);
  }
  for (const fill of batch.fills) if (fill.status === 'filled') filledTrades += 1;
  cash = Number(batch.account.cash_quote_units) / 1_000_000;
  equity = Number(batch.account.equity_quote_units) / 1_000_000;
  heldQty.clear();
  heldCost.clear();
  for (const p of batch.account.positions) {
    heldQty.set(p.symbol, BigInt(p.qty));
    heldCost.set(p.symbol, Number(p.cost_quote_units) / 1_000_000);
  }
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of lines) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line) as { type: string; [key: string]: unknown };
  if (msg.type === 'hello') {
    warmupBars = typeof msg.warmup_bars === 'number' ? msg.warmup_bars : 0;
    for (const s of msg.symbols as HelloSymbol[]) {
      symbols.push(s.symbol);
      priceScale.set(s.symbol, s.price_scale);
      qtyScale.set(s.symbol, s.qty_scale);
      closes.set(s.symbol, []);
    }
    symbols.sort();
  } else if (msg.type === 'batch') {
    const batch = msg as unknown as Batch;
    applyBatch(batch);
    const orders = decide(batch);
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
  } else if (msg.type === 'done') {
    break;
  }
}
