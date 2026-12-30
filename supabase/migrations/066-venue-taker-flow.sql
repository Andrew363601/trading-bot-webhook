-- 066 — AM80 venue taker flow (GLOBAL venue truth, not tenant data).
-- ADDITIVE / IDEMPOTENT. No destructive operations.
--
-- AM80 Phase 1: the offline collector (scripts/collect-venue-flow.mjs) pulls
-- Kraken /0/public/Trades (spot) and /derivatives/api/v3/history (futures,
-- ~7d venue-side depth — accepted) and aggregates trades into 6H bars:
-- buy_vol / sell_vol / trade_count per (symbol, bar_start). The AM80 Phase 2
-- backtest labeler (lib/canon-backtest.js) reads this table to resolve the
-- canon classifier's bidAskRatio input from MEASURED taker flow.
--
-- OPERATOR LANE: run this in the SQL editor manually. The agent never
-- executes migrations. Safe to run twice (IF NOT EXISTS everywhere).
--
-- symbol is the LANE id as stored in assets (ETH-SPOT-KRS, XRP-PERP-KRF, ...)
-- so the backtester's symbol-scoped read needs no id translation.
-- bar_start is the 6H bar OPEN, epoch-aligned: floor(unix_seconds / 21600).

CREATE TABLE IF NOT EXISTS venue_taker_flow (
  id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
  symbol text NOT NULL,
  bar_start timestamptz NOT NULL,
  buy_vol numeric NOT NULL,
  sell_vol numeric NOT NULL,
  trade_count int NOT NULL,
  venue text NOT NULL DEFAULT 'kraken',
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (symbol, bar_start)
);

-- Belt-and-braces read index for the backtest service's single symbol-scoped
-- range query (the unique constraint already provides one; kept deliberately
-- per operator ruling — not worth a second migration if the planner ever
-- ignores the constraint's index).
CREATE INDEX IF NOT EXISTS idx_venue_taker_flow_symbol_bar
  ON venue_taker_flow (symbol, bar_start);
