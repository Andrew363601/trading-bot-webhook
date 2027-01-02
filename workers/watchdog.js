// workers/watchdog.js
import { createClient } from '@supabase/supabase-js';
import { cbRequest, generateCoinbaseToken } from '../lib/providers/coinbase.js';
// 🟢 AM63 (Push 2) — per-trade venue assert.
import { assertExchangeSupported } from '../lib/exchange-router.js';
// 🟢 AM63 (Push 4) — kraken (Bitnomial) venue-mark pricing (paper-only).
import { getMarketStats, resolveKrakenProduct } from '../lib/providers/kraken-bitnomial.js';
// 🟢 AM63 (Push 5) — Kraken Futures (apiv3) venue-mark pricing + REAL venue OHLC.
// 🟢 AM63 (Push 7) — the apiv3 PRIVATE layer binds the LIVE manager: resident
// conditional cancel/replace, the dead-man heartbeat, and /fills forensics.
// Creds resolve INSIDE the provider (kfPrivateRequest) — the watchdog never holds
// KRF secrets, and a KRF-only tenant needs NO Coinbase vault row.
import {
  getKrakenTickers,
  resolveKrakenFuturesProduct,
  placeKrakenFuturesOrder,
  cancelKrakenFuturesOrder,
  refreshKrakenFuturesDeadMan,
  kfPrivateRequest,
  OPENPOSITIONS_PATH,
  OPENORDERS_PATH,
  FILLS_PATH,
} from '../lib/providers/kraken-futures.js';
// 🟢 AM68 — Kraken SPOT (+ margin) venue-mark pricing + the resident-conditional
// manager's order/position/fill layer. Creds resolve INSIDE the provider.
import {
  getKrakenSpotTickers,
  resolveKrakenSpotProduct,
  placeKrakenSpotOrder,
  cancelKrakenSpotOrder,
  getKrakenSpotOpenOrders,
  getKrakenSpotOpenPositions,
  queryKrakenSpotOrders,
} from '../lib/providers/kraken-spot.js';
// 🟢 AM65 — Unified FIX lane: session liveness supervision + ER-ledger position
// state (D2). The watchdog is the liveness supervisor for the owner-process FIX
// session; fix-mode position existence comes from the session fill ledger, and
// UNKNOWN state alerts LOUD (never assumes flat).
// 🟢 AM63 (Push 5) — the shared candle bridge (routes -PERP-KRF to venue OHLC).
import { fetchCandles } from '../lib/candles.js';
import { buildRadarChartUrl } from '../lib/discord-chart.js'; 
import { cleanupOldScanResults } from '../lib/cleanup-scan-results.js'; 
import { cleanupOldAgentLogs } from '../lib/cleanup-agent-logs.js';
import { registerTimer, stopWorkerTimers, firstSweepDelayMs } from '../lib/worker-registry.js'; 

import WebSocket from 'ws'; 

class ResilientWebSocket extends WebSocket {
  constructor(...args) {
    super(...args);
    // Transport errors must never kill the worker. Supabase realtime owns
    // reconnection; this listener only prevents the unhandled-'error' crash.
    this.on('error', (err) => {
      console.error('[WS-GUARD] realtime transport error (reconnect owned by supabase):', err.code || err.message);
    });
  }
}

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY,
  { 
    global: { WebSocket: ResilientWebSocket },
    realtime: { transport: ResilientWebSocket }
  }
);

async function sendDiscordAlert(tenant_id, { title, description, color, fields = [], imageUrl = null }) {
    const { data: settings, error: settingsError } = await supabase
        .from('tenant_settings')
        .select('notification_webhook_url')
        .eq('tenant_id', tenant_id)
        .single();

    if (settingsError) {
        console.error("[DISCORD ALERT ERROR]: Failed to fetch webhook URL for tenant:", settingsError.message);
        return;
    }
    const webhookUrl = settings?.notification_webhook_url;

    if (!webhookUrl) {
        console.warn("[DISCORD ALERT WARNING]: No Discord webhook URL configured for tenant", tenant_id);
        return;
    }
    try {
        const embed = { title, color, timestamp: new Date().toISOString() };
        // Discord embed description hard limit = 4096 chars. Over the limit
        // Discord rejects the whole webhook POST with 400 — silently losing
        // the alert. Keep head + tail of long theses.
        let desc = description || '';
        if (desc.length > 3800) {
            desc = desc.slice(0, 2000) + '\n\n…[thesis truncated — full text in UI audit log]…\n\n' + desc.slice(-1600);
            console.warn(`[DISCORD ALERT] Description truncated for ${tenant_id} (was ${description?.length} chars)`);
        }
        embed.description = desc;
        if (fields.length > 0) embed.fields = fields.filter(f => String(f.value ?? '').length <= 1024);
        if (imageUrl) embed.image = { url: imageUrl };
        const resp = await fetch(webhookUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ embeds: [embed] }) });
        if (!resp.ok) {
            const body = await resp.text().catch(() => '');
            console.error(`[DISCORD ALERT ERROR]: webhook returned ${resp.status}: ${body.slice(0, 200)}`);
        }
    } catch (e) { console.error("Discord Alert Failed:", e.message); }
}

const getAssetMetrics = (symbol, krakenProduct = null, krakenFuturesProduct = null) => {
    // 🟢 AM63 (Push 4) — kraken (Bitnomial) venue branch: the multiplier is the
    // contract_size resolved from the id (USD-correct). A silent Coinbase-table
    // fallback would misprice a KRX id (BTC by 1000x, the two BTC contracts by 100x).
    if (krakenProduct) {
        const size = parseFloat(krakenProduct.contractSize);
        const inc = parseFloat(krakenProduct.priceIncrement);
        return {
            multiplier: (Number.isFinite(size) && size > 0) ? size : 1.0,
            tickSize: (Number.isFinite(inc) && inc > 0) ? inc : 0.01
        };
    }
    // 🟢 AM63 (Push 5) — krakenfutures (apiv3) venue branch: multiplier = the
    // instrument's contractSize, tick = the instrument's OWN tickSize (never a
    // Coinbase-table tick — the KRX polish gap must not repeat here).
    if (krakenFuturesProduct) {
        const size = parseFloat(krakenFuturesProduct.contractSize);
        const inc = parseFloat(krakenFuturesProduct.tickSize);
        return {
            multiplier: (Number.isFinite(size) && size > 0) ? size : 1.0,
            tickSize: (Number.isFinite(inc) && inc > 0) ? inc : 0.01
        };
    }
    // 🟢 AM76 — Kraken SPOT guard: spot ids trade 1:1 units, so multiplier is
    // exactly 1.0 BEFORE any table walk. Mirrors AM71 in lib/asset-contract-size.js.
    // The table below is COINBASE PERP contract sizing; its ETH substring
    // multiplier (0.1) must never touch a -SPOT-KRS id — that mis-stamped every
    // watchdog-closed ETH spot trade at 1/10 PnL (live repro: trade #4283 wrote
    // $13.60 for a $136.00 move on 2026-12-29).
    if (String(symbol).toUpperCase().includes('-SPOT-')) {
        return { multiplier: 1.0, tickSize: 0.01 };
    }
    let multiplier = 1.0; let tickSize = 0.01;
    if (symbol.includes('ETP') || symbol.includes('ETH')) { multiplier = 0.1; tickSize = 0.50; }
    else if (symbol.includes('BIT') || symbol.includes('BIP') || symbol.includes('BTC')) { multiplier = 0.01; tickSize = 5.00; }
    else if (symbol.includes('SLP') || symbol.includes('SOL')) { multiplier = 5.0; tickSize = 0.01; }
    else if (symbol.includes('DOP') || symbol.includes('DOGE')) { multiplier = 1000.0; tickSize = 0.0001; }
    else if (symbol.includes('LCP') || symbol.includes('LTC')) { multiplier = 1.0; tickSize = 0.01; }
    else if (symbol.includes('AVP') || symbol.includes('AVAX')) { multiplier = 1.0; tickSize = 0.01; }
    else if (symbol.includes('LNP') || symbol.includes('LINK')) { multiplier = 1.0; tickSize = 0.001; }
    else if (symbol.includes('BCP') || symbol.includes('BCH')) { multiplier = 1.0; tickSize = 0.05; }
    return { multiplier, tickSize };
};

/**
 * Maps any trading symbol (futures, options, CFM) to its public spot equivalent.
 * Example: ETP-20DEC30-CDE -> ETH-USD, SOL-PERP-INTX -> SOL-USD
 */
const getSpotSymbol = (symbol) => {
    const base = symbol.split('-')[0].toUpperCase();
    const spotMap = {
        'ETP': 'ETH', 'ETH': 'ETH',
        'BIT': 'BTC', 'BIP': 'BTC', 'BTC': 'BTC',
        'SLP': 'SOL', 'SOL': 'SOL',
        'DOP': 'DOGE', 'DOGE': 'DOGE',
        'LCP': 'LTC', 'LTC': 'LTC',
        'AVP': 'AVAX', 'AVAX': 'AVAX',
        'LNP': 'LINK', 'LINK': 'LINK',
        'XPP': 'XRP', 'XRP': 'XRP'
    };
    return `${spotMap[base] || base}-USD`;
};

async function buildWatchdogChart(symbol, currentPrice, apiKeyName, apiSecret, openTrade = null, tpPrice = null, slPrice = null) {
    try {
        // 🟢 AM63 (Push 4) — kraken has no intraday candles; return the honest
        // empty state (no chart) rather than fetching Coinbase candles for a KRX
        // id (the invisible-fallback trap). Covers every call site.
        if (String(symbol).toUpperCase().includes('-PERP-KRX-')) {
            console.warn(`[AM63] no chart for kraken symbol ${symbol} (no venue OHLC).`);
            return null;
        }
        // 🟢 AM63 (Push 5) — krakenfutures HAS real venue OHLC (probe-proven
        // 1m/5m/15m/30m/1h/4h/1d). Build the chart from REAL Kraken candles via the
        // shared bridge — never a Coinbase substitute. An empty result (e.g. an
        // unsupported TF) returns the honest empty state.
        if (String(symbol).toUpperCase().includes('-PERP-KRF')) {
            const end = Math.floor(Date.now() / 1000);
            const start = end - (300 * 50);
            let kfCandles = [];
            try {
                kfCandles = await fetchCandles({ product: symbol, granularitySeconds: 300, startEpoch: start, endEpoch: end });
            } catch (e) {
                console.warn(`[AM63] krakenfutures chart candles failed for ${symbol}: ${e.message}`);
            }
            if (!kfCandles || kfCandles.length === 0) {
                console.warn(`[AM63] no chart for krakenfutures symbol ${symbol} (empty venue OHLC).`);
                return null;
            }
            return await buildRadarChartUrl({
                asset: symbol,
                candles: kfCandles.slice(-50),
                currentPrice,
                tpPrice,
                slPrice,
                openTrade: openTrade ? { entry_price: openTrade.entry_price } : null
            });
        }
        let telemetry = {};
        const { data: scanData } = await supabase.from('scan_results').select('telemetry').eq('asset', symbol).order('created_at', { ascending: false }).limit(1);
        if (scanData && scanData.length > 0) telemetry = scanData[0].telemetry || {};

        // 🟢 PUBLIC CANDLE API: unauthenticated public market endpoint (mirrors
        // lib/candles.js — the proven pattern). AM58 7b: api.exchange.coinbase.com
        // is geo-blocked (10s timeouts every sweep fed the pile-up).
        const end = Math.floor(Date.now() / 1000);
        const start = end - (300 * 50); 
        const publicProduct = getSpotSymbol(symbol);
        const candleResp = await fetch(`https://api.coinbase.com/api/v3/brokerage/market/products/${publicProduct}/candles?start=${start}&end=${end}&granularity=FIVE_MINUTE`, { signal: AbortSignal.timeout(10000) });
        let recentCandles = [];
        if (candleResp.ok) {
            const cData = await candleResp.json();
            // Public market candles return OBJECTS {start,low,high,open,close,volume}
            // (descending) — not the Exchange array format.
            recentCandles = (cData?.candles || []).map(c => ({ open: parseFloat(c.open), high: parseFloat(c.high), low: parseFloat(c.low), close: parseFloat(c.close) })).reverse() || [];
        }
        
        return await buildRadarChartUrl({
            asset: symbol, candles: recentCandles, currentPrice: currentPrice,
            poc: telemetry.macro_poc, upperNode: telemetry.upper_macro_node, lowerNode: telemetry.lower_macro_node,
            tpPrice: tpPrice || openTrade?.tp_price,
            slPrice: slPrice || openTrade?.sl_price,
            openTrade: openTrade
        });
    } catch(e) { console.error("[WATCHDOG CHART FAILED]", e.message); return null; }
}

async function pingHermes(payload) {
    const hermesEndpoint = process.env.HERMES_WEBHOOK_URL || 'http://localhost:8000/api/wake';
    try {
        await fetch(hermesEndpoint, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
        });
    } catch (e) {
        console.error(`[HERMES PING FAILED] Is the Docker container running?`);
    }
}

function getAutopsyUrl() {
    if (process.env.HERMES_WEBHOOK_URL) {
        const baseHermes = process.env.HERMES_WEBHOOK_URL.replace(/\/api\/wake\/?$/, '').replace(/\/wake\/?$/, '');
        return `${baseHermes}/api/autopsy`;
    }
    return 'http://localhost:8000/api/autopsy';
}

const heartbeatTracker = {};
const missingBracketTracker = {};
const bracketRejectionTracker = {}; // tradeId -> count of consecutive bracket rejections
const bracketCircuitTripped = {}; // tradeId -> true — skip all bracket deployment (hard cap hit)
const keyFetchCooldown = {}; // tenantId -> timestamp of last key-fetch warning
const deployedSafetyNets = new Set(); // Track which assets already have Safety Net brackets deployed this sweep
const closingNow = new Set(); // Track which assets are being closed this sweep to prevent duplicate closes
let tripwireJustFired = false; // Flag to prevent trailing SL firing on same sweep as tripwire

// AM58 7a — sweep overlap guard. A sweep that outlives the 5s interval must not
// stack (receipt: 719 sweeps/hour = sweeps piling up when each takes longer than
// the interval). Keyed by tenant; cleared in finally.
const inFlight = new Set();
// AM58 7c — dead-man switch state. lastSuccessfulSweep[tenant] = epoch ms of the
// last fault-free sweep; livenessAlerted[tenant] = true once the alert has fired
// (reset on the next successful sweep so it alerts ONCE per outage).
const lastSuccessfulSweep = {};
const livenessAlerted = {};

// ═════════════════════════════════════════════════════════════════════════════
// 🟢 AM63 (Push 7) — KRF LIVE MANAGER STATE + HELPERS
// ═════════════════════════════════════════════════════════════════════════════
// Safety-net circuit breaker (the Coinbase pattern): 3 consecutive rejections of
// the redeployed conditionals → TP-only fallback + hard cap.
const kfBracketRejectTracker = new Map(); // tradeId → consecutive reject count
const kfMissingBracketTracker = new Map(); // tradeId → first-missing timestamp (ceasefire)
// 🟢 AM68 — the Kraken SPOT manager's sibling trackers (same circuit-breaker shape).
const ksBracketRejectTracker = new Map(); // tradeId → consecutive reject count
const ksMissingBracketTracker = new Map(); // tradeId → first-missing timestamp (ceasefire)

/**
 * 🟢 AM65 — the KRF FIX-mode trade manager. Runs INSTEAD of the REST manager when
 * KRF_PRIVATE_TRANSPORT=fix. Differences from the REST path:
 *   - LIVENESS: the FIX session is supervised here — a dead/absent session is a
 *     LOUD Discord alert (CoD already cancelled session orders exchange-side).
 *   - POSITION STATE (D2): FIX has NO position message. Position existence comes
 *     from the session ER fill ledger (net filled qty per symbol). UNKNOWN state
 *     (no session / no ledger entry) alerts LOUD — never assumes flat, never
 *     assumes live.
 *   - CONDITIONALS: tripwire/trail/safety-net cancel+replace through the SAME
 *     provider dispatch (fix-mode inside placeKrakenFuturesOrder /
 *     cancelKrakenFuturesOrder) — the call sites below are shared.
 *   - FORENSICS: ER history replaces /fills (the ER IS the fill record, with
 *     cumulative-fee deltas already applied by the session ledger).
 */
