// workers/sniper.js
import { createClient } from '@supabase/supabase-js';
import { cbRequest, generateCoinbaseToken } from '../lib/providers/coinbase.js';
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

import { evaluateStrategy } from '../lib/strategy-router.js';
import { executeTradeMCP } from '../lib/execute-trade-mcp.js'; 
import { isTenantBillingActive, deactivateTenantStrategies } from '../lib/tenant-context.js';
import { registerTimer, registerStopHook, stopWorkerTimers, firstSweepDelayMs } from '../lib/worker-registry.js';
// 🟢 NEXUS intelligence layers (Phase D)
import { getCalibrationPriors } from '../lib/calibration-engine.js';
import { getModelPrediction } from '../lib/predictive-regression.js';
import { getRegimeTransitions } from '../lib/regime-transitions.js';
import { getMicrostructureChange, classifyArchetype } from '../lib/microstructure-detector.js';
// 🟢 PUSH AM53 — regime-conditional execution params (pure resolver).
import { resolveRegimeParams } from '../lib/regime-params.js';
// 🟢 PUSH AM61 — repetition-aware mistake learning (pure helpers).
import { rebalanceRecall, decayBonusPoints, normalizeTags, DESCRIPTIVE_ONLY_TAG } from '../lib/mistake-learning.js';
// 🟢 AM63 (Push 5) — Kraken Futures (apiv3) REST marks + the shared candle bridge.
// The sniper is venue-blind (Coinbase WS hot-wire + Coinbase candles/book only), so
// non-Coinbase venues never tick. This push adds a REST polling lane for KRF ids and
// a LOUD skip for KRX ids (no scanner data exists yet). NO WebSocket for KRF this push.
import { getKrakenTickers, resolveKrakenFuturesProduct, getKrakenOrderBook, summarizeKrakenBook } from '../lib/providers/kraken-futures.js';
import { fetchCandles, resolveGranularity } from '../lib/candles.js';
// 🟢 AM68 hotfix 2 — Kraken SPOT (`-SPOT-KRS`) REST marks + REAL book. The sniper had
// NO -SPOT-KRS recognition at all: krakenspot strategies fell through to the Coinbase
// default candle path (a KRS id → HTTP failure), the asset never ticked, and the
// strategy was dormant forever (no scans → no agent_session_logs → empty audit tab).
import { getKrakenSpotTickers, resolveKrakenSpotProduct, getKrakenSpotOrderBook, summarizeKrakenSpotBook } from '../lib/providers/kraken-spot.js';
// 🟢 AM75 — Lane×Regime Gate (pure verdict fn; the evidence reads + BLOCK writes live in the sniper).
import { decideGate, GATE_DEFAULTS, pickGateSample } from '../lib/regime-gate.js';
// 🟢 AM87 — Regime-conditional strategy router (pure selector + pure labeler).
import { buildExtendedLabeler } from '../lib/regime-labeler-extended.js';
import { computeRouterLiveEvidence, selectRegimeWinner, ROUTER_DEFAULTS } from '../lib/regime-strategy-selector.js';

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY,
  { 
    global: { WebSocket: ResilientWebSocket },
    realtime: { transport: ResilientWebSocket }
  }
);

