// hermes-brain.js 
import express from 'express';
import fs from 'fs';
import { buildRadarChartUrl } from './lib/discord-chart.js';
import { createClient } from '@supabase/supabase-js'; 
import { recordUsage } from './lib/usage-meter.js';
import { getActiveModel } from './lib/model-router.js';
import { MISTAKE_TAGS, DESCRIPTIVE_ONLY_TAG, normalizeTags, gradeLessonRule, buildRepeatedMistakeBlock, buildStreakBlock, REPEAT_WINDOW_DAYS, computeLessonScore } from './lib/mistake-learning.js';
import { resolveEntryAdjust } from './lib/entry-adjust.js';

const app = express();
app.use(express.json());

import WebSocket from 'ws'; 

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY,
  { 
    global: { WebSocket: WebSocket },
    realtime: { transport: WebSocket }
  }
);

async function logAgentActivity(tenant_id, agent_name, asset, log_message, log_type = 'INFO') {
    try {
        const { error } = await supabase.from('agent_session_logs').insert([
            { tenant_id, agent_name, asset, log_message, log_type, timestamp: new Date().toISOString() }
        ]);
        if (error) {
            console.error("[HERMES BRAIN LOGGING ERROR]: Failed to log agent activity:", error.message);
        }
    } catch (err) {
        console.error("[HERMES BRAIN LOGGING FATAL]: Uncaught error in logAgentActivity:", err.message);
    }
}

const gatewayFetch = async (tool, args) => {
  const mcpUrl = process.env.MCP_GATEWAY_URL;
  if (!mcpUrl) throw new Error('MCP_GATEWAY_URL not configured');
  // Derive base URL: strip /mcp/execute suffix if present
  const gatewayBase = mcpUrl.replace(/\/mcp\/execute$/, '');
  const resp = await fetch(`${gatewayBase}/mcp/execute`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tool, arguments: args })
  });
  const data = await resp.json();
  if (!resp.ok) throw new Error(data.error || `Gateway returned ${resp.status}`);
  return data.result || data;
};

const skillMemory = fs.readFileSync('./SKILL.md', 'utf-8');

// 🛡️ DEFENSIVE GUARD: tripwire/trail values must be decimal fractions (0.005 = 0.5%).
// If the AI accidentally outputs percentage integers (e.g., 5 meaning 5%), divide by 100.
// Clamp to a safe range: 0.0001 (0.01%) to 0.20 (20%).
function normalizePercent(val, label) {
    if (val === undefined || val === null) return val;
    let num = parseFloat(val);
    if (isNaN(num)) return undefined;
    if (num > 1.0 && num <= 100) {
        console.warn(`[AGENT CORTEX] ⚠️ ${label} value ${num} appears to be a percentage integer. Dividing by 100 → ${(num/100).toFixed(6)}`);
        num = num / 100;
    }
    if (num > 0.20) {
        console.warn(`[AGENT CORTEX] ⚠️ ${label} value ${num} exceeds max (20%). Clamping to 0.20.`);
        num = 0.20;
    }
    if (num < 0.0001 && num !== 0) {
        console.warn(`[AGENT CORTEX] ⚠️ ${label} value ${num} below min (0.01%). Clamping to 0.0001.`);
        num = 0.0001;
    }
    return num;
}

async function sendDiscordAlert(tenant_id, { title, description, color, fields = [], imageUrl = null, useNexusWebhook = false }) {
    const { data: settings, error: settingsError } = await supabase
        .from('tenant_settings')
        .select('notification_webhook_url, notification_nexus_webhook_url')
        .eq('tenant_id', tenant_id)
        .single();

    if (settingsError) {
        console.error("[DISCORD ALERT ERROR]: Failed to fetch webhook URL for tenant:", settingsError.message);
        return;
    }
    // For Nexus agent messages, prefer the dedicated Nexus webhook; fall back to alert webhook
    let webhookUrl = settings?.notification_webhook_url;
    if (useNexusWebhook && settings?.notification_nexus_webhook_url) {
        webhookUrl = settings.notification_nexus_webhook_url;
    }

    if (!webhookUrl) {
        console.warn("[DISCORD ALERT WARNING]: No Discord webhook URL configured for tenant", tenant_id);
        return;
    }
    try {
        const embed = { title, color, timestamp: new Date().toISOString() };
        // Discord embed description hard limit = 4096 chars. Over the limit
        // Discord rejects the whole webhook POST with 400 — silently losing
        // the alert. Keep head + tail of long theses.
        let desc = description || '';
        if (desc.length > 3800) {
            desc = desc.slice(0, 2000) + '\n\n…[thesis truncated — full text in UI audit log]…\n\n' + desc.slice(-1600);
            console.warn(`[DISCORD ALERT] Description truncated for ${tenant_id} (was ${description?.length} chars)`);
        }
        embed.description = desc;
        if (fields.length > 0) embed.fields = fields.filter(f => String(f.value ?? '').length <= 1024);
        if (imageUrl) embed.image = { url: imageUrl };
        const resp = await fetch(webhookUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ embeds: [embed] }) });
        if (!resp.ok) {
            const body = await resp.text().catch(() => '');
            console.error(`[DISCORD ALERT ERROR]: webhook returned ${resp.status}: ${body.slice(0, 200)}`);
        }
    } catch (e) { console.error("Discord Alert Failed:", e.message); }
}

// 🟢 Asset metrics helper: maps symbol → multiplier & tickSize
const getAssetMetrics = (symbol) => {
    let multiplier = 1.0;
    let tickSize = 0.01;
    if (symbol.includes('ETP') || symbol.includes('ETH')) { multiplier = 0.1; tickSize = 0.50; }
    else if (symbol.includes('BIT') || symbol.includes('BIP') || symbol.includes('BTC')) { multiplier = 0.01; tickSize = 5.00; }
    else if (symbol.includes('SLP') || symbol.includes('SOL')) { multiplier = 5.0; tickSize = 0.01; }
    else if (symbol.includes('DOP') || symbol.includes('DOGE')) { multiplier = 1000.0; tickSize = 0.0001; }
    else if (symbol.includes('LCP') || symbol.includes('LTC')) { multiplier = 1.0; tickSize = 0.01; }
    else if (symbol.includes('AVP') || symbol.includes('AVAX')) { multiplier = 1.0; tickSize = 0.01; }
    else if (symbol.includes('LNP') || symbol.includes('LINK')) { multiplier = 1.0; tickSize = 0.001; }
    else if (symbol.includes('BCP') || symbol.includes('BCH')) { multiplier = 1.0; tickSize = 0.05; }
    return { multiplier, tickSize };
};

// 🟢 Contract cost calculator: position value, fees, min R:R
function buildContractCostBlock(asset, qty, price, feeRate) {
    const { multiplier } = getAssetMetrics(asset);
    const positionValue = price * qty * multiplier;
    const rate = feeRate || 0.0008;
    const entryFee = positionValue * rate;
    const exitFee = positionValue * rate;
    const roundTrip = entryFee + exitFee;
    const minRR = roundTrip > 0 ? (roundTrip / positionValue) * 2 : 0.001;
    return {
        text: `\n--- CONTRACT COST ANALYSIS ---\nAsset: ${asset}\nContracts: ${qty} | Multiplier: ${multiplier}x\nPosition Value: $${positionValue.toFixed(2)}\nEst. Entry Fee (${(rate * 100).toFixed(3)}%): $${entryFee.toFixed(4)}\nEst. Exit Fee: $${exitFee.toFixed(4)}\nRound-Trip Cost: $${roundTrip.toFixed(4)}\nMinimum R:R to Beat Fees: > ${minRR.toFixed(3)}`,
        roundTripCost: roundTrip,
        feeRate: rate,
        multiplier
    };
}

// 🟢 REGIME DERIVATION (Phase 1A): re-derive the canonical regime label from a
// market snapshot so agent VETO/HOLD scan rows never lose the regime that the
// sniper computed. Uses the FIXED-TF canon (6H POC, 5M ATR, 6H CVD tide) —
// identical inputs to the live classifier in workers/sniper.js.
function deriveRegime(marketState) {
    try {
        const s = marketState?.result || marketState || {};
        const price = s.current_price || s.price || 0;
        const poc = s.volume_profile?.macro_poc || s.macro_poc || 0;
        const atr = s.volatility_atr?.["5M"] || s.atr || 1;
        const cvd = s.multi_timeframe_cvd?.["6H_Macro_Tide"] || s.macro_cvd || 0;
        // Prefer the 50-level depth to EXACTLY match the sniper's canon bid/ask
        // ratio — immediate_bids/asks could classify borderline ACC/DIST differently
        // between the two paths.
        const bids = s.order_book_depth?.bids_50_levels || s.deep_bids || s.bids || 0;
        const asks = s.order_book_depth?.asks_50_levels || s.deep_asks || s.asks || 1;
        const atrDist = poc > 0 ? Math.abs(price - poc) / Math.max(atr, 0.01) : 0;
        if (atrDist > 1.5 && Math.abs(cvd) > 25000) return 'TREND';
        if (atrDist < 1.0 && cvd > 2500 && (bids / Math.max(asks, 0.01)) > 1.2) return 'ACCUMULATION';
        if (atrDist < 1.0 && cvd < -2500 && (bids / Math.max(asks, 0.01)) < 0.8) return 'DISTRIBUTION';
        return 'CHOP';
    } catch (e) { return null; }
}

