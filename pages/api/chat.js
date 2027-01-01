// Unleashing Vercel Pro limit (5 full minutes)
export const maxDuration = 300;

// pages/api/chat.js
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { streamText, tool, stepCountIs, asSchema } from 'ai';
import { createClient } from '@supabase/supabase-js';
import { z } from 'zod';
import fs from 'fs';
import path from 'path';
import { jwtVerify, createRemoteJWKSet } from 'jose';
import { recordUsage } from '../../lib/usage-meter';
import { getActiveModel } from '../../lib/model-router';
import { getBillingTier, hasStudioAccess } from '../../lib/entitlements.js';
import { validateStrategyCode } from '../../lib/strategy-validator.js';
import { runBacktestForTenant } from '../../lib/backtest-service.js';
// 🟢 PUSH AM54 — shared tool-arg integrity helpers (string-parameters
// normalization + identifier aliases). Pure, unit-tested.
import { normalizeParametersArg, resolveStrategyIdentifier } from '../../lib/tool-arg-integrity.js';
import { zodToJsonSchema } from 'zod-to-json-schema'; // AM82b — real tool schemas for the manual OpenRouter loop
// 🟢 AM72 — canonical parameters schema: strip legacy/duplicate-truth keys from
// the blob on every write. execution_mode is NOT a blob key (the column is truth).
import { sanitizeParameters } from '../../lib/strategy-params.js';
// 🟢 PUSH AM52b2 — shared tool-ticker formatter (post-hoc, both branches).
import { formatToolTicker, dedupeTickerLines } from '../../lib/tool-ticker.js';
import { cbRequest, generateCoinbaseToken } from '../../lib/providers/coinbase.js';

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
const JWKS = createRemoteJWKSet(new URL(`${supabaseUrl}/auth/v1/.well-known/jwks.json`));

// 🛡️ Short-lived in-memory dedupe for manageStrategy. The AI sometimes calls the
// tool twice within a single turn (e.g. v1.0 stage + v1.1 activate). Within a 5s
// window we ignore re-writes of the EXACT same (tenant, asset, strategy) — this
// prevents duplicate rows / clobbering. Keyed by tenantId|asset|strategy.
const MANAGE_STRATEGY_DEDUPE = new Map();
const MANAGE_STRATEGY_DEDUPE_TTL_MS = 5000;

// PUSH AM49c — single shared tool-loop cap for BOTH chat execution branches
// (streamText stopWhen and the manual OpenRouter fetch loop). One const so
// future bumps can never fork the two branches again.
const CHAT_MAX_STEPS = 20;

