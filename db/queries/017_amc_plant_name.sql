-- ============================================================
-- FILE: db/queries/017_amc_plant_name.sql
-- Migration: Add plant_name to amc_contracts
-- An AMC covers one plant of a client. The plant name is shown
-- alongside the client name in place of the PO number.
-- Run ONCE on your existing database
-- ============================================================

ALTER TABLE amc_contracts
  ADD COLUMN IF NOT EXISTS plant_name VARCHAR(150);

COMMENT ON COLUMN amc_contracts.plant_name IS 'Client plant / site that this AMC covers';

-- ─── Done ───────────────────────────────────────────────────

SELECT '017_amc_plant_name applied successfully.' AS result;
