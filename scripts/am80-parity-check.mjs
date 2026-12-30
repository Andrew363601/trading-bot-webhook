#!/usr/bin/env node
// scripts/am80-parity-check.mjs
// 🟢 PUSH AM80 — the acceptance gate: live-vs-backtest regime confusion matrix.
//
// Per lane: replay the live-labeled window per 6H bar through
// classifyCanonBacktest (canon inputs from candles, bidAsk from venue_taker_flow)
// and compare against the LIVE-stamped telemetry.macro_regime_oracle rows in
// scan_results (joined on bar time).
//
// WINDOW: adaptive — the script probes how deep live-stamped rows actually go
// (the 72h cleanup is coded but may not be actively deleting in production; the
// real min/max created_at is reported, and free depth is taken). No pass/fail
// threshold is imposed — the matrix is the deliverable for operator review.
//
// Read-only: scans scan_results + venue_taker_flow; fetches candles; writes nothing.
// Env: NEXT_PUBLIC_SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY.
// Usage: node scripts/am80-parity-check.mjs [--symbols=ETH-SPOT-KRS,...]

import { createClient } from '@supabase/supabase-js';
import { fetchCandles, resolveGranularity } from '../lib/candles.js';
import { buildCanonInputs } from '../lib/canon-backtest.js';

const LABELS = ['TREND', 'CHOP', 'ACCUMULATION', 'DISTRIBUTION'];
const DEFAULT_SYMBOLS = ['ETH-SPOT-KRS', 'XRP-PERP-KRF', 'SOL-PERP-KRF'];
const PAGE = 1000;
const PROBE_DEPTHS_DAYS = [180, 90, 30, 14, 7, 3, 1];

const args = process.argv.slice(2);
const symbolsArg = args.find((a) => a.startsWith('--symbols='));
const SYMBOLS = symbolsArg
  ? symbolsArg.slice('--symbols='.length).split(',').map((s) => s.trim()).filter(Boolean)
  : DEFAULT_SYMBOLS;

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!SUPABASE_URL || !SUPABASE_KEY) {
  console.error('[AM80] parity check requires NEXT_PUBLIC_SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY.');
  process.exit(1);
}
const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);

const iso = (sec) => new Date(sec * 1000).toISOString();
const sixBarOf = (sec) => Math.floor(sec / 21600) * 21600;

/** Deepest created_at that still has live-stamped oracle rows. */
async function probeSpanStart(nowSec) {
  for (const days of PROBE_DEPTHS_DAYS) {
    const sinceIso = iso(nowSec - days * 86400);
    const { data, error } = await supabase
      .from('scan_results')
      .select('created_at')
      .not('telemetry->>macro_regime_oracle', 'is', null)
      .neq('telemetry->>macro_regime_oracle', 'EVALUATING')
      .gte('created_at', sinceIso)
      .order('created_at', { ascending: true })
      .limit(1);
    if (!error && data && data.length === 1) return { startSec: Math.floor(Date.parse(data[0].created_at) / 1000), days };
  }
  return null;
}

/** All live-stamped rows from startSec (paged). */
async function fetchOracleRows(startSec, endSec) {
  const rows = [];
  let offset = 0;
  for (;;) {
    const { data, error } = await supabase
      .from('scan_results')
      .select('asset, created_at, telemetry')
      .not('telemetry->>macro_regime_oracle', 'is', null)
      .neq('telemetry->>macro_regime_oracle', 'EVALUATING')
      .gte('created_at', iso(startSec))
      .lte('created_at', iso(endSec))
      .order('created_at', { ascending: true })
      .range(offset, offset + PAGE - 1);
    if (error) throw new Error(`scan_results page failed: ${error.message}`);
    rows.push(...(data || []));
    if (!data || data.length < PAGE) break;
    offset += PAGE;
    if (offset > 200000) break; // safety valve
  }
  return rows;
}

async function fetchFlowBars(symbol, startSec, endSec) {
  const { data, error } = await supabase
    .from('venue_taker_flow')
    .select('symbol, bar_start, buy_vol, sell_vol, trade_count')
    .eq('symbol', symbol)
    .gte('bar_start', iso(startSec))
    .lte('bar_start', iso(endSec))
    .order('bar_start', { ascending: true });
  if (error) return [];
  return data || [];
}

function majorityVote(barLabels) {
  const counts = {};
  for (const l of barLabels) counts[l] = (counts[l] || 0) + 1;
  let best = null; let bestN = -1;
  for (const [l, n] of Object.entries(counts)) {
    if (n > bestN || (n === bestN && l === 'CHOP')) { best = l; bestN = n; } // CHOP wins ties (honest default)
  }
  return best;
}

