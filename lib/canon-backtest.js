// lib/canon-backtest.js
// 🟢 PUSH AM80 — canon-faithful regime labeler for backtests.
//
// Replaces the OHLCV mimic (lib/regime-proxy.js) inside lib/backtester.js with
// the LIVE canon classifier's exact logic and constructions, replayed on
// historical data:
//   - thresholds: workers/sniper.js classifyCanonRegime (verbatim 1.5 / 25000 /
//     2500 / 1.2 / 0.8, incl. the `Math.max(atr5m, 0.01)` denominator and the
//     `(bidAskRatio || 0)` falsy-guard semantics)
//   - CVD: workers/sniper.js fetchMicrostructure macro loop (volume ×
//     (close − open)/range over the last 50 6H bars, live open-fallback chain)
//   - POC: workers/sniper.js fetchMicrostructure volume profile (last 150 6H
//     bars, typical price, 50 buckets, peak sort, currentPrice fallback)
//   - ATR: fetchMicrostructure true-range mean over the last 14 trigger candles
//   - bidAskRatio: MEASURED taker-flow ratio (Kraken venue flow, table
//     venue_taker_flow via migration 066) — correlated with book pressure, not
//     identical; the AM80 parity matrix measures exactly this.
//
// PURE + DETERMINISTIC: no imports, no I/O, no Date.now()/Math.random().
// Same inputs -> same labels, always (regime-proxy.js doctrine).
//
// HONEST-ABSENT: bidAskRatio == null -> ACCUMULATION/DISTRIBUTION unresolvable
// -> 'CHOP'. Never a guess. Live tracking is untouched: the AM75 gate, trainer,
// and brain read the LIVE classifier (workers/sniper.js), never this module.

export const CANON_BT_VERSION = 'canon_bt_v1';
export const FALLBACK_VERSION = 'proxy_v2_fallback';

// Reserved slot for what the AM80 parity matrix reveals. 1.0 = no offset.
// RULE: a calibrated value ships WITH a version bump (canon_bt_v2) — never
// silent drift (AM80 ratification).
export const BIDASK_CALIBRATION = 1.0;

// Canon thresholds VERBATIM from workers/sniper.js classifyCanonRegime.
// Exported frozen so the check battery pins them byte-for-byte.
export const CANON_THRESHOLDS = Object.freeze({
  ATRDIST_TREND: 1.5,   // atrDist > 1.5  && |cvd6h| > 25000        -> TREND
  CVD_TREND: 25000,
  ATRDIST_RANGE: 1.0,   // atrDist < 1.0 gates both ACCUM and DIST
  CVD_ACCUM: 2500,      // cvd6h > 2500  && bidAskRatio > 1.2        -> ACCUMULATION
  BIDASK_ACCUM: 1.2,
  CVD_DIST: -2500,      // cvd6h < -2500 && bidAskRatio < 0.8        -> DISTRIBUTION
  BIDASK_DIST: 0.8,
});

// Live-parity construction constants (workers/sniper.js fetchMicrostructure).
export const CVD_WINDOW = 50;      // macroCvdCandles = macroCandles.slice(-50)
export const POC_WINDOW = 150;     // pocCandles = macroCandles.slice(-150)
export const POC_BUCKETS = 50;     // numBuckets = 50
export const ATR_WINDOW = 14;      // trueRanges.slice(-14)
export const SIX_HOUR_SEC = 21600; // canon regime TF is FIXED 6H (TF-invariant)

/**
 * The canon classifier, verbatim. Returns 'TREND' | 'CHOP' | 'ACCUMULATION' |
 * 'DISTRIBUTION'; never null. Non-finite price/poc/atr5m/cvd6h -> 'CHOP'
 * (honest degrade). bidAskRatio == null -> ACCUM/DIST unresolvable -> 'CHOP'.
 *
 * @param {{price:number, poc:number, atr5m:number, cvd6h:number, bidAskRatio:(number|null)}} o
 * @returns {'TREND'|'CHOP'|'ACCUMULATION'|'DISTRIBUTION'}
 */
