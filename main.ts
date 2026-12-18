// EMA-regime rotation for the free Solana hourly-bars sprint.
//
// Each symbol carries a fast (8h) and slow (32h) exponential average of
// hourly closes. Every four bars the bot scores symbols by EMA spread
// plus 12h momentum minus recent volatility, then concentrates the stake
// in the best two names whose fast average sits above the slow one
// (24% and 20%, under the 25% cap). When nothing is in an uptrend the
// stake mostly sits in cash, which is how it aims to finish above the
// buy-and-hold baseline in a falling tape; in a rising tape it owns the
// strongest names instead of everything. A position is cut at once on an
// 8% cost-basis loss or a fast-average cross below the slow one.
//
// Deterministic: no wall clock, no randomness, no I/O.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const SLIPPAGE = 1000;
const REBALANCE_EVERY = 4; // hourly bars: re-ranking oftener just pays fees
const WEIGHTS = [0.24, 0.2];
const FAST_SPAN = 8;
const SLOW_SPAN = 32;

type Track = {
  fast: number;
  slow: number;
  closes: number[];
};

const tracks = new Map<string, Track>();
let barsSeen = 0;

function trackFor(symbol: string): Track {
  let track = tracks.get(symbol);
  if (!track) {
    track = { fast: 0, slow: 0, closes: [] };
    tracks.set(symbol, track);
  }
  return track;
}

function absorb(symbol: string, close: number): void {
  const track = trackFor(symbol);
  if (track.closes.length === 0) {
    track.fast = close;
    track.slow = close;
  } else {
    track.fast += (close - track.fast) * (2 / (FAST_SPAN + 1));
    track.slow += (close - track.slow) * (2 / (SLOW_SPAN + 1));
  }
  track.closes.push(close);
  if (track.closes.length > 72) track.closes.shift();
}

function scoreOf(symbol: string): number {
  const track = tracks.get(symbol)!;
  const closes = track.closes;
  const last = closes[closes.length - 1];
  const twelveAgo = closes[Math.max(0, closes.length - 13)];
  const momentum12 = last / twelveAgo - 1;
  const spread = track.fast / track.slow - 1;
  let squared = 0;
  const window = closes.slice(-24);
  for (let i = 1; i < window.length; i++) {
    const step = window[i] / window[i - 1] - 1;
    squared += step * step;
  }
  const volatility = Math.sqrt(squared / Math.max(1, window.length - 1));
  return spread * 2.4 + momentum12 * 1.1 - volatility * 1.6;
}

function inUptrend(symbol: string): boolean {
  const track = tracks.get(symbol)!;
  return track.fast > track.slow * 1.004;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) absorb(bar.symbol, Number(bar.c));
    if (state.warmingUp) return [];
    barsSeen += 1;

    const symbols = state.hello.symbols
      .map((entry) => entry.symbol)
      .filter((symbol) => tracks.has(symbol));
    if (symbols.length === 0) return [];

    const equity = Number(state.equity);
    const dust = equity * 0.012;
    const orders: OrderInput[] = [];
    const cut = new Set<string>();

    // Protective exits run every bar, not just on rebalance bars.
    for (const symbol of symbols) {
      const position = state.positions.get(symbol);
      if (!position || position.qty === 0n) continue;
      const heldValue = Number(state.value(symbol, position.qty));
      const cost = Number(position.cost);
      const track = tracks.get(symbol)!;
      const crossedDown = track.fast < track.slow * 0.996;
      if ((cost > 0 && heldValue < cost * 0.92) || crossedDown) {
        orders.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: SLIPPAGE });
        cut.add(symbol);
      }
    }
    if (barsSeen % REBALANCE_EVERY !== 1) return orders;

    const ranked = symbols
      .filter((symbol) => !cut.has(symbol) && inUptrend(symbol))
      .map((symbol) => ({ symbol, score: scoreOf(symbol) }))
      .filter((entry) => entry.score > 0.004)
      .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));

    const targetWeight = new Map<string, number>();
    ranked.slice(0, WEIGHTS.length).forEach((entry, index) => {
      targetWeight.set(entry.symbol, WEIGHTS[index]);
    });

    const buys: OrderInput[] = [];
    let cashAvailable = Number(state.cash);
    for (const symbol of symbols) {
      if (cut.has(symbol)) continue;
      const position = state.positions.get(symbol);
      const heldValue = position ? Number(state.value(symbol, position.qty)) : 0;
      const delta = (targetWeight.get(symbol) ?? 0) * equity - heldValue;
      if (delta < -dust && position && position.qty > 0n) {
        const sellValue = Math.min(heldValue, -delta);
        const qty = sellValue >= heldValue * 0.98
          ? position.qty
          : (position.qty * BigInt(Math.floor(sellValue)))
            / BigInt(Math.max(1, Math.floor(heldValue)));
        if (qty > 0n) {
          orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE });
        }
      } else if (delta > dust && cashAvailable > dust) {
        const spend = Math.min(delta, cashAvailable * 0.98, Number(state.weightRoom(symbol)));
        if (spend > dust) {
          buys.push({
            side: 'buy',
            symbol,
            notional_quote_units: BigInt(Math.floor(spend)),
            max_slippage_bps: SLIPPAGE,
          });
          cashAvailable -= spend;
        }
      }
    }
    return [...orders, ...buys].slice(0, state.hello.caps.max_orders_per_bar);
  },
});