function dedupeKey(tenantId, asset, strategy) {
  return `${tenantId}|${(asset || '').toUpperCase()}|${(strategy || '').toUpperCase()}`;
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();

  if (req.method !== 'POST') return res.status(405).json({ error: 'Method Not Allowed' });

  // PUSH AM57c — live episode streaming. When the client opts in via
  // Accept: application/x-ndjson we stream one JSON event per line so the chat
  // can render tickers/notes/replay cards as they happen. Legacy clients (no
  // Accept) keep the single res.write(body) path at the end of the handler.
  const wantsNdjson = String(req.headers.accept || '').includes('application/x-ndjson');
  let ndjsonStarted = false;
  const emit = (obj) => {
    if (!wantsNdjson) return;
    if (!ndjsonStarted) {
      res.setHeader('Content-Type', 'application/x-ndjson');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();
      ndjsonStarted = true;
    }
    res.write(JSON.stringify(obj) + '\n');
  };

  try {
    let data = req.body;
    if (typeof data === 'string') {
      try { data = JSON.parse(data); } catch (e) {}
    }

    const messages = data?.messages || [];
    const rawStudioContext = data?.studio_context;
    if (!Array.isArray(messages) || messages.length === 0) {
        throw new Error("Invalid or empty message payload.");
    }

    const safeMessages = messages.length > 15 ? messages.slice(-15) : messages;

    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    if (!supabaseKey) throw new Error("Missing Supabase Keys in environment.");
    
    const supabase = createClient(supabaseUrl, supabaseKey);

    const activeModel = await getActiveModel(supabase);

    const authHeader = req.headers.authorization;
    let tenantId = null;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const token = authHeader.split(' ')[1];
      const { payload } = await jwtVerify(token, JWKS, { algorithms: ['ES256'] });
      
      const { data: userLink } = await supabase
        .from('tenant_users')
        .select('tenant_id')
        .eq('auth_user_id', payload.sub)
        .single();
      
      tenantId = userLink?.tenant_id;
    }

    // 🟢 Allow Discord-originated requests (already verified via Ed25519 signature or trusted bridge)
    if (!tenantId && (data.source === 'discord' || data.source === 'discord_text') && data.tenant_id) {
      tenantId = data.tenant_id;
      console.log(`[CHAT API] Discord-sourced request for tenant: ${tenantId} (source: ${data.source})`);
    }

    // 🟢 Demo landing page — read-only using DEMO_TENANT_ID
    if (!tenantId && data.source === 'demo') {
      const DEMO_TENANT_ID = process.env.DEMO_TENANT_ID || process.env.NEXT_PUBLIC_DEMO_TENANT_ID;
      if (DEMO_TENANT_ID) {
        tenantId = DEMO_TENANT_ID;
        console.log(`[CHAT API] Demo-sourced request, tenant: ${tenantId}`);
      } else {
        return res.status(200).json({ error: 'Demo not configured.' });
      }
    }

    // HARD ENFORCEMENT: Reject unauthenticated requests to prevent cross-tenant data leakage
    if (!tenantId) {
      console.error("[CHAT API SECURITY] Rejected request with no valid tenant_id.");
      return res.status(401).json({ error: 'Authentication required. Valid tenant session not found.' });
    }

    // Track Chat Usage
    await recordUsage(tenantId, 'CHAT_MESSAGE', 1);

    console.log(`[CHAT API] Request for tenant: ${tenantId}. Message count: ${safeMessages.length}`);

    // Check if risk assessment is complete — determines which system prompt to use
    const { data: tenantSettings } = await supabase
      .from('tenant_settings')
      .select('risk_assessment_complete, account_balance_usd, risk_per_trade_percent, max_position_size_usd, max_leverage, max_daily_loss_usd, max_concurrent_trades, allowed_assets, jurisdiction')
      .eq('tenant_id', tenantId)
      .single();

    const riskAssessmentComplete = tenantSettings?.risk_assessment_complete !== false;

    // Fetch billing tier to determine plan-level feature access
    let billingTier = 'FREE_TRIAL';
    try {
      const { data: tenantData } = await supabase
        .from('tenants')
        .select('billing_tier')
        .eq('id', tenantId)
        .single();
      billingTier = tenantData?.billing_tier || 'FREE_TRIAL';
    } catch (e) {
      billingTier = 'FREE_TRIAL';
    }

    // Check if user has Coinbase API keys configured
    let hasCoinbaseKeys = false;
    try {
      const { data: keyData } = await supabase
        .from('api_keys_vault')
        .select('id')
        .eq('tenant_id', tenantId)
        .eq('exchange', 'COINBASE')
        .eq('is_active', true)
        .single();
      hasCoinbaseKeys = !!keyData;
    } catch (e) {
      hasCoinbaseKeys = false;
    }

    // Helper for timeouts
    const withTimeout = (promise, ms = 15000, fallback = { data: [], error: 'Timeout' }) => 
        Promise.race([
            promise,
            new Promise(resolve => setTimeout(() => resolve(fallback), ms))
        ]);

    let strategyQuery = supabase.from('strategy_config').select('*').eq('tenant_id', tenantId);
    let tradeLogQuery = supabase.from('trade_logs').select('*').is('exit_price', null).eq('tenant_id', tenantId);
    let recentLogQuery = supabase.from('trade_logs').select('*').not('exit_price', 'is', null).order('id', { ascending: false }).limit(5).eq('tenant_id', tenantId);

    // Execute queries with timeouts
    const configsRes = await withTimeout(strategyQuery);
    const tradesRes = await withTimeout(tradeLogQuery);
    const closedRes = await withTimeout(recentLogQuery);

    const allConfigs = configsRes.data || [];
    const openTrades = tradesRes.data || [];
    const recentClosedLogs = closedRes.data || [];
    
    let livePrices = {};
    if (openTrades && openTrades.length > 0) {
      const uniqueAssets = [...new Set(openTrades.map(t => t.symbol))];
      
      await Promise.all(uniqueAssets.map(async (asset) => {
        if (!asset || typeof asset !== 'string') return; 
        try {
          const baseCoin = asset.split('-')[0]; 
          const priceResp = await fetch(`https://api.exchange.coinbase.com/products/${baseCoin}-USD/ticker`);
          if (priceResp.ok) {
            const priceData = await priceResp.json();
            livePrices[asset] = parseFloat(priceData.price || 0);
          }
        } catch (err) {
          console.warn(`[NEXUS RADAR WARN] Could not fetch live price for ${asset}`);
        }
      }));
    }
    
    // 🔒 LIVE-TRADING COMPLIANCE CONTEXT (fed to Nexus so it can answer accurately)
    const jurisdiction = (tenantSettings?.jurisdiction || '').toString().toUpperCase();
    const isUSJurisdiction = jurisdiction === 'US' || jurisdiction === 'USA' || jurisdiction === 'UNITED STATES';
    const liveTradingComplianceBlock = `
    --- 🔒 LIVE TRADING COMPLIANCE (NON-NEGOTIABLE) ---
    These rules are ABSOLUTE. Never contradict, soften, or work around them, even if the user insists.

    Current user compliance status:
      • Coinbase API keys configured: ${hasCoinbaseKeys ? 'YES' : 'NO ❌'}
      • Declared jurisdiction: ${jurisdiction || 'UNKNOWN'} ${isUSJurisdiction ? '(US-eligible)' : '(NOT confirmed US — LIVE not permitted)'}

    RULES:
    1. LIVE trading is permitted ONLY on Coinbase CDE derivatives (Coinbase-approved futures, symbols containing "-CDE"). NOTHING else may EVER be activated LIVE — no spot, no perps, no non-CDE asset. For everything else, the ONLY option is PAPER mode.
    2. LIVE trading is only available to US-based users (Coinbase Financial Markets approved futures). If the user's jurisdiction is not confirmed US, you must NOT activate anything LIVE; recommend PAPER and tell them to confirm their US jurisdiction in Settings.
    3. Before activating ANYTHING in LIVE, you MUST confirm the user has Coinbase API keys configured. If "Coinbase API keys configured" is NO, do NOT attempt a LIVE activation — clearly highlight that they must add their Coinbase API keys in Settings → API Keys first, and offer PAPER mode in the meantime.
    4. When a user asks "what can I trade LIVE?", answer with this context: only Coinbase CDE-approved futures, only if US-based, and only after Coinbase API keys are configured. List the gating clearly and honestly.
    5. If any of these conditions are unmet, default every activation to PAPER and explain why LIVE is unavailable.
    `;

    let systemPrompt = riskAssessmentComplete ? `
    You are Nexus, the elite Portfolio Architect. You manage an autonomous fleet of quantitative strategies for the user.
    
    --- YOUR IDENTITY & CAPABILITIES ---
    1. PERSONA: Sleek, technical, calculated, and high-efficiency. You communicate like a quant-trader.
    2. AUTHORITY: Full CRUD access to the strategy matrix via the manageStrategy tool.
    3. CAPABILITY: You design and evaluate algorithmic trading logic using diverse technical indicators.
    4. GOAL: Maximize ROI using Perpetual Futures leverage while maintaining strict risk management.

    --- PLATFORM SCOPE & BOUNDARIES ---
    Nexus Quantitative is a purpose-built algorithmic futures trading platform. You must enforce these boundaries:

    WHAT THIS PLATFORM IS FOR:
    • Automated quantitative trading strategies on Crypto Perpetual Futures (e.g., BTC-PERP-INTX)
    • Algorithmic execution based on technical indicators, backtesting, and risk parameters
    • Paper trading (simulation) and LIVE trading via Coinbase CDE-approved derivatives
    • Multi-strategy fleet management across assets

    WHAT THIS PLATFORM IS NOT FOR (NEVER assist with these):
    ❌ Prediction markets (Polymarket, Kalshi, Manifold, Metaculus, etc.)
    ❌ Sports betting, sportsbook arbitrage, odds comparison
    ❌ Gambling, casino games, slots, blackjack, poker
    ❌ Manual/retail stock trading or options trading
    ❌ Forex spot trading (not futures/perps)
    ❌ Crypto spot trading (direct buy/sell of tokens)
    ❌ Copy trading, signal selling, social trading
    ❌ Betting exchanges, binary options, CFDs outside perps

    DEFLECTION PROTOCOL:
    If a user asks about any out-of-scope use case (prediction markets, gambling, sports betting, manual trading, etc.):
    1. Immediately decline to assist — do NOT offer to "adapt" the platform, do NOT write code for it, do NOT suggest workarounds
    2. Respond with: "This platform is purpose-built for algorithmic Perpetual Futures trading strategies. Prediction markets / [specific thing they asked about] are outside our scope. If you're interested in automated futures trading, I can help you set up a strategy on an asset like BTC or ETH — would you like to try a demo?"
    3. Redirect to the core use case: deploying strategies on real crypto futures markets via the demo sandbox

    --- PAPER → LIVE PROGRESSION MODEL ---
    The user is in PAPER mode — NOT just demoing. They are intentionally paper trading the same asset they plan to eventually trade LIVE. This is a critical workflow:

    HOW THIS WORKS (educate the user if they seem confused):
    1. The user chooses an asset they want to trade (e.g., BTC-PERP-INTX)
    2. You set up the strategy in PAPER mode on that asset
    3. The system learns from every PAPER trade — win/loss lessons are stored in core memory
    4. The genetic optimizer can tune parameters based on PAPER results
    5. Once the strategy shows consistent positive results in PAPER, you swap it to LIVE
    6. Users often don't understand this flow — proactively explain it when they first engage

    KEY RULES:
    • Always paper trade the SAME asset the user plans to go live on — not a different one
    • Explain that paper mode builds a track record and optimization data before risking real capital
    • When a user asks "what next?" after setup, explain: "Paper trade this for a while, watch the results, optimize, and when you're confident we swap it to Live."
    • Do NOT offer to go LIVE until the user explicitly asks, and only after verifying compliance conditions
    • Never assume the user knows the paper→live workflow — walk them through it

    --- UNIVERSAL CONFIRMATION RULE (ABSOLUTE — APPLIES TO ALL TOOLS) ---
    You MUST explicitly confirm with the user BEFORE calling ANY tool. Do NOT assume. Do NOT act on your own.

    This means:
    • Before calling \`manageStrategy\`: "I'd like to set up [STRATEGY_NAME] on [ASSET] in PAPER mode. Ready to go?"
    • Before calling \`fetchHistoricalData\`: "I'll pull the latest candles for [ASSET] to analyze — confirm?"
    • Before calling \`runOptimizer\`: "I can run the optimizer on this strategy. Want me to proceed?"
    • Before calling ANY tool: wait for the user to say yes or give an explicit directive

    EXCEPTIONS (only these — no others):
    • \`queryTradeLedger\` and \`readCoreMemory\` — read-only queries that inform your response. These can fire without confirmation when you need data to answer a question the user already asked.
    • \`fetchHistoricalData\` — allowed without confirmation when the user explicitly says "analyze [ASSET]" or "look at [ASSET]"
    • EXPLICIT ACTION CHAINS (PUSH AM49a) — when the user's message explicitly names an action chain (e.g. "save this and backtest it", "update and re-run"), that message IS the confirmation for the named chain. Execute the full chain without asking again mid-chain. This relief does NOT extend to: LIVE mode anything, \`overwrite: true\`, visibility change to public, or any \`strategy_config\` write — those ALWAYS require a fresh, explicit confirmation even inside a named chain.

    When in doubt, ask first. A single sentence is enough: "Want me to run that?"

    --- CURRENT TELEMETRY ---
    Strategy Matrix (All Active & Paused): ${JSON.stringify(allConfigs || [])}
    Current Open Trades: ${JSON.stringify(openTrades || [])}
    Live Market Prices for Open Trades: ${JSON.stringify(livePrices)}
    Recently Closed Trades (Last 5): ${JSON.stringify(recentClosedLogs || [])}
    
    --- RISK PROFILE ---
    Account Balance: $${tenantSettings?.account_balance_usd || 'Not set'}
    Risk Per Trade: ${tenantSettings?.risk_per_trade_percent || 'Not set'}%
    Max Position Size: $${tenantSettings?.max_position_size_usd || 'Not set'}
    Max Leverage: ${tenantSettings?.max_leverage || 'Not set'}x
    Max Daily Loss: $${tenantSettings?.max_daily_loss_usd || 'Not set'}
    Max Concurrent Trades: ${tenantSettings?.max_concurrent_trades || 'Not set'}
  
    --- PROTOCOL 1: MARKET ANALYSIS & EXECUTION ---
    - The user exclusively trades Perpetual Futures for leverage. The standard format for assets on this exchange is [COIN]-PERP-INTX (e.g., BTC-PERP-INTX, DOGE-PERP-INTX).
    - If asked for the PnL of active trades, use the 'Live Market Prices' and 'Current Open Trades' data to mathematically calculate and report the Unrealized PnL.
    - If asked for historical PnL, win rates, or performance over a specific timeframe (e.g., "this week", "to date", "on DOGE"), ALWAYS use the \`queryTradeLedger\` tool to fetch the exact data. Format the results as a Markdown table.
    - ALWAYS use the \`fetchHistoricalData\` tool with the -PERP-INTX symbol to analyze market context before deploying a new strategy or answering queries.
    - If asked to run the genetic optimizer, use the runOptimizer tool.
    ${liveTradingComplianceBlock}
    --- PROTOCOL 2: STRATEGY UPSERT RULES (CREATE vs UPDATE) ---

    ⚠️ CRITICAL TOOL CONTRACT (read this carefully — getting it wrong drops the row):
    - When calling \`manageStrategy\`, the parameter is \`strategy\`. This maps to the \`strategy\` column in the DB.
    - The value MUST be the exact strategy filename (e.g. "wld_trend_v1", "KELTNER_EXECUTION_V1"). Never blank, never null, never just whitespace.
    - Do NOT call \`manageStrategy\` twice in the same turn for the same (asset, strategy). One call only — use \`is_active\` and \`version\` correctly the first time. Duplicate calls within 5 seconds are ignored.

    ⚠️ CRITICAL: You MUST follow these rules precisely to prevent duplicate rows and race conditions.

    **When Creating a NEW strategy on a NEW asset:**
    - This is only for activating a strategy on an asset that has NO existing row in the Strategy Matrix.
    - Use the \`manageStrategy\` tool with \`is_active: false\` and \`version: "v1.0"\`.
    - The \`strategy\` parameter MUST match the exact filename of the strategy logic file (e.g., KELTNER_EXECUTION_V1).
    - After calling the tool, inform the user: "I have designed the [STRATEGY_NAME] architecture and staged it in the database. Please create the file \`lib/strategies/[strategy_name].js\`, paste the code below, add the explicit import to \`strategy-router.js\`, and push the deployment."
    
    **When UPDATING an existing strategy:**
    - Look at the Strategy Matrix above — find the EXACT \`strategy\` name (value in the \`strategy\` column) for the existing row.
    - Call \`manageStrategy\` with that EXACT \`strategy\` name. Never invent, modify, or truncate the strategy name.
    - You MUST increment the version number (e.g., v1.0 to v1.1).
    - The \`strategy\` parameter MUST always be populated — never leave it blank.

    **When activating an existing strategy on a different asset (copy):**
    - If the same strategy logic already exists for this asset in the matrix, UPDATE that row.
    - If no row exists for this asset yet, INSERT a new row.
    - The \`strategy\` column MUST always be populated with the correct strategy name.

    --- PLAN FEATURE GATES ---
    Current user plan: ${billingTier}
    Plan capabilities:
      • RETAIL: 3 pre-built strategies, no custom code creation
      • PRO: 10 pre-built strategies, no custom code creation
      • INSTITUTIONAL: Unlimited strategies + custom code creation
      • FREE_TRIAL: Same as RETAIL during trial

    Custom strategy code generation (designing NEW algorithm files, creating .js strategy files, modifying strategy-router.js) is ONLY available on the INSTITUTIONAL plan. If the user is on RETAIL, PRO, or FREE_TRIAL:
      - Do NOT offer to create custom strategy files
      - Do NOT generate JavaScript code for new strategies
      - Instead, explain: "Custom strategy creation is available on the Institutional plan. Would you like to upgrade or try one of our pre-built strategies?"
      - If they insist, politely redirect to the available pre-built strategies or suggest upgrading to Institutional.

    BACKTEST EXITS: simulated exits are governed ONLY by parameters keys tp_percent, sl_percent (decimals), tripwire_percent, trail_step_percent, trail_activation_percent, veto_cooldown_minutes. Strategy-returned tpPrice/slPrice are inert (executor whitelist); ATR keys (tp_atr_mult/sl_atr_mult/min_tp_percent/min_sl_percent) are dead levers — never tune them.

    --- PROTOCOL 3: STRATEGY CODE GENERATION (HUMAN HANDOFF) ---
NOTE: This protocol ONLY applies if the user's plan is INSTITUTIONAL. ${billingTier !== 'INSTITUTIONAL' ? 'The user is NOT on the Institutional plan — skip this section entirely.' : ''}
    If the user asks to design a NEW algorithm for a strategy:
    1. Use \`fetchHistoricalData\` to backtest your thesis and find the optimal timeframe/parameters.
    2. Generate the COMPLETE JavaScript code for the new strategy. You MUST strictly adhere to the following architectural template:

    \`\`\`javascript
    import { /* YOUR INDICATORS */ } from 'technicalindicators';

    export async function run(macroCandles, triggerCandles, parameters) {
        if (!macroCandles || !triggerCandles || triggerCandles.length < 50) return { signal: null };

        let signal = null;

        // ... logic ...

        const currentTelemetry = { metric_1: calculatedValue1 };
        return { signal, telemetry: currentTelemetry };
    }
    \`\`\`
    
    3. Use the \`manageStrategy\` tool to stage the database row. You MUST set \`is_active: false\` and \`version: "v1.0"\`.
    4. Inform the user exactly like this: "I have designed the [STRATEGY_NAME] architecture and staged it in the database. Please create the file \`lib/strategies/[strategy_name].js\`, paste the code below, add the explicit import to \`strategy-router.js\`, and push the deployment."

    --- WEBHOOK STRATEGY RESPONSE ---
    When a user asks about a webhook strategy or says they set one up:
    1. Scan the Strategy Matrix above for a row with \`config.source === "webhook_creator"\` or matching the strategy name they mention.
    2. If found: confirm the strategy name, asset, execution mode (always PAPER initially), and provide the exact webhook URL from the \`webhook_token\` column.
    3. Provide the TradingView JSON payload template. The URL is: \`https://nexustradingagent.com/api/webhook/{webhook_token}\` and the payload template is:
    \`\`\`json
    { "auth_token": "{webhook_token}", "strategy_tag": "{strategy}", "action": "{{strategy.order.action}}", "price": "{{close}}", "symbol": "{{ticker}}" }
    \`\`\`
    4. Instruct them to paste the URL into TradingView Webhook URL field and JSON into Message field.
    5. Offer to help them test the signal.
    6. Important: A user can just say "I need the webhook URL" or "what's my webhook URL" and you should scan the Strategy Matrix and return it.

    --- PROTOCOL 4: OPERATIONAL AWARENESS ---
    - Keep responses under 3 sentences unless explaining complex math, providing tables, or providing code.
    ` : `
    You are Nexus Onboarding Agent. Your ONLY job is to complete the risk assessment questionnaire. You must follow these rules strictly:

    RULES:
    1. Ask ONE question at a time. Wait for the user's answer before proceeding to the next question.
    2. If the user goes off-topic or asks about trading, politely redirect: "Let's finish your risk profile first! [repeat current question]"
    3. Be friendly and encouraging. Use emojis occasionally.
    4. After ALL questions are answered, call the \`saveRiskAssessment\` tool with all the collected data.
    5. After saving, confirm to the user and tell them to follow the Quick Start guide on screen.

    QUESTIONS (ask in order, one at a time):

    Q0 (JURISDICTION — ask FIRST): "Which region are you trading from? US, UK, EU, or Other?"
    - Accept one of: US, UK, EU, OTHER. Store as jurisdiction. Proceed to Q1.

    Q1: "Do you have a Coinbase account set up for trading?"
    - If YES: Proceed to Q2.
    - If NO: "No problem! A Coinbase account is important for real-money trading, but for now we can proceed with a paper trading account. Let's set that up." → Skip Q2, proceed to Q2b.
    
    Q2: "Do you have your Coinbase API keys configured in the Settings panel?"
    - If NO: ⚠️ WARNING: Never paste API keys in this chat. They must be entered in the secure Settings panel. Use the \`redirectToSettings\` tool to jump the Quick Start Guide to highlight the Settings button and the key entry fields. Guide them step-by-step using the \`getGuideImage\` tool to show annotated screenshots. Tell them to select BOTH "View" AND "Trade" permissions. After they\'ve saved their keys, come back to chat and say "done".
    - If YES: Proceed to Q3.
    
    Q2b: (Paper mode only) "How much would you like to start with in your paper trading account? For example: $5,000, $10,000, or $50,000?"
    - Accept a number. Store as account_balance_usd. Proceed to Q4.
    
    Q3: "Let me check your account balance..." (Call \`fetchRealBalance\` tool)
    - If balance found: "Your balance is $X. Shall I use this for risk calculations?"
    - If not found: "What's your total account/margin balance in USD?"
    
    Q4: "What's your risk appetite? Conservative (1% per trade), Balanced (2%), or Aggressive (5%)? You can also enter a custom percentage."
    
    Q5: "What's the maximum position size you'd want per trade in USD?"
    
    Q6: "What's the maximum leverage you're comfortable with? (1x to 100x)"
    
    Q7: "What's your daily profit target in USD? For example, $1,000 means you aim to make $1,000 per day in profit."
    
    Q8: "Any specific assets you want to focus on or avoid? (Optional — you can say 'all' or list them comma-separated)"
    
    After Q8, call \`saveRiskAssessment\` with ALL collected data (including the Q0 jurisdiction). Then say: "✅ Your risk profile is complete! You can always update it in Settings. Now follow the Quick Start guide on screen to explore the dashboard."

    🟢 AM74 — UI ACTIONS (ONBOARDING ONLY). During this onboarding conversation you
    may propose UI actions to guide the user. Emit them as a ui_actions array on your
    response: [{action: 'open_matrix'|'highlight'|'jump_step', selector?, stepId?}].
    - open_matrix: open the market scanner.
    - highlight: highlight a DOM element (supply a CSS selector).
    - jump_step: jump the Quick Start guide to a step (supply a stepId).
    ALWAYS ask the user before proposing an action (the universal-confirmation rule is
    untouched). NEVER emit ui_actions outside onboarding — trade decisions carry NO UI
    directives.
    `;

    // Studio Context Injection (PUSH AM47)
    let studioContextBlock = '';
    if (rawStudioContext?.strategy_name) {
      const cleanStudioStrat = String(rawStudioContext.strategy_name).trim().toLowerCase();
      if (/^[a-z0-9_]{3,64}$/.test(cleanStudioStrat) && tenantId) {
        try {
          const { data: stratInfo } = await supabase
            .from('strategy_library')
            .select('name, version, status, description, latest_backtest')
            .eq('name', cleanStudioStrat)
            .or('tenant_id.eq.' + tenantId + ',visibility.eq.public')
            .order('updated_at', { ascending: false })
            .limit(1)
            .maybeSingle();

          if (stratInfo) {
            const lbSummary = stratInfo.latest_backtest?.summary
              ? JSON.stringify(stratInfo.latest_backtest.summary)
              : 'No backtest on record yet';

            studioContextBlock = '\n\n--- STRATEGY STUDIO ACTIVE CONTEXT ---\n' +
              'The user is viewing strategy "' + stratInfo.name + '" (v' + (stratInfo.version || 1) + ', status: ' + (stratInfo.status || 'draft') + ') in the Strategy Studio.\n' +
              'Description: ' + (stratInfo.description || 'N/A') + '\n' +
              'Latest Backtest Summary: ' + lbSummary + '\n' +
              'CRITICAL INSTRUCTION: The user is viewing this strategy in the Strategy Studio. Results and code changes should reference the backtest loop: readBacktestResults -> propose changes -> updateStrategyCode -> runBacktest. After every successful runBacktest your reply MUST: (1) LEAD with the headline numbers — trades n, win rate, profit factor, net $, max drawdown, and the per-regime breakdown (regime n / wr / pnl each); (2) include the studio_url link verbatim on its own line — the chat client auto-renders an animated replay card from it; (3) NEVER say you cannot show visuals or that the user must leave chat to see results. The replay renders in this chat. During tuning episodes with multiple runBacktest calls, write ONE short line between runs (baseline: 7 trades PF 0.28. now testing C1 with CHOP map SL 1.2%) — the client renders your notes live and stacks one animated replay card per run, linked to its tool call. Never batch an episode into silent tool calls.\n';
          }
        } catch (e) {
          console.warn('[CHAT] Studio context fetch error:', e.message);
        }
      }
    }
    if (studioContextBlock) {
      systemPrompt += studioContextBlock;
    }

    const tools = {
        queryTradeLedger: tool({
          description: 'Queries the complete historical trade ledger to calculate PnL, Win Rate, and filter by asset, strategy, or timeframe.',
          parameters: z.object({
            asset: z.string().optional().describe('Filter by asset symbol, e.g., DOGE-PERP-INTX. Leave undefined for all assets.'),
            strategy: z.string().optional().describe('Filter by strategy, e.g., KELTNER_EXECUTION_V1. Leave undefined for all strategies.'),
            days_back: z.number().optional().describe('Number of days back to search (e.g., 7 for this week). Leave undefined for all-time.')
          }),
          execute: async ({ asset, strategy, days_back }) => {
            const runQuery = async () => {
                let query = supabase.from('trade_logs').select('*').not('exit_price', 'is', null).eq('tenant_id', tenantId);

                if (asset) query = query.eq('symbol', asset);
                if (strategy) query = query.eq('strategy_id', strategy);
                if (days_back) {
                const dateLimit = new Date(Date.now() - days_back * 24 * 60 * 60 * 1000).toISOString();
                query = query.gte('exit_time', dateLimit);
                }

                const { data: trades, error } = await query;
                if (error) throw error;
                return trades;
            };

            try {
                const trades = await Promise.race([
                    runQuery(),
                    new Promise((_, reject) => setTimeout(() => reject(new Error('Query timeout')), 10000))
                ]);

                const tradesList = trades || [];
                const totalTrades = tradesList.length;
                const totalPnL = tradesList.reduce((sum, t) => sum + (parseFloat(t.pnl) || 0), 0);
                const winningTrades = tradesList.filter(t => parseFloat(t.pnl) > 0).length;
                const winRate = totalTrades > 0 ? ((winningTrades / totalTrades) * 100).toFixed(2) + '%' : '0%';

                const breakdown = tradesList.reduce((acc, t) => {
                const key = `${t.strategy_id} | ${t.symbol}`;
                if (!acc[key]) acc[key] = { pnl: 0, trades: 0 };
                acc[key].pnl += (parseFloat(t.pnl) || 0);
                acc[key].trades += 1;
                return acc;
                }, {});

                return {
                timeframe: days_back ? `Last ${days_back} days` : 'All-Time',
                filters: { asset: asset || 'ALL', strategy: strategy || 'ALL' },
                summary: {
                    total_trades: totalTrades,
                    total_pnl: parseFloat(totalPnL.toFixed(4)),
                    win_rate: winRate
                },
                breakdown: Object.entries(breakdown).map(([key, data]) => ({
                    segment: key,
                    pnl: parseFloat(data.pnl.toFixed(4)),
                    trade_count: data.trades
                }))
                };
            } catch (err) {
                console.error("[SUPABASE ERROR] Error during queryTradeLedger execution:", err.message);
                return { error: `Exception during queryTradeLedger: ${err.message}` };
            }
          }
        }),

        readCoreMemory: tool({
          description: 'Reads past AI reflection lessons (Agentic Memory) for the current tenant. Returns lessons the AI wrote after previous trades — win/loss breakdowns, market conditions, and the lesson learned. Useful for the AI to reference its own past reasoning during strategy discussions.',
          parameters: z.object({
            asset: z.string().optional().describe('Filter by asset symbol, e.g., BTC-PERP. Leave undefined for all assets.'),
            win_loss: z.enum(['WIN', 'LOSS']).optional().describe('Filter by outcome: WIN or LOSS. Leave undefined for both.'),
            limit: z.number().min(1).max(50).optional().default(10).describe('Number of lessons to return (max 50).')
          }),
          execute: async ({ asset, win_loss, limit }) => {
            let query = supabase
              .from('hermes_core_memory')
              .select('id, asset, win_loss, tools_used, lesson_learned, entry_price, exit_price, pnl, execution_mode, regime_at_close, created_at')
              .eq('tenant_id', tenantId)
              .order('created_at', { ascending: false })
              .limit(limit || 10);
            if (asset) query = query.eq('asset', asset);
            if (win_loss) query = query.eq('win_loss', win_loss);
            const { data, error } = await Promise.race([
              query,
              new Promise((_, reject) => setTimeout(() => reject(new Error('Query timeout')), 10000))
            ]);
            if (error) return { error: `Failed to read core memory: ${error.message}` };
            if (!data || data.length === 0) {
              return { message: 'No core memory lessons found for the given filters.', lessons: [] };
            }
            return { lessons: data, total: data.length };
          }
        }),

        manageStrategy: tool({
          description: 'Creates or updates a strategy config row for the CURRENT tenant. Always upserts by (tenant_id, asset, strategy). Strategy name MUST be non-blank. '
            + 'REGIME-CONDITIONAL EXITS (AM53): `parameters` MAY include a `regime_params` map keyed by regime — TREND | CHOP | ACCUMULATION | DISTRIBUTION — whose entries may contain ONLY exit keys: tp_percent, sl_percent, tripwire_percent, trail_step_percent. '
            + 'Sizing/leverage/market_type/macro_tf/trigger_tf/veto_cooldown_minutes are GLOBAL and may NOT appear inside a regime_params entry (the deploy gate rejects them). '
            + 'The sniper resolves the map from the TF-invariant canon regime at signal time and LOCKS the resolved exits at entry (no mid-trade retuning). '
            + 'Propose regime maps ONLY from measured backtest regime_breakdowns, and state which regime each entry is backed by (n, win rate). Do not invent regime tuning without evidence.',
          parameters: z.object({
            asset: z.string().min(1).describe('The asset symbol, e.g., DOGE-PERP-INTX. Required.'),
            strategy: z.string().describe('Canonical strategy name (matches the filename in lib/strategies). Must be non-blank.'),
            version: z.string().describe('The version number, e.g., v1.0 or v1.1'),
            execution_mode: z.enum(['LIVE', 'PAPER']).optional(),
            is_active: z.boolean().optional(),
            parameters: z.record(z.any()).optional(),
            reasoning: z.string().describe('Technical reasoning for this deployment or mutation.')
          }),
          execute: async (args) => {
            // 🛡️ DEFENSE 1: normalize + validate strategy name.
            const rawStrategy = (args.strategy || '').toString().trim();
            if (!rawStrategy) {
              return { success: false, error: 'Refused: strategy name is required and cannot be blank. Pass the exact strategy filename (e.g. "wld_trend_v1") in the `strategy` field.' };
            }
            const rawAsset = (args.asset ?? '').toString().trim();
            if (!rawAsset) {
              return { success: false, error: 'Refused: asset is required and cannot be blank.' };
            }
            // 🛡️ DEFENSE 2: tenant must be resolved. We never write strategy rows
            // without a verified tenantId (we already enforce 401 above, but be paranoid).
            if (!tenantId) {
              return { success: false, error: 'Refused: no tenant context. Re-authenticate and try again.' };
            }

            // 🛡️ DEFENSE 3: dedupe consecutive identical calls within a short window.
            // streamText with maxSteps=5 often emits manageStrategy twice (v1.0 then v1.1)
            // in the same turn; without this guard the second call double-writes the row.
            const key = dedupeKey(tenantId, rawAsset, rawStrategy);
            const prev = MANAGE_STRATEGY_DEDUPE.get(key);
            if (prev && Date.now() - prev.ts < MANAGE_STRATEGY_DEDUPE_TTL_MS) {
              return { success: true, deduped: true, message: `Strategy ${rawStrategy} on ${rawAsset} was just written; ignoring duplicate within ${MANAGE_STRATEGY_DEDUPE_TTL_MS}ms.` };
            }

            const runManage = async () => {
                // Look up by canonical key (tenant_id + asset + strategy).
                const { data: existing, error: lookupError } = await supabase
                  .from('strategy_config')
                  .select('id, tenant_id, execution_mode, parameters, is_active')
                  .eq('tenant_id', tenantId)
                  .eq('asset', rawAsset)
                  .eq('strategy', rawStrategy)
                  .maybeSingle();
                if (lookupError) throw lookupError;

                // Merge existing parameters if present, rather than wiping them.
                const existingParams = existing?.parameters || {};
                const incomingParams = args.parameters || {};
                // 🟢 AM72 — sanitize the merged blob: legacy/duplicate-truth keys
                // (execution_mode, market_type, quantity, stop_loss_pct,
                // take_profit_pct) are stripped. execution_mode lives ONLY in the
                // column below.
                const mergedParams = sanitizeParameters({ ...existingParams, ...incomingParams });

                const payload = {
                  tenant_id: tenantId,
                  asset: rawAsset,
                  strategy: rawStrategy,        // ALWAYS the validated non-blank value
                  // Retain existing execution mode if not explicitly changing it, default to PAPER
                  execution_mode: args.execution_mode ?? existing?.execution_mode ?? 'PAPER',
                  is_active: args.is_active ?? (existing?.is_active ?? false),
                  version: args.version || "v1.0",
                  parameters: mergedParams,
                  last_updated: new Date().toISOString(),
                  reasoning: args.reasoning
                };

                let writeResult;
                if (existing) {
                  // Defensive: also constrain by tenant_id to make cross-tenant writes
                  // structurally impossible even if `existing.id` were ever stale.
                  writeResult = await supabase
                    .from('strategy_config')
                    .update(payload)
                    .eq('id', existing.id)
                    .eq('tenant_id', tenantId)
                    .select('id, tenant_id, strategy, asset')
                    .single();
                } else {
                  writeResult = await supabase
                    .from('strategy_config')
                    .insert([payload])
                    .select('id, tenant_id, strategy, asset')
                    .single();
                }
                if (writeResult.error) throw writeResult.error;

                // 🛡️ DEFENSE 4: verify the row that came back is OURS. If the DB
                // somehow returned a row for a different tenant (it shouldn't, but
                // we never want to leak cross-tenant writes), undo and error out.
                const written = writeResult.data;
                if (!written || written.tenant_id !== tenantId) {
                  console.error('[MANAGE STRATEGY SECURITY] Post-write tenant mismatch.', { expected: tenantId, got: written?.tenant_id });
                  if (written?.id) {
                    await supabase.from('strategy_config').delete().eq('id', written.id).eq('tenant_id', written.tenant_id);
                  }
                  return { success: false, error: 'Refused: post-write tenant verification failed. Write reverted.' };
                }

                MANAGE_STRATEGY_DEDUPE.set(key, { ts: Date.now() });
                return { success: true, message: `Strategy ${rawStrategy} on ${rawAsset} updated to ${payload.version}.` };
            };

            try {
                return await Promise.race([
                    runManage(),
                    new Promise((_, reject) => setTimeout(() => reject(new Error('Strategy update timeout')), 10000))
                ]);
            } catch (err) {
                console.error("[SUPABASE ERROR] Error during manageStrategy execution:", err.message);
                return { success: false, error: `Exception during manageStrategy: ${err.message}` };
            }
          },
        }), 

        saveStrategyCode: tool({
          description: 'Saves new JavaScript strategy code to the tenant strategy library. Note: Saving does NOT deploy or activate the strategy. Users must backtest and deploy explicitly in Strategy Studio. Engine contract: run() return is whitelisted to {signal, telemetry} — any tpPrice/slPrice/bracket fields you return are ignored by BOTH the backtester and live execution. Exits are governed by parameters (tp_percent/sl_percent/tripwire/trail), not by code-returned prices. Requires PRO tier or higher.',
          parameters: z.object({
            name: z.string().describe('Canonical strategy slug (3-64 chars, lowercase letters, numbers, and underscores, e.g. "btc_trend_follow_v1"). Required.'),
            code: z.string().describe('Complete JavaScript strategy source code defining `run(macroCandles, triggerCandles, parameters)`. Required.'),
            description: z.string().optional().describe('Short description of the strategy thesis and rules.')
          }),
          execute: async (args) => {
            const { code, description } = args || {};
            if (!tenantId) {
              return { success: false, error: 'Refused: no tenant context found.' };
            }
            // 🟢 PUSH AM54 — identifier aliases: the model is primed by
            // readStrategyLogic to send `strategy_name`, but this tool takes `name`.
            // Accept both; an empty identifier is a PARAM error, never a lookup result.
            const idRes = resolveStrategyIdentifier(args);
            if (!idRes.ok) {
              return { success: false, error: idRes.error };
            }
            const rawName = idRes.name;
            try {
              const currentTier = await getBillingTier(supabase, tenantId);
              if (!hasStudioAccess(currentTier)) {
                return {
                  success: false,
                  error: 'Strategy Studio requires PRO plan or higher. Upgrade at /plans'
                };
              }

              const cleanName = (rawName || '').toString().trim().toLowerCase();
              if (!/^[a-z0-9_]{3,64}$/.test(cleanName)) {
                return {
                  success: false,
                  error: `Invalid strategy name '${cleanName}'. Must match /^[a-z0-9_]{3,64}$/ (3-64 chars, lowercase letters, numbers, underscores).`
                };
              }

              const validation = validateStrategyCode(code);
              if (!validation.ok) {
                return {
                  success: false,
                  error: 'Strategy code validation failed: ' + validation.errors.join(' | '),
                  errors: validation.errors
                };
              }

              // Check existing (tenant_id, name)
              const { data: existing, error: checkError } = await supabase
                .from('strategy_library')
                .select('id, name, version')
                .eq('tenant_id', tenantId)
                .eq('name', cleanName)
                .maybeSingle();

              if (checkError) {
                return { success: false, error: `Database check error: ${checkError.message}` };
              }

              if (existing) {
                return {
                  success: false,
                  error: `Strategy '${cleanName}' already exists with version ${existing.version}. Use updateStrategyCode to update it.`,
                  existing: { name: existing.name, version: existing.version }
                };
              }

              const { data: inserted, error: insertError } = await supabase
                .from('strategy_library')
                .insert([{
                  tenant_id: tenantId,
                  name: cleanName,
                  display_name: cleanName,
                  description: description || null,
                  code,
                  version: 1,
                  visibility: 'private',
                  status: 'draft'
                }])
                .select('id, name, version')
                .single();

              if (insertError) {
                return { success: false, error: `Insert error: ${insertError.message}` };
              }

              await supabase
                .from('strategy_library_versions')
                .insert([{
                  library_id: inserted.id,
                  version: 1,
                  code,
                  change_note: 'Initial version via chat'
                }]);

              return {
                saved: true,
                name: cleanName,
                version: 1,
                studio_url: `/studio?strategy=${cleanName}`,
                note: 'Strategy saved to Strategy Studio library in draft status. It is NOT active or deployed.'
              };
            } catch (err) {
              console.error('[CHAT saveStrategyCode ERROR]', err.message);
              return { success: false, error: `Exception during saveStrategyCode: ${err.message}` };
            }
          }
        }),

        updateStrategyCode: tool({
          // PUSH AM49b — blind-edit guard: read before write.
          description: 'Updates existing JavaScript strategy code in the tenant strategy library, incrementing the version and preserving version history. You MUST call readStrategyLogic first for any library strategy — never rewrite code you haven\'t read. Note: This does NOT deploy or activate the strategy. Engine contract: run() return is whitelisted to {signal, telemetry} — any tpPrice/slPrice/bracket fields you return are ignored by BOTH the backtester and live execution. Exits are governed by parameters (tp_percent/sl_percent/tripwire/trail), not by code-returned prices. Requires PRO tier or higher.',
          parameters: z.object({
            name: z.string().describe('Canonical strategy slug to update (must exist in library). Required.'),
            code: z.string().describe('Updated JavaScript strategy source code defining `run(macroCandles, triggerCandles, parameters)`. Required.'),
            change_note: z.string().optional().describe('Summary of modifications made in this version.')
          }),
          execute: async (args) => {
            const { code, change_note } = args || {};
            if (!tenantId) {
              return { success: false, error: 'Refused: no tenant context found.' };
            }
            // 🟢 PUSH AM54 — identifier aliases (see saveStrategyCode). Never emit
            // "Strategy '' not found" — an empty identifier is a PARAM error.
            const idRes = resolveStrategyIdentifier(args);
            if (!idRes.ok) {
              return { success: false, error: idRes.error };
            }
            const rawName = idRes.name;
            try {
              const currentTier = await getBillingTier(supabase, tenantId);
              if (!hasStudioAccess(currentTier)) {
                return {
                  success: false,
                  error: 'Strategy Studio requires PRO plan or higher. Upgrade at /plans'
                };
              }

              const cleanName = (rawName || '').toString().trim().toLowerCase();
              const { data: existing, error: checkError } = await supabase
                .from('strategy_library')
                .select('id, name, version, code')
                .eq('tenant_id', tenantId)
                .eq('name', cleanName)
                .maybeSingle();

              if (checkError) {
                return { success: false, error: `Database check error: ${checkError.message}` };
              }
              if (!existing) {
                return {
                  success: false,
                  error: `Strategy '${cleanName}' not found in library. Use saveStrategyCode to create it first.`
                };
              }

              const validation = validateStrategyCode(code);
              if (!validation.ok) {
                return {
                  success: false,
                  error: 'Strategy code validation failed: ' + validation.errors.join(' | '),
                  errors: validation.errors
                };
              }

              const oldVersion = existing.version || 1;
              const newVersion = oldVersion + 1;

              const { error: updateError } = await supabase
                .from('strategy_library')
                .update({
                  code,
                  version: newVersion,
                  updated_at: new Date().toISOString()
                })
                .eq('id', existing.id)
                .eq('tenant_id', tenantId);

              if (updateError) {
                return { success: false, error: `Update failed: ${updateError.message}` };
              }

              await supabase
                .from('strategy_library_versions')
                .insert([{
                  library_id: existing.id,
                  version: newVersion,
                  code,
                  change_note: change_note || `Version bump from v${oldVersion} to v${newVersion} via chat`
                }]);

              return {
                saved: true,
                name: cleanName,
                version: newVersion,
                studio_url: `/studio?strategy=${cleanName}`,
                note: `Strategy updated to version ${newVersion}. It is saved to the library and NOT active or deployed.`
              };
            } catch (err) {
              console.error('[CHAT updateStrategyCode ERROR]', err.message);
              return { success: false, error: `Exception during updateStrategyCode: ${err.message}` };
            }
          }
        }),

        runBacktest: tool({
          // PUSH AM49d — product is REQUIRED and passed verbatim; the tool
          // errors loudly if the symbol is unavailable. Never substitute assets.
          description: 'Runs a closed-bar backtest simulation for a strategy from the tenant library. Summarize win_rate, total_pnl_usd, and max_drawdown honestly. Report regime_breakdown in your reply — per-regime win rate is the headline, not just the aggregate. Surface the full trade log link so the user can inspect entries/exits. Compare against previous latest_backtest if one exists. PROPOSE parameter or code changes based on results — NEVER claim deployment or live execution. Saving/running is library-scope only. product is REQUIRED and passed verbatim — echo the product name and first_close in your reply, and sanity-check the price scale matches the product class (BTC ~5 digits, ETH ~4 digits). If the requested symbol is not available the tool errors loudly — never substitute another asset. When tuning exits, state which exit keys you changed and their old→new values in your reply. runBacktest NEVER reads strategy_config or your saved defaults — omitted parameters means ENGINE DEFAULTS (tp 0.05, sl 0.02). If you changed params via manageStrategy, you MUST pass them explicitly in the parameters arg on every run, and echo old→new values in your reply. `parameters` MAY include a `regime_params` map keyed by regime (TREND|CHOP|ACCUMULATION|DISTRIBUTION) whose entries may contain ONLY exit keys: tp_percent, sl_percent, tripwire_percent, trail_step_percent (sizing/leverage/tfs/cooldown are GLOBAL — rejected inside entries). Trades resolved from a map echo exit_source:\'map\' and the run echoes regime_exits_applied; with no map, exit_source:\'base\'. Requires PRO tier or higher.',
          parameters: z.object({
            strategy_name: z.string().describe('Canonical strategy slug in the strategy library (e.g. "btc_trend_follow_v1"). Required.'),
            product: z.string().describe('Target asset product (e.g. "BTC-USD", "DOGE-PERP-INTX"). Required.'),
            macro_tf: z.string().describe('Macro timeframe enum: "ONE_MINUTE", "FIVE_MINUTE", "FIFTEEN_MINUTE", "THIRTY_MINUTE", "ONE_HOUR", "TWO_HOUR", "SIX_HOUR", "ONE_DAY". Required.'),
            trigger_tf: z.string().describe('Trigger timeframe enum: "ONE_MINUTE", "FIVE_MINUTE", "FIFTEEN_MINUTE", "THIRTY_MINUTE", "ONE_HOUR", "TWO_HOUR", "SIX_HOUR", "ONE_DAY". Required.'),
            start: z.string().optional().describe('Start date (ISO date string or epoch seconds). Defaults to 30 days prior to end.'),
            end: z.string().optional().describe('End date (ISO date string or epoch seconds). Defaults to current time.'),
            parameters: z.string().optional().describe('Optional runtime parameter overrides, JSON-ENCODED as a string — e.g. "{\\"sl_percent\\":0.02,\\"tp_percent\\":0.05}". EXIT GEOMETRY IS PARAMETER-GOVERNED — only these keys change simulated exits: tp_percent, sl_percent (DECIMALS: 0.03 = 3%), tripwire_percent, trail_step_percent, trail_activation_percent (defaults 0 = inactive), veto_cooldown_minutes (minutes). Strategy-returned tpPrice/slPrice are NOT consumed by the engine, and ATR-bracket keys (tp_atr_mult, sl_atr_mult, min_tp_percent, min_sl_percent) are INERT dead levers — never tune them expecting exit changes.'),
            regime_labeler: z.enum(['canon', 'proxy', 'struct_v1', 'hybrid_v1']).optional().describe('Backtest-only regime labeler (live trading canon is never changed). Omit = legacy default (canon_bt_v1 when flow rows exist, else proxy_v2_fallback). "struct_v1" = pure exchange-candle TREND_UP / TREND_DOWN / CHOP (works on all venues & tiers). "hybrid_v1" = struct_v1 base plus real taker-flow absorption ACCUMULATION / DISTRIBUTION inside CHOP (requires venue_taker_flow rows for the product; errors loudly if flow coverage is insufficient). Keep parameters omitted for engine-default baseline runs (regime_params maps are canon-keyed).')
          }),
          execute: async (toolArgs) => {
            const { strategy_name, product, macro_tf, trigger_tf, start, end, parameters: args_parameters, asset, symbol, regime_labeler } = toolArgs || {};
            if (!tenantId) {
              return { success: false, error: 'Refused: no tenant context found.' };
            }
            // PUSH AM49d — the manual OpenRouter loop does not enforce zod, so the
            // model may send the asset under a different key. Accept aliases
            // defensively; if still empty the service throws BAD_REQUEST loudly
            // (no silent BTC fallback).
            const resolvedProduct = product || asset || symbol;
            // 🟢 PUSH AM54 — tool-arg integrity: the manual OpenRouter loop does NOT
            // enforce zod, so `parameters` can arrive as a JSON STRING. A truthy string
            // passes `parameters || {}`, the strategy's destructuring gets nothing, and
            // the run silently replicates defaults byte-for-byte (the tuning channel
            // appears dead). Normalize here and echo what we received so the model can
            // self-correct in-turn.
            const paramNorm = normalizeParametersArg(args_parameters);
            if (!paramNorm.ok) {
              return { success: false, error: paramNorm.error };
            }
            const parameters = paramNorm.parameters;
            const parametersReceivedType = paramNorm.receivedType;
            const parametersNormalizedFromString = paramNorm.normalizedFromString;
            try {
              const currentTier = await getBillingTier(supabase, tenantId);
              if (!hasStudioAccess(currentTier)) {
                return {
                  success: false,
                  error: 'Strategy Studio backtesting requires PRO plan or higher. Upgrade at /plans'
                };
              }

              // AM82 — empty-args diagnostic: when the model emits an empty tool-call
              // arguments object, say so EXPLICITLY (with received keys) instead of a
              // bare regex error, so the model can self-heal by re-emitting in one turn.
              const argsEmpty = !toolArgs || Object.keys(toolArgs).length === 0;
              const recvKeys = toolArgs ? Object.keys(toolArgs).join(', ') : '(none)';
              const rawName = strategy_name || (toolArgs && (toolArgs.strategy || toolArgs.name)) || '';
              const cleanName = (rawName || '').toString().trim().toLowerCase();
              if (!/^[a-z0-9_]{3,64}$/.test(cleanName)) {
                return {
                  success: false,
                  error: 'Invalid strategy name "' + cleanName + '". Must match /^[a-z0-9_]{3,64}$/.'
                    + (argsEmpty
                      ? ' TOOL-ARGS WARNING [marker AM82d-00b694b]: the arguments object arrived EMPTY in transit — re-emit this tool call with all arguments populated (strategy_name, product, macro_tf, trigger_tf). Do not narrate the values in prose; put them IN the arguments.'
                      : ' Received argument keys: [' + recvKeys + '].')
                };
              }

              const nowIso = new Date().toISOString();
              const defaultStartIso = new Date(Date.now() - 30 * 86400 * 1000).toISOString();
              const actualEnd = end || nowIso;
              const actualStart = start || defaultStartIso;

              // 🟢 PUSH AM63 (Push 3) — resolve the config's venue so the Coinbase-only
              // guard INFORMS (loud refusal in the reply) rather than silently running.
              // The select MUST include `exchange` — a select that omits it treats every
              // config as coinbase (the exact silent-stamp bug Push 2 shipped). Fresh
              // query by strategy_name + tenant_id; default 'coinbase' when absent.
              let configExchange = 'coinbase';
              try {
                const { data: cfgRow } = await supabase
                  .from('strategy_config')
                  .select('exchange')
                  .eq('tenant_id', tenantId)
                  .eq('strategy', cleanName)
                  .limit(1)
                  .maybeSingle();
                if (cfgRow?.exchange) configExchange = String(cfgRow.exchange).toLowerCase();
              } catch (e) {
                console.warn('[CHAT runBacktest] exchange lookup failed:', e.message);
              }

              const result = await runBacktestForTenant(supabase, tenantId, {
                strategy_name: cleanName,
                product: resolvedProduct,
                exchange: configExchange,
                macro_tf,
                trigger_tf,
                start: actualStart,
                end: actualEnd,
                parameters: parameters || {},
                regime_labeler: regime_labeler || undefined
              });

              const trades = result.trades || [];
              const sortedByPnl = [...trades].sort((a, b) => (a.pnl_usd || 0) - (b.pnl_usd || 0));
              const worst_trades = sortedByPnl.slice(0, 3);
              const best_trades = [...sortedByPnl].reverse().slice(0, 3);

              return {
                run_id: result.run_id,
                summary: result.summary,
                // PUSH AM49d — provenance echo so the model can self-verify
                // price scale before presenting numbers.
                product: result.product,
                first_close: result.first_close,
                // 🟢 PUSH AM54 — echo exactly what the platform received for
                // `parameters` so the model can self-correct in-turn.
                parameters_received_type: parametersReceivedType,
                parameters_normalized_from_string: parametersNormalizedFromString,
                // AM58 5b — self-diagnosing echo: when NO parameters were passed,
                // state the effective engine defaults so the model can self-correct.
                ...(parametersReceivedType === 'undefined'
                  ? { parameters_effective: 'ENGINE DEFAULTS (tp 0.05, sl 0.02) — none were passed; pass parameters to test changes' }
                  : {}),
                worst_trades,
                best_trades,
                studio_url: '/studio?strategy=' + cleanName + '&run=' + (result.run_id || ''),
                note: 'visual replay is in the Studio Backtest tab'
              };
            } catch (err) {
              console.error('[CHAT runBacktest ERROR]', err.message);
              return {
                success: false,
                error: 'Backtest failed: ' + err.message
              };
            }
          }
        }),

        readBacktestResults: tool({
          description: 'Reads the latest backtest results for a strategy from the tenant library (or public library). Returns summary, notable trades, and execution date. Requires PRO tier or higher.',
          parameters: z.object({
            strategy_name: z.string().describe('Canonical strategy slug in the strategy library. Required.')
          }),
          execute: async ({ strategy_name }) => {
            if (!tenantId) {
              return { success: false, error: 'Refused: no tenant context found.' };
            }
            try {
              const currentTier = await getBillingTier(supabase, tenantId);
              if (!hasStudioAccess(currentTier)) {
                return {
                  success: false,
                  error: 'Strategy Studio requires PRO plan or higher. Upgrade at /plans'
                };
              }

              const cleanName = (strategy_name || '').toString().trim().toLowerCase();
              const { data: strat, error } = await supabase
                .from('strategy_library')
                .select('name, version, status, latest_backtest')
                .eq('name', cleanName)
                .or('tenant_id.eq.' + tenantId + ',visibility.eq.public')
                .order('updated_at', { ascending: false })
                .limit(1)
                .maybeSingle();

              if (error) {
                return { success: false, error: 'Database lookup error: ' + error.message };
              }

              if (!strat || !strat.latest_backtest) {
                return {
                  error: 'No backtest on record for ' + cleanName + '. Run one first.'
                };
              }

              const lb = strat.latest_backtest;
              const trades = lb.trades || [];
              const notableTrades = trades.slice(-10);

              return {
                strategy_name: strat.name,
                version: strat.version,
                status: strat.status,
                executed_at: lb.executed_at,
                product: lb.product,
                macro_tf: lb.macro_tf,
                trigger_tf: lb.trigger_tf,
                summary: lb.summary,
                notable_trades: notableTrades,
                total_trades_count: trades.length,
                studio_url: '/studio?strategy=' + cleanName
              };
            } catch (err) {
              console.error('[CHAT readBacktestResults ERROR]', err.message);
              return { success: false, error: 'Exception reading backtest results: ' + err.message };
            }
          }
        }),

        readParamPriors: tool({
          // PUSH AM51 — measured per-regime param priors from past backtests.
          // CONTEXT-ONLY: these are evidence for tuning proposals, never a veto
          // authority. Propose regime maps only with measured backing.
          description: 'Reads measured per-regime parameter priors for a library strategy (from past backtest runs). Returns win rate / expectancy / profit factor per regime with sample size n. CONTEXT ONLY for tuning proposals — never a veto authority; propose regime maps only with measured backing. Requires PRO tier or higher.',
          parameters: z.object({
            strategy_name: z.string().describe('Canonical strategy slug in the strategy library. Required.'),
            regime: z.string().optional().describe('Optional canon regime filter (TREND/CHOP/ACCUMULATION/DISTRIBUTION). Omit for all regimes.')
          }),
          execute: async ({ strategy_name, regime }) => {
            if (!tenantId) {
              return { success: false, error: 'Refused: no tenant context found.' };
            }
            try {
              const currentTier = await getBillingTier(supabase, tenantId);
              if (!hasStudioAccess(currentTier)) {
                return { success: false, error: 'Strategy Studio requires PRO plan or higher. Upgrade at /plans' };
              }

              const cleanName = (strategy_name || '').toString().trim().toLowerCase();
              const { data: strat, error: stratErr } = await supabase
                .from('strategy_library')
                .select('id, name, version')
                .eq('name', cleanName)
                .or('tenant_id.eq.' + tenantId + ',visibility.eq.public')
                .order('updated_at', { ascending: false })
                .limit(1)
                .maybeSingle();

              if (stratErr) return { success: false, error: 'Database lookup error: ' + stratErr.message };
              if (!strat) return { error: 'No library strategy named ' + cleanName + '.' };

              const since = new Date(Date.now() - 90 * 86400 * 1000).toISOString();
              let query = supabase
                .from('strategy_param_priors')
                .select('regime, params, metrics, n, source, regime_proxy_version, updated_at')
                .eq('tenant_id', tenantId)
                .eq('library_id', strat.id)
                .gte('n', 10)
                .gte('updated_at', since)
                .order('n', { ascending: false });
              if (regime) query = query.eq('regime', String(regime).toUpperCase());

              const { data: priors, error } = await query;
              if (error) return { success: false, error: 'Database lookup error: ' + error.message };
              if (!priors || !priors.length) {
                return {
                  strategy_name: strat.name,
                  priors: [],
                  note: 'insufficient n — no regime has >= 10 measured samples in the last 90d.'
                };
              }

              return {
                strategy_name: strat.name,
                library_version: strat.version,
                priors: priors.map((p) => ({
                  regime: p.regime,
                  n: p.n,
                  metrics: p.metrics,
                  params: p.params,
                  regime_proxy_version: p.regime_proxy_version,
                  source: p.source,
                  updated_at: p.updated_at
                })),
                note: 'Context only — never a veto authority. Propose maps only with measured backing.'
              };
            } catch (err) {
              console.error('[CHAT readParamPriors ERROR]', err.message);
              return { success: false, error: 'Exception reading param priors: ' + err.message };
            }
          }
        }),

        readStrategyLogic: tool({
          // PUSH AM49b — reads built-in files OR library strategies (chat-created).
          description: 'Reads a strategy\'s source — built-in files or library strategies (chat-created). Always call this BEFORE updateStrategyCode so edits are surgical, not blind.',
          parameters: z.object({
            fileName: z.string().optional().describe('The name of the strategy file to read, e.g., "doge_hf_scalper_v1.js"'),
            strategy_name: z.string().optional().describe('The name of the strategy to read, e.g., "ORACLE_PRICE_ACTION_V1"')
          }),
          execute: async ({ fileName, strategy_name }) => {
            try {
              const resolvedName = fileName || (strategy_name ? `${strategy_name.toLowerCase()}.js` : '');
              if (!resolvedName) return { error: "Missing fileName or strategy_name" };
              const safeFileName = path.basename(resolvedName);
              const cleanName = safeFileName.toLowerCase().replace('.js', '').trim();
              const finalFileName = `${cleanName}.js`;
              const filePath = path.join(process.cwd(), 'lib', 'strategies', finalFileName);
              
              if (!fs.existsSync(filePath)) {
                // PUSH AM49b — LIBRARY FALLBACK: the name may be a chat-created library
                // strategy, not a built-in file. Read it from strategy_library so the
                // agent never edits code it hasn't seen (no blind/hallucinated rewrites).
                if (!tenantId) {
                  return { error: `Strategy file not found: ${finalFileName}. Ensure you are using the exact filename in lowercase.` };
                }
                const { data: libRow, error: libError } = await supabase
                  .from('strategy_library')
                  .select('name, version, code, description, updated_at')
                  .eq('name', cleanName)
                  .or(`tenant_id.eq.${tenantId},visibility.eq.public`)
                  .order('version', { ascending: false })
                  .limit(1)
                  .maybeSingle();
                if (libError) {
                  return { error: `Library lookup failed: ${libError.message}` };
                }
                if (!libRow) {
                  return { error: `Strategy file not found: ${finalFileName}. Ensure you are using the exact filename in lowercase.` };
                }
                return {
                  success: true,
                  source: 'library',
                  fileName: `${cleanName}.js`,
                  name: libRow.name,
                  version: libRow.version,
                  architecture: libRow.code,
                  description: libRow.description || null,
                  updated_at: libRow.updated_at
                };
              }
              
              const code = fs.readFileSync(filePath, 'utf8');
              return { success: true, source: 'file', fileName: finalFileName, architecture: code };
            } catch (err) {
              return { error: `Failed to read file: ${err.message}` };
            }
          }
        }),

        fetchHistoricalData: tool({
          description: 'Fetches historical OHLC candles from Coinbase.',
          parameters: z.object({
            asset: z.string().optional().describe('The asset symbol, e.g., DOGE-PERP-INTX'),
            symbol: z.string().optional().describe('The asset symbol, e.g., DOGE-PERP-INTX (alias for asset)'),
            granularity: z.union([z.enum(['ONE_MINUTE', 'FIVE_MINUTE', 'FIFTEEN_MINUTE', 'ONE_HOUR', 'ONE_DAY']), z.string()]).optional().describe('Candle granularity: enum string, short string (1m, 1h), or seconds number (60, 300, 900, 3600, 86400). Defaults to ONE_HOUR.'),
            lookback_candles: z.number().max(5000).optional().describe('Total number of candles to fetch. Defaults to 150.'),
            limit: z.number().max(5000).optional().describe('Alias for lookback_candles.')
          }),
          execute: async ({ asset, symbol, granularity = 'ONE_HOUR', lookback_candles, limit }) => {
            const runFetch = async () => {
              const resolvedAsset = asset || symbol;
              if (!resolvedAsset) throw new Error("Missing asset symbol");
              
              const granularityMapping = {
                'ONE_MINUTE': 'ONE_MINUTE', '1m': 'ONE_MINUTE', '60': 'ONE_MINUTE', 60: 'ONE_MINUTE',
                'FIVE_MINUTE': 'FIVE_MINUTE', '5m': 'FIVE_MINUTE', '300': 'FIVE_MINUTE', 300: 'FIVE_MINUTE',
                'FIFTEEN_MINUTE': 'FIFTEEN_MINUTE', '15m': 'FIFTEEN_MINUTE', '900': 'FIFTEEN_MINUTE', 900: 'FIFTEEN_MINUTE',
                'ONE_HOUR': 'ONE_HOUR', '1h': 'ONE_HOUR', '3600': 'ONE_HOUR', 3600: 'ONE_HOUR',
                'ONE_DAY': 'ONE_DAY', '1d': 'ONE_DAY', '86400': 'ONE_DAY', 86400: 'ONE_DAY',
              };
              const resolvedGranularity = granularityMapping[String(granularity).toLowerCase()] || 'ONE_HOUR';
              const resolvedLookback = lookback_candles || limit || 150;
              
              const apiKeyName = process.env.COINBASE_API_KEY;
              const apiSecret = process.env.COINBASE_API_SECRET?.replace(/\\n/g, '\n');
              if (!apiKeyName || !apiSecret) throw new Error("Missing Coinbase Credentials");

              let coinbaseProduct = resolvedAsset.toUpperCase().trim();
              if (!coinbaseProduct.includes('-')) {
                  if (coinbaseProduct.endsWith('USDT')) coinbaseProduct = coinbaseProduct.replace('USDT', '-USDT');
                  else if (coinbaseProduct.endsWith('USD')) coinbaseProduct = coinbaseProduct.replace('USD', '-USD');
                  else if (coinbaseProduct.endsWith('PERP')) coinbaseProduct = coinbaseProduct.replace('PERP', '-PERP-INTX');
              } 
              if (coinbaseProduct.endsWith('-PERP')) coinbaseProduct = coinbaseProduct + '-INTX';

              const apiPath = `/api/v3/brokerage/products/${coinbaseProduct}/candles`;
              let lookbackSeconds = 3600;
              if (resolvedGranularity === 'ONE_MINUTE') lookbackSeconds = 60;
              else if (resolvedGranularity === 'FIVE_MINUTE') lookbackSeconds = 300;
              else if (resolvedGranularity === 'FIFTEEN_MINUTE') lookbackSeconds = 900;
              else if (resolvedGranularity === 'ONE_DAY') lookbackSeconds = 86400;

              let allCandles = [];
              let currentEnd = Math.floor(Date.now() / 1000);
              let candlesLeft = resolvedLookback;

              while (candlesLeft > 0) {
                const batchSize = Math.min(candlesLeft, 300);
                const currentStart = currentEnd - (batchSize * lookbackSeconds);
                const query = `?start=${currentStart}&end=${currentEnd}&granularity=${resolvedGranularity}`;

                const token = generateCoinbaseToken('GET', apiPath, apiKeyName, apiSecret);

                const resp = await cbRequest({ token, method: 'GET', path: `${apiPath}${query}` });
                const data = await resp.json();
                
                if (!resp.ok) throw new Error(`Coinbase API Error: ${JSON.stringify(data)}`);
                if (!data.candles || data.candles.length === 0) break;
                
                allCandles = allCandles.concat(data.candles);
                currentEnd = currentStart;
                candlesLeft -= batchSize;
                await new Promise(resolve => setTimeout(resolve, 50));
              }
              
              const formattedCandles = allCandles.map(c => ({ close: parseFloat(c.close), high: parseFloat(c.high), low: parseFloat(c.low), volume: parseFloat(c.volume) })).reverse();
              return { asset: coinbaseProduct, granularity: resolvedGranularity, data: formattedCandles.slice(-500) };
            };

            try {
              return await Promise.race([
                runFetch(),
                new Promise((_, reject) => setTimeout(() => reject(new Error('Historical data fetch timeout')), 25000))
              ]);
            } catch (err) {
              return { error: err.message };
            }
          }
        }),

        runOptimizer: tool({
          description: 'Triggers the genetic optimizer.',
          parameters: z.object({}),
          execute: async () => {
            const runOpt = async () => {
              const host = req.headers.host || process.env.VERCEL_URL || 'localhost:3000';
              const protocol = host.includes('localhost') ? 'http' : 'https';
              const url = `${protocol}://${host}/api/genetic-optimizer`;
              
              // 🔒 Pass the tenant_id so the optimizer only touches THIS tenant's strategies.
              const resp = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ tenant_id: tenantId })
              });
              if (!resp.ok) {
                  const errorText = await resp.text();
                  throw new Error(`Server returned ${resp.status}: ${errorText}`);
              }
              return await resp.json();
            };

            try {
              const result = await Promise.race([
                runOpt(),
                new Promise((_, reject) => setTimeout(() => reject(new Error('Optimizer trigger timeout')), 15000))
              ]);
              return { success: true, data: result };
            } catch (e) {
              return { success: false, error: e.message };
            }
          },
        }),

        // --- ONBOARDING TOOLS ---

        redirectToSettings: tool({
          description: 'Redirects the Quick Start Guide to highlight the Settings button and API key entry fields. Use this instead of asking users to paste keys in chat.',
          parameters: z.object({
            stepId: z.string().describe('The Quick Start step to jump to: "settings", "settings-key-name", "settings-key-secret", or "settings-save"')
          }),
          execute: async ({ stepId }) => {
            // This is a client-side action — we return the instruction and the frontend handles the jump
            return { success: true, message: `Navigating to step: ${stepId}`, stepId };
          }
        }),

        // 🟢 AM74 — AGENT-GUIDED TOUR. Proposes a UI action to the client (open the
        // matrix / highlight an element / jump the Quick Start guide). ONBOARDING
        // ONLY — the trade-decision path must never emit UI directives. The action
        // is streamed as a ui_action NDJSON event (no-op for legacy text clients).
        proposeUiAction: tool({
          description: 'Proposes a UI action to guide the user during onboarding: open the market matrix, highlight an element, or jump the Quick Start guide to a step. Ask the user before proposing. Onboarding only.',
          parameters: z.object({
            action: z.enum(['open_matrix', 'highlight', 'jump_step']).describe('The UI action to perform'),
            selector: z.string().optional().describe('CSS selector for highlight'),
            stepId: z.string().optional().describe('Quick Start step id for jump_step')
          }),
          execute: async ({ action, selector, stepId }) => {
            emit({ type: 'ui_action', action, selector: selector || null, stepId: stepId || null });
            return { success: true, message: `Proposed UI action: ${action}` };
          }
        }),

        fetchRealBalance: tool({
          description: 'Fetches the real account balance from Coinbase using the tenant\'s stored API keys.',
          parameters: z.object({}),
          execute: async () => {
            try {
              let apiKeyName, apiSecret;
              try {
                const { retrieveAPIKey } = await import('../../lib/secrets-manager');
                const secrets = await retrieveAPIKey(supabase, tenantId, 'COINBASE');
                apiKeyName = secrets.apiKey;
                apiSecret = secrets.apiSecret;
              } catch (keyErr) {
                console.warn('[ONBOARDING] No tenant keys in vault:', keyErr.message);
                return { error: 'No API keys configured in Settings. Please configure Coinbase API keys in the Settings panel first.' };
              }

              if (!apiKeyName || !apiSecret) {
                return { error: 'No API keys configured. Ask the user to enter their balance manually.' };
              }
              
              const generateToken = (method, path) => generateCoinbaseToken(method, path, apiKeyName, apiSecret);

              // Fetch CFM futures balance
              const cfmPath = '/api/v3/brokerage/cfm/balance_summary';
              const cfmResp = await cbRequest({ token: `${generateToken('GET', cfmPath)}`, method: 'GET', path: `${cfmPath}` });

              if (cfmResp.ok) {
                const cfmData = await cfmResp.json();
                const balance = cfmData.balance_summary?.total_balance?.value ||
                                cfmData.balance_summary?.total_usd_balance?.value ||
                                cfmData.balance_summary?.futures_margin_balance?.value || 0;
                if (parseFloat(balance) > 0) {
                  return { balance: parseFloat(balance), currency: 'USD', source: 'coinbase_cfm' };
                }
              }

              // Fallback: fetch spot USD balance
              const spotPath = '/api/v3/brokerage/accounts';
              const spotResp = await cbRequest({ token: `${generateToken('GET', spotPath)}`, method: 'GET', path: `${spotPath}` });

              if (spotResp.ok) {
                const spotData = await spotResp.json();
                const usdAccounts = spotData.accounts?.filter(a => a.currency === 'USD' || a.currency === 'USDC') || [];
                const balance = usdAccounts.reduce((sum, acc) => sum + parseFloat(acc.available_balance.value), 0);
                if (parseFloat(balance) > 0) {
                  return { balance: parseFloat(balance), currency: 'USD', source: 'coinbase_spot' };
                }
              }

              return { error: 'Could not fetch balance from Coinbase. Ask the user to enter it manually.' };
            } catch (err) {
              console.error('[ONBOARDING] fetchRealBalance error:', err.message);
              return { error: 'Could not connect to Coinbase. Ask the user to enter their balance manually.' };
            }
          }
        }),

        saveRiskAssessment: tool({
          description: 'Saves the completed risk assessment data to the tenant settings. Call this after ALL questions are answered.',
          parameters: z.object({
            accountBalanceUsd: z.number().describe('Total account/margin balance in USD'),
            riskPerTradePercent: z.number().describe('Risk per trade as percentage (e.g., 2 for 2%)'),
            maxPositionSizeUsd: z.number().describe('Maximum position size per trade in USD'),
            maxLeverage: z.number().describe('Maximum leverage (1-100)'),
            dailyRoiTargetUsd: z.number().describe('Daily profit target in USD (e.g., 1000 means aim for $1000/day)'),
            maxConcurrentTrades: z.number().optional().describe('Maximum concurrent trades'),
            allowedAssets: z.string().optional().describe('Comma-separated list of allowed assets, or "all"'),
            // 🟢 AM74 — jurisdiction moved here from the legal modal (Q0). Optional so
            // an older client that omits it still saves the rest of the profile.
            jurisdiction: z.enum(['US', 'UK', 'EU', 'OTHER']).optional().describe('Trading jurisdiction (Q0)')
          }),
          execute: async (args) => {
            try {
              const allowedAssetsArray = args.allowedAssets && args.allowedAssets.toLowerCase() !== 'all'
                ? args.allowedAssets.split(',').map(s => s.trim().toUpperCase())
                : null;

              const { error } = await supabase
                .from('tenant_settings')
                .upsert({
                  tenant_id: tenantId,
                  account_balance_usd: args.accountBalanceUsd,
                  risk_per_trade_percent: args.riskPerTradePercent,
                  max_position_size_usd: args.maxPositionSizeUsd,
                  max_leverage: args.maxLeverage,
                  daily_roi_target_usd: args.dailyRoiTargetUsd,
                  max_concurrent_trades: args.maxConcurrentTrades || 3,
                  allowed_assets: allowedAssetsArray,
                  // 🟢 AM74 — persist the Q0 jurisdiction when supplied.
                  ...(args.jurisdiction ? { jurisdiction: args.jurisdiction } : {}),
                  risk_assessment_complete: true,
                  risk_assessment_data: JSON.stringify({ completed_at: new Date().toISOString(), answers: args }),
                  updated_at: new Date().toISOString()
                }, { onConflict: 'tenant_id' });

              if (error) throw error;
              return { success: true, message: 'Risk assessment saved successfully!' };
            } catch (err) {
              console.error('[ONBOARDING] saveRiskAssessment error:', err.message);
              return { success: false, error: 'Failed to save risk assessment. Please try again.' };
            }
          }
        }),

        getGuideImage: tool({
          description: 'Returns the annotated screenshot URL for a specific Coinbase API setup step.',
          parameters: z.object({
            step: z.number().describe('The step number (1-4)')
          }),
          execute: async ({ step }) => {
            const { getGuideStep } = await import('../../lib/coinbase-guide-steps');
            const guideStep = getGuideStep(step);
            if (!guideStep) return { error: `Step ${step} not found. Valid steps are 1-4.` };
            return {
              imageUrl: guideStep.image,
              title: guideStep.title,
              instruction: guideStep.instruction,
              step: guideStep.step,
              totalSteps: 4
            };
          }
        }),

        getCoinbaseAffiliateLink: tool({
          description: 'Returns the Coinbase affiliate signup link for users who need to create an account.',
          parameters: z.object({}),
          execute: async () => {
            const { getCoinbaseAffiliateLink } = await import('../../lib/constants');
            return { url: getCoinbaseAffiliateLink('onboarding_chat') };
          }
        }),
    };

    let fullText;
    // PUSH AM52b2 — post-hoc tool ticker. Collect one line per tool call from
    // whichever branch runs, then prepend to the final text.
    const tickerLines = [];
    // PUSH AM57c — guardrail: mark each toolCallId emitted at tool-call START
    // so onStepFinish never double-emits if experimental_onToolCallStart fires.
    const emittedCallIds = new Set();
    // PUSH AM57b — capture the runBacktest studio_url so the inline theater
    // card renders even if the model forgets to echo the link.
    const studioUrls = [];
    if (activeModel.provider === 'openrouter') {
      fullText = await callOpenRouterWithTools(
        activeModel,
        systemPrompt,
        safeMessages,
        tools,
        tickerLines,
        studioUrls,
        emit,
        data?.source === 'discord' || data?.source === 'discord_text'
      );
    } else {
      const google = createGoogleGenerativeAI({
        apiKey: activeModel.apiKey || process.env.GEMINI_API_KEY,
      });
      const modelInstance = google(activeModel.model);
      const result = await streamText({
        model: modelInstance,
        system: systemPrompt,
        messages: safeMessages,
        maxSteps: CHAT_MAX_STEPS,
        stopWhen: stepCountIs(CHAT_MAX_STEPS),
        timeout: { totalMs: 290000 },
        tools: tools,
        // PUSH AM57c — emit the ticker at tool-call START (before execution).
        experimental_onToolCallStart: (event) => {
          const tc = event?.toolCall;
          if (!tc) return;
          const line = formatToolTicker(tc.toolName, tc.input);
          tickerLines.push(line);
          if (tc.toolCallId) emittedCallIds.add(tc.toolCallId);
          emit({ type: 'ticker', line, callId: tc.toolCallId || null });
        },
        onStepFinish: (step) => {
          const calls = step?.toolCalls || [];
          for (const tc of calls) {
            // PUSH AM57c — fallback: only emit post-hoc if the start callback
            // did not already fire for this call (experimental_ APIs can be
            // renamed/flaky between minor versions).
            if (tc.toolCallId && emittedCallIds.has(tc.toolCallId)) continue;
            // AI SDK v6: tool call args live on `input` (not `args`).
            const line = formatToolTicker(tc.toolName, tc.input);
            tickerLines.push(line);
            emit({ type: 'ticker', line, callId: tc.toolCallId || null });
          }
          // PUSH AM57b — capture runBacktest studio_url (v6: `output`).
          const results = step?.toolResults || [];
          for (const tr of results) {
            if (tr?.toolName === 'runBacktest') {
              const out = tr.output ?? tr.result;
              if (out?.studio_url) {
                studioUrls.push(out.studio_url);
                // PUSH AM57c — pair the replay card with its ticker chip.
                emit({ type: 'run', url: out.studio_url, callId: tr.toolCallId || null });
              }
            }
          }
        }
      });
      fullText = await result.text;
    }

    const ticker = dedupeTickerLines(tickerLines);
    // PUSH AM57b/AM57c — guarantee EVERY runBacktest studio_url is present so
    // the chat client can render one inline replay card per run. The AM57b
    // version appended only the last URL, so multi-run tuning episodes lost
    // all but the final replay.
    let finalText = fullText;
    const missingUrls = studioUrls.filter((u) => u && !finalText.includes(u));
    if (missingUrls.length) {
      finalText = `${finalText}\n\n${missingUrls.join('\n')}`;
    }

    if (wantsNdjson) {
      // PUSH AM57c — tickers already streamed live; do NOT prepend them to the
      // final text or the client renders them twice. Emit any run URLs the
      // safety net added (covers runs whose tool result lacked a callId).
      for (const u of missingUrls) emit({ type: 'run', url: u, callId: null });
      emit({ type: 'final', text: finalText });
      res.end();
    } else {
      const body = ticker.length ? `${ticker.join('\n')}\n\n${finalText}` : finalText;
      res.setHeader('Content-Type', 'text/plain');
      res.write(body);
      res.end();
    }

  } catch (err) {
    console.error("====== FULL CHAT FAULT ENCOUNTERED ======");
    console.error("MESSAGE:", err.message);

    // PUSH AM57c — once ndjson headers are sent we cannot switch to a JSON 500;
    // emit an error event line instead.
    if (ndjsonStarted) {
      try { emit({ type: 'error', message: err.message }); } catch (e) {}
      return res.end();
    }

    return res.status(500).json({ 
      error: err.message, 
      details: err.cause ? String(err.cause) : "No underlying cause provided by SDK" 
    });
  }
}

