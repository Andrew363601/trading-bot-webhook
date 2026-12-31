-- Migration 067: AM87 — Regime-conditional strategy router master toggle (one-time).
-- ADDITIVE / IDEMPOTENT. No destructive operations.
--
-- AM87 adds a per-regime strategy selector after the AM75 gate ALLOW on configs
-- flagged parameters.router_managed = true:
--   - Only router_managed candidates compete on a given asset; non-managed active
--     configs (operator's existing wld_trend_v1 PAPER lanes) are 100% untouched.
--   - Non-winning candidate signals are suppressed & logged (scan_results row with
--     telemetry.strategy_router and NO macro_regime_oracle so downstream telemetry
--     lookup can never mistake them for the winning lane's signal).
--   - Every router-winner wake is HARD-CLAMPED to execution_mode='PAPER'.
--   - Flip strategy_router_enabled back to false to disarm within one syncConfigs
--     sweep (<=30s) with zero redeploy — exact kill-switch semantics.
--
-- Operator pastes in the Supabase SQL editor BEFORE enabling the toggle.

ALTER TABLE tenant_settings
  ADD COLUMN IF NOT EXISTS strategy_router_enabled BOOLEAN NOT NULL DEFAULT FALSE;

COMMENT ON COLUMN tenant_settings.strategy_router_enabled IS
  'AM87 regime-strategy router master switch. FALSE (default) = router inert. Only affects strategy_config rows with parameters.router_managed=true; forces PAPER on routed entries. Flip FALSE to kill-switch without redeploy.';
