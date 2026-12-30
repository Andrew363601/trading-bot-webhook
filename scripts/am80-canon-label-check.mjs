#!/usr/bin/env node
// AM80 validation battery: lib/canon-backtest.js pure-function checks + scope guards.
// Run: node scripts/am80-canon-label-check.mjs   (exits 1 on any FAIL)
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CANON_BT_VERSION, FALLBACK_VERSION, BIDASK_CALIBRATION, CANON_THRESHOLDS,
  CVD_WINDOW, POC_WINDOW, POC_BUCKETS, ATR_WINDOW, SIX_HOUR_SEC,
  classifyCanonBacktest, buildCanonInputs, sixHourAggregate
} from '../lib/canon-backtest.js';
import { classifyRegimeProxy, REGIME_PROXY_VERSION } from '../lib/regime-proxy.js';

const here = dirname(fileURLToPath(import.meta.url));
const results = [];
const check = (name, cond, extra = '') => results.push({ name, ok: !!cond, extra });
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ── fixtures (6H canon bars + 5m triggers) ──────────────────────────────────
function rng(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }
const T0 = 1700000000 - (1700000000 % SIX_HOUR_SEC); // epoch-aligned anchor

// Strong uptrend 6H bars (+4/bar) — |cvd| >> 25000, price far from POC.
// A volume bulge early in the window gives the profile a real interior peak so
// POC lands BELOW the trend end (flat volumes would yield zero peaks ->
// poc = currentPrice -> atrDist 0 -> never TREND).
function trend6H(n) {
  const out = []; let p = 100;
  for (let i = 0; i < n; i++) {
    p += 4;
    const vol = i >= 5 && i <= 8 ? 50000 : 1000;
    out.push({ time: T0 + i * SIX_HOUR_SEC, open: p - 4, high: p + 1, low: p - 5, close: p, volume: vol });
  }
  return out;
}
// Banded sawtooth (open 99.5 -> close 100.4 every bar) — cvd >> +2500 near POC.
function accumBands6H(n) {
  const out = [];
  for (let i = 0; i < n; i++) {
    out.push({ time: T0 + i * SIX_HOUR_SEC, open: 99.5, high: 100.5, low: 99.4, close: 100.4, volume: 5000 });
  }
  return out;
}
// Mirror banded sawtooth (open 100.5 -> close 99.6) — cvd << -2500 near POC.
function distBands6H(n) {
  const out = [];
  for (let i = 0; i < n; i++) {
    out.push({ time: T0 + i * SIX_HOUR_SEC, open: 100.5, high: 100.6, low: 99.5, close: 99.6, volume: 5000 });
  }
  return out;
}
// Flat range with alternating direction — cvd ~ 0, price ~ POC.
function flat6H(n) {
  const rnd = rng(7); const out = []; let p = 100;
  for (let i = 0; i < n; i++) {
    const dir = i % 2 === 0 ? 1 : -1;
    p = 100 + (rnd() - 0.5) * 0.2;
    out.push({ time: T0 + i * SIX_HOUR_SEC, open: 100 - dir * 0.3, high: 100.4, low: 99.6, close: 100 + dir * 0.3, volume: 100 });
  }
  return out;
}
// 5m triggers inside the final bars of the series (small ranges vs 6H moves).
function triggers5M(macroBars, perBar, driftPer6H) {
  const out = [];
  const startBar = 0;
  for (let b = startBar; b < macroBars.length; b++) {
    const base = macroBars[b].open;
    const step = driftPer6H / perBar;
    for (let k = 0; k < perBar; k++) {
      const t = macroBars[b].time + k * 300;
      const o = base + k * step;
      out.push({ time: t, open: o, high: o + 0.3, low: o - 0.3, close: o + step });
    }
  }
  return out;
}
// One flow bar per macro bar (bid/sell volumes -> ratio).
function flowFor(macroBars, buy, sell) {
  return macroBars.map((c) => ({ symbol: 'TEST', bar_start: c.time * 1000, buy_vol: buy, sell_vol: sell, trade_count: 100 }));
}