// 🟢 THE WAKE ENDPOINT (Trade Origination & Management)
app.post('/api/wake', async (req, res) => {
    const { tenant_id, asset, mode, message, openTrade, candles, indicators, macro_tf, trigger_tf, execution_mode, strategy_id, version, previous_thesis, qty, memoryIds, scan_id, calibrationPriors, modelPrediction, regimeTransition, microstructureChange, archetypeResult, telemetry, suggested_params, forced_risk_close, authorization } = req.body;
    // 🟢 AM62 — GATE HONESTY: a wake MAY carry a distinct forced-risk-close
    // authorization (currently only the TRIPWIRE_HIT wake does). Such a CLOSE is
    // a RISK action taken after the stop already secured capital, so it is
    // exempt from the agent-management gate (agent_open_trade_close). Agent-
    // INITIATED closes on the normal ENTRY re-eval path still honor the toggle.
    const forcedRiskClose = forced_risk_close === true || authorization === 'TRIPWIRE_RISK_CLOSE';
    const wakeStartTime = new Date().toISOString();
    
    // Track Hermes API usage
    await recordUsage(tenant_id, 'HERMES_API_CALL', 1);

    await logAgentActivity(tenant_id, "Agent Cortex", asset, `Awakened. Mode: ${mode}. Initial message: ${message.substring(0, 100)}...`, "AGENT_AWAKENED");
    console.log(`[AGENT CORTEX] Awakened by Sniper. Tenant: ${tenant_id} | Asset: ${asset} | Mode: ${mode}`);
    
    // 🟢 MEMORY FALLBACK: If memoryIds was not supplied by caller (e.g., webhook or manual triggers),
    // query active core memory records for this asset so lessons are always in context and tagged.
    let resolvedMemoryIds = (Array.isArray(memoryIds) && memoryIds.length > 0) ? memoryIds : [];
    if (resolvedMemoryIds.length === 0 && tenant_id && asset) {
        try {
            let shareMemory = true;
            try {
                const { data: memSettings } = await supabase
                    .from('tenant_settings')
                    .select('share_memory')
                    .eq('tenant_id', tenant_id)
                    .single();
                if (memSettings && memSettings.share_memory === false) {
                    shareMemory = false;
                }
            } catch (e) {}

            let memQuery = supabase
                .from('hermes_core_memory')
                .select('id, win_loss, pnl, lesson_learned, working_thesis, regime_at_close, created_at')
                .eq('asset', asset)
                .order('created_at', { ascending: false })
                .limit(5);

            if (!shareMemory) {
                memQuery = memQuery.eq('tenant_id', tenant_id);
            }

            const { data: fallbackMems } = await memQuery;
            if (fallbackMems && fallbackMems.length > 0) {
                resolvedMemoryIds = fallbackMems.map(m => m.id).filter(Boolean);
                console.log(`[AGENT CORTEX] Resolved ${resolvedMemoryIds.length} fallback core memory IDs for ${asset}`);
            }
        } catch (memFallbackErr) {
            console.warn(`[AGENT CORTEX] Failed to fetch fallback core memories: ${memFallbackErr.message}`);
        }
    }

    // 🟢 THESIS INTEGRITY: Check for open trades & determine if we should re-evaluate or block
    let activeOpenTrade = null;
    let isReEvaluation = false;
    let tenantAgentSettings = {};

    // 🟢 AM62 — fetch agent settings UNCONDITIONALLY (not only when a trade is
    // open): agent_open_trade_entry_adjust governs a FRESH ENTRY, where there is
    // no open trade yet, so gating this behind the open-trade check would always
    // read `undefined` (the toggle would be silently ignored).
    try {
        const { data: agentCfg } = await supabase
            .from('tenant_settings')
            .select('agent_open_trade_enabled, agent_open_trade_reverse, agent_open_trade_close, agent_open_trade_adjust_tp_sl, agent_open_trade_tripwire_adjust, agent_open_trade_entry_adjust, agent_taker_fee_rate')
            .eq('tenant_id', tenant_id)
            .single();
        tenantAgentSettings = agentCfg || {};
    } catch (e) { console.warn('[AGENT CORTEX] tenant_settings fetch failed:', e?.message); }

    const { data: existingOpenTrades, error: openTradeError } = await supabase
        .from('trade_logs')
        .select('id, side, entry_price, tp_price, sl_price, qty, strategy_id, reason')
        .eq('tenant_id', tenant_id)
        .eq('symbol', asset)
        .is('exit_price', null);

    if (openTradeError) {
        console.error("[AGENT CORTEX ERROR]: Failed to check for open trades:", openTradeError.message);
        await logAgentActivity(tenant_id, "Agent Cortex", asset, `Error checking for open trades: ${openTradeError.message}`, "ERROR");
    }

    if (existingOpenTrades && existingOpenTrades.length > 0) {
        activeOpenTrade = existingOpenTrades[0];

        if (tenantAgentSettings.agent_open_trade_enabled && mode === "ENTRY") {
            isReEvaluation = true;
            console.log(`[AGENT CORTEX] 🔄 Re-evaluation mode enabled for ${asset} open trade.`);
            await logAgentActivity(tenant_id, "Agent Cortex", asset, `Re-evaluation mode active for existing ${activeOpenTrade.side} position.`, "RE_EVALUATION");
        } else if (mode === "ENTRY") {
            const conflictMessage = `THESIS CONFLICT: Agent Cortex detected an active ${activeOpenTrade.side} position for ${asset} at $${activeOpenTrade.entry_price}. New entry signals or virtual traps will be ignored. Focus on managing the existing position.`;
            await logAgentActivity(tenant_id, "Agent Cortex", asset, conflictMessage, "THESIS_CONFLICT");
            return res.status(200).json({
                status: "Conflict Detected",
                message: conflictMessage,
                action_required: "MANAGE_EXISTING_POSITION",
                open_trade_details: activeOpenTrade
            });
        }
    }
    
    res.status(200).json({ status: "Agent Awakened. Initiating analysis." });

    try {
        const mcpUrl = process.env.MCP_GATEWAY_URL;
        const geminiKey = process.env.GEMINI_API_KEY;

        if (!mcpUrl || !geminiKey) throw new Error("Missing MCP Gateway URL or Gemini API Key.");

        console.log(`[AGENT CORTEX] Pulling X-Ray Telemetry & Native Institutional Intent...`);
        
        // Fetch MCP tool schemas for function-calling
        let toolSchemas = {};
        try {
          const gatewayUrl = process.env.MCP_GATEWAY_URL;
          if (gatewayUrl) {
            // Derive base URL: strip /mcp/execute suffix if present
            const gatewayBase = gatewayUrl.replace(/\/mcp\/execute$/, '');
            const toolsResp = await fetch(`${gatewayBase}/mcp/tools`).catch(() => null);
            if (toolsResp?.ok) {
              const toolsData = await toolsResp.json();
              toolSchemas = toolsData.tools || {};
              console.log(`[AGENT CORTEX] Loaded ${Object.keys(toolSchemas).length} tool schemas from gateway`);
              // 🟢 FIX: Remove execute_order from LLM function-calling tools.
              // Data gathering in the loop, trade execution in post-loop dispatch.
              delete toolSchemas['execute_order'];
            } else {
              console.warn(`[AGENT CORTEX] Tool schema fetch returned ${toolsResp?.status || 'no response'} — tools will not be available to the LLM`);
            }
          }
        } catch (e) {
          console.warn('[AGENT CORTEX] Tool schema fetch failed:', e.message);
        }

        // 🟢 THE UPGRADE: Fetch market state AND daily PnL in parallel
        const [stateResp, pnlResp] = await Promise.all([
            fetch(mcpUrl, {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ tool: 'get_market_state', arguments: { symbol: asset, macro_tf, trigger_tf, tenant_id, scan_id: scan_id || null, trade_id: activeOpenTrade?.id || null } })
            }).catch(() => ({ json: () => ({ error: "Market State offline" }) })),
            fetch(mcpUrl, {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ tool: 'get_daily_pnl', arguments: { tenant_id, execution_mode: execution_mode || (mode === 'ENTRY' ? 'PAPER' : null), scan_id: scan_id || null, trade_id: activeOpenTrade?.id || null } })
            }).catch(() => ({ json: () => ({ result: { total_pnl: 0, mode_pnl: 0, target: 1000, remaining_to_target: 1000 } }) }))
        ]);

        const marketState = await stateResp.json();

        // Fetch tenant's daily profit target for the fallback
        let defaultTarget = 1000;
        try {
            const { data: settings } = await supabase
                .from('tenant_settings')
                .select('daily_roi_target_usd')
                .eq('tenant_id', tenant_id)
                .single();
            if (settings?.daily_roi_target_usd) {
                defaultTarget = parseFloat(settings.daily_roi_target_usd);
            }
        } catch (e) {}

        const dailyPnl = (await pnlResp.json()).result || { total_pnl: 0, target: defaultTarget, remaining_to_target: defaultTarget };

        // 🟢 THE FIX: Fetch candles for chart generation if not provided in request
        if (!candles || !indicators) {
            try {
                const chartResp = await fetch(mcpUrl, {
                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ tool: 'get_chart_data', arguments: { symbol: asset, timeframe: trigger_tf || 'FIVE_MINUTE', count: 50 } })
                }).catch(() => ({ json: () => ({}) }));
                const chartData = await chartResp.json();
                if (chartData?.candles) candles = chartData.candles;
                if (chartData?.indicators) indicators = chartData.indicators;
            } catch (e) {
                console.warn("[AGENT CORTEX] Chart data fetch failed, proceeding without chart image.");
            }
        }

        console.log(`[AGENT CORTEX] Data acquired. Boot LLM inference engine...`);
        const activeModel = await getActiveModel(supabase);

        // 🆕 Build tool declarations from gateway schemas
        // 🟢 AM74 — UI-ACTIONS CAPABILITY NOTE (ONBOARDING ONLY). The agent may
        // propose UI actions (open_matrix / highlight / jump_step) during
        // ONBOARDING conversations only. This is a DESCRIPTION-ONLY capability
        // note: the trade-decision response path must NEVER emit ui_actions, so
        // no emission wiring is added here. The note documents the capability so
        // the model does not invent an unsupported one.
        const UI_ACTIONS_NOTE = ' [UI actions (open_matrix/highlight/jump_step) are ONBOARDING-ONLY and must never be emitted during trade decisions.]';
        const toolDefinitions = Object.entries(toolSchemas).map(([name, def]) => ({
          name,
          description: `${def.description || ''}${def.timeframe ? ` [${def.timeframe.toUpperCase()} TIMEFRAME]` : ''}${def.tier ? ` (Tier ${def.tier})` : ''}${UI_ACTIONS_NOTE}`,
          parameters: {
            type: 'object',
            properties: Object.fromEntries(
              Object.entries(def.parameters || {}).map(([k, v]) => [k, {
                type: 'string',
                description: typeof v === 'string' ? String(v) : String(v)
              }])
            ),
            required: Object.keys(def.parameters || {}).slice(0, 1)
          }
        }));

        // Fetch tenant risk profile for AI context
        let riskContext = '';
        let runningBalance = null;
        try {
            const { data: settings } = await supabase
                .from('tenant_settings')
                .select('account_balance_usd, risk_per_trade_percent, max_position_size_usd, max_leverage, max_daily_loss_usd, max_concurrent_trades')
                .eq('tenant_id', tenant_id)
                .single();

            // Compute running balance from all-time realized PnL for the current mode
            if (settings) {
                const mode = execution_mode || 'PAPER';
                const { data: allTrades } = await supabase
                    .from('trade_logs')
                    .select('pnl')
                    .eq('tenant_id', tenant_id)
                    .eq('execution_mode', mode)
                    .not('pnl', 'is', null);
                const totalRealizedPnl = (allTrades || []).reduce((sum, t) => sum + (parseFloat(t.pnl) || 0), 0);
                runningBalance = (parseFloat(settings.account_balance_usd || 5000) + totalRealizedPnl).toFixed(2);

                riskContext = `\n\n--- RISK PROFILE ---\nAccount Balance: $${runningBalance}\nRisk Per Trade: ${settings.risk_per_trade_percent || 'Not set'}%\nMax Position Size: $${settings.max_position_size_usd || 'Not set'}\nMax Leverage: ${settings.max_leverage || 'Not set'}x\nMax Daily Loss: $${settings.max_daily_loss_usd || 'Not set'}\nMax Concurrent Trades: ${settings.max_concurrent_trades || 'Not set'}`;
            }
        } catch (e) {
            console.warn("[AGENT CORTEX] Could not fetch risk profile:", e.message);
        }
        
        // 🟢 SELF-ADJUSTMENT CONTEXT: Inject current strategy parameters so
        // the AI knows the current values before deciding to UPDATE_PARAMS.
        let currentParamsText = '';
        let stratParams = null; // AG3: hoisted for the veto-open shadow ticket text
        try {
            // 🟢 AM2d — active config only: strategy_config is per-asset and
            // multi-row (is_active toggles); .single() throws on N rows.
            const { data: stratConfigRows } = await supabase
                .from('strategy_config')
                .select('parameters')
                .eq('tenant_id', tenant_id)
                .eq('asset', asset)
                .eq('strategy', strategy_id)
                // AM87: prefer active row, else the inactive parameter-template row of a rotated
                // router candidate (single row per tenant/strategy/asset guaranteed in candidate pool).
                .order('is_active', { ascending: false })
                .limit(1);
            const stratConfig = (Array.isArray(stratConfigRows) && stratConfigRows[0]) || null;
            stratParams = stratConfig?.parameters || null;
            if (stratConfig?.parameters) {
                currentParamsText = `\n\n--- CURRENT STRATEGY PARAMETERS ---\n${JSON.stringify(stratConfig.parameters, null, 2)}\n\nThese are the current values. If you use UPDATE_PARAMS, you only need to include the keys you want to change. Everything else stays as-is.\n`;
            }
        } catch (e) {
            console.warn("[AGENT CORTEX] Could not fetch strategy params:", e.message);
        }
        
        let instructionText = `ALERT: ${message}${currentParamsText}\n\nYOUR PREVIOUS THESIS: ${previous_thesis || "None."}\n\nACTIVE OPEN TRADE: ${openTrade ? JSON.stringify(openTrade) : "None"}\n\n`;
        
        // 🟢 RE-EVALUATION MODE: Inject enriched open trade management context
        if (isReEvaluation && activeOpenTrade) {
            // Calculate unrealized PnL from market state
            const currentPrice = marketState?.result?.current_price || marketState?.result?.price || (candles && candles.length > 0 ? candles[candles.length - 1].close : 0);
            const { multiplier } = getAssetMetrics(asset);
            const tradeQty = parseFloat(activeOpenTrade.qty) || parseFloat(qty) || 1;
            const entryPrice = parseFloat(activeOpenTrade.entry_price) || 0;
            const currentVal = currentPrice * tradeQty * multiplier;
            const entryVal = entryPrice * tradeQty * multiplier;
            const unrealizedPnl = activeOpenTrade.side === 'BUY' ? currentVal - entryVal : entryVal - currentVal;
            
            const feeRate = parseFloat(tenantAgentSettings.agent_taker_fee_rate) || 0.0008;
            const { text: costBlock, roundTripCost } = buildContractCostBlock(asset, tradeQty, currentPrice, feeRate);
            
            let allowedActions = ['"HOLD"'];
            if (tenantAgentSettings.agent_open_trade_close) allowedActions.push('"CLOSE"');
            if (tenantAgentSettings.agent_open_trade_reverse) allowedActions.push('"REVERSE"');
            if (tenantAgentSettings.agent_open_trade_adjust_tp_sl) allowedActions.push('"ADJUST_TP_SL"');
            if (tenantAgentSettings.agent_open_trade_tripwire_adjust) allowedActions.push('"UPDATE_TRIPWIRE"');
            
            instructionText += `
--- ACTIVE TRADE RE-EVALUATION MODE ---
You have an ACTIVE ${activeOpenTrade.side} position for ${asset}.

📊 CURRENT POSITION STATE:
- Entry Price: $${entryPrice}
- Current Price: ~$${currentPrice}
- Unrealized PnL: $${unrealizedPnl.toFixed(2)}
- Current TP: ${activeOpenTrade.tp_price ? '$' + activeOpenTrade.tp_price : 'Not set'}
- Current SL: ${activeOpenTrade.sl_price ? '$' + activeOpenTrade.sl_price : 'Not set'}

You MAY NOT open a new position in the same direction. Instead, choose ONE action from:
${allowedActions.join(', ')}

Action Details:
1. "HOLD" — Update your working thesis. Let the existing trade play out.
2. "CLOSE" — Close the position now. Capital preservation is valid.
3. "REVERSE" — Close current AND open opposite position.*
4. "ADJUST_TP_SL" — Provide new_tp_price and/or new_sl_price via the execute_order tool. The system will cancel old brackets and place new ones.
5. "UPDATE_TRIPWIRE" — Update the strategy's tripwire_percent and/or trail_step_percent directly in the strategy config DB. Sniper picks up changes on next sweep cycle.
6. "UPDATE_PARAMS" — Permanently update strategy parameters (SL distance, cooldown, TP targets) when 3+ same-pattern losses are confirmed by core memory. Use only for persistent structural issues.

*For REVERSE: system will wait 2s for bracket clearing between close and open.
*For UPDATE_TRIPWIRE: writes to strategy_config.parameters JSONB — takes effect immediately on next sweep.*

${costBlock}

CRITICAL: Factor the estimated $${roundTripCost.toFixed(4)} round-trip fee cost into your R:R. If your TP target doesn't meaningfully exceed fees + risk distance, CLOSE or HOLD are safer.

Output ONLY raw JSON. Include working_thesis explaining your market data analysis.
`;
        } else if (activeOpenTrade) {
            instructionText += `⚠️ CRITICAL: There is already an ACTIVE ${activeOpenTrade.side} trade open for ${asset} at $${activeOpenTrade.entry_price} (ID: ${activeOpenTrade.id}). You MUST NOT approve any new entry signals for ${asset}. Only manage the existing position — output HOLD, CLOSE, or adjust TP/SL if needed.\n\n`;
        }
        
        if (message.includes('CORE MEMORY (Past Lessons') && message.includes('Score:')) {
            instructionText += `\n\n--- SCORING CONTEXT ---\nThe 3 memories above are scored by an additive model: recency (0-100), PnL impact capped at $500 (0-100), thesis direction similarity (0-50), regime match (0 or 100), thesis accuracy (+40 correct / -15 wrong), loss bonus (+25 for losses), LIVE weight (+50), and own-tenant dominance (your memories get +50). The highest-score memory is the most relevant lesson for this exact moment. Use it as your primary reference when forming your thesis. Your own lessons dominate the rankings — cross-tenant lessons must be significantly more relevant to outrank them.\n\n`;
        }

        // 🟢 PUSH AM61 — REPETITION-AWARE INJECTION. After the top-3 recall, count
        // lessons carrying the SAME mistake tag(s) within 14d and inject a
        // REPEATED-MISTAKE block. Also run the STREAK GUARD on the last closed
        // trades for this asset+regime. Both are CONTEXT ONLY — the agent still
        // decides (AM8 doctrine held); we raise the approval bar, never block.
        try {
            const currentRegime = deriveRegime(marketState) || null;

            // shareMemory is block-scoped to the fallback resolver above — re-read
            // it here so the same-tag query honors the tenant's memory-sharing pref.
            let shareMemory = true;
            try {
                const { data: memSettings } = await supabase
                    .from('tenant_settings')
                    .select('share_memory')
                    .eq('tenant_id', tenant_id)
                    .single();
                if (memSettings && memSettings.share_memory === false) shareMemory = false;
            } catch (e) { /* default shared */ }

            // (a) Fetch the recalled rows' tags (brain only receives IDs).
            let recalledRows = [];
            if (resolvedMemoryIds.length > 0) {
                const { data: rows } = await supabase
                    .from('hermes_core_memory')
                    .select('id, tags, win_loss, pnl, created_at, asset')
                    .in('id', resolvedMemoryIds);
                recalledRows = rows || [];
            }

            // (b) Same-tag lessons within the window (asset-scoped, tenant-aware).
            const tagSet = new Set();
            for (const r of recalledRows) {
                for (const t of normalizeTags(r.tags)) {
                    if (t !== DESCRIPTIVE_ONLY_TAG) tagSet.add(t);
                }
            }
            let sameTagLessons = [];
            if (tagSet.size > 0) {
                const cutoff = new Date(Date.now() - REPEAT_WINDOW_DAYS * 86400000).toISOString();
                let tq = supabase
                    .from('hermes_core_memory')
                    .select('id, tags, win_loss, pnl, created_at, asset')
                    .eq('asset', asset)
                    .gte('created_at', cutoff)
                    .limit(50);
                if (!shareMemory) tq = tq.eq('tenant_id', tenant_id);
                const { data: tagRows } = await tq;
                sameTagLessons = (tagRows || []).filter(r =>
                    normalizeTags(r.tags).some(t => tagSet.has(t))
                );
            }
            const repeatBlock = buildRepeatedMistakeBlock(sameTagLessons, Date.now());
            if (repeatBlock) {
                instructionText += repeatBlock.text + '\n';
                await logAgentActivity(tenant_id, "Agent Cortex", asset, `AM61 repeated-mistake alert: ${repeatBlock.matches.map(m => `${m.tag}x${m.count}`).join(', ')}`, "REPEATED_MISTAKE");
            }

            // (c) STREAK GUARD — last N closed trades for asset+regime.
            let sq = supabase
                .from('trade_logs')
                .select('symbol, pnl, exit_time, regime_at_entry, regime_at_close, strategy_id')
                .eq('tenant_id', tenant_id)
                .eq('symbol', asset)
                .not('exit_price', 'is', null)
                .order('exit_time', { ascending: false })
                .limit(10);
            if (currentRegime) sq = sq.eq('regime_at_entry', currentRegime);
            const { data: recentClosed } = await sq;
            const streakBlock = buildStreakBlock(recentClosed || []);
            if (streakBlock) {
                instructionText += streakBlock.text + '\n';
                await logAgentActivity(tenant_id, "Agent Cortex", asset, `AM61 streak guard: ${streakBlock.streak} consecutive losses`, "STREAK_GUARD");
            }
        } catch (am61Err) {
            console.warn('[AM61] repetition injection failed (non-fatal):', am61Err.message);
        }
        
        // Also inject contract cost analysis for ANY entry evaluation (new trades too)
        if (!isReEvaluation && qty && !activeOpenTrade) {
            const feeRate = parseFloat(tenantAgentSettings.agent_taker_fee_rate) || 0.0008;
            const costBlock = buildContractCostBlock(asset, parseFloat(qty), 0, feeRate);
            instructionText += `\n--- CONTRACT COST NOTE ---\nConfigured taker fee rate: ${(feeRate * 100).toFixed(3)}%. Factor estimated fees into R:R calculations.\n\n`;
        }
        
        // 🟢 DAILY PNL: Inject bankroll awareness data (mode-specific only — no cross-mode leakage)
        const modeLabel = execution_mode || 'PAPER';
        const displayPnl = dailyPnl.mode_pnl ?? (execution_mode === 'LIVE' ? dailyPnl.live_pnl : dailyPnl.paper_pnl);
        instructionText += `--- CURRENT DAILY PNL (${modeLabel}) ---\nPnL: $${displayPnl?.toFixed(2) || '0.00'} | Target: $${dailyPnl.target || 1000} | Remaining: $${dailyPnl.remaining_to_target || 1000}\n\n`;
        
        // 🟢 RISK PROFILE: Inject tenant risk boundaries
        instructionText += riskContext + '\n\n';

        // 🆕 TIMEFRAME AWARENESS
        instructionText += `
<TIMEFRAME_AWARENESS>
Your MACRO_TIMEFRAME is: ${macro_tf || 'ONE_HOUR'}
Your TRIGGER_TIMEFRAME is: ${trigger_tf || 'FIVE_MINUTE'}

When calling tools:
- Tier 1-3 (OI, funding, ETF flows, exchange reserves, options, macro sentiment): Use the MACRO_TIMEFRAME interval
- Tier 4-5 (CVD, taker ratio, orderbook depth, liquidation heatmap): Use the TRIGGER_TIMEFRAME interval

Pass the appropriate interval parameter with every call. The gateway timestamp will be used as-is.
</TIMEFRAME_AWARENESS>

`;

        // 🟢 BRACKET GUIDANCE (Phase 0.13.3): TF-aware structural anchor.
        // The anchor data already exists in every snapshot (volatility_atr.Trigger) —
        // this block makes it actionable instead of emergent.
        const triggerAtr = marketState?.volatility_atr?.Trigger
            || marketState?.result?.volatility_atr?.Trigger;
        instructionText += `--- BRACKET GUIDANCE ---
Your TRIGGER_TIMEFRAME is ${trigger_tf || 'FIVE_MINUTE'}. Typical ATR at this timeframe: ${triggerAtr || 'see volatility_atr.Trigger in market state'}.
Structural guidance: SL ≈ 2-3x ATR(trigger), TP ≈ 4-6x ATR(trigger).
Smaller TF = tighter structural stops. Larger TF = wider noise buffer.
When Microstructure Archetype stats are available (optimal_tp_atr / optimal_sl_atr), prefer those calibrated values over these defaults.

`;

        // 🟢 PUSH AM53b — REGIME MAP (governing exit geometry). Emitted ONLY when the
        // sniper resolved a regime for this entry (regime_selected present). Strategies
        // without a regime map produce a byte-identical prompt (block skipped entirely).
        // Primary source: telemetry.regime_exit_geometry (one coherent object). Fallback
        // for old in-flight decisions during deploy: regime_params_applied +
        // resolved_exit_params. The brain must IMPLEMENT the mapped percentages as
        // tp_price/sl_price, or state a REGIME OVERRIDE with a reason.
        const regimeGeom = telemetry?.regime_exit_geometry || null;
        const regimeSelected = regimeGeom?.regime_selected ?? telemetry?.regime_selected ?? null;
        if (regimeSelected) {
            const geom = regimeGeom || {
                regime_selected: regimeSelected,
                tp_percent: telemetry?.regime_params_applied?.tp_percent ?? null,
                sl_percent: telemetry?.regime_params_applied?.sl_percent ?? null,
                tripwire_percent: telemetry?.resolved_exit_params?.tripwire_percent ?? null,
                trail_step_percent: telemetry?.resolved_exit_params?.trail_step_percent ?? null,
                trail_activation_percent: telemetry?.resolved_exit_params?.trail_activation_percent ?? null,
                source: (telemetry?.regime_params_applied && Object.keys(telemetry.regime_params_applied).length > 0) ? 'map' : 'base'
            };
            const fmtPct = (v) => (v != null ? `${(parseFloat(v) * 100).toFixed(2)}%` : '—');
            const entryPx = marketState?.result?.current_price
                || marketState?.current_price
                || (candles && candles.length > 0 ? candles[candles.length - 1].close : null);
            const entryPxStr = entryPx != null ? `$${entryPx}` : 'the signal entry price';
            const srcNote = geom.source === 'map'
                ? 'from the strategy\'s regime map (governing)'
                : 'BASE fallback — the map had no entry for this regime';
            instructionText += `--- REGIME MAP (governing exit geometry) ---
Regime selected: ${regimeSelected} (${srcNote})
Mapped exits: TP ${fmtPct(geom.tp_percent)} | SL ${fmtPct(geom.sl_percent)} | tripwire ${fmtPct(geom.tripwire_percent)} | trail step ${fmtPct(geom.trail_step_percent)} | trail activation ${fmtPct(geom.trail_activation_percent)}
These percentages are the GOVERNING exit geometry for this entry. Your tp_price/sl_price MUST implement them, converted to price from the signal entry price (${entryPxStr}):
  LONG:  tp_price = entry × (1 + tp_percent)   |  sl_price = entry × (1 − sl_percent)
  SHORT: tp_price = entry × (1 − tp_percent)   |  sl_price = entry × (1 + sl_percent)
You retain override authority as risk manager: if live context (cascade, funding shock, liquidity gap) demands different prices, you may override — but the override MUST be stated in your reasoning as 'REGIME OVERRIDE: <why>' so it lands in the audit trail.

`;
        }

        // AM92c — dual-regime reconciliation for router-selected wakes (struct_v1 CHOP vs canon TREND/DIST).
        const rRouter = telemetry?.strategy_router || null;
        if (rRouter && (rRouter.outcome === 'ROUTED' || rRouter.outcome === 'ROUTER_WINNER_HOLD') && rRouter.router_regime) {
            const rLabel = rRouter.labeler_version || 'struct_v1';
            const rStrat = rRouter.selected_strategy || rRouter.candidate_key || strategy_id;
            instructionText += `--- ROUTER LABEL CONTEXT (dual labels by design, not missing data) ---
Router candidate ${rStrat} was selected on ${rLabel} regime '${rRouter.router_regime}' (its backtest seeds and live evidence cohort are bucketed by this structural label).
Macro canon regime for flow/structure context is '${marketState?.result?.regime || marketState?.result?.macro_regime_oracle || regimeSelected || 'unavailable'}'. Both labels are intentionally from different classifiers. Base TP/SL above are the group's standard exits when no regime map is configured — they are the intended governing geometry, not a data fault.

`;
        }

        // ═══════════════ NEXUS INTELLIGENCE BLOCKS (Phase D) ═══════════════
        const currentRegimeCtx = marketState?.result?.regime
            || marketState?.result?.macro_regime_oracle
            || (marketState?.result ? deriveRegime(marketState) : null)
            || null;

        // ── L1/L2: EMPIRICAL PRIORS ──
        if (calibrationPriors?.available) {
            const p = calibrationPriors;
            const pick = (ownVal, globalVal) => {
                if (ownVal !== undefined && ownVal !== null) return { v: ownVal, scope: '' };
                if (globalVal !== undefined && globalVal !== null) return { v: globalVal, scope: ' (all users)' };
                return null;
            };
            let priorBlock = `\n--- EMPIRICAL PRIORS (Track Record) ---`;
            const wr = pick(p.own?.regimeWR?.[currentRegimeCtx], p.global?.regimeWR?.[currentRegimeCtx]);
            if (wr) {
                const pnl = pick(p.own?.regimeAvgPnl?.[currentRegimeCtx], p.global?.regimeAvgPnl?.[currentRegimeCtx]);
                const wrPct = (wr.v * 100).toFixed(0);
                const ownOrGlobal = wr.scope === '' ? 'Your' : 'All-users';
                priorBlock += `\n${ownOrGlobal} WR in ${currentRegimeCtx || 'current regime'}: ${wrPct}%${pnl ? ` | avg pnl $${(pnl.v).toFixed(0)}` : ''}${wr.scope}`;
            }
            const assetW = pick(p.own?.assetWR?.[asset], p.global?.assetWR?.[asset]);
            if (assetW) priorBlock += `\n${assetW.scope === '' ? 'Your' : 'All-users'} WR on ${asset}: ${(assetW.v * 100).toFixed(0)}%`;
            const bias = pick(p.own?.convictionBias?.[currentRegimeCtx], p.global?.convictionBias?.[currentRegimeCtx]);
            if (bias) priorBlock += `\nConviction in ${currentRegimeCtx || 'this regime'} typically runs ${Math.abs(bias.v)}pts ${bias.v > 0 ? 'hot (overconfident)' : 'cold (underconfident)'} — adjust your conviction_score accordingly`;
            const minConv = pick(p.own?.calibratedMinConviction, p.global?.calibratedMinConviction);
            if (minConv) priorBlock += `\nCalibrated minimum conviction for this regime: ${minConv.v}`;
            const samples = pick(p.own?.sampleCount, p.global?.sampleCount);
            if (samples) priorBlock += `\n(Based on ${samples.v} closed trades${samples.scope})`;
            instructionText += priorBlock + '\n';
        }

        // ── L3: PREDICTIVE MODEL ──
        if (modelPrediction?.available) {
            const mp = modelPrediction;
            const scopeLabel = mp.scope === 'global' ? ` (trained on all users' ${mp.sampleCount} trades, anonymized)` : ` (trained on your ${mp.sampleCount} trades)`;
            let modelBlock = `\n--- PREDICTIVE MODEL OUTPUT ---`;
            modelBlock += `\nTrained model for ${asset}/${currentRegimeCtx || 'this regime'}${scopeLabel}`;
            if (mp.modelAccuracy) modelBlock += `\nModel accuracy: ${(mp.modelAccuracy * 100).toFixed(0)}%`;
            modelBlock += `\nWIN PROBABILITY: ${(mp.winProbability * 100).toFixed(0)}% | Expected PnL: $${mp.expectedPnl?.toFixed(0) ?? '?'}`;
            if (mp.confidenceInterval) modelBlock += `\n95% CI: [$${mp.confidenceInterval[0]}, $${mp.confidenceInterval[1]}]`;
            if (mp.topFeatures?.length > 0) {
                modelBlock += `\nTop predictors (importance | current value):`;
                for (const f of mp.topFeatures) {
                    const cur = f.currentValue !== null && f.currentValue !== undefined ? Number(f.currentValue).toLocaleString() : '?';
                    modelBlock += `\n  ${f.name}: ${(f.importance * 100).toFixed(0)}% | now: ${cur}`;
                }
            }
            modelBlock += `\nCompare your conviction against these independent odds — a large gap means re-examine your thesis.\n`;
            instructionText += modelBlock;
        }

        // ── AM7 LAYER 3: SUGGESTED PARAMS PRIOR ──
        // The trainer's per-bucket top params profile (Layer 2), delivered at
        // wake so the agent WEIGHS it exactly like signal priors when it sets
        // tp/sl/tripwire/trail. It is a prior, not a mandate — the agent may
        // override with its own levels (the shadow ledger grades the diff).
        // 🟢 AM32 — THREE PRIORS merged into ONE coherent economics message:
        // win_prob (Head 1 classifier) + expected_pnl_$ per $1k (Head 2
        // expectancy regression, variance-penalized) + suggested geometry
        // (combined-EV pick). "Evidence, not commands" framing intact — the
        // agent keeps override authority; param_source split still measures it.
        if (suggested_params?.summary) {
            const sp = suggested_params;
            let spBlock = `\n--- SUGGESTED PARAMETERS (trained prior — evidence, not commands) ---`;
            spBlock += `\n${sp.summary}`;
            if (sp.win_rate != null) spBlock += `\nWin rate at these levels: ${(sp.win_rate * 100).toFixed(0)}% (n = ${sp.n ?? '?'})`;
            if (sp.win_prob != null) spBlock += `\nModel win probability (Head 1): ${(sp.win_prob * 100).toFixed(0)}%`;
            if (sp.expected_pnl_per_1k != null) spBlock += `\nExpected PnL (Head 2, variance-penalized): $${Number(sp.expected_pnl_per_1k).toFixed(2)} per $1k notional`;
            if (sp.ev_per_1k != null) spBlock += `\nCombined EV: $${Number(sp.ev_per_1k).toFixed(2)} per $1k = p_win × avg_win_$ − p_loss × avg_loss_$`;
            spBlock += `\nWeigh this like any other prior: if your thesis demands different levels, adjust — but a large deviation from a high-n profile should be justified in your working_thesis.`;
            instructionText += spBlock + '\n';
        }

        // ── L4: REGIME TRANSITION RISK ──
        if (regimeTransition?.available) {
            const rt = regimeTransition;
            let transitBlock = `\n--- REGIME TRANSITION RISK (all users, this asset) ---`;
            transitBlock += `\nCurrent regime: ${rt.currentRegime || 'UNKNOWN'}${rt.persistenceMinutes !== null ? ` (persistent for ${rt.persistenceMinutes} min)` : ''}`;
            if (rt.avgDuration) transitBlock += `\nAvg duration in ${rt.currentRegime}: ${rt.avgDuration.toFixed(1)}h`;
            if (rt.transitions?.length > 0) {
                transitBlock += `\nTransition probabilities (next regime move):`;
                for (const tr of rt.transitions) {
                    transitBlock += `\n  → ${tr.toRegime}: ${(tr.probability * 100).toFixed(0)}%${tr.avgCvdAtTransition !== null ? ` (avg CVD at flip: ${Number(tr.avgCvdAtTransition).toLocaleString()})` : ''}`;
                }
            }
            const li = rt.leadingIndicators || {};
            if (li.cvd_absolute_90th_percentile) {
                transitBlock += `\nLeading indicators before past flips: |CVD| above ${Number(li.cvd_absolute_90th_percentile).toLocaleString()} in 90% of cases`;
            }
            if (rt.breakoutStats?.direction) {
                const d = rt.breakoutStats.direction;
                transitBlock += `\nCHOP→TREND breakout direction historically: BUY ${(d.BUY * 100).toFixed(0)}% / SELL ${(d.SELL * 100).toFixed(0)}%`;
            }
            instructionText += transitBlock + '\n';
        }

        // ── L5a: MICROSTRUCTURE CHANGE ──
        if (microstructureChange?.available) {
            const mc = microstructureChange;
            let microBlock = `\n--- MICROSTRUCTURE CHANGE DETECTION ---`;
            if (mc.divergence?.detected) {
                microBlock += `\n⚠ CVD DIVERGENCE: ${mc.divergence.description}`;
                microBlock += `\n  Strength: ${mc.divergence.strength}/100 (${mc.divergence.type})`;
            } else {
                microBlock += `\n✓ CVD convergence — price and volume direction aligned`;
            }
            if (mc.absorption) {
                microBlock += `\nOrder book absorption: ${mc.absorption.rate} — ${mc.absorption.description}`;
            }
            if (mc.volatility) {
                microBlock += `\nVolatility: ${mc.volatility.state}${mc.volatility.atrChangePercent !== null && mc.volatility.atrChangePercent !== undefined ? ` (tick-range ${mc.volatility.atrChangePercent > 0 ? '+' : ''}${mc.volatility.atrChangePercent}%)` : ''}`;
            }
            instructionText += microBlock + '\n';
        }

        // ── L5b: ARCHETYPE ──
        if (archetypeResult?.archetype) {
            const ar = archetypeResult;
            let archBlock = `\n--- MICROSTRUCTURE ARCHETYPE ---`;
            archBlock += `\nIdentified: ${ar.archetype.replace(/_/g, ' ')}`;
            if (ar.archetypeStats) {
                const s = ar.archetypeStats;
                const scopeTag = ar.scope === 'tenant' ? '' : ' (all users)';
                archBlock += `\nWR: ${s.winRate !== null && s.winRate !== undefined ? (s.winRate * 100).toFixed(0) + '%' : '?'} | Avg PnL: $${s.avgPnl?.toFixed(0) ?? '?'}${scopeTag}`;
                if (s.optimalTpAtr) archBlock += `\nOptimal TP: ${Number(s.optimalTpAtr).toFixed(1)}x ATR`;
                if (s.optimalSlAtr) archBlock += `\nOptimal SL: ${Number(s.optimalSlAtr).toFixed(1)}x ATR`;
                if (s.optimalTripwirePercent) archBlock += `\nOptimal tripwire: ${(s.optimalTripwirePercent * 100).toFixed(2)}%`;
                if (s.avgHoldTimeMinutes) archBlock += `\nAvg hold time: ${Math.round(s.avgHoldTimeMinutes / 60)}h`;
                archBlock += `\n(Based on ${s.sampleCount} prior trades in this exact archetype)`;
                if (s.optimalTpAtr && s.optimalSlAtr) {
                    archBlock += `\nPREFER these calibrated TP/SL over the bracket defaults above.`;
                }
            }
            instructionText += archBlock + '\n';
        }
        // ═══════════════ END NEXUS BLOCKS ═══════════════

        instructionText += `--- LIVE MULTI-TF MARKET STATE ---\n${JSON.stringify(marketState, null, 2)}\n\n`;
        
        // 🟢 THE UPGRADE: Guiding Hermes to the native Intent Data
        if (mode === "TRIPWIRE_HIT") {
            instructionText += `THE HARVEST PROTOCOL IS ACTIVE. You are currently in profit and your Stop Loss is secured at Break-Even. Analyze the CVD, Level 2 Intent, and the Native Open Interest/Funding Rates in the derivatives_premium block. If the momentum is explosive and the runway is clear, output action "HOLD". If OI is dropping, absorption is failing, or funding is extremely skewed against you, output action "CLOSE" to harvest the profit immediately. Output ONLY raw, valid JSON.`;
        } else {
            instructionText += `Analyze the CVD, Level 2 Intent, and the Native Open Interest/Funding Rates in the derivatives_premium block. Do not let micro 5M absorption trick you. CRITICAL: If you already have an ACTIVE OPEN TRADE that matches the signal direction, output action "HOLD" to let it run and prevent double entries. Update your working thesis. Determine if you APPROVE, REVERSE, VETO, HOLD, CLOSE, or set a VIRTUAL_TRAP. Also review the CORE MEMORY block above. You MUST output sl_percent, tp_percent, tripwire_percent, and trail_step_percent values that match YOUR WORKING THESIS — the structured fields must match the analysis in your working_thesis text. Do not use strategy defaults; use what the market conditions demand.${tenantAgentSettings.agent_open_trade_entry_adjust ? ` ENTRY PARAMETER ADJUSTMENT IS ON: if the geometry that fits THIS bucket (model win rate, ATR, order-book walls, your own fee/accountant math) differs from the saved config, output action "APPROVE_WITH_PARAMS" instead of "APPROVE" and put your proposed tp_percent / sl_percent / tripwire_percent / trail_step_percent in the same JSON fields. Proposals are clamped to bounds and applied to THIS entry only — the saved config is NOT changed. Use "APPROVE" when the config geometry already fits.` : ''} The system will update the strategy config and notify Discord. TRIPWIRE arms BE at entry±0.1% once; TRAIL_STEP is the standing stop after that. Wick-outs after arming are trail_step or BE-buffer sizing problems. If trainer priors are present, state in one sentence whether you follow or override them and the dollar reason. Your geometry is replayed and graded either way. Output ONLY raw, valid JSON.

DECISION LANE (PUSH AM8): This evaluation is a STRATEGY SIGNAL (Lane A) — the
math fired, the signal IS the alpha. You are the RISK MANAGER, not a second
strategy. Validate EXECUTION only: spread/slippage, liquidity at level, max-pain
pin (VETO if within 1%), cascade/cluster directly in path, position conflicts,
risk rails (daily loss, correlation, 2+ losses same asset). TIER 1 + TIER 3
(macro tide, OI energy, funding) are CONVICTION CONTEXT ONLY — they adjust your
conviction_score and reported size, they can NOT veto a strategy signal.
"Tier 3 energy dead" is context, not a refusal — "VETO: Tier 3" is NOT a valid
veto here. READ cg_quadrant in telemetry instead of re-deriving OI deltas from
raw series. Full tier-stack vetoes apply only to discretionary (agent-initiated)
calls. Prior-veto citations may only be cited alongside their SHADOW GRADES
(SAVED vs MISSED) — a veto streak without graded evidence is not a precedent.

VIRTUAL_TRAP GEOMETRY RULES: A trap order is a position — size its risk like one.
trap_sl_price must sit 2-3x ATR(trigger_tf) away from trap_price, and trap_tp_price
4-6x ATR(trigger_tf) from trap_price. Use the ATR.Trigger value already present in
the telemetry block for the computation. A stop closer than 1x ATR(trigger_tf) to
trap_price is NOISE, not risk — it will be scraped by routine bar wicks and is
forbidden. Anchor both levels to trap_price assuming the fill can slip a few ticks
past it. If your edge requires a tighter stop than 1x ATR to be profitable, the
trap is not worth placing — output VETO instead.

HOLD SEMANTICS: HOLD is valid ONLY when open_position shows an actual filled
position (a side @ price, not a TRAP). An armed ghost order needs no HOLD — it
persists until its TTL or your exit/cancel conditions. With no open position:
if you want the trap to remain armed, output VETO and say so in the thesis; if
you want to move it, output a new VIRTUAL_TRAP with the new levels. Never
output HOLD for an unfilled trap.`;
        }

        console.log(`[AGENT CORTEX] Starting function-calling loop with ${toolDefinitions.length} tools available`);
        // 🆕 AGENTIC FUNCTION-CALLING LOOP
        let maxToolCalls = 15;
        let toolCallCount = 0;
        let accumulatedMessages = [];
        let finalDecisionText = null;

        const llmCall = async (messages) => {
            let url, headers, body;

            if (activeModel.provider === 'openrouter') {
                const baseUrl = process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1';
                url = `${baseUrl}/chat/completions`;
                headers = {
                    'Authorization': `Bearer ${activeModel.apiKey}`,
                    'Content-Type': 'application/json'
                };
                body = {
                    model: activeModel.model,
                    messages: [
                        { role: 'system', content: skillMemory },
                        ...messages
                    ],
                    tools: toolDefinitions.map(d => ({ type: 'function', function: d })),
                    tool_choice: 'auto'
                };
            } else {
                url = `https://generativelanguage.googleapis.com/v1beta/models/${activeModel.model}:generateContent?key=${activeModel.apiKey || geminiKey}`;
                headers = { 'Content-Type': 'application/json' };
                body = {
                    systemInstruction: { parts: [{ text: skillMemory + '\n\nYou have access to tools listed below. Call them when needed to inform your thesis. When you have enough information, output your final decision as a JSON object with action, working_thesis, and all trade parameters.' }] },
                    contents: messages.map(m => ({
                        role: m.role === 'tool' || m.role === 'function' ? 'function' : m.role,
                        parts: m.role === 'function'
                            ? [{ functionResponse: { name: m.name, response: { content: m.content } } }]
                            : (m.tool_calls ? [{ text: '' }] : [{ text: m.content || '' }])
                    })),
                    tools: [{ functionDeclarations: toolDefinitions.map(d => ({ ...d, parameters: { ...d.parameters, type: 'object' } })) }],
                };
            }

            const resp = await fetch(url, {
                method: 'POST',
                headers,
                body: JSON.stringify(body)
            });

            if (!resp.ok) throw new Error(`AI API Error (${activeModel.provider}): ${await resp.text()}`);
            const data = await resp.json();

            if (activeModel.provider === 'openrouter') {
                const msg = data.choices?.[0]?.message;
                if (msg?.tool_calls?.length > 0) {
                    return { type: 'tool_calls', tool_calls: msg.tool_calls };
                }
                return { type: 'text', content: msg?.content || '' };
            } else {
                const candidate = data.candidates?.[0];
                const part = candidate?.content?.parts?.[0];
                if (part?.functionCall) {
                    return {
                        type: 'tool_calls',
                        tool_calls: [{
                            id: part.functionCall.name,
                            function: {
                                name: part.functionCall.name,
                                arguments: JSON.stringify(part.functionCall.args || {})
                            }
                        }]
                    };
                }
                return { type: 'text', content: part?.text || '' };
            }
        };

        accumulatedMessages.push({ role: 'user', content: instructionText });

        while (toolCallCount < maxToolCalls) {
            const result = await llmCall(accumulatedMessages);

            if (result.type === 'text') {
                finalDecisionText = result.content;
                break;
            }

            if (result.type === 'tool_calls') {
                console.log(`[AGENT CORTEX] LLM called ${result.tool_calls.length} tool(s): ${result.tool_calls.map(tc => tc.function?.name || tc.id).join(', ')}`);
                for (const tc of result.tool_calls) {
                    const fnName = tc.function?.name || tc.id || '';

                    let fnArgs = {};
                    try { fnArgs = JSON.parse(tc.function?.arguments || '{}'); } catch(e) {}

                    fnArgs.tenant_id = tenant_id;
                    fnArgs.trade_id = activeOpenTrade?.id || null;
                    fnArgs.scan_id = scan_id || null;

                    try {
                        const gatewayResult = await gatewayFetch(fnName, fnArgs);
                        const resultStr = typeof gatewayResult === 'string' ? gatewayResult : JSON.stringify(gatewayResult);
                        
                        if (activeModel.provider === 'openrouter') {
                            accumulatedMessages.push({
                                role: 'assistant',
                                content: null,
                                tool_calls: [{ id: tc.id, type: 'function', function: { name: fnName, arguments: JSON.stringify(fnArgs) } }]
                            });
                            accumulatedMessages.push({
                                role: 'tool',
                                tool_call_id: tc.id,
                                content: resultStr.substring(0, 2000)
                            });
                        } else {
                            accumulatedMessages.push({
                                role: 'function',
                                name: fnName,
                                content: resultStr.substring(0, 2000)
                            });
                        }
                    } catch (e) {
                        const errStr = `Error: ${e.message}`;
                        if (activeModel.provider === 'openrouter') {
                            accumulatedMessages.push({
                                role: 'tool',
                                tool_call_id: tc.id,
                                content: errStr
                            });
                        } else {
                            accumulatedMessages.push({ role: 'function', name: fnName, content: errStr });
                        }
                    }
                    toolCallCount++;
                }
                console.log(`[AGENT CORTEX] Tool call round ${toolCallCount}/${maxToolCalls} complete`);
            }
        }

        console.log(`[AGENT CORTEX] Function-calling loop complete after ${toolCallCount} tool calls. Extracting final decision.`);
        if (!finalDecisionText) {
            throw new Error('Agent did not produce a final decision within the tool call limit.');
        }

        let rawText = finalDecisionText;
        const firstBrace = rawText.indexOf('{');
        const lastBrace = rawText.lastIndexOf('}');
        
        if (firstBrace !== -1 && lastBrace !== -1) {
            rawText = rawText.substring(firstBrace, lastBrace + 1);
        } else {
            throw new Error("No valid JSON object found in agent response.");
        }
        
        const decisionJson = JSON.parse(rawText);

        console.log(`[AGENT CORTEX] Decision Matrix:`, decisionJson.action || "APPROVE_EXECUTION");
        console.log(`[AGENT RATIONALE]:`, decisionJson.working_thesis || "Executing protocol.");

        // 🟢 THE FIX: Log the reasoning to the persistent audit trail for the UI
        await logAgentActivity(tenant_id, "Agent Cortex", asset, `Analysis Complete. Action: ${decisionJson.action}. Rationale: ${decisionJson.working_thesis}`, "AGENT_DECISION");

        if (decisionJson.working_thesis) {
            const updatePayload = { active_thesis: decisionJson.working_thesis };
            
            if (decisionJson.action === "VIRTUAL_TRAP" && decisionJson.trap_price && decisionJson.side) {
                updatePayload.trap_side = decisionJson.side;
                updatePayload.trap_price = decisionJson.trap_price;
                updatePayload.trap_tp_price = decisionJson.trap_tp_price || decisionJson.tp_price; 
                updatePayload.trap_sl_price = decisionJson.trap_sl_price || decisionJson.sl_price;
                updatePayload.trap_expires_at = new Date(Date.now() + 3600000).toISOString(); 
                console.log(`[AGENT CORTEX] 👻 GHOST ORDER SET: ${decisionJson.side} at $${decisionJson.trap_price} | TP: $${updatePayload.trap_tp_price} | SL: $${updatePayload.trap_sl_price}`);
            }

            // 🟢 CORE MEMORY PARAMETER LEARNING: APPROVE/VETO/HOLD can adjust
            // tripwire_percent / trail_step_percent / sl_percent / tp_percent from past lessons even when
            // no trade is open. Lessons from closed trades apply to future entries.
            // IMPORTANT: Must merge with existing params — never replace the entire
            // parameters JSONB object or ALL other params (qty, leverage, ema, etc.)
            // get deleted.
            // Hoisted so both the params-merge block and the config-write try below
            // (and the dispatch block) can read the resolved config row.
            let configIdRow = null;
            if (decisionJson.action === "APPROVE" || decisionJson.action === "VETO" || decisionJson.action === "HOLD") {
                let newTripwirePct = decisionJson.tripwire_percent;
                let newTrailStepPct = decisionJson.trail_step_percent;
                newTripwirePct = normalizePercent(newTripwirePct, 'Tripwire');
                newTrailStepPct = normalizePercent(newTrailStepPct, 'Trail step');
                let newSlPercent = normalizePercent(decisionJson.sl_percent, 'SL percent');
                let newTpPercent = normalizePercent(decisionJson.tp_percent, 'TP percent');

                if (newTripwirePct !== undefined || newTrailStepPct !== undefined || newSlPercent !== undefined || newTpPercent !== undefined) {
                    // 🟢 ID-FIRST RESOLUTION: resolve the config row explicitly (preferring
                    // is_active) so the write path can key on id instead of the
                    // (tenant, strategy, asset) triple — an inactive legacy duplicate
                    // config must never shadow the live one.
                    const { data: configRows } = await supabase
                        .from('strategy_config')
                        .select('id, parameters, is_active')
                        .eq('tenant_id', tenant_id)
                        .eq('strategy', strategy_id || 'MANUAL')
                        .eq('asset', asset)
                        .order('is_active', { ascending: false })
                        .limit(1);
                    configIdRow = configRows?.[0] || null;
                    const existingConfig = configIdRow ? { id: configIdRow.id, parameters: configIdRow.parameters } : null;

                    if (existingConfig) {
                        const mergedParams = { ...(existingConfig.parameters || {}) };
                        if (newTripwirePct !== undefined) mergedParams.tripwire_percent = parseFloat(newTripwirePct);
                        if (newTrailStepPct !== undefined) mergedParams.trail_step_percent = parseFloat(newTrailStepPct);
                        if (newSlPercent !== undefined) mergedParams.sl_percent = parseFloat(newSlPercent);
                        if (newTpPercent !== undefined) mergedParams.tp_percent = parseFloat(newTpPercent);
                        updatePayload.parameters = mergedParams;
                        console.log(`[AGENT CORTEX] 🔄 Parameters merged via ${decisionJson.action}: ${Object.keys(mergedParams).length} total keys, sl=${mergedParams.sl_percent}, tp=${mergedParams.tp_percent}, tripwire=${mergedParams.tripwire_percent}, trail_step=${mergedParams.trail_step_percent}`);
                        
                        // 🟢 Discord notification when params change during APPROVE
                        await sendDiscordAlert(tenant_id, {
                            title: `🔄 Parameters Adjusted via ${decisionJson.action}: ${asset}`,
                            description: `**Strategy:** ${strategy_id || 'MANUAL'}\n**SL:** ${newSlPercent !== undefined ? (parseFloat(newSlPercent) * 100).toFixed(2) + '%' : 'Unchanged'}\n**TP:** ${newTpPercent !== undefined ? (parseFloat(newTpPercent) * 100).toFixed(2) + '%' : 'Unchanged'}\n**Tripwire:** ${newTripwirePct !== undefined ? (parseFloat(newTripwirePct) * 100).toFixed(2) + '%' : 'Unchanged'}\n**Trail Step:** ${newTrailStepPct !== undefined ? (parseFloat(newTrailStepPct) * 100).toFixed(2) + '%' : 'Unchanged'}\n**Thesis:** ${decisionJson.working_thesis}`,
                            color: 15844367
                        });
                    } else {
                        // No existing config found — create fresh params (edge case)
                        const freshParams = {};
                        if (newTripwirePct !== undefined) freshParams.tripwire_percent = parseFloat(newTripwirePct);
                        if (newTrailStepPct !== undefined) freshParams.trail_step_percent = parseFloat(newTrailStepPct);
                        if (newSlPercent !== undefined) freshParams.sl_percent = parseFloat(newSlPercent);
                        if (newTpPercent !== undefined) freshParams.tp_percent = parseFloat(newTpPercent);
                        updatePayload.parameters = freshParams;
                        console.log(`[AGENT CORTEX] ⚠️ No existing config found for ${asset}/${strategy_id}. Created fresh params.`);
                    }
                }
            }

            try {
                // 🟢 ID-KEYED WRITE: update by resolved config id + tenant filter.
                // Falls back to the (tenant, strategy, asset) triple only if no
                // row was resolved above (fresh-config edge case).
                let configUpdateQuery = supabase.from('strategy_config').update(updatePayload).eq('tenant_id', tenant_id);
                if (configIdRow?.id) {
                    configUpdateQuery = configUpdateQuery.eq('id', configIdRow.id);
                } else {
                    configUpdateQuery = configUpdateQuery.eq('strategy', strategy_id || 'MANUAL').eq('asset', asset);
                }
                await configUpdateQuery;
            } catch (error) {
                console.error(`[SUPABASE ERROR] Failed to update strategy_config for ${asset}:`, error.message);
            }

            // 🟢 AM62 — APPROVE_WITH_PARAMS: the agent proposes THIS entry's exit
            // geometry instead of persisting it to the strategy config. Only when
            // the tenant toggle is ON. Bounded + clamped with a truthful message;
            // the applied values ride on decisionJson._entry_adjust and are stamped
            // into params_context by execute-trade-mcp. If the toggle is OFF the
            // action is forced to a plain entry (no proposal) so the default path
            // is untouched.
            if (decisionJson.action === "APPROVE_WITH_PARAMS") {
                if (!tenantAgentSettings.agent_open_trade_entry_adjust) {
                    console.warn('[AM62] APPROVE_WITH_PARAMS received but agent_open_trade_entry_adjust is OFF — treating as plain entry.');
                    decisionJson.action = "APPROVE";
                } else {
                    const { applied, details, agent_adjusted, clamped } = resolveEntryAdjust({
                        tp_percent: decisionJson.tp_percent,
                        sl_percent: decisionJson.sl_percent,
                        tripwire_percent: decisionJson.tripwire_percent,
                        trail_step_percent: decisionJson.trail_step_percent
                    }, stratParams || {});
                    if (!agent_adjusted) {
                        decisionJson.action = "APPROVE";
                    } else {
                        decisionJson._entry_adjust = {
                            agent_adjusted: true,
                            proposed: {
                                tp_percent: decisionJson.tp_percent ?? null,
                                sl_percent: decisionJson.sl_percent ?? null,
                                tripwire_percent: decisionJson.tripwire_percent ?? null,
                                trail_step_percent: decisionJson.trail_step_percent ?? null
                            },
                            applied,
                            clamped,
                            details
                        };
                        console.log(`[AM62] APPROVE_WITH_PARAMS applied: ${JSON.stringify(applied)}${clamped ? ` (clamped: ${details.join('; ')})` : ''}`);
                        await logAgentActivity(tenant_id, "Agent Cortex", asset,
                            `APPROVE_WITH_PARAMS entry geometry ${JSON.stringify(applied)}${clamped ? ` (clamped)` : ''}`, "ENTRY_ADJUST");
                    }
                }
            }
                
            if (openTrade) {
                const timeStr = new Date().toISOString().replace('T', ' ').substring(0, 16);
                const newLogEntry = `\n[${timeStr}Z] [${decisionJson.action}]: ${decisionJson.working_thesis}`;
                const rollingLedger = (openTrade.reason || '') + newLogEntry;
                
                try {
                    await supabase.from('trade_logs')
                        .update({ reason: rollingLedger })
                        .eq('id', openTrade.id);
                } catch (error) {
                    console.error(`[SUPABASE ERROR] Failed to update trade_logs for ${asset}:`, error.message);
                }
            }
        }

        const isVeto = decisionJson.action === "VETO";
        const isReversal = decisionJson.action === "REVERSE";
        const isTrap = decisionJson.action === "VIRTUAL_TRAP";
        const isHold = decisionJson.action === "HOLD"; 
        const isClose = decisionJson.action === "CLOSE"; 

        // 🟢 PUSH AM8 — LANE A SOFT GUARD: a strategy signal (Lane A) vetoed on
        // Tier 1/Tier 3 grounds alone is doctrine-invalid (tiers are conviction
        // context, not veto authority). Soft-downgrade: log it, tag telemetry,
        // and let the veto stand but flag it for autopsy review. Never hard-block
        // — the veto may still cite a valid execution risk in the same thesis.
        if (isVeto && mode === "ENTRY") {
            const thesis = String(decisionJson.working_thesis || '');
            const tier3Only = /\bVETO:?\s*Tier\s*[13]\b/i.test(thesis) &&
                !/max.?pain|cascade|cluster|liquidity|spread|slippage|risk rail|daily loss|correlation|position conflict|2\+ losses/i.test(thesis);
            if (tier3Only) {
                console.warn(`[AGENT CORTEX] ⚠️ AM8 LANE GUARD: ${asset} veto cites Tier 1/3 only on a strategy signal — doctrine-invalid (context, not refusal). Thesis: ${thesis.slice(0, 200)}`);
                decisionJson.lane_guard = 'TIER_VETO_DOWNGRADED';
                await logAgentActivity(tenant_id, "Agent Cortex", asset, `AM8 lane guard: veto cited Tier 1/3 only on a strategy signal (doctrine-invalid, logged for autopsy). Thesis: ${thesis.slice(0, 200)}`, "LANE_GUARD");
            }
        }

        let chartUrl = null;
        if (candles && indicators) {
            chartUrl = await buildRadarChartUrl({
                asset, candles, poc: indicators.macro_poc, upperNode: indicators.upper_macro_node, lowerNode: indicators.lower_macro_node,
                currentPrice: candles[candles.length - 1]?.close, openTrade,
                trapPrice: isTrap ? decisionJson.trap_price : null,
                trapSide: isTrap ? decisionJson.side : null,
                tpPrice: decisionJson.tp_price || decisionJson.trap_tp_price,
                slPrice: decisionJson.sl_price || decisionJson.trap_sl_price
            });
        }
        
        let alertTitle = `🧠 Agent APPROVED: ${asset}`;
        let alertColor = 3447003;
        
        if (isVeto) {
            alertTitle = `🛡️ Agent VETO: ${asset}`;
            alertColor = 10038562;
        } else if (isReversal) {
            alertTitle = `🔥 Agent REVERSED: ${asset}`;
            alertColor = 15548997; 
        } else if (isTrap) {
            alertTitle = `👻 Agent GHOST ORDER SET: ${asset}`;
            alertColor = 10181046; 
        } else if (isHold) {
            // 🟢 Distinguish a no-trade HOLD (armed trap persistence) from real
            // position management so Discord alerts can't be misread.
            alertTitle = mode === "TRIPWIRE_HIT" ? `📈 Agent HARVESTING (HOLD): ${asset}` : (openTrade ? `🛡️ Agent HOLDING: ${asset}` : `👻 Agent holds armed trap: ${asset}`);
            alertColor = mode === "TRIPWIRE_HIT" ? 5763719 : 11184810;
        } else if (isClose) {
            alertTitle = mode === "TRIPWIRE_HIT" ? `💰 Agent SECURED PROFIT: ${asset}` : `🛑 Agent CLOSED: ${asset}`; 
            alertColor = 16753920; 
        } else if (decisionJson.action === "ADJUST_TP_SL") {
            alertTitle = `🎯 TP/SL Adjusted: ${asset}`;
            alertColor = 10181046;
        } else if (decisionJson.action === "UPDATE_TRIPWIRE") {
            alertTitle = `🎯 Tripwire Updated: ${asset}`;
            alertColor = 10181046;
        }

        let alertDescription = `**Conviction Score:** ${decisionJson.conviction_score || 'N/A'}/100\n**Action:** ${decisionJson.action}`;

        if (decisionJson.action === "APPROVE" || decisionJson.action === "REVERSE") {
            const entryStr = decisionJson.price ? `\n**Est. Entry:** $${decisionJson.price}` : '';
            const tpStr = decisionJson.tp_price ? `\n**Target TP:** $${decisionJson.tp_price}` : '';
            const slStr = decisionJson.sl_price ? `\n**Target SL:** $${decisionJson.sl_price}` : '';
            alertDescription = `**Action:** ${decisionJson.action}${entryStr}${tpStr}${slStr}\n**Conviction:** ${decisionJson.conviction_score || 'N/A'}/100`;
        } else if (isTrap) {
            const trapStr = `\n**Trap Price:** $${decisionJson.trap_price}`;
            const tpStr = decisionJson.trap_tp_price ? `\n**Target TP:** $${decisionJson.trap_tp_price}` : '';
            const slStr = decisionJson.trap_sl_price ? `\n**Target SL:** $${decisionJson.trap_sl_price}` : '';
            alertDescription = `**Action:** GHOST_TRAP${trapStr}${tpStr}${slStr}\n**Conviction:** ${decisionJson.conviction_score || 'N/A'}/100`;
        }

        alertDescription += `\n\n**Working Thesis:**\n_${decisionJson.working_thesis || 'No thesis provided'}_`;

        // �️ AG3: Shadow ticket opened — tracking counterfactual. Additive text
        // only; values come from the strategy_config params the sim will use.
        // AI2b: wrapped in try/catch — a throw here must never kill the wake
        // before the scan_results update below runs.
        if (isVeto) {
          try {
            const p = stratParams || {};
            const fmtPct = (v) => (v != null ? `${(parseFloat(v) * 100).toFixed(2)}%` : '—');
            const ticketEntry = decisionJson.price || (candles?.length ? candles[candles.length - 1]?.close : null);
            const ticketTp = decisionJson.tp_price || (p.tp_percent != null && ticketEntry ? (ticketEntry * (1 + (decisionJson.side === 'SHORT' ? -1 : 1) * parseFloat(p.tp_percent))).toFixed(2) : null);
            const ticketSl = decisionJson.sl_price || (p.sl_percent != null && ticketEntry ? (ticketEntry * (1 - (decisionJson.side === 'SHORT' ? -1 : 1) * parseFloat(p.sl_percent))).toFixed(2) : null);
            alertDescription += `\n\n🛡️ **Shadow ticket opened — tracking counterfactual:** entry $${ticketEntry ?? '—'} (far side), TP $${ticketTp ?? '—'} · SL $${ticketSl ?? '—'} · tripwire ${fmtPct(p.tripwire_percent)} · trail step ${fmtPct(p.trail_step_percent)} (config) — graded at exit.`;
          } catch (ticketErr) {
            console.error('[VETO TICKET ERROR]', scan_id, asset, '|', ticketErr.message);
          }
        }

        // �🟢 THE EVOLUTION: Mute 'APPROVED' notifications (keep onlySprung/Ghost/Veto/Close/Adjustments)
        if (decisionJson.action !== "APPROVE" && decisionJson.action !== "APPROVE_WITH_PARAMS" && decisionJson.action !== "ADJUST_TP_SL" && decisionJson.action !== "UPDATE_TRIPWIRE") {
            await sendDiscordAlert(tenant_id, {
                title: alertTitle,
                description: alertDescription,
                color: alertColor, 
                imageUrl: chartUrl
            });
        }

        const isActionableExecution = decisionJson.action === "APPROVE" || decisionJson.action === "APPROVE_WITH_PARAMS" || decisionJson.action === "REVERSE" || decisionJson.action === "CLOSE" || decisionJson.action === "ADJUST_TP_SL" || decisionJson.action === "UPDATE_TRIPWIRE";

        // 🟢 AM62 — GATE HONESTY (agent_open_trade_close). The setting gates
        // AGENT-INITIATED closes only. A wake that carries the forced-risk-close
        // authorization (TRIPWIRE_HIT — stop already moved to BE) may close
        // regardless; that authorization is surfaced/acknowledged in the settings
        // panel. Any other CLOSE with the toggle OFF is downgraded to HOLD rather
        // than silently executing behind a setting that claims it is disabled.
        let closeGateNote = null;
        if (decisionJson.action === "CLOSE" && !forcedRiskClose && !tenantAgentSettings.agent_open_trade_close) {
            closeGateNote = 'CLOSE GATED: agent_open_trade_close is OFF (no forced-risk-close authorization)';
            console.warn(`[AM62] ${closeGateNote} — downgrading CLOSE to HOLD for ${asset}.`);
            await logAgentActivity(tenant_id, "Agent Cortex", asset, closeGateNote, "CLOSE_GATE");
            decisionJson.action = "HOLD";
        }
        const isGatedHold = decisionJson.action === "HOLD" && closeGateNote !== null;
        if (isGatedHold) decisionJson.working_thesis = `${decisionJson.working_thesis || ''} [${closeGateNote}]`.trim();
        const isActionableExecutionFinal = isGatedHold ? false : isActionableExecution;
        if (!isActionableExecutionFinal) {
            console.log(`[AGENT CORTEX] Logging non-execution action (${decisionJson.action}) to UI Audit...`);
            
            let finalStatus = decisionJson.action;
            let displayPosition = openTrade ? `${openTrade.side} @ $${openTrade.entry_price}` : "NONE";
            
            if (isTrap) {
                finalStatus = "TRAP_ACTIVE";
                displayPosition = `TRAP ${decisionJson.side} @ $${decisionJson.trap_price}`;
            }

            try {
                const telemetryPayload = {
                    // AG1: spread incoming sniper telemetry FIRST so sniper stamps
                    // (cited_memories, orderbook snapshot) survive; brain-computed
                    // fields below stay authoritative on top.
                    ...(telemetry || {}),
                    status_overlay: `AGENT ${decisionJson.action}`,
                    oracle_reasoning: decisionJson.working_thesis,
                    cvd: marketState?.multi_timeframe_cvd?.["5M_Micro_Ripple"] || 0,
                    // 🟢 Phase 1A: preserve full macro context on non-execution scans.
                    // Previously these rows were missing macro_cvd/POC/regime, so the
                    // next trade's telemetry fetch picked this row → null regime.
                    macro_cvd: marketState?.multi_timeframe_cvd?.["6H_Macro_Tide"] || marketState?.result?.multi_timeframe_cvd?.["6H_Macro_Tide"] || 0,
                    macro_poc: marketState?.volume_profile?.macro_poc || marketState?.result?.volume_profile?.macro_poc || null,
                    upper_macro_node: marketState?.volume_profile?.upper_node || marketState?.result?.volume_profile?.upper_node || null,
                    lower_macro_node: marketState?.volume_profile?.lower_node || marketState?.result?.volume_profile?.lower_node || null,
                    macro_regime_oracle: deriveRegime(marketState),
                    open_position: displayPosition,
                    // 🟢 PUSH AM4 — the agent's ADJUSTED parameters from this very
                    // decision. The shadow sim replays these (not config defaults)
                    // so the counterfactual actually tests the agent's parameter
                    // skill. Null when the decision omitted them.
                    decision_tp_price: decisionJson.tp_price ?? null,
                    decision_sl_price: decisionJson.sl_price ?? null,
                    decision_tripwire_percent: decisionJson.tripwire_percent ?? null,
                    decision_trail_step_percent: decisionJson.trail_step_percent ?? null,
                    // 🟢 PUSH AM8 — lane guard flag: veto cited Tier 1/3 only on a
                    // strategy signal (doctrine-invalid; logged for autopsy review).
                    lane_guard: decisionJson.lane_guard || null
                };

                // 🛡️ FIX: Use the pre-created scan_id from sniper if available.
                // This prevents creating a duplicate orphan scan_results row that
                // would cause tool calls to lose their parent pipeline entry.
                if (scan_id) {
                    // AI2b: capture the update result — silent failures here meant
                    // vetos never landed in scan_results (shadow worker + trainer
                    // both read from this table). .select('id') also detects the
                    // matched-0-rows case (wrong scan_id / RLS filter).
                    const { data: updRows, error: scanUpdErr } = await supabase.from('scan_results')
                        .update({ status: finalStatus, telemetry: telemetryPayload })
                        .eq('id', scan_id)
                        .select('id');
                    if (scanUpdErr) console.error('[SCAN UPDATE FAILED]', scan_id, '->', finalStatus,
                        '|', scanUpdErr.message, '|', JSON.stringify(scanUpdErr.details || scanUpdErr.hint || ''));
                    else if (!updRows || updRows.length === 0) console.error('[SCAN UPDATE MATCHED 0 ROWS]',
                        'scan_id=', scan_id, '|', finalStatus, '|', asset);
                    else console.log('[SCAN UPDATED]', updRows[0].id, '->', finalStatus);
                } else {
                    const { error: scanInsErr } = await supabase.from('scan_results').insert([{
                        tenant_id: tenant_id,
                        strategy: strategy_id || 'MANUAL',
                        asset: asset,
                        status: finalStatus,
                        telemetry: telemetryPayload
                    }]);
                    if (scanInsErr) console.error('[SCAN INSERT FAILED]', asset, '->', finalStatus,
                        '|', scanInsErr.message, '|', JSON.stringify(scanInsErr.details || scanInsErr.hint || ''));
                    else console.log('[SCAN INSERTED]', asset, '->', finalStatus);
                }
            } catch (error) {
                console.error(`[SUPABASE ERROR] Failed to record scan_results for ${asset}:`, error.message);
            }
        }
        
        if (isActionableExecutionFinal || decisionJson.action === "ADJUST_TP_SL") {
            console.log(`[AGENT CORTEX] Triggering execute_order tool for action: ${decisionJson.action}`);
            
            // 🟢 REVERSE: Two-step close → wait → open opposite
            if (decisionJson.action === "REVERSE" && isReEvaluation && activeOpenTrade) {
                // STEP 1: Close existing position
                console.log(`[AGENT CORTEX] 🔄 REVERSE step 1: Closing ${activeOpenTrade.side} position...`);
                const closeResult = await fetch(mcpUrl, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        tool: 'execute_order',
                        arguments: {
                            tenant_id, symbol: asset, execution_mode, strategy_id, version,
                            trade_id: activeOpenTrade.id,
                            // 🟢 AM72 — explicit action: this leg is a CLOSE.
                            action: 'CLOSE',
                            side: activeOpenTrade.side === 'BUY' ? 'SELL' : 'BUY',
                            qty: activeOpenTrade.qty,
                            price: decisionJson.price,
                            reason: `[REVERSE_CLOSE] ${decisionJson.working_thesis}`
                        }
                    })
                }).then(r => r.json()).catch(e => ({ error: e.message }));

                // 🛡️ PHASE K: VERIFY STEP 1 CLOSED before opening the opposite leg.
                // executeTradeMCP returns either:
                //   { status: 'closed_position', ... }   ← good
                //   { status: 'already_closed_natively' } ← good (exchange already flat)
                //   { error: '...' }                     ← step 2 must abort
                // The MCP gateway wraps the response in { result: <executeTradeMCP return> }.
                const closePayload = closeResult?.result || closeResult || {};
                // 🟢 AM59 — close_failed = CLOSE-NOT-EXECUTED. The position is STILL LIVE,
                // so the opposite leg must never open (that would net a double position).
                if (closePayload.status === 'close_failed' || closePayload.close_failed === true) {
                    console.error(`[AGENT CORTEX] 🛑 REVERSE step 1 returned close_failed — ${asset} position is STILL LIVE (unmanaged). Aborting step 2.`);
                    await sendDiscordAlert(tenant_id, {
                        title: `🚨 CLOSE FAILED — position live, unmanaged: ${asset}`,
                        description: `REVERSE step 1 close did NOT execute. The ${activeOpenTrade.side} position is **still live on the exchange and unmanaged** — step 2 (open ${decisionJson.side}) was suppressed.
**Engine status:** ${closePayload.reason || closePayload.error || 'unknown'}
**Action:** Treat the position as OPEN. Retry the close or intervene manually.`,
                        color: 15158332
                    });
                    return res.status(200).json({ status: 'REVERSE_ABORTED', close_failed: true, reason: closePayload.reason || closePayload.error || 'close_failed' });
                }
                const closeOk = closePayload.status === 'closed_position' || closePayload.status === 'already_closed_natively';
                if (!closeOk) {
                    const reason = closePayload.error || closePayload.status || 'unknown';
                    console.error(`[AGENT CORTEX] 🛑 REVERSE step 1 did NOT confirm close (status=${reason}). Aborting step 2 to prevent double-position.`);
                    await sendDiscordAlert(tenant_id, {
                        title: `🛑 REVERSE Aborted: ${asset}`,
                        description: `Step 1 (close ${activeOpenTrade.side}) did not confirm. Step 2 (open ${decisionJson.side}) suppressed to prevent dual-direction exposure.\n**Engine status:** ${reason}\n**Action:** Manual review required.`,
                        color: 15158332
                    });
                    return res.status(200).json({ status: 'REVERSE_ABORTED', reason });
                }

                // STEP 2: Wait for exchange clearing
                console.log(`[AGENT CORTEX] ⏳ REVERSE pause: Waiting 2s for bracket clearing...`);
                await new Promise(resolve => setTimeout(resolve, 2000));
                
                // STEP 3: Open new opposite position
                console.log(`[AGENT CORTEX] 🔄 REVERSE step 2: Opening ${decisionJson.side} position...`);
                const openOppositeResp = await fetch(mcpUrl, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        tool: 'execute_order',
                        arguments: {
                            tenant_id, symbol: asset, execution_mode, strategy_id, version,
                            side: decisionJson.side,
                            qty: decisionJson.qty || qty || activeOpenTrade.qty || 1,
                            price: decisionJson.price,
                            tp_price: decisionJson.tp_price,
                            sl_price: decisionJson.sl_price,
                            macro_tf: macro_tf || 'ONE_HOUR',
                            trigger_tf: trigger_tf || 'FIVE_MINUTE',
                            _influencing_memory_ids: (resolvedMemoryIds && resolvedMemoryIds.length > 0) ? resolvedMemoryIds : null,
                            _full_market_snapshot: marketState?.result || null,
                            reason: `[REVERSE_OPEN] ${decisionJson.working_thesis}`
                        }
                    })
                });

                if (openOppositeResp.ok) {
                    const openData = await openOppositeResp.json().catch(() => ({}));
                    const newOppositeTradeId = openData?.result?.trade_id || openData?.trade_id;
                    if (newOppositeTradeId) {
                        // Re-attribute session tool calls to the new reversed position
                        await supabase.from('agent_tool_calls')
                            .update({ trade_id: newOppositeTradeId })
                            .eq('tenant_id', tenant_id)
                            .gte('created_at', wakeStartTime);
                    }
                }
            }
            // 🟢 ADJUST_TP_SL: Cancel brackets + place new ones (handled via execute_order with reason flag)
            else if (decisionJson.action === "ADJUST_TP_SL" && openTrade) {
                const newTp = decisionJson.new_tp_price || decisionJson.tp_price;
                const newSl = decisionJson.new_sl_price || decisionJson.sl_price;
                const entryPrice = parseFloat(openTrade.entry_price);
                
                // 🛡️ ACCOUNTANT PROTOCOL: Enforce hard R/R >= 1.5 floor in the decision layer
                if (newTp && newSl && entryPrice) {
                    const tpDist = Math.abs(parseFloat(newTp) - entryPrice);
                    const slDist = Math.abs(entryPrice - parseFloat(newSl));
                    const riskReward = slDist > 0 ? (tpDist / slDist) : 0;
                    if (riskReward < 1.5) {
                        console.warn(`[ACCOUNTANT PROTOCOL] Agent ADJUST_TP_SL REJECTED for ${asset}. R/R ${riskReward.toFixed(2)} < 1.5. TP: $${newTp}, SL: $${newSl}, Entry: $${entryPrice}`);
                        await sendDiscordAlert(tenant_id, {
                            title: `🚫 Accountant Veto: ${asset}`,
                            description: `**Action:** ADJUST_TP_SL blocked\n**New R/R:** ${riskReward.toFixed(2)} (minimum 1.5)\n**Proposed TP:** $${newTp}\n**Proposed SL:** $${newSl}\n**Entry:** $${entryPrice}\n**Reason:** Agent attempted to degrade R/R below hard floor. Macro thesis cannot override immutable risk parameters.`,
                            color: 15548997
                        });
                        const timeStr = new Date().toISOString().replace('T', ' ').substring(0, 16);
                        const vetoEntry = `\n[${timeStr}Z] [ACCOUNTANT VETO]: ADJUST_TP_SL blocked — R/R ${riskReward.toFixed(2)} < 1.5`;
                        const rollingLedger = (openTrade.reason || '') + vetoEntry;
                        await supabase.from('trade_logs').update({ reason: rollingLedger }).eq('id', openTrade.id);
                        return res.status(200).json({ status: "RR_VETOED", message: `R/R ${riskReward.toFixed(2)} < 1.5 floor` });
                    }
                    console.log(`[ACCOUNTANT PROTOCOL] Agent ADJUST_TP_SL R/R check passed: ${riskReward.toFixed(2)} >= 1.5`);
                }
                
                // Update DB immediately
                const updateFields = {};
                if (newTp) updateFields.tp_price = parseFloat(newTp);
                if (newSl) updateFields.sl_price = parseFloat(newSl);
                if (Object.keys(updateFields).length > 0) {
                    await supabase.from('trade_logs').update(updateFields).eq('id', openTrade.id);
                }
                
                // For LIVE mode: call execute_order with ADJUST_TP_SL reason to trigger bracket swap
                if (execution_mode === 'LIVE' && (newTp || newSl)) {
                    await fetch(mcpUrl, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            tool: 'execute_order',
                            arguments: {
                                tenant_id, symbol: asset,
                                // 🟢 AM72 — explicit action: bracket-swap.
                                action: 'ADJUST_TP_SL',
                                side: openTrade.side,
                                trade_id: openTrade.id,
                                tp_price: newTp ? parseFloat(newTp) : undefined,
                                sl_price: newSl ? parseFloat(newSl) : undefined,
                                qty: openTrade.qty,
                                execution_mode: 'LIVE',
                                reason: '[ADJUST_TP_SL] Agent adjusted bracket targets'
                            }
                        })
                    });
                }
                
                // Update reasoning ledger
                const timeStr = new Date().toISOString().replace('T', ' ').substring(0, 16);
                const logEntry = `\n[${timeStr}Z] [ADJUST_TP_SL]: TP: ${newTp || 'unchanged'} | SL: ${newSl || 'unchanged'} — ${decisionJson.working_thesis}`;
                const rollingLedger = (openTrade.reason || '') + logEntry;
                await supabase.from('trade_logs').update({ reason: rollingLedger }).eq('id', openTrade.id);
                
                // Discord notification
                await sendDiscordAlert(tenant_id, {
                    title: `🎯 TP/SL Adjusted: ${asset}`,
                    description: `**Action:** ADJUST_TP_SL\n**New TP:** ${newTp ? '$' + newTp : 'Unchanged'}\n**New SL:** ${newSl ? '$' + newSl : 'Unchanged'}\n**Thesis:** ${decisionJson.working_thesis}`,
                    color: 10181046
                });
            }
            // 🟢 UPDATE_TRIPWIRE: Direct DB write to strategy_config.parameters JSONB
            else if (decisionJson.action === "UPDATE_TRIPWIRE" && activeOpenTrade) {
                let newTripwirePct = decisionJson.tripwire_percent;
                let newTrailStepPct = decisionJson.trail_step_percent;
                
                newTripwirePct = normalizePercent(newTripwirePct, 'Tripwire');
                newTrailStepPct = normalizePercent(newTrailStepPct, 'Trail step');
                
                if (newTripwirePct !== undefined || newTrailStepPct !== undefined) {
                    // 🟢 AM2d — active config only (multi-row schema; is_active toggle).
                    const { data: strategyConfigs } = await supabase
                        .from('strategy_config')
                        .select('id, parameters')
                        .eq('tenant_id', tenant_id)
                        .eq('asset', asset)
                        .eq('strategy', strategy_id || 'MANUAL')
                        .order('is_active', { ascending: false })
                        .limit(1);
                    const strategyConfig = (Array.isArray(strategyConfigs) && strategyConfigs[0]) || null;

                    if (strategyConfig) {
                        const currentParams = strategyConfig.parameters || {};
                        const updatedParams = { ...currentParams };
                        
                        if (newTripwirePct !== undefined) {
                            updatedParams.tripwire_percent = parseFloat(newTripwirePct);
                            console.log(`[AGENT CORTEX] 🔄 Tripwire updated: ${asset} → ${updatedParams.tripwire_percent}`);
                        }
                        if (newTrailStepPct !== undefined) {
                            updatedParams.trail_step_percent = parseFloat(newTrailStepPct);
                            console.log(`[AGENT CORTEX] 🔄 Trail step updated: ${asset} → ${updatedParams.trail_step_percent}`);
                        }
                        
                        await supabase.from('strategy_config')
                            .update({ parameters: updatedParams })
                            .eq('id', strategyConfig.id)
                            .eq('tenant_id', tenant_id);
                    }
                }
                
                // Update reasoning ledger
                const timeStr = new Date().toISOString().replace('T', ' ').substring(0, 16);
                const logEntry = `\n[${timeStr}Z] [UPDATE_TRIPWIRE]: Tripwire: ${newTripwirePct ?? 'unchanged'} | Trail Step: ${newTrailStepPct ?? 'unchanged'} — ${decisionJson.working_thesis}`;
                const rollingLedger = (activeOpenTrade.reason || '') + logEntry;
                await supabase.from('trade_logs').update({ reason: rollingLedger }).eq('id', activeOpenTrade.id);
                
                await sendDiscordAlert(tenant_id, {
                    title: `🎯 Tripwire Updated: ${asset}`,
                    description: `**Tripwire %:** ${newTripwirePct !== undefined ? (parseFloat(newTripwirePct) * 100).toFixed(2) + '%' : 'Unchanged'}\n**Trail Step %:** ${newTrailStepPct !== undefined ? (parseFloat(newTrailStepPct) * 100).toFixed(2) + '%' : 'Unchanged'}\n**Thesis:** ${decisionJson.working_thesis}`,
                    color: 10181046
                });
            }
            // 🟢 SELF-ADJUSTMENT: UPDATE_PARAMS — Permanently update strategy
            // parameters when the AI detects a persistent loss pattern. This
            // closes the self-improvement loop: detect → adjust → improve.
            else if (decisionJson.action === "UPDATE_PARAMS") {
                const targetStrategy = decisionJson.strategy || strategy_id || 'MANUAL';
                const targetAsset = decisionJson.asset || asset;
                const newParams = decisionJson.params || {};

                if (Object.keys(newParams).length === 0) {
                    console.warn(`[SELF-ADJUST] UPDATE_PARAMS aborted — no params provided for ${targetAsset}/${targetStrategy}`);
                    return res.status(200).json({ status: "UPDATE_PARAMS_FAILED", reason: "No params provided" });
                }

                // 🟢 AM2d — resolve the ACTIVE config row (is_active preferred).
                const { data: configRows } = await supabase
                    .from('strategy_config')
                    .select('id, parameters')
                    .eq('tenant_id', tenant_id)
                    .eq('asset', targetAsset)
                    .eq('strategy', targetStrategy)
                    .order('is_active', { ascending: false })
                    .limit(1);
                const config = (Array.isArray(configRows) && configRows[0]) || null;

                if (!config) {
                    console.warn(`[SELF-ADJUST] Strategy config not found for ${targetAsset}/${targetStrategy}`);
                    return res.status(200).json({ status: "UPDATE_PARAMS_FAILED", reason: "Strategy config not found" });
                }

                const mergedParams = { ...(config.parameters || {}), ...newParams };
                await supabase.from('strategy_config').update({
                    parameters: mergedParams,
                    updated_at: new Date().toISOString()
                }).eq('id', config.id).eq('tenant_id', tenant_id);

                console.log(`[SELF-ADJUST] Updated params for ${targetAsset}/${targetStrategy}: ${JSON.stringify(newParams)}`);

                await sendDiscordAlert(tenant_id, {
                    title: `🔄 Self-Adjustment: ${targetAsset}`,
                    description: `**Strategy:** ${targetStrategy}\\n**Reason:** ${decisionJson.reasoning || 'Self-adjustment triggered'}\\n**Params:** ${JSON.stringify(newParams, null, 2)}\\n**Conviction:** ${decisionJson.conviction_score || 'N/A'}/100`,
                    color: 15844367
                });

                return res.status(200).json({ status: "UPDATE_PARAMS_SUCCESS", params: mergedParams });
            }
            // 🟢 CLOSE or APPROVE (existing behavior)
            else {
                decisionJson.tenant_id = tenant_id;
                decisionJson.symbol = asset;
                decisionJson.execution_mode = execution_mode || 'PAPER';
                decisionJson.strategy_id = strategy_id || 'MANUAL';
                decisionJson.version = version || 'v1.0';
                decisionJson.working_thesis = decisionJson.working_thesis || 'Autonomous Execution';
                decisionJson.qty = qty || decisionJson.qty || 1;
                decisionJson.scan_id = scan_id || null;
                decisionJson.macro_tf = macro_tf || null;
                decisionJson.trigger_tf = trigger_tf || null;
                // Only attach trade_id for CLOSE/ADJUST actions — fresh APPROVE is a new entry
                if (decisionJson.action === "CLOSE" || decisionJson.action === "ADJUST_TP_SL" || decisionJson.action === "UPDATE_TRIPWIRE") {
                    decisionJson.trade_id = activeOpenTrade?.id || openTrade?.id || null;
                } else {
                    decisionJson.trade_id = null;  // fresh entry, no stale trade_id
                }

                // 🟢 Attach the full market state snapshot + influencing memory IDs
                // so the trade record has the rich market data at entry and knows
                // which core memories influenced the AI's decision.
                if (marketState?.result) {
                    decisionJson._full_market_snapshot = marketState.result;
                }
                if (resolvedMemoryIds && resolvedMemoryIds.length > 0) {
                    decisionJson._influencing_memory_ids = resolvedMemoryIds;
                }

                // 🟢 Phase 3D: attach model/archetype/conviction enrichment so
                // execute-trade-mcp persists them onto trade_logs at entry.
                // (Values flow in from the sniper's Phase D enrichment calls;
                // NULL-safe until that lands — columns just stay null.)
                decisionJson._microstructure_archetype = archetypeResult?.archetype || null;
                decisionJson._model_predicted_win_prob = modelPrediction?.winProbability ?? null;
                decisionJson._model_predicted_pnl = modelPrediction?.expectedPnl ?? null;
                decisionJson._conviction_score = decisionJson.conviction_score ?? null;
                
                if (decisionJson.action === "CLOSE" && activeOpenTrade) {
                    decisionJson.side = activeOpenTrade.side === 'BUY' ? 'SELL' : 'BUY';
                    decisionJson.qty = activeOpenTrade.qty;
                    decisionJson.reason = `[CLOSE] ${decisionJson.working_thesis}`;
                } else if (decisionJson.action === "CLOSE" && openTrade) {
                    decisionJson.side = openTrade.side === 'BUY' ? 'SELL' : 'BUY';
                    decisionJson.qty = openTrade.qty;
                    decisionJson.reason = `[CLOSE] ${decisionJson.working_thesis}`;
                } else {
                    // Resolve intended side for APPROVE / new entry if not explicitly set
                    if (!decisionJson.side) {
                        const thesisLower = (decisionJson.working_thesis || '').toLowerCase();
                        if (thesisLower.includes('short') || thesisLower.includes('sell')) {
                            decisionJson.side = 'SELL';
                        } else if (thesisLower.includes('long') || thesisLower.includes('buy')) {
                            decisionJson.side = 'BUY';
                        } else if (message && typeof message === 'string') {
                            const msgUpper = message.toUpperCase();
                            if (msgUpper.includes('SELL') || msgUpper.includes('SHORT')) {
                                decisionJson.side = 'SELL';
                            } else {
                                decisionJson.side = 'BUY';
                            }
                        } else {
                            decisionJson.side = 'BUY';
                        }
                    } else {
                        const sideUpper = String(decisionJson.side).toUpperCase();
                        decisionJson.side = (sideUpper === 'LONG' || sideUpper === 'BUY') ? 'BUY' : 'SELL';
                    }
                    decisionJson.reason = decisionJson.working_thesis;
                }
                
                try {
                    const execResp = await fetch(mcpUrl, {
                        method: 'POST', 
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ tool: 'execute_order', arguments: decisionJson })
                    });
                    if (execResp.ok) {
                        const execData = await execResp.json().catch(() => ({}));
                        const resultPayload = execData?.result || execData || {};
                        const postTradeId = resultPayload.trade_id;
                        const execStatus = resultPayload.status;
                        const execReason = resultPayload.reason || resultPayload.message || 'No reason provided';

                        // 🟢 AM73 — margin_not_eligible (Non-ECP margin reject) and
                        // entry_rejected (venue order reject) are NON-SUCCESS: the
                        // brain must not treat a rejected order as an opened position.
                        const nonSuccessStatuses = ['duplicate_suppressed', 'strategy_not_active', 'risk_vetoed', 'rr_vetoed', 'ignored_already_open', 'already_closed_natively', 'duplicate', 'close_in_progress', 'close_failed', 'margin_not_eligible', 'insufficient_funds', 'entry_rejected'];

                        // 🟢 AM59 — close_failed = CLOSE-NOT-EXECUTED: the fill never
                        // confirmed, so the position is STILL LIVE. The agent must be told
                        // this explicitly — never let it proceed believing the close landed.
                        if (execStatus === 'close_failed' || resultPayload.close_failed === true) {
                            console.error(`[AGENT CORTEX] 🚨 CLOSE NOT EXECUTED for ${asset} — position STILL LIVE (step=${resultPayload.step || 'unknown'}): ${resultPayload.reason || resultPayload.error || 'unknown'}`);
                            await sendDiscordAlert(tenant_id, {
                                title: `🚨 CLOSE FAILED — position live, unmanaged: ${asset}`,
                                description: `**Action:** ${decisionJson.action}\n**The close did NOT execute** (no FILLED receipt after retries).\n**Position:** STILL LIVE on the exchange and unmanaged.\n**Step:** ${resultPayload.step || 'unknown'}\n**Reason:** ${resultPayload.reason || resultPayload.error || 'unknown'}\n**Truth:** Do NOT assume the position is closed — retry the close or intervene manually.`,
                                color: 15158332
                            });
                        } else if (resultPayload.error) {
                            console.error(`[AGENT CORTEX] ❌ Execution error for ${asset}: ${resultPayload.error}`);
                            await sendDiscordAlert(tenant_id, {
                                title: `❌ Trade Execution Failed: ${asset}`,
                                description: `**Action:** ${decisionJson.action}\n**Side:** ${decisionJson.side}\n**Error:** ${resultPayload.error}`, 
                                color: 15548997
                            });
                        } else if (execStatus && nonSuccessStatuses.includes(execStatus)) {
                            console.warn(`[AGENT CORTEX] ⚠️ Trade execution not opened (${execStatus}) for ${asset}: ${execReason}`);
                            await sendDiscordAlert(tenant_id, {
                                title: `⚠️ Trade Execution Blocked/Suppressed: ${asset}`,
                                description: `**Action:** ${decisionJson.action}\n**Side:** ${decisionJson.side}\n**Status:** ${execStatus}\n**Reason:** ${execReason}\n**Thesis:** ${decisionJson.working_thesis || 'None'}`,
                                color: 15844367
                            });
                        } else {
                            if (postTradeId && scan_id) {
                                supabase.from('agent_tool_calls')
                                    .update({ trade_id: postTradeId })
                                    .eq('scan_id', scan_id)
                                    .eq('tenant_id', tenant_id)
                                    .then(() => {})
                                    .catch(() => {});
                            }
                            console.log(`[AGENT CORTEX] Trade executed: ${asset} ${decisionJson.action} (${decisionJson.side}) — trade_id=${postTradeId || 'unknown'} (status=${execStatus || 'executed'})`);
                        }
                    } else {
                        let errorBody = '';
                        try { errorBody = await execResp.text().catch(() => ''); } catch(e) {}
                        console.error(`[AGENT CORTEX] Post-loop execution FAILED for ${asset} (${execResp.status}): ${errorBody.substring(0, 300)}`);
                        await sendDiscordAlert(tenant_id, {
                            title: `❌ Trade Execution Failed: ${asset}`,
                            description: `**Action:** ${decisionJson.action}\n**Status:** ${execResp.status}\n**Error:** ${errorBody.substring(0, 500) || 'Unknown error'}`,
                            color: 15548997
                        });
                    }
                } catch (execErr) {
                    console.error('[AGENT CORTEX] Post-loop order execution failed:', execErr.message);
                }
            }
        }

    } catch (error) {
        console.error(`[AGENT FATAL]:`, error.message);
    }
});

