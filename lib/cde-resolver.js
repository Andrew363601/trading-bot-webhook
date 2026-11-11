// lib/cde-resolver.js
// 🟢 AM74 — WEBHOOK DORMANCY FIX: the forward (bare CDE code → full tradeable id)
// resolver. Before AM74, create-webhook-strategy.js stored the BARE code (e.g.
// 'ETP') while the sniper/engine fetch and execute the FULL id (e.g.
// 'ETP-20DEC30-CDE') — so a webhook strategy could never be fetched or executed
// (the "dormant webhook" bug).
//
// Every other CDE map in the repo is the REVERSE direction (code → base ticker:
// ETP → ETH). This is the ONE forward map. It is PURE + dependency-free so it can
// be imported by the API routes and by the behavioral vector in am74-check.mjs.
//
// The full id is `<CDE_CODE>-<EXPIRY>-CDE`. The expiry is the Coinbase Financial
// Markets (CFM) contract expiry; the known live expiry is 20DEC30. When the venue
// rolls the contract the map below must be updated (the catalog is authoritative
// at runtime — see resolveFullCdeId's optional catalog probe).

// The CDE code → full tradeable id map. Keys mirror CRYPTO_CDE_LABELS in
// create-webhook-strategy.js (plus BCP, which that map was missing).
export const CDE_FULL_IDS = {
  BIP: 'BIP-20DEC30-CDE', // BTC
  ETP: 'ETP-20DEC30-CDE', // ETH
  SLP: 'SLP-20DEC30-CDE', // SOL
  DOP: 'DOP-20DEC30-CDE', // DOGE
  LCP: 'LCP-20DEC30-CDE', // LTC
  AVP: 'AVP-20DEC30-CDE', // AVAX
  LNP: 'LNP-20DEC30-CDE', // LINK
  XPP: 'XPP-20DEC30-CDE', // XRP
  WLD: 'WLD-20DEC30-CDE', // WLD
  BCP: 'BCP-20DEC30-CDE', // BCH
};

// The default CFM expiry suffix (used to synthesize an id for an unmapped code).
export const CDE_EXPIRY_SUFFIX = '20DEC30-CDE';

/**
 * Resolve a bare CDE code (or a base ticker) to the full tradeable id.
 *
 * Accepts:
 *   'ETP'            → 'ETP-20DEC30-CDE'
 *   'ETH'            → 'ETP-20DEC30-CDE'  (base ticker → code → full id)
 *   'ETP-20DEC30-CDE'→ 'ETP-20DEC30-CDE'  (already full — passthrough)
 *   'BTC-PERP-INTX'  → 'BTC-PERP-INTX'    (non-CDE — passthrough)
 *
 * @param {string} input bare code, base ticker, or an already-full id
 * @param {object} [opts]
 * @param {object} [opts.catalog] optional { [baseOrCode]: fullId } map from a
 *        runtime venue probe (authoritative when present)
 * @returns {string} the full id, or the input unchanged when it is not a CDE code
 */
export function resolveFullCdeId(input, { catalog = null } = {}) {
  const raw = String(input || '').toUpperCase().trim();
  if (!raw) return raw;

  // Already a full id (carries the -CDE suffix) → passthrough.
  if (raw.includes('-CDE')) return raw;

  // A runtime catalog (venue probe) wins when it knows the code.
  if (catalog && typeof catalog === 'object') {
    if (catalog[raw]) return catalog[raw];
  }

  // Direct code hit.
  if (CDE_FULL_IDS[raw]) return CDE_FULL_IDS[raw];

  // Base-ticker hit (ETH → ETP). CRYPTO_CDE_LABELS is the code→base map; invert it.
  const BASE_TO_CODE = {
    BTC: 'BIP', ETH: 'ETP', SOL: 'SLP', DOGE: 'DOP', LTC: 'LCP',
    AVAX: 'AVP', LINK: 'LNP', XRP: 'XPP', WLD: 'WLD', BCH: 'BCP',
  };
  const code = BASE_TO_CODE[raw];
  if (code && CDE_FULL_IDS[code]) return CDE_FULL_IDS[code];

  // Unknown code → synthesize the default-expiry id so the row is at least
  // fetchable-shaped (never leave a bare code that the engine cannot resolve).
  // Only do this for short alphabetic codes (a CDE code is 3 letters).
  if (/^[A-Z]{2,5}$/.test(raw)) return `${raw}-${CDE_EXPIRY_SUFFIX}`;

  // Not a CDE code (e.g. BTC-PERP-INTX) → passthrough.
  return raw;
}

/**
 * True when the input is a bare CDE code that needs resolving (not already full,
 * not a non-CDE venue id).
 */
export function isBareCdeCode(input) {
  const raw = String(input || '').toUpperCase().trim();
  if (!raw || raw.includes('-')) return false;
  return /^[A-Z]{2,5}$/.test(raw);
}