const BAR_END = (c) => c.time + SIX_HOUR_SEC;

// ── 1. classifyCanonBacktest — threshold semantics, verbatim canon ──────────
check('thresholds exported verbatim (1.5 / 25000 / 2500 / 1.2 / 0.8)',
  eq(CANON_THRESHOLDS, { ATRDIST_TREND: 1.5, CVD_TREND: 25000, ATRDIST_RANGE: 1.0, CVD_ACCUM: 2500, BIDASK_ACCUM: 1.2, CVD_DIST: -2500, BIDASK_DIST: 0.8 }),
  JSON.stringify(CANON_THRESHOLDS));
check('BIDASK_CALIBRATION default 1.0 (no offset)', BIDASK_CALIBRATION === 1.0, String(BIDASK_CALIBRATION));
check('version stamps exported', CANON_BT_VERSION === 'canon_bt_v1' && FALLBACK_VERSION === 'proxy_v2_fallback', `${CANON_BT_VERSION} / ${FALLBACK_VERSION}`);
check('live construction constants (50 / 150 / 50 / 14 / 21600)',
  CVD_WINDOW === 50 && POC_WINDOW === 150 && POC_BUCKETS === 50 && ATR_WINDOW === 14 && SIX_HOUR_SEC === 21600);

check('trending inputs -> TREND', classifyCanonBacktest({ price: 500, poc: 400, atr5m: 0.6, cvd6h: 160000, bidAskRatio: 1.0 }) === 'TREND');
check('trending inputs (negative tide) -> TREND', classifyCanonBacktest({ price: 60, poc: 160, atr5m: 0.6, cvd6h: -160000, bidAskRatio: 1.0 }) === 'TREND');
check('accum-shaped inputs + ratio>1.2 -> ACCUMULATION', classifyCanonBacktest({ price: 100.4, poc: 100.13, atr5m: 1.0, cvd6h: 204500, bidAskRatio: 1.5 }) === 'ACCUMULATION');
check('dist-shaped inputs + ratio<0.8 -> DISTRIBUTION', classifyCanonBacktest({ price: 99.6, poc: 99.86, atr5m: 1.0, cvd6h: -204500, bidAskRatio: 0.5 }) === 'DISTRIBUTION');
check('accum-shaped inputs + null bidAsk -> CHOP (honest-absent)',
  classifyCanonBacktest({ price: 100.4, poc: 100.13, atr5m: 1.0, cvd6h: 204500, bidAskRatio: null }) === 'CHOP');
check('missing bidAsk key behaves as null -> CHOP',
  classifyCanonBacktest({ price: 100.4, poc: 100.13, atr5m: 1.0, cvd6h: 204500 }) === 'CHOP');
check('non-finite price -> CHOP', classifyCanonBacktest({ price: NaN, poc: 100, atr5m: 1, cvd6h: 0, bidAskRatio: 1 }) === 'CHOP');
check('non-finite cvd -> CHOP', classifyCanonBacktest({ price: 100, poc: 100, atr5m: 1, cvd6h: Infinity, bidAskRatio: 1 }) === 'CHOP');
check('determinism (same inputs twice)', classifyCanonBacktest({ price: 500, poc: 400, atr5m: 0.6, cvd6h: 160000, bidAskRatio: 1.1 })
  === classifyCanonBacktest({ price: 500, poc: 400, atr5m: 0.6, cvd6h: 160000, bidAskRatio: 1.1 }));

