// ============================================================
// src/services/amcVisitSync.js
// Keeps the AMC calendar (amc_contracts.service_date_1..8) and the
// Visit Schedule (jobs with amc_id + amc_visit_no) in step.
//
//   AMC calendar  ──syncAmcVisits──▶  planned visit jobs
//   visit job date ──syncServiceDateFromJob──▶ AMC calendar date
// ============================================================

const { generateJobId, MAX_SERVICES } = require('../utils/visits');

const MAX_VISITS = MAX_SERVICES;

const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => {
  if (!d) return null;
  if (typeof d === 'string') return d.slice(0, 10);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

// ─── Read the AMC with the plant/client details a visit needs ─
const loadAmc = async (db, amcId) => {
  const { rows } = await db.query(
    `SELECT a.*,
            c.address        AS client_address,
            c.contact_person AS client_contact,
            c.phone          AS client_phone,
            p.location       AS p_location,
            p.contact_person AS p_contact,
            p.contact_phone  AS p_phone
     FROM amc_contracts a
     JOIN clients c            ON c.id = a.client_id
     LEFT JOIN client_plants p ON p.id = a.plant_id
     WHERE a.id = $1`,
    [amcId]
  );
  return rows[0] || null;
};

// Scheduled visits from the AMC calendar: [{ no, date }]
const calendarVisits = (amc) => {
  const total = Math.min(parseInt(amc.visit_count) || MAX_VISITS, MAX_VISITS);
  const visits = [];
  for (let no = 1; no <= total; no++) {
    const date = ymd(amc[`service_date_${no}`]);
    if (date) visits.push({ no, date });
  }
  return visits;
};

// ────────────────────────────────────────────────────────────
// Create / move / remove the planned visit jobs of one AMC so they
// match its calendar. Call inside the caller's transaction.
//   fromDate — when set, missing visits before this date are not
//              created (used for back-filling existing contracts).
// Returns { created, updated, removed }.
// ────────────────────────────────────────────────────────────
const syncAmcVisits = async (db, amcId, { userId = null, fromDate = null } = {}) => {
  const stats = { created: 0, updated: 0, removed: 0 };
  const amc = await loadAmc(db, amcId);
  if (!amc) return stats;

  const visits  = calendarVisits(amc);
  const wanted  = new Map(visits.map(v => [v.no, v.date]));

  const plantLocation = amc.p_location || amc.client_address || null;
  const contactPerson = amc.p_contact  || amc.client_contact || null;
  const contactPhone  = amc.p_phone    || amc.client_phone   || null;

  const { rows: existing } = await db.query(
    `SELECT j.id, j.amc_visit_no, j.scheduled_date, j.status, j.plant_id,
            EXISTS (SELECT 1 FROM reports r WHERE r.job_id = j.id) AS has_reports
     FROM jobs j
     WHERE j.amc_id = $1 AND j.amc_visit_no IS NOT NULL`,
    [amcId]
  );
  const byNo = new Map(existing.map(j => [j.amc_visit_no, j]));

  // ── Remove visits that are no longer on the calendar ───────
  for (const job of existing) {
    if (wanted.has(job.amc_visit_no)) continue;
    if (job.status === 'Raised' && !job.has_reports) {
      await db.query('DELETE FROM jobs WHERE id = $1', [job.id]);
      stats.removed++;
    }
  }

  // ── Create or move each calendar visit ─────────────────────
  for (const { no, date } of visits) {
    const job = byNo.get(no);

    if (job) {
      if (['Closed', 'Cancelled'].includes(job.status)) continue;

      const dateChanged  = ymd(job.scheduled_date) !== date;
      const plantChanged = job.status === 'Raised' && (job.plant_id || null) !== (amc.plant_id || null);
      if (!dateChanged && !plantChanged) continue;

      await db.query(
        `UPDATE jobs SET
           scheduled_date      = $2::date,
           start_date          = CASE WHEN $3::boolean THEN NULL ELSE start_date END,
           end_date            = CASE WHEN $3::boolean THEN NULL ELSE end_date END,
           original_visit_date = CASE WHEN $3::boolean THEN COALESCE(original_visit_date, scheduled_date) ELSE original_visit_date END,
           visit_status        = CASE WHEN $3::boolean AND visit_status <> 'Completed' THEN 'Rescheduled' ELSE visit_status END,
           plant_id            = CASE WHEN $4::boolean THEN $5::int  ELSE plant_id END,
           plant_location      = CASE WHEN $4::boolean THEN $6       ELSE plant_location END,
           contact_person      = CASE WHEN $4::boolean THEN $7       ELSE contact_person END,
           contact_phone       = CASE WHEN $4::boolean THEN $8       ELSE contact_phone END
         WHERE id = $1`,
        [job.id, date, dateChanged, plantChanged, amc.plant_id || null, plantLocation, contactPerson, contactPhone]
      );
      stats.updated++;
      continue;
    }

    if (fromDate && date < fromDate) continue;

    const jobId = await generateJobId(db);
    await db.query(
      `INSERT INTO jobs
         (id, title, client_id, amc_id, status, priority, category, amount,
          raised_date, scheduled_date, raised_by_user_id,
          plant_id, plant_location, contact_person, contact_phone,
          visit_status, amc_visit_no)
       VALUES ($1, $2, $3, $4, 'Raised', 'Medium', 'AMC Visit', 0,
               CURRENT_DATE, $5, $6, $7, $8, $9, $10, 'Planned', $11)`,
      [
        jobId, `AMC Visit ${no}/${visits.length} — ${amc.title}`,
        amc.client_id, amc.id, date, userId,
        amc.plant_id || null, plantLocation, contactPerson, contactPhone, no,
      ]
    );
    stats.created++;
  }

  // Keep generated titles ("AMC Visit 2/4 — …") in step with the visit count / AMC title
  await db.query(
    `UPDATE jobs
     SET title = 'AMC Visit ' || amc_visit_no || '/' || $2 || ' — ' || $3
     WHERE amc_id = $1 AND amc_visit_no IS NOT NULL AND title LIKE 'AMC Visit %'
       AND status::text NOT IN ('Closed', 'Cancelled')`,
    [amcId, String(visits.length), amc.title]
  );

  return stats;
};

// ────────────────────────────────────────────────────────────
// A visit generated from the AMC calendar was moved on the Visit
// Schedule — write the new date back into the AMC calendar.
// ────────────────────────────────────────────────────────────
const syncServiceDateFromJob = async (db, job) => {
  if (!job?.amc_id || !job.amc_visit_no) return;
  const no = parseInt(job.amc_visit_no);
  if (!(no >= 1 && no <= MAX_VISITS)) return;
  const date = ymd(job.scheduled_date || job.start_date);
  if (!date) return;
  await db.query(
    `UPDATE amc_contracts SET service_date_${no} = $2 WHERE id = $1`,
    [job.amc_id, date]
  );
};

module.exports = { syncAmcVisits, syncServiceDateFromJob, ymd };
