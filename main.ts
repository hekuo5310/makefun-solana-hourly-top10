// Free Solana Hourly Bars Sprint — cross-sectional rotation bot.
//
// Buy-and-hold spreads the stake evenly over all symbols; this bot instead
// ranks the symbols every 6 bars by a blend of 24h return, distance above
// the 48h mean and 6h momentum, then holds only the top four whose trend
// is actually positive, weighted by rank (roughly 24/22/20/18% when all
// four qualify, scaled down when fewer do, so a falling market leaves most
// of the stake in cash). A held symbol is cut immediately if it falls 9%
// below its average cost or its 6h momentum breaks under -8%, whatever the
// rotation clock says. A 1.5%-of-equity dust threshold keeps fees plus
// slippage from eating the rotation edge, and every weight stays under the
// 25% house cap. The aim is to beat buy-and-hold by owning the strongest
// names in a rising tape and owning little in a falling one.
//
// Deterministic: no clock, no randomness, no I/O.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const SLIPPAGE_BPS = 1000;
const ROTATE_EVERY = 6;
const RANK_WEIGHTS = [0.24, 0.22, 0.2, 0.18];

const closes = new Map<string, number[]>();
let barCount = 0;

function rankScore(sym: string): number {
  const c = closes.get(sym)!;
  const n = c.length;
  const last = c[n - 1];
  const back = (h: number) => c[Math.max(0, n - 1 - h)];
  const window = c.slice(Math.max(0, n - 48));
  const mean48 = window.reduce((a, b) => a + b, 0) / window.length;
  const ret24 = last / back(24) - 1;
  const ret6 = last / back(6) - 1;
  const aboveMean = last / mean48 - 1;
  return ret24 * 1.5 + aboveMean * 1.1 + ret6 * 0.9;
}

function mom6(sym: string): number {
  const c = closes.get(sym)!;
  const n = c.length;
  return c[n - 1] / c[Math.max(0, n - 7)] - 1;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const list = closes.get(bar.symbol) ?? [];
      list.push(Number(bar.c));
      if (list.length > 96) list.shift();
      closes.set(bar.symbol, list);
    }
    if (state.warmingUp) return [];
    barCount += 1;

    const symbols = state.hello.symbols.map((s) => s.symbol).filter((sym) => closes.has(sym));
    if (symbols.length === 0) return [];
    const orders: OrderInput[] = [];
    const equity = Number(state.equity);
    const dust = equity * 0.015;

    const stopped = new Set<string>();
    for (const sym of symbols) {
      const pos = state.positions.get(sym);
      if (!pos || pos.qty === 0n) continue;
      const value = Number(state.value(sym, pos.qty));
      const cost = Number(pos.cost);
      if ((cost > 0 && value < cost * 0.91) || mom6(sym) < -0.08) {
        orders.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
        stopped.add(sym);
      }
    }
    if (barCount % ROTATE_EVERY !== 1) return orders;

    const ranked = symbols
      .map((sym) => ({ sym, score: rankScore(sym) }))
      .sort((a, b) => b.score - a.score || (a.sym < b.sym ? -1 : 1));
    const target = new Map<string, number>();
    let rank = 0;
    for (const { sym, score } of ranked) {
      if (rank >= RANK_WEIGHTS.length) break;
      if (score <= 0.03 || stopped.has(sym)) continue;
      target.set(sym, RANK_WEIGHTS[rank]);
      rank += 1;
    }

    const buys: OrderInput[] = [];
    let cashLeft = Number(state.cash);
    for (const sym of symbols) {
      if (stopped.has(sym)) continue;
      const pos = state.positions.get(sym);
      const heldValue = pos ? Number(state.value(sym, pos.qty)) : 0;
      const delta = (target.get(sym) ?? 0) * equity - heldValue;
      if (delta < -dust && pos && pos.qty > 0n) {
        const sellValue = Math.min(heldValue, -delta);
        const qty = sellValue >= heldValue * 0.98
          ? pos.qty
          : (pos.qty * BigInt(Math.floor(sellValue))) / BigInt(Math.max(1, Math.floor(heldValue)));
        if (qty > 0n) orders.push({ side: 'sell', symbol: sym, qty, max_slippage_bps: SLIPPAGE_BPS });
      } else if (delta > dust && cashLeft > dust) {
        const spend = Math.min(delta, cashLeft * 0.98, Number(state.weightRoom(sym)));
        if (spend > dust) {
          buys.push({ side: 'buy', symbol: sym, notional_quote_units: BigInt(Math.floor(spend)), max_slippage_bps: SLIPPAGE_BPS });
          cashLeft -= spend;
        }
      }
    }
    return [...orders, ...buys].slice(0, state.hello.caps.max_orders_per_bar);
  },
});