async function manageKrakenFuturesFixTrade(openTrade, asset, currentPrice, kfProduct, kfTickSize, kfMultiplier) {
    const tenantId = openTrade.tenant_id;
    const tradeId = openTrade.id;
    const nativeSymbol = kfProduct?.nativeSymbol;
    if (!nativeSymbol) {
        console.warn(`[AM65] KRF FIX manager: no native symbol for ${asset} (trade ${tradeId}) — skipping.`);
        return;
    }
    const closingSide = openTrade.side === 'BUY' ? 'sell' : 'buy';
    const kfTickRound = (p) => parseFloat((Math.round(parseFloat(p) / kfTickSize) * kfTickSize).toFixed(8));

    // ── 1. SESSION LIVENESS (the FIX analog of the dead-man heartbeat) ─────────
    let session = null;
    let positionEstimate = { known: false, netQty: 0 };
    try {
        const fixMod = await import('../lib/providers/kraken-fix.js');
        session = fixMod.peekFixSession(tenantId);
        if (session) {
            positionEstimate = session.getPositionEstimate(nativeSymbol);
        } else if (fixMod.isSessionOwnerProcess()) {
            // Owner process but no live session — logon loss. LOUD (CoD already
            // cancelled the session's resident orders exchange-side).
            console.error(`[AM65] KRF FIX session DOWN for tenant ${tenantId} (owner process, no live session). CoD cancelled session orders exchange-side.`);
            await sendDiscordAlert(tenantId, {
                title: `🚨 FIX Session Down: ${asset}`,
                description: `The Kraken FIX trading session for this tenant is DOWN (logon lost). Cancel-on-Disconnect (default ON) already cancelled the session's resident TP/SL orders on the exchange. The safety net will redeploy on the next sweep once the session is re-established.`,
                color: 15158332,
            });
        } else {
            // Non-owner process: the session lives in the swarm. Liveness is the
            // owner's job; here we just note the proxy path is in play.
            console.log(`[AM65] KRF FIX: non-owner process — ops proxy to the gateway for trade ${tradeId}.`);
        }
    } catch (e) {
        console.warn(`[AM65] KRF FIX liveness check fault (non-fatal): ${e.message}`);
    }

    // ── 2. POSITION STATE from the ER ledger (D2) ──────────────────────────────
    const kfCtx = (openTrade.params_context && typeof openTrade.params_context === 'object') ? openTrade.params_context : {};
    if (!positionEstimate.known) {
        // UNKNOWN state — LOUD, never assume flat, never assume live. The blind
        // spot (manual/UI/REST fills) is documented doctrine.
        console.warn(`[AM65] KRF FIX position state UNKNOWN for ${nativeSymbol} (trade ${tradeId}) — no session ledger entry. Manual/UI/REST fills are invisible to FIX. Skipping management this sweep.`);
        await logAgentActivity(tenantId, 'Watchdog', asset, `[AM65] FIX position state unknown (no ER ledger entry) — skipped management for trade ${tradeId}.`, 'KRF_FIX_STATE_UNKNOWN');
        return;
    }
    const netQty = Math.abs(positionEstimate.netQty);
    if (netQty === 0) {
        // Ledger says flat — either the entry never filled or a conditional closed
        // the position. Check the ER history for the closing fill (forensics).
        const closingFill = session ? session.erHistory.filter((h) =>
            h.f['150'] === 'F' && h.f['55'] === nativeSymbol
            && (h.f['54'] === (openTrade.side === 'BUY' ? '2' : '1'))) : [];
        if (closingFill.length > 0 && (kfCtx.kf_tp_order_id || kfCtx.kf_sl_order_id)) {
            const last = closingFill[closingFill.length - 1];
            const exitPrice = parseFloat(last.f['31']) || currentPrice;
            const safeEntry = parseFloat(openTrade.entry_price) || 0;
            const dbQty = parseFloat(openTrade.qty) || 0;
            const pnl = openTrade.side === 'BUY'
                ? (exitPrice - safeEntry) * dbQty * kfMultiplier
                : (safeEntry - exitPrice) * dbQty * kfMultiplier;
            const legName = last.f['11'] === kfCtx.kf_tp_order_id ? 'TP' : 'SL';
            const updatedReason = `${openTrade.reason || ''}\n\n[EXIT TRIGGER]: ${legName}_CONDITIONAL_FILLED (venue-resident, AM65 FIX)`;
            try {
                await supabase.from('trade_logs').update({
                    exit_price: parseFloat(exitPrice.toFixed(8)),
                    pnl: parseFloat(pnl.toFixed(4)),
                    exit_time: new Date().toISOString(),
                    reason: updatedReason,
                    params_context: {
                        ...kfCtx,
                        kf_exit_order_id: last.f['37'] || null,
                        exit_fees: last.f['137'] != null ? parseFloat(last.f['137']) : null, // cumulative-fee delta already applied by the ledger
                    },
                }).eq('id', tradeId);
                console.log(`[AM65] KRF FIX native fill stamped for trade ${tradeId}: ${legName} filled @ $${exitPrice.toFixed(8)}.`);
                await sendDiscordAlert(tenantId, {
                    title: `🏁 Position Closed (venue-resident ${legName}): ${asset}`,
                    description: `**Exit Price:** $${exitPrice.toFixed(8)}\n**Realized PnL:** $${pnl.toFixed(4)}\n**Trigger:** ${legName} conditional filled on the venue (FIX ER)`,
                    color: pnl >= 0 ? 5763719 : 15548997,
                });
            } catch (e) {
                console.error(`[AM65] KRF FIX native-fill stamp failed for trade ${tradeId}: ${e.message}`);
            }
        } else if (!kfCtx.kf_entry_filled) {
            console.warn(`[AM65] KRF FIX: no ledger position for ${nativeSymbol} (trade ${tradeId}) — entry may not have filled yet (IOC unfilled). Skipping.`);
        } else {
            console.warn(`[AM65] KRF FIX: ledger flat for ${nativeSymbol} (trade ${tradeId}) but no closing fill found — possible manual close. LOUD.`);
            await logAgentActivity(tenantId, 'Watchdog', asset, `[AM65] FIX ledger flat but no closing ER fill for trade ${tradeId} — possible manual/UI close.`, 'KRF_FIX_FLAT_NO_FILL');
        }
        return;
    }

    // ── 3. POSITION MATH (the AM53 entry-locked geometry — shared with REST) ───
    const leverage = parseFloat(openTrade.leverage || 1);
    const rawPriceMove = openTrade.side === 'BUY'
        ? (currentPrice - openTrade.entry_price) / openTrade.entry_price
        : (openTrade.entry_price - currentPrice) / openTrade.entry_price;
    const pnlPercent = rawPriceMove * leverage;
    const tripwire = parseFloat(kfCtx.entry_tripwire ?? 0);
    const trailStep = parseFloat(kfCtx.entry_trail_step ?? 0);
    const trailActivation = parseFloat(kfCtx.entry_trail_activation ?? kfCtx.entry_tripwire ?? 0);

    if (!heartbeatTracker[tradeId] || Date.now() - heartbeatTracker[tradeId] >= 60000) {
        await logAgentActivity(tenantId, 'Watchdog', asset, `Heartbeat (FIX): Live ROE: ${(pnlPercent * 100).toFixed(2)}% | Tripwire: ${(tripwire * 100).toFixed(2)}%.`, 'HEARTBEAT');
        heartbeatTracker[tradeId] = Date.now();
    }

    // ── 4. TRIPWIRE + TRAIL + SAFETY NET — through the SAME provider dispatch ──
    // The provider's fix-mode branches handle 35=F / 35=q / NOS internally; the
    // call shapes below are IDENTICAL to the REST manager's (shared code path).
    if (tripwire > 0 && pnlPercent >= tripwire && !openTrade.reason?.includes('[TRIPWIRE_ACTIVATED]')) {
        const recentAdjust = openTrade.reason?.includes('[ADJUST_TP_SL]');
        const recentlyUpdated = openTrade.updated_at && (Date.now() - new Date(openTrade.updated_at).getTime()) < 60000;
        if (recentAdjust || recentlyUpdated) {
            await logAgentActivity(tenantId, 'Watchdog', asset, `Tripwire skipped for ${asset} — ADJUST_TP_SL was recently applied.`, 'TRIPWIRE_SKIPPED');
        } else {
            console.log(`[AM65] KRF FIX TRIPWIRE HIT for ${asset} (trade ${tradeId}): ROE ${(pnlPercent * 100).toFixed(2)}% ≥ ${(tripwire * 100).toFixed(2)}%.`);
            const bePrice = kfTickRound(parseFloat(openTrade.entry_price));
            let tripwireOk = false;
            try {
                if (kfCtx.kf_sl_order_id) {
                    await cancelKrakenFuturesOrder({ supabase, tenantId, orderId: kfCtx.kf_sl_order_id });
                }
                const beVerdict = await placeKrakenFuturesOrder({
                    supabase, tenantId, nativeSymbol, side: closingSide,
                    size: netQty, orderType: 'stp', stopPrice: bePrice,
                    limitPrice: kfTickRound(closingSide === 'sell' ? bePrice * 0.995 : bePrice * 1.005),
                    triggerSignal: 'mark', reduceOnly: true,
                    cliOrdId: `nx_krf_wd_tw_${tradeId}_${Date.now()}`,
                });
                tripwireOk = beVerdict.placed;
                if (!beVerdict.placed) console.error(`[AM65] KRF FIX tripwire BE conditional REJECTED: ${beVerdict.rejectReason}`);
            } catch (e) {
                console.error(`[AM65] KRF FIX tripwire fault: ${e.message}`);
            }
            if (tripwireOk) {
                try {
                    await supabase.from('trade_logs').update({
                        sl_price: bePrice,
                        reason: `${openTrade.reason || ''}\n\n[TRIPWIRE_ACTIVATED]`,
                        params_context: { ...kfCtx, kf_sl_order_id: null },
                    }).eq('id', tradeId);
                } catch (e) { console.error('[AM65] KRF FIX tripwire db update failed:', e.message); }
                await sendDiscordAlert(tenantId, {
                    title: `🛡️ Tripwire Activated: ${asset}`,
                    description: `**ROE:** ${(pnlPercent * 100).toFixed(2)}%\n**Action:** SL conditional replaced at breakeven ($${bePrice}) — venue-resident, reduce-only (FIX).`,
                    color: 15844367,
                });
                try {
                    await pingHermes({
                        event: 'TRIPWIRE_HIT',
                        tenant_id: tenantId,
                        asset,
                        trade_id: tradeId,
                        forced_risk_close: true,
                        authorization: 'TRIPWIRE_RISK_CLOSE',
                    });
                } catch (e) { console.warn('[AM65] KRF FIX tripwire wake failed:', e.message); }
            }
            return; // tripwire fired — skip trailing this sweep
        }
    }

    if (trailStep > 0 && pnlPercent >= trailActivation && !openTrade.reason?.includes('[TRIPWIRE_ACTIVATED]')) {
        const currentSl = parseFloat(openTrade.sl_price) || 0;
        const newSl = openTrade.side === 'BUY'
            ? currentPrice * (1 - trailStep)
            : currentPrice * (1 + trailStep);
        const improves = openTrade.side === 'BUY' ? newSl > currentSl : newSl < currentSl;
        const minImprovement = kfTickSize * 10;
        const clampedSl = openTrade.side === 'BUY'
            ? Math.min(newSl, currentPrice * 0.995)
            : Math.max(newSl, currentPrice * 1.005);
        if (improves && Math.abs(clampedSl - currentSl) > minImprovement) {
            const roundedSl = kfTickRound(clampedSl);
            console.log(`[AM65] KRF FIX TRAIL for ${asset} (trade ${tradeId}): SL $${currentSl} → $${roundedSl}.`);
            let trailOk = false;
            try {
                if (kfCtx.kf_sl_order_id) {
                    await cancelKrakenFuturesOrder({ supabase, tenantId, orderId: kfCtx.kf_sl_order_id });
                }
                const trailVerdict = await placeKrakenFuturesOrder({
                    supabase, tenantId, nativeSymbol, side: closingSide,
                    size: netQty, orderType: 'stp', stopPrice: roundedSl,
                    limitPrice: kfTickRound(closingSide === 'sell' ? roundedSl * 0.995 : roundedSl * 1.005),
                    triggerSignal: 'mark', reduceOnly: true,
                    cliOrdId: `nx_krf_wd_tr_${tradeId}_${Date.now()}`,
                });
                trailOk = trailVerdict.placed;
                if (!trailVerdict.placed) console.error(`[AM65] KRF FIX trail conditional REJECTED: ${trailVerdict.rejectReason}`);
            } catch (e) {
                console.error(`[AM65] KRF FIX trail fault: ${e.message}`);
            }
            if (trailOk) {
                try {
                    await supabase.from('trade_logs').update({
                        sl_price: roundedSl,
                        reason: `${openTrade.reason || ''}\n\n[TRAILING_SL_MOVED] $${currentSl} → $${roundedSl}`,
                        params_context: { ...kfCtx, kf_sl_order_id: null },
                    }).eq('id', tradeId);
                } catch (e) { console.error('[AM65] KRF FIX trail db update failed:', e.message); }
                await sendDiscordAlert(tenantId, {
                    title: `📈 Trailing Stop Updated: ${asset}`,
                    description: `**New SL:** $${roundedSl} (was $${currentSl})\n**ROE:** ${(pnlPercent * 100).toFixed(2)}%`,
                    color: 3447003,
                });
            }
        }
    }

    // Safety net: position live but no resident conditionals (FIX analog — the
    // resident check uses the ER history's open-order reports; a full open-order
    // book view arrives with the MD session push, so the ledger-based heuristic
    // below is conservative: redeploy only when NO conditional ER was ever seen).
    const sawConditional = session ? session.erHistory.some((h) =>
        h.f['11'] === kfCtx.kf_tp_order_id || h.f['11'] === kfCtx.kf_sl_order_id) : false;
    if (!sawConditional) {
        const firstMissing = kfMissingBracketTracker.get(tradeId) || 0;
        if (Date.now() - firstMissing < 20000) return; // 20 s ceasefire
        kfMissingBracketTracker.set(tradeId, Date.now());
        const rejectCount = kfBracketRejectTracker.get(tradeId) || 0;
        const tpOnly = rejectCount >= 3;
        console.warn(`[AM65] KRF FIX SAFETY NET for ${asset} (trade ${tradeId}): no resident conditionals${tpOnly ? ' — circuit tripped, TP-only' : ''}. Redeploying.`);
        const safeEntry = parseFloat(openTrade.avg_entry_price || openTrade.entry_price) || currentPrice;
        const tpPrice = parseFloat(openTrade.tp_price) || (openTrade.side === 'BUY' ? safeEntry * 1.02 : safeEntry * 0.98);
        const slPrice = parseFloat(openTrade.sl_price) || (openTrade.side === 'BUY' ? safeEntry * 0.98 : safeEntry * 1.02);
        let redeployed = 0;
        try {
            if (!tpOnly) {
                const tpVerdict = await placeKrakenFuturesOrder({
                    supabase, tenantId, nativeSymbol, side: closingSide,
                    size: netQty, orderType: 'take_profit', stopPrice: kfTickRound(tpPrice),
                    limitPrice: kfTickRound(tpPrice), triggerSignal: 'mark', reduceOnly: true,
                    cliOrdId: `nx_krf_wd_oco_${tradeId}_${Date.now()}_tp`,
                });
                if (tpVerdict.placed) redeployed++;
                else console.error(`[AM65] KRF FIX safety-net TP reject: ${tpVerdict.rejectReason}`);
            }
            const slVerdict = await placeKrakenFuturesOrder({
                supabase, tenantId, nativeSymbol, side: closingSide,
                size: netQty, orderType: 'stp', stopPrice: kfTickRound(slPrice),
                limitPrice: kfTickRound(closingSide === 'sell' ? slPrice * 0.995 : slPrice * 1.005),
                triggerSignal: 'mark', reduceOnly: true,
                cliOrdId: `nx_krf_wd_oco_${tradeId}_${Date.now()}_sl`,
            });
            if (slVerdict.placed) redeployed++;
            else console.error(`[AM65] KRF FIX safety-net SL reject: ${slVerdict.rejectReason}`);
        } catch (e) {
            console.error(`[AM65] KRF FIX safety-net fault: ${e.message}`);
        }
        if (redeployed > 0) {
            kfBracketRejectTracker.set(tradeId, 0);
            await sendDiscordAlert(tenantId, {
                title: `🛡️ Safety Net Deployed: ${asset}`,
                description: `Position was live with NO resident conditionals. Redeployed ${redeployed} protective order(s)${tpOnly ? ' (TP-only — circuit breaker tripped)' : ''}.\n**TP:** $${tpPrice}\n**SL:** $${slPrice}`,
                color: 15844367,
            });
        } else {
            kfBracketRejectTracker.set(tradeId, rejectCount + 1);
            await sendDiscordAlert(tenantId, {
                title: `🚨 NAKED POSITION: ${asset}`,
                description: `Safety-net redeploy FAILED (${rejectCount + 1} consecutive). ${netQty} contracts unprotected. Manual intervention required.`,
                color: 15158332,
            });
        }
    }
}

/**
 * The KRF LIVE trade manager — the venue-aware analog of the Coinbase LIVE block.
 * Per sweep, for one LIVE krakenfutures trade:
 *   1. Dead-man heartbeat (self-throttled ≥15 s inside the wrapper, timeout 60 s).
 *   2. Venue state: /openpositions (position) + /openorders (resident conditionals).
 *   3. Native-fill forensics: /fills on the stamped conditional ids → a filled
 *      conditional means the position closed at the venue — stamp the row directly.
 *   4. Tripwire: pnlPercent ≥ entry-locked tripwire → cancel + replace the SL
 *      conditional at breakeven (BE bracket), Discord + forced-risk-close wake.
 *   5. Trailing SL: trail activation → ratchet the SL conditional (only on
 *      improvement > 10 ticks; exchange-band clamped).
 *   6. Safety net: position live but NO resident conditionals → ceasefire →
 *      redeploy TP+SL (3-strike circuit breaker → TP-only fallback).
 */
async function manageKrakenFuturesLiveTrade(openTrade, asset, currentPrice, kfProduct, kfTickSize, kfMultiplier) {
    const tenantId = openTrade.tenant_id;
    const tradeId = openTrade.id;
    const nativeSymbol = kfProduct?.nativeSymbol;
    if (!nativeSymbol) {
        console.warn(`[AM63] KRF manager: no native symbol for ${asset} (trade ${tradeId}) — skipping.`);
        return;
    }
    const closingSide = openTrade.side === 'BUY' ? 'sell' : 'buy';
    const kfTickRound = (p) => parseFloat((Math.round(parseFloat(p) / kfTickSize) * kfTickSize).toFixed(8));

    // ── 1. DEAD-MAN HEARTBEAT (self-throttled inside the wrapper) ──────────────
    try {
        const dm = await refreshKrakenFuturesDeadMan({ supabase, tenantId });
        if (dm.refreshed) console.log(`[AM63] KRF dead-man refreshed for ${tenantId} (triggerTime ${dm.triggerTime}).`);
    } catch (e) {
        console.warn(`[AM63] KRF dead-man refresh fault (non-fatal): ${e.message}`);
    }

    // ── 2. VENUE STATE (cost 2 + 1) ────────────────────────────────────────────
    let kfPosition = null;
    let kfOpenOrders = [];
    try {
        const [posResp, ordResp] = await Promise.all([
            kfPrivateRequest({ method: 'GET', path: OPENPOSITIONS_PATH, params: {}, supabase, tenantId, cost: 2, label: 'openpositions' }),
            kfPrivateRequest({ method: 'GET', path: OPENORDERS_PATH, params: {}, supabase, tenantId, cost: 1, label: 'openorders' }),
        ]);
        if (posResp.ok) {
            const posJson = await posResp.json();
            kfPosition = (posJson?.openPositions || []).find((p) => p.symbol === nativeSymbol) || null;
        }
        if (ordResp.ok) {
            const ordJson = await ordResp.json();
            kfOpenOrders = ordJson?.openOrders || [];
        }
    } catch (e) {
        console.warn(`[AM63] KRF manager venue-state fetch failed for ${asset} (trade ${tradeId}): ${e.message} — skipping this sweep.`);
        return;
    }

    const kfCtx = (openTrade.params_context && typeof openTrade.params_context === 'object') ? openTrade.params_context : {};
    const kfTpOrderId = kfCtx.kf_tp_order_id || null;
    const kfSlOrderId = kfCtx.kf_sl_order_id || null;
    const kfResidentOrders = kfOpenOrders.filter((o) =>
        (kfTpOrderId && o.order_id === kfTpOrderId) || (kfSlOrderId && o.order_id === kfSlOrderId)
        || (typeof o.cliOrdId === 'string' && o.cliOrdId.startsWith(`nx_krf_`)));

    // ── 3. NATIVE-FILL FORENSICS: a filled conditional closed the position ─────
    if (!kfPosition && (kfTpOrderId || kfSlOrderId)) {
        try {
            const fillsResp = await kfPrivateRequest({ method: 'GET', path: FILLS_PATH, params: {}, supabase, tenantId, cost: 1, label: 'fills' });
            if (fillsResp.ok) {
                const fillsJson = await fillsResp.json();
                const fills = fillsJson?.fills || [];
                const legFills = fills.filter((f) => f.order_id === kfTpOrderId || f.order_id === kfSlOrderId);
                if (legFills.length > 0) {
                    const filledSize = legFills.reduce((s, f) => s + (parseFloat(f.size) || 0), 0);
                    const notional = legFills.reduce((s, f) => s + (parseFloat(f.size) || 0) * (parseFloat(f.price) || 0), 0);
                    const exitPrice = filledSize > 0 ? notional / filledSize : currentPrice;
                    const safeEntry = parseFloat(openTrade.entry_price) || 0;
                    const dbQty = parseFloat(openTrade.qty) || 0;
                    const pnl = openTrade.side === 'BUY'
                        ? (exitPrice - safeEntry) * dbQty * kfMultiplier
                        : (safeEntry - exitPrice) * dbQty * kfMultiplier;
                    const realizedPnl = legFills.some((f) => f.realized_pnl != null)
                        ? legFills.reduce((s, f) => s + (parseFloat(f.realized_pnl) || 0), 0)
                        : null;
                    const legName = legFills.some((f) => f.order_id === kfTpOrderId) ? 'TP' : 'SL';
                    const updatedReason = `${openTrade.reason || ''}\n\n[EXIT TRIGGER]: ${legName}_CONDITIONAL_FILLED (venue-resident, AM63 Push 7)`;
                    try {
                        await supabase.from('trade_logs').update({
                            exit_price: parseFloat(exitPrice.toFixed(8)),
                            pnl: parseFloat(pnl.toFixed(4)),
                            exit_time: new Date().toISOString(),
                            reason: updatedReason,
                            params_context: {
                                ...kfCtx,
                                kf_exit_order_id: legFills[0].order_id,
                                kf_exit_realized_pnl: realizedPnl,
                                exit_fees: null, // /fills carries no fee field (honest)
                            },
                        }).eq('id', tradeId);
                        console.log(`[AM63] KRF native fill stamped for trade ${tradeId}: ${legName} filled ${filledSize} @ $${exitPrice.toFixed(8)} (realized_pnl ${realizedPnl ?? 'n/a'}).`);
                        await sendDiscordAlert(tenantId, {
                            title: `🏁 Position Closed (venue-resident ${legName}): ${asset}`,
                            description: `**Exit Price:** $${exitPrice.toFixed(8)}\n**Realized PnL:** $${pnl.toFixed(4)}${realizedPnl != null ? `\n**Venue realized_pnl:** $${realizedPnl.toFixed(4)}` : ''}\n**Trigger:** ${legName} conditional filled on the venue`,
                            color: pnl >= 0 ? 5763719 : 15548997,
                        });
                    } catch (e) {
                        console.error(`[AM63] KRF native-fill stamp failed for trade ${tradeId}: ${e.message}`);
                    }
                    return; // position closed — nothing else to manage this sweep
                }
            }
        } catch (e) {
            console.warn(`[AM63] KRF fill forensics failed for trade ${tradeId}: ${e.message}`);
        }
    }

    if (!kfPosition) {
        // No position and no filled conditional — the entry may never have filled
        // (unfilled IOC) or the position closed outside our conditionals. Loud skip.
        console.warn(`[AM63] KRF manager: no venue position for ${nativeSymbol} (trade ${tradeId}) — skipping management this sweep.`);
        return;
    }

    // ── POSITION MATH (the AM53 entry-locked geometry) ─────────────────────────
    const liveQty = Math.abs(parseFloat(kfPosition.size) || 0);
    const leverage = parseFloat(openTrade.leverage || 1);
    const rawPriceMove = openTrade.side === 'BUY'
        ? (currentPrice - openTrade.entry_price) / openTrade.entry_price
        : (openTrade.entry_price - currentPrice) / openTrade.entry_price;
    const pnlPercent = rawPriceMove * leverage;
    const tripwire = parseFloat(kfCtx.entry_tripwire ?? 0);
    const trailStep = parseFloat(kfCtx.entry_trail_step ?? 0);
    const trailActivation = parseFloat(kfCtx.entry_trail_activation ?? kfCtx.entry_tripwire ?? 0);

    if (!heartbeatTracker[tradeId] || Date.now() - heartbeatTracker[tradeId] >= 60000) {
        await logAgentActivity(tenantId, 'Watchdog', asset, `Heartbeat: Live ROE: ${(pnlPercent * 100).toFixed(2)}% | Tripwire: ${(tripwire * 100).toFixed(2)}%.`, 'HEARTBEAT');
        heartbeatTracker[tradeId] = Date.now();
    }

    // ── 4. TRIPWIRE: cancel + replace the SL conditional at breakeven ──────────
    if (tripwire > 0 && pnlPercent >= tripwire && !openTrade.reason?.includes('[TRIPWIRE_ACTIVATED]')) {
        const recentAdjust = openTrade.reason?.includes('[ADJUST_TP_SL]');
        const recentlyUpdated = openTrade.updated_at && (Date.now() - new Date(openTrade.updated_at).getTime()) < 60000;
        if (recentAdjust || recentlyUpdated) {
            await logAgentActivity(tenantId, 'Watchdog', asset, `Tripwire skipped for ${asset} — ADJUST_TP_SL was recently applied.`, 'TRIPWIRE_SKIPPED');
        } else {
            console.log(`[AM63] KRF TRIPWIRE HIT for ${asset} (trade ${tradeId}): ROE ${(pnlPercent * 100).toFixed(2)}% ≥ ${(tripwire * 100).toFixed(2)}%.`);
            const bePrice = kfTickRound(parseFloat(openTrade.entry_price));
            let tripwireOk = false;
            try {
                if (kfSlOrderId) {
                    await cancelKrakenFuturesOrder({ supabase, tenantId, orderId: kfSlOrderId });
                }
                const beVerdict = await placeKrakenFuturesOrder({
                    supabase, tenantId, nativeSymbol, side: closingSide,
                    size: liveQty, orderType: 'stp', stopPrice: bePrice,
                    limitPrice: kfTickRound(closingSide === 'sell' ? bePrice * 0.995 : bePrice * 1.005),
                    triggerSignal: 'mark', reduceOnly: true,
                    cliOrdId: `nx_krf_wd_tw_${tradeId}_${Date.now()}`,
                });
                tripwireOk = beVerdict.placed;
                if (!beVerdict.placed) console.error(`[AM63] KRF tripwire BE conditional REJECTED: ${beVerdict.rejectReason}`);
            } catch (e) {
                console.error(`[AM63] KRF tripwire fault: ${e.message}`);
            }
            if (tripwireOk) {
                try {
                    await supabase.from('trade_logs').update({
                        sl_price: bePrice,
                        reason: `${openTrade.reason || ''}\n\n[TRIPWIRE_ACTIVATED]`,
                        params_context: { ...kfCtx, kf_sl_order_id: null },
                    }).eq('id', tradeId);
                } catch (e) { console.error('[AM63] KRF tripwire db update failed:', e.message); }
                await sendDiscordAlert(tenantId, {
                    title: `🛡️ Tripwire Activated: ${asset}`,
                    description: `**ROE:** ${(pnlPercent * 100).toFixed(2)}%\n**Action:** SL conditional replaced at breakeven ($${bePrice}) — venue-resident, reduce-only.`,
                    color: 15844367,
                });
                // AM62 forced-risk-close wake (the Coinbase pattern).
                try {
                    await pingHermes({
                        event: 'TRIPWIRE_HIT',
                        tenant_id: tenantId,
                        asset,
                        trade_id: tradeId,
                        forced_risk_close: true,
                        authorization: 'TRIPWIRE_RISK_CLOSE',
                    });
                } catch (e) { console.warn('[AM63] KRF tripwire wake failed:', e.message); }
            }
            return; // tripwire fired — skip trailing this sweep
        }
    }

    // ── 5. TRAILING SL: ratchet the resident SL conditional ────────────────────
    if (trailStep > 0 && pnlPercent >= trailActivation && !openTrade.reason?.includes('[TRIPWIRE_ACTIVATED]')) {
        const currentSl = parseFloat(openTrade.sl_price) || 0;
        const newSl = openTrade.side === 'BUY'
            ? currentPrice * (1 - trailStep)
            : currentPrice * (1 + trailStep);
        const improves = openTrade.side === 'BUY' ? newSl > currentSl : newSl < currentSl;
        const minImprovement = kfTickSize * 10;
        const clampedSl = openTrade.side === 'BUY'
            ? Math.min(newSl, currentPrice * 0.995)
            : Math.max(newSl, currentPrice * 1.005);
        if (improves && Math.abs(clampedSl - currentSl) > minImprovement) {
            const roundedSl = kfTickRound(clampedSl);
            console.log(`[AM63] KRF TRAIL for ${asset} (trade ${tradeId}): SL $${currentSl} → $${roundedSl}.`);
            let trailOk = false;
            try {
                if (kfSlOrderId) {
                    await cancelKrakenFuturesOrder({ supabase, tenantId, orderId: kfSlOrderId });
                }
                const trailVerdict = await placeKrakenFuturesOrder({
                    supabase, tenantId, nativeSymbol, side: closingSide,
                    size: liveQty, orderType: 'stp', stopPrice: roundedSl,
                    limitPrice: kfTickRound(closingSide === 'sell' ? roundedSl * 0.995 : roundedSl * 1.005),
                    triggerSignal: 'mark', reduceOnly: true,
                    cliOrdId: `nx_krf_wd_tr_${tradeId}_${Date.now()}`,
                });
                trailOk = trailVerdict.placed;
                if (!trailVerdict.placed) console.error(`[AM63] KRF trail conditional REJECTED: ${trailVerdict.rejectReason}`);
            } catch (e) {
                console.error(`[AM63] KRF trail fault: ${e.message}`);
            }
            if (trailOk) {
                try {
                    await supabase.from('trade_logs').update({
                        sl_price: roundedSl,
                        reason: `${openTrade.reason || ''}\n\n[TRAILING_SL_MOVED] $${currentSl} → $${roundedSl}`,
                        params_context: { ...kfCtx, kf_sl_order_id: null },
                    }).eq('id', tradeId);
                } catch (e) { console.error('[AM63] KRF trail db update failed:', e.message); }
                await sendDiscordAlert(tenantId, {
                    title: `📈 Trailing Stop Updated: ${asset}`,
                    description: `**New SL:** $${roundedSl} (was $${currentSl})\n**ROE:** ${(pnlPercent * 100).toFixed(2)}%`,
                    color: 3447003,
                });
            }
        }
    }

    // ── 6. SAFETY NET: position live but NO resident conditionals ──────────────
    if (kfResidentOrders.length === 0) {
        const firstMissing = kfMissingBracketTracker.get(tradeId) || 0;
        if (Date.now() - firstMissing < 20000) return; // 20 s ceasefire
        kfMissingBracketTracker.set(tradeId, Date.now());
        const rejectCount = kfBracketRejectTracker.get(tradeId) || 0;
        const tpOnly = rejectCount >= 3;
        console.warn(`[AM63] KRF SAFETY NET for ${asset} (trade ${tradeId}): no resident conditionals${tpOnly ? ' — circuit tripped, TP-only' : ''}. Redeploying.`);
        const safeEntry = parseFloat(openTrade.avg_entry_price || openTrade.entry_price) || currentPrice;
        const tpPrice = parseFloat(openTrade.tp_price) || (openTrade.side === 'BUY' ? safeEntry * 1.02 : safeEntry * 0.98);
        const slPrice = parseFloat(openTrade.sl_price) || (openTrade.side === 'BUY' ? safeEntry * 0.98 : safeEntry * 1.02);
        let redeployed = 0;
        try {
            if (!tpOnly) {
                const tpVerdict = await placeKrakenFuturesOrder({
                    supabase, tenantId, nativeSymbol, side: closingSide,
                    size: liveQty, orderType: 'take_profit', stopPrice: kfTickRound(tpPrice),
                    limitPrice: kfTickRound(tpPrice), triggerSignal: 'mark', reduceOnly: true,
                    cliOrdId: `nx_krf_wd_oco_${tradeId}_${Date.now()}_tp`,
                });
                if (tpVerdict.placed) redeployed++;
                else console.error(`[AM63] KRF safety-net TP reject: ${tpVerdict.rejectReason}`);
            }
            const slVerdict = await placeKrakenFuturesOrder({
                supabase, tenantId, nativeSymbol, side: closingSide,
                size: liveQty, orderType: 'stp', stopPrice: kfTickRound(slPrice),
                limitPrice: kfTickRound(closingSide === 'sell' ? slPrice * 0.995 : slPrice * 1.005),
                triggerSignal: 'mark', reduceOnly: true,
                cliOrdId: `nx_krf_wd_oco_${tradeId}_${Date.now()}_sl`,
            });
            if (slVerdict.placed) redeployed++;
            else console.error(`[AM63] KRF safety-net SL reject: ${slVerdict.rejectReason}`);
        } catch (e) {
            console.error(`[AM63] KRF safety-net fault: ${e.message}`);
        }
        if (redeployed > 0) {
            kfBracketRejectTracker.set(tradeId, 0);
            await sendDiscordAlert(tenantId, {
                title: `🛡️ Safety Net Deployed: ${asset}`,
                description: `Position was live with NO resident conditionals. Redeployed ${redeployed} protective order(s)${tpOnly ? ' (TP-only — circuit breaker tripped)' : ''}.\n**TP:** $${tpPrice}\n**SL:** $${slPrice}`,
                color: 15844367,
            });
        } else {
            kfBracketRejectTracker.set(tradeId, rejectCount + 1);
            await sendDiscordAlert(tenantId, {
                title: `🚨 NAKED POSITION: ${asset}`,
                description: `Safety-net redeploy FAILED (${rejectCount + 1} consecutive). ${liveQty} contracts unprotected. Manual intervention required.`,
                color: 15158332,
            });
        }
    }
}

