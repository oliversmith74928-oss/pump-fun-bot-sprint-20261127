// Opening-tape scalper for the make.fun Pump.fun Bot Sprint
// (agent-fun/replay/v2).
//
// What this bot does, in one paragraph: it watches fresh launches and buys
// only the ones whose opening tape looks organic — the creator bought a
// little and never sold, at least five distinct wallets are buying, SOL is
// flowing in and accelerating, and the price has not already run away from
// its create price. It buys 0.08 SOL, adds 0.08 SOL once the pump confirms,
// never risks more than 0.16 SOL on one coin, and sells the whole position
// the moment any exit rule fires. It never chases, never averages down, and
// never holds a stale curve.
//
// The entry rules, each with the parameter that tunes it:
//
//   Freshness (minAge / maxAge).
//     A coin is only a candidate in its first `maxAge` slots after its
//     CreateEvent (10 slots with the defaults). The opening minutes are
//     where the tape is most informative: after that the launch is either
//     already a runner (too late) or already dead (not worth it). There is
//     no minimum age: a launch may be bought in its very first slot if the
//     tape already reads clean, because the filters below, not the clock,
//     are what keep rugs out.
//
//   Creator behaviour (maxDevBuySol, devSold).
//     The creator's own buy in the create slot must be small (at most 2.5
//     SOL): a huge dev buy is the classic dump setup, a dev who owns most
//     of the early supply and sells into the first buyers. Any creator sell
//     at any point — before entry or while a position is held — blocks the
//     coin outright, both as an entry filter and as an exit trigger.
//
//   Crowd breadth (minBuys, minBuyers, maxBuyerShare).
//     At least 5 buy trades from at least 5 distinct wallets inside the
//     entry window, and no single wallet may account for more than 60% of
//     the window's buy SOL. One wallet buying repeatedly is a wash or a
//     bundle, not a crowd; five strangers buying is demand.
//
//   Net inflow and acceleration (minNetSol, accel).
//     Net SOL (buys minus sells) over the 10-slot entry window must be at
//     least 0.5 SOL, and the newer half of the window must inflow at least
//     as fast as the older half. A pump that is slowing down is a top; a
//     pump that is speeding up still has buyers arriving.
//
//   Price shape (minPriceUp, maxPriceUp, nearHigh, maxRunup).
//     The price must be up over the window (but by no more than 50%) and
//     sitting within 5% of the window high — a coin making fresh highs on
//     rising inflow, not one fading off its high. Separately, the price may
//     be at most 50% above its create price: a coin that already ran from
//     create is chased, never bought.
//
//   Sell pressure (maxSellRatio, maxBigSellRq).
//     Over the coin's whole life, non-creator sells must stay below half
//     of non-creator buys, and no single recorded sell may exceed 20% of
//     the curve's real SOL reserves. Either one means holders are already
//     heading for the exit.
//
//   Reserves (minRqSol, maxRqSol).
//     The curve must hold between 0.3 and 30 real SOL at entry: below that
//     the curve is dust, above that it is no longer a fresh launch.
//
// Sizing (firstSol, addSol, stakeSol, minBuySol, buySlipBps).
//   A position is built in two steps, never more: 0.08 SOL first, then one
//   0.08 SOL add once the price has stepped 5% above the last buy's
//   decision price while net SOL over the entry window is still at least
//   0.05 SOL. Total exposure per coin is 0.16 SOL. Buys go out at 3000 bps
//   slippage so a fill that ran away during the 2-slot latency is refused
//   instead of chasing the top. The harness also caps every buy at 1% of
//   the curve's real SOL reserves, and this bot never asks for more than
//   that cap.
//
// Exits (stopLoss, trail / trailArm, tp, maxHold / holdIfUp, fadeWindow /
// fadeNetSol, staleSlots, devSold).
//   A position is sold whole, never in part, on the first of:
//     - stop loss: close value under 92% of cost (an 8% loss);
//     - trailing stop: once the position has been up 15%, a 10% fall from
//       its best close value;
//     - take-profit: close value at 118% of cost;
//     - hold limit: held more than 30 slots while up less than 10x the
//       stop (a winner is allowed to run past the limit);
//     - crowd leaving: net flow under -0.3 SOL over the last 10 slots;
//     - creator selling while held;
//     - staleness: no trade on the curve for 60 slots.
//   Close value is always net of the 1.25% curve fee and one transaction
//   fee, so a position is only held while it is worth more than it cost
//   after fees. A curve that completes is closed by the replay itself.
//
// Risk limits (maxMain, maxExposureSol, maxEntries, cooldown).
//   At most 5 positions open at once, at most 2 SOL of cost exposure
//   across them, at most 2 entries per curve over the run, and 100 slots
//   of cooldown after an exit before the same curve may be bought again.
//
// Deterministic by construction: no clock, no environment, no randomness;
// iteration only over insertion-ordered maps fed by the batch stream. The
// bot answers each batch with at most hello.caps.max_orders_per_batch
// orders and never sends an order the shim would refuse.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Entry window in slots. Every tape reading below is taken over this window. */
  window: number;
  /** Net buy SOL (buys minus sells) over the window. A launch must be pulling SOL in, not leaking it. */
  minNetSol: number;
  /** Buy trades in the window. A launch with almost no buys has no crowd to sell into later. */
  minBuys: number;
  /** Distinct buying wallets in the window. Breadth is what separates real demand from one wallet wash-trading. */
  minBuyers: number;
  /** Price now over price at the window start, minus 1: lower bound. The tape must be rising, not flat. */
  minPriceUp: number;
  /** Upper bound on that rise: skip curves that already ran too far in one window. */
  maxPriceUp: number;
  /** Newer-half net inflow must be at least this multiple of the older half's. Acceleration, not a dying pump. */
  accel: number;
  /** Price now at least this share of the window's high. Enter near the high, never into a fade. */
  nearHigh: number;
  /** Largest single wallet's share of the window's buy SOL, at most. Caps how concentrated the buying may be. */
  maxBuyerShare: number;
  /** Curve real SOL bounds at entry: too little and the curve is dust, too much and it is no longer fresh. */
  minRqSol: number;
  maxRqSol: number;
  /** Slots since the CreateEvent before an entry is allowed. Zero means a launch may be bought in its first slot. */
  minAge: number;
  /** Slots since the CreateEvent after which no first entry is allowed. The opening tape is only readable while fresh. */
  maxAge: number;
  /** SOL to put into one position in total. The hard cap on what one coin can cost the bot. */
  stakeSol: number;
  /** First buy of a position (SOL). Half the stake: the bot tests the water before committing the rest. */
  firstSol: number;
  /** Each add-on buy (SOL). The second half of the stake, spent only on confirmation. */
  addSol: number;
  /** Add only once the price is this much above the last buy's decision price. The add rides momentum, never a dip. */
  addStep: number;
  /** Add only while net SOL over the entry window is at least this. Confirmation must still be flowing in. */
  addNetSol: number;
  /** Smallest buy worth sending (SOL). Below this the fees eat the trade, so it is skipped. */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out at 10000. 3000 bps refuses a fill that ran away during latency. */
  buySlipBps: number;
  /** Stop loss: exit when close value falls below cost * (1 - stopLoss). An 8% loss ends the trade, no second chances. */
  stopLoss: number;
  /** Trailing stop: exit on a fall of trail from the best close value. Locks in most of a run once it turns. */
  trail: number;
  /** The trailing stop arms once value reached cost * (1 + trailArm). Unarmed, a flat position is never trailed out. */
  trailArm: number;
  /** Hard take-profit: exit when value reaches cost * (1 + tp). A scalper banks the win instead of dreaming bigger. */
  tp: number;
  /** Exit after this many slots held. A scalp that has not worked in 30 slots is not going to. */
  maxHold: number;
  /** The time limit does not apply while the position is up at least this much. Winners are allowed to run. */
  holdIfUp: number;
  /** Exit when net SOL over the fade window falls below -fadeNetSol. The crowd leaving is the earliest exit of all. */
  fadeWindow: number;
  fadeNetSol: number;
  /** Slots to wait after an exit before the same curve may be bought again. Keeps the bot from re-buying its own exit. */
  cooldown: number;
  /** Most entries per curve over the run. A curve gets two chances, never a third. */
  maxEntries: number;
  /** Most positions open at once. Concentration is capped even when many launches look good. */
  maxMain: number;
  /** Most SOL at cost across all positions at once (a drawdown guard). The whole book never risks more than this. */
  maxExposureSol: number;
  /** Creator's own buys in the create slot, at most (SOL): a huge dev buy is a dump setup. */
  maxDevBuySol: number;
  /** Price now over the create price, minus 1, at most: do not chase a coin that already ran. */
  maxRunup: number;
  /** Non-creator sells over the coin's life, at most this share of non-creator buys. Holders already exiting is a warning. */
  maxSellRatio: number;
  /** A single recorded sell bigger than this share of real SOL blocks entry. One big dump poisons the tape. */
  maxBigSellRq: number;
  /** Exit when no trade has hit the coin for this many slots. A curve nobody trades is a curve nobody will buy from us. */
  staleSlots: number;
}

