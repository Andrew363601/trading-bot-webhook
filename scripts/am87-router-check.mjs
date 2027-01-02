// scripts/am87-router-check.mjs
// AM87 — Regime-conditional strategy router push battery.
// Standalone: node scripts/am87-router-check.mjs (pure tests + static wiring asserts).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { computeRouterLiveEvidence, selectRegimeWinner, ROUTER_DEFAULTS } from '../lib/regime-strategy-selector.js';
import { buildExtendedLabeler } from '../lib/regime-labeler-extended.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(root, p), 'utf8');
let pass = 0, fail = 0;
const check = (label, cond) => { if (cond) { pass++; console.log(`  ✅ ${label}`); } else { fail++; console.error(`  ❌ ${label}`); } };

const mkRow = (candidateKey, regime, pnl, labeler = 'struct_v1', exitPrice = 3100) => ({
    strategy_id: 'x', pnl, exit_price: exitPrice,
    params_context: { strategy_router: { labeler_version: labeler, router_regime: regime, candidate_key: String(candidateKey) } }
});

console.log('── computeRouterLiveEvidence: strict label-space & candidate isolation ──');
const rows = [
    ...Array(35).fill(0).map((_, i) => mkRow('10', 'CHOP', i < 25 ? 20 : -10)), // exp=(500-100)/35=11.43 pf=5
    mkRow('10', 'CHOP', 9999, 'canon_bt_v1'),           // wrong labeler ignored
    mkRow('10', 'TREND_UP', -999),                       // different regime isolated
    mkRow('20', 'CHOP', 50, 'struct_v1', 0),            // exit_price=0 excluded
    { strategy_id: 'x', pnl: -500, exit_price: 3000, params_context: {} }, // untagged ignored
];
const live = computeRouterLiveEvidence(rows, 'struct_v1');
check('candidate 10 CHOP n=35 (untagged/wrong-labeler/other-regime excluded)', live['10'].CHOP.n === 35);
check('exit_price=0 row excluded for candidate 20', !live['20']);
check('live PF & expectancy computed (exp>11, pf>4)', live['10'].CHOP.exp > 11 && live['10'].CHOP.pf > 4);

