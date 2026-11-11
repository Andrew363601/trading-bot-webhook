// scripts/am74-check.mjs
// 🟢 AM74 GATE — activation CTA + desktop layout locks + signup terms +
// agent-guided tour + onboarding nudges + webhook dormancy fix.
//
//   1  Desktop layout locks (index.js): scanner default-open + persisted; chat
//      minimize toggle + persisted.
//   2  Signup terms: auth.js checkbox gate + redirect flag; index.js stamp-once;
//      shared LegalTermsModal.
//   3  Risk CTA: jurisdiction Q0 + saveRiskAssessment param; DeployFirstStrategyCard
//      deploys via the CANONICAL path only (no backdoor); curated built-in default.
//   4  ui_actions: NDJSON opt-in client; proposeUiAction tool; onboarding-scope only
//      (hermes-brain note present but scoped; no emission in the trade path).
//   5  Onboarding engine (BEHAVIORAL): computeOnboardingState + nextOnboardingStep +
//      evaluateNudge + canSendNudge.
//   6  Nudge email: Brevo transactional helper + onboarding-nudge route.
//   7  Webhook dormancy (BEHAVIORAL): resolveFullCdeId + isBareCdeCode; full id
//      stored; token route uses the row asset; status-map coverage in BOTH cards.
//   8  Prior gates still green (subprocess: am73 + am72 + am69).
//
// Read-only; never mutates the repo. Run: node scripts/am74-check.mjs

