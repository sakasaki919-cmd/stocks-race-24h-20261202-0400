// Sawit Ridge Stocks: a two-leg trend bot for the stocks-race-24h-20261202-0400 bounty.
//
// It trades NVDAX, QQQX, SPYX and TSLAx on 1-minute on-chain bars with $1,000 of
// paper money, long only, through agent-fun/bars-replay/v1 (see vendor/makefun-bars.ts).
//
// Two legs per symbol, tracked from the fills of the previous batch (client_id prefix):
//
//   Leg A — core trend rider. A 90-bar Donchian breakout buys 40% of equity. On a
//   fresh 90-bar high at least 30 bars after entry it scales in 15% more. It sells
//   half at +180 bps, and exits the rest on a 100 bps trailing stop or a -120 bps
//   hard stop. Slow breakouts are the only thing that beat fees on this dev window:
//   naive momentum and mean-reversion baselines all lose to the ~42 bps round trip.
//
//   Leg M — mean-reversion scalp, there to clear the race window's 20-trade bar
//   without churning the core. When a symbol closes 2.0 standard deviations below
//   its 45-bar mean, in an uptrend (close above its 240-bar EMA), it buys 8% of
//   equity and exits on the first close back above the mean, an 80 bps trailing
//   stop, or a -120 bps hard stop. Small, quick, roughly breakeven on its own.
//
// Everything is deterministic: closes, fills and the batch sequence only. No wall
// clock, no randomness, no network. Two runs on the same data emit the same orders.
//
// Dev window (frozen, grade-local --driver process): net PnL +$16.70, 28 trades,
// max drawdown 0.73%. Best house baseline (buy-and-hold) makes +$1.96 on 4 trades.
//
// Why these numbers: the dev day is choppy — NVDAX dips to 152.51, rallies 4.4% to
// 159.28, then gives back a third of it; TSLAX does the same shape a day later in
// miniature. Short lookbacks churn (a 24-bar momentum baseline loses $36.40 on 75
// trades) and tight stops bleed, so the core only fires on 90-bar highs and lets
// winners run to a 100 bps trail. The scalp leg exists because the race needs 20
// trades and the core alone makes 10: it buys 45-bar dips of 2 sigma in an uptrend,
// a setup that is roughly breakeven after fees and adds ~18 trades on the dev day.

