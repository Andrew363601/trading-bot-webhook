// lib/regime-gate.js
// AM75 — Lane×Regime Gate: BINARY BLOCK|ALLOW execution-validity verdict.
// User-ratified 2026-12-28: BINARY ONLY — no rate-limiting, no partial sends.
// A signal is either handed to the brain or blocked before wake. Pure module:
// no I/O, no imports. All evidence reads and writes live in the caller
// (workers/sniper.js).

export const GATE_DEFAULTS = Object.freeze({
    modelFreshDays: 14,   // calibration_models.created_at freshness window (days)
    rollupDays: 90,       // trade_logs empirical window (days)
    blockMinN: 30,        // minimum closed-sample evidence before a BLOCK is possible
    captureFloor: 1.0     // profit factor below which a lane is "bleeding"
});

/**
 * BINARY verdict. `sample` is the winning evidence source tag
 * ('model' | 'empirical' | 'none'); a null/undefined/'none' sample or a
 * non-finite n means no evidence → ALLOW (exploration; Edge Lab needs attempts).
 *
 * Ratified rule: n >= blockMinN AND (capture < captureFloor OR expectancy <= 0)
 *   → BLOCK, else ALLOW. A null capture (no losing trades) can never satisfy
 * capture < floor; a null expectancy can never satisfy <= 0 — absent evidence
 * never blocks.
 */
export function decideGate({ n, expectancy, capture, sample, cfg = GATE_DEFAULTS } = {}) {
    const minN = Number.isFinite(cfg?.blockMinN) ? cfg.blockMinN : GATE_DEFAULTS.blockMinN;
    const floor = Number.isFinite(cfg?.captureFloor) ? cfg.captureFloor : GATE_DEFAULTS.captureFloor;

    if (!sample || sample === 'none' || !Number.isFinite(n)) {
        return { action: 'ALLOW', reason: 'no evidence — exploration allowed' };
    }
    if (n < minN) {
        return { action: 'ALLOW', reason: `n=${n} < ${minN} — watched band, no block` };
    }
    const captureBleeds = Number.isFinite(capture) && capture < floor;
    const expectBleeds = Number.isFinite(expectancy) && expectancy <= 0;
    if (captureBleeds || expectBleeds) {
        const why = [
            captureBleeds ? `pf ${capture.toFixed(2)} < ${floor}` : null,
            expectBleeds ? `expectancy ${expectancy.toFixed(2)} <= 0` : null
        ].filter(Boolean).join(' + ');
        return { action: 'BLOCK', reason: `bleeding lane: ${why} (n=${n})` };
    }
    return { action: 'ALLOW', reason: `evidence positive enough (n=${n})` };
}

/**
 * Combination rule (spec §3): compute both evidence samples, use the one with
 * the larger n (more evidence); tie → model. Either side may be null.
 */
export function pickGateSample(modelSample, rollupSample) {
    if (!modelSample) return rollupSample;
    if (!rollupSample) return modelSample;
    return rollupSample.n > modelSample.n ? rollupSample : modelSample;
}