async function parityForSymbol(symbol, nowSec, spanStart) {
  const endSec = nowSec;
  const startSec = spanStart;
  const days = ((endSec - startSec) / 86400).toFixed(1);

  // 1. Live-stamped oracle rows for this asset.
  const allRows = await fetchOracleRows(startSec, endSec);
  const rows = allRows.filter((r) => String(r.asset || '').toUpperCase() === symbol.toUpperCase());
  if (rows.length === 0) {
    return { symbol, skipped: `no live-stamped oracle rows in window (${allRows.length} total rows, other assets)` };
  }

  // Live label per 6H bar (majority vote across scans in that bar).
  const liveByBar = new Map();
  for (const r of rows) {
    const label = r.telemetry?.macro_regime_oracle;
    if (!LABELS.includes(label)) continue;
    const bar = sixBarOf(Math.floor(Date.parse(r.created_at) / 1000));
    (liveByBar.get(bar) || liveByBar.set(bar, []).get(bar)).push(label);
  }

  // 2. Canon replay inputs over the same window.
  const macroWarm = startSec - 100 * 3600;
  const [macro, trigger] = await Promise.all([
    fetchCandles({ product: symbol, granularitySeconds: 3600, startEpoch: macroWarm, endEpoch: endSec }),
    fetchCandles({ product: symbol, granularitySeconds: 300, startEpoch: Math.max(0, endSec - 14 * 86400), endEpoch: endSec })
  ]);
  if (!macro.length) return { symbol, skipped: 'no macro candles for the window' };
  const flowBars = await fetchFlowBars(symbol, startSec - 21600, endSec);
  const canon = buildCanonInputs({ macroCandles: macro, triggerCandles: trigger, flowBars, macroTfSec: resolveGranularity('ONE_HOUR').granularitySeconds });
  if (!canon.usedCanon) {
    return { symbol, skipped: `no venue_taker_flow rows — the canon replay needs measured flow (run scripts/collect-venue-flow.mjs first). Live rows available: ${rows.length}` };
  }

  // 3. Compare bar by bar (only bars live has labeled).
  const confusion = {};
  for (const a of LABELS) confusion[a] = Object.fromEntries(LABELS.map((b) => [b, 0]));
  let matched = 0;
  let bidAskAbsent = 0;
  for (const [bar, labels] of [...liveByBar.entries()].sort((a, b) => a[0] - b[0])) {
    const live = majorityVote(labels);
    const { label: bt, inputs } = canon.classifyAt(bar + 21600);
    if (bt == null) continue;
    if (inputs.bidAskRatio == null) bidAskAbsent++;
    confusion[live][bt] += 1;
    if (live === bt) matched++;
  }

  const total = Object.values(confusion).flat().reduce((s, x) => s + x, 0);
  if (total === 0) return { symbol, skipped: 'no comparable bars after joins' };

  const agree = (labels) => {
    let n = 0; let ok = 0;
    for (const a of labels) for (const b of LABELS) { n += confusion[a][b]; if (a === b) ok += confusion[a][b]; }
    return n === 0 ? null : { n, pct: parseFloat(((ok / n) * 100).toFixed(1)) };
  };
  return {
    symbol, days, liveRows: rows.length, bars: total, matched,
    trendChop: agree(['TREND', 'CHOP']),
    accumDist: agree(['ACCUMULATION', 'DISTRIBUTION']),
    substitution: { bars_without_flow_ratio: bidAskAbsent, pct_of_bars: parseFloat(((bidAskAbsent / total) * 100).toFixed(1)) },
    coverage: canon.coverage,
    confusion
  };
}

async function main() {
  const nowSec = Math.floor(Date.now() / 1000);
  console.log(`[AM80] parity check — symbols: ${SYMBOLS.join(', ')}`);
  const span = await probeSpanStart(nowSec);
  if (!span) {
    console.log('[AM80] no live-stamped oracle rows found at any probe depth (180d..1d). Nothing to compare.');
    process.exit(0);
  }
  console.log(`[AM80] live-stamped window: ${iso(span.startSec)} → ${iso(nowSec)} (${span.days}d actual depth${span.days > 3 ? ' — deeper than the 72h cleanup horizon: free accuracy taken' : ''})\n`);

  const reports = [];
  for (const symbol of SYMBOLS) {
    process.stdout.write(`  ${symbol} … `);
    try {
      const r = await parityForSymbol(symbol, nowSec, span.startSec);
      reports.push(r);
      console.log(r.skipped ? `SKIPPED — ${r.skipped}` : `${r.bars} bars compared`);
    } catch (e) {
      reports.push({ symbol, skipped: `error: ${e.message}` });
      console.log(`ERROR — ${e.message}`);
    }
  }

  console.log('\n════════ AM80 parity matrix (live oracle × canon-backtest replay) ════════');
  for (const r of reports) {
    console.log(`\n── ${r.symbol} ──`);
    if (r.skipped) { console.log(`  ${r.skipped}`); continue; }
    console.log(`  window: ${r.days}d  |  live rows: ${r.liveRows}  |  bars compared: ${r.bars}  |  exact agreement: ${r.matched}/${r.bars} (${((r.matched / r.bars) * 100).toFixed(1)}%)`);
    console.log(`  TREND/CHOP agreement: ${r.trendChop ? `${r.trendChop.pct}% (n=${r.trendChop.n})` : 'n/a'}`);
    console.log(`  ACCUM/DIST agreement: ${r.accumDist ? `${r.accumDist.pct}% (n=${r.accumDist.n})` : 'n/a (zero ACCUM/DIST bars live — substitution untested in window)'}`);
    console.log(`  bidAsk substitution exposure: ${r.substitution.bars_without_flow_ratio} bars (${r.substitution.pct_of_bars}%) had no measured flow ratio (honest-absent -> CHOP)`);
    console.log(`  flow coverage: ${r.coverage.bars_with_flow}/${r.coverage.bars_total} 6H bars`);
    console.log('  confusion (rows = live, cols = backtest; TREND CHOP ACCU DIST):');
    for (const a of LABELS) {
      const rowTotal = LABELS.reduce((s, b) => s + r.confusion[a][b], 0);
      if (rowTotal === 0) continue;
      console.log(`    ${a.padEnd(13)} ${LABELS.map((b) => String(r.confusion[a][b]).padStart(5)).join(' ')}   | n=${rowTotal}`);
    }
  }
  console.log('\n[AM80] No pass/fail threshold is applied — the matrix is the deliverable. Operator decides on ACCUM/DIST substitution.');
  process.exit(0);
}

main().catch((e) => {
  console.error(`[AM80] fatal: ${e.message}`);
  process.exit(1);
});
