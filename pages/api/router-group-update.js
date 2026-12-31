// pages/api/router-group-update.js
// AM88 — Authenticated write endpoint for the dashboard "Strategy Groups" panel.
// Keeps host strategy_config.parameters.router_candidates in sync with the
// per-strategy parameter-template rows so brain and executor read identical numbers.

import { withTenantAuth } from '../../lib/auth-middleware';
import { sanitizeParameters } from '../../lib/strategy-params.js';

function clampNum(v, min, max, label) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) {
    throw new Error(`${label} must be a number between ${min} and ${max} (got ${v})`);
  }
  return n;
}

async function syncTemplateRow(supabase, tenantId, hostRow, candParams) {
  const strategy = String(candParams.strategy);
  // Non-host slugs get their own row with is_active=false (respects uniq_active_strategy_per_asset).
  if (strategy === hostRow.strategy) return null; // host row updated by caller

  const { data: existing } = await supabase
    .from('strategy_config')
    .select('id, parameters, execution_mode')
    .eq('tenant_id', tenantId).eq('strategy', strategy).eq('asset', hostRow.asset)
    .limit(1);

  const baseParams = (existing?.[0]?.parameters && typeof existing[0].parameters === 'object') ? existing[0].parameters : {};
  const nextParams = sanitizeParameters({
    ...baseParams,
    macro_tf: candParams.macro_tf || baseParams.macro_tf || 'ONE_HOUR',
    trigger_tf: candParams.trigger_tf || baseParams.trigger_tf || 'FIVE_MINUTE',
    tp_percent: candParams.tp_percent,
    sl_percent: candParams.sl_percent,
    qty: candParams.qty,
    leverage: candParams.leverage,
    veto_cooldown_minutes: candParams.veto_cooldown_minutes ?? baseParams.veto_cooldown_minutes ?? 15,
    agent_taker_fee_rate: candParams.agent_taker_fee_rate ?? baseParams.agent_taker_fee_rate ?? hostRow.parameters?.agent_taker_fee_rate ?? 0.0005,
  });
  // Never carry router seed/host flags onto the plain template row
  delete nextParams.router_candidates;
  delete nextParams.router_managed;

  if (existing?.[0]?.id) {
    const { error } = await supabase.from('strategy_config')
      .update({ parameters: nextParams, is_active: false, exchange: hostRow.exchange || 'krakenfutures', product_type: hostRow.product_type || 'FUTURES', last_updated: new Date().toISOString() })
      .eq('id', existing[0].id).eq('tenant_id', tenantId);
    if (error) throw new Error(`Template update failed for ${strategy}: ${error.message}`);
    return existing[0].id;
  }

  const { data: inserted, error } = await supabase.from('strategy_config')
    .insert([{
      tenant_id: tenantId, strategy, version: 1, asset: hostRow.asset,
      exchange: hostRow.exchange || 'krakenfutures', product_type: hostRow.product_type || 'FUTURES',
      is_active: false, execution_mode: 'PAPER', parameters: nextParams, last_updated: new Date().toISOString(),
    }]).select('id');
  if (error) throw new Error(`Template insert failed for ${strategy}: ${error.message}`);
  return inserted?.[0]?.id || null;
}