const getAssetMetrics = (symbol) => {
    let multiplier = 1.0;
    let tickSize = 0.01;
    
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

// 🟢 THE FIX: Rate Limiter & Caching for Coinbase API
const requestQueue = [];
let processingQueue = false;
const candleCache = new Map();
const CACHE_TTL = 30000; // 30 seconds
const MAX_RPS = 8; // Max requests per second

async function processRequestQueue() {
    if (processingQueue) return;
    processingQueue = true;
    
    while (requestQueue.length > 0) {
        const batch = requestQueue.splice(0, MAX_RPS);
        const startTime = Date.now();
        
        await Promise.all(batch.map(fn => fn()));
        
        const elapsed = Date.now() - startTime;
        if (elapsed < 1000) {
            await new Promise(resolve => setTimeout(resolve, 1000 - elapsed));
        }
    }
    
    processingQueue = false;
}

async function fetchCoinbaseData(asset, granularity, apiKey, secret) {
  const cacheKey = `${asset}_${granularity}`;
  const cached = candleCache.get(cacheKey);
  
  if (cached && (Date.now() - cached.timestamp) < CACHE_TTL) {
    return cached.data;
  }

  return new Promise((resolve, reject) => {
    requestQueue.push(async () => {
      try {
        const safeGranularity = (granularity || 'ONE_HOUR').toUpperCase().replace(' ', '_');
        let coinbaseProduct = asset.toUpperCase().trim();
        if (!coinbaseProduct.includes('-')) {
            if (coinbaseProduct.endsWith('USDT')) coinbaseProduct = coinbaseProduct.replace('USDT', '-USDT');
            else if (coinbaseProduct.endsWith('USD')) coinbaseProduct = coinbaseProduct.replace('USD', '-USD');
            else if (coinbaseProduct.endsWith('PERP')) coinbaseProduct = coinbaseProduct.replace('PERP', '-PERP');
        }
        const path = `/api/v3/brokerage/products/${coinbaseProduct}/candles`;
        const end = Math.floor(Date.now() / 1000);

        let secondsPerCandle = 3600;
        if (safeGranularity === 'ONE_MINUTE') secondsPerCandle = 60;
        else if (safeGranularity === 'FIVE_MINUTE') secondsPerCandle = 300;
        else if (safeGranularity === 'FIFTEEN_MINUTE') secondsPerCandle = 900;
        else if (safeGranularity === 'THIRTY_MINUTE') secondsPerCandle = 1800;
        else if (safeGranularity === 'ONE_HOUR') secondsPerCandle = 3600;
        else if (safeGranularity === 'TWO_HOUR') secondsPerCandle = 7200;
        else if (safeGranularity === 'SIX_HOUR') secondsPerCandle = 21600;
        else if (safeGranularity === 'ONE_DAY') secondsPerCandle = 86400;

        const start = end - (secondsPerCandle * 300); 
        const token = generateCoinbaseToken('GET', path, apiKey, secret);

        const resp = await cbRequest({ token: `${token}`, method: 'GET', path: `${path}?start=${start}&end=${end}&granularity=${safeGranularity}` });
        if (!resp.ok) throw new Error(`Coinbase HTTP ${resp.status}`); 
        const data = await resp.json();
        const result = data.candles?.map(c => ({ time: Math.floor(Number(c.start)), open: c.open ? parseFloat(c.open) : parseFloat(c.close), close: parseFloat(c.close), high: parseFloat(c.high), low: parseFloat(c.low), volume: parseFloat(c.volume) })).reverse();

        // 🟢 PUSH AM52g — closed-bar parity: drop the FORMING bar. The fetch uses
        // end=now, so the newest candle is still in progress; the backtester only
        // ever sees closed bars. Keep bars whose close time has passed (a missing
        // `start` is kept rather than nuking the array).
        const nowSec = Math.floor(Date.now() / 1000);
        const closedResult = (result || []).filter(c => !Number.isFinite(c.time) || c.time + secondsPerCandle <= nowSec);

        // Cache the result
        candleCache.set(cacheKey, { data: closedResult, timestamp: Date.now() });
        
        resolve(closedResult);
      } catch (err) { 
        reject(err); 
      }
    });
    
    processRequestQueue();
  });
}

// 🟢 AM63 (Push 5) — venue lane detection. The sniper's Coinbase WS hot-wire only
// ever ticks Coinbase product ids, so a non-Coinbase strategy is dormant forever.
// These helpers let the sweep source candles/marks from the RIGHT venue.
const isKrakenFuturesId = (asset) => String(asset || '').toUpperCase().includes('-PERP-KRF');
const isKrakenId = (asset) => String(asset || '').toUpperCase().includes('-PERP-KRX');
// 🟢 AM68 hotfix 2 — Kraken SPOT (+ margin) ids. Without this the sweep had NO
// recognition of -SPOT-KRS: the id fell through to the Coinbase default candle path
// (/api/v3/brokerage/products/{id}/candles with a KRS id → fails), the asset never
// ticked, and the strategy was dormant forever — no scans, no agent_session_logs,
// empty audit tab. Every krakenspot asset was affected.
const isKrakenSpotId = (asset) => String(asset || '').toUpperCase().includes('-SPOT-KRS');

// 🟢 AM63 (Push 5) — KRF candles via the EXISTING lib/candles.js bridge (it already
// routes -PERP-KRF ids to real Kraken OHLC — do NOT duplicate the backend). Returns
// the SAME { time, open, high, low, close, volume } shape fetchCoinbaseData returns,
// with the SAME closed-bar parity filter (drop the forming bar).
async function fetchKrakenFuturesCandles(asset, granularity) {
    const { granularitySeconds } = resolveGranularity(granularity || 'ONE_HOUR');
    const end = Math.floor(Date.now() / 1000);
    const start = end - granularitySeconds * 300;
    let candles = [];
    try {
        candles = await fetchCandles({ product: asset, granularitySeconds, startEpoch: start, endEpoch: end });
    } catch (e) {
        console.warn(`[AM63] KRF candle fetch failed for ${asset} @${granularitySeconds}s: ${e.message}`);
        return [];
    }
    const nowSec = Math.floor(Date.now() / 1000);
    return (candles || []).filter(c => !Number.isFinite(c.time) || c.time + granularitySeconds <= nowSec);
}

// 🟢 AM63 (Push 5) — KRF marks (bid/ask/last) via REST polling. NO WebSocket this
// push (the socket stack ships with the live push). Never blocks a sweep: any
// failure returns null and the caller skips the asset LOUD.
async function fetchKrakenFuturesMark(asset) {
    try {
        const product = await resolveKrakenFuturesProduct(String(asset).toUpperCase().trim());
        if (!product || product.error) {
            console.warn(`[AM63] KRF product unresolved for ${asset}: ${product?.error || 'no product'}`);
            return null;
        }
        const tickers = await getKrakenTickers({ symbols: [product.nativeSymbol] });
        const row = tickers ? tickers[product.nativeSymbol] : null;
        if (!row) return null;
        const last = parseFloat(row.markPrice ?? row.last);
        if (!Number.isFinite(last) || last <= 0) return null;
        return {
            last,
            bid: Number.isFinite(parseFloat(row.bid)) ? parseFloat(row.bid) : null,
            ask: Number.isFinite(parseFloat(row.ask)) ? parseFloat(row.ask) : null,
            nativeSymbol: product.nativeSymbol,
        };
    } catch (e) {
        console.warn(`[AM63] KRF mark fetch failed for ${asset}: ${e.message}`);
        return null;
    }
}

// 🟢 AM68 hotfix 2 — KRS candles via the EXISTING lib/candles.js bridge (it already
// routes -SPOT-KRS ids to real Kraken OHLC — do NOT duplicate the backend). Same
// doctrine as the KRF comment above: returns the SAME { time, open, high, low, close,
// volume } shape fetchCoinbaseData returns, with the SAME closed-bar parity filter
// (drop the forming bar). An empty array is a LOUD data failure at the call site.
async function fetchKrakenSpotCandles(asset, granularity) {
    const { granularitySeconds } = resolveGranularity(granularity || 'ONE_HOUR');
    const end = Math.floor(Date.now() / 1000);
    const start = end - granularitySeconds * 300;
    let candles = [];
    try {
        candles = await fetchCandles({ product: asset, granularitySeconds, startEpoch: start, endEpoch: end });
    } catch (e) {
        console.warn(`[AM68] KRS candle fetch failed for ${asset} @${granularitySeconds}s: ${e.message}`);
        return [];
    }
    const nowSec = Math.floor(Date.now() / 1000);
    return (candles || []).filter(c => !Number.isFinite(c.time) || c.time + granularitySeconds <= nowSec);
}

// 🟢 AM68 hotfix 2 — KRS marks (bid/ask/last) via REST polling. NO WebSocket (same
// shape as the KRF marks lane). getKrakenSpotTickers is altname-keyed after hotfix 1,
// so the lookup uses the resolved nativeSymbol. Never blocks a sweep: any failure
// returns null and the caller skips the asset LOUD.
async function fetchKrakenSpotMark(asset) {
    try {
        const product = await resolveKrakenSpotProduct(String(asset).toUpperCase().trim());
        if (!product || product.error) {
            console.warn(`[AM68] KRS product unresolved for ${asset}: ${product?.error || 'no product'}`);
            return null;
        }
        const tickers = await getKrakenSpotTickers({ symbols: [product.nativeSymbol] });
        const row = tickers ? tickers[product.nativeSymbol] : null;
        if (!row) return null;
        const last = parseFloat(row.last);
        if (!Number.isFinite(last) || last <= 0) return null;
        return {
            last,
            bid: Number.isFinite(parseFloat(row.bid)) ? parseFloat(row.bid) : null,
            ask: Number.isFinite(parseFloat(row.ask)) ? parseFloat(row.ask) : null,
            nativeSymbol: product.nativeSymbol,
        };
    } catch (e) {
        console.warn(`[AM68] KRS mark fetch failed for ${asset}: ${e.message}`);
        return null;
    }
}

// 🟢 AM68 hotfix 2 — KRS microstructure. Mirrors fetchKrakenFuturesMicrostructure
// (venue candles + venue mark + the venue's OWN book) so the liquidity map is real
// instead of a lie of zeros. Degrades to the empty shape on failure — never a
// fabricated zero-walls read.
async function fetchKrakenSpotMicrostructure(asset, triggerCandles, macroCandles) {
    try {
        let typicalPriceVolume = 0; let totalVolume = 0; let trueRanges = []; let cvd = 0;
        const cvdCandles = triggerCandles.slice(-50);
        for (let i = 0; i < cvdCandles.length; i++) {
            const c = cvdCandles[i]; const range = c.high - c.low;
            let openPrice = c.open;
            if (isNaN(openPrice) || openPrice === undefined) { openPrice = i > 0 ? cvdCandles[i - 1].close : c.close; }
            if (range > 0) { cvd += c.volume * ((c.close - openPrice) / range); }
        }
        for (let i = 1; i < triggerCandles.length; i++) {
            const c = triggerCandles[i]; const prev = triggerCandles[i - 1];
            typicalPriceVolume += ((c.high + c.low + c.close) / 3) * c.volume; totalVolume += c.volume;
            trueRanges.push(Math.max(c.high - c.low, Math.abs(c.high - prev.close), Math.abs(c.low - prev.close)));
        }
        const vwap = totalVolume > 0 ? typicalPriceVolume / totalVolume : triggerCandles[triggerCandles.length - 1].close;
        const atr = trueRanges.length > 0 ? trueRanges.slice(-14).reduce((a, b) => a + b, 0) / Math.min(14, trueRanges.length) : 0;
        const currentPrice = triggerCandles[triggerCandles.length - 1].close;

        let macro_cvd = 0; const macroCvdCandles = macroCandles.slice(-50);
        for (let i = 0; i < macroCvdCandles.length; i++) {
            const c = macroCvdCandles[i]; const range = c.high - c.low;
            let openPrice = c.open;
            if (isNaN(openPrice) || openPrice === undefined) { openPrice = i > 0 ? macroCvdCandles[i - 1].close : c.close; }
            if (range > 0) { macro_cvd += c.volume * ((c.close - openPrice) / range); }
        }

        let minPrice = Infinity; let maxPrice = -Infinity; const pocCandles = macroCandles.slice(-150);
        pocCandles.forEach(c => { if (c.low < minPrice) minPrice = c.low; if (c.high > maxPrice) maxPrice = c.high; });
        const numBuckets = 50; const bucketSize = (maxPrice - minPrice) / numBuckets;
        const volumeProfile = new Array(numBuckets).fill(0);
        pocCandles.forEach(c => {
            const typicalPrice = (c.high + c.low + c.close) / 3;
            let bucketIndex = Math.floor((typicalPrice - minPrice) / bucketSize);
            if (bucketIndex >= numBuckets) bucketIndex = numBuckets - 1;
            if (bucketIndex < 0) bucketIndex = 0;
            volumeProfile[bucketIndex] += c.volume;
        });
        let peaks = [];
        for (let i = 1; i < numBuckets - 1; i++) {
            if (volumeProfile[i] > volumeProfile[i - 1] && volumeProfile[i] > volumeProfile[i + 1]) {
                peaks.push({ price: minPrice + (i * bucketSize) + (bucketSize / 2), volume: volumeProfile[i] });
            }
        }
        peaks.sort((a, b) => b.volume - a.volume);
        const macro_poc = peaks.length > 0 ? peaks[0].price : currentPrice;
        let upper_macro_node = null; let lower_macro_node = null;
        const upperPeaks = peaks.filter(p => p.price > currentPrice);
        if (upperPeaks.length > 0) upper_macro_node = upperPeaks[0].price;
        const lowerPeaks = peaks.filter(p => p.price < currentPrice);
        if (lowerPeaks.length > 0) lower_macro_node = lowerPeaks[0].price;

        // Venue mark for best_bid/best_ask (REST ticker).
        const mark = await fetchKrakenSpotMark(asset);
        const bestBid = mark?.bid ?? null;
        const bestAsk = mark?.ask ?? null;

        // REAL book: walls/spread/imbalance from the venue's own Depth endpoint.
        let orderBook = { bids_50_levels: "0.00", asks_50_levels: "0.00", imbalance: "BEARISH", largest_bid_walls: [], largest_ask_walls: [] };
        try {
            const product = await resolveKrakenSpotProduct(String(asset).toUpperCase().trim());
            if (!product?.error && product.nativeSymbol) {
                const bookResp = await getKrakenSpotOrderBook(product.nativeSymbol, 50);
                if (bookResp.ok) {
                    const bookJson = await bookResp.json();
                    const summary = await summarizeKrakenSpotBook(bookJson?.result || {});
                    // summarizeKrakenSpotBook returns SINGULAR walls; the map wants top-3 arrays.
                    orderBook = {
                        bids_50_levels: summary.immediate_bids.toFixed(2),
                        asks_50_levels: summary.immediate_asks.toFixed(2),
                        imbalance: summary.imbalance,
                        largest_bid_walls: summary.largest_bid_wall?.size > 0 ? [summary.largest_bid_wall] : [],
                        largest_ask_walls: summary.largest_ask_wall?.size > 0 ? [summary.largest_ask_wall] : [],
                    };
                }
            }
        } catch (bookErr) {
            console.warn(`[AM68] KRS book fetch failed for ${asset}: ${bookErr.message}`);
        }

        return {
            macro_regime: 'CHOP',
            indicators: {
                current_vwap: vwap.toFixed(2), current_atr: atr.toFixed(2), current_cvd: cvd.toFixed(2),
                macro_cvd: macro_cvd.toFixed(2), macro_poc: macro_poc.toFixed(2),
                upper_macro_node: upper_macro_node ? upper_macro_node.toFixed(2) : "None", lower_macro_node: lower_macro_node ? lower_macro_node.toFixed(2) : "None"
            },
            crossAsset: { sp500: null, dxy: null },
            best_bid: bestBid ? bestBid.toFixed(2) : null, best_ask: bestAsk ? bestAsk.toFixed(2) : null,
            orderBook,
            derivativesData: { spot_price: currentPrice.toFixed(2), futures_price: currentPrice.toFixed(2), basis_premium_percent: "0.0000" }
        };
    } catch (e) {
        console.warn(`[AM68] KRS microstructure failed for ${asset}: ${e.message}`);
        return { indicators: {}, crossAsset: {}, orderBook: {}, derivativesData: {}, best_bid: null, best_ask: null };
    }
}

// 🟢 AM63 (Push 6) — the KRF scan's LIQUIDITY MAP stops being a lie of zeros: the
// REAL Kraken book feeds walls/spread/imbalance (getKrakenOrderBook + the PURE
// summarizeKrakenBook — the SAME shape the Coinbase path feeds the map). One extra
// call per 30s tick per KRF asset is inside the 500/10s budget; the try/catch below
// still degrades to the empty shape on failure.
async function fetchKrakenFuturesMicrostructure(asset, triggerCandles, macroCandles) {
    try {
        let typicalPriceVolume = 0; let totalVolume = 0; let trueRanges = []; let cvd = 0;
        const cvdCandles = triggerCandles.slice(-50);
        for (let i = 0; i < cvdCandles.length; i++) {
            const c = cvdCandles[i]; const range = c.high - c.low;
            let openPrice = c.open;
            if (isNaN(openPrice) || openPrice === undefined) { openPrice = i > 0 ? cvdCandles[i - 1].close : c.close; }
            if (range > 0) { cvd += c.volume * ((c.close - openPrice) / range); }
        }
        for (let i = 1; i < triggerCandles.length; i++) {
            const c = triggerCandles[i]; const prev = triggerCandles[i - 1];
            typicalPriceVolume += ((c.high + c.low + c.close) / 3) * c.volume; totalVolume += c.volume;
            trueRanges.push(Math.max(c.high - c.low, Math.abs(c.high - prev.close), Math.abs(c.low - prev.close)));
        }
        const vwap = totalVolume > 0 ? typicalPriceVolume / totalVolume : triggerCandles[triggerCandles.length - 1].close;
        const atr = trueRanges.length > 0 ? trueRanges.slice(-14).reduce((a, b) => a + b, 0) / Math.min(14, trueRanges.length) : 0;
        const currentPrice = triggerCandles[triggerCandles.length - 1].close;

        let macro_cvd = 0; const macroCvdCandles = macroCandles.slice(-50);
        for (let i = 0; i < macroCvdCandles.length; i++) {
            const c = macroCvdCandles[i]; const range = c.high - c.low;
            let openPrice = c.open;
            if (isNaN(openPrice) || openPrice === undefined) { openPrice = i > 0 ? macroCvdCandles[i - 1].close : c.close; }
            if (range > 0) { macro_cvd += c.volume * ((c.close - openPrice) / range); }
        }

        let minPrice = Infinity; let maxPrice = -Infinity; const pocCandles = macroCandles.slice(-150);
        pocCandles.forEach(c => { if (c.low < minPrice) minPrice = c.low; if (c.high > maxPrice) maxPrice = c.high; });
        const numBuckets = 50; const bucketSize = (maxPrice - minPrice) / numBuckets;
        const volumeProfile = new Array(numBuckets).fill(0);
        pocCandles.forEach(c => {
            const typicalPrice = (c.high + c.low + c.close) / 3;
            let bucketIndex = Math.floor((typicalPrice - minPrice) / bucketSize);
            if (bucketIndex >= numBuckets) bucketIndex = numBuckets - 1;
            if (bucketIndex < 0) bucketIndex = 0;
            volumeProfile[bucketIndex] += c.volume;
        });
        let peaks = [];
        for (let i = 1; i < numBuckets - 1; i++) {
            if (volumeProfile[i] > volumeProfile[i - 1] && volumeProfile[i] > volumeProfile[i + 1]) {
                peaks.push({ price: minPrice + (i * bucketSize) + (bucketSize / 2), volume: volumeProfile[i] });
            }
        }
        peaks.sort((a, b) => b.volume - a.volume);
        const macro_poc = peaks.length > 0 ? peaks[0].price : currentPrice;
        let upper_macro_node = null; let lower_macro_node = null;
        const upperPeaks = peaks.filter(p => p.price > currentPrice);
        if (upperPeaks.length > 0) upper_macro_node = upperPeaks[0].price;
        const lowerPeaks = peaks.filter(p => p.price < currentPrice);
        if (lowerPeaks.length > 0) lower_macro_node = lowerPeaks[0].price;

        // Venue mark for best_bid/best_ask (REST ticker).
        const mark = await fetchKrakenFuturesMark(asset);
        const bestBid = mark?.bid ?? null;
        const bestAsk = mark?.ask ?? null;

        // 🟢 AM63 (Push 6) — REAL book: walls/spread/imbalance from the venue's own
        // order book (query-param form, probe-pinned). Degrades to the empty shape
        // via the try/catch below on failure — never a fabricated zero-walls read.
        let orderBook = { bids_50_levels: "0.00", asks_50_levels: "0.00", imbalance: "BEARISH", largest_bid_walls: [], largest_ask_walls: [] };
        try {
            const product = await resolveKrakenFuturesProduct(String(asset).toUpperCase().trim());
            if (!product?.error && product.nativeSymbol) {
                const bookResp = await getKrakenOrderBook({ nativeSymbol: product.nativeSymbol });
                if (bookResp.ok) {
                    const bookJson = await bookResp.json();
                    orderBook = summarizeKrakenBook(bookJson?.orderBook || {}, { topN: 3, levelsN: 50 });
                }
            }
        } catch (bookErr) {
            console.warn(`[AM63] KRF book fetch failed for ${asset}: ${bookErr.message}`);
        }

        return {
            macro_regime: 'CHOP',
            indicators: {
                current_vwap: vwap.toFixed(2), current_atr: atr.toFixed(2), current_cvd: cvd.toFixed(2),
                macro_cvd: macro_cvd.toFixed(2), macro_poc: macro_poc.toFixed(2),
                upper_macro_node: upper_macro_node ? upper_macro_node.toFixed(2) : "None", lower_macro_node: lower_macro_node ? lower_macro_node.toFixed(2) : "None"
            },
            crossAsset: { sp500: null, dxy: null },
            best_bid: bestBid ? bestBid.toFixed(2) : null, best_ask: bestAsk ? bestAsk.toFixed(2) : null,
            orderBook,
            derivativesData: { spot_price: currentPrice.toFixed(2), futures_price: currentPrice.toFixed(2), basis_premium_percent: "0.0000" }
        };
    } catch (e) {
        console.warn(`[AM63] KRF microstructure failed for ${asset}: ${e.message}`);
        return { indicators: {}, crossAsset: {}, orderBook: {}, derivativesData: {}, best_bid: null, best_ask: null };
    }
}

// 🟢 Helper functions required by the Sniper
const getCVDSequence = (candles, sequenceLength = 5) => {
    if (!candles || candles.length === 0) return [];
    const seq = [];
    const targetCandles = candles.slice(-sequenceLength);
    for (let i = 0; i < targetCandles.length; i++) {
        const c = targetCandles[i];
        const range = c.high - c.low;
        let openPrice = c.open !== undefined && !isNaN(c.open) ? c.open : c.close; 
        let cvd = 0;
        if (range > 0) {
            cvd = c.volume * ((c.close - openPrice) / range);
        }
        seq.push(parseFloat(cvd.toFixed(2)));
    }
    return seq;
};

// 🟢 PUSH AM5: Tier 3 fuel — live CoinGlass OI + OI-weighted funding for the
// UNDERLYING market. Replaces the frozen synthetic-venue OI gate with real
// quadrant math. CoinGlass-only, current macro-TF window (~1 day lookback).
// Non-fatal: any failure returns null → Tier 3 stays neutral evidence, not a veto.
async function fetchCoinGlass(symbolSpot, macroTf) {
    // Base-symbol resolution mirrors mcp-gateway.js CDE_TO_BASE normalization —
    // synthetic CDE codes (BIP-20DEC30-CDE etc.) map to the underlying asset.
    const CDE_TO_BASE = {
        BIT: 'BTC', BIP: 'BTC', ETP: 'ETH',
        SLP: 'SOL', DOP: 'DOGE',
        LCP: 'LTC', AVP: 'AVAX',
        LNP: 'LINK', XPP: 'XRP',
    };
    let base = String(symbolSpot || '').toUpperCase().trim()
        .replace(/(-PERP-INTX|-PERP|-INTX|-CDE|-USDT|-USDC|-USD)/g, '')
        .split('-')[0];
    base = CDE_TO_BASE[base] || base;
    const interval = ({ ONE_HOUR: '1h', THIRTY_MINUTE: '30m', FOUR_HOUR: '4h', FIFTEEN_MINUTE: '15m', FIVE_MINUTE: '5m' })[macroTf] || '1h';
    try {
        const H = { 'CG-API-KEY': process.env.COINGLASS_API_KEY, accept: 'application/json' };
        const oi = await fetch(`https://open-api-v4.coinglass.com/api/futures/open-interest/aggregated-history?symbol=${base}&interval=${interval}`, { headers: H });
        if (!oi.ok) { console.error(`[CG] OI ${base}: HTTP ${oi.status}`); return null; }
        const oiSeries = (await oi.json())?.data || [];
        const fr = await fetch(`https://open-api-v4.coinglass.com/api/futures/funding-rate/oi-weight-history?symbol=${base}&interval=${interval}&limit=3`, { headers: H });
        const frSeries = fr.ok ? ((await fr.json())?.data || []) : [];
        const oiNow = parseFloat(oiSeries[oiSeries.length - 1]?.close);
        const oi24h = parseFloat(oiSeries[Math.max(0, oiSeries.length - 25)]?.close);
        const frNow = parseFloat(frSeries[frSeries.length - 1]?.close);
        if (!Number.isFinite(oiNow)) return null;
        return {
            cg_symbol: base,
            cg_interval: interval,
            cg_oi_close: oiNow,
            cg_oi_delta_24h: Number.isFinite(oi24h) && oi24h ? (oiNow - oi24h) / oi24h : null,
            cg_oi_series: oiSeries.slice(-24).map(c => ({ t: c.time, oi: parseFloat(c.close) })),
            cg_funding_oi_weighted: Number.isFinite(frNow) ? frNow : null
        };
    } catch (e) { console.error('[CG] fetch failed:', e.message); return null; }
}

// 🟢 PUSH AM8: sniper stamp — precompute the quadrant so the agent stops eyeballing
// raw series. price24h direction (from macro candles) × cg_oi_delta_24h →
// FUNDED_RALLY | SQUEEZE | FUNDED_BREAKDOWN | FLUSH | NO_FUEL (flat <1% = NO_FUEL).
// The thesis should READ cg_quadrant, not re-derive 'delta_oi = 0'.
function computeCgQuadrant(price24hDelta, oiDelta24h) {
    const FLAT = 0.01; // <1% move on either leg = no fuel
    const p = Number.isFinite(price24hDelta) ? price24hDelta : null;
    const o = Number.isFinite(oiDelta24h) ? oiDelta24h : null;
    if (p === null || o === null || Math.abs(p) < FLAT || Math.abs(o) < FLAT) return 'NO_FUEL';
    if (p > 0 && o > 0) return 'FUNDED_RALLY';
    if (p > 0 && o < 0) return 'SQUEEZE';
    if (p < 0 && o > 0) return 'FUNDED_BREAKDOWN';
    return 'FLUSH'; // p < 0 && o < 0
}

// 24h price delta from macro candles (close now vs close ~24h back).
function computePrice24hDelta(macroCandles) {
    try {
        if (!Array.isArray(macroCandles) || macroCandles.length < 2) return null;
        const now = parseFloat(macroCandles[macroCandles.length - 1]?.close);
        // Walk back until we're >= 24h from the last candle close.
        const lastT = parseFloat(macroCandles[macroCandles.length - 1]?.time || macroCandles[macroCandles.length - 1]?.t) || 0;
        let past = null;
        for (let i = macroCandles.length - 1; i >= 0; i--) {
            const t = parseFloat(macroCandles[i]?.time || macroCandles[i]?.t) || 0;
            if (lastT - t >= 86400) { past = parseFloat(macroCandles[i]?.close); break; }
        }
        if (!Number.isFinite(now) || !Number.isFinite(past) || !past) return null;
        return (now - past) / past;
    } catch (e) { return null; }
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

async function fetchMacroAsset(ticker) {
    try {
        const resp = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${ticker}?interval=1m&range=1d`, { headers: { 'User-Agent': 'Mozilla/5.0' } });
        if (resp.ok) {
            const data = await resp.json();
            const closes = data.chart.result[0].indicators.quote[0].close.filter(p => p !== null);
            return parseFloat(closes[closes.length - 1].toFixed(2));
        }
        return null;
    } catch (e) { return null; }
}

// ── TF CANON (Phase 0.13) — TF-derived evaluation cadence ──
const TF_SECONDS = {
    ONE_MINUTE: 60, FIVE_MINUTE: 300, FIFTEEN_MINUTE: 900, THIRTY_MINUTE: 1800,
    ONE_HOUR: 3600, TWO_HOUR: 7200, SIX_HOUR: 21600, ONE_DAY: 86400
};
function getEvalIntervalMs(triggerTf) {
    const secs = TF_SECONDS[(triggerTf || 'FIVE_MINUTE').toUpperCase()] || 300;
    return Math.min(Math.max(secs * 1000 / 6, 60000), 3600000);  // clamp [60s, 1h]
}

// 🟢 PUSH AM52i — newest CLOSED bar open time (ISO) for the trigger TF. The
// sniper evaluates on a wall-clock cadence and treats the latest candle as
// current, so this derives the boundary of the bar that has just closed:
// floor(now / tfSec) * tfSec - tfSec. Pairs with AM52g dedup.
function newestClosedBarOpenTime(triggerTf, nowMs = Date.now()) {
    const secs = TF_SECONDS[(triggerTf || 'FIVE_MINUTE').toUpperCase()] || 300;
    const nowSec = Math.floor(nowMs / 1000);
    const closedOpenSec = Math.floor(nowSec / secs) * secs - secs;
    return new Date(closedOpenSec * 1000).toISOString();
}

// 🟢 Shared microstructure helpers — used for BOTH the config-TF microstructure
// and the FIXED-TF canon regime computation (Phase 0.11 Hazard 2/3).
function computeCandleCvd(candles, window = 50) {
    let cvd = 0;
    const slice = (candles || []).slice(-window);
    for (let i = 0; i < slice.length; i++) {
        const c = slice[i]; const range = c.high - c.low;
        let openPrice = c.open;
        if (isNaN(openPrice) || openPrice === undefined) { openPrice = i > 0 ? slice[i-1].close : c.close; }
        if (range > 0) { cvd += c.volume * ((c.close - openPrice) / range); }
    }
    return cvd;
}

function computeAtr(candles, period = 14) {
    const trueRanges = [];
    for (let i = 1; i < (candles || []).length; i++) {
        const c = candles[i]; const prev = candles[i-1];
        trueRanges.push(Math.max(c.high - c.low, Math.abs(c.high - prev.close), Math.abs(c.low - prev.close)));
    }
    return trueRanges.length > 0 ? trueRanges.slice(-period).reduce((a, b) => a + b, 0) / Math.min(period, trueRanges.length) : 0;
}

function computeVolumeProfile(macroCandles, currentPrice) {
    let minPrice = Infinity; let maxPrice = -Infinity; const pocCandles = (macroCandles || []).slice(-150);
    pocCandles.forEach(c => { if (c.low < minPrice) minPrice = c.low; if (c.high > maxPrice) maxPrice = c.high; });
    if (!isFinite(minPrice) || !isFinite(maxPrice) || maxPrice <= minPrice) {
        return { macro_poc: currentPrice, upper_macro_node: null, lower_macro_node: null };
    }
    const numBuckets = 50; const bucketSize = (maxPrice - minPrice) / numBuckets;
    const volumeProfile = new Array(numBuckets).fill(0);
    pocCandles.forEach(c => {
        const typicalPrice = (c.high + c.low + c.close) / 3;
        let bucketIndex = Math.floor((typicalPrice - minPrice) / bucketSize);
        if (bucketIndex >= numBuckets) bucketIndex = numBuckets - 1;
        if (bucketIndex < 0) bucketIndex = 0;
        volumeProfile[bucketIndex] += c.volume;
    });
    let peaks = [];
    for (let i = 1; i < numBuckets - 1; i++) {
        if (volumeProfile[i] > volumeProfile[i-1] && volumeProfile[i] > volumeProfile[i+1]) {
            peaks.push({ price: minPrice + (i * bucketSize) + (bucketSize / 2), volume: volumeProfile[i] });
        }
    }
    peaks.sort((a, b) => b.volume - a.volume);
    const macro_poc = peaks.length > 0 ? peaks[0].price : currentPrice;
    const upperPeaks = peaks.filter(p => p.price > currentPrice);
    const lowerPeaks = peaks.filter(p => p.price < currentPrice);
    return {
        macro_poc,
        upper_macro_node: upperPeaks.length > 0 ? upperPeaks[0].price : null,
        lower_macro_node: lowerPeaks.length > 0 ? lowerPeaks[0].price : null
    };
}

// 🟢 PUSH M — PAIR REGIME (scale-free): the config's OWN macro-TF structure read.
// Same 4-state shape as canon, but scale-free: directional dominance = net tide / gross
// flow over the window (random walk ≈ 0.11 over 50 candles; 0.25 ≈ 2x random = real tide).
// No absolute CVD constants — honest at any macro TF (15m, 1h, 6h...).
function classifyPairRegime({ price, poc, atrMacro, macroCandles, bidAskRatio }) {
    const atrDist = poc > 0 ? Math.abs(price - poc) / Math.max(atrMacro, 0.01) : 0;
    let net = 0, gross = 0;
    const slice = (macroCandles || []).slice(-50);
    for (let i = 0; i < slice.length; i++) {
        const c = slice[i]; const range = c.high - c.low;
        let openPrice = c.open;
        if (isNaN(openPrice) || openPrice === undefined) { openPrice = i > 0 ? slice[i-1].close : c.close; }
        if (range > 0) { const f = c.volume * ((c.close - openPrice) / range); net += f; gross += Math.abs(f); }
    }
    const dominance = gross > 0 ? Math.abs(net) / gross : 0;
    const dir = net > 0 ? 1 : -1;
    if (atrDist > 1.5 && dominance > 0.25) return 'TREND';
    if (atrDist < 1.0 && dir > 0 && dominance > 0.15 && (bidAskRatio || 0) > 1.2) return 'ACCUMULATION';
    if (atrDist < 1.0 && dir < 0 && dominance > 0.15 && (bidAskRatio || 0) < 0.8) return 'DISTRIBUTION';
    return 'CHOP';
}

// 🟢 CANON REGIME CLASSIFIER (Phase 0.11 — Hazard 2+3 fix)
// Regime label must be TF-INVARIANT: always computed from FIXED timeframes —
//   POC from 6H candles, ATR from fixed 5M candles, CVD from the 6H tide.
// Changing a strategy's macro_tf/trigger_tf must NEVER change the regime label.
// CVD threshold is 6H-tide scale (calibrated for volume-weighted 6H delta).
function classifyCanonRegime({ price, poc, atr5m, cvd6h, bidAskRatio }) {
    const atrDist = poc > 0 ? Math.abs(price - poc) / Math.max(atr5m, 0.01) : 0;
    if (atrDist > 1.5 && Math.abs(cvd6h) > 25000) return 'TREND';
    if (atrDist < 1.0 && cvd6h > 2500 && (bidAskRatio || 0) > 1.2) return 'ACCUMULATION';
    if (atrDist < 1.0 && cvd6h < -2500 && (bidAskRatio || 0) < 0.8) return 'DISTRIBUTION';
    return 'CHOP';
}

async function fetchMicrostructure(asset, triggerCandles, macroCandles, apiKey, secret) {
    try {
        let typicalPriceVolume = 0; let totalVolume = 0; let trueRanges = []; let cvd = 0; 
        const cvdCandles = triggerCandles.slice(-50);
        for (let i = 0; i < cvdCandles.length; i++) {
            const c = cvdCandles[i]; const range = c.high - c.low;
            let openPrice = c.open;
            if (isNaN(openPrice) || openPrice === undefined) { openPrice = i > 0 ? cvdCandles[i-1].close : c.close; }
            if (range > 0) { cvd += c.volume * ((c.close - openPrice) / range); }
        }

        for (let i = 1; i < triggerCandles.length; i++) {
            const c = triggerCandles[i]; const prev = triggerCandles[i-1];
            typicalPriceVolume += ((c.high + c.low + c.close) / 3) * c.volume; totalVolume += c.volume;
            trueRanges.push(Math.max(c.high - c.low, Math.abs(c.high - prev.close), Math.abs(c.low - prev.close)));
        }
        const vwap = totalVolume > 0 ? typicalPriceVolume / totalVolume : triggerCandles[triggerCandles.length - 1].close;
        const atr = trueRanges.length > 0 ? trueRanges.slice(-14).reduce((a, b) => a + b, 0) / Math.min(14, trueRanges.length) : 0;
        const currentPrice = triggerCandles[triggerCandles.length - 1].close;

        let macro_cvd = 0; const macroCvdCandles = macroCandles.slice(-50);
        for (let i = 0; i < macroCvdCandles.length; i++) {
            const c = macroCvdCandles[i]; const range = c.high - c.low;
            let openPrice = c.open;
            if (isNaN(openPrice) || openPrice === undefined) { openPrice = i > 0 ? macroCvdCandles[i-1].close : c.close; }
            if (range > 0) { macro_cvd += c.volume * ((c.close - openPrice) / range); }
        }

        let minPrice = Infinity; let maxPrice = -Infinity; const pocCandles = macroCandles.slice(-150);
        pocCandles.forEach(c => { if (c.low < minPrice) minPrice = c.low; if (c.high > maxPrice) maxPrice = c.high; });

        const numBuckets = 50; const bucketSize = (maxPrice - minPrice) / numBuckets;
        const volumeProfile = new Array(numBuckets).fill(0);
        pocCandles.forEach(c => {
            const typicalPrice = (c.high + c.low + c.close) / 3;
            let bucketIndex = Math.floor((typicalPrice - minPrice) / bucketSize);
            if (bucketIndex >= numBuckets) bucketIndex = numBuckets - 1; 
            if (bucketIndex < 0) bucketIndex = 0;
            volumeProfile[bucketIndex] += c.volume;
        });

        let peaks = [];
        for (let i = 1; i < numBuckets - 1; i++) {
            if (volumeProfile[i] > volumeProfile[i-1] && volumeProfile[i] > volumeProfile[i+1]) {
                peaks.push({ price: minPrice + (i * bucketSize) + (bucketSize / 2), volume: volumeProfile[i] });
            }
        }
        peaks.sort((a, b) => b.volume - a.volume);
        const macro_poc = peaks.length > 0 ? peaks[0].price : currentPrice;

        let upper_macro_node = null; let lower_macro_node = null;
        const upperPeaks = peaks.filter(p => p.price > currentPrice);
        if (upperPeaks.length > 0) upper_macro_node = upperPeaks[0].price;
        const lowerPeaks = peaks.filter(p => p.price < currentPrice);
        if (lowerPeaks.length > 0) lower_macro_node = lowerPeaks[0].price;

        let coinbaseProduct = asset.toUpperCase().trim();
        let baseAsset = asset.split('-')[0].replace('PERP', '').trim();
        if (baseAsset === 'ETP') baseAsset = 'ETH'; else if (baseAsset === 'BIT' || baseAsset === 'BIP') baseAsset = 'BTC';
        const spotProduct = `${baseAsset}-USD`;

        let orderBookData = { status: "Unavailable" }; let basisPremium = 0; let spotPrice = currentPrice;
        // Hoisted to function scope so the regime classifier below can read them
        // even when the Coinbase order book fetch is skipped (no apiKey/secret).
        let totalBidSize = 0; let totalAskSize = 0;
        // 🟢 shadow-v2: top-of-book capture — Coinbase returns levels price-sorted,
        // so bids[0]/asks[0] ARE the best quotes (parsed walls below are size-sorted,
        // largest_bid_walls[0] is a wall, NOT the best price). null when book unavailable.
        let bestBid = null; let bestAsk = null;

        if (apiKey && secret) {
            try {
                const bookPath = `/api/v3/brokerage/product_book?product_id=${coinbaseProduct}&limit=50`;
                const bookResp = await cbRequest({ token: `${generateCoinbaseToken('GET', bookPath, apiKey, secret)}`, method: 'GET', path: `${bookPath}` });
                if (bookResp.ok) {
                    const bookJson = await bookResp.json();
                    const bids = bookJson.pricebook?.bids || []; const asks = bookJson.pricebook?.asks || [];
                    // 🟢 shadow-v2: far-side fill basis — top-of-book for veto counterfactuals
                    if (bids.length > 0 && parseFloat(bids[0].price) > 0) bestBid = parseFloat(bids[0].price);
                    if (asks.length > 0 && parseFloat(asks[0].price) > 0) bestAsk = parseFloat(asks[0].price);

                    // 🟢 THE UPGRADE: Deep X-Ray Vision (Top 3 Walls)
                    const parsedBids = bids.map(b => ({ price: parseFloat(b.price), size: parseFloat(b.size || 0) })).sort((a, b) => b.size - a.size);
                    const parsedAsks = asks.map(a => ({ price: parseFloat(a.price), size: parseFloat(a.size || 0) })).sort((a, b) => b.size - a.size);
                    
                    totalBidSize = bids.reduce((sum, b) => sum + parseFloat(b.size || 0), 0);
                    totalAskSize = asks.reduce((sum, a) => sum + parseFloat(a.size || 0), 0);

                    orderBookData = { 
                        bids_50_levels: totalBidSize.toFixed(2), 
                        asks_50_levels: totalAskSize.toFixed(2), 
                        imbalance: totalBidSize > totalAskSize ? "BULLISH" : "BEARISH",
                        largest_bid_walls: parsedBids.slice(0, 3),
                        largest_ask_walls: parsedAsks.slice(0, 3)
                    };
                }
            } catch (err) {}

            try {
                const productPath = `/api/v3/brokerage/products/${spotProduct}`;
                const productResp = await cbRequest({ token: `${generateCoinbaseToken('GET', productPath, apiKey, secret)}`, method: 'GET', path: `${productPath}` });
                if (productResp.ok) {
                    const productJson = await productResp.json();
                    spotPrice = parseFloat(productJson.price || currentPrice);
                    basisPremium = ((currentPrice - spotPrice) / spotPrice) * 100;
                }
            } catch (err) {}
        }

        const [sp500, dxy] = await Promise.all([fetchMacroAsset('%5EGSPC'), fetchMacroAsset('DX-Y.NYB')]);

        // --- 4-State Regime Classifier ---
        // Source of truth for market regime. Uses price distance from macro POC
        // (in ATR terms), directional CVD, and order book bid/ask imbalance.
        const priceDist = Math.abs(currentPrice - macro_poc);
        const atrRatio = priceDist / Math.max(atr, 0.01);
        const cvdValue = parseFloat(macro_cvd) || 0;
        const bidAskRatio = totalBidSize / Math.max(totalAskSize, 0.01);
        let detectedRegime;

        if (atrRatio > 1.5 && Math.abs(cvdValue) > 5) {
            // Price broke away from POC (>1.5 ATR) and CVD is strongly directional
            detectedRegime = "TREND";
        } else if (atrRatio < 1.0 && cvdValue > 2 && bidAskRatio > 1.2) {
            // Price near POC, bullish CVD, order book showing bid stacking
            detectedRegime = "ACCUMULATION";
        } else if (atrRatio < 1.0 && cvdValue < -2 && bidAskRatio < 0.8) {
            // Price near POC, bearish CVD, order book showing ask stacking
            detectedRegime = "DISTRIBUTION";
        } else {
            detectedRegime = "CHOP";
        }

        return {
            macro_regime: detectedRegime,
            indicators: { 
                current_vwap: vwap.toFixed(2), current_atr: atr.toFixed(2), current_cvd: cvd.toFixed(2),
                macro_cvd: macro_cvd.toFixed(2), macro_poc: macro_poc.toFixed(2),
                upper_macro_node: upper_macro_node ? upper_macro_node.toFixed(2) : "None", lower_macro_node: lower_macro_node ? lower_macro_node.toFixed(2) : "None"
            }, 
            crossAsset: { sp500, dxy }, 
            best_bid: bestBid ? bestBid.toFixed(2) : null, best_ask: bestAsk ? bestAsk.toFixed(2) : null,
            orderBook: orderBookData, derivativesData: { spot_price: spotPrice.toFixed(2), futures_price: currentPrice.toFixed(2), basis_premium_percent: basisPremium.toFixed(4) } 
        };
    } catch (e) { return { indicators: {}, crossAsset: {}, orderBook: {}, derivativesData: {}, best_bid: null, best_ask: null }; }
}

// ── CORE MEMORY SCORING HELPERS ──
function wordOverlap(textA, textB) {
    if (!textA || !textB) return 0;
    const wordsA = new Set(textA.toLowerCase().split(/\W+/).filter(Boolean));
    const wordsB = new Set(textB.toLowerCase().split(/\W+/).filter(Boolean));
    const intersection = new Set([...wordsA].filter(w => wordsB.has(w)));
    const union = new Set([...wordsA, ...wordsB]);
    return union.size > 0 ? intersection.size / union.size : 0;
}

async function getScoredMemories(tenantId, asset, currentRegime, signalDirection, strategyId = null, macroTf = null, triggerTf = null) {
    try {
        // Check if this tenant has opted into the cross-tenant memory pool
        let shareMemory = true;
        try {
            const { data: settings } = await supabase
                .from('tenant_settings')
                .select('share_memory')
                .eq('tenant_id', tenantId)
                .single();
            if (settings) shareMemory = settings.share_memory !== false;
        } catch (e) { /* non-fatal — default to shared */ }

        // 🟢 PUSH AM3: bucket context is now HARD FILTERS, not additive weights.
        // Regime / strategy / TF move into the query; no cross-regime or
        // cross-strategy leakage, ever. Empty filtered set → the honest
        // 'No core memory available for this asset.' path below.
        // Guards: 'ANY' (legacy backfill tag, migration 037) and falsy values
        // mean "no filter" — never a literal match. strategy/TF are
        // UPPER-normalized to match the stored keys (hermes-brain writes UPPER).
        const stratFilter = strategyId && String(strategyId).toUpperCase() !== 'ANY'
            ? String(strategyId).toUpperCase() : null;
        const macroTfFilter = macroTf && String(macroTf).toUpperCase() !== 'ANY'
            ? String(macroTf).toUpperCase() : null;
        const triggerTfFilter = triggerTf && String(triggerTf).toUpperCase() !== 'ANY'
            ? String(triggerTf).toUpperCase() : null;

        const MEM_SELECT = 'id, tenant_id, win_loss, tools_used, lesson_learned, pnl, execution_mode, regime_at_close, created_at, working_thesis, thesis_accurate, strategy_id, macro_tf, trigger_tf';
        const buildMemQuery = (select) => {
            let q = supabase
                .from('hermes_core_memory')
                .select(select)
                .eq('asset', asset)
                .order('created_at', { ascending: false })
                .limit(50);
            // HARD regime filter — only when a canon regime label is available.
            // (Trap path computes it at spring time — PUSH AM3 Option B.)
            if (currentRegime) q = q.eq('regime_at_close', currentRegime);
            if (stratFilter) q = q.eq('strategy_id', stratFilter);      // HARD
            if (macroTfFilter) q = q.eq('macro_tf', macroTfFilter);     // HARD
            if (triggerTfFilter) q = q.eq('trigger_tf', triggerTfFilter); // HARD
            if (!shareMemory) q = q.eq('tenant_id', tenantId);
            return q;
        };

        // 🟢 AM61 — select `tags` for the descriptive-only penalty. Safety-net:
        // if migration 058 is not applied yet, the column is rejected and the
        // whole recall would silently empty — retry without `tags`.
        let { data: rawMemories, error: memErr } = await buildMemQuery(`${MEM_SELECT}, tags`);
        if (memErr && (memErr.code === '42703' || memErr.code === 'PGRST204' || /'tags'/.test(String(memErr.message || '')))) {
            console.warn('[AM61] tags column rejected (migration 058 not applied?) — recall retrying without tags');
            ({ data: rawMemories } = await buildMemQuery(MEM_SELECT));
        }
        const allMemories = rawMemories || [];

        if (!allMemories || allMemories.length === 0) {
            return { memories: [], ids: [], text: "No core memory available for this asset." };
        }

        // Anonymize cross-tenant memories — strip tenant_id so the receiving
        // tenant never sees who the lesson belongs to. Own-tenant memories
        // keep tenant_id for the scoring bonus below.
        const ownTenantId = tenantId;
        for (const m of allMemories) {
            if (m.tenant_id !== ownTenantId) {
                delete m.tenant_id;
            }
        }

        const now = Date.now();
        const MAX_RECURRENCE = 5;

        // 3j) Shadow Portfolio bonus (0 to ±30 points, minimum 5 records)
        // VETOs that saved money → pattern confirmed → bonus
        // VETOs that missed profit → pattern needs challenge → penalty
        let shadowBonus = 0;
        try {
            const { data: shadowStats } = await supabase
                .from('shadow_portfolio')
                .select('verdict')
                .eq('asset', asset)
                .eq('tenant_id', tenantId)
                .in('verdict', ['SAVED', 'MISSED'])
                .gte('created_at', new Date(Date.now() - 7 * 86400000).toISOString());

            if (shadowStats && shadowStats.length >= 5) {
                const savedCount = shadowStats.filter(s => s.verdict === 'SAVED').length;
                const totalCount = shadowStats.length;
                const savedRatio = savedCount / totalCount;
                
                if (savedRatio > 0.7) shadowBonus = 30;
                else if (savedRatio > 0.5) shadowBonus = 15;
                else if (savedRatio < 0.3) shadowBonus = -20;
                
                console.log(`[SHADOW SCORE] ${asset}: ${savedCount}/${totalCount} SAVED (${(savedRatio*100).toFixed(0)}%) → bonus=${shadowBonus}`);
            }
        } catch (e) {
            console.error('[SHADOW SCORE] Query failed:', e.message);
        }

        // Score each memory — fully additive scoring model
        const scored = allMemories.map(m => {
            // 3a) Recency score (0-100 points, decays 1 point per day)
            const ageHours = (now - new Date(m.created_at).getTime()) / (1000 * 60 * 60);
            const recency = Math.max(0, 100 - (ageHours / 24));

            // 3b) PnL impact score (0-100 points, capped at $500)
            const absPnl = Math.abs(parseFloat(m.pnl) || 0);
            const pnlImpact = Math.min(absPnl, 500) / 500 * 100;

            // 3c) Working thesis similarity (0-50 points)
            let thesisSim = 0;
            if (m.working_thesis && signalDirection) {
                const directionWords = signalDirection === 'BUY'
                    ? 'long buy bid break upper break above rally surge upside squeeze approve bull'
                    : 'short sell ask break down break below decline drop downside dump distribution veto bear';
                thesisSim = wordOverlap(m.working_thesis.toLowerCase(), directionWords) * 50;
            }

            // 🟢 PUSH AM3: regime match removed — regime is now a HARD query
            // filter above, not an additive bonus. Every row in the filtered set
            // already matches the current regime.

            // 3e) Thesis accuracy bonus (0 or 40 points for correct, -15 for incorrect)
            // Accuracy is a standalone additive signal, not a multiplier
            const thesisAccBonus = m.thesis_accurate === true ? 40 :
                                   m.thesis_accurate === false ? -15 : 0;

            // 3f) Loss bonus (0 or 25 points) — mistakes must be visible as warnings
            const lossBonus = (m.win_loss === 'LOSS') ? 25 : 0;

            // 3g) LIVE weight (0 or 50 points)
            const liveWt = (m.execution_mode === 'LIVE') ? 50 : 0;

            // 3h) Own-tenant bonus (0 or 50 points) — your memories should dominate
            // A cross-tenant memory must be significantly more relevant to outrank yours
            const ownBonus = (m.tenant_id === ownTenantId) ? 50 : 0;
            const isOwn = m.tenant_id === ownTenantId;

            // 🟢 PUSH AM3: strategy + TF-pair match bonuses removed — both are
            // now HARD query filters above, not additive bonuses.

            // 🟢 PUSH AM61 — decay the BONUS portion so a 3-week-old +50 loss
            // lesson can't permanently outshout yesterday's lesson. Recency
            // already decays; the flat bonuses (own/LIVE/loss/accuracy) now
            // halve every BONUS_HALF_LIFE_DAYS. Descriptive-only lessons take a
            // flat penalty so they sink below actionable rules.
            const bonusRaw = thesisAccBonus + lossBonus + liveWt + ownBonus;
            const bonusDecayed = decayBonusPoints(bonusRaw, m.created_at, now);
            const descriptivePenalty = normalizeTags(m.tags).includes(DESCRIPTIVE_ONLY_TAG) ? 30 : 0;

            // 3i) Total = fully additive, all factors weighted independently
            const total = recency + pnlImpact + thesisSim + bonusDecayed
                        + shadowBonus - descriptivePenalty;

            return { ...m, score: Math.round(total) };
        });

        // 3f) Recurrence bonus (second pass — count similar lessons)
        for (const m of scored) {
            const similarCount = scored.filter(other =>
                wordOverlap(m.lesson_learned, other.lesson_learned) > 0.5
            ).length;
            m.score += Math.min(similarCount - 1, MAX_RECURRENCE) * 10;
        }

        // 🟢 PUSH AM61 — RECALL REBALANCE: reserve 1 of the 3 slots for the MOST
        // RECENT same-regime lesson. Regime is already a HARD query filter (AM3),
        // so the newest row in the filtered set IS the newest same-regime lesson.
        const newestSameRegime = allMemories.length > 0
            ? [...allMemories].sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())[0]
            : null;
        const top3 = rebalanceRecall(scored, newestSameRegime);
        return {
            memories: top3,
            ids: top3.map(m => m.id),
            text: top3.map(m =>
                `[Past ${m.win_loss} | Score: ${m.score} | ${m.tenant_id ? 'OWN' : 'SHARED'} | Strat: ${m.strategy_id || 'ANY'} | TF: ${m.macro_tf || '?'}/${m.trigger_tf || '?'} | Regime: ${m.regime_at_close || 'ANY'} | Thesis: ${m.working_thesis || 'No thesis'} | Accurate: ${m.thesis_accurate ?? 'N/A'}]: ${m.lesson_learned}`
            ).join('\n')
        };
    } catch (e) {
        console.error(`[MEMORY SCORING] Error for ${asset}:`, e.message);
        return { memories: [], ids: [], text: "No core memory available for this asset." };
    }
}

// 🟢 AM75 — Lane×Regime Gate: evidence reads (model + empirical rollup) and the
// BLOCK write path. All I/O lives here so lib/regime-gate.js stays pure.
// READERS ARE NON-FATAL BY DESIGN: a null return degrades to "no evidence" →
// ALLOW. An infra failure must never start blocking lanes.

async function fetchGateModelSample(tenantId, asset, canonRegime, strategyId, modelFreshDays) {
    try {
        // calibration_models: tenant-scoped, regime exact (canonical label, no
        // case games), strategy matched case-insensitively against the trainer's
        // UPPER-normalized rows + the 'ANY' fallback bucket, fresh window on
        // created_at. The trainer emits ONE ROW PER tf_pair under the same
        // (tenant, asset, regime, strategy) key with identical created_at, so
        // "freshest" cannot disambiguate — ratified order: exact-strategy row
        // preferred, then larger sample_count, then last_trained desc.
        const { data, error } = await supabase
            .from('calibration_models')
            .select('strategy, sample_count, metrics, last_trained')
            .eq('tenant_id', tenantId)
            .eq('asset', asset)
            .eq('regime', canonRegime)
            .in('strategy', [String(strategyId || '').toUpperCase(), 'ANY'])
            .gte('created_at', new Date(Date.now() - modelFreshDays * 86400000).toISOString())
            .order('sample_count', { ascending: false });
        if (error) throw new Error(error.message);
        const rows = data || [];
        if (rows.length === 0) return null;
        const upper = String(strategyId || '').toUpperCase();
        const row = rows.find(r => r.strategy === upper) || rows[0];
        const m = row.metrics || {};
        const n = row.sample_count;
        if (!Number.isFinite(n) || n <= 0) return null;
        return {
            source: 'model',
            n,
            expectancy: Number.isFinite(m.avg_pnl) ? m.avg_pnl : null,
            capture: Number.isFinite(m.capture_ratio) ? m.capture_ratio : null,
            winRate: Number.isFinite(m.win_rate) ? m.win_rate : null
        };
    } catch (e) {
        console.warn(`[AM75-GATE] calibration_models read failed (ALLOW-degrading):`, e.message);
        return null;
    }
}

async function fetchGateRollupSample(tenantId, asset, canonRegime, strategyId, rollupDays) {
    try {
        // trade_logs: tenant/asset/regime/strategy (lower-case), closed trades,
        // last 90d. Closed = exit_time NOT NULL per AM75 spec, PLUS the repo's
        // proven guards (exit_price / pnl NOT NULL — the AM32 paper-poison
        // lesson). Trades with a NULL regime label are EXCLUDED (ratified):
        // folding them into a canon regime would poison the lane's evidence.
        const { data, error } = await supabase
            .from('trade_logs')
            .select('strategy_id, pnl')
            .eq('tenant_id', tenantId)
            .eq('symbol', asset)
            .eq('regime_at_entry', canonRegime)
            .not('exit_time', 'is', null)
            .not('exit_price', 'is', null)
            .not('pnl', 'is', null)
            .gte('created_at', new Date(Date.now() - rollupDays * 86400000).toISOString())
            .limit(500);
        if (error) throw new Error(error.message);
        const lower = String(strategyId || '').toLowerCase();
        const rows = (data || []).filter(t => String(t.strategy_id || '').toLowerCase() === lower);
        if (rows.length === 0) return null;
        let sum = 0, wins = 0, losses = 0;
        for (const t of rows) {
            const p = parseFloat(t.pnl);
            if (!Number.isFinite(p)) continue;
            sum += p;
            if (p > 0) wins += p; else if (p < 0) losses += Math.abs(p);
        }
        const n = rows.length;
        return {
            source: 'empirical',
            n,
            expectancy: sum / n,
            capture: losses > 0 ? wins / losses : null
        };
    } catch (e) {
        console.warn(`[AM75-GATE] trade_logs rollup read failed (ALLOW-degrading):`, e.message);
        return null;
    }
}

async function executeGateBlock({ tenantId, config, params, canonRegime, decision, normalizedSignal, gateSample, gateVerdict, triggerTf }) {
    // Exactly two writes, each independently failure-wrapped. NO brain wake,
    // NO pre-scan row, NO strategy_config mutation (last_veto_time stays
    // untouched — the cooldown ledger only records real vetoes).
    decision.telemetry.MARKET_STATE = `RESONANT (${normalizedSignal === 'BUY' ? 'LONG' : 'SHORT'})`;
    decision.telemetry.oracle_reasoning = `AM75 lane×regime gate BLOCK: ${normalizedSignal} signal from ${config.strategy} in ${canonRegime} rejected — realized evidence is negative (${gateVerdict.reason}, source ${gateSample?.source || 'none'}). No brain wake.`;
    try {
        await supabase.from('scan_results').insert([{
            tenant_id: tenantId,
            strategy: config.strategy,
            asset: config.asset,
            telemetry: decision.telemetry,
            status: 'VETO',
            evaluated_bar_time: newestClosedBarOpenTime(triggerTf)
        }]);
    } catch (e) {
        console.warn(`[AM75-GATE] VETO scan insert failed:`, e.message);
    }
    try {
        await supabase.from('risk_veto_log').insert([{
            tenant_id: tenantId,
            trade_id: null,
            asset: config.asset,
            side: normalizedSignal,
            entry_price: parseFloat(decision.telemetry.CURRENT_PRICE ?? decision.telemetry.price) || null,
            qty: params.qty || 1,
            leverage: params.leverage ?? null,
            reason: `AM75 lane×regime gate: BLOCK ${config.strategy} ${config.asset} ${canonRegime} n=${gateSample?.n ?? 0} exp=${Number.isFinite(gateSample?.expectancy) ? gateSample.expectancy.toFixed(2) : 'n/a'} pf=${Number.isFinite(gateSample?.capture) ? gateSample.capture.toFixed(2) : 'n/a'} (${gateSample?.source || 'none'})`,
            execution_mode: config.execution_mode || 'PAPER'
        }]);
    } catch (e) {
        console.warn(`[AM75-GATE] risk_veto_log insert failed:`, e.message);
    }
    await logAgentActivity(tenantId, "Sniper", config.asset, `AM75 gate BLOCKED ${normalizedSignal} ${config.strategy} in ${canonRegime}: ${gateVerdict.reason}. No brain wake.`, "RISK_VETO");
}

const tenantRAM = new Map(); // tenantId => { configs, lastMathRun, isProcessingMath, activeProductIds, trapLocks }

function getTenantState(tenantId) {
    if (!tenantRAM.has(tenantId)) {
        tenantRAM.set(tenantId, { configs: [], lastMathRun: {}, isProcessingMath: {}, lastEvalBar: {}, activeProductIds: [], trapLocks: new Map(), regimeGateEnabled: false, strategyRouterEnabled: false });
    }
    return tenantRAM.get(tenantId);
}

// PUSH AM35 — live WebSocket per tenant, so teardown can close the socket.
const sniperSockets = new Map(); // tenantId => WebSocket

export async function startSniper(tenantId) {
    const state = getTenantState(tenantId);
    await logAgentActivity(tenantId, "Sniper", "N/A", "Sniper worker started.", "WORKER_START");
    console.log(`[SNIPER-${tenantId}] Booting WebSocket Spinal Cord...`);
    const apiKeyName = process.env.COINBASE_API_KEY; const apiSecret = process.env.COINBASE_API_SECRET;
    
    let ws = new WebSocket('wss://advanced-trade-ws.coinbase.com');
    sniperSockets.set(tenantId, ws);

    const syncConfigs = async () => {
        try {
            // 🔒 BILLING GUARD (defense-in-depth): workers bypass RLS via the service role,
            // so we must independently verify the tenant is allowed to trade. If billing is
            // inactive (canceled / trial expired / past due), force strategies off and stop.
            const billing = await isTenantBillingActive(tenantId);
            if (!billing.active) {
                if (state.configs && state.configs.length > 0) {
                    await deactivateTenantStrategies(tenantId, billing.reason);
                    await logAgentActivity(tenantId, "Sniper", "N/A", `Trading halted — ${billing.reason}. All strategies deactivated.`, "BILLING_HALT");
                }
                state.configs = [];
                return;
            }

            const { data } = await supabase.from('strategy_config').select('*').eq('tenant_id', tenantId).eq('is_active', true);
            if (data) {
                state.configs = data;
                // 🟢 AM75 — gate master switch, refreshed on the 30s sync cadence.
                // Non-fatal and DEFAULT OFF: a settings read failure must never
                // start blocking lanes. FALSE = the gate is byte-for-byte inert.
                try {
                    const { data: gateSettings } = await supabase
                        .from('tenant_settings')
                        .select('regime_gate_enabled')
                        .eq('tenant_id', tenantId)
                        .single();
                    state.regimeGateEnabled = gateSettings?.regime_gate_enabled === true;
                } catch (e) { state.regimeGateEnabled = false; }
                // 🟢 AM87 — router master switch, read SEPARATELY so a pre-migration
                // missing column can never clobber the AM75 gate flag. Default OFF.
                try {
                    const { data: routerSettings } = await supabase
                        .from('tenant_settings')
                        .select('strategy_router_enabled')
                        .eq('tenant_id', tenantId)
                        .maybeSingle();
                    state.strategyRouterEnabled = routerSettings?.strategy_router_enabled === true;
                } catch (e) { state.strategyRouterEnabled = false; }
                await logAgentActivity(tenantId, "Sniper", "N/A", `Synced ${data.length} active strategies.`, "CONFIG_SYNC");
                
                const newProductIds = [...new Set(data.map(c => {
                    let p = c.asset.toUpperCase().trim();
                    if (!p.includes('-')) p = p.replace('PERP', '-PERP').replace('USD', '-USD');
                    return p;
                }))];

                const needsSubscription = newProductIds.some(id => !state.activeProductIds.includes(id));

                if (needsSubscription && ws.readyState === WebSocket.OPEN) {
                    console.log(`[SNIPER] New assets detected in database. Hot-wiring WebSocket subscriptions...`);
                    ws.send(JSON.stringify({ type: 'subscribe', product_ids: newProductIds, channel: 'ticker' }));
                    state.activeProductIds = newProductIds;
                }
            }
        } catch (e) { console.error("[RAM SYNC FAULT]", e.message); }
    };
    
    // PUSH AM35 — stagger first sync by (instanceHash % 30)s so multiple
    // instances booting together don't stampede Supabase/Coinbase. Steady
    // 30s interval unchanged.
    const firstSync = setTimeout(() => { syncConfigs().catch(e => console.error('[SNIPER] first sync fault:', e.message)); }, firstSweepDelayMs());
    registerTimer(`sniper:${tenantId}`, firstSync);
    const syncTimer = setInterval(syncConfigs, 30000);
    registerTimer(`sniper:${tenantId}`, syncTimer);

    ws.on('open', async () => {
        await logAgentActivity(tenantId, "Sniper", "N/A", "WebSocket connected. Subscribing to live tape...", "WEBSOCKET_CONNECT");
        console.log(`[SNIPER] WebSocket connected. Subscribing to live tape...`);
        if (state.activeProductIds.length > 0) {
            ws.send(JSON.stringify({ type: 'subscribe', product_ids: state.activeProductIds, channel: 'ticker' }));
        }
    });

    // AM63 (Push 5) — per-tick evaluation body, extracted so BOTH the Coinbase
    // WebSocket AND the Kraken Futures REST lane drive the SAME logic. The Coinbase
    // path is byte-identical (same body; the for loop stays inside so `continue` works).
    const processTick = async (wsAsset, currentPrice) => {
        const activeAssetConfigs = state.configs.filter(c => {
            let p = c.asset.toUpperCase().trim();
            if (!p.includes('-')) p = p.replace('PERP', '-PERP').replace('USD', '-USD');
            return p === wsAsset;
        });

        for (const config of activeAssetConfigs) {
            const params = config.parameters || {};

            // AM63 (Push 5) — Bitnomial (KRX) has NO scanner data (no intraday OHLC;
            // the market WS is a live-push artifact). Skip the asset LOUD — never a
            // Coinbase substitute. The strategy stays dormant until the market-data push.
            if (isKrakenId(config.asset)) {
                console.warn(`[AM63] no scanner data for Bitnomial ids yet — strategy dormant until market-data push (${config.asset}).`);
                await logAgentActivity(tenantId, "Sniper", config.asset, `[AM63] no scanner data for Bitnomial ids yet — strategy dormant until market-data push.`, "KRAKEN_NO_SCANNER_DATA");
                continue;
            }

            if (config.trap_side && config.trap_price && config.trap_expires_at) {
                // 🔒 TRAP LOCK: Prevent double-trigger from rapid WebSocket ticks
                if (state.trapLocks.get(config.id)) continue;
                state.trapLocks.set(config.id, true);

                const expiresAt = new Date(config.trap_expires_at).getTime();
                let trapSprung = false;
                let trapSide = config.trap_side; // capture before any mutation

                if (Date.now() > expiresAt) {
                    config.trap_side = null; 
                    await supabase.from('strategy_config').update({ trap_side: null, trap_price: null, trap_tp_price: null, trap_sl_price: null, trap_expires_at: null }).eq('id', config.id).eq('tenant_id', tenantId);
                } else if (trapSide === 'BUY' && currentPrice <= config.trap_price) {
                    trapSprung = true;
                } else if (trapSide === 'SELL' && currentPrice >= config.trap_price) {
                    trapSprung = true;
                }

                if (trapSprung) {
                    await logAgentActivity(tenantId, "Sniper", config.asset, `LIGHTNING TRAP SPRUNG for ${config.asset} at $${currentPrice}!`, "TRAP_SPRUNG");
                    console.log(`[SNIPER] LIGHTNING TRAP SPRUNG for ${config.asset} at $${currentPrice}!`);
                    
                    let finalQty = params.qty || 1;
                    if (params.target_usd) {
                        const { multiplier } = getAssetMetrics(config.asset);
                        finalQty = Math.max(1, Math.round(params.target_usd / (currentPrice * multiplier)));
                    }

                    let trapTpPrice = config.trap_tp_price;
                    let trapSlPrice = config.trap_sl_price;

                    // 🟢 PUSH AM53 — trap springs resolve regime-conditional exit params too.
                    // Compute the trap's canon regime (FIXED TFs, same classifier as the
                    // signal path) up front so the fallback TP/SL derivation and the
                    // entry-time snapshot both use the regime-resolved geometry. HARD RULE:
                    // resolve once at spring time — never mid-position.
                    let trapRegime = null;
                    try {
                        // 🟢 AM68 hotfix 2 — the trap's canon regime must come from the
                        // strategy's OWN venue. A -SPOT-KRS id on the Coinbase path would
                        // fail (KRS id → HTTP error) and silently leave trapRegime null.
                        const trapKsLane = isKrakenSpotId(config.asset);
                        const trapKfLane = isKrakenFuturesId(config.asset);
                        const trapCandlesFor = (tf) => trapKsLane
                            ? fetchKrakenSpotCandles(config.asset, tf)
                            : (trapKfLane
                                ? fetchKrakenFuturesCandles(config.asset, tf)
                                : fetchCoinbaseData(config.asset, tf, apiKeyName, apiSecret));
                        const [trap6H, trap5M] = await Promise.all([
                            trapCandlesFor('SIX_HOUR').catch(() => []),
                            trapCandlesFor('FIVE_MINUTE').catch(() => [])
                        ]);
                        if (trap6H && trap6H.length > 0 && trap5M && trap5M.length > 0) {
                            trapRegime = classifyCanonRegime({
                                price: currentPrice,
                                poc: computeVolumeProfile(trap6H, currentPrice).macro_poc,
                                atr5m: computeAtr(trap5M, 14),
                                cvd6h: computeCandleCvd(trap6H, 50),
                                bidAskRatio: 0 // book not fetched on trap path — CHOP-safe thresholds
                            });
                        }
                    } catch (e) {
                        console.log(`[SNIPER-TRAP] Canon regime computation failed (non-fatal): ${e.message}`);
                    }
                    let trapRegimeResolved;
                    try {
                        trapRegimeResolved = resolveRegimeParams(params, trapRegime);
                    } catch (regimeErr) {
                        const msg = regimeErr?.error || regimeErr?.message || String(regimeErr);
                        console.error(`[SNIPER-${tenantId}] ❌ AM53 regime_params INVALID for trap on ${config.asset}/${config.strategy}: ${msg} — trap entry skipped.`);
                        await logAgentActivity(tenantId, "Sniper", config.asset, `Invalid regime_params map — trap entry skipped: ${msg}`, "ERROR");
                        state.trapLocks.delete(config.id);
                        continue;
                    }

                    if (!trapTpPrice || !trapSlPrice) {
                        // 🟢 PUSH AM53 — regime-resolved exit params govern the fallback.
                        const slP = trapRegimeResolved.params.sl_percent || 0.01; const tpP = trapRegimeResolved.params.tp_percent || 0.02;
                        trapTpPrice = trapSide === 'BUY' ? currentPrice * (1 + tpP) : currentPrice * (1 - tpP);
                        trapSlPrice = trapSide === 'BUY' ? currentPrice * (1 - slP) : currentPrice * (1 + slP);
                    } 

                    const { tickSize } = getAssetMetrics(config.asset);

                    const trapPayload = {
                        tenant_id: tenantId,
                        symbol: config.asset, strategy_id: config.strategy, version: config.version || 'v1.0', side: trapSide,
                        order_type: 'MARKET', price: currentPrice, 
                        tp_price: parseFloat((Math.round(trapTpPrice / tickSize) * tickSize).toFixed(4)), 
                        sl_price: parseFloat((Math.round(trapSlPrice / tickSize) * tickSize).toFixed(4)),
                        execution_mode: config.execution_mode || 'PAPER', leverage: params.leverage || 1,
                        // 🟢 AM72 — market_type is no longer sent: the engine derives it
                        // from the venue (krakenspot → SPOT, else FUTURES).
                        qty: parseFloat(finalQty.toFixed(2)), 
                        reason: `[VIRTUAL TRAP SPRUNG]: AI Pre-calculated R:R executed at $${currentPrice}\n\n**Original Thesis:** ${config.active_thesis || 'None Recorded'}`,
                        working_thesis: config.active_thesis
                    };
                    
                    config.trap_side = null; 
                    // 🛡️ DB ATOMICITY: Only clear trap in DB if it hasn't already been cleared (race condition guard)
                    const { data: stillSet } = await supabase.from('strategy_config')
                        .select('trap_side')
                        .eq('id', config.id)
                        .eq('tenant_id', tenantId)
                        .eq('trap_side', trapSide)
                        .maybeSingle();

                    if (stillSet) {
                        await supabase.from('strategy_config').update({ trap_side: null, trap_price: null, trap_tp_price: null, trap_sl_price: null, trap_expires_at: null }).eq('id', config.id).eq('tenant_id', tenantId);
                    } else {
                        // Another tick already cleared the trap — skip execution to prevent double-trade
                        console.log(`[SNIPER] Trap for ${config.asset} was already cleared by another tick. Suppressing duplicate execution.`);
                        state.trapLocks.delete(config.id);
                        continue;
                    }

                                        // Simple in-memory lock to avoid duplicate trap executions for same asset/tenant
                                        const trapLockKey = `${tenantId}:${config.asset}:${trapSide}`;
                                        if (!global.__trapLocks) global.__trapLocks = new Set();
                                        if (global.__trapLocks.has(trapLockKey)) {
                                            console.log(`[SNIPER-LOCK] Skipping trap execution for ${trapLockKey} (already running)`);
                                            continue;
                                        }
                                        global.__trapLocks.add(trapLockKey);

                                        // 🟢 Fetch scored memories for trap payload
                                        // so influencing_memory_ids are stored in trade_logs.
                                        // NOTE (AM53): trapRegime is computed ABOVE (before the
                                        // exit-geometry derivation) so regime params could be
                                        // resolved for this trap.
                                        let trapMemoryIds = [];
                                        try {
                                            const scoredResult = await getScoredMemories(
                                                tenantId, config.asset, trapRegime, null,
                                                config.strategy, params.macro_tf, params.trigger_tf
                                            );
                                            if (scoredResult?.ids?.length > 0) trapMemoryIds = scoredResult.ids;
                                        } catch (e) {
                                            console.log(`[SNIPER-TRAP] Scored memory fetch failed (non-fatal): ${e.message}`);
                                        }

                                        // 🟢 PUSH R: trap springs bypass the cortex — attach enrichment
                                        // here so trap trades carry archetype/model/conviction like
                                        // every other entry. Non-fatal: a trap must never fail to
                                        // execute because enrichment hiccups.
                                        let trapArch = null, trapModel = null;
                                        try {
                                            const { data: lastScan } = await supabase
                                                .from('scan_results').select('telemetry')
                                                .eq('asset', config.asset)
                                                .order('created_at', { ascending: false }).limit(1);
                                            const lt = typeof lastScan?.[0]?.telemetry === 'string'
                                                ? JSON.parse(lastScan[0].telemetry) : (lastScan?.[0]?.telemetry || {});
                                            const springSnapshot = {
                                                current_price: currentPrice, price: currentPrice,
                                                multi_timeframe_cvd: {
                                                    '6H_Macro_Tide': parseFloat(lt.macro_cvd) || 0,
                                                    '5M_Micro_Ripple': parseFloat(lt.cvd) || 0
                                                },
                                                volatility_atr: { '5M': null, Trigger: null },
                                                bids: parseFloat(lt.bids) || 0, asks: parseFloat(lt.asks) || 0,
                                                regime: lt.macro_regime_oracle || null
                                            };
                                            const microChange = await getMicrostructureChange(config.asset, springSnapshot);
                                            const arch = await classifyArchetype(tenantId, config.asset, springSnapshot, lt.macro_regime_oracle || null, microChange);
                                            trapArch = arch?.archetype || null;
                                            trapModel = await getModelPrediction(
                                                tenantId, config.asset, lt.macro_regime_oracle || null, config.strategy,
                                                `${params?.macro_tf || 'ANY'}/${params?.trigger_tf || 'ANY'}`, springSnapshot
                                            ).catch(() => null);
                                        } catch (e) { console.log('[SNIPER-TRAP] enrichment failed (non-fatal):', e.message); }

                                        // Augment trapPayload with memory IDs
                                        trapPayload._influencing_memory_ids = trapMemoryIds;
                                        // 🟢 PUSH AM53 — trap springs bypass the cortex, so the
                                        // regime resolution is carried EXPLICITLY on the payload
                                        // (execute-trade-mcp prefers these over scan telemetry).
                                        trapPayload._regime_selected = trapRegimeResolved.regime_selected;
                                        trapPayload._regime_params_applied = trapRegimeResolved.overrides_applied;
                                        trapPayload._resolved_exit_params = {
                                            tripwire_percent: trapRegimeResolved.params.tripwire_percent ?? null,
                                            trail_step_percent: trapRegimeResolved.params.trail_step_percent ?? null,
                                            trail_activation_percent: trapRegimeResolved.params.trail_activation_percent ?? null
                                        };
                                        // 🟢 PUSH AM53b — same coherent geometry object as the
                                        // signal path (trap springs bypass the cortex, so this rides
                                        // the payload; execute-trade-mcp prefers payload over telemetry).
                                        trapPayload._regime_exit_geometry = {
                                            regime_selected: trapRegimeResolved.regime_selected,
                                            tp_percent: trapRegimeResolved.params.tp_percent ?? null,
                                            sl_percent: trapRegimeResolved.params.sl_percent ?? null,
                                            tripwire_percent: trapRegimeResolved.params.tripwire_percent ?? null,
                                            trail_step_percent: trapRegimeResolved.params.trail_step_percent ?? null,
                                            trail_activation_percent: trapRegimeResolved.params.trail_activation_percent ?? null,
                                            source: (trapRegimeResolved.regime_selected && Object.keys(trapRegimeResolved.overrides_applied || {}).length > 0) ? 'map' : 'base'
                                        };
                                        // 🟢 PUSH R: attach archetype/model enrichment (mirrors hermes-brain Phase 3D)
                                        trapPayload._microstructure_archetype = trapArch;
                                        trapPayload._model_predicted_win_prob = trapModel?.winProbability ?? null;
                                        trapPayload._model_predicted_pnl = trapModel?.expectedPnl ?? null;
                                        trapPayload._conviction_score = null;

                                        // Execute synchronously to prevent race conditions
                                        try {
                                            const result = await executeTradeMCP(trapPayload);
                                            logAgentActivity(tenantId, "Sniper", config.asset, `Trade executed for TRAP: ${trapSide} ${finalQty} ${config.asset} @ $${currentPrice}.`, "TRADE_EXECUTION");
                                        } catch (e) {
                                            console.error(`[SNIPER-${tenantId}] TRAP EXECUTION FATAL:`, e.message);
                                            logAgentActivity(tenantId, "Sniper", config.asset, `TRAP EXECUTION FAILED for ${config.asset}: ${e.message}`, "ERROR");
                                        } finally {
                                            global.__trapLocks.delete(trapLockKey);
                                        }
                    
                    state.trapLocks.delete(config.id);
                    continue; 
                }
                
                state.trapLocks.delete(config.id);
            }

            const now = Date.now();
            const lastRun = state.lastMathRun[config.id] || 0;
            const isProcessing = state.isProcessingMath[config.id] || false;

            // 🟢 TF CANON (Phase 0.13.1): TF-derived evaluation gate — replaces fixed 60s.
            // macroTf/triggerTf must be extracted BEFORE the gate (moved up from below).
            const macroTf = params.macro_tf || 'ONE_HOUR';
            const triggerTf = params.trigger_tf || 'FIVE_MINUTE';

            if (isProcessing || (now - lastRun < getEvalIntervalMs(triggerTf))) continue; 

            // 🟢 PUSH AM52g — evaluate once per CLOSED trigger bar. The interval gate
            // above is wall-clock (TF/6); this gate collapses intra-bar flicker so a
            // single closed bar produces exactly one signal evaluation.
            const tfSec = TF_SECONDS[(triggerTf || 'FIVE_MINUTE').toUpperCase()] || 300;
            const nowSec = Math.floor(now / 1000);
            const closedBarOpenSec = Math.floor(nowSec / tfSec) * tfSec - tfSec;
            if (state.lastEvalBar[config.id] === closedBarOpenSec) continue;

            state.isProcessingMath[config.id] = true;
            state.lastMathRun[config.id] = now;
            state.lastEvalBar[config.id] = closedBarOpenSec;
            await supabase.from('strategy_config').update({ is_processing: true }).eq('id', config.id).eq('tenant_id', tenantId);
            await logAgentActivity(tenantId, "Sniper", config.asset, `Starting strategy evaluation for ${config.strategy} on ${config.asset}.`, "STRATEGY_EVAL_START");

            try {
                // 🟢 TF CANON (Phase 0.13.2): TF-scaled cooldown default.
                // 1M→5min | 5M→15min (identical to old default) | 15M→45min | 1H→3h | 1D→12h cap.
                // Explicit veto_cooldown_minutes in strategy config still wins.
                const triggerTfMinutes = (TF_SECONDS[(triggerTf || 'FIVE_MINUTE').toUpperCase()] || 300) / 60;
                const cooldownMins = params.veto_cooldown_minutes || Math.min(Math.max(3 * triggerTfMinutes, 5), 720);
                const lastVeto = config.last_veto_time ? new Date(config.last_veto_time).getTime() : 0;
                const isCooldownActive = (Date.now() - lastVeto) < (cooldownMins * 60000);

                // AM63 (Push 5) — venue-aware candle source. KRF ids use the shared
                // candle bridge (real Kraken OHLC); every other venue keeps the
                // byte-identical Coinbase path.
                // 🟢 AM68 hotfix 2 — KRS ids branch BEFORE the Coinbase default, so the
                // Coinbase candle path can never see a -SPOT-KRS id (that was the root
                // cause of the dormant krakenspot lane).
                const kfLane = isKrakenFuturesId(config.asset);
                const ksLane = isKrakenSpotId(config.asset);
                const fetchCandlesFor = (tf) => ksLane
                    ? fetchKrakenSpotCandles(config.asset, tf)
                    : (kfLane
                        ? fetchKrakenFuturesCandles(config.asset, tf)
                        : fetchCoinbaseData(config.asset, tf, apiKeyName, apiSecret));

                const [macroCandles, triggerCandles, candles15M, candles30M, candles6H, candles5M, candles1H] = await Promise.all([
                    fetchCandlesFor(macroTf),
                    fetchCandlesFor(triggerTf),
                    fetchCandlesFor('FIFTEEN_MINUTE').catch(() => []),
                    fetchCandlesFor('THIRTY_MINUTE').catch(() => []),
                    fetchCandlesFor('SIX_HOUR').catch(() => []),
                    triggerTf === 'FIVE_MINUTE' ? Promise.resolve(null) : fetchCandlesFor('FIVE_MINUTE').catch(() => []),
                    macroTf === 'ONE_HOUR' ? Promise.resolve(null) : fetchCandlesFor('ONE_HOUR').catch(() => [])
                ]);

                if (!macroCandles || !triggerCandles) continue;

                // 🟢 AM68 hotfix 2 — LOUD on data failure (the KRX loud-skip precedent).
                // A KRS asset with no candles must NEVER be silent-dormant again: the
                // operator's audit tab has to show WHY the lane produced no scan.
                if (ksLane && (macroCandles.length === 0 || triggerCandles.length === 0)) {
                    console.warn(`[AM68] Kraken Spot data unavailable for ${config.asset} — skipping this tick.`);
                    await logAgentActivity(tenantId, "Sniper", config.asset, `Kraken Spot data unavailable: no OHLC returned for ${config.asset} (${macroTf}/${triggerTf}) — skipped this tick.`, "WARN");
                    continue;
                }

                const c5m = triggerTf === 'FIVE_MINUTE' ? triggerCandles : candles5M;
                const c1h = macroTf === 'ONE_HOUR' ? macroCandles : candles1H;

                const momentumMatrix = {
                    '5M_Seq': getCVDSequence(c5m, 5),
                    '15M_Seq': getCVDSequence(candles15M, 5),
                    '30M_Seq': getCVDSequence(candles30M, 5),
                    '1H_Seq': getCVDSequence(c1h, 5),
                    '6H_Seq': getCVDSequence(candles6H, 5)
                };

                // AM63 (Push 5) — KRF has no Coinbase order book; build microstructure
                // from venue candles + the venue mark (bid/ask from the REST ticker).
                // 🟢 AM68 hotfix 2 — same for KRS (venue Depth book + REST ticker mark).
                const microstructure = ksLane
                    ? await fetchKrakenSpotMicrostructure(config.asset, triggerCandles, macroCandles)
                    : (kfLane
                        ? await fetchKrakenFuturesMicrostructure(config.asset, triggerCandles, macroCandles)
                        : await fetchMicrostructure(config.asset, triggerCandles, macroCandles, apiKeyName, apiSecret));

                const openTradesRes = await supabase.from('trade_logs').select('*').eq('symbol', config.asset).eq('strategy_id', config.strategy).eq('tenant_id', tenantId).is('exit_price', null).limit(1);
                let openTrade = openTradesRes?.data?.[0];

                // 🟢 TF CANON REGIME (Phase 0.11.1C — Hazard 2+3): compute the regime label
                // from FIXED timeframes (6H POC, 5M ATR, 6H CVD tide) so it never changes
                // with a strategy's macro_tf/trigger_tf. Signal evaluation still uses config
                // TFs (intended). Telemetry POC/nodes now match the snapshot canon
                // (get_market_state 6H volume profile) — live labels, backfill, and future
                // models all share one POC source.
                //
                // 🟢 PUSH AM53: hoisted ABOVE evaluateStrategy so the canon label can resolve
                // regime-conditional exit params for the signal execution itself.
                const canon6H = (candles6H && candles6H.length > 0) ? candles6H : (c1h || macroCandles);
                const canon5M = candles5M || c5m || triggerCandles;
                const canonProfile = computeVolumeProfile(canon6H, currentPrice);
                const canonAtr5m = computeAtr(canon5M, 14);
                const canonCvd6h = computeCandleCvd(canon6H, 50);
                const canonBidAskRatio = (() => {
                    try {
                        const bids = parseFloat(microstructure?.orderBook?.bids_50_levels) || 0;
                        const asks = parseFloat(microstructure?.orderBook?.asks_50_levels) || 0;
                        return asks > 0 ? bids / asks : 0;
                    } catch (e) { return 0; }
                })();
                const canonRegime = classifyCanonRegime({
                    price: currentPrice,
                    poc: canonProfile.macro_poc,
                    atr5m: canonAtr5m,
                    cvd6h: canonCvd6h,
                    bidAskRatio: canonBidAskRatio
                });

                // 🟢 PUSH AM53 — resolve regime-conditional EXIT params ONCE per entry from
                // the canon regime. HARD RULE: an open position never re-reads this map;
                // regime changes mid-trade do NOT retune it. Sizing/leverage stay global.
                // On an invalid map we FAIL LOUD and skip the entry — a bad map must never
                // silently trade on base params (the spec's "skip-if-unresolvable" rule).
                let regimeResolved;
                try {
                    regimeResolved = resolveRegimeParams(params, canonRegime);
                } catch (regimeErr) {
                    const msg = regimeErr?.error || regimeErr?.message || String(regimeErr);
                    console.error(`[SNIPER-${tenantId}] ❌ AM53 regime_params INVALID for ${config.asset}/${config.strategy}: ${msg} — entry skipped.`);
                    await logAgentActivity(tenantId, "Sniper", config.asset, `Invalid regime_params map — entry skipped: ${msg}`, "ERROR");
                    throw (regimeErr instanceof Error ? regimeErr : new Error(msg));
                }

                let decision = await evaluateStrategy(config.strategy, { macro: macroCandles, trigger: triggerCandles }, regimeResolved.params, tenantId);

                // 🟢 AM87 (rotation model — respects DB uniq_active_strategy_per_asset):
                // One ACTIVE host config per asset (router_managed=true). It evaluates
                // EVERY candidate in parameters.router_candidates on the same closed
                // candles and lets the selected regime winner's strategy run inside
                // the single active slot. Non-winner / no-signal outcomes set signal=null
                // and flow through the normal non-signal STABLE scan row with full audit.
                let routerWinner = null;       // { key, strategy, parameters, source } when winner signal is allowed to route
                let routerForcePaper = false;  // hard PAPER clamp for pingHermes
                let routerCore = null;         // selection + per-candidate evals, finalized after common telemetry merge
                let routerFault = null;
                if (state.strategyRouterEnabled && params.router_managed === true) {
                    try {
                        const labelerVersion = params.router_labeler || 'struct_v1';
                        const rawCands = (Array.isArray(params.router_candidates) && params.router_candidates.length > 0)
                            ? params.router_candidates.filter(c => c.enabled !== false) // AM88: UI standby toggle (enabled:false = benched, keeps seed)
                            : [{ strategy: config.strategy, parameters: params, seed: params.router_seed ? { regimes: params.router_seed.regimes || params.router_seed } : null }];
                        const candDefs = rawCands;
                        const evals = await Promise.all(candDefs.map(async (c) => {
                            const cp = (c.parameters && typeof c.parameters === 'object') ? c.parameters : params;
                            try { return await evaluateStrategy(c.strategy, { macro: macroCandles, trigger: triggerCandles }, cp, tenantId); }
                            catch (e) { return { signal: null, telemetry: { eval_error: e.message } }; }
                        }));
                        const h1ForRouter = (String(macroTf).toUpperCase() === 'ONE_HOUR') ? macroCandles : await fetchCandlesFor('ONE_HOUR').catch(() => []);
                        const labeler = buildExtendedLabeler({ macroCandles: h1ForRouter || [], labeler: labelerVersion });
                        const routerRegime = labeler.labelAt(Math.floor(Date.now() / 1000));
                        let liveMap = {};
                        if (evals.some(ev => ev && ev.signal)) {
                            const sinceIso = new Date(Date.now() - GATE_DEFAULTS.rollupDays * 86400000).toISOString();
                            const { data: closedRows } = await supabase.from('trade_logs')
                                .select('strategy_id,pnl,transaction_fee,exit_price,params_context')
                                .eq('tenant_id', tenantId).eq('symbol', config.asset).eq('execution_mode', 'PAPER')
                                .not('exit_time', 'is', null).not('exit_price', 'is', null).not('pnl', 'is', null)
                                .gte('created_at', sinceIso).limit(500);
                            liveMap = computeRouterLiveEvidence(closedRows || [], labelerVersion, ROUTER_DEFAULTS);
                        }
                        const cands = candDefs.map((c, i) => {
                            const key = String(c.strategy); // distinct slugs per asset (enforced by 1-row-per-slug-per-asset)
                            const seedMap = c.seed?.regimes || c.seed || params.router_seed?.regimes || {};
                            return { key, strategy: c.strategy, parameters: (c.parameters && typeof c.parameters === 'object') ? c.parameters : params,
                                seed: seedMap[routerRegime] || null, live: liveMap[key]?.[routerRegime] || null, eval: evals[i] };
                        });
                        const sel = selectRegimeWinner({ routerRegime, candidates: cands, cfg: {
                            ...ROUTER_DEFAULTS,
                            shrinkageK: (params.router_shrinkage_k != null && Number.isFinite(Number(params.router_shrinkage_k)))
                                ? Math.max(0, Number(params.router_shrinkage_k))
                                : ROUTER_DEFAULTS.shrinkageK
                        } });
                        const winnerCand = sel.winner ? cands.find(c => c.key === String(sel.winner.key)) : null;
                        routerCore = { sel, winnerCand, routerRegime, labelerVersion,
                            allSignals: Object.fromEntries(cands.map(c => [c.strategy, c.eval?.signal || null])) };
                        if (sel.winner && winnerCand?.eval?.signal) {
                            // Adopt the WINNING candidate's decision & clean telemetry; common
                            // canon/microstructure/exit fields are merged right below at 1626.
                            decision = { ...winnerCand.eval, telemetry: { ...(winnerCand.eval.telemetry || {}) } };
                        }
                    } catch (rErr) {
                        routerFault = rErr?.message || String(rErr);
                        console.warn(`[AM87-ROUTER] selection fault:`, routerFault);
                    }
                }

                decision.telemetry = { 
                    ...decision.telemetry, 
                    // 🟢 PUSH R: price in telemetry — revives L5 divergence + volatility
                    // for ALL paths (detector reads t.price from scan_results telemetry).
                    price: currentPrice.toFixed(2),
                    macro_poc: canonProfile.macro_poc.toFixed(2), upper_macro_node: canonProfile.upper_macro_node ? canonProfile.upper_macro_node.toFixed(2) : microstructure.indicators.upper_macro_node, lower_macro_node: canonProfile.lower_macro_node ? canonProfile.lower_macro_node.toFixed(2) : microstructure.indicators.lower_macro_node,
                    macro_cvd: canonCvd6h.toFixed(2), cvd: microstructure.indicators.current_cvd, 
                    sp500: microstructure.crossAsset?.sp500 || "N/A", 
                    dxy: microstructure.crossAsset?.dxy || "N/A",     
                    bids: microstructure.orderBook.bids_50_levels || 0, asks: microstructure.orderBook.asks_50_levels || 0, premium: microstructure.derivativesData.basis_premium_percent || 0,
                    // 🟢 shadow-v2: observable top-of-book bound for shadow-portfolio far-side repricing
                    // (already toFixed(2) strings from fetchMicrostructure — never re-format)
                    best_bid: microstructure.best_bid || null,
                    best_ask: microstructure.best_ask || null,
                    open_position: openTrade ? `${openTrade.side} @ $${openTrade.entry_price}` : (config.trap_side ? `TRAP ${config.trap_side} @ $${config.trap_price}` : "NONE"),
                    open_tp: openTrade?.tp_price || "NONE",
                    open_sl: openTrade?.sl_price || "NONE",
                    open_pnl: openTrade ? (openTrade.pnl || 0) : 0,
                    macro_regime_oracle: canonRegime || "EVALUATING", oracle_reasoning: "Awaiting signal...",
                    // 🟢 PUSH M: pair-scale regime — the strategy's OWN macro-TF structure read
                    regime_pair: (macroTf && macroCandles && macroCandles.length >= 30)
                        ? classifyPairRegime({
                            price: currentPrice,
                            poc: computeVolumeProfile(macroCandles, currentPrice).macro_poc,
                            atrMacro: computeAtr(macroCandles, 14),
                            macroCandles,
                            bidAskRatio: canonBidAskRatio
                          })
                        : null,
                    regime_pair_tf: (macroTf && macroCandles && macroCandles.length >= 30) ? macroTf : null,
                    // 🟢 PUSH AM53 — regime-conditional exit resolution (entry-time snapshot).
                    // regime_selected is recorded even when the map had no entry for it
                    // (overrides_applied {}) so gaps in the map are visible downstream.
                    // resolved_exit_params are the ACTUAL exit mechanics in force for this
                    // entry — execute-trade-mcp persists them into trade_logs.params_context
                    // so the watchdog locks to them instead of re-reading live config.
                    // NOTE (known limitation): the brain still authors decisionJson.tp_price/
                    // sl_price, so regime maps hard-bind the MECHANICAL paths (trap springs,
                    // config fallbacks) until the brain prompt is taught to honor them.
                    regime_selected: regimeResolved.regime_selected,
                    regime_params_applied: regimeResolved.overrides_applied,
                    resolved_exit_params: {
                        tripwire_percent: regimeResolved.params.tripwire_percent ?? null,
                        trail_step_percent: regimeResolved.params.trail_step_percent ?? null,
                        trail_activation_percent: regimeResolved.params.trail_activation_percent ?? null
                    },
                    // 🟢 PUSH AM53b — ONE coherent governing-geometry object for the brain.
                    // regime_selected/regime_params_applied/resolved_exit_params stay for
                    // AM53 compatibility; this is the single read the brain's REGIME MAP
                    // block consumes. source='map' when the map supplied an entry for this
                    // regime, 'base' when it fell back (gap in map, or no map at all).
                    regime_exit_geometry: {
                        regime_selected: regimeResolved.regime_selected,
                        tp_percent: regimeResolved.params.tp_percent ?? null,
                        sl_percent: regimeResolved.params.sl_percent ?? null,
                        tripwire_percent: regimeResolved.params.tripwire_percent ?? null,
                        trail_step_percent: regimeResolved.params.trail_step_percent ?? null,
                        trail_activation_percent: regimeResolved.params.trail_activation_percent ?? null,
                        source: (regimeResolved.regime_selected && Object.keys(regimeResolved.overrides_applied || {}).length > 0) ? 'map' : 'base'
                    }
                };

                // 🟢 AM87 — finalize router outcome AFTER common telemetry merge:
                // stamp per-bar audit on every router host scan row, apply candidate exit
                // geometry, block entries when a router position is already open on the
                // asset (max 1 at a time, matching backtest parity), and fail closed on fault.
                if (state.strategyRouterEnabled && params.router_managed === true) {
                    try {
                        const candSlugs = Array.from(new Set((Array.isArray(params.router_candidates) ? params.router_candidates : []).map(c => String(c.strategy || '').toLowerCase()).filter(Boolean)));
                        if (!candSlugs.includes(String(config.strategy || '').toLowerCase())) candSlugs.push(String(config.strategy || '').toLowerCase());
                        const { data: openRouterRows } = await supabase.from('trade_logs')
                            .select('id,strategy_id,side,entry_price,pnl,tp_price,sl_price,created_at')
                            .eq('tenant_id', tenantId).eq('symbol', config.asset).eq('execution_mode', 'PAPER')
                            .is('exit_price', null).limit(10);
                        const openRouterPos = (openRouterRows || []).find(r => candSlugs.includes(String(r.strategy_id || '').toLowerCase())) || null;
                        if (openRouterPos) {
                            openTrade = { ...openRouterPos };
                            decision.telemetry.open_position = `${openRouterPos.side} @ $${openRouterPos.entry_price}`;
                            decision.telemetry.open_tp = openRouterPos.tp_price || decision.telemetry.open_tp || 'NONE';
                        }
                        let outcome, reasonText;
                        if (routerFault) {
                            outcome = 'ROUTER_ERROR'; reasonText = `router selection fault: ${routerFault}`;
                        } else if (!routerCore || !routerCore.sel.winner) {
                            outcome = 'ROUTER_STAND_DOWN'; reasonText = routerCore?.sel?.reason || 'no winning candidate';
                        } else if (!routerCore.winnerCand?.eval?.signal) {
                            outcome = 'ROUTER_WINNER_HOLD'; reasonText = `regime winner ${routerCore.winnerCand.strategy} has no signal this bar (all signals=${JSON.stringify(routerCore.allSignals)})`;
                        } else if (openRouterPos) {
                            outcome = 'ROUTER_POSITION_OPEN'; reasonText = `router position already open (${openRouterPos.strategy_id} @ $${openRouterPos.entry_price}) — no stacking`;
                        } else {
                            outcome = 'ROUTED'; reasonText = routerCore.sel.reason;
                        }
                        const winnerObj = routerCore?.winnerCand || null;
                        if (outcome !== 'ROUTED') decision.signal = null;
                        routerWinner = outcome === 'ROUTED' ? winnerObj : null;
                        routerForcePaper = outcome === 'ROUTED';
                        routerAuditFinal(outcome, reasonText, openRouterPos);
                        // AM88c — visible per-bar router trace in Agent Session Logs (clean Router feed)
                        try {
                            const sigText = routerCore?.allSignals ? Object.entries(routerCore.allSignals).map(([k, v]) => `${k.replace(/_v\d+$/, '')}=${v || 'none'}`).join(', ') : '';
                            await logAgentActivity(tenantId, "Sniper", config.asset,
                                `Router regime=${routerCore?.routerRegime || '—'} · in charge=${routerWinner ? routerWinner.strategy : (routerCore?.winnerCand?.strategy || 'NONE')} (${routerCore?.sel?.source || 'none'}) → ${outcome}. Candidate signals: ${sigText}`,
                                "ROUTER").catch(() => {});
                        } catch (_) {}
                    } catch (finErr) {
                        decision.signal = null;
                        routerWinner = null; routerForcePaper = false;
                        decision.telemetry.strategy_router = { v: 1, outcome: 'ROUTER_ERROR', labeler_version: params.router_labeler || 'struct_v1', error: finErr.message, host_config_id: String(config.id) };
                    }
                }

                function routerAuditFinal(outcome, reasonText, openRouterPos) {
                    const rc = routerCore;
                    decision.telemetry.strategy_router = {
                        v: 1, labeler_version: rc?.labelerVersion || params.router_labeler || 'struct_v1',
                        router_regime: rc?.routerRegime || null,
                        outcome, reason: reasonText,
                        host_config_id: String(config.id),
                        candidate_key: routerWinner ? String(routerWinner.key) : (rc?.winnerCand ? String(rc.winnerCand.key) : null),
                        candidate_strategy: routerWinner ? routerWinner.strategy : (rc?.winnerCand?.strategy || null),
                        selected_strategy: rc?.sel?.winner?.strategy || null,
                        source: rc?.sel?.source || 'none',
                        winner_signal: rc?.winnerCand?.eval?.signal || null,
                        all_candidate_signals: rc?.allSignals || null,
                        candidates_summary: rc?.sel?.candidatesSummary || null,
                        gate_canon_regime: canonRegime,
                        open_router_position: openRouterPos ? openRouterPos.strategy_id : null,
                        ts: new Date().toISOString()
                    };
                    decision.telemetry.oracle_reasoning = (outcome === 'ROUTED')
                        ? `AM87 router ROUTED ${routerWinner.strategy} in ${rc.routerRegime} (${rc.sel.source}): ${reasonText}`
                        : `AM87 router ${outcome}: ${reasonText}.`;
                    if (outcome === 'ROUTED' && routerWinner) {
                        const wp = routerWinner.parameters || {};
                        decision.telemetry.regime_exit_geometry = {
                            regime_selected: decision.telemetry.regime_exit_geometry?.regime_selected || canonRegime,
                            tp_percent: wp.tp_percent ?? null, sl_percent: wp.sl_percent ?? null,
                            tripwire_percent: wp.tripwire_percent ?? null,
                            trail_step_percent: wp.trail_step_percent ?? null,
                            trail_activation_percent: wp.trail_activation_percent ?? null,
                            source: 'router_candidate'
                        };
                        // AM94 — candidate-level override wins ONLY when present; never clobber host
                        // tripwire/trail with candidate null (that disabled Watchdog trail on router trades).
                        const priorExitP = decision.telemetry.resolved_exit_params || {};
                        decision.telemetry.resolved_exit_params = {
                            tripwire_percent: wp.tripwire_percent ?? priorExitP.tripwire_percent ?? null,
                            trail_step_percent: wp.trail_step_percent ?? priorExitP.trail_step_percent ?? null,
                            trail_activation_percent: wp.trail_activation_percent ?? priorExitP.trail_activation_percent ?? null
                        };
                    }
                }

                // 🟢 PUSH AM5: live CoinGlass Tier 3 fuel — merge cg_* fields into telemetry.
                // Non-fatal: on failure Tier 3 stays neutral evidence (no cg_* fields).
                // 🟢 PUSH AM8: stamp cg_quadrant — price24h direction × cg_oi_delta_24h,
                // precomputed so the agent reads the stamp instead of re-deriving it.
                const cg = await fetchCoinGlass(config.asset, macroTf);
                if (cg) {
                    const price24hDelta = computePrice24hDelta(macroCandles);
                    decision.telemetry = {
                        ...decision.telemetry,
                        ...cg,
                        price24h_delta: Number.isFinite(price24hDelta) ? price24hDelta : null,
                        cg_quadrant: computeCgQuadrant(price24hDelta, cg.cg_oi_delta_24h)
                    };
                }

                // 🟢 PUSH AM5: on synthetic CDE venues, venue-native OI/basis is structural
                // noise (structurally 0 / frozen feed) — strip it so the agent never anchors
                // to it. Tier 3 is graded from cg_* CoinGlass fields instead.
                if (String(config.asset || '').toUpperCase().includes('-CDE')) {
                    delete decision.telemetry.premium;
                    delete decision.telemetry.basis_premium_percent;
                    decision.telemetry.synthetic_venue = true;
                }

                // ── NEXUS EMPIRICAL PRIOR PIPELINE (Phase D) ──
                // All 5 calls are non-fatal — priors enrich the agent's context
                // but never block the signal path. Module-level caching keeps
                // this ~1 DB round-trip per layer per 5-15 min.
                // NOTE: runs AFTER canon telemetry — currentRegimeCanon IS the
                // TF-invariant canon label (Phase 0.11), not the config-TF one.
                let calibrationBlock = null;      // L1/L2: empirical priors
                let modelPrediction = null;       // L3: win-probability model
                let regimeTransition = null;      // L4: transition probabilities
                let microstructureChange = null;  // L5: divergence/absorption/vol
                let archetypeResult = null;       // L5: archetype + stats

                const currentRegimeCanon = canonRegime;
                const snapshotForFeatures = {
                    current_price: currentPrice,
                    multi_timeframe_cvd: { '6H_Macro_Tide': parseFloat(decision.telemetry?.macro_cvd) || 0, '5M_Micro_Ripple': parseFloat(decision.telemetry?.cvd) || 0 },
                    volume_profile: { macro_poc: parseFloat(decision.telemetry?.macro_poc) || null, upper_node: parseFloat(decision.telemetry?.upper_macro_node) || null, lower_node: parseFloat(decision.telemetry?.lower_macro_node) || null },
                    order_book_depth: { bids_50_levels: parseFloat(decision.telemetry?.bids) || 0, asks_50_levels: parseFloat(decision.telemetry?.asks) || 0 },
                    volatility_atr: { '5M': microstructure?.indicators?.current_atr ? parseFloat(microstructure.indicators.current_atr) : null, Trigger: microstructure?.indicators?.current_atr ? parseFloat(microstructure.indicators.current_atr) : null },
                    regime: currentRegimeCanon
                };

                // AM92a — on routed trades the active lane is the router WINNER, not the host row's slug
                // (AM75 gate already uses this same identity). Priors/predictions must match traded strategy.
                const activeStrategySlug = (routerWinner && routerWinner.strategy) ? routerWinner.strategy : config.strategy;
                try {
                    calibrationBlock = await getCalibrationPriors(tenantId, config.asset, currentRegimeCanon, activeStrategySlug);
                } catch (e) { /* non-fatal */ }
                try {
                    modelPrediction = await getModelPrediction(tenantId, config.asset, currentRegimeCanon, activeStrategySlug, `${macroTf}/${triggerTf}`, snapshotForFeatures);
                } catch (e) { /* non-fatal */ }
                try {
                    regimeTransition = await getRegimeTransitions(config.asset, currentRegimeCanon);
                } catch (e) { /* non-fatal */ }
                try {
                    microstructureChange = await getMicrostructureChange(config.asset, snapshotForFeatures);
                } catch (e) { /* non-fatal */ }
                try {
                    if (microstructureChange?.available) {
                        archetypeResult = await classifyArchetype(tenantId, config.asset, snapshotForFeatures, currentRegimeCanon, microstructureChange);
                    }
                } catch (e) { /* non-fatal */ }

                let scanId = null;
                if (decision.signal) {
                    await logAgentActivity(tenantId, "Sniper", config.asset, `Signal detected: ${decision.signal} for ${routerWinner ? routerWinner.strategy : config.strategy}.`, "SIGNAL_DETECTED");
                    if (isCooldownActive) {
                        decision.statusOverride = `COOLDOWN (${cooldownMins}M)`;
                        decision.telemetry.oracle_reasoning = `System in penalty box. Ignoring ${decision.signal} signal.`;
                    } else {
                        const normalizedSignal = (decision.signal === 'LONG' || decision.signal === 'BUY') ? 'BUY' : 'SELL';

                        // 🟢 AM75 — Lane×Regime Gate: BINARY BLOCK|ALLOW execution-validity
                        // check (ratified 2026-12-28: NO THROTTLING). For AM87 routed winners,
                        // gate evidence is read for the WINNING strategy slug, not host's.
                        const gateStrategyId = routerWinner ? routerWinner.strategy : config.strategy;
                        if (state.regimeGateEnabled) {
                            const [modelSample, rollupSample] = await Promise.all([
                                fetchGateModelSample(tenantId, config.asset, canonRegime, gateStrategyId, GATE_DEFAULTS.modelFreshDays),
                                fetchGateRollupSample(tenantId, config.asset, canonRegime, gateStrategyId, GATE_DEFAULTS.rollupDays)
                            ]);
                            const gateSample = pickGateSample(modelSample, rollupSample);
                            const gateVerdict = decideGate({ n: gateSample?.n, expectancy: gateSample?.expectancy, capture: gateSample?.capture, sample: gateSample?.source });
                            decision.telemetry.regime_gate = {
                                action: gateVerdict.action,
                                source: gateSample?.source || 'none',
                                n: gateSample?.n ?? 0,
                                expectancy: gateSample?.expectancy ?? null,
                                capture: gateSample?.capture ?? null
                            };
                            if (gateVerdict.action === 'BLOCK') {
                                await executeGateBlock({ tenantId, config: routerWinner ? { ...config, strategy: gateStrategyId } : config, params, canonRegime, decision, normalizedSignal, gateSample, gateVerdict, triggerTf });
                                continue;
                            }
                        }

                        console.log(`[SNIPER-${tenantId}] Math signal detected for ${config.asset}. Fetching Core Memory & Waking Hermes...`);
                        
                        // 🟢 Pre-create scan_results row so scan_id can be passed to Hermes and agent_tool_calls
                        try {
                            const preTelemetry = { 
                                ...decision.telemetry, 
                                status_overlay: "HANDED TO AGENT", 
                                oracle_reasoning: "Ping sent to Agent Cortex. Awaiting autonomous execution or veto.",
                                // 🟢 Phase 3E: archetype from the enrichment pipeline
                                // (NULL until Phase D adds classifyArchetype upstream)
                                microstructure_archetype: archetypeResult?.archetype || null
                            };
                            const { data: scanRow, error: scanErr } = await supabase
                                .from('scan_results')
                                .insert([{
                                    tenant_id: tenantId,
                                    strategy: config.strategy,
                                    asset: config.asset,
                                    telemetry: preTelemetry,
                                    status: 'HERMES_NOTIFIED',
                                    evaluated_bar_time: newestClosedBarOpenTime(triggerTf)
                                }])
                                .select('id')
                                .single();
                            if (!scanErr && scanRow?.id) {
                                scanId = scanRow.id;
                            }
                        } catch (sErr) {
                            console.warn(`[SNIPER-${tenantId}] Pre-scan creation failed:`, sErr.message);
                        }

                        // 🟢 PUSH K: memories carry the canon (Phase 0.11.1C) label — match against
                        // the same canon label, not the config-TF microstructure classifier.
                        const currentRegime = currentRegimeCanon || null;

                        const scoredResult = await getScoredMemories(
                            tenantId, config.asset, currentRegime, normalizedSignal,
                            config.strategy, macroTf, triggerTf
                        );
                        const scoredMemories = scoredResult.memories || [];
                        const memoryString = scoredResult.text || "No core memory available for this asset.";
                        const memoryIds = scoredResult.ids || [];

                        // 🟢 PUSH AE: stamp cited memories into scan telemetry — the exact
                        // memories the scorer injected into the Hermes prompt, so the
                        // performance timeline can show citations without agent_tool_calls.
                        // Strictly additive; omitted entirely when nothing scored.
                        if (scoredMemories.length > 0) {
                            decision.telemetry.cited_memories = scoredMemories.slice(0, 3).map(m => ({
                                id: m.id,
                                excerpt: String(m.lesson_learned || m.working_thesis || '').slice(0, 200),
                            }));
                        }

                        let shadowLine = '';
                        try {
                            const { data: shadowStats } = await supabase
                                .from('shadow_portfolio')
                                .select('verdict, saved_amount, missed_amount')
                                .eq('asset', config.asset)
                                .eq('tenant_id', tenantId)
                                .gte('created_at', new Date(Date.now() - 7 * 86400000).toISOString());

                            if (shadowStats && shadowStats.length >= 3) {
                                const savedCount = shadowStats.filter(s => s.verdict === 'SAVED').length;
                                const missedCount = shadowStats.filter(s => s.verdict === 'MISSED').length;
                                const totalCount = shadowStats.length;
                                const savedRatio = (savedCount / totalCount * 100).toFixed(0);
                                
                                let pattern = '';
                                if (savedRatio > 70) pattern = '⚠ Your VETOs on this asset are mostly correct. Trust your caution.';
                                else if (savedRatio < 30) pattern = '⚠ Your VETOs on this asset are mostly wrong. Consider taking more trades.';
                                else pattern = 'Mixed VETO track record — evaluate each signal on its merits.';
                                
                                shadowLine = `\n\n--- SHADOW PORTFOLIO (${config.asset}, 7d) ---\n✅ SAVED: ${savedCount}/${totalCount} (${savedRatio}%)\n❌ MISSED: ${missedCount}/${totalCount}\n${pattern}`;
                            }
                        } catch (e) { /* non-fatal */ }

                        let activeTrapMessage = "";
                        if (!openTrade && config.trap_side && config.trap_price) {
                            const timeRemaining = Math.max(0, Math.round((new Date(config.trap_expires_at).getTime() - Date.now()) / 60000));
                            activeTrapMessage = `\n\n⚠️ ACTIVE GHOST TRAP ALERT:\nYou currently have an open VIRTUAL_TRAP set to ${config.trap_side} at $${config.trap_price} with ${timeRemaining}m remaining. Your previous working thesis was: "${config.active_thesis || 'None'}". Evaluate this new math signal against your previous thesis and decide if you should HOLD the existing trap, UPDATE it to a new level, or VETO to cancel the trap completely.`;
                        }

                        // 🟢 THE UPGRADE: Injecting Top 3 Walls into the Hermes Prompt
                        const bidWallsText = microstructure.orderBook.largest_bid_walls?.map((w, i) => `#${i+1}: ${w.size} contracts @ $${w.price}`).join('\n') || "None";
                        const askWallsText = microstructure.orderBook.largest_ask_walls?.map((w, i) => `#${i+1}: ${w.size} contracts @ $${w.price}`).join('\n') || "None";

                        await pingHermes({
                            tenant_id: tenantId,
                            asset: config.asset,
                            scan_id: scanId,
                            mode: "ENTRY",
                            message: `Mathematical Strategy ${routerWinner ? routerWinner.strategy : config.strategy} just fired a ${normalizedSignal} signal for ${config.asset} at $${currentPrice}.\n\nCORE MEMORY (Past Lessons for this asset):\n${memoryString}${shadowLine}\n\n── TIER 3 (ENERGY) — LIVE COINGLASS FUEL ──\nTier 3 is graded from cg_oi_close / cg_oi_delta_24h / cg_funding_oi_weighted in telemetry — real aggregated OI on the underlying (CoinGlass, current macro-TF window). The sniper has precomputed the quadrant for you: READ cg_quadrant in telemetry (FUNDED_RALLY | SQUEEZE | FUNDED_BREAKDOWN | FLUSH | NO_FUEL) — do NOT re-derive 'delta_oi = 0' from raw series. Direction applies to the SIGNAL'S side. On synthetic CDE venues, venue-native OI/basis is structural noise — never cite it, never veto on it. Tier 3 N/A on CoinGlass failure = neutral evidence, not a veto. AM8 LANE A: this is a STRATEGY SIGNAL — Tier 1 + Tier 3 are CONVICTION CONTEXT ONLY: they adjust your conviction_score and reported size, they can NOT veto. Valid vetoes here are execution/risk-rail vetoes only (spread/slippage, liquidity at level, max-pain pin within 1%, cascade/cluster in path, position conflicts, risk rails).\n\nFRACTAL MOMENTUM MATRIX (Last 5 CVDs):\n${JSON.stringify(momentumMatrix, null, 2)}\n\nLIQUIDITY MAP (Order Book Top 3 Walls):\nBIDS:\n${bidWallsText}\n\nASKS:\n${askWallsText}${activeTrapMessage}\n\nPlease fetch get_market_state, evaluate the X-Ray data against your SKILL.md memory, and use execute_order if you approve.\n\n── ALPHA HARVESTING FRAME ──\nThis is a new signal arriving while no trade is open. Your thesis and outcome will be stored in core memory and scored for future signals. Write your working_thesis for future-self: market context, the specific alpha edge, and your exit conditions.`,
                            openTrade: openTrade || null,
                            previous_thesis: config.active_thesis || "No previous thesis recorded.",
                            candles: triggerCandles.slice(-50),
                            indicators: microstructure.indicators,
                            macro_tf: macroTf,
                            trigger_tf: triggerTf,
                            execution_mode: routerForcePaper ? 'PAPER' : config.execution_mode,
                            strategy_id: routerWinner ? routerWinner.strategy : config.strategy,
                            version: config.version,
                            qty: (routerWinner?.parameters?.qty ?? params.qty) || 1,
                            memoryIds: memoryIds,
                            // ── NEXUS intelligence payloads (Phase D) ──
                            calibrationPriors: calibrationBlock,
                            modelPrediction: modelPrediction,
                            // 🟢 AM7 — Layer 3: trainer's top params profile for
                            // this bucket; the agent weighs it like a signal prior.
                            suggested_params: modelPrediction?.suggestedParams || null,
                            regimeTransition: regimeTransition,
                            microstructureChange: microstructureChange,
                            archetypeResult: archetypeResult,
                            // AG1: carry sniper-side telemetry (cited_memories, orderbook snapshot)
                            // so the brain can merge it into the saved scan_results row.
                            telemetry: decision.telemetry
                        });
                        await logAgentActivity(tenantId, "Sniper", config.asset, `Hermes notified about ${normalizedSignal} signal for ${config.asset}. Awaiting decision.`, "HERMES_NOTIFIED");

                        await supabase.from('strategy_config').update({ last_veto_time: new Date().toISOString() }).eq('id', config.id).eq('tenant_id', tenantId);

                        decision.statusOverride = 'HERMES_NOTIFIED';
                        decision.telemetry.oracle_reasoning = "Ping sent to Agent Cortex. Awaiting autonomous execution or veto.";
                        decision.telemetry.status_overlay = "HANDED TO AGENT";
                    }
                }

                let baseStatus = (config.trap_side && config.trap_price) ? "TRAP_ACTIVE" : "STABLE";
                const finalStatus = decision.statusOverride || (decision.signal ? "RESONANT" : baseStatus);
                
                if (scanId) {
                    await supabase.from('scan_results').update({ telemetry: decision.telemetry, status: finalStatus, evaluated_bar_time: newestClosedBarOpenTime(triggerTf) }).eq('id', scanId);
                } else {
                    await supabase.from('scan_results').insert([{ tenant_id: tenantId, strategy: config.strategy, asset: config.asset, telemetry: decision.telemetry, status: finalStatus, evaluated_bar_time: newestClosedBarOpenTime(triggerTf) }]);
                }

            } catch (e) {
                console.error(`[SNIPER-${tenantId}] ASSET ERROR ${config.asset}:`, e.message);
                await logAgentActivity(tenantId, "Sniper", config.asset, `Error during strategy evaluation for ${config.asset}: ${e.message}`, "ERROR");
            } finally {
                state.isProcessingMath[config.id] = false;
                await supabase.from('strategy_config').update({ is_processing: false }).eq('id', config.id).eq('tenant_id', tenantId);
            }
        }
    };

    // AM63 (Push 5) — Coinbase WebSocket lane (byte-identical to before the
    // extraction): parse the ticker, then drive processTick.
    ws.on('message', async (data) => {
        const message = JSON.parse(data);
        if (message.channel !== 'ticker' || !message.events) return;
        const tick = message.events[0].tickers[0];
        if (!tick) return;
        const currentPrice = parseFloat(tick.price);
        const wsAsset = tick.product_id;
        await processTick(wsAsset, currentPrice);
    });

    // AM63 (Push 5) — Kraken Futures (apiv3) REST lane. The Coinbase WS never ticks
    // a -PERP-KRF id, so KRF strategies would be dormant forever. This polls the
    // venue mark on the SAME cadence as the config sync and drives processTick.
    // NO WebSocket this push (the socket stack ships with the live push). Never
    // blocks a sweep: a failed mark fetch skips the asset LOUD.
    const kfPoll = async () => {
        try {
            const kfConfigs = (state.configs || []).filter(c => isKrakenFuturesId(c.asset));
            if (kfConfigs.length === 0) return;
            const seen = new Set();
            for (const config of kfConfigs) {
                const asset = String(config.asset).toUpperCase().trim();
                if (seen.has(asset)) continue;
                seen.add(asset);
                const mark = await fetchKrakenFuturesMark(asset);
                if (!mark) {
                    console.warn(`[AM63] KRF mark unavailable for ${asset} — skipping this poll.`);
                    await logAgentActivity(tenantId, "Sniper", asset, `[AM63] KRF mark unavailable — skipped this poll.`, "KRF_MARK_UNAVAILABLE");
                    continue;
                }
                await processTick(asset, mark.last);
            }
        } catch (e) {
            console.error(`[SNIPER-${tenantId}] KRF poll fault:`, e.message);
        }
    };
    const firstKfPoll = setTimeout(() => { kfPoll().catch(e => console.error('[SNIPER] first KRF poll fault:', e.message)); }, firstSweepDelayMs());
    registerTimer(`sniper:${tenantId}`, firstKfPoll);
    const kfPollTimer = setInterval(kfPoll, 30000);
    registerTimer(`sniper:${tenantId}`, kfPollTimer);

    // 🟢 AM68 hotfix 2 — Kraken SPOT (`-SPOT-KRS`) REST lane. Same shape as the KRF
    // lane: the Coinbase WS never ticks a -SPOT-KRS id, so krakenspot strategies were
    // dormant forever (no scans → no agent_session_logs → empty audit tab). Polls the
    // venue mark on the config-sync cadence and drives processTick. NO WebSocket.
    // LOUD on data failure — never silent-dormant again.
    const ksPoll = async () => {
        try {
            const ksConfigs = (state.configs || []).filter(c => isKrakenSpotId(c.asset));
            if (ksConfigs.length === 0) return;
            const seen = new Set();
            for (const config of ksConfigs) {
                const asset = String(config.asset).toUpperCase().trim();
                if (seen.has(asset)) continue;
                seen.add(asset);
                // Liveness beacon — one INFO log per KRS asset at sweep start, so the
                // audit tab shows the lane is alive immediately (the operator's exact
                // blind spot: an empty audit tab could not distinguish "no signals"
                // from "lane never ran").
                await logAgentActivity(tenantId, "Sniper", asset, `Kraken Spot sweep active for ${asset}.`, "INFO");
                const mark = await fetchKrakenSpotMark(asset);
                if (!mark) {
                    console.warn(`[AM68] Kraken Spot data unavailable for ${asset} — skipping this poll.`);
                    await logAgentActivity(tenantId, "Sniper", asset, `Kraken Spot data unavailable: no ticker/mark for ${asset} — skipped this poll.`, "WARN");
                    continue;
                }
                await processTick(asset, mark.last);
            }
        } catch (e) {
            console.error(`[SNIPER-${tenantId}] KRS poll fault:`, e.message);
        }
    };
    const firstKsPoll = setTimeout(() => { ksPoll().catch(e => console.error('[SNIPER] first KRS poll fault:', e.message)); }, firstSweepDelayMs());
    registerTimer(`sniper:${tenantId}`, firstKsPoll);
    const ksPollTimer = setInterval(ksPoll, 30000);
    registerTimer(`sniper:${tenantId}`, ksPollTimer);

    ws.on('close', () => {
        // PUSH AM35 — don't auto-reconnect after an intentional teardown
        // (billing lapsed): the registry timers/hooks were cleared.
        if (!stoppedSnipers.has(tenantId)) setTimeout(() => startSniper(tenantId), 5000);
    });
    ws.on('error', (err) => { console.error(`[SNIPER-${tenantId}] WebSocket Error:`, err.message); });
}

// PUSH AM35 — teardown registry: tenants whose billing lapsed get their
// sniper fully stopped (intervals cleared + WebSocket closed), not just
// halted. stopSniper is idempotent.
const stoppedSnipers = new Set();

export function stopSniper(tenantId) {
    stoppedSnipers.add(tenantId);
    stopWorkerTimers(`sniper:${tenantId}`);
    const ws = sniperSockets.get(tenantId);
    if (ws) { try { ws.close(); } catch (e) { /* already closed */ } sniperSockets.delete(tenantId); }
    // Allow a future re-boot (e.g. billing re-activated) to reconnect.
    setTimeout(() => stoppedSnipers.delete(tenantId), 10000);
}

async function logAgentActivity(tenant_id, agent_name, asset, log_message, log_type = 'INFO') {
    try {
        const { error } = await supabase.from('agent_session_logs').insert([
            { tenant_id, agent_name, asset, log_message, log_type, timestamp: new Date().toISOString() }
        ]);
        if (error) {
            console.error("[SNIPER LOGGING ERROR]: Failed to log agent activity:", error.message);
        }
    } catch (err) {
        console.error("[SNIPER LOGGING FATAL]: Uncaught error in logAgentActivity:", err.message);
    }
}