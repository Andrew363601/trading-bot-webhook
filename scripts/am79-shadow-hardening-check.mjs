// scripts/am79-shadow-hardening-check.mjs
// 🟢 AM79 GATE — shadow sweep hardening. Static (am72 pattern), read-only;
// never mutates the repo and never touches the DB.
//
//   1  Per-row fault isolation: the AM2c try/catch wraps the resolution path,
//      the row body runs under a withTimeout ceiling, and the catch logs
//      stack + asset + scan id + failure count.
//   2  Sweep lock: timestamped with TTL reclaim — the loop cannot be wedged
//      forever by a never-settling await, and skips/reclaims are loud.
//   3  Bounded awaits: AbortSignal.timeout on the Discord webhook fetch and
//      inside fetchWithBackoff; timeoutMs passed to BOTH cbRequest calls.
//   4  Quarantine: AM71 vocabulary only (STALE_DATA/NEUTRAL), threshold +
//      age constants, gated on pendingRow + isQuarantineDue.
//   5  Liveness beacon: SWEEP_START + SWEEP_OK writes to agent_session_logs
//      in both the success and finally paths.
//
// Run: node scripts/am79-shadow-hardening-check.mjs

import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');
const exists = (rel) => existsSync(path.join(ROOT, rel));
const stripComments = (src) => src
  .replace(/\/\*[\s\S]*?\*\//g, ' ')
  .split(/\r?\n/)
  .map((l) => l.replace(/\/\/.*$/, ''))
  .join('\n');

let pass = 0;
let fail = 0;
const failures = [];
function check(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; failures.push(name); console.error(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
}

console.log('AM79 shadow sweep hardening check\n');

const SP = 'workers/shadow-portfolio.js';
check('shadow-portfolio.js exists', exists(SP));
if (exists(SP)) {
  const src = read(SP);
  const code = stripComments(src);

  // ── 1. per-row fault isolation ──
  console.log('── 1. per-row fault isolation ──');
  check('AM2c per-scan catch present around the row body',
    /catch \(scanErr\)/.test(code));
  check('row body runs under the withTimeout ceiling',
    /await withTimeout\(\(async \(\) => \{/.test(code) &&
    /, SHADOW_ROW_TIMEOUT_MS, `scan \$\{scan\.id\}/.test(code));
  check('withTimeout helper defined (race + timer cleanup)',
    /function withTimeout\(promise, ms/.test(code) && /\.finally\(\(\) => clearTimeout\(timer\)\)/.test(code));
  check('catch logs the stack',
    /scanErr\.stack/.test(code));
  check('catch logs asset + scan id + failure count',
    /Scan \$\{scan\.id\} \(\$\{scan\.asset\}/.test(code) && /sweep failure #\$\{sweepFailures\.get\(scan\.id\)\}/.test(code));
  check('row-level continue inside the body converted to return (arrow semantics)',
    !/if \(!simExitReason && !tradeLogId\) \{\s*\n\s*console\.warn\(`\[SHADOW\] \$\{asset\} scan \$\{scan\.id\}: sim did not resolve — ticket stays PENDING`\);\s*\n\s*continue;/.test(code));

  // ── 2. sweep lock ──
  console.log('\n── 2. timestamped sweep lock ──');
  check('SWEEP_LOCK_TTL_MS constant present (15m)',
    /SWEEP_LOCK_TTL_MS\s*=\s*15\s*\*\s*60\s*\*\s*1000/.test(code));
  check('lock carries a start timestamp', /let sweepStartedAt = 0;/.test(code) && /sweepStartedAt = Date\.now\(\)/.test(code));
  check('skip while the lock is fresh — and LOUD',
    /if \(active && Date\.now\(\) - sweepStartedAt < SWEEP_LOCK_TTL_MS\)/.test(code) &&
    /Sweep skipped — previous sweep still running/.test(code));
  check('stale lock reclaimed loudly (never wedged forever)',
    /SWEEP LOCK STALE/.test(code) && /reclaiming/.test(code));
  check('lock always released in finally', /finally \{[\s\S]*?active = false;[\s\S]*?\}/.test(code));

  // ── 3. bounded awaits ──
  console.log('\n── 3. bounded awaits ──');
  check('Discord webhook fetch carries AbortSignal.timeout',
    /signal: AbortSignal\.timeout\(DISCORD_FETCH_TIMEOUT_MS\)/.test(code));
  check('fetchWithBackoff bounds every attempt with a fresh signal',
    /const bounded = \(\) => \(\{ \.\.\.options, signal: AbortSignal\.timeout\(CDP_FETCH_TIMEOUT_MS\) \}\);/.test(code) &&
    (code.match(/await fetch\(url, bounded\(\)\)/g) || []).length === 2);
  check('timeoutMs passed to BOTH cbRequest calls',
    (code.match(/timeoutMs: CDP_FETCH_TIMEOUT_MS/g) || []).length === 2);
  check('row ceiling constant present (60s)',
    /SHADOW_ROW_TIMEOUT_MS\s*=\s*60\s*\*\s*1000/.test(code));

  // ── 4. quarantine (AM71 vocabulary) ──
  console.log('\n── 4. wedged-row quarantine ──');
  check('QUARANTINE threshold + age constants present',
    /QUARANTINE_FAILURES\s*=\s*3/.test(code) && /QUARANTINE_AGE_MS\s*=\s*7 \* 24 \* 3600 \* 1000/.test(code));
  check('isQuarantineDue helper defined', /function isQuarantineDue\(vetoTime, failCount/.test(code));
  // Import the worker module to catch any syntax break from the arrow-body
  // conversion. Top-level code only creates a client — stub env vars so
  // createClient never throws, and accept a missing-deps error (vfs checkout
  // without node_modules) since that is not a syntax failure.
  process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'https://example.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'am79-check-stub';
  let modOk = false, modErr = '';
  try { await import(pathToFileURL(path.join(ROOT, SP)).href); modOk = true; }
  catch (e) { modErr = e.message; }
  check('module imports cleanly (catches arrow/continue syntax breaks)',
    modOk || /Cannot find (package|module)/.test(modErr), modErr || 'ok');
  check('quarantine gated on pendingRow + isQuarantineDue',
    /pendingRow && isQuarantineDue\(vetoTime, qFailCount\)/.test(code));
  check('quarantine resolves STALE_DATA + NEUTRAL (AM71 vocabulary — no parallel system)',
    /sim_exit_reason: 'STALE_DATA'/.test(code) && /verdict: 'NEUTRAL'/.test(code));
  check('quarantine is LOUD (AM79-tagged warn)', /\[SHADOW\] QUARANTINE \$\{asset\} scan \$\{scan\.id\}/.test(code));

  // ── 5. liveness beacon ──
  console.log('\n── 5. liveness beacon ──');
  check('logSweepBeacon writes to agent_session_logs',
    /async function logSweepBeacon/.test(code) && /\.from\('agent_session_logs'\)\.insert/.test(code));
  check('SWEEP_START written at sweep entry', /logSweepBeacon\('SWEEP_START'/.test(code));
  check('SWEEP_OK written in the finally block (the wedge detector)',
    /finally \{[\s\S]*?logSweepBeacon\('SWEEP_OK'[\s\S]*?\}/.test(code));
  check('beacon failures never throw (guarded)',
    /SWEEP beacon .*failed:/.test(code));
  check('beacon carries the operator tenant context constant',
    /SWEEP_BEACON_TENANT_ID = '[0-9a-f-]{36}'/.test(code));

  // ── AM71 guards must remain intact (no regression) ──
  console.log('\n── regression: AM71 stale guards intact ──');
  check('isStalePending still present', /function isStalePending\(/.test(code));
  check('STALE_DATA still set at BOTH in-body unresolved exit points',
    (src.match(/simExitReason = 'STALE_DATA'/g) || []).length >= 2);
  check('AM2h poison guard intact', /sim did not resolve — ticket stays PENDING/.test(code));
}

// ═══════════════════ summary ═══════════════════
console.log(`\n${fail === 0 ? '✅' : '❌'} AM79 check: ${pass} passed, ${fail} failed`);
if (fail > 0) {
  console.error('Failures:\n  - ' + failures.join('\n  - '));
  process.exit(1);
}
process.exit(0);
