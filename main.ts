// Pump.fun 6H Paper Sprint (Dec 15) — fresh-dip + momentum bot.
// Paper money only, deterministic, no network, no randomness.
//
// Pass 1: buy every launch early (snipe) — churn, fees and rugs ate
// the edge in earlier local grades. Pass 2: only coins that already
// proved momentum (>=1.8x first price, real reserves >= 3 SOL, >=25
// trades), bought on a fresh 12-35% dip from the peak while buyers
// are returning (net-buy in the last trades). Exits: +35% take
// profit, -18% stop, 15% trailing drawdown once in profit, and a
// slot time-stop so nothing rides to the flatten.
import { runBot, type OrderInput } from "./vendor/makefun-bot.ts";

const SIZE = 120_000_000n; // 0.12 SOL per entry
const MAX_POS = 6;

interface Track {
  first: number;
  peak: number;
  trades: number;
  recent: number[]; // +1 buy / -1 sell, last 8
  realQuote: number;
  cooldownUntil: number;
}
interface Held {
  entrySlot: number;
  peakValue: number;
}

const tracks = new Map<string, Track>();
const held = new Map<string, Held>();

await runBot({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    for (const ev of batch.events) {
      if (ev.event !== "TradeEvent") continue;
      const price =
        Number(ev.virtual_quote_reserves) /
        Math.max(1, Number(ev.virtual_token_reserves));
      let t = tracks.get(ev.mint);
      if (!t) {
        t = {
          first: price,
          peak: price,
          trades: 0,
          recent: [],
          realQuote: 0,
          cooldownUntil: 0,
        };
        tracks.set(ev.mint, t);
      }
      t.trades++;
      t.peak = Math.max(t.peak, price);
      t.realQuote = Number(ev.real_quote_reserves) / 1e9;
      t.recent.push(ev.is_buy ? 1 : -1);
      if (t.recent.length > 8) t.recent.shift();
    }

    // Exits first, so a freed slot can be reused next batch.
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const price =
        Number(curve.virtual_quote_reserves) /
        Math.max(1, Number(curve.virtual_token_reserves));
      const value = price * Number(pos.token_amount);
      const cost = Number(pos.cost_lamports);
      const h = held.get(mint) ?? { entrySlot: batch.slot, peakValue: value };
      h.peakValue = Math.max(h.peakValue, value);
      held.set(mint, h);
      const pnl = cost > 0 ? value / cost - 1 : 0;
      const trail = h.peakValue > 0 ? value / h.peakValue - 1 : 0;
      const timedOut = batch.slot - h.entrySlot > 4000;
      if (
        pnl >= 0.35 ||
        pnl <= -0.18 ||
        (pnl > 0.1 && trail <= -0.15) ||
        timedOut
      ) {
        orders.push({
          side: "sell",
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: 1500,
        });
        held.delete(mint);
        const t = tracks.get(mint);
        if (t) t.cooldownUntil = batch.slot + 2000;
      }
    }

    // Entries: proven momentum, fresh dip, buyers returning.
    if (state.positions.size + orders.length < MAX_POS) {
      for (const [mint, t] of tracks) {
        if (orders.length >= 8) break;
        if (state.positions.has(mint)) continue;
        if (batch.slot < t.cooldownUntil) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const price =
          Number(curve.virtual_quote_reserves) /
          Math.max(1, Number(curve.virtual_token_reserves));
        const dip = t.peak > 0 ? price / t.peak - 1 : 0;
        const netBuy = t.recent.reduce((a, b) => a + b, 0);
        if (
          t.trades >= 25 &&
          t.realQuote >= 3 &&
          price >= t.first * 1.8 &&
          dip <= -0.12 &&
          dip >= -0.35 &&
          netBuy >= 2 &&
          state.cash > SIZE * 2n
        ) {
          orders.push({
            side: "buy",
            mint,
            quote_lamports: SIZE,
            max_slippage_bps: 800,
          });
          held.set(mint, { entrySlot: batch.slot, peakValue: 0 });
          t.cooldownUntil = batch.slot + 2000;
          if (state.positions.size + orders.length >= MAX_POS) break;
        }
      }
    }
    return orders.slice(0, 8);
  },
});