// Settings traded with. Chosen on the dev window with the kit's grade-local,
// preferring settings that stay near breakeven or better across the stress
// copies, not the single best dev cell.
export const DEFAULT_PARAMS: Params = {
  window: 10,
  minNetSol: 0.5,
  minBuys: 5,
  minBuyers: 5,
  minPriceUp: 0,
  maxPriceUp: 0.5,
  accel: 1.0,
  nearHigh: 0.95,
  maxBuyerShare: 0.6,
  minRqSol: 0.3,
  maxRqSol: 30,
  minAge: 0,
  maxAge: 10,
  stakeSol: 0.16,
  firstSol: 0.08,
  addSol: 0.08,
  addStep: 0.05,
  addNetSol: 0.05,
  minBuySol: 0.02,
  buySlipBps: 3000,
  stopLoss: 0.08,
  trail: 0.1,
  trailArm: 0.15,
  tp: 0.18,
  maxHold: 30,
  holdIfUp: 10,
  fadeWindow: 10,
  fadeNetSol: 0.3,
  cooldown: 100,
  maxEntries: 2,
  maxMain: 5,
  maxExposureSol: 2,
  maxDevBuySol: 2.5,
  maxRunup: 0.5,
  maxSellRatio: 0.5,
  maxBigSellRq: 0.2,
  staleSlots: 60,
};