import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');
const exists = (rel) => existsSync(path.join(ROOT, rel));
const stripComments = (src) => src
  .replace(/\/\*[\s\S]*?\*\//g, ' ')
  .replace(/\{\/\*[\s\S]*?\*\/\}/g, ' ')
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

console.log('AM74 activation + layout + terms + tour + nudges + webhook check\n');

// ═══════════════════ 1. Desktop layout locks ═══════════════════
console.log('── 1. Desktop layout locks (index.js) ──');
{
  const src = read('pages/index.js');
  const code = stripComments(src);
  check('scanner default-open effect present (nexus_scanner_open)', /nexus_scanner_open/.test(code));
  check('chat minimize state + persistence (nexus_chat_minimized)', /nexus_chat_minimized/.test(code) && /chatMinimized/.test(code));
  check('persistScannerOpen + persistChatMinimized helpers', /persistScannerOpen/.test(code) && /persistChatMinimized/.test(code));
  check('scanner popover raised above the ticker bar (z-[70])', /id="market-scanner"[^>]*z-\[70\]/.test(code));
  check('scanner wrapper carries scroll-mt', /id="market-scanner"[^>]*scroll-mt/.test(code));
  check('chat minimize toggle button present', /persistChatMinimized\(!chatMinimized\)/.test(code));
  check('chat body collapses when minimized', /\{!chatMinimized && \(<>/.test(code));
}

// ═══════════════════ 2. Signup terms ═══════════════════
console.log('\n── 2. Signup terms (auth.js + LegalTermsModal + index.js) ──');
{
  const auth = read('pages/auth.js');
  const authCode = stripComments(auth);
  check('auth.js has the terms checkbox state', /termsChecked/.test(authCode));
  check('auth.js gates submit on the checkbox', /disabled=\{loading \|\| !termsChecked\}/.test(authCode));
  check('auth.js gates social logins on the checkbox', /disabled=\{!termsChecked\}/.test(authCode));
  check('auth.js sets the redirect flag (nexus_terms_pending)', /nexus_terms_pending/.test(authCode));
  check('auth.js appends terms=1 to the magic-link redirect', /params\.set\('terms', '1'\)/.test(authCode));
  check('auth.js mounts the shared LegalTermsModal', /<LegalTermsModal/.test(auth));

  check('LegalTermsModal component exists', exists('components/LegalTermsModal.js'));
  const ltm = read('components/LegalTermsModal.js');
  check('LegalTermsModal supports signup + blocking modes', /mode = 'blocking'/.test(ltm) && /isBlocking/.test(ltm));
  check('LegalTermsModal renders the 5 risk bullets', /No Financial Advice/.test(ltm) && /Your Responsibility/.test(ltm));

  const ix = read('pages/index.js');
  const ixCode = stripComments(ix);
  check('index.js uses the shared LegalTermsModal (inline block removed)', /<LegalTermsModal/.test(ix) && !/Terms of Service & Risk Disclosure/.test(ixCode));
  check('index.js stamps terms once from the redirect flag', /termsPending && settings\.terms_accepted !== true/.test(ixCode));
  check('index.js keeps the blocking modal fallback', /else if \(settings\.terms_accepted !== true\)/.test(ixCode));
}

// ═══════════════════ 3. Risk CTA + jurisdiction + deploy card ═══════════════════
console.log('\n── 3. Risk CTA + jurisdiction + PAPER auto-deploy ──');
{
  const chat = read('pages/api/chat.js');
  const chatCode = stripComments(chat);
  check('onboarding prompt asks jurisdiction FIRST (Q0)', /Q0 \(JURISDICTION — ask FIRST\)/.test(chatCode));
  check('saveRiskAssessment accepts jurisdiction', /jurisdiction: z\.enum\(\['US', 'UK', 'EU', 'OTHER'\]\)/.test(chatCode));
  check('saveRiskAssessment persists jurisdiction', /\.\.\.\(args\.jurisdiction \? \{ jurisdiction: args\.jurisdiction \} : \{\}\)/.test(chatCode));

  check('DeployFirstStrategyCard exists', exists('components/DeployFirstStrategyCard.js'));
  const card = read('components/DeployFirstStrategyCard.js');
  const cardCode = stripComments(card);
  check('deploy card posts to the CANONICAL /api/deploy-strategy', /fetch\('\/api\/deploy-strategy'/.test(cardCode));
  check('deploy card is PAPER-only', /execution_mode: 'PAPER'/.test(cardCode));
  check('deploy card NEVER writes strategy_config directly (no backdoor)', !/from\('strategy_config'\)/.test(cardCode));
  check('deploy card uses the curated built-in default', /DEFAULT_PAPER_STRATEGY/.test(cardCode));
  check('deploy card preselects the Coinbase BTC default', /DEFAULT_PAPER_ASSET/.test(cardCode));

  check('onboarding-defaults lib exists', exists('lib/onboarding-defaults.js'));
  const defs = read('lib/onboarding-defaults.js');
  check('curated default is a BUILT-IN strategy', /DEFAULT_PAPER_STRATEGY = 'ORACLE_PRICE_ACTION_V1'/.test(defs));
  check('BTC-PERP-INTX is the recommended default asset', /asset: 'BTC-PERP-INTX', label: 'BTC perpetual', recommended: true/.test(defs));

  const ix = read('pages/index.js');
  check('index.js mounts the deploy card (id=deploy-first-strategy)', /id="deploy-first-strategy"/.test(ix));
  check('index.js passes riskSettings to the card', /riskSettings=\{onboardingRisk\}/.test(ix));

  const qs = read('lib/quick-start-config.js');
  check('quick-start reordered: deploy step present', /id: 'deploy'/.test(qs));
  check('quick-start: optional steps (discord/notifications/settings) come last', qs.indexOf("id: 'discord-setup'") > qs.indexOf("id: 'ledger'"));
  check('index.js resolves quick-start steps by ID (no hardcoded indices)', /QUICK_START_STEPS\[nextStep\]\?\.id/.test(ix));
}

// ═══════════════════ 4. ui_actions (agent-guided tour) ═══════════════════
console.log('\n── 4. ui_actions (agent-guided tour) ──');
{
  const chat = read('pages/api/chat.js');
  const chatCode = stripComments(chat);
  check('proposeUiAction tool present', /proposeUiAction: tool\(/.test(chatCode));
  check('proposeUiAction emits a ui_action event', /emit\(\{ type: 'ui_action'/.test(chatCode));
  check('ui_action actions are open_matrix|highlight|jump_step', /z\.enum\(\['open_matrix', 'highlight', 'jump_step'\]\)/.test(chatCode));
  check('onboarding prompt documents ui_actions (onboarding only)', /UI ACTIONS \(ONBOARDING ONLY\)/.test(chatCode));

  const ix = read('pages/index.js');
  const ixCode = stripComments(ix);
  check('chat client opts into NDJSON (Accept header)', /'Accept': 'application\/x-ndjson'/.test(ixCode));
  check('chat client parses NDJSON lines', /isNdjson/.test(ixCode) && /JSON\.parse\(trimmed\)/.test(ixCode));
  check('chat client executes ui_action via QuickStart machinery', /executeUiAction/.test(ixCode) && /jumpToStep\(action\.stepId\)/.test(ixCode));
  check('open_matrix maps to setShowScanner(true)', /action\.action === 'open_matrix'[\s\S]{0,80}setShowScanner\(true\)/.test(ixCode));

  const brain = read('hermes-brain.js');
  const brainCode = stripComments(brain);
  check('hermes-brain carries the ui_actions note (Option B)', /UI_ACTIONS_NOTE/.test(brainCode));
  check('hermes-brain note is ONBOARDING-ONLY scoped', /ONBOARDING-ONLY/.test(brainCode));
  check('hermes-brain does NOT emit ui_actions (trade path untouched)', !/emit\(\{ type: 'ui_action'/.test(brainCode));
}

// ═══════════════════ 5. Onboarding engine (BEHAVIORAL) ═══════════════════
console.log('\n── 5. lib/onboarding-state.js — onboarding engine + nudge rules ──');
{
  const OS = 'lib/onboarding-state.js';
  check('onboarding-state.js exists', exists(OS));
  if (exists(OS)) {
    let m = null;
    try { m = await import(pathToFileURL(path.join(ROOT, OS)).href); }
    catch (e) { check('onboarding-state imports cleanly', false, e.message); }

    if (m) {
      // computeOnboardingState — each flag from its source.
      const st = m.computeOnboardingState({
        settings: { terms_accepted: true, risk_assessment_complete: true, notification_webhook_url: 'https://x', notification_nexus_webhook_url: '' },
        strategies: [{ is_active: true }],
      });
      check('BEHAVIORAL: terms_accepted from settings', st.terms_accepted === true);
      check('BEHAVIORAL: risk_assessment_complete from settings', st.risk_assessment_complete === true);
      check('BEHAVIORAL: first_strategy_deployed from an active strategy row', st.first_strategy_deployed === true);
      check('BEHAVIORAL: discord_setup from notification_webhook_url', st.discord_setup === true);
      check('BEHAVIORAL: notifications_setup false when nexus url empty', st.notifications_setup === false);

      const empty = m.computeOnboardingState({ settings: null, strategies: [] });
      check('BEHAVIORAL: empty input → all false', Object.values(empty).every((v) => v === false));

      // nextOnboardingStep — first incomplete.
      check('BEHAVIORAL: next step is terms when nothing done', m.nextOnboardingStep(empty)?.key === 'terms_accepted');
      check('BEHAVIORAL: next step is deploy when terms+risk done', m.nextOnboardingStep({ terms_accepted: true, risk_assessment_complete: true, first_strategy_deployed: false, discord_setup: false, notifications_setup: false })?.key === 'first_strategy_deployed');
      check('BEHAVIORAL: next step null when all done', m.nextOnboardingStep({ terms_accepted: true, risk_assessment_complete: true, first_strategy_deployed: true, discord_setup: true, notifications_setup: true }) === null);

      // evaluateNudge — N/Y thresholds.
      check('BEHAVIORAL: risk incomplete → risk nudge', m.evaluateNudge({ state: { ...empty, risk_assessment_complete: false } })?.kind === 'risk_incomplete');
      const noStrat = m.evaluateNudge({ state: { terms_accepted: true, risk_assessment_complete: true, first_strategy_deployed: false, discord_setup: false, notifications_setup: false }, tenantAgeDays: 3 });
      check('BEHAVIORAL: no strategy after N=3 days → no_strategy nudge', noStrat?.kind === 'no_strategy');
      check('BEHAVIORAL: no strategy BEFORE N days → no nudge', m.evaluateNudge({ state: { terms_accepted: true, risk_assessment_complete: true, first_strategy_deployed: false, discord_setup: false, notifications_setup: false }, tenantAgeDays: 1 }) === null);
      const silent = m.evaluateNudge({ state: { terms_accepted: true, risk_assessment_complete: true, first_strategy_deployed: true, discord_setup: true, notifications_setup: true }, tenantAgeDays: 10, lastActivityDays: 5 });
      check('BEHAVIORAL: silent strategy Y=5 days → silent_strategy nudge', silent?.kind === 'silent_strategy');
      check('BEHAVIORAL: silent strategy BEFORE Y days → no nudge', m.evaluateNudge({ state: { terms_accepted: true, risk_assessment_complete: true, first_strategy_deployed: true, discord_setup: true, notifications_setup: true }, tenantAgeDays: 10, lastActivityDays: 2 }) === null);

      // canSendNudge — one-per-step cap.
      check('BEHAVIORAL: canSendNudge true for an unsent step', m.canSendNudge('deploy', ['risk']) === true);
      check('BEHAVIORAL: canSendNudge false for an already-sent step', m.canSendNudge('deploy', ['deploy']) === false);
    }
  }
}

// ═══════════════════ 6. Nudge email (Brevo transactional) ═══════════════════
console.log('\n── 6. Nudge email (lib/brevo.js + onboarding-nudge route) ──');
{
  const brevo = read('lib/brevo.js');
  check('brevo.js gains a transactional helper', /export async function sendTransactionalEmail/.test(brevo));
  check('brevo.js posts to /v3/smtp/email', /https:\/\/api\.brevo\.com\/v3\/smtp\/email/.test(brevo));
  check('brevo.js keeps the contact-sync actions', /action === 'subscribe'/.test(brevo) && /action === 'cancel'/.test(brevo));

  check('onboarding-nudge route exists', exists('pages/api/onboarding-nudge.js'));
  const nudge = read('pages/api/onboarding-nudge.js');
  const nudgeCode = stripComments(nudge);
  check('nudge route uses withTenantAuth', /withTenantAuth/.test(nudgeCode));
  check('nudge route caps one-per-step (onboarding_nudges_sent)', /onboarding_nudges_sent/.test(nudgeCode) && /canSendNudge/.test(nudgeCode));
  check('nudge route sends via the transactional helper', /sendTransactionalEmail/.test(nudgeCode));
}

// ═══════════════════ 7. Webhook dormancy fix ═══════════════════
console.log('\n── 7. Webhook dormancy fix (cde-resolver + routes + status map) ──');
{
  const CR = 'lib/cde-resolver.js';
  check('cde-resolver.js exists', exists(CR));
  if (exists(CR)) {
    let m = null;
    try { m = await import(pathToFileURL(path.join(ROOT, CR)).href); }
    catch (e) { check('cde-resolver imports cleanly', false, e.message); }
    if (m) {
      check('BEHAVIORAL: bare code ETP → ETP-20DEC30-CDE', m.resolveFullCdeId('ETP') === 'ETP-20DEC30-CDE');
      check('BEHAVIORAL: base ticker ETH → ETP-20DEC30-CDE', m.resolveFullCdeId('ETH') === 'ETP-20DEC30-CDE');
      check('BEHAVIORAL: BCP → BCP-20DEC30-CDE (the missing map entry)', m.resolveFullCdeId('BCP') === 'BCP-20DEC30-CDE');
      check('BEHAVIORAL: already-full id passes through', m.resolveFullCdeId('ETP-20DEC30-CDE') === 'ETP-20DEC30-CDE');
      check('BEHAVIORAL: non-CDE venue id passes through', m.resolveFullCdeId('BTC-PERP-INTX') === 'BTC-PERP-INTX');
      check('BEHAVIORAL: isBareCdeCode true for ETP', m.isBareCdeCode('ETP') === true);
      check('BEHAVIORAL: isBareCdeCode false for a full id', m.isBareCdeCode('ETP-20DEC30-CDE') === false);
    }
  }

  const cws = read('pages/api/create-webhook-strategy.js');
  const cwsCode = stripComments(cws);
  check('create-webhook-strategy imports the resolver', /import \{ resolveFullCdeId \}/.test(cws));
  check('create-webhook-strategy adds BCP:BCH to the label map', /BCP: 'BCH'/.test(cwsCode));
  check('create-webhook-strategy stores the FULL id (not the bare code)', /asset: fullAssetId/.test(cwsCode) && !/asset: cdeCode/.test(cwsCode));

  const tok = read('pages/api/webhook/[token].js');
  const tokCode = stripComments(tok);
  check('token route uses the ROW asset (no req.body.symbol fallback)', /asset,\n\s*mode: 'ENTRY'/.test(tokCode) && !/asset: req\.body\.symbol \|\| asset/.test(tokCode));
  check('token route keeps req.body.symbol informational only', /TV ticker/.test(tokCode));

  const wh = read('pages/api/webhook.js');
  const whCode = stripComments(wh);
  check('webhook.js read-time repair resolves the full id', /resolveFullCdeId/.test(whCode));
  check('webhook.js lookup tries both symbol forms (.in)', /\.in\('asset', symbolCandidates\)/.test(whCode));

  check('webhook-status lib exists', exists('lib/webhook-status.js'));
  const ws = read('lib/webhook-status.js');
  check('status map covers dud', /dud: \{/.test(ws));
  check('status map covers config_not_found', /config_not_found: \{/.test(ws));
  check('status map covers margin_not_eligible', /margin_not_eligible: \{/.test(ws));
  check('status map covers risk_vetoed', /risk_vetoed: \{/.test(ws));
  check('status map covers strategy_not_active', /strategy_not_active: \{/.test(ws));

  const wrc = read('components/WebhookResultCard.js');
  check('WebhookResultCard maps statuses', /webhookStatusCopy/.test(wrc));
  const wc = read('components/WebhookCreator.js');
  check('WebhookCreator accepts a status prop (Option B)', /WebhookCreator\(\{ onComplete, status \}\)/.test(wc) && /webhookStatusCopy/.test(wc));
}

// ═══════════════════ 8. Prior gates still green (subprocess) ═══════════════════
console.log('\n── 8. am73 + am72 + am69 gates (subprocess) ──');
{
  const { spawnSync } = await import('node:child_process');
  for (const gate of ['am73-check.mjs', 'am72-check.mjs', 'am69-check.mjs']) {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', gate)], { encoding: 'utf8' });
    check(`${gate} green`, r.status === 0, (r.stdout || '').trim().split('\n').slice(-1)[0] || r.stderr);
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) {
  console.error('\nFailures:\n - ' + failures.join('\n - '));
  process.exit(1);
}
