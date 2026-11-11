// pages/auth.js
import React, { useState, useEffect, useRef } from 'react';
import { useSupabaseClient, useSession } from '@supabase/auth-helpers-react';
import Head from 'next/head';
import { useRouter } from 'next/router';
import { Zap, Mail, Chrome } from 'lucide-react';
import { trackEvent } from '../lib/analytics';
// 🟢 AM74 — shared legal-terms modal (same text as the dashboard gate).
import LegalTermsModal from '../components/LegalTermsModal';

export default function AuthPage() {
  const [email, setEmail] = useState('');
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState('');
  const [sessionCheckComplete, setSessionCheckComplete] = useState(false);
  const [paidPolling, setPaidPolling] = useState(false);
  const [tenantNotFound, setTenantNotFound] = useState(false);
  // 🟢 AM74 — signup terms gate. The checkbox must be ticked before the magic
  // link or a social login can proceed; the terms text opens in a modal.
  const [termsChecked, setTermsChecked] = useState(false);
  const [showTermsModal, setShowTermsModal] = useState(false);
  const router = useRouter();
  const supabase = useSupabaseClient();
  const session = useSession();
  const { paid } = router.query;
  const loginTrackedRef = useRef(false);

  useEffect(() => {
    // Session check for callback processing - redirect after OAuth
    const checkSession = async () => {
      try {
        const { data: { session: activeSession } } = await supabase.auth.getSession();
        
        if (activeSession) {
          const oauthPending = sessionStorage.getItem('oauth_pending');
          const justLoggedIn = sessionStorage.getItem('just_logged_in');
          const isMagicLink = router.query.mode === 'magic_link';

          if (!loginTrackedRef.current && (oauthPending || justLoggedIn === 'true' || isMagicLink)) {
            loginTrackedRef.current = true;
            const method = oauthPending || 'magic_link';
            trackEvent('login', { method });
            sessionStorage.removeItem('oauth_pending');
            sessionStorage.removeItem('just_logged_in');
          }

          // Step 1: Fetch tenant_users record (always works — no nested relationship needed)
          const { data: userData } = await supabase
            .from('tenant_users')
            .select('tenant_id, role')
            .eq('auth_user_id', activeSession.user.id)
            .single();

          if (!userData) {
            setTenantNotFound(true);
            setSessionCheckComplete(true);
            return;
          }

          const role = userData?.role;
          const tenantId = userData?.tenant_id;

          // 🛡️ ADMIN GUARD: Always redirect to dashboard regardless of billing status
          if (role === 'ADMIN') {
            router.replace('/');
            return;
          }

          // Step 2: Determine billing status from multiple sources (fallback chain)
          let billingTier = null;
          let subscriptionActive = null;
          let subStatus = null; // PUSH AM12: raw subscriptions.status (trialing routing)

          // Source A: Try nested tenants() relationship
          if (tenantId) {
            const { data: tenantData } = await supabase
              .from('tenants')
              .select('billing_tier, subscription_active')
              .eq('id', tenantId)
              .single();

            if (tenantData) {
              billingTier = tenantData.billing_tier;
              subscriptionActive = tenantData.subscription_active;
            }

            // Source B: Fall back to subscriptions table — check if user has a Stripe customer or subscription ID
            if (!billingTier || billingTier === 'FREE_TRIAL') {
              const { data: subData } = await supabase
                .from('subscriptions')
                .select('status, tier, stripe_subscription_id, stripe_customer_id')
                .eq('tenant_id', tenantId)
                .single();

              if (subData) subStatus = subData.status || null;

              // Paid if they have a Stripe subscription (active/trialing) OR a valid customer record
              if ((subData?.stripe_subscription_id && (subData.status === 'active' || subData.status === 'trialing')) ||
                  (subData?.stripe_customer_id && subData.stripe_customer_id !== 'undefined')) {
                billingTier = subData.tier || 'RETAIL';
                subscriptionActive = true;
              }
            }
          }

          // 🛡️ PAID POLLING: If user just came from Stripe checkout (?paid=true)
          // Poll for up to 10 seconds waiting for webhook to update billing_tier
          if (paid === 'true' && (!billingTier || billingTier === 'FREE_TRIAL')) {
            setPaidPolling(true);
            let attempts = 0;
            const poll = setInterval(async () => {
              attempts++;

              // Poll tenants table directly
              const { data: freshTenant } = await supabase
                .from('tenants')
                .select('billing_tier, subscription_active')
                .eq('id', tenantId)
                .single();

              let freshTier = freshTenant?.billing_tier;
              let freshActive = freshTenant?.subscription_active;

              // Also poll subscriptions table
              if (!freshTier || freshTier === 'FREE_TRIAL') {
                const { data: freshSub } = await supabase
                  .from('subscriptions')
                  .select('status, tier, stripe_subscription_id, stripe_customer_id')
                  .eq('tenant_id', tenantId)
                  .single();

                if ((freshSub?.stripe_subscription_id && (freshSub.status === 'active' || freshSub.status === 'trialing')) ||
                    (freshSub?.stripe_customer_id && freshSub.stripe_customer_id !== 'undefined')) {
                  freshTier = freshSub.tier || 'RETAIL';
                  freshActive = true;
                }
              }

              if (freshTier && freshTier !== 'FREE_TRIAL' && freshActive) {
                clearInterval(poll);
                setPaidPolling(false);
                router.replace('/');
                return;
              }

              if (attempts >= 10) {
                clearInterval(poll);
                setPaidPolling(false);
                setMessage('Payment confirmed but activation is delayed. Please try logging in again shortly.');
              }
            }, 1000);
            return;
          }

          // Webhook onboarding: forward params to dashboard regardless of billing
          const { webhook_asset, webhook_strategy } = router.query;
          if (webhook_asset && webhook_strategy) {
            router.replace(`/?webhook_asset=${encodeURIComponent(webhook_asset)}&webhook_strategy=${encodeURIComponent(webhook_strategy)}`);
            return;
          }

          // Quick checkout: if user came from pricing card with a pre-selected plan
          const { plan } = router.query;
          if (plan) {
            trackEvent('quick_checkout_initiated', { tier: plan });
            try {
              const res = await fetch('/api/create-checkout-session', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  tier: plan,
                  email: session.user.email,
                  tenantId: tenantId || session.user.id,
                }),
              });
              const { url } = await res.json();
              if (url) {
                window.location.href = url;
                return;
              }
            } catch (err) {
              console.error('Quick checkout failed:', err);
            }
            // Fallback: go to plans page
            router.replace('/plans');
            return;
          }

          // Normal redirect: TRIAL users go to plans, paid users go to dashboard
          // PUSH AM12: trialing users ARE active users (cardless 30-day challenge
          // trial) — route them to the dashboard, not /plans. Do NOT route on bare
          // subscription_active: onboarding fallback seeds FREE_TRIAL tenants with
          // subscription_active=true and fresh free users must still land on /plans.
          const isPaid = (billingTier && billingTier !== 'FREE_TRIAL' && subscriptionActive) || subStatus === 'trialing';
          if (isPaid) {
            router.replace('/');
          } else {
            router.replace('/plans');
          }
        }
        setSessionCheckComplete(true);
      } catch (err) {
        console.error('Session check error:', err);
        setSessionCheckComplete(true);
      }
    };

    checkSession();
  }, [supabase, router, paid]);

  const handleMagicLink = async (e) => {
    e.preventDefault();
    if (!termsChecked) return; // 🟢 AM74 — terms gate
    setLoading(true);
    const { webhook_asset, webhook_strategy } = router.query;
    const params = new URLSearchParams();
    if (webhook_asset) params.set('webhook_asset', webhook_asset);
    if (webhook_strategy) params.set('webhook_strategy', webhook_strategy);
    // 🟢 AM74 — carry the signup-terms flag through the magic-link redirect so the
    // dashboard can stamp terms_accepted once on first load (no double-prompt).
    params.set('terms', '1');
    const qs = params.toString();
    const { error } = await supabase.auth.signInWithOtp({ 
        email,
        options: { emailRedirectTo: `${window.location.origin}/auth?mode=magic_link${qs ? '&' + qs : ''}` } 
    });
    if (error) {
      setMessage(error.message);
    } else {
      sessionStorage.setItem('nexus_terms_pending', 'true');
      sessionStorage.setItem('nexus_trial_activation_pending', 'true');
      sessionStorage.setItem('just_logged_in', 'true');
      trackEvent('trial_signup', { method: 'email' });
      setMessage('Check your email for the magic login link!');
    }
    setLoading(false);
  };

  const handleSocialLogin = async (provider) => {
    if (!termsChecked) return; // 🟢 AM74 — terms gate
    // Use production domain if deployed, otherwise localhost
    const isProduction = window.location.hostname !== 'localhost';
    const redirectTo = isProduction 
      ? 'https://trading-bot-webhook.vercel.app/auth'
      : `${window.location.origin}/auth`;

    // 🟢 AM74 — the signup-terms flag rides the OAuth round-trip too.
    sessionStorage.setItem('nexus_terms_pending', 'true');
    sessionStorage.setItem('oauth_pending', provider);
    sessionStorage.setItem('just_logged_in', 'true');

    await supabase.auth.signInWithOAuth({ 
      provider, 
      options: { redirectTo } 
    });
  };

  return (
    <div className="flex min-h-screen bg-slate-950 items-center justify-center p-6">
      <Head><title>Nexus | Secure Access</title></Head>
      
      <div className="w-full max-w-md space-y-8 bg-slate-900/50 border border-white/5 p-8 rounded-2xl backdrop-blur-xl">
        <div className="text-center">
          <div className="inline-flex items-center justify-center w-16 h-16 rounded-full bg-indigo-500/10 mb-4">
            <Zap className="w-8 h-8 text-indigo-400" />
          </div>
          <h2 className="text-3xl font-black tracking-tighter text-white uppercase italic">Nexus Cortex</h2>
          <p className="mt-2 text-sm text-slate-400 font-medium">Autonomous Multi-Tenant Execution</p>
        </div>

        <form onSubmit={handleMagicLink} className="mt-8 space-y-4">
          <div className="space-y-1">
            <label className="text-[10px] font-black text-slate-500 uppercase tracking-widest ml-1">Email Address</label>
            <input
              type="email"
              required
              className="w-full bg-slate-950 border border-white/5 rounded-xl px-4 py-3 text-white focus:ring-2 focus:ring-indigo-500/50 outline-none transition-all placeholder:text-slate-700"
              placeholder="name@company.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </div>
          
          <button 
            disabled={loading || !termsChecked}
            className="w-full bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 disabled:cursor-not-allowed text-white font-bold py-3 rounded-xl transition-all flex items-center justify-center gap-2"
          >
            {loading ? <div className="w-5 h-5 border-2 border-white/20 border-t-white rounded-full animate-spin" /> : <Mail className="w-4 h-4" />}
            Send Magic Link
          </button>
        </form>

        {/* 🟢 AM74 — required signup terms checkbox. Submit + social logins stay
            disabled until it is ticked; the link opens the shared terms modal. */}
        <label className="flex items-start gap-3 cursor-pointer select-none">
          <input
            type="checkbox"
            checked={termsChecked}
            onChange={(e) => setTermsChecked(e.target.checked)}
            className="mt-0.5 h-4 w-4 shrink-0 rounded border-white/20 bg-slate-950 text-indigo-500 focus:ring-indigo-500/50"
          />
          <span className="text-[11px] text-slate-400 leading-snug">
            I agree to the{' '}
            <button
              type="button"
              onClick={() => setShowTermsModal(true)}
              className="text-indigo-400 hover:text-indigo-300 underline underline-offset-2"
            >
              Terms
            </button>
            {' '}and Risk Disclosure.
          </span>
        </label>

        <div className="relative py-4">
          <div className="absolute inset-0 flex items-center"><div className="w-full border-t border-white/5"></div></div>
          <div className="relative flex justify-center text-[10px] font-black uppercase tracking-widest bg-slate-950 px-2 text-slate-500">OR CONTINUE WITH</div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <button onClick={() => handleSocialLogin('google')} disabled={!termsChecked} className="flex items-center justify-center gap-2 bg-slate-950 border border-white/5 hover:bg-slate-900 disabled:opacity-50 disabled:cursor-not-allowed py-3 rounded-xl transition-colors">
            <Chrome className="w-4 h-4 text-white" />
            <span className="text-xs font-bold text-white uppercase">Google</span>
          </button>
          <button onClick={() => handleSocialLogin('discord')} disabled={!termsChecked} className="flex items-center justify-center gap-2 bg-slate-950 border border-white/5 hover:bg-slate-900 disabled:opacity-50 disabled:cursor-not-allowed py-3 rounded-xl transition-colors">
            <svg className="w-4 h-4 text-white" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <path d="M20.317 4.37a19.79 19.79 0 0 0-4.885-1.515.074.074 0 0 0-.079.037c-.21.375-.444.864-.608 1.25a18.27 18.27 0 0 0-5.487 0 12.64 12.64 0 0 0-.617-1.25.077.077 0 0 0-.079-.037A19.736 19.736 0 0 0 3.677 4.37a.07.07 0 0 0-.032.027C.533 9.046-.32 13.58.099 18.057a.082.082 0 0 0 .031.057 19.9 19.9 0 0 0 5.993 3.03.078.078 0 0 0 .084-.028c.462-.63.874-1.295 1.226-1.994a.076.076 0 0 0-.041-.106 13.107 13.107 0 0 1-1.872-.892.077.077 0 0 1-.008-.128c.126-.094.252-.192.372-.291a.074.074 0 0 1 .077-.01c3.928 1.793 8.18 1.793 12.062 0a.074.074 0 0 1 .078.01c.12.098.246.198.373.292a.077.077 0 0 1-.006.127 12.299 12.299 0 0 1-1.873.892.077.077 0 0 0-.041.107c.36.698.772 1.362 1.225 1.993a.076.076 0 0 0 .084.028 19.839 19.839 0 0 0 6.002-3.03.077.077 0 0 0 .032-.054c.5-5.177-.838-9.674-3.549-13.66a.061.061 0 0 0-.031-.03zM8.02 15.33c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.956-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.956 2.418-2.157 2.418zm7.975 0c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.955-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.946 2.418-2.157 2.418z" />
            </svg>
            <span className="text-xs font-bold text-white uppercase">Discord</span>
          </button>
        </div>

        {tenantNotFound && <div className="mt-4 p-4 bg-amber-500/20 border border-amber-500/50 rounded-xl text-xs text-amber-300 text-center font-bold">
          Your account setup is still processing. Try refreshing or logging out and back in.
          <button onClick={() => window.location.reload()} className="ml-2 underline hover:text-white transition-colors">Refresh</button>
        </div>}
        {paidPolling && <div className="mt-4 p-4 bg-emerald-500/10 border border-emerald-500/20 rounded-xl text-xs text-emerald-300 text-center font-bold flex items-center justify-center gap-2">
          <div className="w-4 h-4 border-2 border-emerald-500/20 border-t-emerald-400 rounded-full animate-spin" />
          Confirming your payment...
        </div>}
        {message && <div className="mt-4 p-4 bg-indigo-500/10 border border-indigo-500/20 rounded-xl text-xs text-indigo-300 text-center font-bold">{message}</div>}
      </div>

      {/* 🟢 AM74 — shared terms modal (signup mode: read-only text, no jurisdiction). */}
      <LegalTermsModal
        open={showTermsModal}
        mode="signup"
        onClose={() => setShowTermsModal(false)}
        onAccept={() => { setTermsChecked(true); setShowTermsModal(false); }}
      />
    </div>
  );
}
