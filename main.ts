// Pump.fun Bot Sprint entry — opening-tape scalper (agent-fun/replay/v2).
//
// The grader runs `node /bot/main.ts`; the strategy lives in strategy.ts and
// the wire shim is the kit's sdk/ts/makefun-bot.ts, vendored byte for byte in
// vendor/. The bot trades only fresh launches whose opening tape looks
// organic (small creator buy, no creator sell, several distinct buyers, net
// SOL flowing in, price not already run away from create), sizes each
// position at most 0.16 SOL (0.08 first buy + one 0.08 add while the pump
// confirms, and at most 1% of the curve's real SOL reserves), and exits on a
// stop loss, a trailing stop, a take-profit, a hold limit, the crowd leaving
// (net flow under -0.3 SOL over 10 slots), the creator selling, or the curve
// going stale. Fully deterministic: no clock, no randomness, no network —
// every decision comes from the event stream alone.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
