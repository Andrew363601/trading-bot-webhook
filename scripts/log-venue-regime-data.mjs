#!/usr/bin/env node
// scripts/log-venue-regime-data.mjs
// AM86 — Forward exchange-only regime data collector (NO Coinglass, NO LLM tokens).
//
// Runs on a 15-minute schedule. Collects from public Kraken endpoints only:
//   1. KRF perp taker buy/sell volume -> venue_taker_flow in closed 15-MINUTE
//      slices. bar_start is stamped sliceStart + 60s:
//        - NEVER collides with 6H-aligned rows (unique(symbol, bar_start)) so it
//          can never overwrite an existing full-6H total row.
//        - Always floors into the EXACT same 6H bucket in canon-backtest
//          buildFlowIndex (which merges multiple rows per 6H bar).
//      Upserts are idempotent per exact non-overlapping 15m slice window.
//   2. KRS spot taker buy/sell volume -> venue_taker_flow in FULL CLOSED 6H
//      buckets keyed by the exact 6H bar_start (recomputes whole bucket from
//      trades and upserts -> self-heals any partial forming-bucket row, never
//      mixes partial totals into finished bars).
//   3. KRF open interest + funding rate snapshots from /derivatives/api/v3/tickers
//      -> appended to /opt/data/nexus-pipeline/venue-derivatives.jsonl AND one
//         agent_session_logs row per symbol (log_type='DERIV_SNAPSHOT').
//
// State: /opt/data/nexus-pipeline/venue-regime-logger-state.json (atomic writes).
// Never backfills KRF into 2026-12-30 or earlier (4 legacy full-6H XRP rows live
// there — keeping time ranges disjoint avoids double counting).

import fs from 'node:fs';
import path from 'node:path';

const ROOT = '/opt/data/nexus-pipeline';
const STATE_FILE = path.join(ROOT, 'venue-regime-logger-state.json');
const DERIV_JSONL = path.join(ROOT, 'venue-derivatives.jsonl');
const TENANT = '1e78c433-8da3-470a-a1d9-39fe6093950c';
const KRF_NATIVE = { 'ETH-PERP-KRF': 'PF_ETHUSD', 'SOL-PERP-KRF': 'PF_SOLUSD', 'XRP-PERP-KRF': 'PF_XRPUSD' };
const KRF_MIN_START = Math.floor(Date.parse('2026-12-31T00:00:00Z') / 1000);
const KRS_INIT_6H_BAR = Math.floor(Date.parse('2026-12-30T18:00:00Z') / 1000);
const SIX_H = 21600, FIFTEEN_M = 900;

// ── env (cron inherits or read /opt/data/.env fallback) ──
const env = { ...process.env };
if (!env.SUPABASE_SERVICE_ROLE_KEY && fs.existsSync('/opt/data/.env')) {
  for (const line of fs.readFileSync('/opt/data/.env', 'utf8').split('\n')) {
    if (line.includes('=') && !line.startsWith('#')) {
      const i = line.indexOf('=');
      const k = line.slice(0, i).trim(), v = line.slice(i + 1).trim().replace(/^['"]|['"]$/g, '');
      if (!(k in env) || !env[k]) env[k] = v;
    }
  }
}
const SB = env.NEXT_PUBLIC_SUPABASE_URL || env.SUPABASE_URL;
const SK = env.SUPABASE_SERVICE_ROLE_KEY;
if (!SB || !SK) throw new Error('Supabase env missing (NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY)');
const SBH = { apikey: SK, Authorization: `Bearer ${SK}`, 'Content-Type': 'application/json' };

fs.mkdirSync(ROOT, { recursive: true });
let state = { krf_slice_end_by_sym: {}, krs_last_6h_bar: null };
try {
  if (fs.existsSync(STATE_FILE)) {
    const prev = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    state = { ...state, ...prev };
    if (prev.krf_last_slice_end && !prev.krf_slice_end_by_sym) {
      // migrate legacy shared cursor (seed alignment fixed on next write below)
      state.krf_slice_end_by_sym = {};
    }
  }
} catch { /* keep defaults */ }
function saveState() {
  const tmp = STATE_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, STATE_FILE);
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function getJson(url, paceMs = 400) {
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const res = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(20000) });
      if (res.status === 429 || res.status >= 500) {
        await sleep(paceMs * (attempt * 3));
        continue;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url.slice(0, 90)}`);
      const j = await res.json();
      await sleep(paceMs);
      return j;
    } catch (e) {
      if (attempt === 4) throw e;
      await sleep(2000 * attempt);
    }
  }
}

async function upsertFlowRows(rows) {
  if (!rows.length) return;
  for (let i = 0; i < rows.length; i += 100) {
    const res = await fetch(`${SB}/rest/v1/venue_taker_flow?on_conflict=symbol,bar_start`, {
      method: 'POST',
      headers: { ...SBH, Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify(rows.slice(i, i + 100))
    });
    if (!res.ok) throw new Error(`venue_taker_flow upsert failed HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }
}

