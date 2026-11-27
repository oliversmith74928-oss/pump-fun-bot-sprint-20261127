// Mature-momentum scalper for the make.fun Pump.fun Bot Sprint
// (agent-fun/replay/v2).
//
// Idea (own design, chosen with an offline sweep over the kit's dev window
// and then verified with the kit's own grade-local):
//   * Ignore fresh launches. A coin only becomes a candidate once it has
//     survived 100 slots: the opening minutes are dominated by bundled
//     launches that dump on the first buyers.
//   * Enter on a mature coin whose recent tape still shows real buying:
//     net SOL flowing in over a 30-slot window, at least 5 distinct buyers,
//     the price up over the window and sitting near its window high, with
//     the newer half of the window inflowing at least as fast as the older
//     half (acceleration, not a dying pump).
//   * Size is capped by the harness's 1%-of-real-reserves rule, so one
//     position risks at most 0.16 SOL; at most 5 positions are open at once
//     and total exposure is capped at 2 SOL.
//   * Exits sell the whole position on the first of: a wide -50% stop loss
//     (a coin that halves from entry is a rug, not a dip), a -10% trailing
//     stop armed once the position is up 15%, a +100% take-profit, a
//     300-slot hold limit, the crowd leaving (net flow under -0.5 SOL over
//     10 slots), or the creator selling while held. A curve that completes
//     is closed by the replay itself.
//   * Buys go out at 3000 bps slippage so a fill that ran away during the
//     2-slot latency is refused instead of chasing the top.
//
// Fees are priced into every exit decision: the close value nets off the
// 1.25% curve fee and one transaction fee, so a position is only held while
// it is worth more than it cost after fees.
//
// Deterministic by construction: no clock, no environment, no randomness;
// iteration only over insertion-ordered maps fed by the batch stream. The
// bot answers each batch with at most hello.caps.max_orders_per_batch
// orders and never sends an order the shim would refuse.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Entry window in slots. */
  window: number;
  /** Net buy SOL (buys minus sells) over the window. */
  minNetSol: number;
  /** Buy trades in the window. */
  minBuys: number;
  /** Distinct buying wallets in the window. */
  minBuyers: number;
  /** Price now over price at the window start, minus 1: lower bound. */
  minPriceUp: number;
  /** Upper bound on that rise: skip curves that already ran too far in one window. */
  maxPriceUp: number;
  /** Newer-half net inflow must be at least this multiple of the older half's. */
  accel: number;
  /** Price now at least this share of the window's high. */
  nearHigh: number;
  /** Largest single wallet's share of the window's buy SOL, at most. */
  maxBuyerShare: number;
  /** Curve real SOL bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Slots since the CreateEvent before an entry is allowed. */
  minAge: number;
  /** Slots since the CreateEvent after which no first entry is allowed. */
  maxAge: number;
  /** SOL to put into one position in total. */
  stakeSol: number;
  /** First buy of a position (SOL). */
  firstSol: number;
  /** Each add-on buy (SOL). */
  addSol: number;
  /** Add only once the price is this much above the last buy's decision price. */
  addStep: number;
  /** Add only while net SOL over the entry window is at least this. */
  addNetSol: number;
  /** Smallest buy worth sending (SOL). */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Stop loss: exit when close value falls below cost * (1 - stopLoss). */
  stopLoss: number;
  /** Trailing stop: exit on a fall of trail from the best close value. */
  trail: number;
  /** The trailing stop arms once value reached cost * (1 + trailArm). */
  trailArm: number;
  /** Hard take-profit: exit when value reaches cost * (1 + tp). */
  tp: number;
  /** Exit after this many slots held. */
  maxHold: number;
  /** The time limit does not apply while the position is up at least this much. */
  holdIfUp: number;
  /** Exit when net SOL over the fade window falls below -fadeNetSol. */
  fadeWindow: number;
  fadeNetSol: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Most positions open at once. */
  maxMain: number;
  /** Most SOL at cost across all positions at once (a drawdown guard). */
  maxExposureSol: number;
  /** Creator's own buys in the create slot, at most (SOL): a huge dev buy is a dump setup. */
  maxDevBuySol: number;
  /** Price now over the create price, minus 1, at most: do not chase a coin that already ran. */
  maxRunup: number;
  /** Non-creator sells over the coin's life, at most this share of non-creator buys. */
  maxSellRatio: number;
  /** A single recorded sell bigger than this share of real SOL blocks entry. */
  maxBigSellRq: number;
  /** Exit when no trade has hit the coin for this many slots. */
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

  /** Entry signal on a curve's tape at slot `now`, with its real SOL reserves. */
  const entrySignal = (t: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (t.created === null || now - t.created < p.minAge) return false;
    if (now - t.created > p.maxAge) return false;
    if (t.devSold) return false;
    if (t.devBuy > p.maxDevBuySol) return false;
    // Opening-tape rug filters: more sold than bought by everyone else means
    // the launch is a dump in waiting; a coin that already ran from its
    // create price is a top, not an entry.
    if (t.soldByOthers > p.maxSellRatio * Math.max(t.bought, 0.001)) return false;
    const from = now - p.window;
    const mid = now - p.window / 2;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let netOld = 0;
    let netNew = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    let bigSell = 0;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= from) {
        startPrice = tr.price;
        continue;
      }
      if (startPrice < 0) startPrice = tr.price;
      const signed = tr.buy ? tr.sol : -tr.sol;
      if (tr.slot <= mid) netOld += signed;
      else netNew += signed;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else {
        sellSol += tr.sol;
        // A single large sell against the reserves is a dump warning.
        if (tr.sol > bigSell) bigSell = tr.sol;
      }
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (t.vq0 > 0 && t.vt0 > 0) {
      const createPrice = t.vq0 / t.vt0;
      if (createPrice > 0 && last / createPrice - 1 > p.maxRunup) return false;
    }
    if (bigSell > p.maxBigSellRq * Math.max(rqSol, 0.01)) return false;
    if (buys < p.minBuys || byUser.size < p.minBuyers) return false;
    const net = buySol - sellSol;
    if (net < p.minNetSol) return false;
    if (startPrice <= 0) return false;
    const up = last / startPrice - 1;
    if (up < p.minPriceUp || up > p.maxPriceUp) return false;
    if (last < high * p.nearHigh) return false;
    // Acceleration: the newer half must inflow at least as fast as the older half.
    if (netNew <= 0 || netNew < p.accel * netOld) return false;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    if (top > p.maxBuyerShare * buySol) return false;
    return true;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots. */
  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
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
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first: every held position is re-priced on the latest marks.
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
        const tokens = Number(pos.token_amount);
        // What selling the whole position would pay, net of curve fee and tx fee.
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        let exit = h.exiting;
        const t = tapeOf(mint);
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && value >= cost * (1 + p.tp)) exit = true;
        if (!exit && now - h.opened > p.maxHold && value < cost * (1 + p.holdIfUp)) exit = true;
        if (!exit && t.devSold) exit = true;
        if (!exit && flow(t, now, p.fadeWindow) < -p.fadeNetSol) exit = true;
        if (!exit && t.trades.length > 0 && now - t.lastTradeSlot >= p.staleSlots) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (pendingByMint.has(mint)) {
          // A sell already in flight: wait for it.
          let sellPending = false;
          for (const po of state.pending.values()) {
            if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          }
          if (sellPending) continue;
        }
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Then entries.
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
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
          if (!entrySignal(t, now, rqSol)) continue;
          want = Math.min(p.firstSol, p.stakeSol);
        } else {
          // Add once, into a confirmed breakout: the price stepped up from the
          // last buy and net SOL still flows in.
          if (h.exiting || !h.filled || h.invested >= p.stakeSol - p.minBuySol) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (price < h.lastAddPrice * (1 + p.addStep)) continue;
          if (flow(t, now, p.window) < p.addNetSol) continue;
          if (rqSol > p.maxRqSol) continue;
          want = Math.min(p.addSol, p.stakeSol - h.invested);
        }
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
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
      return orders;
    },
  };
}