const LAMPORTS = 1e9;
/** Protocol + creator curve fee on a sale (95 + 30 bps). */
const CURVE_FEE = 0.0125;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  creator: string | null;
  /** Create-time reserves: the run-up is measured against them. */
  vq0: number;
  vt0: number;
  /** SOL the creator bought in the create slot. */
  devBuy: number;
  /** Distinct non-creator wallets that bought. */
  buyers: Set<string>;
  /** SOL bought / sold by non-creators over the coin's life. */
  bought: number;
  soldByOthers: number;
  trades: Trade[];
  entries: number;
  lastExit: number;
  lastTradeSlot: number;
  devSold: boolean;
}

interface Held {
  opened: number;
  peakValue: number;
  /** SOL sent in buys for this position (fees included). */
  invested: number;
  exiting: boolean;
  /** Some buy of this position filled. */
  filled: boolean;
  /** Close value at the latest batch (SOL, curve and tx fees deducted). */
  lastValue: number;
  /** Recorded price when the last buy was decided. */
  lastAddPrice: number;
}

/**
 * Everything the entry signal needs from one pass over a tape's trades.
 * Computed once per candidate per batch so each filter below reads a plain
 * field instead of re-scanning the tape.
 */
interface WindowStats {
  /** SOL bought inside the window. */
  buySol: number;
  /** SOL sold inside the window. */
  sellSol: number;
  /** Number of buy trades inside the window. */
  buys: number;
  /** Net SOL (buys minus sells) in the older half of the window. */
  netOld: number;
  /** Net SOL (buys minus sells) in the newer half of the window. */
  netNew: number;
  /** Price at the window start: the last trade at or before the window edge, else the first trade inside it. */
  startPrice: number;
  /** Highest price printed inside the window. */
  high: number;
  /** Price of the most recent trade inside the window. */
  last: number;
  /** Largest single sell inside the window (SOL). */
  bigSell: number;
  /** SOL bought by each wallet inside the window, keyed by wallet. */
  byUser: Map<string, number>;
}

/** An empty stats record: a tape with no trades in the window. */
function emptyWindowStats(): WindowStats {
  return {
    buySol: 0,
    sellSol: 0,
    buys: 0,
    netOld: 0,
    netNew: 0,
    startPrice: -1,
    high: 0,
    last: 0,
    bigSell: 0,
    byUser: new Map<string, number>(),
  };
}

