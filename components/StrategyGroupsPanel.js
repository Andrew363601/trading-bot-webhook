// components/StrategyGroupsPanel.js
// AM88 — One plain-language view of which strategies belong to which asset group,
// live router status, master toggle, and simple TP%/SL%/leverage/standby editing.

import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { useSupabaseClient } from '@supabase/auth-helpers-react';
import { Settings, Power, Crosshair, RefreshCw, Shield, Zap, ChevronDown, ChevronUp, X, Layers } from 'lucide-react';
import { VENUE_META, venueFromAssetId } from '../lib/venue-meta.js';

function prettyStrategy(slug) {
  const map = { wld: 'WLD', macd: 'MACD', rsi: 'RSI', vwap: 'VWAP', etp: 'ETH', eth: 'ETH', ut: 'UT', btc: 'BTC' };
  return String(slug || '')
    .replace(/_v\d+$/i, '')
    .split('_')
    .map(w => map[w.toLowerCase()] || (w.charAt(0).toUpperCase() + w.slice(1)))
    .join(' ');
}

const PCT = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? `${(n * 100).toFixed(n * 100 % 1 === 0 ? 0 : 2).replace(/\.00$/, '')}%` : '—';
};

const OUTCOME_TEXT = {
  ROUTED: 'Signal sent to AI brain (Paper)',
  ROUTER_WINNER_HOLD: 'In charge — watching for a setup',
  ROUTER_POSITION_OPEN: 'Paper trade open — new entries paused',
  ROUTER_STAND_DOWN: 'Standing down — no qualified strategy',
  ROUTER_ERROR: 'Safe pause on a router error',
};