// 🟢 THE EVOLUTION ENDPOINT (Agentic Reflection Loop)
app.post('/api/autopsy', async (req, res) => {
    const { tenant_id, asset, entry_price, exit_price, pnl, rolling_ledger, trigger, macro_tf, trigger_tf, execution_mode, regime_at_close, market_snapshot, working_thesis, trade_log_id, strategy_id, scope, shadow_id, verdict, sim_exit_reason, sim_pnl_usd, sim_params, saved_amount, missed_amount, tp_price, exit_bar_count, cited_memories, params_context, exit_reason, entry_time, model_predicted_win_prob } = req.body;
    const strategyId = strategy_id || null;
    const isShadow = scope === 'shadow';
    // 🟢 PUSH Q: one autopsy lesson per trade. Both the execute-trade close path
    // and the watchdog's bracket/heartbeat paths can POST for the same trade
    // within seconds — the second must be a no-op, not a second memory.
    // AG3: shadow autopsies ALWAYS pass trade_log_id: null (worker enforces) so
    // they never collide with the real trade's dedup (044 uniq index / AUTOPSKIP).
    if (trade_log_id) {
      try {
        const { data: existingMem } = await supabase
          .from('hermes_core_memory')
          .select('id')
          .eq('trade_log_id', trade_log_id)
          .limit(1);
        if (existingMem && existingMem.length > 0) {
          console.log(`[AUTOPSKIP] trade ${trade_log_id} already has a core memory (id ${existingMem[0].id}) — reflection skipped`);
          return res.status(200).json({ ok: true, skipped: true, reason: 'memory already exists for this trade' });
        }
      } catch (dedupErr) {
        console.warn('[AUTOPSY] dedup check failed (proceeding):', dedupErr.message);
      }
    }
    // 🟢 PUSH T-v2: deterministic scratch classification BEFORE the reflection
    // call. A scratch is a negligible-PnL close with no structural stop hit —
    // it must not be used as evidence for exit rules. Notional mirrors the
    // codebase PnL formula ((exit − entry) × qty) — no leverage term, so the
    // 0.5% threshold stays in comparable units.
    let scratch = false;
    if (trade_log_id) {
      try {
        const { data: tr } = await supabase.from('trade_logs')
          .select('entry_price,exit_price,sl_price,qty')
          .eq('id', trade_log_id).maybeSingle();
        if (tr) {
          const notional = Math.abs(parseFloat(tr.entry_price) * parseFloat(tr.qty || 1));
          const pnlAbs = Math.abs(parseFloat(pnl) || 0);
          const stopHit = tr.sl_price != null && tr.exit_price != null &&
            Math.abs(parseFloat(tr.exit_price) - parseFloat(tr.sl_price)) <= parseFloat(tr.entry_price) * 0.0005;
          scratch = pnlAbs < notional * 0.005 && !stopHit;
          if (scratch) console.log(`[AUTOPSY] trade ${trade_log_id} classified SCRATCH-CLASS (pnl $${pnlAbs.toFixed(2)} vs notional $${notional.toFixed(2)}, stopHit=${stopHit})`);
        }
      } catch (e) { console.warn('[AUTOPSY] scratch check failed (proceeding):', e.message); }
    }
    console.log(`[AGENT CORTEX] Initiating Autopsy for ${asset}. PnL: $${pnl} (${execution_mode || 'UNKNOWN'})`);
    
    res.status(200).json({ status: "Autopsy initiated." });

    try {
        const geminiKey = process.env.GEMINI_API_KEY;
        if (!geminiKey) throw new Error("Missing Gemini API Key.");

        // 🟢 ENHANCED AUTOPSY: Fetch market context for better lesson extraction.
        // Prefer the trimmed snapshot captured at the exact moment of close (passed
        // from executeTradeMCP), and additionally enrich with a fresh market-state
        // pull. We now PERSIST whichever snapshot we end up with into core memory.
        let marketContext = '';
        let persistedSnapshot = market_snapshot || null;
        if (market_snapshot) {
            marketContext += `\n\n--- MARKET CONDITIONS AT CLOSE ---\n${JSON.stringify(market_snapshot, null, 2).substring(0, 1200)}`;
        }
        try {
            const mcpUrl = process.env.MCP_GATEWAY_URL;
            if (mcpUrl) {
                const stateResp = await fetch(mcpUrl, {
                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ tool: 'get_market_state', arguments: { symbol: asset, macro_tf: macro_tf || 'ONE_HOUR', trigger_tf: trigger_tf || 'FIVE_MINUTE', tenant_id } })
                }).catch(() => ({ json: () => ({}) }));
                const stateData = await stateResp.json();
                if (stateData?.result) {
                    marketContext += `\n\n--- MARKET CONTEXT AT AUTOPSY ---\n${JSON.stringify(stateData.result, null, 2).substring(0, 2000)}`;
                    persistedSnapshot = stateData.result; // Always prefer fresh market state
                }
            }
        } catch (e) {
            console.warn("[AUTOPSY] Market data fetch failed:", e.message);
        }

        const winLoss = parseFloat(pnl) >= 0 ? "WIN" : "LOSS";

        // 🟢 AM7 — parameter-aware autopsy inputs. params_context carries the
        // governing config_id + the agent's adjusted levels at entry; exit
        // reason + bars held give the reflection the outcome axis.
        const pc = params_context || null;
        const barsHeld = entry_time ? Math.max(0, Math.round((Date.now() - new Date(entry_time).getTime()) / 60000)) : null;
                // ?? PUSH AM39: ARMING CONTEXT line for tripwire/trail/SL semantics
        const entryNum = parseFloat(entry_price) || 0;
        const twPct = pc?.tripwire != null ? (parseFloat(pc.tripwire) * 100).toFixed(2) : (sim_params?.tripwire_percent != null ? (parseFloat(sim_params.tripwire_percent) * 100).toFixed(2) : 'n/a');
        const beBufferPts = entryNum > 0 ? (entryNum * 0.001).toFixed(2) : 'n/a';
        const atr5mVal = market_snapshot?.volatility_atr?.['5M'] || market_snapshot?.volatility_atr?.Trigger || persistedSnapshot?.volatility_atr?.['5M'] || persistedSnapshot?.volatility_atr?.Trigger || sim_params?.atr_14 || 'n/a';
        const atr5mStr = typeof atr5mVal === 'number' ? atr5mVal.toFixed(2) : String(atr5mVal);
        const resolvedExitReason = exit_reason || sim_exit_reason || trigger || 'unknown';
        const exitReasonLabel = String(resolvedExitReason).toUpperCase().includes('TRIPWIRE') ? 'TRIPWIRE (BE wicked)'
            : String(resolvedExitReason).toUpperCase().includes('TRAIL') ? 'TRAIL (ratchet wicked)'
            : String(resolvedExitReason).toUpperCase().includes('SL') || String(resolvedExitReason).toUpperCase().includes('STOP_LOSS') ? 'SL (config stop hit)'
            : resolvedExitReason;
        const armingContextLine = `tripwire armed at ROE ${twPct}% → BE stop = entry±0.1% (${beBufferPts} pts buffer vs 5M-ATR ${atr5mStr} pts). Exit reason: ${exitReasonLabel}`;
        const paramContextBlock = pc ? `

--- PARAMETERS AT CLOSE (config-as-truth + agent diff) ---
Governing config_id: ${pc.config_id ?? 'unknown'}
Agent adjusted levels: ${pc.agent_adjusted ? 'YES' : 'no — config defaults used'}
Agent TP: ${pc.tp_price ?? 'config'} | Agent SL: ${pc.sl_price ?? 'config'}
Agent tripwire: ${pc.tripwire ?? 'config'} | Agent trail step: ${pc.trail_step ?? 'config'}
Exit reason: ${exit_reason || trigger || 'unknown'} | Bars held: ${barsHeld ?? 'unknown'}
ARMING CONTEXT: ${armingContextLine}
Entry win-prob (model): ${model_predicted_win_prob != null ? (model_predicted_win_prob * 100).toFixed(0) + '%' : 'n/a'}
Regime at close: ${regime_at_close || 'unknown'}
` : '';

        // 🟢 AM7 — bucket-size guardrail: param recommendations only when this
        // (tenant, asset, regime, strategy) bucket has >= 10 closes. Small n lies.
        let bucketN = null;
        try {
            let bq = supabase.from('trade_logs')
                .select('id', { count: 'exact', head: true })
                .eq('symbol', asset)
                .not('exit_price', 'is', null);
            if (tenant_id) bq = bq.eq('tenant_id', tenant_id);
            if (regime_at_close) bq = bq.eq('regime_at_close', regime_at_close);
            if (strategyId) bq = bq.eq('strategy_id', strategyId);
            const { count } = await bq;
            bucketN = count ?? null;
        } catch (e) { console.warn('[AUTOPSY] bucket count failed:', e.message); }
        const PARAM_MIN_BUCKET = 10;
        const paramRecAllowed = bucketN !== null && bucketN >= PARAM_MIN_BUCKET;

        // AG3 — SHADOW-CLASS reflection: counterfactual observation only. The
        // T-v2 rule is extended verbatim; regime-scoped void clauses required.
        const shadowPrefix = isShadow ? `
        --- SHADOW-CLASS AUTOPSY (COUNTERFACTUAL) ---
        This is a SHADOW observation: a signal the agent VETOED, simulated with
        the strategy's own config (strategy-true sim). No trade was taken.
        Signal: ${asset} ${verdict ? `| sim verdict: ${verdict}` : ''}
        Entry (far-side): $${entry_price} | Sim Exit: $${exit_price} | Sim PnL (pts): ${pnl}
        Sim Exit Reason: ${sim_exit_reason || 'HORIZON'} | Config-$ PnL: ${sim_pnl_usd ?? 'n/a'}
        🟢 AM32 — the row's own numbers (dollar-quantified autopsy inputs):
        Saved amount (damage avoided): $${saved_amount ?? 'n/a'} | Missed amount (profit forgone): $${missed_amount ?? 'n/a'}
        TP price (NEVER reached): $${tp_price ?? 'n/a'} | Exit bar count: ${exit_bar_count ?? 'n/a'}
        Sim Rules: ${sim_params ? JSON.stringify(sim_params).substring(0, 600) : 'n/a'}
        Cited Memories (what the agent relied on when vetoing):
        ${cited_memories ? JSON.stringify(cited_memories).substring(0, 800) : 'none recorded'}
        ` : '';

        const autopsyPrompt = `
        You are the Hermes Quantitative Reflection Engine.
        ${shadowPrefix}
        A trade just closed for ${asset}.
        Entry: $${entry_price} | Exit: $${exit_price} | PnL: $${pnl} (${winLoss})
        Exit Trigger: ${trigger}

        WORKING THESIS AT ENTRY:
        ${working_thesis || "No thesis recorded."}

        ROLLING LEDGER (Your thoughts during the trade):
        ${rolling_ledger || "No ledger recorded."}

        ${marketContext}

        Analyze this trade. What validator tools were mentioned in the ledger?
        Why did it win or lose?
        Evaluate the original working thesis — was the thesis correct even if
        the trade lost, or flawed even if it won?
        Extract ONE concise, quantitative behavioral rule to improve future
        performance for this specific asset. Do not give generic advice. Give
        hard mathematical/structural rules based on the ledger context.
        ARMING CONTEXT: ${armingContextLine}
        Template rule: a TRIPWIRE exit near $0 must be attributed to the BE buffer
        (fix: wider trail_step or later tripwire), never to conviction or walls.
${paramContextBlock}
${paramRecAllowed ? `PARAMETER RECOMMENDATION: This bucket has ${bucketN} closes — enough evidence. Based on the outcome (exit reason, PnL, hold time) and the params used, recommend ONE parameter adjustment:
  field: one of "trail_step_percent" | "tp_percent" | "sl_percent" | "tripwire_percent" | "be_buffer", or null if no change is warranted
  direction: "increase" or "decrease" (null if field is null)
  reason: one sentence, specific to this bucket's evidence
  🟢 AM32 — DOLLAR RULE: every param_recommendation MUST cite a dollar figure
  from this row's own numbers (sim_pnl_usd, saved/missed amount, PnL vs the
  never-reached TP). Example: "trail capped +0.14% while TP was +1.38%: left
  ~$12/1k unrealized → trail_activation 5%→8% in TREND."
  dollar_evidence: the dollar figure your recommendation is based on (number,
  e.g. 12.00), or null if field is null.