async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  const { tenantId, supabase, role } = req.tenant;
  if (!['ADMIN', 'TRADER', 'TRIAL'].includes(role)) return res.status(403).json({ error: 'Unauthorized role' });

  try {
    const { action } = req.body || {};

    if (action === 'get_state') {
      const hostAssets = Array.isArray(req.body?.host_assets) ? req.body.host_assets.map(String).slice(0, 25) : [];
      const [tsRes, closedRes, openRes, scansRes] = await Promise.all([
        supabase.from('tenant_settings').select('strategy_router_enabled').eq('tenant_id', tenantId).maybeSingle(),
        supabase.from('trade_logs').select('symbol,pnl,exit_price,params_context')
          .eq('tenant_id', tenantId).eq('execution_mode', 'PAPER')
          .not('exit_time', 'is', null).not('pnl', 'is', null)
          .order('created_at', { ascending: false }).limit(400),
        supabase.from('trade_logs').select('symbol,strategy_id,entry_price,side')
          .eq('tenant_id', tenantId).eq('execution_mode', 'PAPER').is('exit_price', null),
        hostAssets.length > 0
          ? supabase.from('scan_results').select('asset,created_at,telemetry')
              .in('asset', hostAssets).order('created_at', { ascending: false }).limit(60)
          : Promise.resolve({ data: [] }),
      ]);
      const scans = {};
      for (const s of (scansRes.data || [])) {
        const sr = s.telemetry?.strategy_router;
        if (sr && !scans[s.asset]) scans[s.asset] = { created_at: s.created_at, ...sr };
      }
      if (tsRes.error) throw new Error(`tenant_settings read failed: ${tsRes.error.message}`);
      return res.status(200).json({
        ok: true,
        strategy_router_enabled: tsRes.data?.strategy_router_enabled === true,
        scans,
        closedPaper: (closedRes.data || []).filter(r => r.params_context?.strategy_router?.outcome === 'ROUTED'),
        openPaper: (openRes.data || []).filter(r => hostAssets.includes(r.symbol)),
      });
    }

    if (action === 'set_router_enabled') {
      const enabled = req.body.enabled === true;
      const { error } = await supabase.from('tenant_settings')
        .update({ strategy_router_enabled: enabled, updated_at: new Date().toISOString() })
        .eq('tenant_id', tenantId);
      if (error) throw new Error(error.message);
      return res.status(200).json({ ok: true, strategy_router_enabled: enabled });
    }

    if (action === 'toggle_group') {
      const { config_id, is_active } = req.body;
      if (!config_id) return res.status(400).json({ error: 'Missing config_id' });
      const { data, error } = await supabase.from('strategy_config')
        .update({ is_active: !!is_active, billing_paused: false, last_updated: new Date().toISOString() })
        .eq('id', config_id).eq('tenant_id', tenantId).select('id, is_active').single();
      if (error) {
        const friendly = error.code === '23505' ? 'Another strategy is already active on this asset. Pause it first.' : error.message;
        return res.status(409).json({ error: friendly });
      }
      return res.status(200).json({ ok: true, row: data });
    }

    if (action === 'save_group') {
      const { config_id, candidates } = req.body || {};
      if (!config_id || !Array.isArray(candidates) || candidates.length === 0) {
        return res.status(400).json({ error: 'Group must keep at least one candidate.' });
      }
      const { data: hostRow, error: hostErr } = await supabase.from('strategy_config')
        .select('*').eq('id', config_id).eq('tenant_id', tenantId).single();
      if (hostErr || !hostRow) return res.status(404).json({ error: 'Group host config not found' });
      if (hostRow.parameters?.router_managed !== true) return res.status(400).json({ error: 'This config is not a router group.' });

      const existingByStrategy = {};
      for (const c of (hostRow.parameters.router_candidates || [])) existingByStrategy[c.strategy] = c;

      const mergedCands = candidates.map((c) => {
        const slug = String(c.strategy || '').trim();
        if (!slug) throw new Error('Candidate is missing a strategy name.');
        const prev = existingByStrategy[slug] || { strategy: slug };
        // Only strategies already seeded on the host may join the rotation (honest seeds).
        if (!prev.seed && !c.seed) {
          throw new Error(`${slug} has no backtest seed yet. Ask Hermes to bench-test and seed a new strategy before adding it here.`);
        }
        const prevParams = prev.parameters || {};
        const tp = clampNum(c.tp_percent, 0.002, 0.25, `${slug} Take-profit`);
        const sl = clampNum(c.sl_percent, 0.002, 0.25, `${slug} Stop-loss`);
        const lev = clampNum(c.leverage ?? 1, 1, 20, `${slug} Leverage`);
        const qty = clampNum(c.qty ?? prevParams.qty ?? 1, 0.0001, 99, `${slug} Quantity`);
        return {
          ...prev,
          strategy: slug,
          enabled: c.enabled !== false,
          parameters: {
            ...prevParams,
            macro_tf: prevParams.macro_tf || hostRow.parameters.macro_tf || 'ONE_HOUR',
            trigger_tf: prevParams.trigger_tf || hostRow.parameters.trigger_tf || 'FIVE_MINUTE',
            tp_percent: tp, sl_percent: sl, leverage: lev, qty,
            veto_cooldown_minutes: prevParams.veto_cooldown_minutes ?? 15,
            agent_taker_fee_rate: prevParams.agent_taker_fee_rate ?? hostRow.parameters.agent_taker_fee_rate ?? 0.0005,
          },
        };
      });

      const nextParams = sanitizeParameters({
        ...hostRow.parameters,
        router_managed: true,
        router_candidates: mergedCands,
      });
      // Keep host top-level exit params aligned with its own slug candidate when present
      const selfCand = mergedCands.find(c => c.strategy === hostRow.strategy);
      if (selfCand) {
        nextParams.tp_percent = selfCand.parameters.tp_percent;
        nextParams.sl_percent = selfCand.parameters.sl_percent;
      }

      const { data: updatedHost, error: updErr } = await supabase.from('strategy_config')
        .update({ parameters: nextParams, last_updated: new Date().toISOString() })
        .eq('id', hostRow.id).eq('tenant_id', tenantId).select('id').single();
      if (updErr) throw new Error(`Host save failed: ${updErr.message}`);

      for (const mc of mergedCands) {
        await syncTemplateRow(supabase, tenantId, hostRow, mc.parameters ? { ...mc.parameters, strategy: mc.strategy } : mc);
      }

      return res.status(200).json({ ok: true, host_id: updatedHost.id, candidates: mergedCands.map(c => ({ strategy: c.strategy, enabled: c.enabled, ...c.parameters })) });
    }

    if (action === 'save_standalone') {
      const { config_id } = req.body || {};
      if (!config_id) return res.status(400).json({ error: 'Missing config_id' });
      const { data: row, error: rErr } = await supabase.from('strategy_config')
        .select('id, parameters').eq('id', config_id).eq('tenant_id', tenantId).single();
      if (rErr || !row) return res.status(404).json({ error: 'Strategy config not found' });
      const tp = clampNum(req.body.tp_percent, 0.002, 0.5, 'Take-profit');
      const sl = clampNum(req.body.sl_percent, 0.002, 0.5, 'Stop-loss');
      const lev = clampNum(req.body.leverage ?? 1, 1, 50, 'Leverage');
      const qty = clampNum(req.body.qty ?? row.parameters?.qty ?? 1, 0.0001, 1e7, 'Quantity');
      const nextParams = sanitizeParameters({ ...(row.parameters || {}), tp_percent: tp, sl_percent: sl, leverage: lev, qty });
      const { error: uErr } = await supabase.from('strategy_config')
        .update({ parameters: nextParams, last_updated: new Date().toISOString() })
        .eq('id', row.id).eq('tenant_id', tenantId);
      if (uErr) throw new Error(uErr.message);
      return res.status(200).json({ ok: true });
    }

    return res.status(400).json({ error: `Unknown action '${action}'` });
  } catch (err) {
    console.error('[router-group-update]', err.message);
    return res.status(400).json({ error: err.message });
  }
}

export default withTenantAuth(handler);
