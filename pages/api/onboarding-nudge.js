// pages/api/onboarding-nudge.js
// 🟢 AM74 — ONBOARDING NUDGE (email variant). Rule-based, no LLM. Computes the
// tenant's onboarding state from existing tables, evaluates the nudge rules, and
// sends AT MOST ONE transactional email per step per user (capped via
// tenant_settings.onboarding_nudges_sent — a JSON array of step keys).
//
// SECURITY SHAPE (mirrors configure-tenant-settings.js): withTenantAuth derives
// the tenant SERVER-SIDE from the verified session — never from the body.

import { withTenantAuth } from '../../lib/auth-middleware';
import { computeOnboardingState, evaluateNudge, canSendNudge } from '../../lib/onboarding-state';
import { sendTransactionalEmail } from '../../lib/brevo';

async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  try {
    const { tenantId, supabase, role } = req.tenant;
    if (role !== 'ADMIN' && role !== 'TRADER' && role !== 'TRIAL') {
      return res.status(403).json({ error: 'Unauthorized role' });
    }

    // Onboarding state from existing tables.
    const { data: settings } = await supabase
      .from('tenant_settings')
      .select('terms_accepted, risk_assessment_complete, notification_webhook_url, notification_nexus_webhook_url, onboarding_nudges_sent, created_at')
      .eq('tenant_id', tenantId)
      .maybeSingle();

    const { data: strategies } = await supabase
      .from('strategy_config')
      .select('is_active')
      .eq('tenant_id', tenantId);

    const state = computeOnboardingState({ settings, strategies });

    // Tenant age (days) from tenant_settings.created_at when present.
    const createdMs = settings?.created_at ? new Date(settings.created_at).getTime() : Date.now();
    const tenantAgeDays = Math.max(0, Math.floor((Date.now() - createdMs) / 86400000));

    // Last activity: the newest scan / agent log / veto row for this tenant.
    let lastActivityDays = null;
    try {
      const { data: scans } = await supabase
        .from('scan_results')
        .select('created_at')
        .eq('tenant_id', tenantId)
        .order('created_at', { ascending: false })
        .limit(1);
      if (scans && scans[0]?.created_at) {
        lastActivityDays = Math.floor((Date.now() - new Date(scans[0].created_at).getTime()) / 86400000);
      }
    } catch { /* non-fatal */ }

    const nudge = evaluateNudge({ state, tenantAgeDays, lastActivityDays });
    if (!nudge) return res.status(200).json({ status: 'no_nudge' });

    // One-nudge-per-step-per-user cap.
    const sentSteps = Array.isArray(settings?.onboarding_nudges_sent) ? settings.onboarding_nudges_sent : [];
    if (!canSendNudge(nudge.step, sentSteps)) {
      return res.status(200).json({ status: 'capped', step: nudge.step });
    }

    // Resolve the recipient email from the auth user.
    let email = null;
    try {
      const { data: userRow } = await supabase
        .from('tenant_users')
        .select('email')
        .eq('tenant_id', tenantId)
        .limit(1)
        .maybeSingle();
      email = userRow?.email || null;
    } catch { /* non-fatal */ }

    let sendResult = { sent: false, error: 'no_email' };
    if (email) {
      sendResult = await sendTransactionalEmail({
        to: email,
        subject: 'Need a hand getting started?',
        textContent: `${nudge.message}\n\nOpen your dashboard and the agent will walk you through it.`,
        htmlContent: `<p>${nudge.message}</p><p>Open your dashboard and the agent will walk you through it.</p>`,
      });
    }

    // Record the step as sent (cap) regardless of transport success so a broken
    // mail provider cannot spam the user on every load.
    const nextSent = Array.from(new Set([...sentSteps, nudge.step]));
    await supabase
      .from('tenant_settings')
      .upsert({ tenant_id: tenantId, onboarding_nudges_sent: nextSent, updated_at: new Date().toISOString() }, { onConflict: 'tenant_id' });

    return res.status(200).json({ status: 'sent', step: nudge.step, kind: nudge.kind, email: sendResult });
  } catch (error) {
    console.error('[ONBOARDING_NUDGE_ERROR]', error.message);
    return res.status(500).json({ error: error.message });
  }
}

export default withTenantAuth(handler);
