// lib/regime-strategy-selector.js
// AM87 — Regime-conditional strategy selector (pure, zero imports, zero I/O).
// Operator-ratified contract (2026-12-31):
//   1. Label space is EXPLICIT and never mixed with canon: labeler_version
//      (e.g. 'struct_v1') + router_regime ('TREND_UP'|'TREND_DOWN'|'CHOP').
//      Live evidence is computed ONLY from closed PAPER trade_logs rows whose
//      params_context.strategy_router.labeler_version matches AND carry the
//      originating config's candidate_key — non-router / LIVE / wrong-labeler
//      rows are ignored completely.
//   2. Four tiers, in strict priority order:
//      Tier 1 (live_evidence): live closed PAPER cohort n >= minN, expectancy > 0,
//              and PF passes (PF null = no losing trades yet -> passes, matching
//              AM75 gate's capture-null doctrine). Rank by expectancy desc.
//      Disqualification: any candidate with live n >= minN AND
//              (PF < minPf OR expectancy <= 0) is benched in ALL tiers below —
//              realized live PAPER results override backtest seeds.
//      Tier 2 (backtest_seed): surviving candidates with seed n >= minN,
//              expectancy > 0, PF passes. Rank by seed expectancy desc.
//      Tier 3 (exploration_fallback — operator choice 2026-12-31): surviving
//              candidates with positive backtest seed (n > 0, exp > 0, PF passes)
//              even when n < minN. Always hard-clamped to PAPER by the caller.
//      Otherwise winner = null (stand down).
//   3. Routing bar defaults: n >= 30, PF >= 1.0, expectancy > 0 (AM81 design doc).

export const ROUTER_LABELER_DEFAULT = 'struct_v1';
// Ranking shrinkage (trainer parity): rank by exp * n / (n + shrinkageK) so a tiny
// lucky n=10 sample cannot outrank a proven n=60 lane on raw unweighted expectancy.
// Eligibility bars (minN, minPf, exp>0) are UNCHANGED — shrinkage ONLY orders survivors.
// shrinkageK=0 restores legacy raw-expectancy ranking. Config override: parameters.router_shrinkage_k.
export const ROUTER_DEFAULTS = Object.freeze({
    minN: 30,
    minPf: 1.0,
    shrinkageK: 15
});

function shrunkExp(m, k) {
    if (!m || !Number.isFinite(Number(m.exp))) return -Infinity;
    if (!Number.isFinite(Number(m.n)) || m.n <= 0 || k <= 0) return Number(m.exp);
    return Number(m.exp) * (Number(m.n) / (Number(m.n) + k));
}

function passesBar(m, cfg) {
    if (!m || !Number.isFinite(m.n) || m.n < cfg.minN) return false;
    if (!Number.isFinite(m.exp) || m.exp <= 0) return false;
    if (m.pf !== null && m.pf !== undefined && Number.isFinite(m.pf) && m.pf < cfg.minPf) return false;
    return true;
}

function seedPasses(m, minPf, requireMinN, minN) {
    if (!m || !Number.isFinite(Number(m.n))) return false;
    if (requireMinN && Number(m.n) < minN) return false;
    if (!requireMinN && Number(m.n) <= 0) return false;
    const exp = Number(m.exp), pf = Number(m.pf);
    if (!Number.isFinite(exp) || exp <= 0) return false;
    if (Number.isFinite(pf) && pf < minPf) return false;
    return true;
}

/**
 * Roll up closed PAPER trade_logs rows into per-candidate per-regime evidence.
 * Each row must have { strategy_id, pnl, exit_price, params_context } and carry
 * params_context.strategy_router = { labeler_version, router_regime, candidate_key }.
 */
export function computeRouterLiveEvidence(rows, labelerVersion, cfg = ROUTER_DEFAULTS) {
    const byCandidateRegime = {};
    for (const r of Array.isArray(rows) ? rows : []) {
        const sr = r?.params_context?.strategy_router;
        if (!sr || typeof sr !== 'object') continue;
        if (sr.labeler_version !== labelerVersion) continue;
        if (!sr.router_regime || !sr.candidate_key) continue;
        // Standing hygiene: exclude exit_price === 0 corruption rows (and non-finite pnl).
        if (Number(r.exit_price) === 0) continue;
        const grossPnl = Number(r.pnl);
        if (!Number.isFinite(grossPnl)) continue;
        // AM92b — net-of-fee parity with backtest seeds (backtest pnl_usd deducts entry+exit taker fees).
        // Watchdog paper closes leave pnl GROSS and transaction_fee holding only the ENTRY leg —
        // so round-trip fee cost ≈ 2 × transaction_fee. (Rows with no fee field keep legacy gross.)
        const fee = Number(r.transaction_fee);
        const pnl = Number.isFinite(fee) ? (grossPnl - (fee * 2)) : grossPnl;
        const ckey = String(sr.candidate_key);
        const reg = String(sr.router_regime);
        const map = byCandidateRegime[ckey] || (byCandidateRegime[ckey] = {});
        const b = map[reg] || (map[reg] = { n: 0, exp: 0, pf: null, pnl: 0, _gw: 0, _gl: 0 });
        b.n++;
        b.pnl += pnl;
        if (pnl > 0) b._gw += pnl; else if (pnl < 0) b._gl += Math.abs(pnl);
    }
    for (const [ckey, regimes] of Object.entries(byCandidateRegime)) {
        for (const [reg, b] of Object.entries(regimes)) {
            b.exp = b.pnl / b.n;
            b.pf = b._gl > 0 ? b._gw / b._gl : null; // null = no losing trades (AM75 null-capture parity)
            delete b._gw; delete b._gl;
        }
    }
    return byCandidateRegime;
}