export function classifyCanonBacktest({ price, poc, atr5m, cvd6h, bidAskRatio } = {}) {
  const bidAsk = bidAskRatio == null ? null : bidAskRatio * BIDASK_CALIBRATION;
  if (![price, poc, atr5m, cvd6h].every(Number.isFinite)) return 'CHOP';
  const t = CANON_THRESHOLDS;
  const atrDist = poc > 0 ? Math.abs(price - poc) / Math.max(atr5m, 0.01) : 0;
  if (atrDist > t.ATRDIST_TREND && Math.abs(cvd6h) > t.CVD_TREND) return 'TREND';
  if (atrDist < t.ATRDIST_RANGE && cvd6h > t.CVD_ACCUM && (bidAsk || 0) > t.BIDASK_ACCUM) return 'ACCUMULATION';
  if (atrDist < t.ATRDIST_RANGE && cvd6h < t.CVD_DIST && (bidAsk || 0) < t.BIDASK_DIST) return 'DISTRIBUTION';
  return 'CHOP';
}

// ── live-construction helpers (copied verbatim from fetchMicrostructure) ────

/**
 * CVD over the 6H window — verbatim workers/sniper.js fetchMicrostructure
 * macro loop (incl. the open-fallback chain NaN -> prev close -> close).
 */
function macroCvd(cvdCandles) {
  let cvd = 0;
  for (let i = 0; i < cvdCandles.length; i++) {
    const c = cvdCandles[i]; const range = c.high - c.low;
    let openPrice = c.open;
    if (isNaN(openPrice) || openPrice === undefined) { openPrice = i > 0 ? cvdCandles[i - 1].close : c.close; }
    if (range > 0) { cvd += c.volume * ((c.close - openPrice) / range); }
  }
  return cvd;
}

/**
 * POC over the 6H window — verbatim workers/sniper.js fetchMicrostructure
 * volume profile: 50 typical-price buckets over the min/max envelope, volume
 * weighted, interior local peaks sorted by volume; highest peak, else the
 * current price (live's fallback).
 */
function macroPoc(pocCandles, currentPrice) {
  let minPrice = Infinity; let maxPrice = -Infinity;
  pocCandles.forEach((c) => { if (c.low < minPrice) minPrice = c.low; if (c.high > maxPrice) maxPrice = c.high; });
  const numBuckets = POC_BUCKETS; const bucketSize = (maxPrice - minPrice) / numBuckets;
  const volumeProfile = new Array(numBuckets).fill(0);
  pocCandles.forEach((c) => {
    const typicalPrice = (c.high + c.low + c.close) / 3;
    let bucketIndex = Math.floor((typicalPrice - minPrice) / bucketSize);
    if (bucketIndex >= numBuckets) bucketIndex = numBuckets - 1;
    if (bucketIndex < 0) bucketIndex = 0;
    volumeProfile[bucketIndex] += c.volume;
  });
  const peaks = [];
  for (let i = 1; i < numBuckets - 1; i++) {
    if (volumeProfile[i] > volumeProfile[i - 1] && volumeProfile[i] > volumeProfile[i + 1]) {
      peaks.push({ price: minPrice + (i * bucketSize) + (bucketSize / 2), volume: volumeProfile[i] });
    }
  }
  peaks.sort((a, b) => b.volume - a.volume);
  return peaks.length > 0 ? peaks[0].price : currentPrice;
}

/**
 * ATR + current price from trigger candles — verbatim fetchMicrostructure
 * trigger loop restricted to the last N true ranges (live slices -14 from the
 * full walk; identical because ranges only look back one candle).
 */
function triggerAtrLastN(trigs, lastIdx, n) {
  if (lastIdx < 1) return 0;
  const start = Math.max(1, lastIdx - (n - 1));
  const trueRanges = [];
  for (let i = start; i <= lastIdx; i++) {
    const c = trigs[i]; const prev = trigs[i - 1];
    trueRanges.push(Math.max(c.high - c.low, Math.abs(c.high - prev.close), Math.abs(c.low - prev.close)));
  }
  return trueRanges.length > 0
    ? trueRanges.reduce((a, b) => a + b, 0) / Math.min(n, trueRanges.length)
    : 0;
}

// ── aggregation + flow plumbing ─────────────────────────────────────────────

/** First index with time > t in an ascending array (binary search). */
function upperBound(sortedTimes, t) {
  let lo = 0; let hi = sortedTimes.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (sortedTimes[mid] <= t) lo = mid + 1; else hi = mid; }
  return lo;
}