// ── 2. sixHourAggregate — whole-bar alignment, partial buckets dropped ──────
{
  const hourly = [];
  for (let i = 0; i < 13; i++) hourly.push({ time: T0 + i * 3600, open: 1, high: 2, low: 0.5, close: 1.5, volume: 10 });
  const agg = sixHourAggregate(hourly, 3600);
  check('6H aggregate: 12 hourly bars -> 2 complete 6H bars', agg.length === 2, `got ${agg.length}`);
  check('6H aggregate: partial trailing bucket dropped', agg.every((c) => (c.time % SIX_HOUR_SEC) === 0));
  check('6H aggregate: volume summed', agg[0].volume === 60, String(agg[0].volume));
  const gap = sixHourAggregate([
    { time: T0, open: 1, high: 2, low: 0.5, close: 1.5, volume: 10 },
    { time: T0 + 3600, open: 1, high: 2, low: 0.5, close: 1.5, volume: 10 }
  ], 3600);
  check('6H aggregate: gap bars dropped honestly', gap.length === 0, `got ${gap.length}`);
}

// ── 3. buildCanonInputs — full replay through the canon path ────────────────
{
  const macro = trend6H(60);
  const trig = triggers5M(macro, 12, 4);
  const flow = flowFor(macro, 6000, 4000);
  const lastBar = macro[macro.length - 1];
  const idx = buildCanonInputs({ macroCandles: macro, triggerCandles: trig, flowBars: flow, macroTfSec: SIX_HOUR_SEC });
  check('canon index built with flow', idx.usedCanon === true && typeof idx.classifyAt === 'function');
  const r = idx.classifyAt(BAR_END(lastBar));
  check('trending replay -> TREND', r.label === 'TREND', JSON.stringify(r.inputs));
  check('replay inputs finite + measured bidAsk', [r.inputs.price, r.inputs.poc, r.inputs.atr5m, r.inputs.cvd6h].every(Number.isFinite)
    && r.inputs.bidAskRatio === 1.5, JSON.stringify(r.inputs));
  check('cvd6h in trend replay far exceeds 25000', Math.abs(r.inputs.cvd6h) > 25000, String(r.inputs.cvd6h));
  check('coverage counted', idx.coverage && idx.coverage.bars_total === 60 && idx.coverage.bars_with_flow === 60, JSON.stringify(idx.coverage));

  // Honest-absent inside a run: flow bars only on the FIRST half of the window.
  const halfFlow = flowFor(macro.slice(0, 30), 6000, 4000);
  const idx2 = buildCanonInputs({ macroCandles: macro, triggerCandles: trig, flowBars: halfFlow, macroTfSec: SIX_HOUR_SEC });
  const covered = idx2.classifyAt(BAR_END(macro[29]));
  const uncovered = idx2.classifyAt(BAR_END(lastBar));
  check('covered bar resolves (ACCUM/DIST/TREND possible)', covered.inputs.bidAskRatio !== null, JSON.stringify(covered.inputs));
  check('uncovered bar -> bidAskRatio null', uncovered.inputs.bidAskRatio === null);
  check('uncovered accum-shaped bar -> CHOP via banded replay', (() => {
    const bands = accumBands6H(60);
    const bandFlow = flowFor(bands.slice(0, 30), 6000, 4000);
    const idx3 = buildCanonInputs({ macroCandles: bands, triggerCandles: triggers5M(bands, 12, 0.9), flowBars: bandFlow, macroTfSec: SIX_HOUR_SEC });
    const a = idx3.classifyAt(BAR_END(bands[29])).label;  // flow-covered band bar
    const b = idx3.classifyAt(BAR_END(bands[bands.length - 1])).label; // uncovered band bar
    return a === 'ACCUMULATION' && b === 'CHOP';
  })(), `covered=${'see fixture'} uncovered=${uncovered.label}`);

  // Distribution replay through the full pipeline.
  const dbands = distBands6H(60);
  const idx4 = buildCanonInputs({ macroCandles: dbands, triggerCandles: triggers5M(dbands, 12, -0.9), flowBars: flowFor(dbands, 4000, 6000), macroTfSec: SIX_HOUR_SEC });
  check('dist-shaped replay -> DISTRIBUTION', idx4.classifyAt(BAR_END(dbands[dbands.length - 1])).label === 'DISTRIBUTION',
    JSON.stringify(idx4.classifyAt(BAR_END(dbands[dbands.length - 1])).inputs));

  // Flat range -> CHOP.
  const flat = flat6H(60);
  const idx5 = buildCanonInputs({ macroCandles: flat, triggerCandles: triggers5M(flat, 12, 0.1), flowBars: flowFor(flat, 5000, 5000), macroTfSec: 3600 });
  check('flat range replay -> CHOP', idx5.classifyAt(BAR_END(flat[flat.length - 1])).label === 'CHOP',
    JSON.stringify(idx5.classifyAt(BAR_END(flat[flat.length - 1])).inputs));

  // No flow -> usedCanon false (the caller falls back to the proxy wholesale).
  const idx6 = buildCanonInputs({ macroCandles: macro, triggerCandles: trig, flowBars: null, macroTfSec: 3600 });
  check('no flowBars -> usedCanon false + classifyAt null', idx6.usedCanon === false && idx6.classifyAt === null && idx6.coverage === null);
  const idx7 = buildCanonInputs({ macroCandles: macro, triggerCandles: trig, flowBars: [], macroTfSec: 3600 });
  check('empty flowBars -> usedCanon false', idx7.usedCanon === false);

  // Determinism of the whole index.
  const rA = idx.classifyAt(BAR_END(lastBar));
  const rB = buildCanonInputs({ macroCandles: macro, triggerCandles: trig, flowBars: flow, macroTfSec: SIX_HOUR_SEC }).classifyAt(BAR_END(lastBar));
  check('replay determinism (same fixtures twice)', rA.label === rB.label && eq(rA.inputs, rB.inputs));
}