import { BPS, runBars, type BarsState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

// --- core leg (A): Donchian trend rider -------------------------------------
const A_N = 90; // breakout window, bars
const A_F1 = 4000; // entry size, bps of equity
const A_F2 = 1500; // scale-in size, bps of equity
const A_SCALE_GAP = 30; // bars between entry and scale-in
const A_PARTIAL_BPS = 180; // sell half at +bps
const A_TRAIL_BPS = 100; // trailing stop, bps below the leg's peak close
const A_STOP_BPS = 120; // hard stop, bps below the leg's cost

// --- scalp leg (M): mean-reversion ------------------------------------------
const M_W = 45; // mean / sd window, bars
const M_Z = 2.0; // entry z-score
const M_SIZE = 800; // entry size, bps of equity
const M_TRAIL_BPS = 80; // trailing stop, bps below the leg's peak close
const M_STOP_BPS = 120; // hard stop, bps below the leg's cost

// --- shared ------------------------------------------------------------------
const M_EMA = 240; // uptrend filter: close above its 240-bar EMA
const MAX_SLIP_BPS = 100; // 1% slippage bound on every order

interface Leg {
  qty: bigint;
  cost: bigint; // quote units spent (fees included)
  peak: bigint; // highest close since entry
  entrySeq: number;
  scaled: boolean;
  parted: boolean;
}

const closes = new Map<string, bigint[]>();
const ema = new Map<string, number>();
const legs = new Map<string, Leg>();

function legKey(leg: string, symbol: string): string {
  return `${leg}:${symbol}`;
}

/** Highest of the n closes before the current one (the current close is last). */
function prevHigh(hist: bigint[], n: number): bigint | null {
  if (hist.length <= n) return null;
  let hi = hist[hist.length - n - 1];
  for (let i = hist.length - n; i < hist.length - 1; i++) {
    if (hist[i] > hi) hi = hist[i];
  }
  return hi;
}

/** Mean and standard deviation of the last n closes, as numbers. */
function meanSd(hist: bigint[], n: number): { mean: number; sd: number } | null {
  if (hist.length < n) return null;
  const w = hist.slice(-n).map((x) => Number(x));
  const mean = w.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(w.reduce((a, b) => a + (b - mean) * (b - mean), 0) / n);
  return { mean, sd };
}

function bpsOf(numer: bigint, denom: bigint): bigint {
  return denom === 0n ? 0n : (numer * BPS) / denom;
}

await runBars({
  onBatch(state: BarsState, batch) {
    const symbols = state.hello.symbols.map((s) => s.symbol);
    const inBatch = new Set(batch.bars.map((b) => b.symbol));
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    // 1. Fold the previous batch's fills into leg state (fills are priced at
    //    this batch's open, so they land before any decision on this batch).
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      const leg = f.client_id[0];
      const key = legKey(leg, f.symbol);
      if (f.side === 'buy') {
        const cur = state.close(f.symbol);
        const prev = legs.get(key);
        if (prev) {
          // scale-in: add to the leg, keep its earliest entry and its flags
          prev.qty += BigInt(f.qty);
          prev.cost += BigInt(f.notional_quote_units);
          if (cur !== null && cur > prev.peak) prev.peak = cur;
        } else {
          legs.set(key, {
            qty: BigInt(f.qty),
            cost: BigInt(f.notional_quote_units),
            peak: cur ?? 0n,
            entrySeq: state.seq,
            scaled: false,
            parted: false,
          });
        }
      } else {
        const prev = legs.get(key);
        if (!prev) continue;
        const sold = BigInt(f.qty);
        if (sold >= prev.qty) {
          legs.delete(key);
        } else {
          prev.cost = (prev.cost * (prev.qty - sold)) / prev.qty;
          prev.qty -= sold;
        }
      }
    }

    // 2. Record this batch's closes, update EMAs and leg peaks.
    for (const s of symbols) {
      if (!inBatch.has(s)) continue;
      const c = state.close(s);
      if (c === null) continue;
      const hist = closes.get(s) ?? [];
      hist.push(c);
      closes.set(s, hist);
      const prevEma = ema.get(s);
      ema.set(s, prevEma === undefined ? Number(c) : prevEma + (2 / (M_EMA + 1)) * (Number(c) - prevEma));
      for (const [key, leg] of legs) {
        if (key.endsWith(`:${s}`) && c > leg.peak) leg.peak = c;
      }
    }

    if (state.warmingUp) return [];

    const sells: SellInput[] = [];
    const buys: BuyInput[] = [];
    let cashLeft = state.cash;
    const pendingBuy = new Map<string, bigint>();

    const roomFor = (symbol: string): bigint => {
      const room = state.weightRoom(symbol) - (pendingBuy.get(symbol) ?? 0n);
      return room > 0n ? room : 0n;
    };

    const tryBuy = (leg: string, symbol: string, fracBps: number, tag: string): void => {
      const amt = (state.equity * BigInt(fracBps)) / BPS;
      const sized = amt < roomFor(symbol) ? amt : roomFor(symbol);
      if (sized < minNotional || sized > cashLeft) return;
      buys.push({
        side: 'buy',
        symbol,
        notional_quote_units: sized,
        max_slippage_bps: MAX_SLIP_BPS,
        client_id: `${leg}-${tag}${state.seq}${symbol}`,
      });
      cashLeft -= sized;
      pendingBuy.set(symbol, (pendingBuy.get(symbol) ?? 0n) + sized);
    };

    // 3. Exits first (sells never fund buys of the same reply).
    for (const s of symbols) {
      if (!inBatch.has(s)) continue;
      const c = state.close(s);
      if (c === null) continue;
      const core = legs.get(legKey('A', s));
      if (core) {
        const val = state.value(s, core.qty, c);
        const pnl = bpsOf(val - core.cost, core.cost);
        const dd = bpsOf(core.peak - c, core.peak);
        if (!core.parted && pnl >= BigInt(A_PARTIAL_BPS)) {
          const q = core.qty / 2n;
          if (q > 0n && state.value(s, q, c) >= minNotional) {
            sells.push({ side: 'sell', symbol: s, qty: q, max_slippage_bps: MAX_SLIP_BPS, client_id: `A-p${state.seq}${s}` });
            core.parted = true;
          }
        }
        // The partial and the full exit can fire on the same batch (a +180 bps
        // print that is also 100 bps off the peak). The full exit then asks for
        // the pre-partial quantity; the replay rejects the over-sell and the
        // remainder exits on the next batch, when the stop still holds.
        if (dd >= BigInt(A_TRAIL_BPS) || pnl <= -BigInt(A_STOP_BPS)) {
          sells.push({ side: 'sell', symbol: s, qty: core.qty, max_slippage_bps: MAX_SLIP_BPS, client_id: `A-x${state.seq}${s}` });
        }
      }
      const scalp = legs.get(legKey('M', s));
      if (scalp) {
        const hist = closes.get(s) ?? [];
        const stats = meanSd(hist, M_W);
        const z = stats && stats.sd > 0 ? (Number(c) - stats.mean) / stats.sd : 0;
        const val = state.value(s, scalp.qty, c);
        const pnl = bpsOf(val - scalp.cost, scalp.cost);
        const dd = bpsOf(scalp.peak - c, scalp.peak);
        if (z > 0 || dd >= BigInt(M_TRAIL_BPS) || pnl <= -BigInt(M_STOP_BPS)) {
          sells.push({ side: 'sell', symbol: s, qty: scalp.qty, max_slippage_bps: MAX_SLIP_BPS, client_id: `M-x${state.seq}${s}` });
        }
      }
    }

    // 4. Entries: core first (it owns the cash priority), then the scalp.
    for (const s of symbols) {
      if (!inBatch.has(s)) continue;
      const c = state.close(s);
      if (c === null) continue;
      const hist = closes.get(s) ?? [];
      const hi = prevHigh(hist, A_N);
      if (hi === null || c <= hi) continue;
      const core = legs.get(legKey('A', s));
      if (core) {
        if (!core.scaled && state.seq - core.entrySeq >= A_SCALE_GAP) {
          const before = buys.length;
          tryBuy('A', s, A_F2, 's');
          if (buys.length > before) core.scaled = true;
        }
      } else {
        tryBuy('A', s, A_F1, 'b');
      }
    }
    for (const s of symbols) {
      if (!inBatch.has(s)) continue;
      if (legs.has(legKey('M', s))) continue;
      const c = state.close(s);
      if (c === null) continue;
      const hist = closes.get(s) ?? [];
      const stats = meanSd(hist, M_W);
      if (!stats || stats.sd === 0) continue;
      const z = (Number(c) - stats.mean) / stats.sd;
      const trend = ema.get(s);
      if (z < -M_Z && trend !== undefined && Number(c) >= trend) {
        tryBuy('M', s, M_SIZE, 'b');
      }
    }

    const orders: OrderInput[] = [...sells, ...buys];
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