/** Median positive inter-candle delta — macro TF inference when not passed. */
function inferTfSec(sortedCandles) {
  const diffs = [];
  for (let i = 1; i < sortedCandles.length; i++) {
    const d = sortedCandles[i].time - sortedCandles[i - 1].time;
    if (d > 0) diffs.push(d);
  }
  if (diffs.length === 0) return 0;
  diffs.sort((a, b) => a - b);
  return diffs[diffs.length >> 1];
}

/**
 * Aggregate any sub-6H OHLCV series into COMPLETE, epoch-aligned 6H bars
 * (open = first, high/low = extremes, close = last, volume = sum).
 * Partial buckets are DROPPED — a label at time T must only see closed 6H
 * bars (live reads the last closed 6H profile likewise). A bucket is complete
 * iff it contains a candle in its final expected slot (bar + 21600 − tf).
 *
 * @returns {Array<{time:number,open:number,high:number,low:number,close:number,volume:number}>}
 *          ascending by time; [] when the series cannot aggregate honestly.
 */
export function sixHourAggregate(candles, macroTfSec) {
  const sorted = (Array.isArray(candles) ? candles : [])
    .map((c) => ({
      time: Number(c.time), open: Number(c.open), high: Number(c.high),
      low: Number(c.low), close: Number(c.close), volume: Number(c.volume) || 0
    }))
    .filter((c) => [c.time, c.open, c.high, c.low, c.close].every(Number.isFinite))
    .sort((a, b) => a.time - b.time);
  if (sorted.length === 0) return [];
  const tf = Number.isFinite(macroTfSec) && macroTfSec > 0 ? macroTfSec : inferTfSec(sorted);
  if (!(tf > 0) || tf > SIX_HOUR_SEC) return []; // sub-6H macro required; else honest-empty

  const out = [];
  let cur = null;
  const flush = () => {
    if (cur && cur.lastTime >= cur.time + SIX_HOUR_SEC - tf) {
      out.push({ time: cur.time, open: cur.open, high: cur.high, low: cur.low, close: cur.close, volume: cur.volume });
    }
  };
  for (const c of sorted) {
    const bar = Math.floor(c.time / SIX_HOUR_SEC) * SIX_HOUR_SEC;
    if (!cur || cur.time !== bar) {
      flush();
      cur = { time: bar, open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume, lastTime: c.time };
    } else {
      if (c.high > cur.high) cur.high = c.high;
      if (c.low < cur.low) cur.low = c.low;
      cur.close = c.close;
      cur.volume += c.volume;
      cur.lastTime = c.time;
    }
  }
  flush();
  return out;
}

/** bar_start (ISO string | epoch s/ms | Date) -> epoch seconds, else NaN. */
function toEpochSec(v) {
  if (v instanceof Date) return Math.floor(v.getTime() / 1000);
  if (typeof v === 'number') return Number.isFinite(v) ? (v > 1e12 ? Math.floor(v / 1000) : Math.floor(v)) : NaN;
  const s = String(v ?? '');
  if (/^\d+(\.\d+)?$/.test(s)) { const n = Number(s); return n > 1e12 ? Math.floor(n / 1000) : Math.floor(n); }
  const parsed = Date.parse(s);
  return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : NaN;
}

/**
 * flowBars -> Map(6H bar start epoch -> ratio). Rows for the same bar merge
 * (defensive; the table's unique(symbol, bar_start) makes this a no-op).
 * All-buys bar -> Infinity (measured truth); empty bar -> null (honest-absent).
 */
function buildFlowIndex(flowBars) {
  if (!Array.isArray(flowBars) || flowBars.length === 0) return null;
  const acc = new Map();
  for (const b of flowBars) {
    if (!b) continue;
    const t = toEpochSec(b.bar_start);
    if (!Number.isFinite(t)) continue;
    const bar = Math.floor(t / SIX_HOUR_SEC) * SIX_HOUR_SEC;
    const prev = acc.get(bar) || { buy: 0, sell: 0 };
    prev.buy += Number(b.buy_vol) || 0;
    prev.sell += Number(b.sell_vol) || 0;
    acc.set(bar, prev);
  }
  if (acc.size === 0) return null;
  const m = new Map();
  for (const [bar, v] of acc) {
    m.set(bar, v.sell > 0 ? v.buy / v.sell : (v.buy > 0 ? Infinity : null));
  }
  return m;
}

