-- ============================================================
-- FILE: db/queries/018_client_plants_and_visits.sql
-- Migration:
--   1. client_plants — a client can have many plants, each with
--      its own location and contact person.
--   2. amc_contracts.plant_id — an AMC covers one plant.
--   3. Visit fields on jobs (plant, location, contact person,
--      remarks, visit status, AMC calendar visit number).
-- Run ONCE, after 017_amc_plant_name.sql
-- ============================================================

-- ─── 1. client_plants ───────────────────────────────────────

CREATE TABLE IF NOT EXISTS client_plants (
  id              SERIAL        PRIMARY KEY,
  client_id       INTEGER       NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  plant_name      VARCHAR(150)  NOT NULL,
  location        TEXT,
  contact_person  VARCHAR(150),
  contact_phone   VARCHAR(30),
  contact_email   VARCHAR(255),
  created_at      TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  UNIQUE (client_id, plant_name)
);

COMMENT ON TABLE  client_plants                IS 'Plants / sites of a client — one client can have many';
COMMENT ON COLUMN client_plants.location       IS 'Plant location / address';
COMMENT ON COLUMN client_plants.contact_person IS 'Client user name / contact person at this plant';

CREATE INDEX IF NOT EXISTS idx_client_plants_client_id ON client_plants (client_id);

DROP TRIGGER IF EXISTS trg_client_plants_updated_at ON client_plants;
CREATE TRIGGER trg_client_plants_updated_at
  BEFORE UPDATE ON client_plants
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();

-- ─── 2. amc_contracts.plant_id ──────────────────────────────

ALTER TABLE amc_contracts
  ADD COLUMN IF NOT EXISTS plant_id INTEGER REFERENCES client_plants(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_amc_plant_id ON amc_contracts (plant_id) WHERE plant_id IS NOT NULL;

-- Move free-text plant names (from 017) into client_plants
INSERT INTO client_plants (client_id, plant_name, location, contact_person, contact_phone, contact_email)
SELECT DISTINCT ON (a.client_id, TRIM(a.plant_name))
       a.client_id, TRIM(a.plant_name), c.address, c.contact_person, c.phone, c.email
FROM amc_contracts a
JOIN clients c ON c.id = a.client_id
WHERE a.plant_name IS NOT NULL AND TRIM(a.plant_name) <> ''
ON CONFLICT (client_id, plant_name) DO NOTHING;

UPDATE amc_contracts a
SET plant_id = p.id
FROM client_plants p
WHERE a.plant_id IS NULL
  AND p.client_id = a.client_id
  AND p.plant_name = TRIM(a.plant_name);

-- ─── 3. Visit fields on jobs ────────────────────────────────

ALTER TABLE jobs
  ADD COLUMN IF NOT EXISTS plant_id            INTEGER REFERENCES client_plants(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS plant_location      TEXT,
  ADD COLUMN IF NOT EXISTS contact_person      VARCHAR(150),
  ADD COLUMN IF NOT EXISTS contact_phone       VARCHAR(30),
  ADD COLUMN IF NOT EXISTS remarks             TEXT,
  ADD COLUMN IF NOT EXISTS visit_status        VARCHAR(20) NOT NULL DEFAULT 'Planned',
  ADD COLUMN IF NOT EXISTS amc_visit_no        SMALLINT,
  ADD COLUMN IF NOT EXISTS original_visit_date DATE;

DO $$ BEGIN
  ALTER TABLE jobs ADD CONSTRAINT jobs_visit_status_valid
    CHECK (visit_status IN ('Planned', 'Completed', 'Pending', 'Rescheduled'));
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

COMMENT ON COLUMN jobs.plant_location      IS 'Plant location / address for this visit (mandatory when scheduling)';
COMMENT ON COLUMN jobs.contact_person      IS 'Client user name / contact person for this visit (mandatory when scheduling)';
COMMENT ON COLUMN jobs.visit_status        IS 'Planned / Completed / Pending / Rescheduled';
COMMENT ON COLUMN jobs.amc_visit_no        IS 'Which AMC calendar visit (1..6) this job is — set for visits generated from the AMC calendar';
COMMENT ON COLUMN jobs.original_visit_date IS 'First planned date, kept when the visit is rescheduled';

CREATE INDEX IF NOT EXISTS idx_jobs_plant_id ON jobs (plant_id) WHERE plant_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_jobs_amc_visit_no
  ON jobs (amc_id, amc_visit_no) WHERE amc_id IS NOT NULL AND amc_visit_no IS NOT NULL;

-- Existing visits: closed jobs are completed; carry AMC plant + client contact
UPDATE jobs SET visit_status = 'Completed' WHERE status = 'Closed' AND visit_status = 'Planned';

UPDATE jobs j
SET plant_id = a.plant_id
FROM amc_contracts a
WHERE j.amc_id = a.id AND j.plant_id IS NULL AND a.plant_id IS NOT NULL;

UPDATE jobs j
SET plant_location = COALESCE(j.plant_location, p.location),
    contact_person = COALESCE(j.contact_person, p.contact_person),
    contact_phone  = COALESCE(j.contact_phone,  p.contact_phone)
FROM client_plants p
WHERE p.id = j.plant_id;

UPDATE jobs j
SET plant_location = COALESCE(j.plant_location, c.address),
    contact_person = COALESCE(j.contact_person, c.contact_person),
    contact_phone  = COALESCE(j.contact_phone,  c.phone)
FROM clients c
WHERE c.id = j.client_id;

-- ─── Done ───────────────────────────────────────────────────

SELECT '018_client_plants_and_visits applied successfully.' AS result;