// ── 1. KRF taker flow in closed 15-min slices ──
async function collectKrf15m(symbol, nativeSym, endSlice, nowSec) {
  let nextSliceEnd = state.krf_slice_end_by_sym[symbol];
  if (!nextSliceEnd || nextSliceEnd < KRF_MIN_START + FIFTEEN_M || nextSliceEnd > endSlice) {
    nextSliceEnd = Math.max(KRF_MIN_START + FIFTEEN_M, endSlice - FIFTEEN_M); // first run: last closed 15m slice only (fast seed; subsequent runs fill every 15m forward)
  }
  const maxBatchEnd = Math.min(endSlice, nextSliceEnd + 32 * FIFTEEN_M); // cap 32 slices (8h) per run per symbol
  const out = [];
  let doneThrough = nextSliceEnd - FIFTEEN_M;

  for (let sliceEnd = nextSliceEnd; sliceEnd <= maxBatchEnd; sliceEnd += FIFTEEN_M) {
    const sStart = sliceEnd - FIFTEEN_M;
    let buy = 0, sell = 0, count = 0, token = null;
    let pages = 0;
    for (;;) {
      const url = `https://futures.kraken.com/api/history/v3/market/${encodeURIComponent(nativeSym)}/executions` + (token ? `?continuationToken=${encodeURIComponent(token)}` : '');
      const j = await getJson(url, 250);
      const els = Array.isArray(j?.elements) ? j.elements : [];
      if (!els.length) break;
      for (const el of els) {
        const ex = el?.event?.Execution?.execution;
        const tm = Number(el?.timestamp ?? ex?.timestamp ?? 0);
        if (!ex || !Number.isFinite(tm)) continue;
        if (tm < sStart * 1000 || tm >= sliceEnd * 1000) continue;
        const qty = Number(ex.quantity ?? ex.takerOrder?.quantity);
        const side = String(ex.takerOrder?.direction || '').toLowerCase();
        if (!Number.isFinite(qty)) continue;
        if (side === 'buy') buy += qty; else if (side === 'sell') sell += qty; else continue;
        count++;
      }
      pages++;
      const oldestMs = Number(els[els.length - 1]?.timestamp || 0);
      if (!oldestMs || oldestMs < sStart * 1000 || !j.continuationToken || j.continuationToken === token) break;
      if (pages > 600) throw new Error(`${symbol} 15m slice pagination exceeded 600 bulk pages`);
      token = j.continuationToken;
    }
    out.push({
      symbol,
      bar_start: new Date((sStart + 60) * 1000).toISOString(),
      buy_vol: Number(buy.toFixed(6)),
      sell_vol: Number(sell.toFixed(6)),
      trade_count: count,
      venue: 'krakenfutures'
    });
    doneThrough = sliceEnd;
  }
  if (out.length) await upsertFlowRows(out);
  state.krf_slice_end_by_sym[symbol] = doneThrough;
  saveState();
  return { slices: out.length, trades: out.reduce((s, r) => s + r.trade_count, 0), through: new Date(doneThrough * 1000).toISOString() };
}

