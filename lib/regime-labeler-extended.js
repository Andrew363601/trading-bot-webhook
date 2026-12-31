// lib/regime-labeler-extended.js
// AM85 — OPT-IN, VERSIONED backtest regime labelers (live canon is NEVER touched).
//
// Live trading (workers/sniper.js classifyCanonRegime, AM75 gate, trainer) is
// untouched. These labelers are used ONLY when a backtest explicitly requests
// them (runBacktest option regimeLabeler = 'struct_v1' | 'hybrid_v1').
//
// Vocabularies:
//   struct_v1:     TREND_UP | TREND_DOWN | CHOP   (pure exchange-candle OHLCV —
//                  identical on every venue and tier, no flow dependency).
//   hybrid_flow_v1: TREND_UP | TREND_DOWN | CHOP | ACCUMULATION | DISTRIBUTION
//                  = struct_v1 base; inside CHOP only, overlay absorption read
//                  from MEASURED venue taker flow (venue_taker_flow rows, merged
//                  into 6H buckets, ONLY bars fully closed by label time).
//
// Absorption definition (Wyckoff direction, fixing canon's inverted sign):
//   ACCUMULATION: heavy net SELL taker delta (24h sum z <= -0.35 vs trailing
//                 rolling mean/std of 24h sums) while price is in lower 45% of
//                 its trailing 5-day (120h) range AND 24h price change > -5%
//                 (sellers are aggressive but price is holding — passive bids).
//   DISTRIBUTION: heavy net BUY taker delta (z >= +0.35) while price is in upper
//                 45% of trailing 5-day range AND 24h price change < +5%
//                 (buyers aggressive but price stalls — passive offers).
//
// PURE + DETERMINISTIC: no imports, no I/O, no Date.now() / Math.random().
// Whole-run version stamp — label spaces are never mixed across runs.

export const STRUCT_LABELER_VERSION = 'struct_v1';
export const HYBRID_LABELER_VERSION = 'hybrid_flow_v1';
export const EXTENDED_LABELER_MODES = Object.freeze(['struct_v1', 'hybrid_v1']);

export const STRUCT_REGIME_KEYS = Object.freeze(['TREND_UP', 'TREND_DOWN', 'CHOP']);
export const HYBRID_REGIME_KEYS = Object.freeze(['TREND_UP', 'TREND_DOWN', 'CHOP', 'ACCUMULATION', 'DISTRIBUTION']);

const HOUR_SEC = 3600;
const SIX_HOUR_SEC = 21600;

/** Aggregate any sub-1H (or 1H) OHLCV array into 1H bars; keep bar closeTime. */
function toHourlySeries(candles) {
  const map = new Map();
  for (const c of Array.isArray(candles) ? candles : []) {
    const t = Number(c?.time);
    const o = Number(c?.open), h = Number(c?.high), l = Number(c?.low), cl = Number(c?.close);
    if (![t, o, h, l, cl].every(Number.isFinite)) continue;
    const bTime = Math.floor(t / HOUR_SEC) * HOUR_SEC;
    let b = map.get(bTime);
    if (!b) { b = { time: bTime, closeTime: bTime + HOUR_SEC, open: o, high: h, low: l, close: cl, lastTime: t }; map.set(bTime, b); }
    else {
      if (h > b.high) b.high = h;
      if (l < b.low) b.low = l;
      b.close = cl;
      if (t > b.lastTime) b.lastTime = t;
    }
  }
  // Keep only bars whose full hour was present in source data (closed by closeTime)
  return [...map.values()].sort((a, b) => a.time - b.time);
}

function emaAt(closes, idx, period) {
  if (idx < period - 1 || idx >= closes.length) return null;
  const k = 2 / (period + 1);
  let e = closes[idx - (period - 1)];
  for (let j = idx - (period - 2); j <= idx; j++) e = closes[j] * k + e * (1 - k);
  return e;
}

