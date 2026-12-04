// ============================================================
// src/utils/visits.js
// Shared helpers for visits (jobs) — used by jobs, AMC calendar,
// visit-schedule export and dashboard.
// ============================================================

const VISIT_STATUSES = ['Planned', 'Completed', 'Pending', 'Rescheduled'];

const isValidVisitStatus = (s) => VISIT_STATUSES.includes(s);

// Visit date of a job (single date or start of a date range)
const VISIT_DATE_SQL = `COALESCE(j.scheduled_date, j.start_date)`;

// Effective visit status:
//  - a Closed job is always Completed
//  - a Planned / Rescheduled visit whose date has passed is Pending
const VISIT_STATUS_SQL = `(CASE
  WHEN j.status = 'Closed' THEN 'Completed'
  WHEN j.visit_status IN ('Planned', 'Rescheduled')
   AND j.status::text <> 'Cancelled'
   AND COALESCE(j.end_date, j.scheduled_date, j.start_date) < CURRENT_DATE THEN 'Pending'
  ELSE j.visit_status
END)`;

// Next job ID — JOB-0001, JOB-0002, …  (numeric max, not string sort)
const generateJobId = async (client) => {
  const result = await client.query(
    `SELECT COALESCE(MAX(NULLIF(regexp_replace(id, '\\D', '', 'g'), '')::int), 0) AS last FROM jobs`
  );
  const lastNum = parseInt(result.rows[0].last, 10) || 0;
  return `JOB-${String(lastNum + 1).padStart(4, '0')}`;
};

module.exports = {
  VISIT_STATUSES,
  isValidVisitStatus,
  VISIT_DATE_SQL,
  VISIT_STATUS_SQL,
  generateJobId,
};