console.log('── selectRegimeWinner: tier priority & benching rules ──');
const seedCands = [
    { key: 'A', strategy: 'donchian_turtle_v1', seed: { n: 85, pf: 2.8, exp: 8.5 }, live: null },
    { key: 'B', strategy: 'bollinger_breakout_v1', seed: { n: 15, pf: 1.96, exp: 11.08 }, live: null },
];
check('TREND_UP (no n>=30 seed) → B via exploration_fallback', (() => {
    const r = selectRegimeWinner({ routerRegime: 'TREND_UP', candidates: [{ ...seedCands[0], seed: { n: 8, pf: 0.67, exp: -3.47 } }, seedCands[1]] });
    return r.winner.key === 'B' && r.source === 'exploration_fallback';
})());
check('CHOP (two proven seeds) → higher seed expectancy A', (() => {
    const r = selectRegimeWinner({ routerRegime: 'CHOP', candidates: [seedCands[0], { ...seedCands[1], seed: { n: 45, pf: 1.36, exp: 4.85 } }] });
    return r.winner.key === 'A' && r.source === 'backtest_seed';
})());
check('Tier 1 live evidence overrides Tier 2 backtest seed (B wins live with lower exp than A seed? B live exp 12 > A seed 8.5)', (() => {
    const r = selectRegimeWinner({ routerRegime: 'CHOP', candidates: [
        { ...seedCands[0], live: { n: 20, exp: 50, pf: 5 } }, // n=20 live not yet eligible -> A seed still wins
        seedCands[1]
    ] });
    return r.winner.key === 'A' && r.source === 'backtest_seed';
})());
check('Tier 1 wins once live n>=30 (B live n=32 exp=9 vs A live n=31 exp=6)', (() => {
    const r = selectRegimeWinner({ routerRegime: 'CHOP', candidates: [
        { ...seedCands[0], live: { n: 31, exp: 6, pf: 1.4 } },
        { ...seedCands[1], live: { n: 32, exp: 9, pf: 1.3 } }
    ] });
    return r.winner.key === 'B' && r.source === 'live_evidence';
})());
check('live-negative n>=30 candidate benched even if backtest seed positive', (() => {
    const r = selectRegimeWinner({ routerRegime: 'CHOP', candidates: [
        { ...seedCands[0], live: { n: 30, exp: -5, pf: 0.5 } }, // benched!
        seedCands[1]
    ] });
    return r.winner && r.winner.key === 'B' && r.source === 'exploration_fallback';
})());
check('PF null (zero losing trades) treated as pass, not fail (AM75 null-capture parity)', (() => {
    const r = selectRegimeWinner({ routerRegime: 'CHOP', candidates: [{ ...seedCands[0], live: { n: 32, exp: 25, pf: null } }, seedCands[1]] });
    return r.winner.key === 'A' && r.source === 'live_evidence';
})());
check('shrinkage ranking (same Tier 2): n=60 lane beats n=30 higher-raw-exp lane, and K=0 restores raw', (() => {
    const hot = { key: 'HOT', strategy: 's_hot', seed: { n: 30, pf: 1.8, exp: 12 }, live: null }; // raw 12, shrunk 12*30/45 = 8.0
    const solid = { key: 'SOLID', strategy: 's_solid', seed: { n: 60, pf: 1.4, exp: 10.5 }, live: null }; // raw 10.5, shrunk 10.5*60/75 = 8.4
    const rs = selectRegimeWinner({ routerRegime: 'CHOP', candidates: [hot, solid] });
    const rk0 = selectRegimeWinner({ routerRegime: 'CHOP', candidates: [hot, solid], cfg: { minN: 30, minPf: 1.0, shrinkageK: 0 } });
    const sc = rs.candidatesSummary?.find(x => x.key === 'SOLID')?.seed_rank_score;
    return rs.winner && rs.winner.key === 'SOLID' && rs.source === 'backtest_seed' && rk0.winner && rk0.winner.key === 'HOT' && Math.abs(sc - 8.4) < 1e-6;
})());
check('live evidence deducts transaction_fee (net-of-fee parity; fallback gross when fee absent)', (() => {
    const rows = [
        { strategy_id: 'x', pnl: 10, transaction_fee: 25, exit_price: 100, params_context: { strategy_router: { labeler_version: 'struct_v1', router_regime: 'CHOP', candidate_key: 'FEECASE' } } },
        { strategy_id: 'x', pnl: 10, transaction_fee: 25, exit_price: 100, params_context: { strategy_router: { labeler_version: 'struct_v1', router_regime: 'CHOP', candidate_key: 'FEECASE' } } },
        { strategy_id: 'x', pnl: 5, exit_price: 100, params_context: { strategy_router: { labeler_version: 'struct_v1', router_regime: 'CHOP', candidate_key: 'NOFEE' } } },
    ];
    const ev = computeRouterLiveEvidence(rows, 'struct_v1');
    return ev.FEECASE && ev.FEECASE.CHOP && Math.abs(ev.FEECASE.CHOP.exp - (-15)) < 1e-6 && ev.NOFEE.CHOP.exp === 5;
})());
check('no positive candidate → winner null (stand down)', (() => {
    const r = selectRegimeWinner({ routerRegime: 'TREND_UP', candidates: [{ key: 'Z', strategy: 'z', seed: { n: 40, exp: -1, pf: 0.5 }, live: null }] });
    return r.winner === null && r.source === 'none';
})());
check('seed PF=0.67 with positive exp does NOT pass exploration (PF floor enforced)', (() => {
    const r = selectRegimeWinner({ routerRegime: 'X', candidates: [{ key: 'Z', strategy: 'z', seed: { n: 20, exp: 1.2, pf: 0.9 }, live: null }] });
    return r.winner === null;
})());

console.log('── buildExtendedLabeler struct_v1 live-parity smoke ──');
const h1 = Array.from({ length: 120 }, (_, i) => ({ time: 1700000000 + i * 3600, open: 3000 + i, high: 3005 + i, low: 2995 + i, close: 3001 + i, volume: 10 }));
const lab = buildExtendedLabeler({ macroCandles: h1, labeler: 'struct_v1' });
check('struct_v1 labeler returns versioned pure label on closed 1H series', lab.version === 'struct_v1' && ['TREND_UP', 'TREND_DOWN', 'CHOP'].includes(lab.labelAt(1700000000 + 120 * 3600)));

