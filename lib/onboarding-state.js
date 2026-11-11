// lib/onboarding-state.js
// 🟢 AM74 — ONBOARDING-PROGRESS ENGINE. Computes the per-tenant onboarding state
// from EXISTING tables (no schema change) and returns the first incomplete step.
//
// Sources (all pre-existing):
//   terms_accepted          ← tenant_settings.terms_accepted
//   risk_assessment_complete← tenant_settings.risk_assessment_complete
//   first_strategy_deployed ← strategy_config (any row with is_active)
//   discord_setup           ← tenant_settings.notification_webhook_url
//   notifications_setup     ← tenant_settings.notification_nexus_webhook_url
//
// PURE + dependency-free so it can be imported by the client bundle and by the
// behavioral vector in scripts/am74-check.mjs.

// The ordered onboarding steps. The widget shows the FIRST incomplete one.
export const ONBOARDING_STEPS = [
  { key: 'terms_accepted', label: 'Accept the terms', action: 'terms' },
  { key: 'risk_assessment_complete', label: 'Complete your risk profile', action: 'risk' },
  { key: 'first_strategy_deployed', label: 'Deploy your first strategy', action: 'deploy' },
  { key: 'discord_setup', label: 'Join our Discord', action: 'discord' },
  { key: 'notifications_setup', label: 'Enable Discord trade alerts', action: 'notifications' },
];

/**
 * Compute the onboarding state from existing rows.
 * @param {object} input
 * @param {object|null} input.settings   tenant_settings row
 * @param {Array}       input.strategies strategy_config rows (any)
 * @returns {{terms_accepted:boolean, risk_assessment_complete:boolean,
 *            first_strategy_deployed:boolean, discord_setup:boolean,
 *            notifications_setup:boolean}}
 */
export function computeOnboardingState({ settings = null, strategies = [] } = {}) {
  const s = settings || {};
  const rows = Array.isArray(strategies) ? strategies : [];
  return {
    terms_accepted: s.terms_accepted === true,
    risk_assessment_complete: s.risk_assessment_complete === true,
    first_strategy_deployed: rows.some((r) => r && r.is_active === true),
    discord_setup: !!(s.notification_webhook_url && String(s.notification_webhook_url).trim()),
    notifications_setup: !!(s.notification_nexus_webhook_url && String(s.notification_nexus_webhook_url).trim()),
  };
}

/**
 * The first incomplete onboarding step, or null when everything is done.
 * @param {object} state the computeOnboardingState() result
 * @returns {{key:string,label:string,action:string}|null}
 */
export function nextOnboardingStep(state) {
  if (!state) return ONBOARDING_STEPS[0];
  for (const step of ONBOARDING_STEPS) {
    if (!state[step.key]) return step;
  }
  return null;
}

// 🟢 AM74 — nudge thresholds (named, env-tunable defaults). The spec: "no strategy
// after N days, or a strategy deployed but silent for Y days".
export const NUDGE_NO_STRATEGY_DAYS = Number(process.env.NEXT_PUBLIC_NUDGE_NO_STRATEGY_DAYS) || 3;
export const NUDGE_SILENT_STRATEGY_DAYS = Number(process.env.NEXT_PUBLIC_NUDGE_SILENT_STRATEGY_DAYS) || 5;

/**
 * Rule-based nudge evaluation (NO LLM). Returns the first applicable nudge or null.
 * @param {object} input
 * @param {object} input.state        computeOnboardingState() result
 * @param {number} input.tenantAgeDays days since the tenant was created
 * @param {number|null} input.lastActivityDays days since the last scan/agent/veto row
 * @param {number} [input.noStrategyDays]  override N
 * @param {number} [input.silentDays]      override Y
 * @returns {{kind:string, step:string, message:string}|null}
 */
export function evaluateNudge({
  state,
  tenantAgeDays = 0,
  lastActivityDays = null,
  noStrategyDays = NUDGE_NO_STRATEGY_DAYS,
  silentDays = NUDGE_SILENT_STRATEGY_DAYS,
} = {}) {
  if (!state) return null;

  // Risk incomplete → the agent can walk them through it.
  if (!state.risk_assessment_complete) {
    return {
      kind: 'risk_incomplete',
      step: 'risk',
      message: 'Stuck on your risk profile? The agent can walk you through it.',
    };
  }

  // No strategy after N days.
  if (!state.first_strategy_deployed && tenantAgeDays >= noStrategyDays) {
    return {
      kind: 'no_strategy',
      step: 'deploy',
      message: `No strategy deployed yet after ${noStrategyDays} days? The agent can walk you through it.`,
    };
  }

  // Strategy deployed but silent for Y days (no trades, no agent veto rows).
  if (state.first_strategy_deployed && lastActivityDays !== null && lastActivityDays >= silentDays) {
    return {
      kind: 'silent_strategy',
      step: 'deploy',
      message: `Your strategy has been quiet for ${silentDays} days. The agent can help you check it.`,
    };
  }

  return null;
}

/**
 * One-nudge-per-step-per-user cap. Given the set of already-sent step keys,
 * returns true when a nudge for `step` may still be sent.
 * @param {string} step
 * @param {string[]} sentSteps
 */
export function canSendNudge(step, sentSteps = []) {
  return !Array.isArray(sentSteps) || !sentSteps.includes(step);
}
