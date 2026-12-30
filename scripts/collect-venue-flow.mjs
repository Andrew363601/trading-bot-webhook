#!/usr/bin/env node
// scripts/collect-venue-flow.mjs
// 🟢 PUSH AM80 — offline venue taker-flow collector (Phase 1; no backtest code touched).
//
// For each lane symbol, pull venue trade history and aggregate it into 6H bars
// (buy_vol / sell_vol / trade_count) persisted to venue_taker_flow (migration
// 066 — the OPERATOR runs that migration; this script writes no DDL).
//
// Venues (no substitute venue invented — operator ruling, 2026-12-30):
//   - `-SPOT-KRS` : Kraken /0/public/Trades (public, no auth). Trade array rows:
//     [price, volume, time(epoch s, fractional), 'b'|'s' taker flag, 'm'|'l', '', trade_id];
//     pagination cursor = result.last (nanoseconds, passed back verbatim as since).
//     Spot trade history is DEEP — the 90d CUTOFF is covered via since-pagination.
//   - `-PERP-KRF` : Kraken /derivatives/api/v3/history (public). Venue-side depth
//     is ~7 DAYS (docs: "up to past 7 days", 100 trades/page, descending by time,
//     lastTime = oldest row seen). Collect what exists, stamp the honest coverage
//     window — honest-absent covers the rest in the labeler.
//   - anything else: skipped (Coinbase lanes have no venue flow; the labeler's
//     per-run fallback handles that by design).
//
// Pacing: 1.5s between venue calls (Kraken historical-data guide: "Trades: 1–2
// seconds" safe delay), plus 429 backoff — routed through the repo's shared
// Kraken public rate-limiter bucket (lib/providers/kraken-spot.js).
//
// Resume: the `since` cursor persists per symbol in scripts/.cache/venue-flow-state/
// (gitignored). Re-runs resume; upserts are idempotent on (symbol, bar_start).
//
// Usage:
//   node scripts/collect-venue-flow.mjs --dry-run          # plan only, no fetch loop
//   node scripts/collect-venue-flow.mjs                    # collect to now
//   node scripts/collect-venue-flow.mjs --symbols=ETH-SPOT-KRS
//   node scripts/collect-venue-flow.mjs --fresh            # ignore saved cursors (backfill)
// Write path requires env: NEXT_PUBLIC_SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY.

import { writeFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { krSpotRateLimiter, resolveKrakenSpotProduct } from '../lib/providers/kraken-spot.js';
import { resolveKrakenFuturesProduct } from '../lib/providers/kraken-futures.js';

const here = dirname(fileURLToPath(import.meta.url));
const STATE_DIR = join(here, '.cache', 'venue-flow-state');

const DEFAULT_SYMBOLS = ['ETH-SPOT-KRS', 'XRP-PERP-KRF', 'SOL-PERP-KRF'];
const SIX_HOUR_SEC = 21600;
// Backfill window: 90d (AM78-aligned) by default; --days=N shortens it
// (e.g. --days=30 for a quick test backfill). The delta cron tops up either way.
const CUTOFF_DAYS_DEFAULT = 90;
const CUTOFF_DAYS = (() => {
  const d = process.argv.find((a) => a.startsWith('--days='));
  const n = d ? Number(d.slice('--days='.length)) : NaN;
  return Number.isFinite(n) && n > 0 && n <= 90 ? n : CUTOFF_DAYS_DEFAULT;
})();
const SPOT_PACE_MS = 1500;   // Kraken historical-data guide: Trades 1–2s
const KF_PACE_MS = 1500;
const SPOT_TRADES_URL = 'https://api.kraken.com/0/public/Trades';
const KF_HISTORY_URL = 'https://futures.kraken.com/derivatives/api/v3/history';
const EST_TRADES_PER_DAY = 100000; // dry-run estimate only (empirical on first run)

const args = process.argv.slice(2);
const DRY_RUN = args.includes('--dry-run');
const FRESH = args.includes('--fresh');
const symbolsArg = args.find((a) => a.startsWith('--symbols='));
const SYMBOLS = symbolsArg
  ? symbolsArg.slice('--symbols='.length).split(',').map((s) => s.trim()).filter(Boolean)
  : DEFAULT_SYMBOLS;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const barStartOf = (epochSec) => Math.floor(epochSec / SIX_HOUR_SEC) * SIX_HOUR_SEC;
const isoOf = (epochSec) => new Date(epochSec * 1000).toISOString();

// ── cursor state (resume) ───────────────────────────────────────────────────
function statePath(sym) { return join(STATE_DIR, `${sym}.json`); }
function loadState(sym) {
  try {
    if (FRESH || !existsSync(statePath(sym))) return null;
    return JSON.parse(readFileSync(statePath(sym), 'utf8'));
  } catch (e) {
    console.warn(`[state] unreadable for ${sym}: ${e.message}`);
    return null;
  }
}
function saveState(sym, state) {
  mkdirSync(STATE_DIR, { recursive: true });
  writeFileSync(statePath(sym), JSON.stringify(state, null, 2));
}

// ── HTTP (paced + 429 backoff; one shared Kraken public bucket) ─────────────
async function getWithRetry(url, paceMs, attempts = 4) {
  for (let i = 0; i < attempts; i++) {
    await krSpotRateLimiter.acquire();
    let resp;
    try {
      resp = await fetch(url, { headers: { 'User-Agent': 'Nexus-Terminal', 'Connection': 'close' } });
    } catch (e) {
      await sleep(2000 * (i + 1));
      continue;
    }
    if (resp.status === 429) {
      const wait = 4000 * (i + 1);
      console.warn(`  [429] backing off ${wait}ms`);
      await sleep(wait);
      continue;
    }
    const json = await resp.json().catch(() => null);
    if (resp.status !== 200) throw new Error(`HTTP ${resp.status} from ${url.split('?')[0]}`);
    await sleep(paceMs); // safe pacing after a good call
    return json;
  }
  throw new Error(`rate-limited after ${attempts} attempts: ${url.split('?')[0]}`);
}

// ── SPOT: /0/public/Trades since-pagination ─────────────────────────────────
async function collectSpot(symbol, entry, cutoffSec, endSec) {
  const pair = entry.nativeSymbol;
  const state = loadState(symbol);
  // Kraken `since` is NANOSECONDS. Normalize any cursor that predates that
  // convention: a raw seconds value (< 1e12) gets scaled up. Without this the
  // first page asks for trades from 1970, returns empty, and we exit early
  // believing we're caught up (seen live 2026-12-30).
  const toNs = (v) => (Number(v) < 1e12 ? Math.round(Number(v) * 1e9) : Number(v));
  let cursor = state?.since != null ? String(toNs(state.since)) : String(Math.round(cutoffSec * 1e9));
  if (state?.since != null) console.log(`  resuming from saved cursor ${state.since}`);

  const bars = new Map();
  let tradesSeen = 0;
  let calls = 0;
  for (;;) {
    const json = await getWithRetry(`${SPOT_TRADES_URL}?pair=${encodeURIComponent(pair)}&since=${encodeURIComponent(cursor)}`, SPOT_PACE_MS);
    calls++;
    const err = Array.isArray(json?.error) ? json.error : [];
    if (err.length) throw new Error(`Kraken error: ${err.join('; ')}`);
    // Kraken keys the result by its INTERNAL pair form (e.g. XETHZUSD for
    // ETHUSD) — resolve whatever key came back instead of assuming the
    // requested symbol. First non-'last' key is the trade array.
    const result = json?.result || {};
    const dataKey = Object.keys(result).find((k) => k !== 'last');
    const rows = (dataKey != null ? result[dataKey] : null) || [];
    const nextCursor = json?.result?.last != null ? String(json.result.last) : null;

    for (const t of rows) {
      const volume = Number(t[1]);
      const timeSec = Math.floor(Number(t[2]));
      const side = t[3]; // 'b' | 's'
      if (!Number.isFinite(volume) || !Number.isFinite(timeSec)) continue;
      if (timeSec < cutoffSec || timeSec > endSec) continue; // outside the window
      const bar = barStartOf(timeSec);
      const acc = bars.get(bar) || { buy_vol: 0, sell_vol: 0, trade_count: 0 };
      if (side === 'b') acc.buy_vol += volume; else acc.sell_vol += volume;
      acc.trade_count += 1;
      bars.set(bar, acc);
      tradesSeen++;
    }

    // Stop at an empty page (caught up) or a cursor past the window end. The
    // saved cursor is CLAMPED to the window end so trades in (endSec, cursor)
    // fetched-but-skipped this run remain visible to future runs.
    if (rows.length === 0) break;
    cursor = nextCursor || cursor;
    if (nextCursor && Number(nextCursor) / 1e9 >= endSec) { cursor = String(endSec * 1e9); break; }
    if (calls > 50000) throw new Error('spot pagination exceeded 50000 calls — aborting (cursor saved for resume)');
  }
  saveState(symbol, { since: cursor, updatedAt: new Date().toISOString(), pair });
  return { bars, calls, tradesSeen, coverage: null };
}

// ── FUTURES: /derivatives/api/v3/history (~7d venue-side depth) ─────────────
async function collectFutures(symbol, entry, cutoffSec, endSec) {
  const sym = entry.nativeSymbol; // PF_…
  const bars = new Map();
  let lastTime = null;
  let tradesSeen = 0;
  let calls = 0;
  let venueOldest = null;
  let venueNewest = null;
  for (;;) {
    const url = `${KF_HISTORY_URL}?symbol=${encodeURIComponent(sym)}${lastTime ? `&lastTime=${encodeURIComponent(lastTime)}` : ''}`;
    const json = await getWithRetry(url, KF_PACE_MS);
    calls++;
    // The apiv3 envelope puts the status in `result` (docs + live probe:
    // {"result":"success","serverTime":...}) — `status` was always undefined,
    // so even healthy responses threw "apiv3 history error: unknown".
    if (json?.result !== 'success' || !Array.isArray(json?.history)) {
      throw new Error(`apiv3 history error: ${json?.error || json?.result || 'unknown'}`);
    }
    const rows = json.history;
    for (const t of rows) {
      const size = Number(t.size);
      const timeMs = Date.parse(t.time);
      const side = String(t.side || '').toLowerCase(); // taker side: 'buy' | 'sell'
      if (!Number.isFinite(size) || !Number.isFinite(timeMs)) continue;
      const timeSec = Math.floor(timeMs / 1000);
      venueOldest = venueOldest === null ? timeSec : Math.min(venueOldest, timeSec);
      venueNewest = venueNewest === null ? timeSec : Math.max(venueNewest, timeSec);
      if (timeSec < cutoffSec || timeSec > endSec) continue;
      const bar = barStartOf(timeSec);
      const acc = bars.get(bar) || { buy_vol: 0, sell_vol: 0, trade_count: 0 };
      if (side === 'buy') acc.buy_vol += size;
      else if (side === 'sell') acc.sell_vol += size;
      else continue;
      acc.trade_count += 1;
      bars.set(bar, acc);
      tradesSeen++;
    }
    // Descending by time; lastTime = the oldest row seen. A short page means
    // the venue's history is exhausted (for KRF: ~7 days back from now).
    if (rows.length < 100) break;
    const oldest = rows[rows.length - 1]?.time;
    if (!oldest || oldest === lastTime) break;
    lastTime = oldest;
    if (venueOldest !== null && venueOldest <= cutoffSec) break;
  }
  return { bars, calls, tradesSeen, coverage: { venue_oldest: venueOldest, venue_newest: venueNewest } };
}

// ── persistence ─────────────────────────────────────────────────────────────
function barsToRows(symbol, bars) {
  const venue = symbol.endsWith('-SPOT-KRS') ? 'krakenspot'
    : symbol.endsWith('-PERP-KRF') ? 'krakenfutures' : 'kraken';
  return [...bars.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([bar, v]) => ({
      symbol,
      bar_start: isoOf(bar),
      buy_vol: v.buy_vol,
      sell_vol: v.sell_vol,
      trade_count: v.trade_count,
      venue
    }));
}

async function upsertRows(supabase, rows) {
  const CHUNK = 500;
  let written = 0;
  for (let i = 0; i < rows.length; i += CHUNK) {
    const { error } = await supabase
      .from('venue_taker_flow')
      .upsert(rows.slice(i, i + CHUNK), { onConflict: 'symbol,bar_start' });
    if (error) throw new Error(`venue_taker_flow upsert failed: ${error.message}`);
    written += Math.min(CHUNK, rows.length - i);
  }
  return written;
}

// ── coverage report ─────────────────────────────────────────────────────────
function printCoverage(symbol, rows, meta, cutoffSec, endSec) {
  const windowBars = Math.floor((endSec - cutoffSec) / SIX_HOUR_SEC) + 1;
  const zeroVol = rows.filter((r) => r.buy_vol === 0 && r.sell_vol === 0).length;
  console.log(`  coverage [${symbol}]:`);
  console.log(`    window: ${isoOf(cutoffSec)} → ${isoOf(endSec)} (${windowBars} possible 6H bars)`);
  if (rows.length === 0) {
    console.log('    collected: NONE (honest-absent — labeler falls back per-run)');
  } else {
    console.log(`    collected: ${rows.length} bars, ${isoOf(Math.floor(Date.parse(rows[0].bar_start) / 1000))} → ${isoOf(Math.floor(Date.parse(rows[rows.length - 1].bar_start) / 1000))}`);
    console.log(`    zero-volume bars: ${zeroVol}  |  venue calls: ${meta.calls}  |  trades seen: ${meta.tradesSeen}`);
  }
  if (meta.coverage) {
    const c = meta.coverage;
    console.log(`    venue-side history depth: ${c.venue_oldest ? isoOf(c.venue_oldest) : 'n/a'} → ${c.venue_newest ? isoOf(c.venue_newest) : 'n/a'} (endpoint cap ~7d — accepted, operator ruling)`);
  }
}

// ── main ────────────────────────────────────────────────────────────────────
async function main() {
  console.log(`[AM80] venue taker-flow collector — symbols: ${SYMBOLS.join(', ')}${DRY_RUN ? '  (DRY RUN — plan only, no Trades fetch loop)' : ''}`);

  let supabase = null;
  if (!DRY_RUN) {
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!url || !key) {
      console.error('Missing NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY — the write path requires them.');
      process.exit(1);
    }
    // Lazy import: --dry-run must work in a bare checkout with no node_modules.
    const { createClient } = await import('@supabase/supabase-js');
    supabase = createClient(url, key);
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const cutoffSec = nowSec - CUTOFF_DAYS * 86400;
  const endSec = nowSec;

  // Resolve venues + build the fetch plan (the only network a --dry-run does
  // is the instrument catalogs — never the Trades/history loop).
  const plan = [];
  for (const symbol of SYMBOLS) {
    let venue = null;
    let native = null;
    let note = null;
    if (symbol.endsWith('-SPOT-KRS')) {
      const entry = await resolveKrakenSpotProduct(symbol);
      if (entry?.error) note = entry.error;
      else { venue = 'krakenspot'; native = entry.nativeSymbol; }
    } else if (symbol.endsWith('-PERP-KRF')) {
      const entry = await resolveKrakenFuturesProduct(symbol);
      if (entry?.error) note = entry.error;
      else { venue = 'krakenfutures'; native = entry.nativeSymbol; }
    } else {
      note = 'unsupported venue for flow collection — skipped (labeler falls back honestly)';
    }
    const state = loadState(symbol);
    let resumeFrom = isoOf(cutoffSec);
    if (state?.since != null) {
      const s = String(state.since);
      const sec = s.length > 12 ? Math.floor(Number(s) / 1e9) : Math.floor(Number(s));
      if (Number.isFinite(sec) && sec > cutoffSec) resumeFrom = isoOf(sec);
    }
    const days = Math.max(0, (endSec - Date.parse(resumeFrom) / 1000) / 86400);
    const estTrades = Math.ceil(EST_TRADES_PER_DAY * days);
    plan.push({
      symbol, venue, native, note, resumeFrom,
      endpoint: venue === 'krakenspot' ? 'GET /0/public/Trades'
        : venue === 'krakenfutures' ? 'GET /derivatives/api/v3/history' : '—',
      estCalls: venue === 'krakenspot' ? Math.max(1, Math.ceil(estTrades / 1000))
        : venue === 'krakenfutures' ? '~17 (7d × ~100/page cap)' : 0,
      estMinutes: venue === 'krakenspot' ? Math.max(1, Math.round((Math.ceil(estTrades / 1000) * (SPOT_PACE_MS / 1000)) / 60))
        : venue === 'krakenfutures' ? 1 : 0
    });
  }

  console.log('\n── fetch plan ──');
  for (const p of plan) {
    console.log(`  ${p.symbol}`);
    console.log(`    venue: ${p.venue || 'UNRESOLVED'}  native: ${p.native || '—'}  endpoint: ${p.endpoint}`);
    if (p.note) console.log(`    note: ${p.note}`);
    console.log(`    resume from: ${p.resumeFrom}`);
    console.log(`    est. calls: ${p.estCalls}  |  est. minutes @ ${(SPOT_PACE_MS / 1000).toFixed(1)}s/call: ${p.estMinutes}  (call-count is data-driven — ${EST_TRADES_PER_DAY.toLocaleString()} trades/day assumed; first run prints the real number)`);
  }

  if (DRY_RUN) {
    console.log('\n[AM80] dry run complete — no Trades/history fetch loop performed.');
    process.exit(0);
  }

  console.log('\n── collecting ──');
  let failures = 0;
  for (const symbol of SYMBOLS) {
    const p = plan.find((x) => x.symbol === symbol);
    if (!p?.venue) {
      console.warn(`  SKIP ${symbol}: ${p?.note || 'unresolved'}`);
      continue;
    }
    try {
      console.log(`  ${symbol} (${p.venue} → ${p.native})`);
      const meta = p.venue === 'krakenspot'
        ? await collectSpot(symbol, { nativeSymbol: p.native }, cutoffSec, endSec)
        : await collectFutures(symbol, { nativeSymbol: p.native }, cutoffSec, endSec);
      const rows = barsToRows(symbol, meta.bars);
      const written = await upsertRows(supabase, rows);
      console.log(`    upserted ${written} bars (idempotent on symbol+bar_start)`);
      printCoverage(symbol, rows, meta, cutoffSec, endSec);
    } catch (e) {
      failures++;
      console.error(`  FAIL ${symbol}: ${e.message}`);
    }
  }

  console.log(`\n[AM80] done — ${failures ? `${failures} symbol(s) FAILED` : 'all symbols OK'}. Migration 066 must already be applied (operator lane).`);
    process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(`[AM80] fatal: ${e.message}`);
  process.exit(1);
});
