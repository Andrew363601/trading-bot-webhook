// scripts/am75-gate-check.mjs
// AM75 — Lane×Regime Gate push check. Standalone: no DB, no node_modules.
//   node scripts/am75-gate-check.mjs
// Pure-rule asserts run against lib/regime-gate.js; static asserts read the
// touched sources so the BLOCK/ALLOW wiring is provable without a runtime.
// (Repo precedent: am72-check.mjs / am73-check.mjs.)

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { decideGate, pickGateSample, GATE_DEFAULTS } from '../lib/regime-gate.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(root, p), 'utf8');

let pass = 0, fail = 0;
function check(label, cond) {
  if (cond) { pass++; console.log(`  ✅ ${label}`); }
  else { fail++; console.error(`  ❌ ${label}`); }
}

const model = (n, expectancy, capture) => ({ source: 'model', n, expectancy, capture });
const rollup = (n, expectancy, capture) => ({ source: 'empirical', n, expectancy, capture });

console.log('\n── decideGate: ratified verdict table ──');
check('ETH×CHOP n=51 exp=-4.04 pf=0.41 → BLOCK', decideGate({ n: 51, expectancy: -4.04, capture: 0.41, sample: 'empirical' }).action === 'BLOCK');
check('SOL×TREND n=46 exp=+0.93 pf=1.39 → ALLOW', decideGate({ n: 46, expectancy: 0.93, capture: 1.39, sample: 'empirical' }).action === 'ALLOW');
check('XRP×CHOP n=17 exp=-5.71 pf=0.28 → ALLOW (n<30)', decideGate({ n: 17, expectancy: -5.71, capture: 0.28, sample: 'empirical' }).action === 'ALLOW');
check('no evidence (sample none) → ALLOW', decideGate({ n: null, expectancy: null, capture: null, sample: 'none' }).action === 'ALLOW');
check('no evidence (no args at all) → ALLOW', decideGate().action === 'ALLOW');
check('default: n=21 watched band stays ALLOW even with pf=0.50', decideGate({ n: 21, expectancy: -2.29, capture: 0.50, sample: 'empirical' }).action === 'ALLOW');
check('cfg override blockMinN=20 blocks the 20-band (open knob, not shipped)', decideGate({ n: 21, expectancy: -2.29, capture: 0.50, sample: 'empirical', cfg: { blockMinN: 20 } }).action === 'BLOCK');
check('pf exactly at floor 1.0 with exp<=0 → BLOCK (expectancy arm)', decideGate({ n: 30, expectancy: 0, capture: 1.0, sample: 'empirical' }).action === 'BLOCK');
check('exp>0 but pf<1.0 → BLOCK (capture arm)', decideGate({ n: 40, expectancy: 0.5, capture: 0.98, sample: 'empirical' }).action === 'BLOCK');
check('pf=1.0 and exp>0 → ALLOW', decideGate({ n: 40, expectancy: 1.2, capture: 1.0, sample: 'empirical' }).action === 'ALLOW');
check('null capture (no losers) and exp>0 → ALLOW', decideGate({ n: 35, expectancy: 3.1, capture: null, sample: 'model' }).action === 'ALLOW');
check('null capture but exp<=0 → BLOCK (expectancy arm)', decideGate({ n: 35, expectancy: -0.01, capture: null, sample: 'model' }).action === 'BLOCK');
check('ratified defaults: 14d model freshness / 90d rollup / n>=30 / pf<1.0', GATE_DEFAULTS.modelFreshDays === 14 && GATE_DEFAULTS.rollupDays === 90 && GATE_DEFAULTS.blockMinN === 30 && GATE_DEFAULTS.captureFloor === 1.0);

console.log('\n── pickGateSample: larger n wins, tie → model ──');
check('model n=21 vs rollup n=46 → empirical', pickGateSample(model(21, 0, 0), rollup(46, 0, 0))?.source === 'empirical');
check('model n=46 vs rollup n=21 → model', pickGateSample(model(46, 0, 0), rollup(21, 0, 0))?.source === 'model');
check('46 vs 46 tie → model', pickGateSample(model(46, 0, 0), rollup(46, 0, 0))?.source === 'model');
check('model only → model', pickGateSample(model(21, 0, 0), null)?.source === 'model');
check('rollup only → empirical', pickGateSample(null, rollup(38, 0, 0))?.source === 'empirical');
check('neither → null', pickGateSample(null, null) === null);