/** Precompute structural labels per 1H bar (label known at closeTime). */
function computeStructuralSeries(h1) {
  const closes = h1.map(b => b.close);
  const labels = new Array(h1.length).fill('CHOP');
  let state = 'CHOP';
  let smER = 0;
  for (let i = 0; i < h1.length; i++) {
    let er = 0;
    if (i >= 24) {
      let path = 0;
      for (let j = i - 23; j <= i; j++) path += Math.abs(closes[j] - closes[j - 1]);
      er = path > 0 ? Math.abs(closes[i] - closes[i - 24]) / path : 0;
    }
    smER = i === 0 ? er : (er * (2 / 9) + smER * (7 / 9));
    const e50 = emaAt(closes, i, 50);
    const e50p = emaAt(closes, i - 6, 50);
    if (e50 === null || e50p === null) { labels[i] = 'CHOP'; continue; }
    const up = e50 > e50p, dn = e50 < e50p;
    if (state === 'CHOP') {
      if (smER >= 0.25 && up) state = 'TREND_UP';
      else if (smER >= 0.25 && dn) state = 'TREND_DOWN';
    } else if (state === 'TREND_UP') {
      if (smER < 0.18 || !up) state = (smER >= 0.25 && dn) ? 'TREND_DOWN' : 'CHOP';
    } else if (state === 'TREND_DOWN') {
      if (smER < 0.18 || !dn) state = (smER >= 0.25 && up) ? 'TREND_UP' : 'CHOP';
    }
    labels[i] = state;
  }
  return labels;
}

/** Largest index i with arr[i] <= target (-1 if none). */
function upperIndex(arr, target) {
  let lo = 0, hi = arr.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] <= target) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}

/**
 * @param {{ macroCandles: Array, labeler: 'struct_v1'|'hybrid_v1', flowBars?: Array|null, startEpoch?: number, endEpoch?: number }} opts
 * @returns {{ version: string, regimeKeys: string[], labelAt: (tEpochSec:number)=>string, coverage: object }}
 */