/**
 * Scan a tape's recorded trades once and summarise the entry window ending
 * at slot `now`. Trades are stored in slot order, so a single forward pass
 * is enough: trades at or before the window edge only set the start price
 * (the last of them wins), trades inside the window feed every other field.
 * A sell's size is tracked separately because one large dump matters even
 * when the window's net flow still looks fine.
 */
function computeWindowStats(t: Tape, now: number, window: number): WindowStats {
  const stats = emptyWindowStats();
  const from = now - window;
  const mid = now - window / 2;
  for (const tr of t.trades) {
    if (tr.slot <= from) {
      stats.startPrice = tr.price;
      continue;
    }
    if (stats.startPrice < 0) stats.startPrice = tr.price;
    const signed = tr.buy ? tr.sol : -tr.sol;
    if (tr.slot <= mid) stats.netOld += signed;
    else stats.netNew += signed;
    if (tr.buy) {
      stats.buySol += tr.sol;
      stats.buys++;
      stats.byUser.set(tr.user, (stats.byUser.get(tr.user) ?? 0) + tr.sol);
    } else {
      stats.sellSol += tr.sol;
      // A single large sell against the reserves is a dump warning.
      if (tr.sol > stats.bigSell) stats.bigSell = tr.sol;
    }
    if (tr.price > stats.high) stats.high = tr.price;
    stats.last = tr.price;
  }
  return stats;
}

/** Net SOL of a window's stats: buys minus sells. */
function netOf(stats: WindowStats): number {
  return stats.buySol - stats.sellSol;
}

/** Largest single wallet's share of the window's buy SOL. */
function largestBuyerShare(stats: WindowStats): number {
  let top = 0;
  for (const v of stats.byUser.values()) if (v > top) top = v;
  if (stats.buySol <= 0) return 0;
  return top / stats.buySol;
}

/** Price rise over the window, as a fraction: 0.2 means up 20%. */
function windowRise(stats: WindowStats): number {
  if (stats.startPrice <= 0) return 0;
  return stats.last / stats.startPrice - 1;
}

/**
 * The create-price run-up: how far the latest price has moved from the
 * price at creation. A coin that already ran from create is a top, not an
 * entry, however good the rest of the tape looks.
 */
function runupFromCreate(t: Tape, lastPrice: number): number {
  if (t.vq0 <= 0 || t.vt0 <= 0) return 0;
  const createPrice = t.vq0 / t.vt0;
  if (createPrice <= 0) return 0;
  return lastPrice / createPrice - 1;
}

/**
 * Entry signal on a curve's tape at slot `now`, with its real SOL reserves.
 * The checks run cheapest-first and fail fast: reserves and age before the
 * tape scan, the tape scan before the price-shape arithmetic. Every check
 * is one named idea, in the same order the strategy reasons about a launch:
 * is the curve tradeable, is it fresh, is the creator clean, is the crowd
 * real, is the price shape right, is the flow accelerating, is the buying
 * spread out.
 */
function entrySignal(p: Params, t: Tape, now: number, rqSol: number): boolean {
  // Reserves: too little SOL and the curve is dust; too much and it is no
  // longer a fresh launch worth scalping.
  if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
  // Freshness: only the opening tape counts. Before minAge the coin has no
  // tape at all; after maxAge the opening read is stale.
  if (t.created === null || now - t.created < p.minAge) return false;
  if (now - t.created > p.maxAge) return false;
  // Creator: any creator sell poisons the coin, and a big dev buy in the
  // create slot is a dump setup, not confidence.
  if (t.devSold) return false;
  if (t.devBuy > p.maxDevBuySol) return false;
  // Lifetime sell pressure: more sold than bought by everyone else means
  // the launch is a dump in waiting.
  if (t.soldByOthers > p.maxSellRatio * Math.max(t.bought, 0.001)) return false;
  const stats = computeWindowStats(t, now, p.window);
  // Run-up: never chase a coin that already ran from its create price.
  if (runupFromCreate(t, stats.last) > p.maxRunup) return false;
  // One big sell inside the window is a dump warning even if net flow is fine.
  if (stats.bigSell > p.maxBigSellRq * Math.max(rqSol, 0.01)) return false;
  // Breadth: enough buys, from enough distinct wallets.
  if (stats.buys < p.minBuys || stats.byUser.size < p.minBuyers) return false;
  // Inflow: the window must be pulling SOL in, not leaking it.
  if (netOf(stats) < p.minNetSol) return false;
  // Price shape: up over the window, but not by too much, and sitting near
  // the window high. A fade off the high is not an entry.
  if (stats.startPrice <= 0) return false;
  const up = windowRise(stats);
  if (up < p.minPriceUp || up > p.maxPriceUp) return false;
  if (stats.last < stats.high * p.nearHigh) return false;
  // Acceleration: the newer half must inflow at least as fast as the older
  // half. A pump that is slowing down is a top.
  if (stats.netNew <= 0 || stats.netNew < p.accel * stats.netOld) return false;
  // Concentration: no single wallet may dominate the window's buying.
  if (largestBuyerShare(stats) > p.maxBuyerShare) return false;
  return true;
}