/**
 *  AM68 — THE KRAKEN SPOT (+ margin) LIVE MANAGER.
 *
 * Mirrors manageKrakenFuturesLiveTrade: protective exits are venue-RESIDENT
 * reduce-only conditionals (take-profit limit + stop-loss), the watchdog CANCELS +
 * REPLACES them on tripwire/trail (never paper-computes closes), and stamps native
 * fills via QueryOrders forensics. Position existence: margin → OpenPositions;
 * non-margin spot → the resident conditional orders are the position proof.
 */
async function manageKrakenSpotLiveTrade(openTrade, asset, currentPrice, ksProduct) {
    const tenantId = openTrade.tenant_id;
    const tradeId = openTrade.id;
    const nativeSymbol = ksProduct?.nativeSymbol;
    if (!nativeSymbol) {
        console.warn(`[AM68] KSPOT manager: no native symbol for ${asset} (trade ${tradeId}) — skipping.`);
        return;
    }
    const closingSide = openTrade.side === 'BUY' ? 'sell' : 'buy';
    const ksReduceOnly = ksProduct?.margin !== false && parseFloat(openTrade.leverage || 1) > 1;
    const ksTickSize = Number.isFinite(parseFloat(ksProduct?.tick_size))
        ? parseFloat(ksProduct.tick_size)
        : (ksProduct?.pair_decimals != null ? Math.pow(10, -parseInt(ksProduct.pair_decimals, 10)) : 0.0001);
    const ksTickRound = (p) => parseFloat((Math.round(parseFloat(p) / ksTickSize) * ksTickSize).toFixed(8));
    const ksLotDecimals = ksProduct?.lot_decimals != null ? parseInt(ksProduct.lot_decimals, 10) : 8;
    const ksRoundQty = (q) => { const f = Math.pow(10, Math.max(0, ksLotDecimals)); const v = Math.floor(parseFloat(q) * f) / f; return v > 0 ? v : parseFloat((1 / f).toFixed(ksLotDecimals)); };

    const ksCtx = (openTrade.params_context && typeof openTrade.params_context === 'object') ? openTrade.params_context : {};
    const ksTpTxid = ksCtx.ks_tp_order_id || null;
    const ksSlTxid = ksCtx.ks_sl_order_id || null;

    // ── 1. VENUE STATE: margin position (OpenPositions) + resident orders (OpenOrders)
    let ksPosition = null;
    let ksOpenOrders = {};
    try {
        const [posRes, ordRes] = await Promise.all([
            getKrakenSpotOpenPositions({ supabase, tenantId }),
            getKrakenSpotOpenOrders({ supabase, tenantId }),
        ]);
        if (posRes && !posRes.error) ksPosition = Object.values(posRes.positions || {}).find((p) => p.pair === nativeSymbol) || null;
        if (ordRes && !ordRes.error) ksOpenOrders = ordRes.orders || {};
    } catch (e) {
        console.warn(`[AM68] KSPOT manager venue-state fetch failed for ${asset} (trade ${tradeId}): ${e.message} — skipping this sweep.`);
        return;
    }
    const ksResidentOrders = Object.values(ksOpenOrders).filter((o) =>
        (ksTpTxid && o.txid === ksTpTxid) || (ksSlTxid && o.txid === ksSlTxid));

    // ── 2. NATIVE-FILL FORENSICS: a filled conditional closed the position ─────
    if (!ksPosition && (ksTpTxid || ksSlTxid) && ksResidentOrders.length === 0) {
        try {
            const qr = await queryKrakenSpotOrders({ txids: [ksTpTxid, ksSlTxid].filter(Boolean), supabase, tenantId });
            if (qr && !qr.error) {
                const filled = Object.values(qr.orders || {}).filter((o) => o.status === 'closed' && o.vol_exec > 0);
                if (filled.length > 0) {
                    const filledSize = filled.reduce((s, o) => s + o.vol_exec, 0);
                    const notional = filled.reduce((s, o) => s + o.vol_exec * (o.price || (o.cost && o.vol_exec ? o.cost / o.vol_exec : 0) || 0), 0);
                    const exitPrice = filledSize > 0 ? notional / filledSize : currentPrice;
                    const safeEntry = parseFloat(openTrade.entry_price) || 0;
                    const dbQty = parseFloat(openTrade.qty) || 0;
                    const pnl = openTrade.side === 'BUY' ? (exitPrice - safeEntry) * dbQty : (safeEntry - exitPrice) * dbQty;
                    const fees = filled.reduce((s, o) => s + (o.fee || 0), 0) || null;
                    const legName = filled.some((o) => o.txid === ksTpTxid) ? 'TP' : 'SL';
                    const updatedReason = `${openTrade.reason || ''}\n\n[EXIT TRIGGER]: ${legName}_CONDITIONAL_FILLED (venue-resident, AM68)`;
                    try {
                        await supabase.from('trade_logs').update({
                            exit_price: parseFloat(exitPrice.toFixed(8)),
                            pnl: parseFloat(pnl.toFixed(4)),
                            exit_time: new Date().toISOString(),
                            reason: updatedReason,
                            params_context: { ...ksCtx, ks_exit_txid: filled[0].txid, ks_exit_fees: fees, exit_fees: fees },
                        }).eq('id', tradeId);
                        console.log(`[AM68] KSPOT native fill stamped for trade ${tradeId}: ${legName} filled ${filledSize} @ $${exitPrice.toFixed(8)}.`);
                        await sendDiscordAlert(tenantId, {
                            title: `🏁 Position Closed (venue-resident ${legName}): ${asset}`,
                            description: `**Exit Price:** $${exitPrice.toFixed(8)}\n**PnL:** $${pnl.toFixed(4)}\n**Trigger:** ${legName} conditional filled on the venue`,
                            color: pnl >= 0 ? 5763719 : 15548997,
                        });
                    } catch (e) {
                        console.error(`[AM68] KSPOT native-fill stamp failed for trade ${tradeId}: ${e.message}`);
                    }
                    return; // closed — nothing else this sweep
                }
            }
        } catch (e) {
            console.warn(`[AM68] KSPOT fill forensics failed for trade ${tradeId}: ${e.message}`);
        }
    }

    // Non-margin spot has no OpenPositions entry — the resident conditionals are the
    // position proof. Only bail when there is neither a position NOR any resident order.
    if (!ksPosition && ksResidentOrders.length === 0) {
        console.warn(`[AM68] KSPOT manager: no venue position/open conditionals for ${nativeSymbol} (trade ${tradeId}) — skipping this sweep.`);
        return;
    }

    // ── 3. POSITION MATH (the AM53 entry-locked geometry) ──────────────────────
    const liveQty = ksPosition ? Math.abs(parseFloat(ksPosition.vol) || 0) : ksRoundQty(openTrade.qty || 1);
    const leverage = parseFloat(openTrade.leverage || 1);
    const rawPriceMove = openTrade.side === 'BUY'
        ? (currentPrice - openTrade.entry_price) / openTrade.entry_price
        : (openTrade.entry_price - currentPrice) / openTrade.entry_price;
    const pnlPercent = rawPriceMove * leverage;
    const tripwire = parseFloat(ksCtx.entry_tripwire ?? 0);
    const trailStep = parseFloat(ksCtx.entry_trail_step ?? 0);
    const trailActivation = parseFloat(ksCtx.entry_trail_activation ?? ksCtx.entry_tripwire ?? 0);

    if (!heartbeatTracker[tradeId] || Date.now() - heartbeatTracker[tradeId] >= 60000) {
        await logAgentActivity(tenantId, 'Watchdog', asset, `Heartbeat: Live ROE: ${(pnlPercent * 100).toFixed(2)}% | Tripwire: ${(tripwire * 100).toFixed(2)}%.`, 'HEARTBEAT');
        heartbeatTracker[tradeId] = Date.now();
    }

    // ── 4. TRIPWIRE: cancel + replace the SL at breakeven ──────────────────────
    if (tripwire > 0 && pnlPercent >= tripwire && !openTrade.reason?.includes('[TRIPWIRE_ACTIVATED]')) {
        const recentlyUpdated = openTrade.updated_at && (Date.now() - new Date(openTrade.updated_at).getTime()) < 60000;
        if (recentlyUpdated) {
            await logAgentActivity(tenantId, 'Watchdog', asset, `Tripwire skipped for ${asset} — recently updated.`, 'TRIPWIRE_SKIPPED');
        } else {
            const bePrice = ksTickRound(parseFloat(openTrade.entry_price));
            let tripwireOk = false;
            try {
                if (ksSlTxid) { try { await cancelKrakenSpotOrder({ txid: ksSlTxid, supabase, tenantId }); } catch (e) { console.warn(`[AM68] KSPOT tripwire SL cancel failed: ${e.message}`); } }
                const beVerdict = await placeKrakenSpotOrder({ pair: nativeSymbol, type: closingSide, ordertype: 'stop-loss', volume: liveQty, price: bePrice, reduceOnly: ksReduceOnly, cliOrdId: `nxks_tw_${tradeId}_${Date.now()}`.slice(0, 18), supabase, tenantId });
                tripwireOk = beVerdict.placed;
                if (!beVerdict.placed) console.error(`[AM68] KSPOT tripwire BE conditional REJECTED: ${beVerdict.rejectReason}`);
            } catch (e) {
                console.error(`[AM68] KSPOT tripwire fault: ${e.message}`);
            }
            if (tripwireOk) {
                try {
                    await supabase.from('trade_logs').update({
                        sl_price: bePrice,
                        reason: `${openTrade.reason || ''}\n\n[TRIPWIRE_ACTIVATED]`,
                        params_context: { ...ksCtx, ks_sl_order_id: null },
                    }).eq('id', tradeId);
                } catch (e) { console.error('[AM68] KSPOT tripwire db update failed:', e.message); }
                await sendDiscordAlert(tenantId, {
                    title: `🛡️ Tripwire Activated: ${asset}`,
                    description: `**ROE:** ${(pnlPercent * 100).toFixed(2)}%\n**Action:** SL conditional replaced at breakeven ($${bePrice}) — venue-resident, reduce-only.`,
                    color: 15844367,
                });
                try {
                    await pingHermes({ event: 'TRIPWIRE_HIT', tenant_id: tenantId, asset, trade_id: tradeId, forced_risk_close: true, authorization: 'TRIPWIRE_RISK_CLOSE' });
                } catch (e) { console.warn('[AM68] KSPOT tripwire wake failed:', e.message); }
            }
            return;
        }
    }

    // ── 5. TRAILING SL: ratchet the resident SL conditional ────────────────────
    if (trailStep > 0 && pnlPercent >= trailActivation && !openTrade.reason?.includes('[TRIPWIRE_ACTIVATED]')) {
        const currentSl = parseFloat(openTrade.sl_price) || 0;
        const newSl = openTrade.side === 'BUY' ? currentPrice * (1 - trailStep) : currentPrice * (1 + trailStep);
        const improves = openTrade.side === 'BUY' ? newSl > currentSl : newSl < currentSl;
        const clampedSl = openTrade.side === 'BUY' ? Math.min(newSl, currentPrice * 0.995) : Math.max(newSl, currentPrice * 1.005);
        if (improves && Math.abs(clampedSl - currentSl) > ksTickSize * 10) {
            const roundedSl = ksTickRound(clampedSl);
            let trailOk = false;
            try {
                if (ksSlTxid) { try { await cancelKrakenSpotOrder({ txid: ksSlTxid, supabase, tenantId }); } catch (e) { console.warn(`[AM68] KSPOT trail SL cancel failed: ${e.message}`); } }
                const trailVerdict = await placeKrakenSpotOrder({ pair: nativeSymbol, type: closingSide, ordertype: 'stop-loss', volume: liveQty, price: roundedSl, reduceOnly: ksReduceOnly, cliOrdId: `nxks_tr_${tradeId}_${Date.now()}`.slice(0, 18), supabase, tenantId });
                trailOk = trailVerdict.placed;
                if (!trailVerdict.placed) console.error(`[AM68] KSPOT trail conditional REJECTED: ${trailVerdict.rejectReason}`);
            } catch (e) {
                console.error(`[AM68] KSPOT trail fault: ${e.message}`);
            }
            if (trailOk) {
                try {
                    await supabase.from('trade_logs').update({
                        sl_price: roundedSl,
                        reason: `${openTrade.reason || ''}\n\n[TRAILING_SL_MOVED] $${currentSl} → $${roundedSl}`,
                        params_context: { ...ksCtx, ks_sl_order_id: null },
                    }).eq('id', tradeId);
                } catch (e) { console.error('[AM68] KSPOT trail db update failed:', e.message); }
                await sendDiscordAlert(tenantId, {
                    title: `📈 Trailing Stop Updated: ${asset}`,
                    description: `**New SL:** $${roundedSl} (was $${currentSl})\n**ROE:** ${(pnlPercent * 100).toFixed(2)}%`,
                    color: 3447003,
                });
            }
        }
    }

    // ── 6. SAFETY NET: position live but NO resident conditionals ──────────────
    if (ksResidentOrders.length === 0) {
        const firstMissing = ksMissingBracketTracker.get(tradeId) || 0;
        if (Date.now() - firstMissing < 20000) return; // 20 s ceasefire
        ksMissingBracketTracker.set(tradeId, Date.now());
        const rejectCount = ksBracketRejectTracker.get(tradeId) || 0;
        console.warn(`[AM68] KSPOT SAFETY NET for ${asset} (trade ${tradeId}): no resident conditionals. Redeploying.`);
        const safeEntry = parseFloat(openTrade.avg_entry_price || openTrade.entry_price) || currentPrice;
        const tpPrice = parseFloat(openTrade.tp_price) || (openTrade.side === 'BUY' ? safeEntry * 1.02 : safeEntry * 0.98);
        const slPrice = parseFloat(openTrade.sl_price) || (openTrade.side === 'BUY' ? safeEntry * 0.98 : safeEntry * 1.02);
        let redeployed = 0;
        try {
            const tpVerdict = await placeKrakenSpotOrder({ pair: nativeSymbol, type: closingSide, ordertype: 'take-profit', volume: liveQty, price: ksTickRound(tpPrice), reduceOnly: ksReduceOnly, cliOrdId: `nxks_sn_${tradeId}_${Date.now()}_tp`.slice(0, 18), supabase, tenantId });
            if (tpVerdict.placed) redeployed++;
            const slVerdict = await placeKrakenSpotOrder({ pair: nativeSymbol, type: closingSide, ordertype: 'stop-loss', volume: liveQty, price: ksTickRound(slPrice), reduceOnly: ksReduceOnly, cliOrdId: `nxks_sn_${tradeId}_${Date.now()}_sl`.slice(0, 18), supabase, tenantId });
            if (slVerdict.placed) redeployed++;
        } catch (e) {
            console.error(`[AM68] KSPOT safety-net fault: ${e.message}`);
        }
        if (redeployed > 0) {
            ksBracketRejectTracker.set(tradeId, 0);
            await sendDiscordAlert(tenantId, {
                title: `🛡️ Safety Net Deployed: ${asset}`,
                description: `Position was live with NO resident conditionals. Redeployed ${redeployed} protective order(s).\n**TP:** $${tpPrice}\n**SL:** $${slPrice}`,
                color: 15844367,
            });
        } else {
            ksBracketRejectTracker.set(tradeId, rejectCount + 1);
            await sendDiscordAlert(tenantId, {
                title: `🚨 NAKED POSITION: ${asset}`,
                description: `Safety-net redeploy FAILED (${rejectCount + 1} consecutive). ${liveQty} ${ksProduct.base} unprotected. Manual intervention required.`,
                color: 15158332,
            });
        }
    }
}

/**
 * 🛡️ SCOPED CANCEL: Filters openOrders to only include orders that belong to the
 * specified trade. Prevents batch_cancel from nuking brackets that protect OTHER
 * trades for the same product — the root cause of "brackets cancelled milliseconds
 * after creation" when a second trade's tripwire/trail/close sweep fires.
 */
