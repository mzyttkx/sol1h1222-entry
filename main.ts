// Solana 1H Bar Paper Sprint (Dec 22) — SOL on solana-bars-1h.
//
// Strategy: anchored mean reversion with a trend guard, deliberately
// different from a momentum bot. An anchor price (volume-weighted
// typical price over the trailing 24 bars, plain mean when volume is
// absent) defines fair value; the z-score of the close against that
// anchor drives a tranche ladder:
//
//   z <= -2.0   target 97%   (deep discount: full size)
//   z <= -1.1   target 84%
//   z <= -0.45  target 70%
//   -0.45..0.55 target 60%   (near fair value: keep a core, because
//                             beating buy-and-hold needs upside
//                             participation, not just dip entries)
//   z <=  1.1   target 38%   (rich: bank some)
//   z >   1.1   target 18%   (stretched: mostly out, stub remains)
//
// The trend guard keeps reversion honest: when EMA5 < EMA16 by more
// than 0.4% and 8h momentum is below -2.5%, every target is scaled by
// 0.45 (falling markets stay cheap longer than a ladder expects), and
// a fresh 3h drop worse than -4% with a red last bar freezes buys
// entirely for that bar. Conversely a confirmed uptrend (EMA5 > EMA16
// and 8h momentum > 2%) lifts the rich-side targets by 15 points so
// the ladder does not sell a genuine breakout too early. Drawdown
// past 12% caps the target at 40%; past 19% at 10%.
//
// Execution: 8%-of-equity rebalance band, 2-bar cooldown unless the
// gap is over 28%, buy size halved until modelled impact <= 45 bps,
// wider slippage bound on sells than buys (fills land at the next
// open), and a 5-bar stale-book rotation of 11% for trade count.
// Fully deterministic: derived only from the bar stream.
import { runBars } from './vendor/makefun-bars.ts';

const ASSET = 'SOL';

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}
function mean(xs: number[]): number {
  let s = 0;
  for (const x of xs) s += x;
  return xs.length ? s / xs.length : 0;
}
function stdev(xs: number[]): number {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return Math.sqrt(mean(xs.map((x) => (x - m) ** 2)));
}
function ema(xs: number[], span: number): number {
  const k = 2 / (Math.min(span, xs.length) + 1);
  let a = xs[0]!;
  for (let i = 1; i < xs.length; i++) a = xs[i]! * k + a * (1 - k);
  return a;
}

type Seen = { close: number; typical: number; volume: number };
const seen: Seen[] = [];
let lastOrderBar = -10;
let peakEquity = 0;

await runBars({
  onBatch(state, batch) {
    const bar = batch.bars.find((b) => b.symbol === ASSET);
    const info = state.symbols.get(ASSET);
    if (!bar || !info) return [];
    const scale = 10 ** info.price_scale;
    const close = Number(BigInt(bar.c)) / scale;
    if (!(close > 0)) return [];
    const typical =
      (Number(BigInt(bar.h)) / scale +
        Number(BigInt(bar.l)) / scale +
        close) / 3;
    const volume =
      bar.v === null ? 0 : Number(BigInt(bar.v)) / 10 ** info.qty_scale;
    seen.push({ close, typical, volume });
    if (seen.length > 120) seen.shift();
    if (state.warmingUp) return [];

    const barIndex = state.seq - state.warmupBars;
    const quoteScale = state.hello.capital.quote_scale;
    const equity = Number(state.equity) / 10 ** quoteScale;
    if (!(equity > 0)) return [];
    if (equity > peakEquity) peakEquity = equity;
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

    const closes = seen.map((s) => s.close);
    const n = closes.length;
    const ago = (k: number) => closes[Math.max(0, n - 1 - k)]!;
    const mom3 = close / ago(3) - 1;
    const mom8 = close / ago(8) - 1;
    const lastRet = close / ago(1) - 1;

    // Volume-weighted anchor over the trailing 24 bars.
    const window = seen.slice(-24);
    const volSum = window.reduce((a, s) => a + s.volume, 0);
    const anchor = volSum > 0
      ? window.reduce((a, s) => a + s.typical * s.volume, 0) / volSum
      : mean(window.map((s) => s.close));
    const sigma = stdev(window.map((s) => s.close)) || close * 0.005;
    const z = (close - anchor) / sigma;

    // --- Tranche ladder --------------------------------------------------
    let target =
      z <= -2.0 ? 0.97 :
      z <= -1.1 ? 0.84 :
      z <= -0.45 ? 0.7 :
      z <= 0.55 ? 0.6 :
      z <= 1.1 ? 0.38 : 0.18;
    if (n <= 2) target = 0.74; // cold start core position

    const spread = (ema(closes, 5) - ema(closes, 16)) / close;
    const downtrend = spread < -0.0035 && mom8 < -0.022;
    const uptrend = spread > 0.0035 && mom8 > 0.018;
    if (downtrend) target *= 0.38;
    if (uptrend && z > 0.55) target = Math.min(0.82, target + 0.18);
    if (drawdown > 0.12) target = Math.min(target, 0.4);
    if (drawdown > 0.19) target = Math.min(target, 0.1);
    const buyFreeze = mom3 < -0.04 && lastRet < 0 && z > -2.4;

    const pos = state.positions.get(ASSET);
    const heldQty = pos?.qty ?? 0n;
    const heldValue = heldQty > 0n ? state.value(ASSET, heldQty) : 0n;
    const weight = equity > 0 ? Number(heldValue) / 10 ** quoteScale / equity : 0;
    const gap = target - weight;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const cooledDown = barIndex - lastOrderBar >= 2 || Math.abs(gap) > 0.28;

    const buy = (amount: bigint) => {
      lastOrderBar = barIndex;
      return [{
        side: 'buy' as const, symbol: ASSET,
        notional_quote_units: amount, max_slippage_bps: 140,
      }];
    };
    const sell = (qty: bigint) => {
      lastOrderBar = barIndex;
      return [{ side: 'sell' as const, symbol: ASSET, qty, max_slippage_bps: 240 }];
    };
    const sizedBuy = (fraction: number): bigint => {
      let amount = BigInt(Math.floor(equity * fraction * 10 ** quoteScale));
      const cashCap = (state.cash * 97n) / 100n;
      if (amount > cashCap) amount = cashCap;
      const room = state.weightRoom(ASSET);
      if (amount > room) amount = room;
      for (let i = 0; i < 8; i++) {
        const impact = state.impactBps(ASSET, amount);
        if (impact === null || impact <= 38n) break;
        amount /= 2n;
      }
      return amount;
    };

    if (cooledDown && gap > 0.07 && !buyFreeze) {
      const amount = sizedBuy(gap);
      if (amount >= minNotional && amount > 0n) return buy(amount);
      return [];
    }
    if (cooledDown && gap < -0.07 && heldQty > 0n && weight > 0) {
      const frac = clamp(-gap / weight, 0, 1);
      const qty =
        frac >= 0.999 ? heldQty
        : (heldQty * BigInt(Math.floor(frac * 10_000))) / 10_000n;
      if (qty > 0n) return sell(qty);
      return [];
    }

    // Stale book rotation, direction follows the ladder's lean.
    if (barIndex - lastOrderBar >= 4 && drawdown <= 0.19) {
      if (z > 0.25 && weight > 0.45 && heldQty > 0n) {
        const qty = (heldQty * 9n) / 100n;
        if (qty > 0n) return sell(qty);
      } else if (z <= 0.25 && !buyFreeze && !downtrend) {
        const amount = sizedBuy(0.09);
        if (amount >= minNotional && amount > 0n) return buy(amount);
      }
    }
    return [];
  },
});
