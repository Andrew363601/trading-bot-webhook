// lib/webhook-status.js
// 🟢 AM74 — WEBHOOK STATUS → HUMAN COPY. The webhook routes return a small set of
// statuses; the UI previously showed none of them. This maps each to plain
// language + the next action for the user. Shared by WebhookResultCard.js and
// WebhookCreator.js so the copy can never drift.
//
// PURE + dependency-free (client bundle + am74 vector).

export const WEBHOOK_STATUS_COPY = {
  forwarded: {
    tone: 'ok',
    title: 'Signal received',
    message: 'Nexus received your signal and is evaluating it now.',
    action: 'Watch the Agent Session Logs for the decision.',
  },
  dud: {
    tone: 'warn',
    title: 'Signal ignored',
    message: 'The webhook token is paused, expired, or in a cooldown window.',
    action: 'Check the strategy is active and wait out the cooldown, then resend.',
  },
  config_not_found: {
    tone: 'error',
    title: 'Strategy not found',
    message: 'The strategy row could not be resolved — a data-integrity fault.',
    action: 'Re-create the webhook strategy, or contact support with the asset + strategy name.',
  },
  margin_not_eligible: {
    tone: 'error',
    title: 'Margin not enabled',
    message: 'Kraken rejected a margin order — US spot margin requires margin trading enabled.',
    action: 'Enable margin on your Kraken account, or set Leverage 1× for CASH mode.',
  },
  insufficient_funds: {
    tone: 'error',
    title: 'Insufficient funds',
    message: 'The venue rejected the order — the account balance is too low.',
    action: 'Fund the venue account, or run PAPER mode.',
  },
  risk_vetoed: {
    tone: 'warn',
    title: 'Vetoed by risk',
    message: 'The risk manager blocked this trade (spread, liquidity, or a risk rail).',
    action: 'Review the veto reason in the Audit log.',
  },
  strategy_not_active: {
    tone: 'warn',
    title: 'Strategy paused',
    message: 'The strategy is not active, so the signal was not executed.',
    action: 'Activate the strategy in the Strategy Matrix, then resend.',
  },
  entry_rejected: {
    tone: 'error',
    title: 'Order rejected',
    message: 'The venue rejected the entry order.',
    action: 'Check the venue message in the Audit log.',
  },
  error: {
    tone: 'error',
    title: 'Webhook error',
    message: 'The webhook hit an internal error.',
    action: 'Retry; if it persists, contact support.',
  },
};

/**
 * Look up the human copy for a webhook status.
 * @param {string} status
 * @returns {{tone:string,title:string,message:string,action:string}|null}
 */
export function webhookStatusCopy(status) {
  if (!status) return null;
  return WEBHOOK_STATUS_COPY[status] || null;
}
