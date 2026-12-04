-- ============================================================
-- FILE: db/queries/019_amc_register_and_pump_service.sql
-- Migration — AMC Calendar workbook format:
--   1. client_plants.region           (Pune, Mumbai, Gujrat …)
--   2. amc_contracts.nature           (Quarterly / Bimonthly / …)
--   3. amc_contracts.service_date_7/8 (up to 8 services)
--   4. job_pumps — which AMC pumps were serviced on a visit,
--      giving every pump its own service history
-- Run ONCE, after 018_client_plants_and_visits.sql
-- ============================================================

-- ─── 1. Plant region ────────────────────────────────────────

ALTER TABLE client_plants
  ADD COLUMN IF NOT EXISTS region VARCHAR(100);

COMMENT ON COLUMN client_plants.region IS 'Region of the plant, e.g. Pune, Mumbai, Gujrat';

-- ─── 2. AMC nature (service frequency) ──────────────────────

ALTER TABLE amc_contracts
  ADD COLUMN IF NOT EXISTS nature VARCHAR(20);

DO $$ BEGIN
  ALTER TABLE amc_contracts ADD CONSTRAINT amc_nature_valid
    CHECK (nature IS NULL OR nature IN ('Monthly', 'Bimonthly', 'Quarterly', 'Semester', 'Annually'));
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

COMMENT ON COLUMN amc_contracts.nature IS 'Service frequency: Monthly / Bimonthly / Quarterly / Semester / Annually';

-- Fill nature for existing contracts from their visit count
UPDATE amc_contracts
SET nature = CASE
  WHEN visit_count >= 12 THEN 'Monthly'
  WHEN visit_count >= 6  THEN 'Bimonthly'
  WHEN visit_count >= 3  THEN 'Quarterly'
  WHEN visit_count = 2   THEN 'Semester'
  WHEN visit_count = 1   THEN 'Annually'
END
WHERE nature IS NULL AND visit_count IS NOT NULL;

-- ─── 3. Up to 8 services ────────────────────────────────────

ALTER TABLE amc_contracts
  ADD COLUMN IF NOT EXISTS service_date_7 DATE,
  ADD COLUMN IF NOT EXISTS service_date_8 DATE;

COMMENT ON COLUMN amc_contracts.service_date_7 IS 'Scheduled date for service visit 7 (required when visit_count >= 7)';
COMMENT ON COLUMN amc_contracts.service_date_8 IS 'Scheduled date for service visit 8 (required when visit_count >= 8)';

-- ─── 4. Pumps serviced on each visit ────────────────────────

CREATE TABLE IF NOT EXISTS job_pumps (
  job_id      VARCHAR(20)  NOT NULL REFERENCES jobs(id)      ON DELETE CASCADE,
  pump_id     INTEGER      NOT NULL REFERENCES amc_pumps(id) ON DELETE CASCADE,
  serviced_on DATE         NOT NULL,
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  PRIMARY KEY (job_id, pump_id)
);

COMMENT ON TABLE  job_pumps             IS 'AMC pumps serviced on a visit — gives each pump its own service dates';
COMMENT ON COLUMN job_pumps.serviced_on IS 'Date the pump was serviced';

CREATE INDEX IF NOT EXISTS idx_job_pumps_pump_id ON job_pumps (pump_id);

-- Back-fill: closed visits linked to an AMC serviced all of that AMC's pumps
INSERT INTO job_pumps (job_id, pump_id, serviced_on)
SELECT j.id, ap.id,
       LEAST(COALESCE(j.scheduled_date, j.start_date, j.closed_date), COALESCE(j.closed_date, CURRENT_DATE))
FROM jobs j
JOIN amc_pumps ap ON ap.amc_id = j.amc_id
WHERE j.status::text = 'Closed'
  AND COALESCE(j.scheduled_date, j.start_date, j.closed_date) IS NOT NULL
ON CONFLICT DO NOTHING;

-- ─── Done ───────────────────────────────────────────────────

SELECT '019_amc_register_and_pump_service applied successfully.' AS result;