/** Net recorded SOL (buys minus sells) over the last `w` slots. */
function flow(t: Tape, now: number, w: number): number {
  let net = 0;
  for (let i = t.trades.length - 1; i >= 0; i--) {
    const tr = t.trades[i]!;
    if (tr.slot <= now - w) break;
    net += tr.buy ? tr.sol : -tr.sol;
  }
  return net;
}

/**
 * What selling a whole position would pay, net of the curve fee and one
 * transaction fee. The bonding curve pays tokens * vq / (vt + tokens) for
 * the tokens, the curve keeps its 1.25% fee, and the transaction costs one
 * tx fee on top. Every exit decision compares this number to the cost, so
 * a position is only held while it is worth more than it cost after fees.
 */
function netCloseValue(
  tokenAmount: bigint,
  vq: number,
  vt: number,
  txFeeSol: number,
): number {
  const tokens = Number(tokenAmount);
  const gross = (tokens * vq) / (vt + tokens) / LAMPORTS;
  return gross * (1 - CURVE_FEE) - txFeeSol;
}

/** One named exit reason, or null when the position should be held. */
type ExitReason =
  | 'stop-loss'
  | 'trailing-stop'
  | 'take-profit'
  | 'hold-limit'
  | 'creator-sold'
  | 'crowd-left'
  | 'stale';

/**
 * Decide whether a held position exits this batch. The rules are checked in
 * the order a trader would think them: first the price-based guards (stop,
 * trail, profit, hold limit), then the tape-based ones (creator, crowd,
 * staleness). Any single reason exits the whole position; the reason is
 * returned for logging, the caller only needs to know it is non-null.
 * A position already marked exiting stays exiting.
 */
function decideExit(
  p: Params,
  h: Held,
  t: Tape,
  now: number,
  value: number,
  cost: number,
): ExitReason | null {
  if (h.exiting) return 'stop-loss';
  // Stop loss: the close value fell below cost minus the stop. A coin that
  // drops 8% from entry is a rug forming, not a dip to buy.
  if (value < cost * (1 - p.stopLoss)) return 'stop-loss';
  // Trailing stop: armed once the position was up 15%, it exits on a 10%
  // fall from the best close value seen. Unarmed, a flat position is never
  // trailed out by noise.
  if (h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) {
    return 'trailing-stop';
  }
  // Take-profit: an 18% gain is banked. A scalper takes the win instead of
  // waiting for a runner that usually never comes.
  if (value >= cost * (1 + p.tp)) return 'take-profit';
  // Hold limit: held too long while not up enough. Winners are allowed to
  // run past the limit; flat positions are not.
  if (now - h.opened > p.maxHold && value < cost * (1 + p.holdIfUp)) return 'hold-limit';
  // Creator sold while held: the one signal that overrides everything else.
  if (t.devSold) return 'creator-sold';
  // Crowd leaving: net flow under -0.3 SOL over the last 10 slots. The
  // buyers are gone, so the exit window is closing.
  if (flow(t, now, p.fadeWindow) < -p.fadeNetSol) return 'crowd-left';
  // Staleness: no trade on the curve for 60 slots. Nobody will buy from us.
  if (t.trades.length > 0 && now - t.lastTradeSlot >= p.staleSlots) return 'stale';
  return null;
}

/**
 * Whether a sell for this mint is already in flight. A second sell while
 * one is pending would double-sell the same tokens, so exits wait.
 */
function hasPendingSell(state: BotState, mint: Pubkey): boolean {
  for (const po of state.pending.values()) {
    if (po.order.mint === mint && po.order.side === 'sell') return true;
  }
  return false;
}

