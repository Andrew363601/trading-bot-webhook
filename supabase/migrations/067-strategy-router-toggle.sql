-- Migration 067: AM87 — Regime-conditional strategy router master toggle (one-time).
-- ADDITIVE / IDEMPOTENT. No destructive operations.
--
-- AM87 adds a per-regime strategy selector on ONE ACTIVE host config per asset
-- (respecting DB constraint uniq_active_strategy_per_asset):
--   - Host config flagged parameters.router_managed = true holds its candidate
--     strategies + params + backtest seeds in parameters.router_candidates.
--   - Each tick it evaluates every candidate on the same closed candles and runs
--     ONLY the regime winner's signal (others get signal=null on normal STABLE scan
--     rows carrying telemetry.strategy_router audit — no brain wake). Max 1 open
--     router PAPER position per asset. Candidate parameter-template config rows
--     stay is_active=false (allowed at execution only via verified active host).
--   - Every router-winner wake is HARD-CLAMPED to execution_mode='PAPER'.
--   - Flip strategy_router_enabled back to false to disarm within one syncConfigs
--     sweep (<=30s) with zero redeploy — exact kill-switch semantics.
--
-- Operator pastes in the Supabase SQL editor BEFORE enabling the toggle.

ALTER TABLE tenant_settings
  ADD COLUMN IF NOT EXISTS strategy_router_enabled BOOLEAN NOT NULL DEFAULT FALSE;

COMMENT ON COLUMN tenant_settings.strategy_router_enabled IS
  'AM87 regime-strategy router master switch. FALSE (default) = router inert. Only affects strategy_config rows with parameters.router_managed=true; forces PAPER on routed entries. Flip FALSE to kill-switch without redeploy.';
