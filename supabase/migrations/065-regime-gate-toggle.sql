-- Migration 065: AM75 — Lane×Regime Gate master toggle (one-time).
-- ADDITIVE / IDEMPOTENT. No destructive operations.
--
-- AM75 adds a pre-wake execution-validity gate to the sniper: when a strategy
-- fires, the realized result of strategy × asset × canon regime decides
-- BLOCK (no brain wake) or ALLOW. BINARY — no throttling (ratified 2026-12-28).
--
-- DEFAULT FALSE: the gate is fully inert until the operator flips it per tenant:
--   update tenant_settings set regime_gate_enabled = true where tenant_id = '…';
-- This column is ALSO the kill switch: flipping it back to false disarms the
-- gate within one syncConfigs sweep (≤30s), no redeploy needed.
--
-- Thresholds stay in code (GATE_DEFAULTS in lib/regime-gate.js). A
-- regime_gate_config jsonb override column is deliberately deferred until a
-- second consumer exists.
--
-- Operator pastes in the Supabase SQL editor (no CI migration runner), BEFORE
-- deploying AM75. Live-schema probe first: confirm tenant_settings is the
-- per-tenant settings table (it is — 016/019 precedents) and that
-- regime_gate_enabled does not already exist.

ALTER TABLE tenant_settings
  ADD COLUMN IF NOT EXISTS regime_gate_enabled BOOLEAN NOT NULL DEFAULT FALSE;

COMMENT ON COLUMN tenant_settings.regime_gate_enabled IS
  'AM75 lane×regime gate master switch. FALSE (default) = gate inert; every signal follows the pre-AM75 path. Flip per tenant after validation; flip back to FALSE to kill-switch without a redeploy.';