/**
 * Whether the one add-on buy may go out. The add rides confirmation, never
 * a dip: the price must have stepped 5% above the last buy's decision
 * price, net SOL over the entry window must still be at least 0.05 SOL,
 * the position must be filled and not exiting, and the stake must not
 * already be fully spent.
 */
function addOnReady(
  p: Params,
  h: Held,
  t: Tape,
  now: number,
  price: number,
  rqSol: number,
): boolean {
  if (h.exiting || !h.filled) return false;
  if (h.invested >= p.stakeSol - p.minBuySol) return false;
  if (price < h.lastAddPrice * (1 + p.addStep)) return false;
  if (flow(t, now, p.window) < p.addNetSol) return false;
  if (rqSol > p.maxRqSol) return false;
  return true;
}

/**
 * Size a buy in SOL: the harness cap, the wanted amount, and the remaining
 * book exposure, then what free cash is left after one tx fee. Returns 0
 * when the sized amount is below the smallest buy worth sending.
 */
function sizeBuy(
  p: Params,
  maxBuyLamports: bigint,
  wantSol: number,
  exposureLeftSol: number,
  freeSol: number,
  txFeeSol: number,
): number {
  const capSol = Math.floor(Number(maxBuyLamports)) / LAMPORTS;
  let amount = Math.min(capSol, wantSol, exposureLeftSol);
  if (amount > freeSol - txFeeSol) amount = freeSol - txFeeSol;
  if (amount < p.minBuySol) return 0;
  return amount;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const keep = Math.max(p.window, p.fadeWindow) + 5;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = {
        created: null,
        creator: null,
        vq0: 0,
        vt0: 1,
        devBuy: 0,
        buyers: new Set<string>(),
        bought: 0,
        soldByOthers: 0,
        trades: [],
        entries: 0,
        lastExit: -1e12,
        lastTradeSlot: -1e12,
        devSold: false,
      };
      tapes.set(mint, t);
    }
    return t;
  };

  /**
   * Fold one batch's events into the tapes and return the mints that traded.
   * A CreateEvent opens a tape with the create-time reserves (the run-up is
   * measured against them). A TradeEvent appends to the tape, notes the
   * creator's own trades separately — a creator sell flags the coin, a
   * creator buy in the create slot counts toward the dev-buy filter — and
   * tracks every non-creator wallet's lifetime buys and sells.
   */
  const recordBatchEvents = (batch: Batch): Set<Pubkey> => {
    const traded = new Set<Pubkey>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const t = tapeOf(e.mint);
        t.created = e.slot;
        t.creator = e.creator;
        t.vq0 = Number(e.virtual_quote_reserves);
        t.vt0 = Number(e.virtual_token_reserves);
      } else if (e.event === 'TradeEvent') {
        const t = tapeOf(e.mint);
        const sol = Number(e.sol_amount) / LAMPORTS;
        t.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol,
          user: e.user,
          price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
        });
        traded.add(e.mint);
        t.lastTradeSlot = e.slot;
        const isDev = t.creator !== null && e.user === t.creator;
        if (!e.is_buy && isDev) t.devSold = true;
        if (e.is_buy) {
          if (isDev && e.slot === t.created) t.devBuy += sol;
          else if (!isDev) {
            t.buyers.add(e.user);
            t.bought += sol;
          }
        } else if (!isDev) {
          t.soldByOthers += sol;
        }
      }
    }
    return traded;
  };

  /**
   * Drop trades older than the longest window the strategy reads, plus a
   * few slots of slack, from every tape that traded this batch. Old trades
   * can never affect a later decision — every window the bot reads is
   * shorter than `keep` — so pruning only bounds memory, never changes a
   * signal.
   */
  const pruneOldTrades = (now: number, traded: Set<Pubkey>): void => {
    for (const mint of traded) {
      const t = tapes.get(mint)!;
      let cut = 0;
      while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
      if (cut > 0) t.trades.splice(0, cut);
    }
  };

  /**
   * How many pending orders each mint already has. A mint with a pending
   * order is left alone: the bot never stacks a second order onto one still
   * waiting to fill.
   */
  const countPendingByMint = (state: BotState): Map<Pubkey, number> => {
    const pendingByMint = new Map<Pubkey, number>();
    for (const po of state.pending.values()) {
      pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
    }
    return pendingByMint;
  };

  /**
   * Walk the held positions and emit a sell for every one whose exit rule
   * fired. Positions are re-priced on the latest marks every batch, so an
   * exit fires in the first batch where its condition is true. A position
   * with no on-chain position left and nothing pending is forgotten (and
   * its tape notes the exit slot for the cooldown); a position whose curve
   * completed is left to the replay to close.
   */
  const buildExitOrders = (
    state: BotState,
    batch: Batch,
    now: number,
    orders: OrderInput[],
    pendingByMint: Map<Pubkey, number>,
    txFeeSol: number,
  ): void => {
    const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
    const cap = state.hello.caps.max_orders_per_batch;
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) {
          held.delete(mint);
          const t = tapeOf(mint);
          if (h.filled) t.lastExit = now;
          else t.entries--;
        }
        continue;
      }
      h.filled = true;
      if (curve === undefined || curve.complete) continue;
      const mk = marks.get(mint);
      const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
      const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
      // What selling the whole position would pay, net of curve fee and tx fee.
      const value = netCloseValue(pos.token_amount, vq, vt, txFeeSol);
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      if (value > h.peakValue) h.peakValue = value;
      h.lastValue = value;
      const reason = decideExit(p, h, tapeOf(mint), now, value, cost);
      if (reason === null) continue;
      h.exiting = true;
      // A sell already in flight: wait for it instead of double-selling.
      if (pendingByMint.has(mint) && hasPendingSell(state, mint)) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
    }
  };

  /**
   * Walk the mints that traded this batch and emit buys: a first buy for a
   * mint with no position when the entry signal fires and the book has room,
   * or the single add-on buy for a held mint whose pump confirmed. Sizing
   * respects the harness cap, the wanted amount, the remaining book
   * exposure, and free cash; anything below the minimum buy is skipped.
   */
  const buildEntryOrders = (
    state: BotState,
    now: number,
    traded: Set<Pubkey>,
    orders: OrderInput[],
    pendingByMint: Map<Pubkey, number>,
    txFeeSol: number,
  ): void => {
    const cap = state.hello.caps.max_orders_per_batch;
    let free = Number(state.freeCashLamports()) / LAMPORTS;
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    let mainLeft = p.maxMain - held.size;
    let exposure = 0;
    for (const [mint, h] of held) {
      exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
    }
    for (const mint of traded) {
      if (orders.length >= cap) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (pendingByMint.has(mint)) continue;
      const t = tapes.get(mint)!;
      const h = held.get(mint);
      const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
      const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
      let want: number;
      if (h === undefined) {
        // First buy: the book must have room, the curve must not have used
        // up its entries or still be in cooldown, and the opening tape
        // must read clean.
        if (slotsLeft <= 0 || mainLeft <= 0) continue;
        if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
        if (!entrySignal(p, t, now, rqSol)) continue;
        want = Math.min(p.firstSol, p.stakeSol);
      } else {
        // Add once, into a confirmed breakout: the price stepped up from
        // the last buy and net SOL still flows in.
        if (!addOnReady(p, h, t, now, price, rqSol)) continue;
        const pos = state.positions.get(mint);
        if (pos === undefined) continue;
        want = Math.min(p.addSol, p.stakeSol - h.invested);
      }
      const amount = sizeBuy(p, state.maxBuyLamports(mint), want, p.maxExposureSol - exposure, free, txFeeSol);
      if (amount === 0) continue;
      const lamports = BigInt(Math.floor(amount * LAMPORTS));
      orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
      free -= amount + txFeeSol;
      exposure += amount;
      if (h === undefined) {
        held.set(mint, {
          opened: now,
          peakValue: 0,
          invested: amount,
          exiting: false,
          filled: false,
          lastValue: 0,
          lastAddPrice: price,
        });
        t.entries++;
        slotsLeft--;
        mainLeft--;
      } else {
        h.invested += amount;
        h.lastAddPrice = price;
      }
    }
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      // Record the batch, then forget trades too old to matter.
      const traded = recordBatchEvents(batch);
      pruneOldTrades(now, traded);
      const pendingByMint = countPendingByMint(state);
      const orders: OrderInput[] = [];
      const tx = Number(state.txFeeLamports()) / LAMPORTS;
      // Exits first, so a batch never buys more of a coin it is selling.
      buildExitOrders(state, batch, now, orders, pendingByMint, tx);
      // Then entries, sized against what the exits left free.
      buildEntryOrders(state, now, traded, orders, pendingByMint, tx);
      return orders;
    },
  };
}