// ── 4. proxy module untouched and still functional ──────────────────────────
check('regime-proxy version still proxy_v2 (module untouched)', REGIME_PROXY_VERSION === 'proxy_v2', REGIME_PROXY_VERSION);
check('classifyRegimeProxy still answers (empty -> CHOP)', classifyRegimeProxy([]) === 'CHOP');

// ── 5. scope guards (in-script greps — files on disk, not fixtures) ─────────
const read = (p) => readFileSync(join(here, '..', p), 'utf8');
const sniper = read('workers/sniper.js');
const proxy = read('lib/regime-proxy.js');
const brain = read('hermes-brain.js');
const backtester = read('lib/backtester.js');
const service = read('lib/backtest-service.js');
const trainer = read('lib/train-calibration-models.py');
let gateSql = '';
try { gateSql = read('supabase/migrations/065-regime-gate-toggle.sql'); } catch { /* absent */ }

check('scope: live sniper does NOT import the backtest labeler', !/canon-backtest/i.test(sniper));
check('scope: live sniper still hosts classifyCanonRegime', /function classifyCanonRegime/.test(sniper));
check('scope: brain does not reference the backtest labeler', !/canon-backtest|CANON_BT_VERSION|classifyCanonBacktest/.test(brain));
check('scope: trainer does not reference the backtest labeler', !/canon-backtest|CANON_BT_VERSION/.test(trainer));
check('scope: regime-proxy untouched (no canon-backtest import/calls)', !/canon-backtest|classifyCanonBacktest/i.test(proxy));
check('scope: gate migration still declares the AM75 toggle', /regime_gate_enabled/.test(gateSql), '065 present + intact');
check('wiring: backtester imports BOTH labelers (canon + proxy fallback)',
  /buildCanonInputs/.test(backtester) && /classifyRegimeProxy/.test(backtester));
check('wiring: backtester stamps the run-level version from the label source',
  /regime_proxy_version: canonLabelVersion/.test(backtester));
check('wiring: service passes flowBars into runBacktest', /flowBars/.test(service) && /venue_taker_flow/.test(service));
check('wiring: fallback path keeps the AM50 proxy call', /label = classifyRegimeProxy\(macroForRegime\)/.test(backtester));

// ── report ──────────────────────────────────────────────────────────────────
let pass = 0;
for (const r of results) { console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.extra ? '  [' + r.extra + ']' : ''}`); if (r.ok) pass++; }
console.log(`\n${pass}/${results.length} passed`);
process.exit(pass === results.length ? 0 : 1);
