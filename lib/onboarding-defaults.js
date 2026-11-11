// lib/onboarding-defaults.js
// 🟢 AM74 — ONBOARDING DEFAULTS + the PAPER auto-deploy sizing rule.
//
// The activation CTA (components/DeployFirstStrategyCard.js) deploys a CURATED
// built-in strategy in PAPER mode. strategy_library has NO rating/score column
// (only latest_backtest), so "best-rated" is a curated constant here — one
// source of truth the UI and the am74 gate both read.
//
// PURE + dependency-free so it can be imported by the client bundle and by the
// behavioral vector in scripts/am74-check.mjs.

// The curated default: a built-in (strategy-router.js BUILT_IN_STRATEGIES) that
// resolves without a library row, so a brand-new tenant can deploy immediately.
export const DEFAULT_PAPER_STRATEGY = 'ORACLE_PRICE_ACTION_V1';
export const DEFAULT_PAPER_VERSION = 'v1.0';
export const DEFAULT_PAPER_EXCHANGE = 'coinbase';
export const DEFAULT_PAPER_ASSET = 'BTC-PERP-INTX';

// The picker options. Coinbase + BTC-PERP-INTX is the recommended default; the
// rest are the majors the Coinbase catalog exposes (available-assets.js).
export const PAPER_ASSET_OPTIONS = [
  { exchange: 'coinbase', asset: 'BTC-PERP-INTX', label: 'BTC perpetual', recommended: true },
  { exchange: 'coinbase', asset: 'ETH-PERP-INTX', label: 'ETH perpetual' },
  { exchange: 'coinbase', asset: 'SOL-PERP-INTX', label: 'SOL perpetual' },
  { exchange: 'coinbase', asset: 'XRP-PERP-INTX', label: 'XRP perpetual' },
];

// 🟢 AM74 — PAPER sizing rule. The spec: "qty derived from the user's risk
// answers (risk % × balance → position size, respect venue ordermin/costmin)".
//   notional = (riskPerTradePercent / 100) × accountBalanceUsd
//   qty      = notional / (price × contractSize)
// then clamped UP to ordermin (venue minimum qty) and, when costmin is known,
// clamped so qty × price × contractSize >= costmin. Returns a positive number,
// or null when the inputs cannot produce a sane size (caller falls back to 1).
export function derivePaperQty({
  accountBalanceUsd,
  riskPerTradePercent,
  price,
  contractSize = 1,
  ordermin = null,
  costmin = null,
} = {}) {
  const balance = parseFloat(accountBalanceUsd);
  const riskPct = parseFloat(riskPerTradePercent);
  const px = parseFloat(price);
  const cs = parseFloat(contractSize) || 1;

  if (!Number.isFinite(balance) || balance <= 0) return null;
  if (!Number.isFinite(riskPct) || riskPct <= 0) return null;
  if (!Number.isFinite(px) || px <= 0) return null;

  const notional = (riskPct / 100) * balance;
  let qty = notional / (px * cs);

  // Respect the venue minimum order size (qty).
  const minQty = parseFloat(ordermin);
  if (Number.isFinite(minQty) && minQty > 0 && qty < minQty) qty = minQty;

  // Respect the venue minimum notional (costmin) when known.
  const minCost = parseFloat(costmin);
  if (Number.isFinite(minCost) && minCost > 0) {
    const minQtyForCost = minCost / (px * cs);
    if (qty < minQtyForCost) qty = minQtyForCost;
  }

  if (!Number.isFinite(qty) || qty <= 0) return null;
  // Round to a sane precision (8 dp) so the venue does not reject a long float.
  return Math.round(qty * 1e8) / 1e8;
}