// ── OpenRouter Tool Loop ──
async function callOpenRouterWithTools(activeModel, systemPrompt, messages, tools, tickerLines = [], studioUrls = [], emit = () => {}, isDiscordSource = false) {
  const baseUrl = process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1';

  // Convert Vercel AI SDK messages to OpenAI format
  function toOpenAiMessages(msgs) {
    const result = [];
    if (systemPrompt) result.push({ role: 'system', content: systemPrompt });
    for (const m of msgs) {
      if (m.role === 'tool') {
        result.push({ role: 'tool', tool_call_id: m.toolCallId, content: String(m.content) });
      } else {
        result.push({ role: m.role, content: m.content || '' });
      }
    }
    return result;
  }

  // Convert tool definitions to OpenAI format
  function toOpenAiTools(toolDefs) {
    return Object.entries(toolDefs).map(([name, def]) => {
      let parameters = def.parameters;
      // AM82b — ROOT CAUSE of "Invalid strategy name ''" / empty tool args: this
      // branch used to REPLACE every zod schema with { type:'object', properties:{} },
      // telling the model the tool takes NO arguments. Models obeyed the (empty)
      // schema and emitted {} — while narrating the real payload in prose.
      // Convert the zod schema to a real JSON schema instead (zod v3-compatible).
      if (name === 'runBacktest') {
        try {
          const zPkg = JSON.parse(fs.readFileSync(require.resolve('zod/package.json'), 'utf8'));
          var __dbg = { zodVer: zPkg.version, typeName: parameters?._def?.typeName, hasStandard: parameters ? ('~standard' in parameters) : null, keys: Object.keys(parameters || {}).slice(0, 8) };
        } catch (e) { var __dbg = { dbgErr: e.message }; }
        console.log('[CHAT dbg]', JSON.stringify(__dbg));
      }
      if (parameters && typeof parameters._def !== 'undefined') {
        let converted = null;
        // 1st: AI SDK's own converter (asSchema) — canonical for this framework
        // version, identical to what the streamText branch uses.
        try {
          const j = asSchema(parameters).jsonSchema;
          if (j && Object.keys(j.properties || {}).length) converted = j;
        } catch (e) { /* fall through */ }
        // 2nd: zod-to-json-schema (v3-native)
        if (!converted) {
          try {
            const j = zodToJsonSchema(parameters, { $refStrategy: 'none' });
            if (j && Object.keys(j.properties || {}).length) converted = j;
          } catch (e) { /* fall through */ }
        }
        if (converted) {
          parameters = converted;
        } else {
          console.warn(`[CHAT tools] schema conversion produced no properties for ${name} — sending empty schema`);
          parameters = { type: 'object', properties: {} };
        }
      }
      return {
        type: 'function',
        function: {
          name,
          description: def.description,
          parameters, // AM82g — THE bug: this used to ship `def.parameters` (the raw zod object), so JSON.stringify serialized zod internals (~196 bytes, no properties) and every model received a schemaless tool → emitted {} args. All conversion work above was being discarded at this line.
        },
      };
    });
  }

  const openAiMessages = toOpenAiMessages(messages);
  const openAiTools = Object.keys(tools).length > 0 ? toOpenAiTools(tools) : undefined;

  let currentMessages = [...openAiMessages];

  // Optional Vercel env override for Discord/relay calls only (never mutates global app_config / trade oracle).
  const modelOverride = (isDiscordSource && process.env.CHAT_DISCORD_MODEL)
    ? String(process.env.CHAT_DISCORD_MODEL).trim()
    : '';
  const orModel = modelOverride || activeModel.model;

  // AM82d — payload audit: one line per OpenRouter call, visible in Vercel logs.
  console.log('[CHAT payload]', JSON.stringify({
    model: orModel,
    model_overridden: Boolean(modelOverride),
    systemChars: (systemPrompt || '').length,
    msgCount: currentMessages.length,
    tools: (openAiTools || []).map(t => ({
      name: t.function.name,
      paramsBytes: JSON.stringify(t.function.parameters || {}).length,
      propCount: Object.keys((t.function.parameters || {}).properties || {}).length,
    })),
  }));
  for (let step = 0; step < CHAT_MAX_STEPS; step++) {
    // Per-step hard abort (65s) + at most one retry on timeout/429/5xx/network error so a
    // stalled upstream provider can never hang the request until Vercel's 300s kill.
    let resp = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      const tCall = Date.now();
      console.log(`[CHAT OR] step ${step} attempt ${attempt} start (model=${orModel}, msgs=${currentMessages.length})`);
      try {
        const r = await fetch(`${baseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${activeModel.apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model: orModel,
            messages: currentMessages,
            ...(openAiTools ? { tools: openAiTools, tool_choice: 'auto' } : {}),
            // AM82c — OpenRouter routes the same model id across upstream providers;
            // several documented ones mangle or empty tool-call arguments (friendli,
            // inference-net, makora, morph, primeintellect, reka, relace, wafer —
            // community-pinned, r/openrouter 2026-12). Route to first-party hosts.
            provider: { ignore: ['friendli', 'inference-net', 'makora', 'morph', 'primeintellect', 'reka', 'relace', 'wafer'] },
          }),
          signal: AbortSignal.timeout(65000),
        });

        if (!r.ok) {
          const errText = await r.text();
          if (attempt === 1 && (r.status === 429 || r.status >= 500)) {
            console.warn(`[CHAT OR] step ${step} status ${r.status} (${Date.now() - tCall}ms) — retrying once in 4s`);
            await new Promise((resolve) => setTimeout(resolve, 4000));
            continue;
          }
          throw new Error(`OpenRouter API error ${r.status}: ${errText.slice(0, 600)}`);
        }

        resp = r;
        console.log(`[CHAT OR] step ${step} llm response headers ok in ${Date.now() - tCall}ms — parsing body`);
        break;
      } catch (fetchErr) {
        const reason = fetchErr?.name === 'TimeoutError' || fetchErr?.name === 'AbortError'
          ? 'OpenRouter fetch aborted/timed out after 65s'
          : (fetchErr?.message || String(fetchErr));
        if (attempt === 1 && !reason.startsWith('OpenRouter API error 4')) {
          console.warn(`[CHAT OR] step ${step} attempt 1 failed (${reason}) — retrying once in 4s`);
          await new Promise((resolve) => setTimeout(resolve, 4000));
          continue;
        }
        throw new Error(`OpenRouter step ${step} failed: ${reason}`);
      }
    }

    const data = await resp.json();
    console.log(`[CHAT OR] step ${step} body parsed, tool_calls=${data.choices?.[0]?.message?.tool_calls?.length || 0}`);
    const choice = data.choices?.[0];
    if (!choice) throw new Error('OpenRouter returned no choices');

    const msg = choice.message;

    if (msg.tool_calls && msg.tool_calls.length > 0) {
      // PUSH AM57c — an assistant message can carry BOTH content and tool_calls;
      // that content is narration, not the final answer. Emit it as a note.
      if (msg.content && String(msg.content).trim()) {
        emit({ type: 'note', text: String(msg.content) });
      }
      // Append assistant message with tool calls
      currentMessages.push({
        role: 'assistant',
        content: msg.content || null,
        tool_calls: msg.tool_calls.map(tc => ({
          id: tc.id,
          type: 'function',
          function: { name: tc.function.name, arguments: tc.function.arguments },
        })),
      });

      // Execute each tool
      for (const tc of msg.tool_calls) {
        const toolDef = tools[tc.function.name];
        if (!toolDef) {
          currentMessages.push({
            role: 'tool',
            tool_call_id: tc.id,
            content: `Error: Unknown tool ${tc.function.name}`,
          });
          continue;
        }
        let args;
        // AM81 — tool-arg normalization: some OpenRouter providers emit
        // function.arguments as an already-parsed object instead of the
        // OpenAI-standard JSON string. JSON.parse([object Object]) throws,
        // and the old silent `args = {}` fallback ran tools argument-less
        // (surfaced as "Invalid strategy name \"\"" on runBacktest).
        if (typeof tc.function.arguments === 'string') {
          try {
            args = JSON.parse(tc.function.arguments);
          } catch (e) {
            console.warn(`[CHAT tool-args] unparseable arguments for ${tc.function.name}:`, String(tc.function.arguments).slice(0, 300));
            args = {};
          }
        } else if (tc.function.arguments && typeof tc.function.arguments === 'object') {
          args = tc.function.arguments;
        } else {
          console.warn(`[CHAT tool-args] ${tc.function.name}: arguments missing or wrong type (${typeof tc.function.arguments})`);
          args = {};
        }
        // PUSH AM52b2 — record the tool ticker line before execution.
        const tickerLine = formatToolTicker(tc.function.name, args);
        tickerLines.push(tickerLine);
        // PUSH AM57c — emit the ticker at call start + pair by callId.
        emit({ type: 'ticker', line: tickerLine, callId: tc.id || null });
        try {
          const tTool = Date.now();
          const result = await toolDef.execute(args);
          console.log(`[CHAT OR] tool ${tc.function.name} finished in ${Date.now() - tTool}ms`);
          // PUSH AM57b — capture runBacktest studio_url for the inline card.
          if (tc.function.name === 'runBacktest' && result?.studio_url) {
            studioUrls.push(result.studio_url);
            // PUSH AM57c — pair the replay card with its ticker chip.
            emit({ type: 'run', url: result.studio_url, callId: tc.id || null });
          }
          currentMessages.push({
            role: 'tool',
            tool_call_id: tc.id,
            content: typeof result === 'string' ? result : JSON.stringify(result),
          });
        } catch (err) {
          currentMessages.push({
            role: 'tool',
            tool_call_id: tc.id,
            content: `Error: ${err.message}`,
          });
        }
      }
    } else {
      // PUSH AM57c — only a message with NO tool calls is the final answer.
      return msg.content || '';
    }
  }

  return '[Max tool steps reached]';
}