/**
 * Build the per-run canon label index. Called ONCE per backtest run; the
 * returned object is queried per ENTRY bar via classifyAt (binary-searched
 * window + canon math). No flow bars -> usedCanon:false and the CALLER falls
 * back to classifyRegimeProxy wholesale (never mixed within one run).
 *
 * Window semantics: the 6H canon window at label time T = complete bars fully
 * closed by T (bar_end <= T; the still-forming bar is excluded), and the flow
 * ratio reads the last 6H bar fully closed by T — never the forming bar
 * (no look-ahead).
 *
 * @param {Object} o
 * @param {Array<{time:number,open:number,high:number,low:number,close:number,volume:number}>} o.macroCandles
 * @param {Array<{time:number,open:number,high:number,low:number,close:number,volume:number}>} o.triggerCandles
 * @param {Array<{symbol?:string, bar_start:(string|number|Date), buy_vol:(number|string), sell_vol:(number|string), trade_count?:number}>|null} o.flowBars
 * @param {number} [o.macroTfSec] - macro TF seconds (run config); inferred from
 *        the series when absent.
 * @returns {{ usedCanon: boolean,
 *             classifyAt: ((t:number)=>{label:string, inputs:object})|null,
 *             coverage: {bars_with_flow:number, bars_total:number}|null }}
 */
export function buildCanonInputs({ macroCandles, triggerCandles, flowBars, macroTfSec } = {}) {
  const flow = buildFlowIndex(flowBars);
  if (!flow) return { usedCanon: false, classifyAt: null, coverage: null };

  const mSec = Number.isFinite(macroTfSec) && macroTfSec > 0 ? macroTfSec : inferTfSec(
    (Array.isArray(macroCandles) ? macroCandles : []).map((c) => ({ time: Number(c.time) }))
      .filter((c) => Number.isFinite(c.time)).sort((a, b) => a.time - b.time)
  );
  const sixH = sixHourAggregate(macroCandles, mSec);
  const times = sixH.map((c) => c.time);

  const triggers = (Array.isArray(triggerCandles) ? triggerCandles : [])
    .map((c) => ({
      time: Number(c.time), open: Number(c.open), high: Number(c.high),
      low: Number(c.low), close: Number(c.close)
    }))
    .filter((c) => [c.time, c.open, c.high, c.low, c.close].every(Number.isFinite))
    .sort((a, b) => a.time - b.time);
  const triggerTimes = triggers.map((c) => c.time);

  const classifyAt = (barTimeRaw) => {
    const barTime = Number(barTimeRaw);
    if (!Number.isFinite(barTime)) {
      return { label: 'CHOP', inputs: { price: NaN, poc: NaN, atr5m: NaN, cvd6h: NaN, bidAskRatio: null } };
    }
    // 6H bars fully closed by barTime.
    const window = sixH.slice(0, upperBound(times, barTime - SIX_HOUR_SEC));

    // ATR + current price from trigger candles <= barTime (live construction).
    const lastIdx = upperBound(triggerTimes, barTime) - 1;
    const currentPrice = lastIdx >= 0 ? triggers[lastIdx].close : NaN;
    const atr = triggerAtrLastN(triggers, lastIdx, ATR_WINDOW);

    const pocCandles = window.slice(-POC_WINDOW);
    const poc = pocCandles.length > 0 ? macroPoc(pocCandles, currentPrice) : currentPrice;
    const cvd6h = macroCvd(window.slice(-CVD_WINDOW));

    // Measured taker-flow ratio from the last 6H bar fully CLOSED by barTime
    // (floor((T-1)/21600)). Reading the "containing" bar would peek at trades
    // AFTER T (look-ahead) whenever T sits mid-bar; the live book read at T
    // reflects flow accrued up to T, which the last closed bar approximates
    // honestly and deterministically.
    const closedFlowBar = Math.floor((barTime - 1) / SIX_HOUR_SEC) * SIX_HOUR_SEC;
    const bidAskRatio = flow.has(closedFlowBar) ? flow.get(closedFlowBar) : null;

    const inputs = { price: currentPrice, poc, atr5m: atr, cvd6h, bidAskRatio };
    return { label: classifyCanonBacktest(inputs), inputs };
  };

  const barsWithFlow = sixH.reduce((acc, c) => acc + (flow.has(c.time) ? 1 : 0), 0);
  return { usedCanon: true, classifyAt, coverage: { bars_with_flow: barsWithFlow, bars_total: sixH.length } };
}