// ── 2. KRS spot full closed 6H buckets (idempotent full-bucket upsert) ──
async function collectKrs6h(endClosed6hBar) {
  let nextBar = state.krs_last_6h_bar != null ? state.krs_last_6h_bar + SIX_H : KRS_INIT_6H_BAR;
  if (nextBar > endClosed6hBar) return { bars: 0, through: state.krs_last_6h_bar ? new Date(state.krs_last_6h_bar * 1000).toISOString() : null };
  const maxBar = Math.min(endClosed6hBar, nextBar + SIX_H * 6); // up to 6 buckets per run
  const out = [];
  for (let bar = nextBar; bar <= maxBar; bar += SIX_H) {
    const sStart = bar, sEnd = bar + SIX_H;
    let buy = 0, sell = 0, count = 0, cursor = String(sStart * 1e9), calls = 0;
    for (;;) {
      const j = await getJson(`https://api.kraken.com/0/public/Trades?pair=ETHUSD&since=${encodeURIComponent(cursor)}`, 1100);
      const err = Array.isArray(j?.error) ? j.error : [];
      if (err.length) throw new Error(`Kraken spot error: ${err.join('; ')}`);
      const result = j?.result || {};
      const dataKey = Object.keys(result).find(k => k !== 'last');
      const rows = (dataKey != null ? result[dataKey] : null) || [];
      for (const t of rows) {
        const timeSec = Math.floor(Number(t[2]));
        if (timeSec >= sEnd) continue;
        if (timeSec < sStart) continue;
        const vol = Number(t[1]);
        if (!Number.isFinite(vol)) continue;
        if (t[3] === 'b') buy += vol; else sell += vol;
        count++;
      }
      calls++;
      if (!rows.length || !result.last) break;
      cursor = String(result.last);
      if (Number(cursor) / 1e9 >= sEnd) break;
      if (calls > 1500) throw new Error('KRS 6H bucket pagination exceeded 1500 calls');
    }
    out.push({
      symbol: 'ETH-SPOT-KRS',
      bar_start: new Date(sStart * 1000).toISOString(),
      buy_vol: Number(buy.toFixed(6)),
      sell_vol: Number(sell.toFixed(6)),
      trade_count: count,
      venue: 'krakenspot'
    });
    state.krs_last_6h_bar = bar;
  }
  if (out.length) await upsertFlowRows(out);
  saveState();
  return { bars: out.length, trades: out.reduce((s, r) => s + r.trade_count, 0), through: new Date(state.krs_last_6h_bar * 1000).toISOString() };
}

// ── 3. KRF OI + funding snapshots ──
async function collectDerivSnapshots(nowIso) {
  const j = await getJson('https://futures.kraken.com/derivatives/api/v3/tickers', 200);
  const bySym = new Map((j?.tickers || []).map(t => [t.symbol, t]));
  const rows = [];
  for (const [symbol, native] of Object.entries(KRF_NATIVE)) {
    const t = bySym.get(native);
    if (!t) continue;
    const rec = {
      ts: nowIso, symbol, native,
      open_interest: Number(t.openInterest),
      funding_rate: Number(t.fundingRate),
      funding_rate_prediction: Number(t.fundingRatePrediction),
      mark_price: Number(t.markPrice),
      index_price: Number(t.indexPrice),
      vol24h: Number(t.vol24h)
    };
    rows.push(rec);
  }
  fs.appendFileSync(DERIV_JSONL, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  const dbRows = rows.map(r => ({
    tenant_id: TENANT,
    agent_name: 'venue-regime-collector',
    asset: r.native,
    log_type: 'DERIV_SNAPSHOT',
    log_message: JSON.stringify(r)
  }));
  const res = await fetch(`${SB}/rest/v1/agent_session_logs`, { method: 'POST', headers: { ...SBH, Prefer: 'return=minimal' }, body: JSON.stringify(dbRows) });
  if (!res.ok) throw new Error(`agent_session_logs insert failed HTTP ${res.status}: ${(await res.text()).slice(0, 160)}`);
  return rows;
}

// ── main ──
const t0 = Date.now();
const nowSec = Math.floor(Date.now() / 1000);
const nowIso = new Date().toISOString();
const endSlice = Math.floor((nowSec - 60) / FIFTEEN_M) * FIFTEEN_M; // slices ended >=60s ago
const endClosed6hBar = Math.floor((nowSec - 300) / SIX_H) * SIX_H - SIX_H; // last fully closed 6H bucket

const summary = { started: nowIso };
summary.derivatives = (await collectDerivSnapshots(nowIso)).map(r => ({ s: r.symbol, oi: r.open_interest, fr: r.funding_rate }));
summary.krf = {};
for (const [symbol, native] of Object.entries(KRF_NATIVE)) {
  summary.krf[symbol] = await collectKrf15m(symbol, native, endSlice, nowSec);
}
summary.krs = await collectKrs6h(endClosed6hBar);
summary.elapsed_ms = Date.now() - t0;
console.log(JSON.stringify(summary));
