// Upflow Ladder: a long-only cbBTC/USDC bot for the agent-fun/bars-replay/v1
// 1-minute replay.
//
// Idea, in one paragraph: on 1-minute bars BTC's price barely autocorrelates,
// so short-horizon returns do not predict anything — but the *persistence* of
// buying does. When 12 or more of the last 15 bars close up, the next 30-60
// minutes keep drifting up on the dev window; when fewer than 9 of 15 close
// up, they drift down. So this bot only ever buys into buying bursts, scales
// in $100 at a time (splitting across bars also splits the pool price impact,
// which is convex in size), and scales back out, roughly $100 at a time,
// when the close breaks below its 30-bar low. A strong burst may build a
// $1,000 position; a weak one is capped at $300 so chop cannot bleed it.
//
// The bot is a pure function of the bars it has seen: no clock, no
// environment, no randomness. All money is integer micro-USDC / raw price
// units (bigints), so two runs on the same data produce the same replies.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// One tranche: $100 = 100,000,000 micro-USDC. Also the harness minimum
// notional for a buy, so a tranche is never rejected for being too small.
const TRANCHE_UNITS = 100_000_000n;

// Buying-burst window: the last 15 closes give 15 up/down comparisons
// (each close against the one before it).
const BURST_BARS = 15;
// Strong burst: at least 12 of the last 15 bars close up.
const STRONG_UP = 12;
// Weak burst: at least 9 of the last 15 bars close up.
const WEAK_UP = 9;
// Position caps, in tranches, for a strong / weak burst.
const STRONG_CAP = 10; // $1,000: the whole starting capital
const WEAK_CAP = 3; // $300: chop-sized, so weak signals cannot bleed much

// Exit: the close breaks below the lowest close of the 30 bars before it.
const LOW_LOOKBACK = 30;

// The fill lands about 2 bps of slippage plus ~2 bps of impact above the
// open on a $100 buy; 100 bps of headroom covers that and any 1-minute gap
// while still refusing a fill into a wild jump.
const MAX_SLIPPAGE_BPS = 100;

// Closes seen so far, as raw price units (price_scale 5), oldest first.
// A minute with no bar for the symbol adds nothing.
const closes: bigint[] = [];

// Mode machine. 'flat' = no position, 'in' = scaling in / holding,
// 'out' = scaling out one tranche per bar.
let mode: 'flat' | 'in' | 'out' = 'flat';
// How many tranches the current scale-in may build to (STRONG_CAP/WEAK_CAP).
let cap = 0;
// Tranches bought in the current scale-in (have < cap while scaling in;
// counted down as tranches are sold, so a re-entry tops back up to cap).
let have = 0;

// How many of the last BURST_BARS closes are up on the one before them.
function upCount(): number {
  let up = 0;
  const start = closes.length - BURST_BARS;
  for (let i = start; i < closes.length; i++) {
    if (closes[i]! > closes[i - 1]!) up++;
  }
  return up;
}

// Lowest close of the LOW_LOOKBACK bars before the latest one.
function lowBefore(): bigint {
  let low = closes[closes.length - 1 - LOW_LOOKBACK]!;
  for (let i = closes.length - LOW_LOOKBACK; i < closes.length - 1; i++) {
    if (closes[i]! < low) low = closes[i]!;
  }
  return low;
}

await runBars({
  onBatch(state: BarsState, _batch: Batch) {
    const bar = state.latest.get(SYMBOL);
    if (bar !== undefined) closes.push(BigInt(bar.c));

    // Not enough history to judge a burst or a 30-bar low yet.
    if (closes.length <= LOW_LOOKBACK) return [];

    const close = closes[closes.length - 1]!;
    const up = upCount();
    const strong = up >= STRONG_UP;
    const weak = up >= WEAK_UP;
    const exitSignal = close < lowBefore();

    const held = state.positions.get(SYMBOL);
    const qty = held === undefined ? 0n : held.qty;

    if (qty === 0n) {
      // Flat: an entry signal starts a scale-in; otherwise stay in cash.
      if (strong) {
        mode = 'in';
        cap = STRONG_CAP;
        have = 0;
      } else if (weak) {
        mode = 'in';
        cap = WEAK_CAP;
        have = 0;
      } else {
        mode = 'flat';
        return [];
      }
    } else if (mode === 'out') {
      // Mid-exit: a fresh entry signal with no exit signal cancels the exit.
      if (!exitSignal && (strong || weak)) {
        mode = 'in';
        cap = strong ? STRONG_CAP : WEAK_CAP;
      }
    } else {
      // Holding. ('flat' here means a close-all sell was refused last bar:
      // resume holding instead of sitting stuck on a position.)
      if (mode === 'flat') mode = 'in';
      if (strong) cap = STRONG_CAP;
      if (exitSignal) mode = 'out';
    }

    if (mode === 'in') {
      // One $100 tranche per bar while the scale-in is under its cap.
      if (have >= cap) return [];
      if (state.cash < TRANCHE_UNITS) return [];
      if (state.weightRoom(SYMBOL) < TRANCHE_UNITS) return [];
      have++;
      return [
        {
          side: 'buy',
          symbol: SYMBOL,
          notional_quote_units: TRANCHE_UNITS,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        },
      ];
    }

    if (mode === 'out') {
      if (qty === 0n) {
        mode = 'flat';
        return [];
      }
      // Whole tranches left, rounded down from the position's value; one
      // tranche per bar. The last tranche sells everything that is left.
      const value = state.value(SYMBOL, qty);
      const tranchesLeft = value / TRANCHE_UNITS;
      if (tranchesLeft <= 1n) {
        mode = 'flat';
        have = 0;
        return [
          {
            side: 'sell',
            symbol: SYMBOL,
            qty,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          },
        ];
      }
      have--;
      if (have < 0) have = 0;
      const sellQty = qty / tranchesLeft;
      if (sellQty === 0n) return [];
      return [
        {
          side: 'sell',
          symbol: SYMBOL,
          qty: sellQty,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        },
      ];
    }

    return [];
  },
});