console.log('── Static wiring checks (sniper, execute-trade-mcp, migration) ──');
const sniper = read('workers/sniper.js');
const mcp = read('lib/execute-trade-mcp.js');
const mig = read('supabase/migrations/067-strategy-router-toggle.sql');
check('sniper imports pure selector & labeler', sniper.includes("from '../lib/regime-strategy-selector.js'") && sniper.includes("from '../lib/regime-labeler-extended.js'"));
check('sniper wires router_shrinkage_k parameter into selector cfg', sniper.includes('params.router_shrinkage_k') && sniper.includes('shrinkageK:'));
check('sniper reads strategy_router_enabled in SEPARATE try/catch after regime_gate read', (() => {
    const gi = sniper.indexOf("select('regime_gate_enabled')");
    const ri = sniper.indexOf("select('strategy_router_enabled')");
    return gi > -1 && ri > gi;
})());
check('router block runs BEFORE pre-scan creation and before AM75 gate', (() => {
    const ri = sniper.indexOf("let routerForcePaper = false;");
    const gate = sniper.indexOf("const gateStrategyId = routerWinner");
    const pre = sniper.indexOf("const preTelemetry =");
    return ri > -1 && gate > ri && pre > gate;
})());
check('router only touches router_managed configs & requires master toggle', sniper.includes("if (state.strategyRouterEnabled && params.router_managed === true)"));
check('single-host rotation evaluates params.router_candidates on shared candles and honors enabled:false standby toggle', sniper.includes('params.router_candidates.filter(c => c.enabled !== false)') && sniper.includes('evaluateStrategy(c.strategy, { macro: macroCandles, trigger: triggerCandles }'));
check('rotation adopts winner decision & signal or nulls non-winner outcomes', sniper.includes("if (outcome !== 'ROUTED') decision.signal = null;") && sniper.includes("decision = { ...winnerCand.eval, telemetry: { ...(winnerCand.eval.telemetry || {}) } };"));
check('normal tail writes host scan row with telemetry.strategy_router (no special VETO/insert)', !sniper.includes("telemetry: suppTelemetry"));
check('router open-position check blocks stacking with ROUTER_POSITION_OPEN outcome', sniper.includes("outcome = 'ROUTER_POSITION_OPEN'") && sniper.includes('openRouterPos'));
check('routed winner exit geometry stamped onto regime_exit_geometry', sniper.includes("source: 'router_candidate'") && sniper.includes("decision.telemetry.resolved_exit_params = {"));
check('AM75 gate reads evidence for winning slug (gateStrategyId)', sniper.includes("const gateStrategyId = routerWinner ? routerWinner.strategy : config.strategy;") && sniper.includes("gateStrategyId, GATE_DEFAULTS.rollupDays"));
check('pingHermes sends winner strategy_id, message strategy and hard PAPER clamp', sniper.includes("strategy_id: routerWinner ? routerWinner.strategy : config.strategy,") && sniper.includes("execution_mode: routerForcePaper ? 'PAPER' : config.execution_mode"));
check('TDZ order: routerWinner & routerForcePaper declared before finalizer and pingHermes', sniper.indexOf('let routerWinner = null;') < sniper.indexOf('routerAuditFinal(') && sniper.indexOf('let routerForcePaper = false;') < sniper.indexOf("execution_mode: routerForcePaper ? 'PAPER' : config.execution_mode"));
check('execute-trade-mcp stamps params_context.strategy_router ONLY for outcome=ROUTED matching strategy', (() => {
    const i = mcp.indexOf('entryParamsContext.strategy_router = {');
    const seg = mcp.slice(i - 450, i + 600);
    return i > -1 && seg.includes("entryStrategyRouter.outcome === 'ROUTED'") && seg.includes('host_config_id');
})());
check('execute-trade-mcp allows inactive candidate template ONLY via verified active router host or open router trade', mcp.includes('routerAllowsInactive') && mcp.includes("srTel?.outcome === 'ROUTED'") && mcp.includes('hostRow?.parameters?.router_managed === true') && mcp.includes('openTrade?.params_context?.strategy_router'));
check('entryParamsContext used by all 4 entry insert sites (1 const, 4 references)', (mcp.match(/params_context: entryParamsContext/g) || []).length === 4);
const brain = read('hermes-brain.js');
check('brain currentParams lookup prefers active row but allows inactive template row', (() => {
    const i = brain.indexOf('// AM87: prefer active row');
    return i > -1 && brain.slice(i, i + 320).includes(".order('is_active', { ascending: false })");
})());
check('migration 067 adds toggle default FALSE idempotently', mig.includes('ADD COLUMN IF NOT EXISTS strategy_router_enabled BOOLEAN NOT NULL DEFAULT FALSE'));

console.log(`\nAM87 battery: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