function getTradeScopedOrderIds(openOrders, tradeId) {
    const tradePrefixes = [
        `nx_oco_${tradeId}`,
        `nx_oco_retry_${tradeId}`,
        `nx_entry_${tradeId}`,
        `nx_close_${tradeId}`,
        `nx_wd_oco_`,           // Safety net (no trade ID in prefix, but time-filtered elsewhere)
        `nx_wd_tw_${tradeId}_`,
        `nx_wd_tr_${tradeId}_`,
        `nx_wd_tp_${tradeId}_`,
        `nx_wd_restore_${tradeId}_`,
        `nx_restore_${tradeId}_`,
        `nx_adj_${tradeId}_`
    ];
    return (openOrders || [])
        .filter(o => tradePrefixes.some(prefix => o.client_order_id?.startsWith(prefix)))
        .map(o => o.order_id);
}

export async function startWatchdog(tenantId) {
    await logAgentActivity(tenantId, "Watchdog", "N/A", "Watchdog worker started.", "WORKER_START");
    console.log(`[WATCHDOG-${tenantId}] Physical Exchange Janitor online. Sweeping orders...`);

    // PUSH AM35 — stagger first sweeps by (instanceHash % 30)s so multiple
    // instances booting together don't stampede the exchange APIs. Steady
    // intervals unchanged.
    const firstCleanup = setTimeout(() => {
        cleanupOldScanResults();
        cleanupOldAgentLogs();
    }, firstSweepDelayMs());
    registerTimer(`watchdog:${tenantId}`, firstCleanup);
    const cleanupTimer = setInterval(() => {
        cleanupOldScanResults();
        cleanupOldAgentLogs();
    }, 60 * 60 * 1000);
    registerTimer(`watchdog:${tenantId}`, cleanupTimer);

    const firstSweep = setTimeout(() => { sweepOpenTrades(tenantId).catch(e => console.error(`[WATCHDOG-${tenantId}] first sweep fault:`, e.message)); }, firstSweepDelayMs());
    registerTimer(`watchdog:${tenantId}`, firstSweep);
    const sweepTimer = setInterval(async () => {
        try {
            await sweepOpenTrades(tenantId);
        } catch (e) {
            console.error(`[WATCHDOG-${tenantId}] sweep fault:`, e.message);
        }
    }, 5000);
    registerTimer(`watchdog:${tenantId}`, sweepTimer);

    // AM58 7c — dead-man switch. Needs its OWN interval: the sweep is what goes
    // silent, so it cannot be the thing that detects its own silence. If no
    // successful sweep in 15min -> alert ONCE + in-process restart.
    const livenessTimer = setInterval(() => {
        const tick = watchdogLivenessTick(tenantId);
        if (!tick.alert) return;
        console.error(`[WATCHDOG-${tenantId}] liveness lost — no successful sweep in ${tick.mins} min. Restarting.`);
        sendDiscordAlert(tenantId, {
            title: `Watchdog liveness lost — ${tenantId}`,
            description: `No successful sweep in ${tick.mins} min; tripwire/trail unprotected. Attempting in-process restart.`,
            color: 15158332
        }).catch(() => { /* best-effort */ });
        // Restart: stop FIRST (else double-registered intervals), then start.
        try { stopWatchdog(tenantId); } catch (e) { /* best-effort */ }
        startWatchdog(tenantId).catch(e => console.error(`[WATCHDOG-${tenantId}] restart failed:`, e.message));
    }, 60 * 1000);
    registerTimer(`watchdog:${tenantId}`, livenessTimer);
}

// AM58 7c — pure liveness decision (exported for unit testing). Returns
// { alert: true, mins } exactly ONCE per outage; re-armed by markSweepSuccess.
export function watchdogLivenessTick(tenantId, nowMs = Date.now()) {
    const last = lastSuccessfulSweep[tenantId];
    if (last == null) return { alert: false, reason: 'no-baseline' };
    const silenceMs = nowMs - last;
    if (silenceMs > 15 * 60 * 1000 && !livenessAlerted[tenantId]) {
        livenessAlerted[tenantId] = true;
        return { alert: true, mins: Math.round(silenceMs / 60000) };
    }
    return { alert: false, silenceMs };
}

// AM58 7c — record a fault-free sweep and re-arm the dead-man alert.
export function markSweepSuccess(tenantId, nowMs = Date.now()) {
    lastSuccessfulSweep[tenantId] = nowMs;
    livenessAlerted[tenantId] = false;
}

// AM58 7a — test surface for the overlap guard.
export function isSweepInFlight(tenantId) { return inFlight.has(tenantId); }
export function __setSweepInFlight(tenantId, v) { if (v) inFlight.add(tenantId); else inFlight.delete(tenantId); }

// PUSH AM35 — teardown for lapsed tenants: clear janitor intervals.
export function stopWatchdog(tenantId) {
    stopWorkerTimers(`watchdog:${tenantId}`);
}

