// lib/brevo.js
// Shared Brevo contact sync helper.
// Extracted pattern from pages/api/stripe-webhook.js (kept local there to honor
// the "no changes to stripe-webhook.js" constraint) — this copy adds the
// 'challenge' action used by /api/challenge-join.
// All failures are swallowed (warn only) — Brevo must never break a user flow.

const BREVO_KEY = process.env.BREVO_API_KEY;
const BREVO_TRIAL_LIST_ID = process.env.BREVO_TRIAL_LIST_ID;

export async function syncToBrevo(email, tier, action) {
  if (!BREVO_KEY || !email) return;

  try {
    if (action === 'subscribe') {
      await fetch('https://api.brevo.com/v3/contacts', {
        method: 'POST',
        headers: { 'api-key': BREVO_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email,
          updateEnabled: true,
          listIds: BREVO_TRIAL_LIST_ID ? [parseInt(BREVO_TRIAL_LIST_ID)] : [],
          attributes: {
            TRIAL_TIER: tier,
            SIGNUP_SOURCE: 'stripe_checkout'
          }
        })
      });
    } else if (action === 'challenge') {
      // 100K Challenge entry — tag the contact at entry time.
      await fetch('https://api.brevo.com/v3/contacts', {
        method: 'POST',
        headers: { 'api-key': BREVO_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email,
          updateEnabled: true,
          listIds: [ ...(BREVO_TRIAL_LIST_ID ? [parseInt(BREVO_TRIAL_LIST_ID)] : []), 13 ],
          attributes: {
            TRIAL_TIER: '100K_CHALLENGE',
            CHALLENGE_STATUS: 'pending',   // 🟢 PUSH Z: drives the reminder automation
            SIGNUP_SOURCE: 'challenge_entry'
          }
        })
      });
    } else if (action === 'challenge_entered') {
      // PUSH Y: 100K checkout completed — move contact: pending list out, active list in.
      await fetch('https://api.brevo.com/v3/contacts', {
        method: 'POST',
        headers: { 'api-key': BREVO_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email,
          updateEnabled: true,
          listIds: [14], // active challenge list (matches API-created lists)
          unlinkListIds: [13], // pending challenge list
          attributes: { CHALLENGE_STATUS: 'entered' }
        })
      });
    } else if (action === 'convert') {
      await fetch('https://api.brevo.com/v3/contacts', {
        method: 'POST',
        headers: { 'api-key': BREVO_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email,
          updateEnabled: true,
          attributes: {
            PAID_TIER: tier,
            TRIAL_TIER: null,
            CONVERTED_AT: new Date().toISOString()
          }
        })
      });
    } else if (action === 'cancel') {
      await fetch('https://api.brevo.com/v3/contacts', {
        method: 'POST',
        headers: { 'api-key': BREVO_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email,
          updateEnabled: true,
          attributes: { TRIAL_TIER: null, CANCELED_AT: new Date().toISOString() }
        })
      });
    }
  } catch (e) {
    console.warn('[BREVO_SYNC] Failed:', e.message);
  }
}

// 🟢 AM74 — TRANSACTIONAL EMAIL helper. The contact-sync above only upserts
// contacts; onboarding nudges need a real send. Uses Brevo's transactional
// endpoint (/v3/smtp/email). Failures are swallowed (warn only) — a nudge must
// never break a user flow. Returns { sent: boolean, id?: string, error?: string }.
export async function sendTransactionalEmail({ to, subject, htmlContent, textContent, senderName, senderEmail } = {}) {
  if (!BREVO_KEY || !to || !subject) return { sent: false, error: 'missing_config' };
  try {
    const res = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: { 'api-key': BREVO_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sender: {
          name: senderName || process.env.BREVO_SENDER_NAME || 'Nexus Trading',
          email: senderEmail || process.env.BREVO_SENDER_EMAIL || 'no-reply@nexustradingagent.com',
        },
        to: [{ email: to }],
        subject,
        htmlContent: htmlContent || undefined,
        textContent: textContent || undefined,
      }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      console.warn('[BREVO_TX] Send failed:', res.status, body);
      return { sent: false, error: `http_${res.status}` };
    }
    const data = await res.json().catch(() => ({}));
    return { sent: true, id: data?.messageId || null };
  } catch (e) {
    console.warn('[BREVO_TX] Failed:', e.message);
    return { sent: false, error: e.message };
  }
}
