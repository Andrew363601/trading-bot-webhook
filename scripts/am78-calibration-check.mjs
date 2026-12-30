// scripts/am78-calibration-check.mjs
// AM78 — calibration loop alignment: reader threshold + trainer window.
// Standalone: no DB, no node_modules.
//   node scripts/am78-calibration-check.mjs
//
// lib/predictive-regression.js builds a Supabase client at module load, so it
// cannot be imported here. The reader's tier chain is re-simulated against the
// constant extracted from source; the trainer is checked statically.
// (Repo precedent: am72-check.mjs / am75-gate-check.mjs / am77-fee-check.mjs.)

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(root, p), 'utf8');

let pass = 0, fail = 0;
function check(label, cond) {
  if (cond) { pass++; console.log(`  ✅ ${label}`); }
  else { fail++; console.error(`  ❌ ${label}`); }
}

const READER = 'lib/predictive-regression.js';
const TRAINER = 'lib/train-calibration-models.py';
const reader = read(READER);
const trainer = read(TRAINER);

console.log('\n── reader: MIN_SAMPLES constant ──');
const m = reader.match(/^const MIN_SAMPLES = (\d+);$/m);
check('MIN_SAMPLES is declared as a literal', !!m);
const MIN_SAMPLES = m ? Number(m[1]) : NaN;
check('MIN_SAMPLES === 20 (matches writer gate)', MIN_SAMPLES === 20);
check('the old 50-sample gate is gone', !/MIN_SAMPLES = 50/.test(reader));
check('comment cites the writer gate (MIN_TENANT_SAMPLES = 20)',
  /MIN_TENANT_SAMPLES = 20/.test(reader));
check('comment cites AM78', /AM78/.test(reader));

console.log('\n── reader: tier chain behaviour (simulated) ──');
// Mirror of the six-tier loop in getModelPrediction (L63–85).
const TIERS = [
  { tenant: 'T', strategy: 'S', tf: 'M/T' },
  { tenant: null, strategy: 'S', tf: 'M/T' },
  { tenant: 'T', strategy: 'ANY', tf: 'M/T' },
  { tenant: null, strategy: 'ANY', tf: 'M/T' },
  { tenant: 'T', strategy: 'ANY', tf: null },
  { tenant: null, strategy: 'ANY', tf: null },
];
function resolve(table) {
  for (let i = 0; i < TIERS.length; i++) {
    const a = TIERS[i];
    const row = table.find((r) =>
      r.tenant === a.tenant && r.strategy === a.strategy && r.tf === a.tf);
    if (row && row.sample_count >= MIN_SAMPLES) {
      return { available: true, tier: i + 1, scope: a.tenant === null ? 'global' : 'tenant', sampleCount: row.sample_count };
    }
  }
  return { available: false };
}

const n20 = resolve([{ tenant: 'T', strategy: 'S', tf: 'M/T', sample_count: 20 }]);
check('n=20 row at tier 1 → available, tier 1', n20.available === true && n20.tier === 1 && n20.sampleCount === 20);
check('n=20 row is tenant-scoped', n20.scope === 'tenant');

const n19 = resolve([{ tenant: 'T', strategy: 'S', tf: 'M/T', sample_count: 19 }]);
check('n=19 row at tier 1 → rejected', n19.available === false);

const n19all = resolve(TIERS.map((a) => ({ ...a, sample_count: 19 })));
check('n=19 at ALL six tiers → {available:false}', n19all.available === false);

const n20tier6 = resolve([{ tenant: null, strategy: 'ANY', tf: null, sample_count: 20 }]);
check('n=20 row at tier 6 → available, tier 6, global',
  n20tier6.available === true && n20tier6.tier === 6 && n20tier6.scope === 'global');

const n20tier2 = resolve([{ tenant: null, strategy: 'S', tf: 'M/T', sample_count: 20 }]);
check('n=20 global row at tier 2 → available, tier 2', n20tier2.available === true && n20tier2.tier === 2);

console.log('\n── reader: fallback winProbability path ──');
check('winProbability falls back to metrics.win_rate ?? 0.5',
  /winProbability = metrics\.win_rate \?\? 0\.5;/.test(reader));
check('sampleCount rides in the payload', /sampleCount: row\.sample_count,/.test(reader));
check('tier rides in the payload', /tier: row\._tier,/.test(reader));

console.log('\n── trainer: CUTOFF window ──');
const c = trainer.match(/^CUTOFF = \(datetime\.now\(timezone\.utc\) - timedelta\(days=(\d+)\)\)/m);
check('CUTOFF is declared with a literal day count', !!c);
const CUTOFF_DAYS = c ? Number(c[1]) : NaN;
check('CUTOFF === 90 days', CUTOFF_DAYS === 90);
check('the old 30-day window is gone', !/timedelta\(days=30\)/.test(trainer));
check('comment cites AM78', /AM78/.test(trainer));
check('comment cites the AM75 90-day gate window', /AM75/.test(trainer) && /90/.test(trainer));
check('synthetic-era guard comment says 90 days', /last 90 days of real/.test(trainer));

console.log('\n── trainer: write gates unchanged ──');
check('MIN_TENANT_SAMPLES === 20 (unchanged)', /^MIN_TENANT_SAMPLES = 20$/m.test(trainer));
check('MIN_GLOBAL_SAMPLES === 30 (unchanged)', /^MIN_GLOBAL_SAMPLES = 30$/m.test(trainer));
check('synthetic-era guards intact (qty/entry_price/pnl)',
  /qty=lte\.99&entry_price=gt\.0/.test(trainer) && /pnl=not\.is\.null/.test(trainer));
check('veto loader still guarded by veto_price=gt.0', /veto_price=gt\.0/.test(trainer));
check('archetype loader still guarded by entry_price=gt.0', /entry_price=gt\.0/.test(trainer));

console.log('\n── scope guards ──');
check('no brain change (hermes-brain.js untouched by AM78)',
  !/AM78/.test(read('hermes-brain.js')));
check('no migration added for AM78',
  !/AM78/.test(read('supabase/migrations/065-regime-gate-toggle.sql')));
check('regime-gate rollupDays is still 90 (the alignment target)',
  /rollupDays: 90,/.test(read('lib/regime-gate.js')));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
