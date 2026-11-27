// Pump.fun Bot Sprint entry — opening-tape scalper (agent-fun/replay/v2).
//
// The grader runs `node /bot/main.ts`; the strategy lives in strategy.ts and
// the wire shim is the kit's sdk/ts/makefun-bot.ts, vendored byte for byte in
// vendor/. Nothing in this file trades: it only wires the strategy into the
// shim and hands control to the replay loop.
//
// What the bot does (the full rules live in strategy.ts, next to the code
// that enforces them):
//   * It watches fresh launches and buys only the ones whose opening tape
//     looks organic: the creator bought a little and never sold, at least
//     five distinct wallets are buying, SOL is flowing in and accelerating,
//     and the price has not already run away from its create price.
//   * It sizes each position at most 0.16 SOL (0.08 first buy + one 0.08
//     add while the pump confirms, and at most 1% of the curve's real SOL
//     reserves, per the harness cap).
//   * It exits on a stop loss, a trailing stop, a take-profit, a hold
//     limit, the crowd leaving (net flow under -0.3 SOL over 10 slots),
//     the creator selling, or the curve going stale.
//   * It is fully deterministic: no clock, no randomness, no network —
//     every decision comes from the event stream alone, so two runs over
//     the same replay produce byte-identical output.
//
// How the pieces fit:
//   * main.ts (this file) — entrypoint: validates the parameters, builds
//     the bot, runs it. No trading logic lives here, so the entrypoint
//     stays trivially reviewable.
//   * strategy.ts — the whole strategy: parameters, tape bookkeeping,
//     the entry signal, the exit rules, and the per-batch order builder.
//   * vendor/makefun-bot.ts — the kit's SDK shim, copied verbatim. It
//     owns the wire format: parsing batches, tracking positions and fills,
//     and refusing orders that break the harness rules. It is never edited.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';
import type { Bot } from './vendor/makefun-bot.ts';
import type { Params } from './strategy.ts';

/**
 * Sanity-check a parameter set before the bot runs. These are invariants
 * the strategy relies on, not tuning: the stake must cover the first buy,
 * the add must fit inside the stake, the windows must be positive, and the
 * exit thresholds must be fractions between zero and one. The defaults pass
 * all of them; a set that fails one is a typo, and failing fast here beats
 * trading a broken configuration for a whole replay. This check is pure
 * and deterministic — it reads only the parameters it is given.
 */
function assertSaneParams(p: Params): void {
  if (!(p.stakeSol >= p.firstSol)) {
    throw new Error('stakeSol must cover the first buy');
  }
  if (!(p.firstSol + p.addSol >= p.stakeSol)) {
    throw new Error('first buy plus add must be able to reach the stake');
  }
  if (!(p.window > 0 && p.fadeWindow > 0)) {
    throw new Error('entry and fade windows must be positive');
  }
  if (!(p.minBuySol > 0 && p.minBuySol <= p.firstSol)) {
    throw new Error('minBuySol must be positive and no larger than the first buy');
  }
  if (!(p.stopLoss > 0 && p.stopLoss < 1)) {
    throw new Error('stopLoss must be a fraction between 0 and 1');
  }
  if (!(p.trail > 0 && p.trail < 1 && p.trailArm >= 0 && p.tp > 0)) {
    throw new Error('trail, trailArm and tp must be positive fractions');
  }
  if (!(p.maxHold > 0 && p.staleSlots > 0 && p.cooldown >= 0)) {
    throw new Error('maxHold, staleSlots and cooldown must be positive');
  }
  if (!(p.maxMain > 0 && p.maxExposureSol >= p.stakeSol)) {
    throw new Error('book limits must admit at least one full position');
  }
}

/**
 * Build the bot from a parameter set: validate, then hand the parameters
 * to the strategy factory. Kept separate from the top-level run so the
 * wiring can be read without the replay loop in the way.
 */
function buildBot(params: Params = DEFAULT_PARAMS): Bot {
  assertSaneParams(params);
  return createStrategy(params);
}

/**
 * Run the entry: build the bot with the default parameters and hand it to
 * the shim's replay loop. runBot reads batches from the grader, feeds each
 * one to the strategy, and sends the strategy's orders back; it returns
 * when the replay ends. There is nothing else to do here — the strategy
 * makes every decision, and this function only starts the loop.
 */
async function main(): Promise<void> {
  const bot = buildBot(DEFAULT_PARAMS);
  await runBot(bot);
}

await main();