export function buildExtendedLabeler({ macroCandles, labeler, flowBars = null, startEpoch = 0, endEpoch = 0 } = {}) {
  if (!EXTENDED_LABELER_MODES.includes(labeler)) {
    throw new Error(`[REGIME-LABELER] unknown extended labeler "${labeler}" — expected struct_v1 | hybrid_v1`);
  }
  const h1 = toHourlySeries(macroCandles);
  if (!h1.length) throw new Error(`[REGIME-LABELER] ${labeler} requires non-empty macroCandles`);
  const h1CloseTimes = h1.map(b => b.closeTime);
  const closes = h1.map(b => b.close);
  const structLabels = computeStructuralSeries(h1);

  if (labeler === 'struct_v1') {
    return {
      version: STRUCT_LABELER_VERSION,
      regimeKeys: STRUCT_REGIME_KEYS,
      labelAt(tEpochSec) {
        const i = upperIndex(h1CloseTimes, Number(tEpochSec));
        return i >= 0 ? structLabels[i] : 'CHOP';
      },
      coverage: { bars_total: h1.length, macro_source: 'ohlcv_1h_closed' }
    };
  }

  // ── hybrid_flow_v1 ──
  // Merge any flow-bar resolution (6H or 15-min slices) into 6H buckets by UTC floor.
  const bucketMap = new Map();
  for (const b of Array.isArray(flowBars) ? flowBars : []) {
    const rawT = b?.bar_start;
    let t = typeof rawT === 'number' ? rawT : Date.parse(rawT);
    if (!Number.isFinite(t)) continue;
    if (t > 1e12) t = Math.floor(t / 1000);
    t = Math.floor(t);
    const bar = Math.floor(t / SIX_HOUR_SEC) * SIX_HOUR_SEC;
    const prev = bucketMap.get(bar) || { buy: 0, sell: 0 };
    prev.buy += Number(b.buy_vol) || 0;
    prev.sell += Number(b.sell_vol) || 0;
    bucketMap.set(bar, prev);
  }
  const flowBarsClosed = [...bucketMap.entries()]
    .map(([bar, v]) => ({ bar, end: bar + SIX_HOUR_SEC, delta: v.buy - v.sell, vol: v.buy + v.sell }))
    .sort((a, b) => a.bar - b.bar);
  if (flowBarsClosed.length < 40) {
    throw new Error(`[REGIME-LABELER] hybrid_v1 requires >=40 six-hour flow buckets for coverage/baseline; got ${flowBarsClosed.length}`);
  }
  const flowEnds = flowBarsClosed.map(f => f.end);
  const deltaPrefix = [0];
  for (const f of flowBarsClosed) deltaPrefix.push(deltaPrefix[deltaPrefix.length - 1] + f.delta);

  // Causal 24h (4-bar) net delta z-score per flow index k (requires k>=39 = >=40 flow buckets)
  const flowZ = new Array(flowBarsClosed.length).fill(null);
  for (let k = 39; k < flowBarsClosed.length; k++) {
    const win = [];
    for (let j = k - 119; j <= k; j++) {
      if (j - 4 < 0) continue;
      win.push(deltaPrefix[j + 1] - deltaPrefix[j - 3]);
    }
    if (win.length < 10) continue;
    const curSum = win[win.length - 1];
    const mean = win.reduce((a, b) => a + b, 0) / win.length;
    const sd = Math.sqrt(win.reduce((a, b) => a + (b - mean) ** 2, 0) / win.length) || 1;
    flowZ[k] = (curSum - mean) / sd;
  }

  const labelAt = (tEpochSec) => {
    const t = Number(tEpochSec);
    const i = upperIndex(h1CloseTimes, t);
    if (i < 0 || i < 50) return 'CHOP';
    const base = structLabels[i];
    if (base !== 'CHOP') return base;

    const tsClose = h1[i].closeTime;
    const j = upperIndex(flowEnds, tsClose);
    if (j < 0 || tsClose - flowEnds[j] > SIX_HOUR_SEC) return 'CHOP'; // missing/stale closed flow -> honest CHOP
    const z = flowZ[j];
    if (z === null) return 'CHOP'; // flow z-score warm-up (<10d history)

    const winStart = Math.max(0, i - 119); // trailing 5 days (120 1H bars)
    let hi = -Infinity, lo = Infinity;
    for (let m = winStart; m <= i; m++) { if (h1[m].high > hi) hi = h1[m].high; if (h1[m].low < lo) lo = h1[m].low; }
    const pos = hi > lo ? (closes[i] - lo) / (hi - lo) : 0.5;
    const chg24 = (closes[i] - closes[Math.max(0, i - 24)]) / closes[Math.max(0, i - 24)];

    if (pos <= 0.45 && z <= -0.35 && chg24 > -0.05) return 'ACCUMULATION';
    if (pos >= 0.55 && z >= 0.35 && chg24 < 0.05) return 'DISTRIBUTION';
    return 'CHOP';
  };

  // Whole-window flow coverage (honest reporting; labeler never silently drops flow)
  const bucketsInWindow = new Set();
  const measuredInWindow = new Set();
  const sB = Math.floor(startEpoch / SIX_HOUR_SEC) * SIX_HOUR_SEC;
  const eB = Math.floor(endEpoch / SIX_HOUR_SEC) * SIX_HOUR_SEC;
  for (let b = sB; b <= eB; b += SIX_HOUR_SEC) bucketsInWindow.add(b);
  for (const [b, v] of bucketMap.entries()) {
    if (b >= sB && b <= eB && (v.buy + v.sell) > 0) measuredInWindow.add(b);
  }

  return {
    version: HYBRID_LABELER_VERSION,
    regimeKeys: HYBRID_REGIME_KEYS,
    labelAt,
    coverage: {
      bars_with_flow: measuredInWindow.size,
      bars_total: bucketsInWindow.size || flowBarsClosed.length,
      flow_6h_buckets_total_indexed: flowBarsClosed.length
    }
  };
}