/**
 * Pick the winning candidate for (routerRegime) from candidates:
 *   [{ key: string|number, strategy: string, seed: {n, pf, exp, ...}|null, live: {n, exp, pf}|null }]
 */
export function selectRegimeWinner({ routerRegime, candidates, cfg = ROUTER_DEFAULTS } = {}) {
    const C = { minN: Number.isFinite(cfg?.minN) ? cfg.minN : ROUTER_DEFAULTS.minN, minPf: Number.isFinite(cfg?.minPf) ? cfg.minPf : ROUTER_DEFAULTS.minPf };
    const K = cfg && Number.isFinite(Number(cfg.shrinkageK)) ? Math.max(0, Number(cfg.shrinkageK)) : ROUTER_DEFAULTS.shrinkageK;
    const pool = (Array.isArray(candidates) ? candidates : []).map(c => ({ ...c }));
    const summaryForAudit = pool.map(c => ({
        key: String(c.key),
        strategy: c.strategy,
        live: c.live ? { n: c.live.n, exp: Number(c.live.exp.toFixed(4)), pf: c.live.pf !== null ? Number(c.live.pf.toFixed(4)) : null } : null,
        seed: c.seed ? { n: c.seed.n, exp: Number(c.seed.exp), pf: c.seed.pf } : null,
        live_rank_score: c.live ? Number(shrunkExp(c.live, K).toFixed(4)) : null,
        seed_rank_score: c.seed ? Number(shrunkExp(c.seed, K).toFixed(4)) : null,
        shrinkage_k: K,
        benched_live: !!(c.live && c.live.n >= C.minN && ((c.live.pf !== null && c.live.pf !== undefined && c.live.pf < C.minPf) || c.live.exp <= 0))
    }));

    const survivors = pool.filter(c => !(c.live && c.live.n >= C.minN &&
        ((c.live.pf !== null && c.live.pf !== undefined && c.live.pf < C.minPf) || c.live.exp <= 0)));

    // Tier 1 — live PAPER evidence (rank by shrunk expectancy; tie-break on larger n)
    const liveOk = survivors.filter(c => passesBar(c.live, C)).sort((a, b) =>
        shrunkExp(b.live, K) - shrunkExp(a.live, K) || b.live.n - a.live.n || (b.live.pf || 999) - (a.live.pf || 999));
    if (liveOk.length > 0) {
        const w = liveOk[0];
        return { winner: w, source: 'live_evidence', routerRegime, candidatesSummary: summaryForAudit,
            reason: `live PAPER evidence n=${w.live.n} exp=$${w.live.exp.toFixed(2)} pf=${w.live.pf !== null ? w.live.pf.toFixed(2) : 'no-losses'}` };
    }

    // Tier 2 — backtest seed meeting full routing bar (n >= minN, shrunk-exp rank)
    const seedOk = survivors.filter(c => seedPasses(c.seed, C.minPf, true, C.minN)).sort((a, b) =>
        shrunkExp(b.seed, K) - shrunkExp(a.seed, K) || Number(b.seed.n) - Number(a.seed.n));
    if (seedOk.length > 0) {
        const w = seedOk[0];
        return { winner: w, source: 'backtest_seed', routerRegime, candidatesSummary: summaryForAudit,
            reason: `backtest seed n=${w.seed.n} exp=$${Number(w.seed.exp).toFixed(2)} pf=${w.seed.pf} (no live cohort >=${C.minN} yet)` };
    }

    // Tier 3 — operator-ratified exploration fallback (positive backtest seed, any n > 0, shrunk-exp rank)
    const expOk = survivors.filter(c => seedPasses(c.seed, C.minPf, false, C.minN)).sort((a, b) =>
        shrunkExp(b.seed, K) - shrunkExp(a.seed, K) || Number(b.seed.n) - Number(a.seed.n));
    if (expOk.length > 0) {
        const w = expOk[0];
        return { winner: w, source: 'exploration_fallback', routerRegime, candidatesSummary: summaryForAudit,
            reason: `exploration fallback on PAPER: seed n=${w.seed.n} exp=$${Number(w.seed.exp).toFixed(2)} pf=${w.seed.pf} (<${C.minN} seed samples)` };
    }

    return { winner: null, source: 'none', routerRegime, candidatesSummary: summaryForAudit, reason: `no candidate with positive evidence in ${routerRegime}` };
}
