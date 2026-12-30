// scripts/am77-fee-check.mjs
// AM77 — transaction_fee stamping check. Standalone: no DB, no node_modules.
//   node scripts/am77-fee-check.mjs
// Pure-rule asserts run against lib/venue-fees.js + lib/venue-meta.js; static
// asserts read the touched sources so the stamping wiring is provable without a
// runtime. (Repo precedent: am72-check.mjs / am75-gate-check.mjs.)

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { estimateSideFeeUsd, TAKER_FEE_BPS_PER_SIDE } from '../lib/venue-fees.js';
import { venueFromAssetId } from '../lib/venue-meta.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(root, p), 'utf8');

let pass = 0, fail = 0;
function check(label, cond) {
  if (cond) { pass++; console.log(`  ✅ ${label}`); }
  else { fail++; console.error(`  ❌ ${label}`); }
}

console.log('\n── estimateSideFeeUsd: venue table vectors ──');
const ks = estimateSideFeeUsd({ symbol: 'ETH-SPOT-KRS', price: 1000, qty: 1 });
check('krakenspot 26 bps × 1000 → 2.60', ks && Math.abs(ks.fee_usd - 2.60) < 1e-9 && ks.rate_bps === 26 && ks.source === 'venue');
const kf = estimateSideFeeUsd({ symbol: 'XRP-PERP-KRF', price: 10000, qty: 1 });
check('krakenfutures 5 bps × 10000 → 5.00', kf && Math.abs(kf.fee_usd - 5.00) < 1e-9 && kf.rate_bps === 5 && kf.source === 'venue');
const cb = estimateSideFeeUsd({ symbol: 'BTC-PERP-INTX', price: 1000, qty: 1 });
check('coinbase 8 bps × 1000 → 0.80', cb && Math.abs(cb.fee_usd - 0.80) < 1e-9 && cb.rate_bps === 8 && cb.source === 'venue');
const krx = estimateSideFeeUsd({ symbol: 'SOL-PERP-KRX-5000', price: 1000, qty: 1 });
check('kraken (KRX) 5 bps × 1000 → 0.50', krx && Math.abs(krx.fee_usd - 0.50) < 1e-9 && krx.rate_bps === 5);
const unk = estimateSideFeeUsd({ symbol: 'WEIRD-THING', price: 1000, qty: 1 });
check('unknown symbol → coinbase 8 bps (0.80)', unk && Math.abs(unk.fee_usd - 0.80) < 1e-9 && unk.rate_bps === 8);

console.log('\n── rate precedence ──');
const cfgWin = estimateSideFeeUsd({ symbol: 'ETH-SPOT-KRS', price: 1000, qty: 1, configFeeRate: 0.001, tenantFeeRate: 0.002 });
check('config override wins over tenant + venue', cfgWin && cfgWin.source === 'config' && Math.abs(cfgWin.fee_usd - 1.0) < 1e-9);
const tenWin = estimateSideFeeUsd({ symbol: 'ETH-SPOT-KRS', price: 1000, qty: 1, tenantFeeRate: 0.002 });
check('non-default tenant override beats venue', tenWin && tenWin.source === 'tenant' && Math.abs(tenWin.fee_usd - 2.0) < 1e-9);
const tenDefault = estimateSideFeeUsd({ symbol: 'ETH-SPOT-KRS', price: 1000, qty: 1, tenantFeeRate: 0.0008 });
check('tenant default 0.0008 falls through to venue (26 bps)', tenDefault && tenDefault.source === 'venue' && tenDefault.rate_bps === 26);

console.log('\n── non-finite → null ──');
check('NaN price → null', estimateSideFeeUsd({ symbol: 'ETH-SPOT-KRS', price: NaN, qty: 1 }) === null);
check('zero qty → null', estimateSideFeeUsd({ symbol: 'ETH-SPOT-KRS', price: 1000, qty: 0 }) === null);
check('missing args → null', estimateSideFeeUsd() === null);

console.log('\n── venue derivation table ──');
check('ETH-SPOT-KRS → krakenspot', venueFromAssetId('ETH-SPOT-KRS') === 'krakenspot');
check('XRP-PERP-KRF → krakenfutures', venueFromAssetId('XRP-PERP-KRF') === 'krakenfutures');
check('BTC-PERP-KRX-0.01 → kraken', venueFromAssetId('BTC-PERP-KRX-0.01') === 'kraken');
check('BTC-PERP-INTX → coinbase', venueFromAssetId('BTC-PERP-INTX') === 'coinbase');
check('venue-fees keys cover all four venues', ['coinbase', 'krakenspot', 'krakenfutures', 'kraken'].every((k) => k in TAKER_FEE_BPS_PER_SIDE));

console.log('\n── static: execute-trade-mcp wiring ──');
const ex = read('lib/execute-trade-mcp.js');
check('no remaining data._transaction_fee ?? null', !/data\._transaction_fee \?\? null/.test(ex));
check('estimateSideFeeUsd imported', /import \{ estimateSideFeeUsd \} from '\.\/venue-fees\.js'/.test(ex));
check('four entry sites stamp computed fee', (ex.match(/transaction_fee: (ks|kf|live|paper)EntryFee \?/g) || []).length === 4);
check('close write-back stamps round-trip fee', /transaction_fee: roundTripFee,/.test(ex));
check('fee_basis stamped in params_context', /entryParamsContext\.fee_basis = 'estimate_base_tier'/.test(ex));
check('tenant fee read is cached (TTL)', /tenantFeeRateCache/.test(ex) && /TENANT_FEE_TTL_MS/.test(ex));

console.log('\n── static: scope guards ──');
check('backtester untouched', !/estimateSideFeeUsd/.test(read('lib/backtester.js')));
check('shadow untouched', !/estimateSideFeeUsd/.test(read('workers/shadow-portfolio.js')));
check('no throttle scope creep', !/throttle/i.test(read('lib/venue-fees.js')));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
