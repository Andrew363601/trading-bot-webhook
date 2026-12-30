// lib/venue-fees.js
// 🟢 AM72 — per-venue TAKER fee constants for the contract-spec panel.
// 🟢 AM77 — pure per-side fee estimator (estimateSideFeeUsd) for trade_logs stamping.
import { venueFromAssetId } from './venue-meta.js';
//
// SEMANTICS: TAKER_FEE_BPS_PER_SIDE is PER SIDE (one fill). A round trip = 2×.
// The platform's own fee model (backtester default 0.0008 = 8 bps) charges 8 bps
// per side = 16 bps round trip — so coinbase is 8 here, NOT 16.
//
// TODO: these are BASE-TIER constants, not the real per-account tier schedule.
// Replace with a live tier lookup when the venue fee APIs are wired. Until then
// they are documented constants (honest-absent is NOT used — the panel shows the
// base tier with a "/side" label so the number is never misread as round-trip).
export const TAKER_FEE_BPS_PER_SIDE = {
  coinbase: 8,        // Coinbase INTX/CDE base tier (matches the 0.0008 backtester default)
  krakenspot: 26,     // Kraken Pro spot base tier (0.26%)
  krakenfutures: 5,   // Kraken Futures base tier (0.05%)
  kraken: 5,          // Kraken US (Bitnomial) — manual venue; base-tier placeholder
};

/**
 * Taker fee in bps PER SIDE for a venue. Unknown venue → null (honest-absent).
 */
export function takerFeeBpsPerSide(venue) {
  const key = String(venue || '').toLowerCase().trim();
  if (!key) return null;
  return Object.prototype.hasOwnProperty.call(TAKER_FEE_BPS_PER_SIDE, key)
    ? TAKER_FEE_BPS_PER_SIDE[key]
    : null;
}

/**
 * Human label for the contract-spec panel, e.g. "Taker: 26 bps/side".
 * Unknown venue → "Taker: —".
 */
export function takerFeeLabel(venue) {
  const bps = takerFeeBpsPerSide(venue);
  return bps == null ? 'Taker: —' : `Taker: ${bps} bps/side`;
}

// 🟢 AM77 — the backtester default (8 bps/side). A tenant_settings row whose
// agent_taker_fee_rate equals this column default is treated as UNSET so the
// venue table can apply (migration 016 defaults every tenant to 0.0008).
export const DEFAULT_TAKER_FEE_RATE = 0.0008;

/**
 * AM77 — pure per-side taker fee estimate in USD.
 * Precedence: config → tenant (non-default) → venue table → 0.0008 default.
 * Returns { fee_usd, rate_bps, source } or null on non-finite/non-positive price or qty.
 */
export function estimateSideFeeUsd({ symbol, price, qty, configFeeRate, tenantFeeRate } = {}) {
  const p = Number(price);
  const q = Number(qty);
  if (!Number.isFinite(p) || !Number.isFinite(q) || p <= 0 || q <= 0) return null;

  const venue = venueFromAssetId(symbol) || 'coinbase';
  const cfg = Number(configFeeRate);
  const ten = Number(tenantFeeRate);

  let rate, source;
  if (Number.isFinite(cfg) && cfg > 0) {
    rate = cfg; source = 'config';
  } else if (Number.isFinite(ten) && ten > 0 && ten !== DEFAULT_TAKER_FEE_RATE) {
    rate = ten; source = 'tenant';
  } else {
    const bps = takerFeeBpsPerSide(venue);
    if (bps != null) { rate = bps / 10000; source = 'venue'; }
    else { rate = DEFAULT_TAKER_FEE_RATE; source = 'default'; }
  }
  return { fee_usd: rate * p * q, rate_bps: rate * 10000, source };
}
