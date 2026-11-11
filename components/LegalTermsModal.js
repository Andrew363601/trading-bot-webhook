// components/LegalTermsModal.js
// 🟢 AM74 — SHARED legal-terms modal. Extracted from the inline block that used to
// live in pages/index.js so auth.js (signup) and index.js (legacy blocking gate)
// render the SAME text from ONE source.
//
// Two modes:
//   mode="signup"   — the signup checkbox flow. Renders the terms text + a single
//                     "I Understand and Accept" button. NO jurisdiction select
//                     (jurisdiction moved to the risk-assessment step — Phase 3).
//   mode="blocking" — the legacy first-load gate for accounts with no signup flag.
//                     Renders the terms text + the jurisdiction select + accept.
//                     This is the ONLY place jurisdiction is still collected, and
//                     only as the fallback for older cohorts.
//
// The component is presentational: it owns no persistence. The parent supplies
// onAccept({ jurisdiction }) and decides what to POST.

import React, { useState, useEffect } from 'react';

export default function LegalTermsModal({
  open,
  onClose,
  onAccept,
  mode = 'blocking',
  initialJurisdiction = '',
  saving = false,
}) {
  const [jurisdiction, setJurisdiction] = useState(initialJurisdiction);

  // Keep the select in sync when the parent loads a stored jurisdiction.
  useEffect(() => {
    if (initialJurisdiction) setJurisdiction(initialJurisdiction);
  }, [initialJurisdiction]);

  if (!open) return null;

  const isBlocking = mode === 'blocking';
  const canAccept = isBlocking ? !!jurisdiction : true;

  return (
    <div className="fixed inset-0 z-[300] flex items-center justify-center bg-black/80 backdrop-blur-md p-4">
      <div className="bg-slate-900 border border-amber-500/30 rounded-2xl p-6 md:p-8 w-full max-w-2xl shadow-2xl shadow-amber-500/10 overflow-y-auto max-h-[90vh]">
        <h2 className="text-xl md:text-2xl font-black uppercase tracking-wider text-white mb-4 flex items-center gap-2">
          <span className="text-amber-500">⚠️</span> Terms of Service &amp; Risk Disclosure
        </h2>

        <div className="space-y-4 text-xs md:text-sm text-slate-300 leading-relaxed mb-6">
          <p>
            Welcome to Nexus Trading. By using this platform, you acknowledge and agree to the following:
          </p>
          <ul className="list-disc pl-5 space-y-2">
            <li><strong>No Financial Advice:</strong> This software is provided for informational and educational purposes only. It is not financial advice.</li>
            <li><strong>High Risk:</strong> Trading cryptocurrencies and derivatives involves significant risk of loss. You should not invest money that you cannot afford to lose.</li>
            <li><strong>Beta Software:</strong> This is beta software. You may experience bugs, downtime, or unexpected behavior that could result in financial loss.</li>
            <li><strong>No Guarantees:</strong> We make no guarantees regarding the performance of any trading strategies or algorithms available on this platform.</li>
            <li><strong>Your Responsibility:</strong> You are solely responsible for your trading decisions and any resulting profits or losses.</li>
          </ul>

          {/* Jurisdiction is collected ONLY in the legacy blocking mode. New signups
              answer it as the first step of the risk assessment (Phase 3). */}
          {isBlocking && (
            <div className="mt-6 border-t border-white/10 pt-4">
              <label className="block text-[10px] font-black uppercase tracking-widest text-slate-500 mb-2">
                Select Your Jurisdiction
              </label>
              <select
                value={jurisdiction}
                onChange={(e) => setJurisdiction(e.target.value)}
                className="w-full bg-slate-950 border border-white/10 rounded-xl px-4 py-3 text-white focus:ring-2 focus:ring-amber-500/50 outline-none transition-all"
              >
                <option value="" disabled>Select a jurisdiction...</option>
                <option value="US">United States</option>
                <option value="UK">United Kingdom</option>
                <option value="EU">European Union</option>
                <option value="OTHER">Other</option>
              </select>
              {jurisdiction === 'US' && (
                <p className="text-red-400 mt-2 text-xs italic">
                  Note: Certain derivative products may not be available to US residents.
                </p>
              )}
            </div>
          )}
        </div>

        <div className="flex items-center gap-3">
          {onClose && (
            <button
              onClick={onClose}
              disabled={saving}
              className="flex-1 bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-slate-300 font-black uppercase tracking-widest py-4 rounded-xl transition-all"
            >
              Close
            </button>
          )}
          <button
            onClick={() => onAccept && onAccept({ jurisdiction: isBlocking ? jurisdiction : null })}
            disabled={!canAccept || saving}
            className="flex-1 bg-amber-600 hover:bg-amber-500 disabled:opacity-50 disabled:cursor-not-allowed text-white font-black uppercase tracking-widest py-4 rounded-xl transition-all shadow-lg shadow-amber-500/20"
          >
            {saving ? 'Saving…' : 'I Understand and Accept'}
          </button>
        </div>
      </div>
    </div>
  );
}
