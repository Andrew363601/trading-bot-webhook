// components/DeployFirstStrategyCard.js
// 🟢 AM74 — ACTIVATION CTA. The final step of the risk assessment: "Deploy your
// first paper strategy?" Renders a venue/asset picker (Coinbase + BTC perpetual
// preselected) and deploys a curated built-in strategy in PAPER mode through the
// CANONICAL /api/deploy-strategy path — never the edit-modal backdoor.
//
// On success the deploy receipt is shown inline: "Your strategy is live in paper
// — here's where to watch it."
//
// PAPER-ONLY: execution_mode is hard-coded 'PAPER'. LIVE stays exactly where
// AM69/AM73 put it (the matrix / settings flows).

import React, { useState } from 'react';
import { Rocket, CheckCircle2, Loader2 } from 'lucide-react';
import {
  DEFAULT_PAPER_STRATEGY,
  DEFAULT_PAPER_VERSION,
  DEFAULT_PAPER_ASSET,
  PAPER_ASSET_OPTIONS,
  derivePaperQty,
} from '../lib/onboarding-defaults';

export default function DeployFirstStrategyCard({ session, riskSettings, onDeployed }) {
  const [selected, setSelected] = useState(DEFAULT_PAPER_ASSET);
  const [deploying, setDeploying] = useState(false);
  const [receipt, setReceipt] = useState(null);
  const [error, setError] = useState(null);

  const option = PAPER_ASSET_OPTIONS.find((o) => o.asset === selected) || PAPER_ASSET_OPTIONS[0];

  const handleDeploy = async () => {
    setDeploying(true);
    setError(null);
    try {
      // 🟢 AM74 — qty from the risk answers (risk % × balance), respecting the
      // venue minimums. Falls back to 1 when the inputs cannot size a trade.
      const qty = derivePaperQty({
        accountBalanceUsd: riskSettings?.account_balance_usd,
        riskPerTradePercent: riskSettings?.risk_per_trade_percent,
        price: riskSettings?.last_price || 1,
        contractSize: 1,
      }) || 1;

      const config = {
        qty,
        leverage: 1,
        macro_tf: 'ONE_HOUR',
        trigger_tf: 'FIVE_MINUTE',
        tp_percent: 2,
        sl_percent: 1,
        tripwire_percent: 0.0025,
        trail_step_percent: 0.001,
        veto_cooldown_minutes: 10,
      };

      const res = await fetch('/api/deploy-strategy', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': session?.access_token ? `Bearer ${session.access_token}` : '',
        },
        body: JSON.stringify({
          strategy: DEFAULT_PAPER_STRATEGY,
          version: DEFAULT_PAPER_VERSION,
          config,
          asset: option.asset,
          execution_mode: 'PAPER',
          exchange: option.exchange,
          source: 'onboarding',
        }),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Deploy failed');
      setReceipt(data);
      if (onDeployed) onDeployed(data);
    } catch (e) {
      setError(e.message);
    } finally {
      setDeploying(false);
    }
  };

  if (receipt) {
    return (
      <div className="rounded-2xl border border-emerald-500/30 bg-emerald-500/5 p-5">
        <div className="flex items-center gap-2 mb-2">
          <CheckCircle2 size={18} className="text-emerald-400" />
          <h3 className="text-sm font-black uppercase tracking-widest text-emerald-300">
            Your strategy is live in paper
          </h3>
        </div>
        <p className="text-xs text-slate-300 leading-relaxed">
          {receipt.message || `${DEFAULT_PAPER_STRATEGY} deployed on ${option.asset} in PAPER mode.`}
        </p>
        <p className="text-[11px] text-slate-400 mt-2">
          Here&apos;s where to watch it: the <strong>Strategy Matrix</strong> (right column) shows the
          live card, the <strong>Agent Session Logs</strong> stream every decision, and the{' '}
          <strong>Trade Ledger</strong> tracks fills and PnL.
        </p>
      </div>
    );
  }

  return (
    <div className="rounded-2xl border border-indigo-500/30 bg-indigo-500/5 p-5">
      <div className="flex items-center gap-2 mb-3">
        <Rocket size={18} className="text-indigo-400" />
        <h3 className="text-sm font-black uppercase tracking-widest text-indigo-300">
          Deploy your first paper strategy?
        </h3>
      </div>

      <label className="block text-[10px] font-black uppercase tracking-widest text-slate-500 mb-1">
        Venue &amp; asset
      </label>
      <select
        value={selected}
        onChange={(e) => setSelected(e.target.value)}
        className="w-full bg-slate-950 border border-white/10 rounded-xl px-4 py-3 text-white text-sm focus:ring-2 focus:ring-indigo-500/50 outline-none transition-all mb-2"
      >
        {PAPER_ASSET_OPTIONS.map((o) => (
          <option key={o.asset} value={o.asset}>
            {o.recommended ? 'Recommended: ' : ''}Coinbase — {o.label}, paper mode
          </option>
        ))}
      </select>

      <p className="text-[11px] text-slate-400 mb-3">
        Strategy: <span className="font-mono text-slate-300">{DEFAULT_PAPER_STRATEGY}</span> · Mode:{' '}
        <span className="font-mono text-emerald-300">PAPER</span>
      </p>

      {error && <p className="text-[11px] text-red-400 mb-2">{error}</p>}

      <button
        onClick={handleDeploy}
        disabled={deploying}
        className="w-full bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white font-black uppercase tracking-widest py-3 rounded-xl transition-all flex items-center justify-center gap-2"
      >
        {deploying ? <Loader2 size={16} className="animate-spin" /> : <Rocket size={16} />}
        {deploying ? 'Deploying…' : 'Deploy in paper mode'}
      </button>
    </div>
  );
}