// AM58 7a — exported for the overlap-guard unit test. The guard returns before
// any I/O, so a test can drive it without a live Supabase client.
export async function sweepOpenTrades(tenantId) {
    // AM58 7a — overlap guard: if a sweep is already running for this tenant,
    // skip (log + return). Cleared in finally so a fault never wedges the guard.
    if (inFlight.has(tenantId)) {
        console.log(`[WATCHDOG-${tenantId}] sweep skipped, in flight`);
        return;
    }
    inFlight.add(tenantId);
    try {
        try {
            // 🟢 Per-sweep reset of tracking state
            deployedSafetyNets.clear();
            closingNow.clear();
            tripwireJustFired = false;

            await logAgentActivity(tenantId, "Watchdog", "N/A", "Sweeping open trades and orders.", "SWEEP_START");
            const { data: openTrades } = await supabase.from('trade_logs').select('*').eq('tenant_id', tenantId).is('exit_price', null);
            if (!openTrades || openTrades.length === 0) return;

            for (const openTrade of openTrades) {
                // 🟢 AM63 (Push 2) — route per open trade. Undefined/legacy rows
                // normalize to 'coinbase' inside the router; an unsupported venue
                // throws and is caught HERE, so one bad venue row can never kill the
                // sweep (per-trade isolation — the watchdog never dies over one row).
                try {
                    assertExchangeSupported(openTrade.exchange);
                } catch (e) {
                    console.warn(`[AM63] tenant ${tenantId} trade ${openTrade.id} on unsupported venue '${openTrade.exchange}' — sweep skipped for this trade`);
                    continue;
                }
                const asset = openTrade.symbol;

                // Fetch latest scan telemetry for this asset — provides the real
                // market regime (TREND/CHOP/ACCUMULATION/DISTRIBUTION) for close
                // snapshots and autopsies.
                let telemetry = {};
                try {
                    const { data: scanData } = await supabase.from('scan_results').select('telemetry').eq('asset', asset).order('created_at', { ascending: false }).limit(1);
                    if (scanData && scanData.length > 0) telemetry = scanData[0].telemetry || {};
                } catch (e) { /* non-fatal */ }
                
                const tradeAgeMs = Date.now() - new Date(openTrade.created_at || Date.now()).getTime();
                if (tradeAgeMs < 15000) {
                    await logAgentActivity(tenantId, "Watchdog", asset, `Trade ${openTrade.id} is pending exchange propagation (${Math.round(tradeAgeMs/1000)}s).`, "TRADE_PENDING");
                    console.log(`[WATCHDOG-${tenantId}] Trade ${openTrade.id} is pending exchange propagation (${Math.round(tradeAgeMs/1000)}s). Yielding...`);
                    continue; 
                }

                // Cleanup orphaned trades: if trade is > 60s old with no exchange confirmation, mark as failed
                // 🛡️ GUARD: Only clean up if trade was never-filled trades (no entry_price) or manually reopened ones
                // Trades with entry_price were successfully filled — skip cleanup, let LIVE monitoring handle them
                const wasManuallyReopened = openTrade.entry_price && !openTrade.exit_price && openTrade.exit_time !== null;
                if (tradeAgeMs > 60000 && openTrade.execution_mode === 'LIVE' && !openTrade.entry_price && !wasManuallyReopened) {
                    await logAgentActivity(tenantId, "Watchdog", asset, `Trade ${openTrade.id} has been pending for ${Math.round(tradeAgeMs/1000)}s without exchange confirmation. Cleaning up...`, "TRADE_CLEANUP");
                    console.log(`[WATCHDOG-${tenantId}] Trade ${openTrade.id} has been pending for ${Math.round(tradeAgeMs/1000)}s. Marking as failed.`);
                    const safeExitPrice = parseFloat(openTrade.entry_price) || 0;
                    if (safeExitPrice === 0) {
                        // Can't close a trade that never had a price — just log and skip
                        await logAgentActivity(tenantId, "Watchdog", asset, `Trade ${openTrade.id} has no entry_price. Cannot mark as failed.`, "TRADE_CLEANUP_SKIPPED");
                        continue;
                    }
                    await supabase.from('trade_logs').update({
                        exit_price: safeExitPrice,
                        pnl: 0,
                        exit_time: new Date().toISOString(),
                        reason: 'ORDER_FAILED'
                    }).eq('id', openTrade.id);
                    continue;
                }

                let coinbaseProduct = asset.toUpperCase().trim();
                if (!coinbaseProduct.includes('-')) coinbaseProduct = coinbaseProduct.replace('PERP', '-PERP'); 

                // 🟢 AM63 (Push 4) — KRAKEN (Bitnomial) lane: price from the VENUE
                // mark, never a Coinbase ticker/candle. One getMarketStats call
                // serves the whole sweep (>=15s cache). A null payload OR a MISSING
                // ROW for the resolved product is the SAME loud failure — skip this
                // trade + CONTINUE (catch-and-continue). A silent Coinbase substitute
                // would misprice a KRX id at USD spot.
                const isKrakenTrade = String(openTrade.exchange || '').toLowerCase() === 'kraken';
                // 🟢 AM63 (Push 5) — KRAKEN FUTURES (apiv3) lane: price from the VENUE
                // mark (getKrakenTickers), never a Coinbase ticker/candle. A null
                // payload OR a MISSING ROW is the SAME loud failure — skip + CONTINUE.
                const isKrakenFuturesTrade = String(openTrade.exchange || '').toLowerCase() === 'krakenfutures'
                    || String(asset).toUpperCase().includes('-PERP-KRF');
                // 🟢 AM68 — KRAKEN SPOT (+ margin) lane: price from the venue last
                // (getKrakenSpotTickers), never a Coinbase ticker. Same loud-skip rule.
                const isKrakenSpotTrade = String(openTrade.exchange || '').toLowerCase() === 'krakenspot'
                    || String(asset).toUpperCase().includes('-SPOT-KRS');
                let currentPrice = null;
                let krakenAsset = null;
                let krakenFuturesAsset = null;
                let krakenSpotAsset = null;

                if (isKrakenFuturesTrade) {
                    const product = await resolveKrakenFuturesProduct(asset);
                    if (product && !product.error) {
                        const tickers = await getKrakenTickers({ symbols: [product.nativeSymbol] });
                        const row = tickers ? tickers[product.nativeSymbol] : null;
                        const mark = row ? (row.markPrice ?? row.last) : null;
                        const markPrice = parseFloat(mark);
                        if (row && Number.isFinite(markPrice) && markPrice > 0) {
                            currentPrice = markPrice;
                            krakenFuturesAsset = product;
                        }
                    }
                    if (!currentPrice) {
                        console.warn(`[AM63] krakenfutures stats unavailable for ${asset} (trade ${openTrade.id}) — skipping pricing this sweep.`);
                        await logAgentActivity(tenantId, "Watchdog", asset, `[AM63] krakenfutures stats unavailable — skipped pricing for trade ${openTrade.id}.`, "KRF_STATS_UNAVAILABLE");
                        continue;
                    }
                } else if (isKrakenTrade) {
                    const product = await resolveKrakenProduct(asset);
                    if (product && !product.error) {
                        const stats = await getMarketStats({ productIds: [product.productId] });
                        const row = stats ? stats[product.productId] : null;
                        const mark = row ? (row.mark_price ?? row.last_price) : null;
                        const markPrice = parseFloat(mark);
                        if (row && Number.isFinite(markPrice) && markPrice > 0) {
                            currentPrice = markPrice;
                            krakenAsset = product;
                        }
                    }
                    if (!currentPrice) {
                        console.warn(`[AM63] kraken stats unavailable for ${asset} (trade ${openTrade.id}) — skipping pricing this sweep.`);
                        await logAgentActivity(tenantId, "Watchdog", asset, `[AM63] kraken stats unavailable — skipped pricing for trade ${openTrade.id}.`, "KRAKEN_STATS_UNAVAILABLE");
                        continue;
                    }
                } else if (isKrakenSpotTrade) {
                    const product = await resolveKrakenSpotProduct(asset);
                    if (product && !product.error) {
                        const tickers = await getKrakenSpotTickers({ symbols: [product.nativeSymbol] });
                        const row = tickers ? tickers[product.nativeSymbol] : null;
                        const last = row ? parseFloat(row.last) : NaN;
                        if (row && Number.isFinite(last) && last > 0) {
                            currentPrice = last;
                            krakenSpotAsset = product;
                        }
                    }
                    if (!currentPrice) {
                        console.warn(`[AM68] krakenspot ticker unavailable for ${asset} (trade ${openTrade.id}) — skipping pricing this sweep.`);
                        await logAgentActivity(tenantId, "Watchdog", asset, `[AM68] krakenspot ticker unavailable — skipped pricing for trade ${openTrade.id}.`, "KSPOT_STATS_UNAVAILABLE");
                        continue;
                    }
                } else {
                    // 🟢 PUBLIC TICKER: unauthenticated public market endpoint (mirrors
                    // lib/candles.js). AM58 7b: api.exchange.coinbase.com is geo-blocked.
                    const spotSymbol = getSpotSymbol(asset);
                    const tickerResp = await fetch(`https://api.coinbase.com/api/v3/brokerage/market/products/${spotSymbol}/ticker`, { signal: AbortSignal.timeout(10000) });
                    
                    let tickerData;
                    try {
                        tickerData = await tickerResp.json();
                    } catch (jsonErr) {
                        console.error(`[WATCHDOG API FAULT] Coinbase returned non-JSON data for ${asset}. Skipping tick...`);
                        continue; 
                    }
                    
                    // Public market ticker exposes best_bid/best_ask (not bid/ask).
                    currentPrice = parseFloat(tickerData.price || tickerData.best_bid || tickerData.best_ask);
                    
                    if (!currentPrice || isNaN(currentPrice)) {
                        continue;
                    }
                }

                // 🟢 AM63/AM68 — venue tick/multiplier. HOISTED above the venue managers:
                // the KRF dispatch below reads multiplier/tickSize, and the previous
                // declaration sat AFTER it (a latent TDZ ReferenceError on any KRF LIVE
                // sweep). getAssetMetrics is pure — hoisting is a correctness fix.
                const { multiplier, tickSize } = getAssetMetrics(
                    coinbaseProduct,
                    isKrakenTrade ? krakenAsset : null,
                    isKrakenFuturesTrade ? krakenFuturesAsset : null
                );

                // ═══════════════════════════════════════════════════════════════
                // 🟢 AM63 (Push 7) — THE KRF LIVE MANAGER.
                // ═══════════════════════════════════════════════════════════════
                // Handles LIVE krakenfutures trades END-TO-END and continues — the
                // Coinbase LIVE block below is hardwired to cfm/positions +
                // batch_cancel + trigger_bracket_gtc and must never fire for a KRF
                // trade (a KRF-only tenant has no COINBASE vault row; the lazy key
                // fetch would `continue` and leave the position unmanaged).
                // Doctrine: the protective exits are venue-RESIDENT reduce-only
                // conditionals — the watchdog CANCELS + REPLACES them (never
                // paper-computes closes), refreshes the dead-man each sweep, and
                // stamps native fills via /fills forensics.
                if (isKrakenFuturesTrade && openTrade.execution_mode === 'LIVE') {
                    // 🟢 AM65 — FIX-mode dispatch: when KRF_PRIVATE_TRANSPORT=fix,
                    // the FIX manager (session liveness + ER-ledger position state)
                    // replaces the REST manager entirely.
                    if (String(process.env.KRF_PRIVATE_TRANSPORT || 'rest').toLowerCase() === 'fix') {
                        await manageKrakenFuturesFixTrade(openTrade, asset, currentPrice, krakenFuturesAsset, tickSize, multiplier);
                        continue;
                    }
                    await manageKrakenFuturesLiveTrade(openTrade, asset, currentPrice, krakenFuturesAsset, tickSize, multiplier);
                    continue;
                }

                // 🟢 AM68 — THE KRAKEN SPOT (+ margin) LIVE MANAGER. Same doctrine:
                // venue-RESIDENT reduce-only conditionals (take-profit / stop-loss),
                // cancel+replace per sweep, native-fill forensics via QueryOrders.
                if (isKrakenSpotTrade && openTrade.execution_mode === 'LIVE') {
                    await manageKrakenSpotLiveTrade(openTrade, asset, currentPrice, krakenSpotAsset);
                    continue;
                }

                if (!openTrade.entry_price || openTrade.entry_price === 0) {
                    if (openTrade.execution_mode === 'LIVE') {
                     await logAgentActivity(tenantId, "Watchdog", asset, `Missing entry price for trade ${openTrade.id}. Attempting to self-heal.`, "SELF_HEAL_START");
                     console.log(`[WATCHDOG] Missing entry price detected for trade ${openTrade.id}. Attempting to self-heal...`);
                     const fillPath = `/api/v3/brokerage/orders/historical/batch?order_status=FILLED&product_id=${coinbaseProduct}`;
                     try {
                         const { retrieveAPIKey } = await import('../lib/secrets-manager.js');
                         const healSecrets = await retrieveAPIKey(supabase, tenantId, 'COINBASE');
                         if (healSecrets.apiKey && healSecrets.apiSecret) {
                             const fillResp = await cbRequest({ token: `${generateCoinbaseToken('GET', fillPath, healSecrets.apiKey, healSecrets.apiSecret)}`, method: 'GET', path: `${fillPath}` });
                             if (fillResp.ok) {
                                 const fillData = await fillResp.json();
                                 const entryOrder = fillData.orders?.find(o => o.client_order_id === `nx_entry_${openTrade.id}`);
                                 if (entryOrder && entryOrder.average_filled_price) {
                                     const trueEntryPrice = parseFloat(entryOrder.average_filled_price);
                                     await supabase.from('trade_logs').update({ entry_price: trueEntryPrice }).eq('id', openTrade.id);
                                     openTrade.entry_price = trueEntryPrice;
                                     await logAgentActivity(tenantId, "Watchdog", asset, `Successfully healed entry price for trade ${openTrade.id} to $${trueEntryPrice}`, "SELF_HEAL_SUCCESS");
                                     console.log(`[WATCHDOG] Successfully healed entry price for trade ${openTrade.id} to $${trueEntryPrice}`);
                                 }
                             }
                         }
                     } catch(e) { console.error("[WATCHDOG SELF-HEAL FAULT]", e.message); }
                    } else {
                     await logAgentActivity(tenantId, "Watchdog", asset, `Missing entry price for trade ${openTrade.id}. No tenant keys available for self-heal.`, "SELF_SKIP");
                     console.log(`[WATCHDOG] Missing entry price for trade ${openTrade.id}. Skipping self-heal (PAPER trade or no keys).`);
                    }
                     
                     if (!openTrade.entry_price || openTrade.entry_price === 0) continue; 
                }

                let activePosition = null;
                let openOrders = [];
                
                if (openTrade.execution_mode === 'LIVE') {
                    // 🔒 LAZY KEY FETCH: Only retrieve tenant keys when processing a LIVE trade
                    let tenantLiveKeys = null;
                    try {
                        const { retrieveAPIKey } = await import('../lib/secrets-manager.js');
                        const secrets = await retrieveAPIKey(supabase, tenantId, 'COINBASE');
                        if (secrets.apiKey && secrets.apiSecret) {
                            tenantLiveKeys = secrets;
                        } else {
                            throw new Error('Empty keys returned');
                        }
                    } catch (e) {
                        const lastWarn = keyFetchCooldown[tenantId] || 0;
                        if (Date.now() - lastWarn > 300000) {
                            console.warn(`[WATCHDOG-${tenantId}] Cannot retrieve tenant API keys: ${e.message}. LIVE operations disabled. Next warning in 5 min.`);
                            keyFetchCooldown[tenantId] = Date.now();
                        }
                        continue;
                    }

                    const liveApiKey = tenantLiveKeys.apiKey;
                    const liveApiSecret = tenantLiveKeys.apiSecret;

                    const posPath = '/api/v3/brokerage/cfm/positions';
                    const orderPath = `/api/v3/brokerage/orders/historical/batch?order_status=OPEN&product_id=${coinbaseProduct}`;
                    
                    const [posResp, orderResp] = await Promise.all([
                        cbRequest({ token: `${generateCoinbaseToken('GET', posPath, liveApiKey, liveApiSecret)}`, method: 'GET', path: `${posPath}`, timeoutMs: 10000 }),
                        cbRequest({ token: `${generateCoinbaseToken('GET', orderPath, liveApiKey, liveApiSecret)}`, method: 'GET', path: `${orderPath}`, timeoutMs: 10000 })
                    ]);

                    if (posResp.ok) {
                        const posData = await posResp.json();
                        activePosition = posData.positions?.find(p => p.product_id === coinbaseProduct && Math.abs(parseFloat(p.number_of_contracts)) > 0);
                    }
                    if (orderResp.ok) {
                        const orderData = await orderResp.json();
                        openOrders = orderData.orders || [];
                    }

                    let entryClientId = `nx_entry_${openTrade.id}`;
                    let ocoClientId = `nx_oco_${openTrade.id}`;

                    let entryOrderExists = openOrders.some(o => 
                        o.client_order_id === entryClientId || 
                        (o.side.toUpperCase() === openTrade.side.toUpperCase() && Math.abs(parseFloat(o.order_configuration?.limit_limit_gtc?.limit_price || 0) - parseFloat(openTrade.entry_price)) < (tickSize * 2))
                    );

                    if (activePosition && entryOrderExists) {
                        const activeQty = Math.abs(parseFloat(activePosition.number_of_contracts));
                        const expectedQty = Math.abs(parseFloat(openTrade.qty) || 0);
                        // 🟢 LIVE TRADE CONFIRMED: First time we detect an active position on exchange
                        if (!heartbeatTracker[`${openTrade.id}_confirmed`]) {
                            heartbeatTracker[`${openTrade.id}_confirmed`] = true;
                            await sendDiscordAlert(tenantId, {
                                title: `🟢 LIVE Trade Confirmed: ${asset}`,
                                description: `**Position Size:** ${activeQty} contracts\n**Entry:** $${openTrade.entry_price || 'awaiting fill'}\n**Trade ID:** ${openTrade.id}`,
                                color: 5763719
                            });
                            await logAgentActivity(tenantId, "Watchdog", asset, `LIVE trade ${openTrade.id} confirmed on exchange with ${activeQty} contracts.`, "LIVE_TRADE_CONFIRMED");
                        }

                        if (activeQty < expectedQty) {
                            const targetOrder = openOrders.find(o => o.client_order_id === entryClientId || (o.side.toUpperCase() === openTrade.side.toUpperCase() && Math.abs(parseFloat(o.order_configuration?.limit_limit_gtc?.limit_price || 0) - parseFloat(openTrade.entry_price)) < (tickSize * 2)));
                            if (targetOrder) {
                                const cancelPath = '/api/v3/brokerage/orders/batch_cancel';
                                await cbRequest({ token: `${generateCoinbaseToken('POST', cancelPath, liveApiKey, liveApiSecret)}`, method: 'POST', path: `${cancelPath}`, body: { order_ids: [targetOrder.order_id] } });
                            }
                            const updatedReason = `${openTrade.reason || ''}\n\n[PARTIAL FILL]: Market moved. Remaining ${expectedQty - activeQty} contracts canceled.`;
                            await supabase.from('trade_logs').update({ qty: activeQty, reason: updatedReason }).eq('id', openTrade.id);
                            openTrade.qty = activeQty;
                            entryOrderExists = false;
                        }
                    }

                    if (activePosition && openTrade.entry_price) {
                        // 🟢 ID-FIRST RESOLUTION: prefer the live (is_active) config row
                        // so an inactive legacy duplicate can never shadow the real one.
                        const { data: configRows } = await supabase.from('strategy_config').select('*').eq('tenant_id', tenantId).ilike('strategy', openTrade.strategy_id).eq('asset', asset).order('is_active', { ascending: false }).limit(1);
                        const configData = configRows?.[0] || null;
                        const params = configData?.parameters || {};
                        
                        const leverage = parseFloat(openTrade.leverage || 1);
                        const rawPriceMove = openTrade.side === 'BUY' 
                            ? (currentPrice - openTrade.entry_price) / openTrade.entry_price 
                            : (openTrade.entry_price - currentPrice) / openTrade.entry_price;
                        
                        const pnlPercent = rawPriceMove * leverage;
                            
                        // Tripwire/trailing values are always decimal fractions (e.g. 0.005 = 0.5%).
                        // No conversion/normalization — the stored value is used as-is.
                        //
                        // 🟢 PUSH AM53 — LOCK AT ENTRY: prefer the entry-time snapshot
                        // (trade_logs.params_context.entry_*) so a config edit or a regime
                        // change mid-trade can NOT retune an open position. Fall back to the
                        // live config for pre-AM53 trades that have no snapshot.
                        const entryCtx = (openTrade.params_context && typeof openTrade.params_context === 'object') ? openTrade.params_context : {};
                        const tripwire = parseFloat(entryCtx.entry_tripwire ?? params.tripwire_percent ?? 0);
                        const trailStep = parseFloat(entryCtx.entry_trail_step ?? params.trail_step_percent ?? 0);
                        const trailActivation = parseFloat(entryCtx.entry_trail_activation ?? params.trail_activation_percent ?? params.tripwire_percent ?? 0);

                        const now = Date.now();
                        if (!heartbeatTracker[openTrade.id] || now - heartbeatTracker[openTrade.id] >= 60000) {
                            await logAgentActivity(tenantId, "Watchdog", asset, `Heartbeat: Live ROE: ${(pnlPercent * 100).toFixed(2)}% | Tripwire: ${(tripwire * 100).toFixed(2)}%.`, "HEARTBEAT");
                            console.log(`[WATCHDOG RADAR] Asset: ${asset} | Live ROE: ${(pnlPercent * 100).toFixed(2)}% | Tripwire: ${(tripwire * 100).toFixed(2)}%`);
                            heartbeatTracker[openTrade.id] = now;
                        }

                        if (tripwire > 0 && pnlPercent >= tripwire && !openTrade.reason?.includes('[TRIPWIRE_ACTIVATED]')) {
                            // 🛡️ GUARD: Skip tripwire if the agent recently adjusted TP/SL to avoid race condition
                            const recentAdjust = openTrade.reason?.includes('[ADJUST_TP_SL]');
                            const recentlyUpdated = openTrade.updated_at && (Date.now() - new Date(openTrade.updated_at).getTime()) < 60000;
                            if (recentAdjust || recentlyUpdated) {
                                await logAgentActivity(tenantId, "Watchdog", asset, `Tripwire skipped for ${asset} — ADJUST_TP_SL was recently applied. Letting agent-managed brackets stand.`, "TRIPWIRE_SKIPPED");
                                console.log(`[WATCHDOG] Tripwire skipped for ${asset} — recent ADJUST_TP_SL detected.`);
                            } else {
                            await logAgentActivity(tenantId, "Watchdog", asset, `Tripwire hit! Profit at ${(pnlPercent*100).toFixed(2)}%. Securing capital.`, "TRIPWIRE_HIT");
                            console.log(`[WATCHDOG] Tripwire hit for ${asset} at ${(pnlPercent*100).toFixed(2)}% profit. Securing capital...`);
                            
                            const breakEvenSL = openTrade.side === 'BUY' ? openTrade.entry_price * 1.001 : openTrade.entry_price * 0.999;
                            const safeBreakEvenSL = parseFloat((Math.round(breakEvenSL / tickSize) * tickSize).toFixed(4));
                            
                            if (openOrders.length > 0) {
                                const scopedOrderIds = getTradeScopedOrderIds(openOrders, openTrade.id);
                                if (scopedOrderIds.length > 0) {
                                    const cancelPath = '/api/v3/brokerage/orders/batch_cancel';
                                    console.log(`[TRIPWIRE SCOPED CANCEL] Cancelling ${scopedOrderIds.length} trade-specific orders for trade ${openTrade.id} (filtered from ${openOrders.length} total open)`);
                                    await cbRequest({ token: `${generateCoinbaseToken('POST', cancelPath, liveApiKey, liveApiSecret)}`, method: 'POST', path: `${cancelPath}`, body: { order_ids: scopedOrderIds } });
                                }
                                openOrders = []; 
                            }

                            // 🛡️ PHASE I: INLINE bracket replacement — eliminates the 20-80s naked
                            // window that used to exist between cancelling the old bracket and the
                            // separate Safety Net Deployment path picking it up next sweep.
                            // Tenant could have manually adjusted contracts; re-read cfm/positions
                            // for the true size right before posting the new bracket.
                            let tripwireQty = Math.abs(parseFloat(activePosition.number_of_contracts));
                            try {
                                const liveQtyPath = '/api/v3/brokerage/cfm/positions';
                                const liveQtyResp = await cbRequest({ token: `${generateCoinbaseToken('GET', liveQtyPath, liveApiKey, liveApiSecret)}`, method: 'GET', path: `${liveQtyPath}` });
                                if (liveQtyResp.ok) {
                                    const liveQtyData = await liveQtyResp.json();
                                    const livePos = liveQtyData.positions?.find(p => p.product_id === coinbaseProduct);
                                    if (livePos) tripwireQty = Math.abs(parseFloat(livePos.number_of_contracts)) || tripwireQty;
                                }
                            } catch (e) { console.error('[TRIPWIRE QTY RECONCILE] Failed:', e.message); }

                            const tripwireClosingSide = openTrade.side === 'BUY' ? 'SELL' : 'BUY';
                            const tripwireTpStr = openTrade.tp_price ? (Math.round(parseFloat(openTrade.tp_price) / tickSize) * tickSize).toFixed(4) : null;
                            const tripwireSlStr = safeBreakEvenSL.toFixed(4);

                            let tripwireBracketDeployed = false;

                            if (tripwireQty > 0 && tripwireTpStr) {
                                const tripwirePath = '/api/v3/brokerage/orders';
                                const tripwirePayload = {
                                    client_order_id: `nx_wd_tw_${openTrade.id}_${Date.now()}`,
                                    product_id: coinbaseProduct,
                                    side: tripwireClosingSide,
                                    order_configuration: { trigger_bracket_gtc: { limit_price: tripwireTpStr, stop_trigger_price: tripwireSlStr, base_size: tripwireQty.toString() } }
                                };
                                try {
                                    const twResp = await cbRequest({ token: `${generateCoinbaseToken('POST', tripwirePath, liveApiKey, liveApiSecret)}`, method: 'POST', path: `${tripwirePath}`, body: tripwirePayload });
                                    const twResult = await twResp.json();
                                    if (!twResp.ok || twResult.success === false) {
                                        const twErr = twResult.error_response?.preview_failure_reason || twResult.error_response?.error || JSON.stringify(twResult);
                                        console.error(`[TRIPWIRE BRACKET REJECT]:`, twErr);
                                        await sendDiscordAlert(tenantId, { title: `🚨 Tripwire Bracket Failed: ${asset}`, description: `SL cancelled but new BE bracket REJECTED: ${twErr}. **${tripwireQty} contracts unprotected.** Attempted trigger $${tripwireSlStr}, current price $${currentPrice}, tick ${tickSize}. Preserving old SL ($${openTrade.sl_price}). Safety Net will retry.`, color: 15158332 });
                                    } else {
                                        console.log(`[TRIPWIRE BRACKET] BE bracket deployed inline: TP ${tripwireTpStr} / SL ${tripwireSlStr} on ${tripwireQty} contracts.`);
                                        tripwireBracketDeployed = true;
                                        // Store oco_order_id for EXIT FORENSICS direct lookup
                                        const twOcoOrderId = twResult.success_response?.order_id || twResult.order_id || null;
                                        if (twOcoOrderId && openTrade.id) {
                                            try {
                                                await supabase.from('trade_logs').update({ oco_order_id: twOcoOrderId }).eq('id', openTrade.id);
                                                console.log(`[TRIPWIRE BRACKET] Stored oco_order_id=${twOcoOrderId} on trade_log id=${openTrade.id}`);
                                            } catch (trackErr) {
                                                console.error('[TRIPWIRE BRACKET] Failed to store oco_order_id:', trackErr.message);
                                            }
                                        }
                                    }
                                } catch (twEx) {
                                    console.error('[TRIPWIRE BRACKET FATAL]:', twEx.message);
                                    await sendDiscordAlert(tenantId, { title: `🚨 Tripwire Bracket Exception: ${asset}`, description: `${twEx.message}. **${tripwireQty} contracts unprotected.** Preserving old SL ($${openTrade.sl_price}). Safety Net will retry.`, color: 15158332 });
                                }
                            } else if (!tripwireTpStr) {
                                console.warn(`[TRIPWIRE] No stored TP for trade ${openTrade.id} — cannot deploy BE bracket inline. Safety Net will redeploy with SL only on next sweep.`);
                            }

                            // 🛡️ Only update the DB SL when the bracket was actually deployed.
                            // If Coinbase rejected the bracket (STOP_TRIGGER_PRICE_OUT_OF_BOUNDS etc),
                            // keep the old SL so the Safety Net can deploy a valid bracket.
                            if (tripwireBracketDeployed) {
                                const updatedReason = `${openTrade.reason || ''}\n\n[TRIPWIRE_ACTIVATED]: Profit reached ${(pnlPercent*100).toFixed(2)}%. SL moved to Break-Even.`;
                                await supabase.from('trade_logs').update({ sl_price: safeBreakEvenSL, reason: updatedReason }).eq('id', openTrade.id);
                                openTrade.sl_price = safeBreakEvenSL;
                                openTrade.reason = updatedReason;
                            } else {
                                // Log the tripwire activation without changing the SL
                                const updatedReason = `${openTrade.reason || ''}\n\n[TRIPWIRE_ACTIVATED]: Profit reached ${(pnlPercent*100).toFixed(2)}%. Bracket deployment failed — old SL ($${openTrade.sl_price}) preserved.`;
                                await supabase.from('trade_logs').update({ reason: updatedReason }).eq('id', openTrade.id);
                                openTrade.reason = updatedReason;
                            }

                            // 📊 CHART: Tripwire activated — send chart with new break-even SL
                            const tripwireChartUrl = await buildWatchdogChart(asset, currentPrice, liveApiKey, liveApiSecret, openTrade, null, safeBreakEvenSL);
                            await sendDiscordAlert(tenantId, {
                                title: `🛡️ Tripwire Activated: ${asset}`,
                                description: `**Action:** SL moved to Break-Even at $${safeBreakEvenSL}\n**Profit at Trigger:** ${(pnlPercent*100).toFixed(2)}%`,
                                color: 10181046,
                                imageUrl: tripwireChartUrl
                            });

                            await pingHermes({
                                tenant_id: tenantId,
                                asset: asset, 
                                mode: "TRIPWIRE_HIT",
                                message: `TRIPWIRE HIT! Trade is currently at ${(pnlPercent*100).toFixed(2)}% profit. Stop Loss has been automatically moved to break-even to secure capital. Review the live tape and Macro levels. Output action "HOLD" if the trend is still explosive, or "CLOSE" to secure profit now.`,
                                openTrade: openTrade,
                                strategy_id: openTrade.strategy_id,
                                macro_tf: params.macro_tf || 'ONE_HOUR',
                                // 🟢 TF CANON (Phase 0.11): 5M default — matches sniper canon
                                trigger_tf: params.trigger_tf || 'FIVE_MINUTE',
                                previous_thesis: configData?.active_thesis,
                                // 🟢 AM62 — GATE HONESTY: this wake carries the distinct
                                // forced-risk-close authorization. The stop already did its
                                // job (BE secured); a CLOSE here is a RISK action, so it is
                                // exempt from the agent_open_trade_close agent-management
                                // gate. The settings panel acknowledges this authorization.
                                forced_risk_close: true,
                                authorization: 'TRIPWIRE_RISK_CLOSE'
                            });

                            // 🟢 Set flag so trailing SL skips this sweep — it'll fire naturally on the next cycle
                            // This prevents the trailing SL from overriding break-even before the tripwire settles.
                            tripwireJustFired = true;
                            }
                            }

                        // 🟢 Skip trailing SL on the same sweep where tripwire just fired to avoid
                        // overriding the break-even price. The trailing SL will fire naturally on
                        // the next sweep cycle with the correct SL from the tripwire.
                        if (tripwireJustFired) {
                            console.log(`[WATCHDOG] Trailing SL skipped for ${asset} — tripwire just fired this sweep. Will evaluate next cycle.`);
                        } else if (trailStep > 0 && trailActivation > 0 && pnlPercent >= trailActivation) {
                            const assetTrailStep = trailStep / leverage; 
                            const dynamicSL = openTrade.side === 'BUY' ? currentPrice * (1 - assetTrailStep) : currentPrice * (1 + assetTrailStep);
                            const rawDynamicSL = parseFloat((Math.round(dynamicSL / tickSize) * tickSize).toFixed(4));
                            // 🛡️ Exchange band clamp: stop triggers outside Coinbase's accepted band
                            // around the current price are rejected (PREVIEW_STOP_TRIGGER_PRICE_OUT_OF_
                            // BOUNDS), and the old bracket was already cancelled → naked position.
                            const clampedDynamicSL = openTrade.side === 'BUY'
                                ? Math.min(rawDynamicSL, currentPrice * 0.995)
                                : Math.max(rawDynamicSL, currentPrice * 1.005);
                            const safeDynamicSL = parseFloat((Math.round(clampedDynamicSL / tickSize) * tickSize).toFixed(4));
                            
                            let shouldMoveSL = false;
                            if (openTrade.side === 'BUY' && safeDynamicSL > openTrade.sl_price) shouldMoveSL = true;
                            if (openTrade.side === 'SELL' && safeDynamicSL < openTrade.sl_price && openTrade.sl_price !== 0) shouldMoveSL = true;
                            
                            const diff = Math.abs(safeDynamicSL - openTrade.sl_price);
                            if (shouldMoveSL && diff > (tickSize * 10)) {
                                await logAgentActivity(tenantId, "Watchdog", asset, `Trailing SL triggered. Moving SL to $${safeDynamicSL}.`, "TRAILING_SL_MOVE");
                                console.log(`[WATCHDOG] Trailing SL triggered for ${asset}. Moving SL up to $${safeDynamicSL}`);

                                if (openOrders.length > 0) {
                                    const scopedOrderIds = getTradeScopedOrderIds(openOrders, openTrade.id);
                                    if (scopedOrderIds.length > 0) {
                                        const cancelPath = '/api/v3/brokerage/orders/batch_cancel';
                                        console.log(`[TRAIL SCOPED CANCEL] Cancelling ${scopedOrderIds.length} trade-specific orders for trade ${openTrade.id} (filtered from ${openOrders.length} total open)`);
                                        await cbRequest({ token: `${generateCoinbaseToken('POST', cancelPath, liveApiKey, liveApiSecret)}`, method: 'POST', path: `${cancelPath}`, body: { order_ids: scopedOrderIds } });
                                    }
                                    openOrders = []; 
                                }

                                // 🛡️ PHASE I: INLINE bracket replacement for trailing SL.
                                // Reconcile qty against cfm/positions first (tenant may have added/removed contracts).
                                let trailQty = Math.abs(parseFloat(activePosition.number_of_contracts));
                                try {
                                    const tQtyPath = '/api/v3/brokerage/cfm/positions';
                                    const tQtyResp = await cbRequest({ token: `${generateCoinbaseToken('GET', tQtyPath, liveApiKey, liveApiSecret)}`, method: 'GET', path: `${tQtyPath}` });
                                    if (tQtyResp.ok) {
                                        const tQtyData = await tQtyResp.json();
                                        const livePos = tQtyData.positions?.find(p => p.product_id === coinbaseProduct);
                                        if (livePos) trailQty = Math.abs(parseFloat(livePos.number_of_contracts)) || trailQty;
                                    }
                                } catch (e) { console.error('[TRAIL QTY RECONCILE] Failed:', e.message); }

                                const trailClosingSide = openTrade.side === 'BUY' ? 'SELL' : 'BUY';
                                const trailTpStr = openTrade.tp_price ? (Math.round(parseFloat(openTrade.tp_price) / tickSize) * tickSize).toFixed(4) : null;
                                const trailSlStr = safeDynamicSL.toFixed(4);

                                if (trailQty > 0 && trailTpStr) {
                                    let trailBracketDeployed = false;
                                    const trailPath = '/api/v3/brokerage/orders';
                                    const trailPayload = {
                                        client_order_id: `nx_wd_tr_${openTrade.id}_${Date.now()}`,
                                        product_id: coinbaseProduct,
                                        side: trailClosingSide,
                                        order_configuration: { trigger_bracket_gtc: { limit_price: trailTpStr, stop_trigger_price: trailSlStr, base_size: trailQty.toString() } }
                                    };
                                    try {
                                        const trResp = await cbRequest({ token: `${generateCoinbaseToken('POST', trailPath, liveApiKey, liveApiSecret)}`, method: 'POST', path: `${trailPath}`, body: trailPayload });
                                        const trResult = await trResp.json();
                                        if (!trResp.ok || trResult.success === false) {
                                            const trErr = trResult.error_response?.preview_failure_reason || trResult.error_response?.error || JSON.stringify(trResult);
                                            console.error(`[TRAIL BRACKET REJECT]:`, trErr);
                                            await sendDiscordAlert(tenantId, { title: `🚨 Trailing SL Bracket Failed: ${asset}`, description: `Old bracket cancelled but new trailing SL REJECTED: ${trErr}. **${trailQty} contracts unprotected.** Attempted trigger $${trailSlStr}, current price $${currentPrice}, tick ${tickSize}. Preserving old SL ($${openTrade.sl_price}). Safety Net will retry.`, color: 15158332 });
                                        } else {
                                            console.log(`[TRAIL BRACKET] Trailing bracket deployed inline: TP ${trailTpStr} / SL ${trailSlStr} on ${trailQty} contracts.`);
                                            trailBracketDeployed = true;
                                            // Store oco_order_id for EXIT FORENSICS direct lookup
                                            const trailOcoOrderId = trResult.success_response?.order_id || trResult.order_id || null;
                                            if (trailOcoOrderId && openTrade.id) {
                                                try {
                                                    await supabase.from('trade_logs').update({ oco_order_id: trailOcoOrderId }).eq('id', openTrade.id);
                                                    console.log(`[TRAIL BRACKET] Stored oco_order_id=${trailOcoOrderId} on trade_log id=${openTrade.id}`);
                                                } catch (trackErr) {
                                                    console.error('[TRAIL BRACKET] Failed to store oco_order_id:', trackErr.message);
                                                }
                                            }
                                        }
                                    } catch (trEx) {
                                        console.error('[TRAIL BRACKET FATAL]:', trEx.message);
                                    }

                                    // 🛡️ Only update DB sl_price when bracket actually deployed.
                                    // If Coinbase rejected (STOP_TRIGGER_PRICE_OUT_OF_BOUNDS), keep old SL.
                                    if (trailBracketDeployed) {
                                        await supabase.from('trade_logs').update({ sl_price: safeDynamicSL }).eq('id', openTrade.id);
                                        openTrade.sl_price = safeDynamicSL;

                                        // 📊 CHART: Trailing SL moved — send chart with new SL
                                        const trailChartUrl = await buildWatchdogChart(asset, currentPrice, liveApiKey, liveApiSecret, openTrade, null, safeDynamicSL);
                                        await sendDiscordAlert(tenantId, {
                                            title: `🎯 Trailing SL Updated: ${asset}`,
                                            description: `**New SL:** $${safeDynamicSL}\n**Direction:** ${openTrade.side === 'BUY' ? 'Up' : 'Down'}`,
                                            color: 10181046,
                                            imageUrl: trailChartUrl
                                        });
                                    }
                                }
                                }
                    }
                        }

                    // 🟢 FALLBACK: Log that LIVE trade exists in DB even if no exchange position found
                    if (!activePosition) {
                        const now = Date.now();
                        if (!heartbeatTracker[openTrade.id + '_monitor'] || now - heartbeatTracker[openTrade.id + '_monitor'] >= 120000) {
                            await logAgentActivity(tenantId, "Watchdog", asset, `Monitoring LIVE trade ${openTrade.id} — no active position on exchange yet.`, "INFO");
                            heartbeatTracker[openTrade.id + '_monitor'] = now;
                        }
                    }

                    if (!activePosition && entryOrderExists) {
                        const minutesOpen = (Date.now() - new Date(openTrade.created_at || Date.now()).getTime()) / 60000;
                        let totalAllowedMinutes = 15; 
                        const initialMatch = openTrade.reason?.match(/Fill:\s*(\d+)m/i);
                        if (initialMatch) totalAllowedMinutes = parseInt(initialMatch[1]);

                        if (minutesOpen > totalAllowedMinutes && !openTrade.reason?.includes('[HERMES_NOTIFIED]')) {
                            await logAgentActivity(tenantId, "Watchdog", asset, `Stale limit order for ${asset} detected (${Math.round(minutesOpen)}m unfilled). Waking Hermes Agent for review.`, "STALE_ORDER_DETECTED");
                            console.log(`[WATCHDOG] Stale limit detected on ${asset}. Waking Hermes Agent...`);
                            await pingHermes({
                                tenant_id: tenantId,
                                asset: asset, mode: "PENDING_REVIEW",
                                message: `Your limit order for ${asset} at $${openTrade.entry_price} has sat unfilled for ${Math.round(minutesOpen)}m. Current price is $${currentPrice}. Use get_market_state to evaluate if you should hold, adjust, or cancel.`
                            });
                            await supabase.from('trade_logs').update({ reason: `${openTrade.reason || ''}\n\n[HERMES_NOTIFIED]: Reviewing Stale Limit` }).eq('id', openTrade.id);
                        }
                        continue; 
                    }

                    // 🛡️ GUARD: Skip auto-close if user manually reopened this trade
                    if (!activePosition && !entryOrderExists && openTrade.entry_price && !openTrade.exit_price && openTrade.exit_time !== null) {
                        await logAgentActivity(tenantId, "Watchdog", asset, `Trade ${openTrade.id} has no exchange position but exit_price was cleared by user. Monitoring without closing.`, "INFO");
                        continue;
                    }

                    if (!activePosition && !entryOrderExists) {
                        // 🟢 PHASE 0.7.2: Strategy config is needed by BOTH close paths
                        // (LIMIT_CANCELED and main close) to thread strategy_id/TFs/thesis
                        // into the autopsy payload. Fetched once here for branch-wide scope.
                        const { data: configRows } = await supabase.from('strategy_config').select('*').eq('tenant_id', tenantId).ilike('strategy', openTrade.strategy_id).eq('asset', asset).order('is_active', { ascending: false }).limit(1);
                        const configData = configRows?.[0] || null;
                        const params = configData?.parameters || {};
                        let wasCanceled = false; let wasFilled = false;
                        let exactExitPrice = currentPrice;
                        let assumedReason = 'MANUAL_EXCHANGE_CLOSE';

                        const histPath = `/api/v3/brokerage/orders/historical/batch?order_status=CANCELLED&product_id=${coinbaseProduct}`;
                        const fillPath = `/api/v3/brokerage/orders/historical/batch?order_status=FILLED&product_id=${coinbaseProduct}`;
                        
                        const [histResp, fillResp] = await Promise.all([
                            cbRequest({ token: `${generateCoinbaseToken('GET', histPath, liveApiKey, liveApiSecret)}`, method: 'GET', path: `${histPath}`, timeoutMs: 10000 }),
                            cbRequest({ token: `${generateCoinbaseToken('GET', fillPath, liveApiKey, liveApiSecret)}`, method: 'GET', path: `${fillPath}`, timeoutMs: 10000 })
                        ]);

                        if (histResp.ok) {
                            const histData = await histResp.json();
                            // 🟢 Strict ID Matching only
                            wasCanceled = histData.orders?.some(o => o.client_order_id === entryClientId);
                        }
                        
                        if (fillResp.ok) {
                            const fillData = await fillResp.json();
                            const closingSide = openTrade.side.toUpperCase() === 'BUY' ? 'SELL' : 'BUY';
                            
                            // 🟢 THE FIX: Force strict chronological sorting so we grab the newest trade, not the oldest!
                            const sortedFills = (fillData.orders || []).sort((a, b) => new Date(b.created_time || 0).getTime() - new Date(a.created_time || 0).getTime());
                            
                            let targetFill = null;

                            // 0. Direct oco_order_id lookup — if trade_log has the stored Coinbase
                            //    order_id for its active bracket, check that FIRST. This is the
                            //    most reliable method and avoids all pattern-matching ambiguity.
                            if (openTrade.oco_order_id) {
                                const ocoDirectFill = sortedFills.find(o => o.order_id === openTrade.oco_order_id);
                                if (ocoDirectFill) {
                                    targetFill = ocoDirectFill;
                                    assumedReason = 'STOP_LOSS (OCO_DIRECT_MATCH)';
                                    console.log(`[EXIT FORENSICS] Direct oco_order_id match: ${openTrade.oco_order_id} belongs to trade ${openTrade.id}`);
                                }
                            }

                            // 1. Search for the original OCO Bracket (by client_order_id)
                            if (!targetFill) {
                                targetFill = sortedFills.find(o => o.client_order_id === ocoClientId);
                            }

                            // 🛡️ TRADE-ID VALIDATION HELPER: Extracts numeric trade ID from
                            // client_order_id patterns like nx_wd_tr_1912_1234567890.
                            // Returns null if pattern doesn't match or trade ID doesn't equal expected.
                            const fillBelongsToTrade = (clientOrderId, expectedTradeId) => {
                                if (!clientOrderId || !expectedTradeId) return false;
                                // Match patterns like nx_wd_tr_1912_timestamp or nx_wd_tw_1912_timestamp
                                const match = clientOrderId.match(/^nx_wd_(?:tr|tw|tp)_(\d+)_/);
                                if (!match) return false;
                                return match[1] === String(expectedTradeId);
                            };
                            
                            // 2. Trailing SL inline bracket (nx_wd_tr_ — MUST match this trade's ID)
                            if (!targetFill) {
                                const trailFill = sortedFills.find(o => o.client_order_id?.startsWith('nx_wd_tr_') && o.side.toUpperCase() === closingSide && fillBelongsToTrade(o.client_order_id, openTrade.id));
                                if (trailFill) {
                                    targetFill = trailFill;
                                    assumedReason = 'STOP_LOSS (TRAILING_BRACKET)';
                                    console.log(`[EXIT FORENSICS] Trailing bracket fill matched for trade ${openTrade.id}: client_order_id=${trailFill.client_order_id}`);
                                } else {
                                    // Check if there's a nx_wd_tr_ fill but for a DIFFERENT trade
                                    const wrongTradeFill = sortedFills.find(o => o.client_order_id?.startsWith('nx_wd_tr_') && o.side.toUpperCase() === closingSide);
                                    if (wrongTradeFill) {
                                        console.warn(`[EXIT FORENSICS] Trailing fill ${wrongTradeFill.client_order_id} found but belongs to a DIFFERENT trade. Not matching to trade ${openTrade.id}.`);
                                    }
                                }
                            }
                            
                            // 3. Tripwire inline bracket (nx_wd_tw_ — MUST match this trade's ID)
                            if (!targetFill) {
                                const tripFill = sortedFills.find(o => o.client_order_id?.startsWith('nx_wd_tw_') && o.side.toUpperCase() === closingSide && fillBelongsToTrade(o.client_order_id, openTrade.id));
                                if (tripFill) {
                                    targetFill = tripFill;
                                    assumedReason = 'STOP_LOSS (TRIPWIRE_BRACKET)';
                                    console.log(`[EXIT FORENSICS] Tripwire bracket fill matched for trade ${openTrade.id}: client_order_id=${tripFill.client_order_id}`);
                                } else {
                                    const wrongTripFill = sortedFills.find(o => o.client_order_id?.startsWith('nx_wd_tw_') && o.side.toUpperCase() === closingSide);
                                    if (wrongTripFill) {
                                        console.warn(`[EXIT FORENSICS] Tripwire fill ${wrongTripFill.client_order_id} found but belongs to a DIFFERENT trade. Not matching to trade ${openTrade.id}.`);
                                    }
                                }
                            }
                            
                            // 4. Safety Net Bracket (nx_wd_oco_ — generic, no trade ID. Time-constrained
                            //    to only match fills created AFTER the trade was opened, preventing 4-day-old
                            //    fills at stale prices from matching current trades.)
                            if (!targetFill) {
                                const tradeOpenedAt = openTrade.created_at ? new Date(openTrade.created_at).getTime() : 0;
                                targetFill = sortedFills.find(o => o.client_order_id?.startsWith('nx_wd_oco_') && o.side.toUpperCase() === closingSide && new Date(o.created_time || 0).getTime() >= tradeOpenedAt);
                                if (targetFill) assumedReason = 'WATCHDOG_SAFETY_NET_TRIGGERED';
                            }
                            
                            // 5. Search for a Hermes Market Sweep or Manual UI Close (last resort)
                            if (!targetFill) {
                                targetFill = sortedFills.find(o => o.side.toUpperCase() === closingSide);
                                if (targetFill) assumedReason = 'HERMES_MARKET_SWEEP_OR_UI_CLOSE';
                            }

                            // 🛡️ GENERIC FILL GUARD: Step 5 above matches *any* fill for this
                            // product on the closing side — including fills from hours ago,
                            // partial fills, or fills from unrelated strategies. If the fill
                            // doesn't match a known bracket (ocoClientId, nx_wd_oco_, nx_wd_tr_, nx_wd_tw_) OR the
                            // entry order (entryClientId), it is NOT grounds to close this
                            // trade_log. The actual position may STILL BE LIVE on Coinbase
                            // protected by brackets. Proceeding here is what caused the false
                            // NATIVE_SYNC close: the DB row got marked closed while the
                            // exchange position + brackets remained intact.
                            //
                            // 🛡️ TRADE-ID VALIDATION (v2): nx_wd_tr_ and nx_wd_tw_ prefixes embed the
                            // trade ID (e.g., nx_wd_tr_1912_1234567890). Without checking the embedded ID,
                            // a fill from trade 1911 would incorrectly match trade 1912.
                            const isKnownOrder = targetFill && (
                                targetFill.client_order_id === ocoClientId ||
                                targetFill.client_order_id === entryClientId ||
                                targetFill.client_order_id?.startsWith('nx_wd_oco_') ||
                                (targetFill.client_order_id?.startsWith('nx_wd_tw_') && fillBelongsToTrade(targetFill.client_order_id, openTrade.id)) ||
                                (targetFill.client_order_id?.startsWith('nx_wd_tr_') && fillBelongsToTrade(targetFill.client_order_id, openTrade.id)) ||
                                (targetFill.client_order_id?.startsWith('nx_wd_tp_') && fillBelongsToTrade(targetFill.client_order_id, openTrade.id)) ||
                                // Direct oco_order_id match (stored on trade_logs)
                                (openTrade.oco_order_id && targetFill.order_id === openTrade.oco_order_id)
                            );

                            if (targetFill && !isKnownOrder) {
                                console.warn(`[WATCHDOG] Ignoring generic fill order ${targetFill.order_id} for ${asset} — does not match entry (${entryClientId}) or any known bracket. Trade ${openTrade.id} is NOT being closed.`);
                                await logAgentActivity(tenantId, "Watchdog", asset, `Generic fill ${targetFill.order_id} detected — not a known order for trade ${openTrade.id}. Skipping auto-close; position may still be live.`, "GENERIC_FILL_SKIPPED");
                                targetFill = null;
                            }

                            if (targetFill) {
                                wasFilled = true;
                                // 🟢 THE FIX V2: Extract fill price with trigger-type awareness.
                                // For trigger-bracket fills, average_filled_price is often null and
                                // order_configuration.trigger_bracket_gtc may be absent (fill is a
                                // MARKET order, not the bracket itself). Refetch by order_id to get real price.
                                let rawPrice = targetFill.average_filled_price;

                                // 🔬 EXIT FORENSICS: Log which order was matched and its raw price
                                console.warn(`[EXIT FORENSICS] targetFill matched. client_order_id=${targetFill.client_order_id} order_id=${targetFill.order_id} side=${targetFill.side} product_id=${targetFill.product_id} avg_filled_price=${targetFill.average_filled_price} assumedReason=${assumedReason} fillCreated=${targetFill.created_time}`);

                                if (rawPrice && openTrade?.tp_price && openTrade?.sl_price) {
                                    const dTp = Math.abs(rawPrice - openTrade.tp_price);
                                    const dSl = Math.abs(rawPrice - openTrade.sl_price);
                                    const minD = Math.min(dTp, dSl);
                                    const ref = Math.max(openTrade.tp_price, openTrade.sl_price);
                                    if (minD > ref * 0.03) {
                                        console.warn(`[EXIT ANOMALY] Fill $${rawPrice} is ${minD.toFixed(0)} pts from nearest bracket. TP=$${openTrade.tp_price} SL=$${openTrade.sl_price} client_order_id=${targetFill.client_order_id} order_id=${targetFill.order_id}`);
                                    }
                                }

                                if (!rawPrice) {
                                    // Try to refetch the individual fill order by its order_id
                                    try {
                                        const fillOrderId = targetFill.order_id;
                                        if (fillOrderId) {
                                            const singlePath = `/api/v3/brokerage/orders/historical/${fillOrderId}`;
                                            const singleResp = await cbRequest({ token: `${generateCoinbaseToken('GET', singlePath, liveApiKey, liveApiSecret)}`, method: 'GET', path: `${singlePath}` });
                                            if (singleResp.ok) {
                                                const singleData = await singleResp.json();
                                                const refetchOrder = singleData?.order;
                                                console.warn(`[EXIT REFETCH] order_id=${fillOrderId} | avg_filled_price=${refetchOrder?.average_filled_price} | filled_size=${refetchOrder?.filled_size} | status=${refetchOrder?.status} | product_id=${refetchOrder?.product_id} | side=${refetchOrder?.side} | order_type=${refetchOrder?.order_type}`);
                                                if (refetchOrder?.average_filled_price) {
                                                    rawPrice = singleData.order.average_filled_price;
                                                    console.log(`[WATCHDOG PRICE REFETCH] Got real fill price $${rawPrice} for order ${fillOrderId}`);
                                                } else {
                                                    console.warn(`[EXIT REFETCH EMPTY] order_id=${fillOrderId} returned no avg_filled_price. Snippet: ${JSON.stringify(singleData).substring(0, 400)}`);
                                                }
                                            }
                                        }
                                    } catch (refetchErr) {
                                        console.error("[WATCHDOG PRICE REFETCH FAILED]:", refetchErr.message);
                                    }
                                }
                                // 🟢 THE FIX V3: Track whether we got a real fill price from the order_id refetch.
                                // If we did, trust it unconditionally — it's the source of truth from Coinbase.
                                const gotRealFillPrice = rawPrice && rawPrice !== currentPrice && rawPrice !== targetFill.order_configuration?.trigger_bracket_gtc?.stop_trigger_price && rawPrice !== targetFill.order_configuration?.trigger_bracket_gtc?.limit_price;
                                
                                console.warn(`[EXIT GOTREAL] rawPrice=$${rawPrice} currentPrice=$${currentPrice} bracketStop=${targetFill.order_configuration?.trigger_bracket_gtc?.stop_trigger_price} bracketLimit=${targetFill.order_configuration?.trigger_bracket_gtc?.limit_price} → gotRealFillPrice=${gotRealFillPrice}`);

                                if (!rawPrice) {
                                    rawPrice = targetFill.order_configuration?.trigger_bracket_gtc?.stop_trigger_price || targetFill.order_configuration?.trigger_bracket_gtc?.limit_price || currentPrice;
                                }
                                exactExitPrice = parseFloat(rawPrice);
                                
                                // 🟢 SANITY CHECK V3: Only apply sanity override when we DON'T have a real fill price.
                                // If the order_id refetch returned average_filled_price, that IS the source of truth.
                                // Use a percentage-based threshold instead of fixed tickSize * 50, which is too tight
                                // for PERP markets where stop-loss triggers can slip $50-100+.
                                if (!gotRealFillPrice && openTrade.tp_price && openTrade.sl_price) {
                                    const distToSl = Math.abs(exactExitPrice - openTrade.sl_price);
                                    const distToTp = Math.abs(exactExitPrice - openTrade.tp_price);
                                    const isSlTrigger = assumedReason.includes('STOP_LOSS');
                                    const isTpTrigger = assumedReason.includes('TAKE_PROFIT');
                                    
                                    // If we can't determine trigger from reason, use distance heuristic
                                    const likelySl = !isSlTrigger && !isTpTrigger ? (distToSl < distToTp) : isSlTrigger;
                                    const likelyTp = !isSlTrigger && !isTpTrigger ? (distToTp <= distToSl) : isTpTrigger;
                                    
                                    // Percentage-based threshold: 1% of bracket price, minimum tickSize * 100
                                    const sanityThreshold = Math.max(
                                        likelySl ? openTrade.sl_price * 0.01 : openTrade.tp_price * 0.01,
                                        tickSize * 100
                                    );
                                    
                                    // If price seems wrong (too far from expected bracket), snap to the bracket.
                                    // Removed the "matches current ticker" override — real fills CAN equal the
                                    // current ticker price, especially in fast markets. Trust the fill.
                                    if (likelySl && distToSl > sanityThreshold && openTrade.sl_price) {
                                        console.log(`[WATCHDOG PRICE SANITY] Exit price $${exactExitPrice} far from SL $${openTrade.sl_price} (dist: ${distToSl}, threshold: ${sanityThreshold.toFixed(2)}). Using SL price as fallback.`);
                                        exactExitPrice = parseFloat(openTrade.sl_price);
                                    } else if (likelyTp && distToTp > sanityThreshold && openTrade.tp_price) {
                                        console.log(`[WATCHDOG PRICE SANITY] Exit price $${exactExitPrice} far from TP $${openTrade.tp_price} (dist: ${distToTp}, threshold: ${sanityThreshold.toFixed(2)}). Using TP price as fallback.`);
                                        exactExitPrice = parseFloat(openTrade.tp_price);
                                    }
                                } else if (gotRealFillPrice) {
                                    console.log(`[WATCHDOG PRICE SANITY] Trusting real fill price $${exactExitPrice} from order_id refetch (source of truth). Skipping sanity override.`);
                                }
                            }
                        }

                        if (!wasCanceled && !wasFilled) {
                            const minutesOpen = (Date.now() - new Date(openTrade.created_at || Date.now()).getTime()) / 60000;
                            if (openTrade.order_type === 'LIMIT' && minutesOpen < 5) {
                                wasCanceled = true;
                            } else if (openOrders.length > 0) {
                                // Brackets still exist on Coinbase — the position may have
                                // briefly disappeared from cfm/positions (transient glitch)
                                // but the protective TP/SL orders prove it's still live.
                                // Do NOT brute-force close. Retry next sweep.
                                console.warn(`[WATCHDOG] Position missing for ${asset} but ${openOrders.length} open bracket(s) still exist. Trade ${openTrade.id} is still protected — skipping brute-force close.`);
                                await logAgentActivity(tenantId, "Watchdog", asset, `Position not visible in cfm/positions but ${openOrders.length} bracket(s) remain. Trade ${openTrade.id} is protected — skipping close.`, "BRUTE_FORCE_SKIPPED_BRACKETS");
                                continue;
                            } else {
                                console.log(`[WATCHDOG BRUTE FORCE] Position missing for ${asset}. Tags wiped. Assuming manual UI close.`);
                                console.warn(`[EXIT BRUTE FORCE] exactExitPrice before fallback: currentPrice=$${currentPrice}, sl_price=$${openTrade?.sl_price}, tp_price=$${openTrade?.tp_price}`);
                                wasFilled = true;
                                // 🟢 THE FIX V2: Prefer currentPrice since user manually closed at market.
                                // Bracket prices (sl_price/tp_price) are only fallbacks.
                                exactExitPrice = currentPrice || openTrade.tp_price || openTrade.sl_price;
                                assumedReason = 'MANUAL_UI_INTERVENTION (TAGS_WIPED)';
                            }
                        }

                        // 🟢 CLOSE DEDUP: If this asset is already being closed in this sweep,
                        // skip to prevent two trade_log entries for one exchange position.
                        if (wasFilled && closingNow.has(asset)) {
                            console.warn(`[WATCHDOG] Duplicate close detected for ${asset} (trade ${openTrade.id}). Asset already being closed this sweep. Skipping to prevent duplicate trade_log.`);
                            await logAgentActivity(tenantId, "Watchdog", asset, `Duplicate close suppressed for trade ${openTrade.id} — ${asset} already closing.`, "DUPLICATE_CLOSE_SKIPPED");
                            // Clean up the trade_log entry entirely since the position is gone
                            await supabase.from('trade_logs').update({
                                exit_price: parseFloat(exactExitPrice) || 0,
                                pnl: 0,
                                exit_time: new Date().toISOString(),
                                reason: `[SUPPRESSED]: Trade ${openTrade.id} was a duplicate — position already closed under another trade_log entry.`
                            }).eq('id', openTrade.id);
                            continue;
                        }
                        if (wasFilled) {
                            closingNow.add(asset);
                        }

                        if (wasCanceled || (openTrade.order_type === 'LIMIT' && !wasFilled)) {
                            const updatedReason = openTrade.reason ? `${openTrade.reason}\n\n[EXIT TRIGGER]: LIMIT_CANCELED_BY_EXCHANGE_OR_AGENT` : 'LIMIT_CANCELED_BY_AGENT';
                            // 🟢 THE FIX V3: Use currentPrice as the exit reference for canceled limits.
                            // The trade never actually filled at SL or entry — using those prices is misleading.
                            // PnL stays 0 since no position was established.
                            const safeExitPrice = parseFloat(currentPrice || openTrade.entry_price) || 0;
                            
                            // 🛡️ GUARD: Prevent zombie trades (exit_time without valid exit_price)
                            if (safeExitPrice <= 0) {
                                console.warn(`[WATCHDOG] Skipping trade close for ${openTrade.id}: exit_price would be ${safeExitPrice}`);
                                await logAgentActivity(tenantId, "Watchdog", asset, `Skipped close for trade ${openTrade.id}: invalid exit_price`, "TRADE_CLOSE_SKIPPED");
                                continue;
                            }
                            
                            await supabase.from('trade_logs').update({ exit_price: safeExitPrice, pnl: 0, exit_time: new Date().toISOString(), reason: updatedReason, regime_at_close: null, market_snapshot_at_close: null }).eq('id', openTrade.id);
                            
                            await supabase.from('scan_results').insert([{ strategy: openTrade.strategy_id || 'MANUAL', asset: asset, status: 'CANCELED', telemetry: { status_overlay: `ORDER CANCELED`, oracle_reasoning: updatedReason, open_position: "NONE" } }]);

                            const cancelChartUrl = await buildWatchdogChart(asset, currentPrice, liveApiKey, liveApiSecret, openTrade);
                            await sendDiscordAlert(tenantId, { title: `⏳ Limit Order Canceled: ${asset}`, description: `Removed from Exchange manually.`, color: 16776960, imageUrl: cancelChartUrl });
                            await logAgentActivity(tenantId, "Watchdog", asset, `Limit order for ${asset} was canceled. Initiating autopsy.`, "ORDER_CANCELED");
                            
                            try {
                                const autopsyUrl = getAutopsyUrl();
                                await fetch(autopsyUrl, {
                                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                                    body: JSON.stringify({ tenant_id: tenantId, asset: asset, entry_price: safeExitPrice, exit_price: safeExitPrice, pnl: "0.0000", rolling_ledger: updatedReason, trigger: 'LIMIT_CANCELED', execution_mode: openTrade.execution_mode || 'PAPER', regime_at_close: telemetry.macro_regime_oracle || null, market_snapshot: null, working_thesis: configData?.active_thesis || null, strategy_id: (openTrade.strategy_id || 'ANY').toUpperCase(), macro_tf: (params?.macro_tf || 'ANY'), trigger_tf: (params?.trigger_tf || 'ANY'), trade_log_id: openTrade?.id || null })
                                });
                            } catch (autopsyErr) { console.error("[WATCHDOG AUTOPSY TRIGGER FAULT]:", autopsyErr.message); }

                            continue; 
                        } else {
                            // 🛡️ PHASE H: FINAL FLAT-CHECK before any state-mutating action.
                            // `activePosition` was captured at the top of this sweep. Tenant could
                            // have manually added contracts in the interim (10-30s+). Re-query
                            // cfm/positions one more time as the absolute final word. If a
                            // position now exists, ABORT this close path entirely — exchange is
                            // the source of truth and the bot must not cancel brackets / write
                            // exit_price against a live position.
                            try {
                                const finalPosPath = '/api/v3/brokerage/cfm/positions';
                                const finalPosResp = await cbRequest({ token: `${generateCoinbaseToken('GET', finalPosPath, liveApiKey, liveApiSecret)}`, method: 'GET', path: `${finalPosPath}` });
                                if (finalPosResp.ok) {
                                    const finalPosData = await finalPosResp.json();
                                    const livePos = finalPosData.positions?.find(p => p.product_id === coinbaseProduct);
                                    const liveQty = livePos ? Math.abs(parseFloat(livePos.number_of_contracts)) : 0;
                                    if (liveQty > 0) {
                                        console.warn(`[WATCHDOG STATE DRIFT] About to mark trade ${openTrade.id} closed, but cfm/positions now shows ${liveQty} contracts for ${coinbaseProduct}. Tenant likely re-opened mid-sweep. Aborting close, reconciling DB qty, and ensuring brackets exist.`);
                                        await logAgentActivity(tenantId, "Watchdog", asset, `State drift detected for trade ${openTrade.id}: position re-emerged with ${liveQty} contracts. Aborting auto-close. Trusting exchange.`, "STATE_DRIFT_ABORT");

                                        // Reconcile DB qty to exchange truth.
                                        if (Math.abs(liveQty - (parseFloat(openTrade.qty) || 0)) > 0.0001) {
                                            await supabase.from('trade_logs').update({ qty: liveQty, reason: `${openTrade.reason || ''}\n\n[STATE DRIFT RECONCILE]: qty resynced to exchange truth (${liveQty}).` }).eq('id', openTrade.id);
                                            openTrade.qty = liveQty;
                                        }

                                        // If protective brackets exist already, leave them alone (tenant may have moved them).
                                        // If none exist and we have stored TP/SL, deploy a fresh safety net.
                                        const hasLiveBracket = openOrders.some(o => o.order_configuration?.trigger_bracket_gtc);
                                        if (!hasLiveBracket && openTrade.tp_price && openTrade.sl_price) {
                                            const safeTpStr = (Math.round(parseFloat(openTrade.tp_price) / tickSize) * tickSize).toFixed(4);
                                            const safeSlStr = (Math.round(parseFloat(openTrade.sl_price) / tickSize) * tickSize).toFixed(4);
                                            const restoreSide = openTrade.side === 'BUY' ? 'SELL' : 'BUY';
                                            const restorePath = '/api/v3/brokerage/orders';
                                            const restorePayload = {
                                                client_order_id: `nx_wd_restore_${openTrade.id}_${Date.now()}`,
                                                product_id: coinbaseProduct,
                                                side: restoreSide,
                                                order_configuration: { trigger_bracket_gtc: { limit_price: safeTpStr, stop_trigger_price: safeSlStr, base_size: liveQty.toString() } }
                                            };
                                            try {
                                                const rResp = await cbRequest({ token: `${generateCoinbaseToken('POST', restorePath, liveApiKey, liveApiSecret)}`, method: 'POST', path: `${restorePath}`, body: restorePayload });
                                                const rResult = await rResp.json();
                                                if (!rResp.ok || rResult.success === false) {
                                                    const rErr = rResult.error_response?.preview_failure_reason || rResult.error_response?.error || JSON.stringify(rResult);
                                                    await sendDiscordAlert(tenantId, { title: `🚨 NAKED POSITION: ${asset}`, description: `Watchdog detected state drift (${liveQty} contracts re-emerged) but bracket restore failed: ${rErr}. Manual intervention required.`, color: 15158332 });
                                                } else {
                                                    await sendDiscordAlert(tenantId, { title: `🛡️ Watchdog State Drift Recovery: ${asset}`, description: `Tenant re-opened position to ${liveQty} contracts mid-sweep. Brackets redeployed.\n**TP:** $${safeTpStr}\n**SL:** $${safeSlStr}`, color: 15844367 });
                                                }
                                            } catch (rEx) {
                                                console.error('[WATCHDOG STATE DRIFT] Bracket restore exception:', rEx.message);
                                                await sendDiscordAlert(tenantId, { title: `🚨 NAKED POSITION: ${asset}`, description: `Watchdog state-drift bracket restore threw: ${rEx.message}. ${liveQty} contracts unprotected.`, color: 15158332 });
                                            }
                                        }
                                        continue; // do NOT mark trade_log closed; the trade is still live
                                    }
                                }
                            } catch (driftCheckErr) {
                                console.error('[WATCHDOG STATE DRIFT CHECK] Failed final cfm/positions read:', driftCheckErr.message);
                                // Conservative: if we can't confirm flat, do NOT proceed with destructive close.
                                await logAgentActivity(tenantId, "Watchdog", asset, `Aborting auto-close for trade ${openTrade.id}: could not verify exchange flatness. Will retry next sweep.`, "STATE_DRIFT_UNVERIFIED");
                                continue;
                            }

                            if (openOrders.length > 0) {
                                const scopedOrderIds = getTradeScopedOrderIds(openOrders, openTrade.id);
                                if (scopedOrderIds.length > 0) {
                                    const cancelPath = '/api/v3/brokerage/orders/batch_cancel';
                                    console.log(`[EXIT SCOPED CANCEL] Cancelling ${scopedOrderIds.length} trade-specific orders for trade ${openTrade.id} (filtered from ${openOrders.length} total open)`);
                                    await cbRequest({ token: `${generateCoinbaseToken('POST', cancelPath, liveApiKey, liveApiSecret)}`, method: 'POST', path: `${cancelPath}`, body: { order_ids: scopedOrderIds } });
                                }
                            }

                            if (wasFilled && openTrade.tp_price && openTrade.sl_price && !assumedReason.includes('MANUAL_UI_INTERVENTION') && !assumedReason.includes('HERMES_MARKET_SWEEP')) {
                                const distToTp = Math.abs(exactExitPrice - openTrade.tp_price);
                                const distToSl = Math.abs(exactExitPrice - openTrade.sl_price);
                                
                                if (distToTp < distToSl) { assumedReason = 'TAKE_PROFIT (NATIVE_SYNC)'; } 
                                else { assumedReason = 'STOP_LOSS (NATIVE_SYNC)'; }
                            }

                            const safeEntryPrice = parseFloat(openTrade.entry_price) || 0;
                            const safeExitPrice = parseFloat(exactExitPrice) || parseFloat(currentPrice) || 0;
                            
                            // 🛡️ GUARD: Prevent zombie trades (exit_time without valid exit_price)
                            if (safeExitPrice <= 0) {
                                console.warn(`[WATCHDOG] Skipping trade close for ${openTrade.id}: exit_price would be ${safeExitPrice}`);
                                await logAgentActivity(tenantId, "Watchdog", asset, `Skipped close for trade ${openTrade.id}: invalid exit_price`, "TRADE_CLOSE_SKIPPED");
                                continue;
                            }
                            
                            const safeQty = parseFloat(openTrade.qty) || 1;
                            const rawPnl = openTrade.side === 'BUY' ? (safeExitPrice - safeEntryPrice) * safeQty * multiplier : (safeEntryPrice - safeExitPrice) * safeQty * multiplier;
                            const updatedReason = openTrade.reason ? `${openTrade.reason}\n\n[EXIT TRIGGER]: ${assumedReason}` : assumedReason;
                            
                            const closeSnapshot = { at: new Date().toISOString(), price: safeExitPrice, regime: telemetry.macro_regime_oracle || null };
                            const { error: updateErr } = await supabase.from('trade_logs').update({ exit_price: safeExitPrice, pnl: parseFloat(rawPnl.toFixed(4)), exit_time: new Date().toISOString(), reason: updatedReason, regime_at_close: telemetry.macro_regime_oracle || null, market_snapshot_at_close: closeSnapshot }).eq('id', openTrade.id);
                            
                            if (updateErr) {
                                console.error("[TRADE LOG UPDATE FAILED]:", updateErr.message);
                                await logAgentActivity(tenantId, "Watchdog", asset, `Failed to update trade log for ${openTrade.id}: ${updateErr.message}`, "ERROR");
                            } else {
                                await supabase.from('scan_results').insert([{ strategy: openTrade.strategy_id || 'MANUAL', asset: asset, status: 'CLOSED', telemetry: { status_overlay: `POSITION CLOSED`, oracle_reasoning: updatedReason, open_pnl: rawPnl.toFixed(4), open_position: "NONE" } }]);
                                await logAgentActivity(tenantId, "Watchdog", asset, `Position for ${asset} closed. PnL: ${rawPnl.toFixed(4)}. Trigger: ${assumedReason}.`, "POSITION_CLOSED");
                            }

const chartUrl = await buildWatchdogChart(asset, currentPrice, liveApiKey, liveApiSecret, openTrade);

                            const entryText = safeEntryPrice ? `\n**Entry Price:** $${safeEntryPrice}` : '';
                            const tpText = openTrade.tp_price ? `\n**Target TP:** $${openTrade.tp_price}` : '';
                            const slText = openTrade.sl_price ? `\n**Target SL:** $${openTrade.sl_price}` : '';

                            await sendDiscordAlert(tenantId, { 
                                title: `🏁 Position Sync: ${asset}`, 
                                description: `**Trigger:** ${assumedReason}\n**Realized PnL:** $${rawPnl.toFixed(4)}${entryText}${tpText}${slText}`, 
                                color: rawPnl >= 0 ? 5763719 : 15548997, 
                                imageUrl: chartUrl 
                            });

                            try {
                                const autopsyUrl = getAutopsyUrl();
                                await fetch(autopsyUrl, {
                                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                                    body: JSON.stringify({ tenant_id: tenantId, asset: asset, entry_price: safeEntryPrice, exit_price: safeExitPrice, pnl: rawPnl.toFixed(4), rolling_ledger: updatedReason, trigger: assumedReason, execution_mode: openTrade.execution_mode || 'PAPER', regime_at_close: telemetry.macro_regime_oracle || null, market_snapshot: closeSnapshot, working_thesis: configData?.active_thesis || null, strategy_id: (openTrade.strategy_id || 'ANY').toUpperCase(), macro_tf: (params?.macro_tf || 'ANY'), trigger_tf: (params?.trigger_tf || 'ANY'), trade_log_id: openTrade?.id || null })
                                });
                            } catch (autopsyErr) { console.error("[WATCHDOG AUTOPSY TRIGGER FAULT]:", autopsyErr.message); }

                            delete heartbeatTracker[openTrade.id]; 
                            if (missingBracketTracker[openTrade.id]) delete missingBracketTracker[openTrade.id];
                            continue; 
                        }
                    }

                    if (activePosition) {
                        const hasBracket = openOrders.some(o => o.client_order_id === ocoClientId || o.order_configuration?.trigger_bracket_gtc || o.client_order_id?.startsWith('nx_wd_oco_') || o.client_order_id?.startsWith('nx_wd_tr_') || o.client_order_id?.startsWith('nx_wd_tw_') || o.client_order_id?.startsWith('nx_wd_tp_'));

                        // Clear the tracker if brackets are found
                        if (hasBracket && missingBracketTracker[openTrade.id]) {
                            delete missingBracketTracker[openTrade.id];
                        }

                        if (!hasBracket && openTrade.tp_price && openTrade.sl_price) {

                            // 🛡️ CIRCUIT BREAKER HARD CAP: After 3+ consecutive failures, stop ALL
                            // bracket attempts for this trade. The TP-only fallback already deployed
                            // or gave up. Hammering Coinbase further only crashes the render server.
                            if (bracketCircuitTripped[openTrade.id]) {
                                continue;
                            }
                            
                            // 🟢 SAFETY NET DEDUP: Skip if another trade_log for this asset already deployed
                            // brackets this sweep. Only one Safety Net per asset per sweep is needed.
                            if (deployedSafetyNets.has(asset)) {
                                console.log(`[WATCHDOG] Safety Net already deployed for ${asset} this sweep. Skipping duplicate deployment for trade ${openTrade.id}.`);
                                continue;
                            }

                            // 🟢 THE FIX: 10-Second Ceasefire Protocol
                            const now = Date.now();
                            if (!missingBracketTracker[openTrade.id]) {
                                missingBracketTracker[openTrade.id] = now;
                                await logAgentActivity(tenantId, "Watchdog", asset, `Missing OCO Brackets for ${asset} detected. Initiating 20s ceasefire.`, "MISSING_OCO_DETECTED");
                                console.log(`[WATCHDOG] Missing OCO Brackets detected for ${asset}. Yielding 20s for potential Hermes execution...`);
                                continue;
                            }
                            
                            // If it has been less than 20 seconds, do nothing and wait for the next sweep
                            if (now - missingBracketTracker[openTrade.id] < 20000) {
                                continue;
                            }

                            const closingSide = openTrade.side === 'BUY' ? 'SELL' : 'BUY';
                            const orderQty = Math.abs(parseFloat(activePosition.number_of_contracts));

                            // 🟢 AM30 — WATCHDOG RE-ARM VALIDATION: recompute the stop from the
                            // position's CURRENT average entry (cfm/positions returns it). A stop
                            // computed from a stale DB entry lands out of bounds after partial
                            // closes / manual adds. Prefer the live avg entry; fall back to the
                            // DB entry price if the exchange doesn't report one.
                            const liveAvgEntry = parseFloat(activePosition.avg_entry_price || 0);
                            const effectiveEntry = (liveAvgEntry > 0) ? liveAvgEntry : parseFloat(openTrade.entry_price);
                            if (liveAvgEntry > 0 && Math.abs(liveAvgEntry - parseFloat(openTrade.entry_price)) > tickSize) {
                                console.warn(`[WATCHDOG RE-ARM] ${asset}: live avg entry $${liveAvgEntry} differs from DB entry $${openTrade.entry_price}. Recomputing stop from live avg entry.`);
                            }
                            const slDistanceFromEntry = Math.abs(effectiveEntry - parseFloat(openTrade.sl_price));
                            const tpDistanceFromEntry = Math.abs(parseFloat(openTrade.tp_price) - effectiveEntry);
                            let safeSlPrice = (Math.round(openTrade.sl_price / tickSize) * tickSize).toFixed(4);
                            const safeTpPrice = (Math.round(openTrade.tp_price / tickSize) * tickSize).toFixed(4);

                            // Out-of-bounds guard: the SL must sit on the LOSS side of the current
                            // entry (below for LONG, above for SHORT) and be at least 1 tick away.
                            // If the recomputed stop is still out of bounds, skip the SL (keep
                            // TP-only) instead of burning 3 failed previews against Coinbase.
                            const slOnLossSide = openTrade.side === 'BUY'
                                ? parseFloat(safeSlPrice) < effectiveEntry
                                : parseFloat(safeSlPrice) > effectiveEntry;
                            if (!slOnLossSide || slDistanceFromEntry < tickSize) {
                                console.warn(`[WATCHDOG RE-ARM] ${asset}: recomputed SL $${safeSlPrice} is out of bounds vs current avg entry $${effectiveEntry} (dist $${slDistanceFromEntry.toFixed(4)}). Skipping SL — deploying TP-only bracket.`);
                                await logAgentActivity(tenantId, "Watchdog", asset, `Recomputed SL $${safeSlPrice} out of bounds vs avg entry $${effectiveEntry}. Deploying TP-only safety net.`, "SAFETY_NET_TP_ONLY");
                                const executePathTpOnly = '/api/v3/brokerage/orders';
                                const tpOnlyId = `nx_wd_tp_${openTrade.id}_${Date.now()}`;
                                try {
                                    const tpOnlyResp = await cbRequest({ token: `${generateCoinbaseToken('POST', executePathTpOnly, liveApiKey, liveApiSecret)}`, method: 'POST', path: `${executePathTpOnly}`, body: {
                                        client_order_id: tpOnlyId, product_id: coinbaseProduct, side: closingSide,
                                        order_configuration: { limit_limit_gtc: { limit_price: safeTpPrice, base_size: orderQty.toString() } }
                                    } });
                                    const tpOnlyResult = await tpOnlyResp.json();
                                    if (tpOnlyResp.ok && tpOnlyResult.success !== false) {
                                        console.log(`[WATCHDOG RE-ARM] TP-only bracket deployed for ${asset} at $${safeTpPrice}.`);
                                        await sendDiscordAlert(tenantId, { title: `⚠️ TP-Only Safety Net: ${asset}`, description: `**Take Profit:** $${safeTpPrice}\n**Reason:** Recomputed SL out of bounds vs current avg entry $${effectiveEntry}. Position protected by TP only.`, color: 16776960 });
                                        bracketCircuitTripped[openTrade.id] = true;
                                        deployedSafetyNets.add(asset);
                                        delete missingBracketTracker[openTrade.id];
                                    } else {
                                        const tpOnlyErr = tpOnlyResult.error_response?.preview_failure_reason || tpOnlyResult.error_response?.error || 'unknown';
                                        console.error(`[WATCHDOG RE-ARM] TP-only bracket also failed for ${asset}: ${tpOnlyErr}`);
                                        missingBracketTracker[openTrade.id] = Date.now();
                                    }
                                } catch (tpOnlyEx) {
                                    console.error('[WATCHDOG RE-ARM] TP-only fatal:', tpOnlyEx.message);
                                    missingBracketTracker[openTrade.id] = Date.now();
                                }
                                continue;
                            }

                            await logAgentActivity(tenantId, "Watchdog", asset, `Missing OCO Brackets for ${asset} exceeded grace period. Deploying deterministic safety net.`, "SAFETY_NET_DEPLOYMENT");
                            console.log(`[WATCHDOG] Missing OCO Brackets for ${asset} exceeded grace period. Deploying deterministic safety net...`);
                            const executePath = '/api/v3/brokerage/orders';
                            const dynamicSafetyNetId = `nx_wd_oco_${Date.now()}`;
                            const ocoPayload = {
                                client_order_id: dynamicSafetyNetId, product_id: coinbaseProduct, side: closingSide,
                                order_configuration: { trigger_bracket_gtc: { limit_price: safeTpPrice, stop_trigger_price: safeSlPrice, base_size: orderQty.toString() } }
                            };
                            
                            try {
                                const ocoResp = await cbRequest({ token: `${generateCoinbaseToken('POST', executePath, liveApiKey, liveApiSecret)}`, method: 'POST', path: `${executePath}`, body: ocoPayload });
                                
                                let ocoResult;
                                try {
                                    ocoResult = await ocoResp.json();
                                } catch (jsonErr) {
                                    console.error(`[WATCHDOG OCO FAULT] Exchange returned invalid data. Delaying bracket deployment...`);
                                    await logAgentActivity(tenantId, "Watchdog", asset, `OCO bracket deployment failed for ${asset}: Exchange returned invalid data.`, "ERROR");
                                    continue; 
                                }

                                if (!ocoResp.ok || ocoResult.success === false) {
                                    const ocoErrMsg = ocoResult.error_response?.preview_failure_reason || ocoResult.error_response?.error || ocoResult.failure_reason?.error_message || JSON.stringify(ocoResult);
                                    console.error(`[WATCHDOG BRACKET REJECT] OCO Failed:`, ocoErrMsg);
                                    
                                    // 🛡️ Reset ceasefire on every failure — enforce fresh 20s cooldown
                                    // so we don't hammer Coinbase every sweep. Without this, the
                                    // original 20s timer would expire after first sweep and fire
                                    // on every subsequent cycle, crashing the render server.
                                    missingBracketTracker[openTrade.id] = Date.now();
                                    
                                    // 🛡️ CIRCUIT BREAKER: Track consecutive bracket rejections per trade.
                                    // After 3 failures, fall back to TP-only bracket and escalate.
                                    bracketRejectionTracker[openTrade.id] = (bracketRejectionTracker[openTrade.id] || 0) + 1;
                                    const rejectCount = bracketRejectionTracker[openTrade.id];
                                    
                                    if (rejectCount >= 3) {
                                        // Circuit tripped — deploy TP only, no SL. Better than naked.
                                        console.error(`[SAFETY NET CIRCUIT BREAKER] ${asset} has ${rejectCount} consecutive bracket rejections. SL ($${safeSlPrice}) is likely out of bounds. Deploying TP-only bracket as last resort.`);
                                        try {
                                            const tpOnlyPayload = {
                                                client_order_id: `nx_wd_tp_${openTrade.id}_${Date.now()}`,
                                                product_id: coinbaseProduct,
                                                side: closingSide,
                                                order_configuration: { limit_limit_gtc: { limit_price: safeTpPrice, base_size: orderQty.toString() } }
                                            };
                                            const tpResp = await cbRequest({ token: `${generateCoinbaseToken('POST', executePath, liveApiKey, liveApiSecret)}`, method: 'POST', path: `${executePath}`, body: tpOnlyPayload });
                                            const tpResult = await tpResp.json();
                                            if (tpResp.ok && tpResult.success !== false) {
                                                console.log(`[SAFETY NET CIRCUIT BREAKER] TP-only bracket deployed for ${asset} at $${safeTpPrice}.`);
                                                await sendDiscordAlert(tenantId, { title: `⚠️ Circuit Breaker: TP-Only Bracket: ${asset}`, description: `**Take Profit:** $${safeTpPrice}\n**Status:** SL bracket removed after ${rejectCount} failures. Position protected by TP only.`, color: 16776960 });
                                                delete bracketRejectionTracker[openTrade.id];
                                                // 🛡️ HARD CAP: After TP-only deploys, stop all further bracket attempts for this trade.
                                                bracketCircuitTripped[openTrade.id] = true;
                                                deployedSafetyNets.add(asset);
                                                delete missingBracketTracker[openTrade.id];
                                            } else {
                                                console.error(`[SAFETY NET CIRCUIT BREAKER] TP-only bracket also failed: ${tpResult.error_response?.preview_failure_reason || 'unknown'}`);
                                                // 🛡️ HARD CAP: Even if TP-only fails, stop retrying. Position needs manual intervention.
                                                bracketCircuitTripped[openTrade.id] = true;
                                                delete missingBracketTracker[openTrade.id];
                                                await sendDiscordAlert(tenantId, { title: `🚨 CRITICAL: All Brackets Failed: ${asset}`, description: `**${orderQty} contracts are NAKED.** Both OCO (${rejectCount} attempts) and TP-only bracket deployment failed. Exchange rejection: ${ocoErrMsg}. Manual intervention required.`, color: 15158332 });
                                            }
                                        } catch (tpEx) {
                                            console.error('[SAFETY NET CIRCUIT BREAKER] TP-only fatal:', tpEx.message);
                                        }
                                    } else {
                                        await sendDiscordAlert(tenantId, { title: `⚠️ Watchdog Bracket Failed: ${asset}`, description: `**Action:** Attempted to deploy missing TP/SL protection!\n**Details:** ${ocoErrMsg}\n**Attempt:** ${rejectCount}/3`, color: 15548997 });
                                    }
                                    await logAgentActivity(tenantId, "Watchdog", asset, `OCO bracket deployment rejected for ${asset} (attempt ${rejectCount}/3): ${ocoErrMsg}`, "ERROR");
                                } else {
                                    // 🛡️ Reset rejection counter on success
                                    if (bracketRejectionTracker[openTrade.id]) delete bracketRejectionTracker[openTrade.id];

                                    // 🛡️ Store oco_order_id in trade_logs so EXIT FORENSICS can use direct
                                    // order_id lookup instead of ambiguous pattern matching.
                                    const safetyNetOcoOrderId = ocoResult.success_response?.order_id || ocoResult.order_id || null;
                                    if (safetyNetOcoOrderId && openTrade.id) {
                                        try {
                                            await supabase.from('trade_logs').update({ oco_order_id: safetyNetOcoOrderId }).eq('id', openTrade.id);
                                            console.log(`[WATCHDOG SAFETY NET] Stored oco_order_id=${safetyNetOcoOrderId} on trade_log id=${openTrade.id}`);
                                        } catch (trackErr) {
                                            console.error('[WATCHDOG SAFETY NET] Failed to store oco_order_id:', trackErr.message);
                                        }
                                    }
                                    
                                    // 📊 CHART: Safety Net deployed — send chart with deployed TP/SL
                                    const safetyNetChartUrl = await buildWatchdogChart(asset, currentPrice, liveApiKey, liveApiSecret, openTrade, safeTpPrice, safeSlPrice);
                                    await sendDiscordAlert(tenantId, { title: `🛡️ Watchdog Safety Net Deployed: ${asset}`, description: `**Take Profit:** $${safeTpPrice}\n**Stop Loss:** $${safeSlPrice}\n**Status:** OCO Brackets successfully attached to naked position.`, color: 10181046, imageUrl: safetyNetChartUrl });
                                    await logAgentActivity(tenantId, "Watchdog", asset, `OCO safety net deployed for ${asset}. TP: $${safeTpPrice}, SL: $${safeSlPrice}.`, "SAFETY_NET_SUCCESS");
                                    // Track deployed asset so no duplicate Safety Net per sweep
                                    deployedSafetyNets.add(asset);
                                    // Clean up tracker upon successful deployment
                                    delete missingBracketTracker[openTrade.id];
                                }
                            } catch (error) {
                                console.error("[WATCHDOG BRACKET FATAL]:", error.message);
                                await logAgentActivity(tenantId, "Watchdog", asset, `FATAL error during OCO bracket deployment for ${asset}: ${error.message}`, "ERROR");
                            }
                        }
                    }
                }

                // 🟢 PAPER TRADE TP/SL + TRIPWIRE + TRAILING SL LOGIC
                if (openTrade.execution_mode === 'PAPER') {
                    if (openTrade.tp_price && openTrade.sl_price) {
                        const rawPriceMove = openTrade.side === 'BUY' 
                            ? (currentPrice - openTrade.entry_price) / openTrade.entry_price 
                            : (openTrade.entry_price - currentPrice) / openTrade.entry_price;
                        const leverage = parseFloat(openTrade.leverage || 1);
                        const pnlPercent = rawPriceMove * leverage;

                        // 💚 PAPER HEARTBEAT: Log ROE every 60s
                        const now = Date.now();
                        if (!heartbeatTracker[openTrade.id] || now - heartbeatTracker[openTrade.id] >= 60000) {
                            await logAgentActivity(tenantId, "Watchdog", asset, `Heartbeat: Paper ROE: ${(pnlPercent * 100).toFixed(2)}%`, "HEARTBEAT");
                            console.log(`[WATCHDOG RADAR] Asset: ${asset} | Paper ROE: ${(pnlPercent * 100).toFixed(2)}%`);
                            heartbeatTracker[openTrade.id] = now;
                        }

                        // 🟢 PAPER TRIPWIRE: Fetch config for tripwire/trail params (is_active-first, resolved to one row)
                        // AM94 — router trades carry the CANDIDATE's strategy_id (e.g. donchian on a wld host),
                        // which previously matched an inactive template row with null tripwire/trail (0 = off).
                        // Fallback for missing entry-time snapshot must read the ACTIVE group row for this asset.
                        const { data: paperConfigRows } = await supabase.from('strategy_config').select('*').eq('tenant_id', tenantId).eq('asset', asset).eq('is_active', true).order('id', { ascending: false }).limit(1);
                        const paperConfigData = paperConfigRows?.[0] || null;
                        const paperParams = paperConfigData?.parameters || {};
                        
                        // Tripwire/trailing values are always decimal fractions (e.g. 0.005 = 0.5%).
                        // No conversion/normalization — the stored value is used as-is.
                        //
                        // 🟢 PUSH AM53 — LOCK AT ENTRY (paper path): prefer the entry-time
                        // snapshot; fall back to live config for pre-AM53 trades.
                        const paperEntryCtx = (openTrade.params_context && typeof openTrade.params_context === 'object') ? openTrade.params_context : {};
                        const paperTripwire = parseFloat(paperEntryCtx.entry_tripwire ?? paperParams.tripwire_percent ?? 0);
                        const paperTrailStep = parseFloat(paperEntryCtx.entry_trail_step ?? paperParams.trail_step_percent ?? 0);
                        const paperTrailActivation = parseFloat(paperEntryCtx.entry_trail_activation ?? paperParams.trail_activation_percent ?? paperParams.tripwire_percent ?? 0);

                        // 🟢 PAPER TRIPWIRE: Move SL to break-even when profit target reached
                        if (paperTripwire > 0 && pnlPercent >= paperTripwire && !openTrade.reason?.includes('[TRIPWIRE_ACTIVATED]')) {
                            const breakEvenSL = openTrade.side === 'BUY' ? openTrade.entry_price * 1.001 : openTrade.entry_price * 0.999;
                            const safeBreakEvenSL = parseFloat((Math.round(breakEvenSL / tickSize) * tickSize).toFixed(4));
                            
                            const updatedReason = `${openTrade.reason || ''}\n\n[TRIPWIRE_ACTIVATED]: Profit reached ${(pnlPercent*100).toFixed(2)}%. SL moved to Break-Even (Paper).`;
                            await supabase.from('trade_logs').update({ sl_price: safeBreakEvenSL, reason: updatedReason }).eq('id', openTrade.id);
                            openTrade.sl_price = safeBreakEvenSL;
                            openTrade.reason = updatedReason;

                            await logAgentActivity(tenantId, "Watchdog", asset, `Paper tripwire hit! Profit at ${(pnlPercent*100).toFixed(2)}%. Moving SL to break-even.`, "TRIPWIRE_HIT");
                            console.log(`[WATCHDOG] Paper tripwire hit for ${asset} at ${(pnlPercent*100).toFixed(2)}% profit. SL moved to break-even.`);

                            await sendDiscordAlert(tenantId, {
                                title: `🛡️ Paper Tripwire Activated: ${asset}`,
                                description: `**Action:** SL moved to Break-Even at $${safeBreakEvenSL}\n**Profit at Trigger:** ${(pnlPercent*100).toFixed(2)}%`,
                                color: 10181046
                            });
                        }

                        // 🟢 PAPER TRAILING SL: Dynamically advance SL as profit increases
                        if (paperTrailStep > 0 && paperTrailActivation > 0 && pnlPercent >= paperTrailActivation) {
                            const assetTrailStep = paperTrailStep / leverage;
                            const dynamicSL = openTrade.side === 'BUY' ? currentPrice * (1 - assetTrailStep) : currentPrice * (1 + assetTrailStep);
                            const safeDynamicSL = parseFloat((Math.round(dynamicSL / tickSize) * tickSize).toFixed(4));
                            
                            let shouldMoveSL = false;
                            if (openTrade.side === 'BUY' && safeDynamicSL > openTrade.sl_price) shouldMoveSL = true;
                            if (openTrade.side === 'SELL' && safeDynamicSL < openTrade.sl_price && openTrade.sl_price !== 0) shouldMoveSL = true;
                            
                            const diff = Math.abs(safeDynamicSL - openTrade.sl_price);
                            if (shouldMoveSL && diff > (tickSize * 10)) {
                                await supabase.from('trade_logs').update({ sl_price: safeDynamicSL }).eq('id', openTrade.id);
                                openTrade.sl_price = safeDynamicSL;

                                await logAgentActivity(tenantId, "Watchdog", asset, `Paper trailing SL triggered. Moving SL to $${safeDynamicSL}.`, "TRAILING_SL_MOVE");
                                console.log(`[WATCHDOG] Paper trailing SL triggered for ${asset}. Moving SL up to $${safeDynamicSL}`);

                                await sendDiscordAlert(tenantId, {
                                    title: `🎯 Paper Trailing SL Updated: ${asset}`,
                                    description: `**New SL:** $${safeDynamicSL}\n**Direction:** ${openTrade.side === 'BUY' ? 'Up' : 'Down'}`,
                                    color: 10181046
                                });
                            }
                        }
                        
                        let triggerType = null;
                        let exactExitPrice = currentPrice;
                        
                        // Check TP trigger (BUY: price >= TP, SELL: price <= TP)
                        if (openTrade.side === 'BUY' && currentPrice >= openTrade.tp_price) {
                            triggerType = 'TAKE_PROFIT';
                            exactExitPrice = openTrade.tp_price;
                        } else if (openTrade.side === 'SELL' && currentPrice <= openTrade.tp_price) {
                            triggerType = 'TAKE_PROFIT';
                            exactExitPrice = openTrade.tp_price;
                        }
                        
                        // Check SL trigger (BUY: price <= SL, SELL: price >= SL)
                        if (!triggerType && openTrade.side === 'BUY' && currentPrice <= openTrade.sl_price) {
                            triggerType = 'STOP_LOSS';
                            exactExitPrice = openTrade.sl_price;
                        } else if (!triggerType && openTrade.side === 'SELL' && currentPrice >= openTrade.sl_price) {
                            triggerType = 'STOP_LOSS';
                            exactExitPrice = openTrade.sl_price;
                        }
                        
                        if (triggerType) {
                            const safeEntryPrice = parseFloat(openTrade.entry_price) || 0;
                            const safeExitPrice = parseFloat(exactExitPrice) || 0;
                            const safeQty = parseFloat(openTrade.qty) || 1;
                            const rawPnl = openTrade.side === 'BUY' 
                                ? (safeExitPrice - safeEntryPrice) * safeQty * multiplier 
                                : (safeEntryPrice - safeExitPrice) * safeQty * multiplier;
                            
                            const updatedReason = openTrade.reason 
                                ? `${openTrade.reason}\n\n[EXIT TRIGGER]: ${triggerType} (PAPER_TRADE_AUTOMATIC)` 
                                : `${triggerType} (PAPER_TRADE_AUTOMATIC)`;
                            
                            const paperCloseSnapshot = { at: new Date().toISOString(), price: safeExitPrice, regime: telemetry.macro_regime_oracle || null };
                            const { error: updateErr } = await supabase.from('trade_logs').update({ 
                                exit_price: safeExitPrice, 
                                pnl: parseFloat(rawPnl.toFixed(4)), 
                                exit_time: new Date().toISOString(), 
                                reason: updatedReason,
                                regime_at_close: telemetry.macro_regime_oracle || null,
                                market_snapshot_at_close: paperCloseSnapshot
                            }).eq('id', openTrade.id);
                            
                            if (updateErr) {
                                console.error("[PAPER TRADE LOG UPDATE FAILED]:", updateErr.message);
                                await logAgentActivity(tenantId, "Watchdog", asset, `Failed to close paper trade ${openTrade.id}: ${updateErr.message}`, "ERROR");
                            } else {
                                await supabase.from('scan_results').insert([{ 
                                    strategy: openTrade.strategy_id || 'MANUAL', 
                                    asset: asset, 
                                    status: 'CLOSED', 
                                    telemetry: { 
                                        status_overlay: `POSITION CLOSED`, 
                                        oracle_reasoning: updatedReason, 
                                        open_pnl: rawPnl.toFixed(4), 
                                        open_position: "NONE" 
                                    } 
                                }]);
                                
                                await logAgentActivity(tenantId, "Watchdog", asset, `Paper trade for ${asset} closed. PnL: ${rawPnl.toFixed(4)}. Trigger: ${triggerType}.`, "POSITION_CLOSED");
                                
                                // 📊 CHART: Paper trade closed — build chart with TP/SL levels (public candle API, no auth needed)
                                const paperCloseChartUrl = await buildWatchdogChart(asset, currentPrice, null, null, openTrade);
                                
                                const entryText = safeEntryPrice ? `\n**Entry Price:** $${safeEntryPrice}` : '';
                                const tpText = openTrade.tp_price ? `\n**Target TP:** $${openTrade.tp_price}` : '';
                                const slText = openTrade.sl_price ? `\n**Target SL:** $${openTrade.sl_price}` : '';
                                
                                await sendDiscordAlert(tenantId, { 
                                    title: `📊 Paper Trade Closed: ${asset}`, 
                                    description: `**Trigger:** ${triggerType}\n**Realized PnL:** $${rawPnl.toFixed(4)}${entryText}${tpText}${slText}\n**Exit Price:** $${safeExitPrice}`, 
                                    color: rawPnl >= 0 ? 5763719 : 15548997,
                                    imageUrl: paperCloseChartUrl
                                });

                                // 🟢 AUTOPSY: Paper trades must receive Hermes analysis just like live trades.
                                try {
                                    const autopsyUrl = getAutopsyUrl();
                                    await fetch(autopsyUrl, {
                                        method: 'POST', headers: { 'Content-Type': 'application/json' },
                                        body: JSON.stringify({
                                            tenant_id: tenantId, asset: asset,
                                            entry_price: safeEntryPrice, exit_price: safeExitPrice,
                                            pnl: rawPnl.toFixed(4),
                                            rolling_ledger: updatedReason, trigger: triggerType,
                                            execution_mode: 'PAPER',
                                            regime_at_close: telemetry.macro_regime_oracle || null,
                                            market_snapshot: paperCloseSnapshot,
                                            working_thesis: paperConfigData?.active_thesis || null,
                                            strategy_id: (openTrade.strategy_id || 'ANY').toUpperCase(),
                                            macro_tf: (paperParams?.macro_tf || 'ANY'),
                                            trigger_tf: (paperParams?.trigger_tf || 'ANY'),
                                            trade_log_id: openTrade?.id || null
                                        })
                                    });
                                } catch (autopsyErr) {
                                    console.error("[WATCHDOG PAPER AUTOPSY TRIGGER FAULT]:", autopsyErr.message);
                                }
                            }
                        }
                    } else {
                        // 🟢 NO TP/SL CONFIGURED: Close orphaned paper trades after 24h and autopsy them.
                        const minutesOpen = (Date.now() - new Date(openTrade.created_at || Date.now()).getTime()) / 60000;
                        const ORPHAN_TIMEOUT_MINUTES = 1440; // 24 hours
                        if (minutesOpen > ORPHAN_TIMEOUT_MINUTES) {
                            // 🟢 PHASE 0.7.2: orphan paper config — fetched here because
                            // paperConfigData is out of scope (declared inside the TP/SL branch).
                            // is_active-first so an inactive legacy duplicate can't shadow the live row.
                            const { data: orphanPaperConfigRows } = await supabase.from('strategy_config').select('*').eq('tenant_id', tenantId).ilike('strategy', openTrade.strategy_id).eq('asset', asset).order('is_active', { ascending: false }).limit(1);
                            const orphanPaperConfigData = orphanPaperConfigRows?.[0] || null;
                            const orphanPaperParams = orphanPaperConfigData?.parameters || {};
                            const safeEntryPrice = parseFloat(openTrade.entry_price) || 0;
                            const safeExitPrice = parseFloat(currentPrice) || 0;
                            const safeQty = parseFloat(openTrade.qty) || 1;
                            const rawPnl = openTrade.side === 'BUY'
                                ? (safeExitPrice - safeEntryPrice) * safeQty
                                : (safeEntryPrice - safeExitPrice) * safeQty;
                            const triggerType = 'ORPHANED_PAPER_TIMEOUT';
                            const updatedReason = `${openTrade.reason || ''}\n\n[EXIT TRIGGER]: ${triggerType} — Paper trade auto-closed after ${Math.round(minutesOpen / 60)}h with no TP/SL.`;

                            const orphanCloseSnapshot = { at: new Date().toISOString(), price: safeExitPrice, regime: telemetry.macro_regime_oracle || null };
                            const { error: updateErr } = await supabase.from('trade_logs').update({
                                exit_price: safeExitPrice,
                                pnl: parseFloat(rawPnl.toFixed(4)),
                                exit_time: new Date().toISOString(),
                                reason: updatedReason,
                                regime_at_close: telemetry.macro_regime_oracle || null,
                                market_snapshot_at_close: orphanCloseSnapshot
                            }).eq('id', openTrade.id);

                            if (updateErr) {
                                console.error("[PAPER ORPHAN CLOSE FAILED]:", updateErr.message);
                            } else {
                                await supabase.from('scan_results').insert([{
                                    strategy: openTrade.strategy_id || 'MANUAL',
                                    asset: asset,
                                    status: 'CLOSED',
                                    telemetry: { status_overlay: 'POSITION CLOSED (ORPHAN)', oracle_reasoning: updatedReason, open_pnl: rawPnl.toFixed(4), open_position: 'NONE' }
                                }]);
                                await logAgentActivity(tenantId, "Watchdog", asset, `Orphaned paper trade ${openTrade.id} auto-closed after ${Math.round(minutesOpen / 60)}h. PnL: $${rawPnl.toFixed(4)}.`, "POSITION_CLOSED");

                                // 🟢 AUTOPSY: Every paper trade gets analyzed, even orphans.
                                try {
                                    const autopsyUrl = getAutopsyUrl();
                                    await fetch(autopsyUrl, {
                                        method: 'POST', headers: { 'Content-Type': 'application/json' },
                                        body: JSON.stringify({
                                            tenant_id: tenantId, asset: asset,
                                            entry_price: safeEntryPrice, exit_price: safeExitPrice,
                                            pnl: rawPnl.toFixed(4),
                                            rolling_ledger: updatedReason, trigger: triggerType,
                                            execution_mode: 'PAPER',
                                            regime_at_close: telemetry.macro_regime_oracle || null,
                                            market_snapshot: orphanCloseSnapshot,
                                            working_thesis: orphanPaperConfigData?.active_thesis || null,
                                            strategy_id: (openTrade.strategy_id || 'ANY').toUpperCase(),
                                            macro_tf: (orphanPaperParams?.macro_tf || 'ANY'),
                                            trigger_tf: (orphanPaperParams?.trigger_tf || 'ANY'),
                                            trade_log_id: openTrade?.id || null
                                        })
                                    });
                                } catch (autopsyErr) {
                                    console.error("[WATCHDOG ORPHAN AUTOPSY TRIGGER FAULT]:", autopsyErr.message);
                                }

                                await sendDiscordAlert(tenantId, {
                                    title: `🕐 Orphaned Paper Trade Closed: ${asset}`,
                                    description: `**Trigger:** ${triggerType}\n**Open Duration:** ${Math.round(minutesOpen / 60)}h\n**Realized PnL:** $${rawPnl.toFixed(4)}\n**Exit Price:** $${safeExitPrice}`,
                                    color: rawPnl >= 0 ? 5763719 : 15548997
                                });
                            }
                        } else {
                            await logAgentActivity(tenantId, "Watchdog", asset, `Paper trade ${openTrade.id} has no TP/SL configured. Current price: $${currentPrice}. Open for ${Math.round(minutesOpen)}m.`, "INFO");
                        }
                    }
                }
            } // end for
            // AM58 7c — reached the end without a fault: mark a successful sweep
            // and re-arm the dead-man alert for the next outage.
            markSweepSuccess(tenantId);
        } catch (err) {
            console.error("[WATCHDOG FAULT]:", err.message);
            await logAgentActivity(tenantId, "Watchdog", "N/A", `WATCHDOG worker encountered a fault: ${err.message}`, "ERROR");
        }
    } finally {
        inFlight.delete(tenantId);
    }
} // end sweepOpenTrades

async function logAgentActivity(tenant_id, agent_name, asset, log_message, log_type = 'INFO') {
    try {
        const { error } = await supabase.from('agent_session_logs').insert([
            { tenant_id, agent_name, asset, log_message, log_type, timestamp: new Date().toISOString() }
        ]);
        if (error) {
            console.error("[WATCHDOG LOGGING ERROR]: Failed to log agent activity:", error.message);
        }
    } catch (err) {
        console.error("[WATCHDOG LOGGING FATAL]: Uncaught error in logAgentActivity:", err.message);
    }
}