export default function StrategyGroupsPanel({
  activeStrategies = [],
  activeAsset,
  onShowAsset,
  sessionToken,
  onRefreshData,
}) {
  const supabase = useSupabaseClient();
  const [routerEnabled, setRouterEnabled] = useState(false);
  const [routerScans, setRouterScans] = useState({}); // asset -> { created_at, strategy_router }
  const [closedPaper, setClosedPaper] = useState([]); // tagged closed router trades
  const [openPaper, setOpenPaper] = useState([]);     // open router trades
  const [loading, setLoading] = useState(false);
  const [savingToggle, setSavingToggle] = useState(false);
  const [banner, setBanner] = useState(null); // { type: 'ok'|'err', text }

  // Edit modal state
  const [editTarget, setEditTarget] = useState(null); // { mode: 'group'|'standalone', row }
  const [draftCands, setDraftCands] = useState([]);
  const [draftSimple, setDraftSimple] = useState(null);
  const [savingEdit, setSavingEdit] = useState(false);

  const routerHosts = useMemo(
    () => (activeStrategies || []).filter(c => c.parameters?.router_managed === true),
    [activeStrategies]
  );

  const fetchExtras = useCallback(async () => {
    if (!supabase || !activeStrategies) return;
    const routerAssets = Array.from(new Set(routerHosts.map(h => h.asset)));
    const tenantId = routerHosts[0]?.tenant_id || activeStrategies[0]?.tenant_id;
    if (!tenantId) return;
    try {
      const jobs = [
        supabase.from('tenant_settings').select('strategy_router_enabled').eq('tenant_id', tenantId).maybeSingle(),
        supabase.from('trade_logs').select('symbol,pnl,exit_price,params_context')
          .eq('tenant_id', tenantId).eq('execution_mode', 'PAPER')
          .not('exit_time', 'is', null).not('pnl', 'is', null)
          .order('created_at', { ascending: false }).limit(400),
        supabase.from('trade_logs').select('symbol,strategy_id,entry_price,side')
          .eq('tenant_id', tenantId).eq('execution_mode', 'PAPER').is('exit_price', null),
      ];
      if (routerAssets.length > 0) {
        jobs.push(supabase.from('scan_results').select('asset,created_at,telemetry')
          .in('asset', routerAssets).not('telemetry->>strategy_router', 'is', null)
          .order('created_at', { ascending: false }).limit(30));
      }
      const res = await Promise.all(jobs);
      if (res[0]?.data) setRouterEnabled(res[0].data.strategy_router_enabled === true);
      const taggedClosed = (res[1]?.data || []).filter(r => r.params_context?.strategy_router?.outcome === 'ROUTED');
      setClosedPaper(taggedClosed);
      setOpenPaper((res[2]?.data || []).filter(r => routerAssets.includes(r.symbol)));
      const scanMap = {};
      for (const s of (res[3]?.data || [])) {
        if (!scanMap[s.asset]) scanMap[s.asset] = { created_at: s.created_at, ...(s.telemetry?.strategy_router || {}) };
      }
      setRouterScans(scanMap);
    } catch (e) { /* non-fatal — keep last known */ }
  }, [supabase, activeStrategies, routerHosts]);

  useEffect(() => {
    setLoading(true);
    fetchExtras().finally(() => setLoading(false));
    const iv = setInterval(fetchExtras, 30000);
    return () => clearInterval(iv);
  }, [fetchExtras]);

  // Group by asset: active configs + any router host (even when paused)
  const groups = useMemo(() => {
    const visible = (activeStrategies || []).filter(c => c.is_active || c.parameters?.router_managed === true);
    const byAsset = {};
    for (const c of visible) {
      if (!byAsset[c.asset]) byAsset[c.asset] = [];
      byAsset[c.asset].push(c);
    }
    return Object.entries(byAsset)
      .map(([asset, rows]) => {
        const host = rows.find(r => r.parameters?.router_managed === true) || null;
        const mainRows = host ? [host] : rows.filter(r => r.is_active);
        return { asset, rows: mainRows, host };
      })
      .sort((a, b) => (b.host ? 1 : 0) - (a.host ? 1 : 0) || a.asset.localeCompare(b.asset));
  }, [activeStrategies]);

  const postApi = async (payload) => {
    const r = await fetch('/api/router-group-update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sessionToken}` },
      body: JSON.stringify(payload),
    });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || `Save failed (${r.status})`);
    return j;
  };

  const handleRouterToggle = async () => {
    setSavingToggle(true);
    try {
      const next = !routerEnabled;
      await postApi({ action: 'set_router_enabled', enabled: next });
      setRouterEnabled(next);
      setBanner({ type: 'ok', text: next ? 'Regime router switched ON — groups now rotate by regime (PAPER).' : 'Regime router switched OFF — each router group runs only its main strategy (PAPER).' });
      if (onRefreshData) onRefreshData();
    } catch (e) {
      setBanner({ type: 'err', text: e.message });
    } finally { setSavingToggle(false); }
  };

  const handleGroupPower = async (row) => {
    try {
      await postApi({ action: 'toggle_group', config_id: row.id, is_active: !row.is_active });
      if (onRefreshData) onRefreshData();
      setBanner({ type: 'ok', text: `${row.asset} group ${!row.is_active ? 'activated' : 'paused'} (PAPER).` });
    } catch (e) { setBanner({ type: 'err', text: e.message }); }
  };

  const openGroupEditor = useCallback((row) => {
    const cands = (row.parameters?.router_candidates || []).map(c => ({
      strategy: c.strategy,
      enabled: c.enabled !== false,
      tp_percent: Number(c.parameters?.tp_percent ?? 0.03) * 100,
      sl_percent: Number(c.parameters?.sl_percent ?? 0.02) * 100,
      leverage: Number(c.parameters?.leverage ?? 1),
      qty: Number(c.parameters?.qty ?? 1),
      seedChop: c.seed?.CHOP ? `Seed CHOP n=${c.seed.CHOP.n}, PF ${Number(c.seed.PF || c.seed.pf || 0).toFixed(2)}` : null,
    }));
    setEditTarget({ mode: 'group', row });
    setDraftCands(cands);
  }, []);

  const openStandaloneEditor = (row) => {
    const p = row.parameters || {};
    setEditTarget({ mode: 'standalone', row });
    setDraftSimple({
      tp_percent: Number(p.tp_percent ?? 0.05) * 100,
      sl_percent: Number(p.sl_percent ?? 0.02) * 100,
      leverage: Number(p.leverage ?? 1),
      qty: Number(p.qty ?? 1),
    });
  };

  // Let the old gear icon on a router host open THIS clean editor instead of the raw JSON modal
  useEffect(() => {
    const handler = (ev) => {
      const id = ev?.detail?.configId;
      const target = routerHosts.find(h => h.id === id);
      if (target) {
        document.getElementById('strategy-groups-panel')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        openGroupEditor(target);
      }
    };
    window.addEventListener('nexus:edit-router-group', handler);
    return () => window.removeEventListener('nexus:edit-router-group', handler);
  }, [routerHosts, openGroupEditor]);

  const saveEditor = async () => {
    setSavingEdit(true);
    try {
      if (editTarget.mode === 'group') {
        const payload = draftCands.map(c => ({
          strategy: c.strategy, enabled: c.enabled,
          tp_percent: Number(c.tp_percent) / 100, sl_percent: Number(c.sl_percent) / 100,
          leverage: Number(c.leverage), qty: Number(c.qty),
        }));
        await postApi({ action: 'save_group', config_id: editTarget.row.id, candidates: payload });
      } else {
        await postApi({
          action: 'save_standalone', config_id: editTarget.row.id,
          tp_percent: Number(draftSimple.tp_percent) / 100, sl_percent: Number(draftSimple.sl_percent) / 100,
          leverage: Number(draftSimple.leverage), qty: Number(draftSimple.qty),
        });
      }
      setEditTarget(null);
      setBanner({ type: 'ok', text: 'Saved. The live sniper picks up new settings within ~30 seconds.' });
      if (onRefreshData) onRefreshData();
      fetchExtras();
    } catch (e) { setBanner({ type: 'err', text: e.message }); }
    finally { setSavingEdit(false); }
  };

  return (
    <div id="strategy-groups-panel" className="rounded-2xl sm:rounded-3xl border dark:border-indigo-500/20 border-indigo-200 dark:bg-slate-900/60 bg-indigo-50/40 p-4 shadow-xl scroll-mt-24 flex-shrink-0">
      <div className="flex items-center justify-between gap-2 mb-2">
        <h3 className="text-[11px] font-black uppercase tracking-wider dark:text-indigo-200 text-indigo-700 flex items-center gap-1.5">
          <Layers size={13} /> Strategy Groups by Asset
        </h3>
        <button onClick={fetchExtras} className="p-1.5 rounded-lg hover:bg-white/10 dark:text-slate-400 text-slate-600" title="Refresh status">
          <RefreshCw size={12} className={loading ? 'animate-spin' : ''} />
        </button>
      </div>

      {/* Plain-English how to use */}
      <div className="rounded-xl bg-black/20 border border-white/5 p-3 mb-3 space-y-1.5 text-[10px] leading-relaxed dark:text-slate-300 text-slate-700">
        <p className="font-black text-indigo-300 text-[10px] uppercase tracking-wide">How to use this box</p>
        <p>• <strong>Each box is one market</strong> and shows every strategy attached to it. Click <strong>Chart</strong> to put that market on your chart and in the Active Matrix below.</p>
        <p>• <strong>Router group (purple):</strong> strategies take turns. Only the winner for the current market label can trade — everyone else sits on standby and just gets logged.</p>
        <p>• <strong>Turn a strategy off inside a group</strong> with the Edit button (Use in rotation = off). That benches it without deleting its settings or backtest scores.</p>
        <p>• <strong>Your old strategies on other markets</strong> are grouped under &ldquo;Single strategy&rdquo; below — they are not part of the router.</p>
      </div>

      {banner && (
        <div className={`mb-3 rounded-xl px-3 py-2 text-[10px] font-bold border ${banner.type === 'ok' ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300' : 'bg-red-500/10 border-red-500/30 text-red-300'}`}>
          <div className="flex items-center justify-between gap-2">
            <span>{banner.text}</span>
            <button onClick={() => setBanner(null)}><X size={12} /></button>
          </div>
        </div>
      )}

      {/* Master router switch */}
      <div className="flex items-center justify-between gap-3 rounded-2xl border dark:border-indigo-500/30 border-indigo-300 dark:bg-indigo-950/30 bg-white p-3 mb-3">
        <div>
          <div className="flex items-center gap-1.5 text-[11px] font-black dark:text-white text-slate-900">
            <Zap size={12} className={routerEnabled ? 'text-emerald-400' : 'text-slate-500'} />
            Regime Router Master Switch
          </div>
          <p className="text-[9px] dark:text-slate-400 text-slate-600 mt-0.5">
            {routerEnabled
              ? 'ON: router groups pick the best strategy for the current market label (all forced PAPER).'
              : 'OFF: router groups stop rotating and run only their main strategy (still PAPER).'}
          </p>
        </div>
        <button
          onClick={handleRouterToggle}
          disabled={savingToggle}
          className={`px-3 py-2 rounded-xl text-[10px] font-black uppercase tracking-wider border transition-all min-w-[64px] ${routerEnabled ? 'bg-emerald-500/20 border-emerald-400/50 text-emerald-300' : 'bg-slate-800 border-white/10 text-slate-400'}`}
        >
          {savingToggle ? '...' : (routerEnabled ? 'ON' : 'OFF')}
        </button>
      </div>

      <div className="space-y-3 max-h-[420px] overflow-y-auto custom-scrollbar pr-1">
        {groups.map((g) => {
          const vk = venueFromAssetId(g.asset);
          const accent = VENUE_META[vk]?.accent || '#64748b';
          const sr = g.host ? routerScans[g.asset] : null;
          const cands = g.host ? (g.host.parameters?.router_candidates || []) : g.rows.map(r => ({
            strategy: r.strategy, enabled: r.is_active, parameters: r.parameters || {}, isHostSelf: true,
          }));
          const openPos = openPaper.filter(p => p.symbol === g.asset);
          return (
            <div key={g.asset} className={`rounded-2xl border p-3 transition-all ${activeAsset === g.asset ? 'border-indigo-400/60 bg-indigo-500/5' : 'dark:border-white/10 border-slate-200 dark:bg-black/30 bg-white'}`}>
              <div className="flex items-start justify-between gap-2">
                <div>
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="text-[12px] font-black dark:text-white text-slate-900">{g.asset}</span>
                    <span className="text-[8px] font-black uppercase px-1.5 py-0.5 rounded" style={{ color: accent, background: `${accent}22` }}>{VENUE_META[vk]?.label || 'Market'}</span>
                    <span className="text-[8px] font-black uppercase px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-400">PAPER</span>
                  </div>
                  <div className="text-[9px] font-bold uppercase tracking-widest dark:text-slate-400 text-slate-500 mt-0.5">
                    {g.host ? 'Regime Router Group' : (cands.length > 1 ? `${cands.length} strategies` : 'Single strategy')}
                  </div>
                </div>
                <div className="flex items-center gap-1">
                  <button onClick={() => onShowAsset && onShowAsset(g.asset)} className="flex items-center gap-1 px-2 py-1.5 rounded-lg text-[9px] font-bold bg-indigo-500/10 text-indigo-300 border border-indigo-500/20 hover:bg-indigo-500/20" title="Show this market on chart and in Active Matrix">
                    <Crosshair size={11} /> Chart
                  </button>
                  <button onClick={() => openStandaloneEditor(g.rows[0])} className={`p-1.5 rounded-lg border ${g.host ? 'hidden' : 'bg-indigo-500/10 border-indigo-500/20 text-indigo-300'}`} title="Edit parameters">
                    <Settings size={12} />
                  </button>
                  <button
                    onClick={() => handleGroupPower(g.host || g.rows[0])}
                    className={`p-1.5 rounded-lg border ${(g.host || g.rows[0])?.is_active ? 'bg-emerald-500/15 border-emerald-500/30 text-emerald-400' : 'bg-slate-800 border-white/10 text-slate-500'}`}
                    title={(g.host || g.rows[0])?.is_active ? 'Pause group' : 'Activate group'}
                  >
                    <Power size={12} />
                  </button>
                </div>
              </div>

              {g.host && (
                <div className="mt-2.5 rounded-xl bg-indigo-500/10 border border-indigo-500/20 p-2.5 space-y-1">
                  {sr ? (
                    <>
                      <div className="flex justify-between text-[10px]">
                        <span className="dark:text-slate-400 text-slate-500">Market label now:</span>
                        <span className="font-black text-indigo-300">{sr.router_regime || '—'}</span>
                      </div>
                      <div className="flex justify-between text-[10px]">
                        <span className="dark:text-slate-400 text-slate-500">In charge now:</span>
                        <span className="font-black dark:text-white text-slate-900">{prettyStrategy(sr.candidate_strategy)}</span>
                      </div>
                      <div className="text-[9px] dark:text-slate-400 text-slate-500">
                        {OUTCOME_TEXT[sr.outcome] || sr.outcome} {sr.source === 'exploration_fallback' ? '· learning mode' : sr.source === 'live_evidence' ? '· live PAPER record' : '· backtest seed'}
                      </div>
                    </>
                  ) : (
                    <div className="text-[9px] dark:text-slate-400 text-slate-500">Waiting for the next scan cycle to report its live label…</div>
                  )}
                  {openPos.length > 0 && (
                    <div className="text-[9px] font-bold text-amber-300 pt-1 border-t border-white/5">
                      Open paper position: {openPos.map(p => `${p.strategy_id} ${p.side} @ $${Number(p.entry_price).toFixed(2)}`).join(', ')}
                    </div>
                  )}
                </div>
              )}

              <div className="mt-2 space-y-1.5">
                {cands.map((c, idx) => {
                  const isWinner = g.host && sr?.candidate_strategy === c.strategy && routerEnabled;
                  const rowCfg = g.rows.find(r => r.strategy === c.strategy) || g.rows[0];
                  const enabled = g.host ? c.enabled !== false : rowCfg?.is_active !== false;
                  const nLive = (sr?.router_regime ? closedPaper.filter(t => {
                    const st = t.params_context?.strategy_router;
                    return st?.router_regime === sr.router_regime && st?.candidate_key === c.strategy;
                  }).length : 0);
                  return (
                    <div key={`${c.strategy}-${idx}`} className={`flex items-center justify-between gap-2 rounded-xl px-2.5 py-2 border ${isWinner ? 'bg-emerald-500/10 border-emerald-500/30' : 'dark:bg-slate-900/60 bg-slate-50 dark:border-white/5 border-slate-200'}`}>
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${!enabled ? 'bg-slate-600' : isWinner ? 'bg-emerald-400 animate-pulse' : 'bg-slate-400'}`} />
                          <span className="text-[10px] font-black dark:text-white text-slate-900 truncate">{prettyStrategy(c.strategy)}</span>
                        </div>
                        <div className="text-[8px] dark:text-slate-400 text-slate-500 ml-3">
                          {!enabled ? 'On standby (benched)' : (g.host ? (isWinner ? (routerEnabled ? 'In charge now' : 'In charge (router OFF)') : 'Standby in group') : (rowCfg?.is_active ? 'Active on its own' : 'Paused'))}
                          {' · TP '}{PCT(c.parameters?.tp_percent)}{' / SL '}{PCT(c.parameters?.sl_percent)}
                        </div>
                        {g.host && sr?.router_regime && (
                          <div className="ml-3 mt-1 flex items-center gap-1.5">
                            <div className="h-1 w-16 rounded-full bg-white/10 overflow-hidden">
                              <div className="h-full bg-indigo-400" style={{ width: `${Math.min(100, (nLive / 30) * 100)}%` }} />
                            </div>
                            <span className="text-[8px] text-indigo-300 font-mono">{nLive}/30 PAPER in {sr.router_regime}</span>
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>

              {g.host && (
                <button onClick={() => openGroupEditor(g.host)} className="mt-2.5 w-full flex items-center justify-center gap-1.5 py-2 rounded-xl bg-indigo-500/15 hover:bg-indigo-500/25 border border-indigo-500/30 text-indigo-200 text-[10px] font-black uppercase tracking-wider transition-colors">
                  <Settings size={12} /> Edit group settings
                </button>
              )}
            </div>
          );
        })}
      </div>

      {/* Edit Modal */}
      {editTarget && (
        <div className="fixed inset-0 z-[250] bg-black/60 backdrop-blur-sm flex items-center justify-center p-3 overflow-y-auto" onClick={() => !savingEdit && setEditTarget(null)}>
          <div className="bg-slate-900 border border-white/10 rounded-3xl p-5 sm:p-6 max-w-lg w-full shadow-2xl max-h-[90vh] overflow-y-auto" onClick={e => e.stopPropagation()}>
            <div className="flex items-center justify-between mb-3">
              <h2 className="text-base font-black text-white">
                {editTarget.mode === 'group' ? `${editTarget.row.asset} — Group Settings` : `${editTarget.row.asset} — Strategy Settings`}
              </h2>
              <button onClick={() => setEditTarget(null)} disabled={savingEdit} className="p-1 rounded-lg hover:bg-white/10 text-slate-400"><X size={18} /></button>
            </div>

            {editTarget.mode === 'group' ? (
              <div className="space-y-4">
                <div className="rounded-xl bg-indigo-500/10 border border-indigo-500/20 p-3 text-[11px] text-indigo-100 leading-relaxed space-y-1">
                  <p className="font-bold">Plain-English guide:</p>
                  <p>• <strong>TP %</strong> = take-profit: how far price rises (or drops for shorts) before a trade closes in profit. <code className="font-mono">2</code> means 2%.</p>
                  <p>• <strong>SL %</strong> = stop-loss: how far price can go against the trade before it exits. <code className="font-mono">1.5</code> means 1.5%.</p>
                  <p>• <strong>Use in rotation</strong> ON = allowed to win a regime and trade. OFF = benched on standby (keeps its backtest scores so you can turn it back on anytime).</p>
                  <p>• <strong>PAPER only:</strong> this group is locked to paper trading. Leverage 1 keeps paper PnL simple and un-leveraged.</p>
                </div>
                {draftCands.map((c, i) => (
                  <div key={c.strategy} className={`rounded-2xl border p-3 space-y-3 ${c.enabled ? 'border-indigo-500/30 bg-black/20' : 'border-white/10 bg-black/40 opacity-70'}`}>
                    <label className="flex items-center justify-between cursor-pointer">
                      <div>
                        <div className="text-sm font-black text-white">{prettyStrategy(c.strategy)}</div>
                        <div className="text-[10px] text-slate-400 font-mono">{c.strategy}</div>
                      </div>
                      <div className="flex items-center gap-2">
                        <span className="text-[10px] font-bold text-slate-300">Use in rotation</span>
                        <input type="checkbox" checked={c.enabled} onChange={e => {
                          const v = e.target.checked; setDraftCands(prev => prev.map((x, xi) => xi === i ? { ...x, enabled: v } : x));
                        }} className="w-4 h-4 accent-indigo-500 cursor-pointer" />
                      </div>
                    </label>
                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <label className="block text-[10px] font-bold text-emerald-400 mb-1">Take-Profit (TP %)</label>
                        <input type="number" step="0.1" min="0.2" max="25" value={c.tp_percent} onChange={e => setDraftCands(prev => prev.map((x, xi) => xi === i ? { ...x, tp_percent: e.target.value } : x))}
                          className="w-full bg-slate-800 border border-white/10 rounded-xl px-3 py-2 text-white text-sm font-bold" />
                      </div>
                      <div>
                        <label className="block text-[10px] font-bold text-red-400 mb-1">Stop-Loss (SL %)</label>
                        <input type="number" step="0.1" min="0.2" max="25" value={c.sl_percent} onChange={e => setDraftCands(prev => prev.map((x, xi) => xi === i ? { ...x, sl_percent: e.target.value } : x))}
                          className="w-full bg-slate-800 border border-white/10 rounded-xl px-3 py-2 text-white text-sm font-bold" />
                      </div>
                      <div>
                        <label className="block text-[10px] font-bold text-slate-300 mb-1">Leverage</label>
                        <input type="number" step="1" min="1" max="20" value={c.leverage} onChange={e => setDraftCands(prev => prev.map((x, xi) => xi === i ? { ...x, leverage: e.target.value } : x))}
                          className="w-full bg-slate-800 border border-white/10 rounded-xl px-3 py-2 text-white text-sm font-bold" />
                      </div>
                      <div>
                        <label className="block text-[10px] font-bold text-slate-300 mb-1">Size (qty)</label>
                        <input type="number" step="0.1" min="0.1" value={c.qty} onChange={e => setDraftCands(prev => prev.map((x, xi) => xi === i ? { ...x, qty: e.target.value } : x))}
                          className="w-full bg-slate-800 border border-white/10 rounded-xl px-3 py-2 text-white text-sm font-bold" />
                      </div>
                    </div>
                    <p className="text-[9px] text-slate-500">Changing TP or SL also updates the saved settings Hermes reads when sizing and exiting this strategy.</p>
                  </div>
                ))}
                <p className="text-[10px] text-slate-400">Want another strategy added to this group? Message Hermes — a new strategy needs a bench-tested seed score first so the router knows what to compare it against.</p>
              </div>
            ) : (
              draftSimple && (
                <div className="space-y-3">
                  <p className="text-[11px] text-slate-300">Standalone strategy on <strong>{editTarget.row.asset}</strong> (not in a router group). TP/SL are in % (e.g. 5 = 5%).</p>
                  {[['tp_percent', 'Take-Profit (TP %)'], ['sl_percent', 'Stop-Loss (SL %)'], ['leverage', 'Leverage'], ['qty', 'Quantity']].map(([k, label]) => (
                    <div key={k}>
                      <label className="block text-[10px] font-bold text-slate-300 mb-1">{label}</label>
                      <input type="number" step="0.1" value={draftSimple[k]} onChange={e => setDraftSimple(prev => ({ ...prev, [k]: e.target.value }))}
                        className="w-full bg-slate-800 border border-white/10 rounded-xl px-3 py-2 text-white text-sm font-bold" />
                    </div>
                  ))}
                </div>
              )
            )}

            {banner?.type === 'err' && <div className="mt-3 text-xs text-red-400 font-bold">{banner.text}</div>}
            <div className="mt-5 flex gap-2 justify-end">
              <button onClick={() => setEditTarget(null)} disabled={savingEdit} className="px-4 py-2 rounded-xl bg-slate-800 text-slate-300 text-xs font-bold">Cancel</button>
              <button onClick={saveEditor} disabled={savingEdit} className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-black">
                {savingEdit ? 'Saving…' : 'Save Settings'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