` : `PARAMETER RECOMMENDATION: This bucket has only ${bucketN ?? 'an unknown number of'} closes (minimum ${PARAM_MIN_BUCKET} required). Small n lies — do NOT recommend a parameter change. Set field and direction to null and note the sample size in your lesson if relevant.
`}
        Output raw JSON format exactly:
        {
          "tools_used": "Comma separated list of tools mentioned (e.g., Fibonacci, Fractals, Volume Nodes, Open Interest)",
          "lesson_learned": "The specific quantitative rule extracted. MUST be an actionable rule of the form 'IF <condition> THEN <different action>' (or WHEN ... THEN ...). Descriptive-only observations are rejected.",
          "thesis_accurate": true or false,
          "thesis_summary": "One-line summary of what the thesis was trying to capture",
          "mistake_tag": "For a LOSS, ONE structured mistake fingerprint from this list: ${MISTAKE_TAGS.join(' | ')}. Use null for a WIN or when no tag fits.",
          "param_recommendation": { "field": "trail_step_percent" or "tp_percent" or "sl_percent" or "tripwire_percent" or "be_buffer" or null, "direction": "increase" or "decrease" or null, "reason": "one sentence, bucket-specific", "dollar_evidence": 12.00 or null }
        }
        `;

        // 🟢 PUSH T-v2: scope the reflection for scratch-class trades. Single
        // injection point — both the openrouter and gemini branches consume
        // this same prompt string below.
        const scopeNote = isShadow
          ? '\n\n[SHADOW-CLASS — counterfactual observation only. NEVER write close-trigger lessons. Grade entry-gate quality. Regime-scoped void clauses required.]'
          : scratch
          ? '\n\nSCRATCH-CLASS TRADE: negligible PnL with no structural stop hit. Write OBSERVATIONS, entry-gates and geometry lessons ONLY. Do NOT encode market-close triggers, exit mandates, or hold-license restrictions — a scratch is not evidence for an exit rule. Close triggers may only be written from structural losses (stop/tripwire with real damage).'
          : '';
        const fullPrompt = autopsyPrompt + scopeNote;

        const activeModel = await getActiveModel(supabase);
        let llmUrl, llmHeaders, llmBody;

        if (activeModel.provider === 'openrouter') {
            const baseUrl = process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1';
            llmUrl = `${baseUrl}/chat/completions`;
            llmHeaders = {
                'Authorization': `Bearer ${activeModel.apiKey}`,
                'Content-Type': 'application/json'
            };
            llmBody = {
                model: activeModel.model,
                messages: [
                    { role: 'system', content: "You are an AI post-mortem trading analyzer. Output ONLY raw, valid JSON." },
                    { role: 'user', content: fullPrompt }
                ],
                response_format: { type: 'json_object' }
            };
        } else {
            llmUrl = `https://generativelanguage.googleapis.com/v1beta/models/${activeModel.model}:generateContent?key=${activeModel.apiKey || geminiKey}`;
            llmHeaders = { 'Content-Type': 'application/json' };
            llmBody = {
                systemInstruction: { parts: [{ text: "You are an AI post-mortem trading analyzer. Output ONLY raw, valid JSON." }] },
                contents: [{ role: "user", parts: [{ text: fullPrompt }] }],
                generationConfig: { responseMimeType: "application/json" }
            };
        }

        const llmResp = await fetch(llmUrl, { method: 'POST', headers: llmHeaders, body: JSON.stringify(llmBody) });
        if (!llmResp.ok) throw new Error(`AI API Error (${activeModel.provider}): ${await llmResp.text()}`);

        const llmData = await llmResp.json();
        let rawText = activeModel.provider === 'openrouter'
            ? llmData.choices[0]?.message?.content
            : llmData.candidates[0]?.content?.parts[0]?.text;

        if (!rawText) {
            throw new Error(`Empty autopsy response returned from ${activeModel.provider}`);
        }
        
        // 🟢 THE FIX: Aggressive JSON Extractor for Autopsy
        const firstBrace = rawText.indexOf('{');
        const lastBrace = rawText.lastIndexOf('}');
        
        if (firstBrace !== -1 && lastBrace !== -1) {
            rawText = rawText.substring(firstBrace, lastBrace + 1);
        } else {
            throw new Error("No valid JSON object found in autopsy response.");
        }
        
        const autopsyJson = JSON.parse(rawText);

        // 🟢 AM7 — structured param recommendation, persisted additively on the
        // memory row (param_field / param_direction). Guardrail already applied
        // in the prompt; belt-and-braces: null them out when the bucket is small.
        const pr = autopsyJson.param_recommendation || null;
        const paramField = (paramRecAllowed && pr?.field &&
            ['trail_step_percent', 'tp_percent', 'sl_percent', 'tripwire_percent', 'be_buffer'].includes(pr.field)) ? pr.field : null;
        const paramDirection = (paramField && ['increase', 'decrease'].includes(pr.direction)) ? pr.direction : null;
        const paramReason = paramField ? (pr.reason || null) : null;
        // 🟢 AM32 — dollar-quantified autopsies: the claimed dollar figure rides
        // alongside param_field/param_direction. The trainer ranks autopsy
        // advice by claimed dollars and the next grade verifies the claim —
        // advice that claimed $12 and delivered $1 gets demoted.
        const expectedCostUsd = (paramField && pr.dollar_evidence != null && isFinite(Number(pr.dollar_evidence)))
            ? Number(pr.dollar_evidence) : null;

        // 🟢 AM61 — mistake fingerprint + decision-rule gate. Real LOSS autopsies
        // only (shadow/scratch keep their existing class prefixes and are NOT
        // tagged). The grader assigns ONE structured tag; a lesson that states no
        // actionable rule is downgraded to DESCRIPTIVE_ONLY so the recall scorer
        // can penalize it and the repetition counter ignores it.
        const lessonText = autopsyJson.lesson_learned || '';
        const ruleGrade = gradeLessonRule(lessonText);
        let mistakeTags = [];
        if (!isShadow && !scratch && winLoss === 'LOSS') {
            const assigned = normalizeTags(autopsyJson.mistake_tag);
            mistakeTags = assigned.filter(t => t !== DESCRIPTIVE_ONLY_TAG);
            if (ruleGrade.downgraded) mistakeTags.push(DESCRIPTIVE_ONLY_TAG);
        }

        console.log(`[AUTOPSY COMPLETE] ${asset} | Rule: ${autopsyJson.lesson_learned}${paramField ? ` | param: ${paramField} ${paramDirection}` : ''}${mistakeTags.length ? ` | tags: ${mistakeTags.join(',')}` : ''}`);

        const memoryRow = {
            tenant_id: tenant_id,
            asset: asset,
            win_loss: winLoss,
            tools_used: autopsyJson.tools_used || "None",
            // 🟢 PUSH T-v2: visible authority tag wherever this lesson is
            // recalled — scratch-class lessons are observations, not exit rules.
            // AG3: shadow lessons get the [SHADOW-CLASS] tag (same mechanism).
            lesson_learned: (isShadow ? '[SHADOW-CLASS — counterfactual observation only] ' : (scratch ? '[SCRATCH-CLASS — observation only] ' : '')) + autopsyJson.lesson_learned,
            working_thesis: working_thesis || null,
            thesis_accurate: autopsyJson.thesis_accurate ?? null,
            thesis_summary: autopsyJson.thesis_summary || null,
            // Enriched dissection fields (paper + live) — what the trade actually
            // did and what the market looked like when it closed.
            entry_price: entry_price ?? null,
            exit_price: exit_price ?? null,
            pnl: pnl ?? null,
            execution_mode: execution_mode || null,
            regime_at_close: regime_at_close || null,
            market_snapshot: persistedSnapshot || null,
            trade_log_id: trade_log_id || null,
            // 🟢 Phase 0.7.2: persist strategy + TF keys so memory scoring can
            // bonus-match same-strategy / same-TF lessons (layered keying).
            // strategy_id is UPPER-normalized — case-split buckets fragment silently.
            strategy_id: (strategyId || 'ANY').toUpperCase(),
            macro_tf: macro_tf || 'ANY',
            trigger_tf: trigger_tf || 'ANY',
            // 🟢 AM7 — structured param recommendation (additive columns).
            param_field: paramField,
            param_direction: paramDirection,
            // 🟢 AM32 — claimed dollar cost of the miss (migration 050).
            expected_cost_usd: expectedCostUsd,
            // 🟢 AM61 — mistake fingerprint (migration 058). jsonb array; empty
            // array for wins / shadow / scratch so the column is never null.
            tags: mistakeTags,
            // 🟢 AM62 — recall-score snapshot (migration 059) so the Learning
            // Loop panel can bucket avg score per week without replaying the
            // recall pipeline. Context-free subset of getScoredMemories.
            lesson_score: computeLessonScore({
                created_at: new Date().toISOString(),
                pnl,
                thesis_accurate: autopsyJson.thesis_accurate ?? null,
                win_loss: winLoss,
                execution_mode,
                tags: mistakeTags
            })
        };

        let { error: insErr } = await supabase.from('hermes_core_memory').insert([memoryRow]);

        // 🟢 AM61 safety-net: if migration 058 has not been applied yet, the
        // `tags` column is rejected — retry WITHOUT it so we never lose the
        // lesson row over an additive audit field.
        if (insErr && (insErr.code === '42703' || insErr.code === 'PGRST204' || /'tags'/.test(String(insErr.message || '')))) {
            console.warn('[AM61] tags column rejected (migration 058 not applied?) — retrying insert without tags');
            const { tags: _omit, ...rowNoTags } = memoryRow;
            ({ error: insErr } = await supabase.from('hermes_core_memory').insert([rowNoTags]));
        }

        // 🟢 AM62 safety-net: if migration 059 has not been applied yet, the
        // `lesson_score` column is rejected — drop it (and tags, already known
        // to be rejected or the prior retry would have cleared insErr) so the
        // lesson row survives pre-059.
        if (insErr && (insErr.code === '42703' || insErr.code === 'PGRST204' || /'lesson_score'/.test(String(insErr.message || '')))) {
            console.warn('[AM62] lesson_score column rejected (migration 059 not applied?) — retrying insert without lesson_score');
            const { lesson_score: _omitScore, ...rowNoScore } = memoryRow;
            ({ error: insErr } = await supabase.from('hermes_core_memory').insert([rowNoScore]));
        }

        // 🟢 PUSH U: race-guard. The AUTOPSKIP pre-check closes most duplicates,
        // but a double-POST within the same instant can still slip through —
        // migration 044's partial unique index is the final authority. supabase-js
        // does NOT throw on insert failure, so we must inspect `error` directly.
        if (insErr) {
            if (insErr.code === '23505' || String(insErr.message || '').includes('uniq_core_memory_trade_log')) {
                console.log(`[AUTOPSKIP] race double-insert blocked by unique index (trade ${trade_log_id})`);
                return; // response already sent — do NOT res.json() again
            }
            throw insErr;
        }

        // AG3: stamp autopsied_at ONLY after the memory insert succeeded — the
        // endpoint responds 200 before the LLM call, so the worker cannot trust
        // the HTTP status alone. shadow_id is echoed by the worker's POST.
        if (isShadow && shadow_id) {
            try {
                const { error: stampErr } = await supabase
                    .from('shadow_portfolio')
                    .update({ autopsied_at: new Date().toISOString() })
                    .eq('id', shadow_id);
                if (stampErr) console.error(`[AUTOPSY] autopsied_at stamp failed for shadow ${shadow_id}:`, stampErr.message);
            } catch (e) {
                console.error(`[AUTOPSY] autopsied_at stamp error for shadow ${shadow_id}:`, e.message);
            }
        }

    } catch (error) {
        console.error(`[AUTOPSY FATAL]:`, error.message);
    }
});

const PORT = process.env.PORT || 8000;
app.listen(PORT, '0.0.0.0', () => {
    console.log(`[AGENT CORTEX] Online. Listening for Sniper flares on port ${PORT}`);
});

// 🟢 Boot the Discord text bridge (dynamic import — only needed at runtime on VPS)
(async () => {
  try {
    const { default: bridge } = await import('./lib/discord-bridge.js');
    const active = await bridge.start();
    console.log(`[AGENT CORTEX] Discord bridge ${active ? '✅ active' : '❌ disabled (check env vars)'}`);
  } catch (e) {
    if (e.code === 'ERR_MODULE_NOT_FOUND' || e.message?.includes('discord.js')) {
      console.warn('[AGENT CORTEX] Discord bridge not available (discord.js not installed in this environment)');
    } else {
      console.error('[AGENT CORTEX] Discord bridge failed to boot:', e.message);
    }
  }
})();