console.log('\n── static: sniper wiring ──');
const sniper = read('workers/sniper.js');
const gateHelpers = sniper.slice(sniper.indexOf('async function fetchGateModelSample'), sniper.indexOf('const tenantRAM = new Map();'));
check('gate helpers present (model read + rollup read + BLOCK writer)', gateHelpers.includes('fetchGateRollupSample') && gateHelpers.includes('executeGateBlock'));
check('BLOCK writer: exactly one scan_results insert', (gateHelpers.match(/from\('scan_results'\)/g) || []).length === 1);
check('BLOCK writer: scan insert is status VETO', gateHelpers.includes("status: 'VETO'"));
check('BLOCK writer: exactly one risk_veto_log insert', (gateHelpers.match(/from\('risk_veto_log'\)/g) || []).length === 1);
check('BLOCK writer: never wakes the brain (no pingHermes)', !gateHelpers.includes('pingHermes'));
check('BLOCK writer: never mutates config (no strategy_config)', !gateHelpers.includes("from('strategy_config')"));
check('BLOCK writer: reason carries the numbers', gateHelpers.includes('AM75 lane×regime gate: BLOCK') && gateHelpers.includes('exp=') && gateHelpers.includes('pf='));
check('gate call sits after normalizedSignal, before the HERMES_NOTIFIED pre-scan', (() => {
  const nsIdx = sniper.indexOf("const normalizedSignal = (decision.signal === 'LONG' || decision.signal === 'BUY') ? 'BUY' : 'SELL';");
  const gateIdx = sniper.indexOf('if (state.regimeGateEnabled) {');
  const insertIdx = sniper.indexOf("status: 'HERMES_NOTIFIED'");
  return nsIdx !== -1 && gateIdx > nsIdx && insertIdx > gateIdx;
})());
check('exactly one pingHermes call site (ALLOW path unchanged)', (sniper.match(/await pingHermes\(\{/g) || []).length === 1);
check('ALLOW path keeps HERMES_NOTIFIED pre-scan', sniper.includes("status: 'HERMES_NOTIFIED'"));
check('telemetry key regime_gate { action, source, n, expectancy, capture }', /regime_gate = \{\s*action: gateVerdict\.action/.test(sniper) && sniper.includes('source: gateSample?.source'));
check('gate inert by default (state.regimeGateEnabled starts false)', sniper.includes('regimeGateEnabled: false'));
check('BLOCK path ends the tick with continue', /gateVerdict\.action === 'BLOCK'\) \{\s*await executeGateBlock\([^;]*\);\s*continue;/.test(sniper));
check('no throttle anywhere in the gate surface', !/throttle/i.test(gateHelpers) && !/throttle/i.test(read('lib/regime-gate.js')));

console.log('\n── static: shadow fallback (optional hunk, included) ──');
const shadow = read('workers/shadow-portfolio.js');
check('stale-pair guard present (30min)', shadow.includes('GATE_PAIR_MAX_AGE_MS'));
check('direction inference consumes resolvedSignal', shadow.includes('inferSignalDirection(resolvedSignal?.marketState'));
check('price/regime consume resolvedSignal', shadow.includes('let vetoPrice = resolvedSignal?.price || null;'));
check('far-side fills read veto telemetry on gate fallback', shadow.includes('gateFallback ? telemetry : (signal?.telemetry || {})'));
check('fallback reads veto-row own telemetry (price / MARKET_STATE / macro_regime_oracle)', shadow.includes('telemetry.price ?? telemetry.CURRENT_PRICE') && shadow.includes('telemetry.macro_regime_oracle') && shadow.includes('telemetry.MARKET_STATE'));

console.log('\n── static: migration 065 ──');
const mig = read('supabase/migrations/065-regime-gate-toggle.sql');
check('regime_gate_enabled BOOLEAN NOT NULL DEFAULT FALSE', mig.includes('regime_gate_enabled BOOLEAN NOT NULL DEFAULT FALSE'));
check('idempotent (ADD COLUMN IF NOT EXISTS)', mig.includes('ADD COLUMN IF NOT EXISTS'));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
