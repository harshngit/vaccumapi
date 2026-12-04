// ============================================================
// src/controllers/amcController.js
// ============================================================

const pool    = require('../config/db');
const ExcelJS = require('exceljs');
const { sendError, Errors } = require('../utils/AppError');
const { notify } = require('./notificationController');
const wsManager  = require('../config/websocketManager');
const { logActivity } = require('./activityController');
const ERROR_CODES = require('../utils/errorCodes');
const { sendWhatsAppTemplateMessage, formatWhatsAppNumber } = require('./whatsappController');
const { sendNotification } = require('./emailController');
const {
  loadVisits, addVisitScheduleSheet, addVisitPlannerSheet,
} = require('./visitReportController');
const { isValidEmail } = require('../utils/validators');
const { syncAmcVisits } = require('../services/amcVisitSync');
const {
  VISIT_DATE_SQL, VISIT_STATUS_SQL, NATURES, isValidNature, natureFromVisitCount, serviceIntervalMonths,
} = require('../utils/visits');

// ─── Helper: compute AMC status from dates ───────────────────
const computeAmcStatus = (endDate, reminderDays) => {
  const today      = new Date();
  today.setHours(0, 0, 0, 0);
  const end        = new Date(endDate);
  const reminderMs = reminderDays * 24 * 60 * 60 * 1000;
  if (end < today)                          return 'Expired';
  if (end - today <= reminderMs)            return 'Expiring Soon';
  return 'Active';
};

// ─── Helper: generate next AMC ID ────────────────────────────
const generateAmcId = async (client) => {
  const result = await client.query(
    `SELECT id FROM amc_contracts ORDER BY id DESC LIMIT 1`
  );
  if (result.rows.length === 0) return 'AMC-0001';
  const lastNum = parseInt(result.rows[0].id.replace('AMC-', ''), 10);
  return `AMC-${String(lastNum + 1).padStart(4, '0')}`;
};

// ─── Helper: format date nicely ──────────────────────────────
const formatDate = (d) => d
  ? new Date(d).toLocaleDateString('en-IN', { day: '2-digit', month: 'long', year: 'numeric' })
  : '—';

// ─── Helper: the 6 individual service date fields ────────────
const SERVICE_DATE_FIELDS = [
  'service_date_1', 'service_date_2', 'service_date_3',
  'service_date_4', 'service_date_5', 'service_date_6',
  'service_date_7', 'service_date_8',
];

// ─── Helper: per-pump service history ─────────────────────────
// For the given AMC ids returns Map(pump_id → { service_dates, breakdown_dates })
// built from job_pumps (pumps ticked when a visit was closed).
const loadPumpHistory = async (db, amcIds) => {
  const history = new Map();
  if (!amcIds.length) return history;
  const { rows } = await db.query(
    `SELECT jp.pump_id, jp.serviced_on, j.category, j.id AS job_id
     FROM job_pumps jp
     JOIN amc_pumps ap ON ap.id = jp.pump_id
     JOIN jobs j       ON j.id  = jp.job_id
     WHERE ap.amc_id = ANY($1) AND j.status::text <> 'Cancelled'
     ORDER BY jp.serviced_on ASC, j.id ASC`,
    [amcIds]
  );
  for (const row of rows) {
    if (!history.has(row.pump_id)) history.set(row.pump_id, { service_dates: [], breakdown_dates: [] });
    const h = history.get(row.pump_id);
    const d = ymdLocal(row.serviced_on);
    if (row.category === 'Breakdown') h.breakdown_dates.push(d);
    else h.service_dates.push(d);
  }
  return history;
};

const pad2 = (n) => String(n).padStart(2, '0');
const ymdLocal = (d) => {
  if (!d) return null;
  if (typeof d === 'string') return d.slice(0, 10);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
};
const addMonths = (ymd, months) => {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(y, m - 1 + months, 1);
  const last = new Date(dt.getFullYear(), dt.getMonth() + 1, 0).getDate();
  dt.setDate(Math.min(d, last));
  return ymdLocal(dt);
};

// Next service for a pump: last service + interval (from nature);
// with no service yet, the AMC's next planned visit, else start + interval.
const nextPumpService = (amc, history, nextPlanned) => {
  const months = serviceIntervalMonths(amc.nature, amc.visit_count);
  const last = history?.service_dates?.[history.service_dates.length - 1];
  if (last) return addMonths(last, months);
  if (nextPlanned) return nextPlanned;
  return amc.start_date ? addMonths(ymdLocal(amc.start_date), months) : null;
};

// Attach service history + next service to each pump of one AMC
const attachPumpHistory = async (db, amc) => {
  const [history, planned] = await Promise.all([
    loadPumpHistory(db, [amc.id]),
    db.query(
      `SELECT MIN(${VISIT_DATE_SQL}) AS d FROM jobs j
       WHERE j.amc_id = $1 AND j.status::text NOT IN ('Closed', 'Cancelled') AND ${VISIT_DATE_SQL} >= CURRENT_DATE`,
      [amc.id]
    ),
  ]);
  const nextPlanned = ymdLocal(planned.rows[0]?.d);
  amc.pumps = (amc.pumps || []).map(pump => {
    const h = history.get(pump.id) || { service_dates: [], breakdown_dates: [] };
    return { ...pump, ...h, next_service: nextPumpService(amc, h, nextPlanned) };
  });
};

// Validate / default the AMC nature
const resolveNature = (nature, visitCount) => {
  if (nature === undefined || nature === null || nature === '') return { nature: natureFromVisitCount(visitCount) };
  if (!isValidNature(nature)) return { error: `Invalid nature. Allowed: ${NATURES.join(', ')}.` };
  return { nature };
};

// ─── Helper: validate service_date_1..6 against visit_count ──
// If visit_count is N, service_date_1 through service_date_N must all be present.
const validateServiceDates = (visitCount, serviceDates) => {
  if (!visitCount) return null;
  if (visitCount > SERVICE_DATE_FIELDS.length) {
    return { error: `visit_count cannot exceed ${SERVICE_DATE_FIELDS.length} — only ${SERVICE_DATE_FIELDS.length} service date fields are supported.` };
  }
  const missing = [];
  for (let i = 1; i <= visitCount; i++) {
    const field = `service_date_${i}`;
    if (!serviceDates[field]) missing.push(field);
  }
  return missing.length ? { missing } : null;
};

// ─── Helper: resolve the plant for an AMC ─────────────────────
// Accepts plant_id (must belong to the client) or, for older callers,
// a free-text plant_name which is matched or added to client_plants.
// Returns { plant } (null = no plant) or { error }.
const resolvePlant = async (db, clientId, plantId, plantName) => {
  if (plantId) {
    const r = await db.query(
      'SELECT id, plant_name FROM client_plants WHERE id = $1 AND client_id = $2',
      [parseInt(plantId), clientId]
    );
    if (!r.rows.length) return { error: 'Selected plant does not belong to this client.' };
    return { plant: r.rows[0] };
  }
  const name = typeof plantName === 'string' ? plantName.trim() : '';
  if (!name) return { plant: null };
  const found = await db.query(
    'SELECT id, plant_name FROM client_plants WHERE client_id = $1 AND LOWER(plant_name) = LOWER($2)',
    [clientId, name]
  );
  if (found.rows.length) return { plant: found.rows[0] };
  const created = await db.query(
    `INSERT INTO client_plants (client_id, plant_name, location, contact_person, contact_phone, contact_email)
     SELECT id, $2, address, contact_person, phone, email FROM clients WHERE id = $1
     RETURNING id, plant_name`,
    [clientId, name]
  );
  return { plant: created.rows[0] };
};

// Plant + contact columns for AMC reads (needs joins c = clients, p = client_plants)
const AMC_PLANT_COLUMNS = `
         a.plant_id, COALESCE(p.plant_name, a.plant_name) AS plant_name,
         p.location AS plant_location,
         COALESCE(p.contact_person, c.contact_person) AS contact_person,
         COALESCE(p.contact_phone,  c.phone)          AS contact_phone,
         COALESCE(p.contact_email,  c.email)          AS contact_email,
         p.region,`;

// ─── Email: AMC Contract Details (manual send) ────────────────
const buildAmcContractEmail = (contract) => `
<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"></head>
<body style="margin:0;padding:0;background-color:#f3f4f6;font-family:Arial,Helvetica,sans-serif;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f3f4f6;padding:30px 0;">
    <tr><td align="center">
      <table role="presentation" width="600" cellspacing="0" cellpadding="0"
             style="background:#ffffff;border-radius:10px;overflow:hidden;
                    box-shadow:0 4px 20px rgba(0,0,0,0.08);max-width:600px;width:100%;">

        <!-- Header -->
        <tr>
          <td style="background:linear-gradient(135deg,#065f46 0%,#059669 100%);
                     padding:32px 40px;text-align:center;">
            <h1 style="color:#ffffff;margin:0;font-size:24px;font-weight:700;">
              ⚙️ Electromech Engineering
            </h1>
            <p style="color:#a7f3d0;margin:6px 0 0;font-size:14px;">
              Annual Maintenance Contract — Details
            </p>
          </td>
        </tr>

        <!-- Greeting -->
        <tr>
          <td style="padding:28px 40px 10px;">
            <p style="color:#111827;font-size:16px;margin:0;">
              Dear <strong>${contract.client_name}</strong>,
            </p>
            <p style="color:#4b5563;font-size:14px;line-height:1.7;margin:12px 0 0;">
              Please find the details of your Annual Maintenance Contract below.
            </p>
          </td>
        </tr>

        <!-- Contract Details -->
        <tr>
          <td style="padding:20px 40px;">
            <table role="presentation" width="100%" cellspacing="0" cellpadding="0"
                   style="border:1px solid #e5e7eb;border-radius:8px;overflow:hidden;">
              <tr style="background:#ecfdf5;">
                <td colspan="2" style="padding:12px 20px;">
                  <strong style="color:#065f46;font-size:15px;">
                    📄 Contract ID: ${contract.id}
                  </strong>
                </td>
              </tr>
              <tr>
                <td style="padding:12px 20px;border-bottom:1px solid #f0f0f0;
                           width:40%;color:#6b7280;font-size:13px;">Contract Title</td>
                <td style="padding:12px 20px;border-bottom:1px solid #f0f0f0;
                           color:#111827;font-size:14px;font-weight:600;">${contract.title}</td>
              </tr>
              <tr>
                <td style="padding:12px 20px;border-bottom:1px solid #f0f0f0;
                           color:#6b7280;font-size:13px;">Client Name</td>
                <td style="padding:12px 20px;border-bottom:1px solid #f0f0f0;
                           color:#111827;font-size:14px;">${contract.client_name || '—'}</td>
              </tr>
              ${contract.plant_name ? `
              <tr>
                <td style="padding:12px 20px;border-bottom:1px solid #f0f0f0;
                           color:#6b7280;font-size:13px;">Plant</td>
                <td style="padding:12px 20px;border-bottom:1px solid #f0f0f0;
                           color:#111827;font-size:14px;">${contract.plant_name}</td>
              </tr>` : ''}
              <tr>
                <td style="padding:12px 20px;border-bottom:1px solid #f0f0f0;
                           color:#6b7280;font-size:13px;">Start Date</td>
                <td style="padding:12px 20px;border-bottom:1px solid #f0f0f0;
                           color:#111827;font-size:14px;">${formatDate(contract.start_date)}</td>
              </tr>
              <tr>
                <td style="padding:12px 20px;border-bottom:1px solid #f0f0f0;
                           color:#6b7280;font-size:13px;">End Date</td>
                <td style="padding:12px 20px;border-bottom:1px solid #f0f0f0;
                           color:#111827;font-size:14px;">${formatDate(contract.end_date)}</td>
              </tr>
              <tr>
                <td style="padding:12px 20px;border-bottom:1px solid #f0f0f0;
                           color:#6b7280;font-size:13px;">Contract Value</td>
                <td style="padding:12px 20px;border-bottom:1px solid #f0f0f0;
                           color:#111827;font-size:14px;font-weight:600;">
                  ₹${parseFloat(contract.value).toLocaleString('en-IN', { minimumFractionDigits: 2 })}
                </td>
              </tr>
              ${contract.next_service_date ? `
              <tr>
                <td style="padding:12px 20px;border-bottom:1px solid #f0f0f0;
                           color:#6b7280;font-size:13px;">Next Service Date</td>
                <td style="padding:12px 20px;border-bottom:1px solid #f0f0f0;
                           color:#111827;font-size:14px;">${formatDate(contract.next_service_date)}</td>
              </tr>` : ''}
              ${contract.services && contract.services.length > 0 ? `
              <tr>
                <td style="padding:12px 20px;color:#6b7280;font-size:13px;vertical-align:top;">
                  Services Covered
                </td>
                <td style="padding:12px 20px;color:#111827;font-size:14px;">
                  <ul style="margin:0;padding-left:18px;">
                    ${contract.services.map(s => `<li style="margin-bottom:4px;">${s}</li>`).join('')}
                  </ul>
                </td>
              </tr>` : ''}
            </table>
          </td>
        </tr>

        <!-- Footer -->
        <tr>
          <td style="background:#f9fafb;padding:24px 40px;border-top:1px solid #e5e7eb;">
            <p style="color:#6b7280;font-size:13px;margin:0 0 8px;">
              For any queries regarding your AMC contract, please contact us.
            </p>
            <p style="color:#374151;font-size:13px;margin:0;font-weight:600;">
              Electromech Engineering Team
            </p>
            <p style="color:#9ca3af;font-size:11px;margin:12px 0 0;">
              This is an automated notification. Please do not reply directly to this email.
            </p>
          </td>
        </tr>

      </table>
    </td></tr>
  </table>
</body>
</html>`;

// ─── Email: AMC Renewal Reminder ─────────────────────────────
const buildAmcRenewalEmail = (contract) => `
<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"></head>
<body style="margin:0;padding:0;background-color:#f3f4f6;font-family:Arial,Helvetica,sans-serif;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f3f4f6;padding:30px 0;">
    <tr><td align="center">
      <table role="presentation" width="600" cellspacing="0" cellpadding="0"
             style="background:#ffffff;border-radius:10px;overflow:hidden;
                    box-shadow:0 4px 20px rgba(0,0,0,0.08);max-width:600px;width:100%;">

        <!-- Header -->
        <tr>
          <td style="background:linear-gradient(135deg,#92400e 0%,#d97706 100%);
                     padding:32px 40px;text-align:center;">
            <h1 style="color:#ffffff;margin:0;font-size:24px;font-weight:700;">
              ⚙️ Electromech Engineering
            </h1>
            <p style="color:#fde68a;margin:6px 0 0;font-size:14px;">
              AMC Renewal Reminder
            </p>
          </td>
        </tr>

        <!-- Alert Banner -->
        <tr>
          <td style="padding:0;">
            <div style="background:#fef3c7;border-left:4px solid #f59e0b;padding:16px 40px;">
              <p style="color:#92400e;font-size:14px;margin:0;font-weight:600;">
                ⚠️ Your AMC contract expires in <strong>${contract.days_left} day${contract.days_left !== 1 ? 's' : ''}</strong>
                on ${formatDate(contract.end_date)}.
              </p>
            </div>
          </td>
        </tr>

        <!-- Greeting -->
        <tr>
          <td style="padding:24px 40px 10px;">
            <p style="color:#111827;font-size:16px;margin:0;">
              Dear <strong>${contract.client_name}</strong>,
            </p>
            <p style="color:#4b5563;font-size:14px;line-height:1.7;margin:12px 0 0;">
              This is a friendly reminder that your Annual Maintenance Contract is approaching
              its expiry date. To ensure uninterrupted service coverage, we recommend renewing
              your contract before it expires.
            </p>
          </td>
        </tr>

        <!-- Contract Details -->
        <tr>
          <td style="padding:20px 40px;">
            <table role="presentation" width="100%" cellspacing="0" cellpadding="0"
                   style="border:1px solid #e5e7eb;border-radius:8px;overflow:hidden;">
              <tr style="background:#fffbeb;">
                <td colspan="2" style="padding:12px 20px;">
                  <strong style="color:#92400e;font-size:15px;">
                    📄 Contract ID: ${contract.id}
                  </strong>
                </td>
              </tr>
              <tr>
                <td style="padding:12px 20px;border-bottom:1px solid #f0f0f0;
                           width:40%;color:#6b7280;font-size:13px;">Contract Title</td>
                <td style="padding:12px 20px;border-bottom:1px solid #f0f0f0;
                           color:#111827;font-size:14px;font-weight:600;">${contract.title}</td>
              </tr>
              <tr>
                <td style="padding:12px 20px;border-bottom:1px solid #f0f0f0;
                           color:#6b7280;font-size:13px;">Expiry Date</td>
                <td style="padding:12px 20px;border-bottom:1px solid #f0f0f0;
                           color:#dc2626;font-size:14px;font-weight:700;">${formatDate(contract.end_date)}</td>
              </tr>
              <tr>
                <td style="padding:12px 20px;color:#6b7280;font-size:13px;">Days Remaining</td>
                <td style="padding:12px 20px;color:#dc2626;font-size:14px;font-weight:700;">
                  ${contract.days_left} day${contract.days_left !== 1 ? 's' : ''}
                </td>
              </tr>
            </table>
          </td>
        </tr>

        <!-- CTA -->
        <tr>
          <td style="padding:10px 40px 24px;text-align:center;">
            <p style="color:#374151;font-size:14px;margin:0 0 16px;">
              Please contact us to renew your contract and continue enjoying uninterrupted maintenance services.
            </p>
          </td>
        </tr>

        <!-- Footer -->
        <tr>
          <td style="background:#f9fafb;padding:24px 40px;border-top:1px solid #e5e7eb;">
            <p style="color:#374151;font-size:13px;margin:0;font-weight:600;">
              Electromech Engineering Team
            </p>
            <p style="color:#9ca3af;font-size:11px;margin:8px 0 0;">
              This is an automated renewal reminder. Please do not reply directly to this email.
            </p>
          </td>
        </tr>

      </table>
    </td></tr>
  </table>
</body>
</html>`;

// ─── Email: 10-Day Service Reminder ──────────────────────────
const buildServiceReminderEmail = (contract) => `
<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"></head>
<body style="margin:0;padding:0;background-color:#f3f4f6;font-family:Arial,Helvetica,sans-serif;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f3f4f6;padding:30px 0;">
    <tr><td align="center">
      <table role="presentation" width="600" cellspacing="0" cellpadding="0"
             style="background:#ffffff;border-radius:10px;overflow:hidden;
                    box-shadow:0 4px 20px rgba(0,0,0,0.08);max-width:600px;width:100%;">

        <!-- Header -->
        <tr>
          <td style="background:linear-gradient(135deg,#1e40af 0%,#3b82f6 100%);
                     padding:32px 40px;text-align:center;">
            <h1 style="color:#ffffff;margin:0;font-size:24px;font-weight:700;">
              ⚙️ Electromech Engineering
            </h1>
            <p style="color:#bfdbfe;margin:6px 0 0;font-size:14px;">
              Upcoming Service Reminder
            </p>
          </td>
        </tr>

        <!-- Info Banner -->
        <tr>
          <td style="padding:0;">
            <div style="background:#dbeafe;border-left:4px solid #3b82f6;padding:16px 40px;">
              <p style="color:#1e40af;font-size:14px;margin:0;font-weight:600;">
                🔔 Your scheduled service is in <strong>10 days</strong>
                on ${formatDate(contract.next_service_date)}.
              </p>
            </div>
          </td>
        </tr>

        <!-- Greeting -->
        <tr>
          <td style="padding:24px 40px 10px;">
            <p style="color:#111827;font-size:16px;margin:0;">
              Dear <strong>${contract.client_name}</strong>,
            </p>
            <p style="color:#4b5563;font-size:14px;line-height:1.7;margin:12px 0 0;">
              This is a reminder that your next scheduled maintenance service under your
              AMC contract is coming up in <strong>10 days</strong>. Our team will be visiting
              your premises as per the schedule below.
            </p>
          </td>
        </tr>

        <!-- Service Details -->
        <tr>
          <td style="padding:20px 40px;">
            <table role="presentation" width="100%" cellspacing="0" cellpadding="0"
                   style="border:1px solid #e5e7eb;border-radius:8px;overflow:hidden;">
              <tr style="background:#eff6ff;">
                <td colspan="2" style="padding:12px 20px;">
                  <strong style="color:#1e40af;font-size:15px;">
                    📅 Service Appointment Details
                  </strong>
                </td>
              </tr>
              <tr>
                <td style="padding:12px 20px;border-bottom:1px solid #f0f0f0;
                           width:40%;color:#6b7280;font-size:13px;">AMC Contract</td>
                <td style="padding:12px 20px;border-bottom:1px solid #f0f0f0;
                           color:#111827;font-size:14px;font-weight:600;">${contract.id} — ${contract.title}</td>
              </tr>
              <tr>
                <td style="padding:12px 20px;border-bottom:1px solid #f0f0f0;
                           color:#6b7280;font-size:13px;">Scheduled Service Date</td>
                <td style="padding:12px 20px;border-bottom:1px solid #f0f0f0;
                           color:#1d4ed8;font-size:14px;font-weight:700;">${formatDate(contract.next_service_date)}</td>
              </tr>
              <tr>
                <td style="padding:12px 20px;${contract.plant_name ? 'border-bottom:1px solid #f0f0f0;' : ''}color:#6b7280;font-size:13px;">Client Name</td>
                <td style="padding:12px 20px;${contract.plant_name ? 'border-bottom:1px solid #f0f0f0;' : ''}color:#111827;font-size:14px;">${contract.client_name || '—'}</td>
              </tr>
              ${contract.plant_name ? `
              <tr>
                <td style="padding:12px 20px;color:#6b7280;font-size:13px;">Plant</td>
                <td style="padding:12px 20px;color:#111827;font-size:14px;">${contract.plant_name}</td>
              </tr>` : ''}
            </table>
          </td>
        </tr>

        <!-- Instructions -->
        <tr>
          <td style="padding:0 40px 24px;">
            <p style="color:#374151;font-size:14px;margin:0;line-height:1.7;">
              Please ensure that access to the relevant equipment is available on the scheduled date.
              If you need to reschedule or have any questions, please contact us as soon as possible.
            </p>
          </td>
        </tr>

        <!-- Footer -->
        <tr>
          <td style="background:#f9fafb;padding:24px 40px;border-top:1px solid #e5e7eb;">
            <p style="color:#374151;font-size:13px;margin:0;font-weight:600;">
              Electromech Engineering Team
            </p>
            <p style="color:#9ca3af;font-size:11px;margin:8px 0 0;">
              This is an automated service reminder. Please do not reply directly to this email.
            </p>
          </td>
        </tr>

      </table>
    </td></tr>
  </table>
</body>
</html>`;

// ────────────────────────────────────────────────────────────
// GET /api/amc
// ────────────────────────────────────────────────────────────
const getAmcContracts = async (req, res) => {
  try {
    const page   = Math.max(1, parseInt(req.query.page)  || 1);
    const limit  = Math.min(500, Math.max(1, parseInt(req.query.limit) || 50));
    const offset = (page - 1) * limit;
    const { status, client_id, plant_id, po_number, search } = req.query;

    const conditions = [];
    const values     = [];

    if (status) {
      values.push(status);
      conditions.push(`a.status = $${values.length}`);
    }
    if (client_id) {
      values.push(parseInt(client_id));
      conditions.push(`a.client_id = $${values.length}`);
    }
    if (plant_id) {
      values.push(parseInt(plant_id));
      conditions.push(`a.plant_id = $${values.length}`);
    }
    if (po_number) {
      values.push(po_number);
      conditions.push(`a.po_number = $${values.length}`);
    }
    if (search) {
      values.push(`%${search.toLowerCase()}%`);
      const i = values.length;
      conditions.push(`(LOWER(a.id) LIKE $${i} OR LOWER(a.title) LIKE $${i} OR LOWER(c.name) LIKE $${i}
        OR LOWER(COALESCE(p.plant_name, a.plant_name, '')) LIKE $${i} OR LOWER(COALESCE(p.location, '')) LIKE $${i})`);
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

    const countResult = await pool.query(
      `SELECT COUNT(*) FROM amc_contracts a
       LEFT JOIN clients c ON c.id = a.client_id
       LEFT JOIN client_plants p ON p.id = a.plant_id
       ${where}`, values
    );
    const total = parseInt(countResult.rows[0].count);

    values.push(limit, offset);
    const result = await pool.query(
      `SELECT
         a.id, a.client_id, c.name AS client_name, c.email AS client_email,
         a.title,${AMC_PLANT_COLUMNS}
         a.po_number, a.start_date, a.end_date, a.value,
         a.status, a.next_service_date, a.renewal_reminder_days,
         a.visit_count, a.pumps_count, a.per_pump_price, a.total_price, a.gst_percent,
         a.last_service_date, a.breakdown_visit_count,
         a.service_date_1, a.service_date_2, a.service_date_3,
         a.service_date_4, a.service_date_5, a.service_date_6,
         a.service_date_7, a.service_date_8, a.nature,
         (a.end_date - CURRENT_DATE) AS days_left,
         a.created_by_user_id,
         NULLIF(TRIM(CONCAT(u.first_name, ' ', u.last_name)), '') AS created_by_name,
         a.created_at, a.updated_at
       FROM amc_contracts a
       LEFT JOIN clients c ON c.id = a.client_id
       LEFT JOIN client_plants p ON p.id = a.plant_id
       LEFT JOIN users   u ON u.id = a.created_by_user_id
       ${where}
       ORDER BY a.created_at DESC
       LIMIT $${values.length - 1} OFFSET $${values.length}`,
      values
    );

    const contracts = result.rows;
    for (const contract of contracts) {
      const [svc, pumpsRes] = await Promise.all([
        pool.query('SELECT service_name FROM amc_services WHERE amc_id = $1 ORDER BY id', [contract.id]),
        pool.query('SELECT id, serial_number, model_number FROM amc_pumps WHERE amc_id = $1 ORDER BY id', [contract.id]),
      ]);
      contract.services = svc.rows.map(r => r.service_name);
      contract.pumps    = pumpsRes.rows;
    }

    return res.status(200).json({
      success: true,
      data: contracts,
      pagination: { total, page, limit, total_pages: Math.ceil(total / limit) },
    });

  } catch (error) {
    console.error('Get AMC contracts error:', error);
    return Errors.internalError(res);
  }
};

// ────────────────────────────────────────────────────────────
// POST /api/amc
// ────────────────────────────────────────────────────────────
const createAmcContract = async (req, res) => {
  const dbClient = await pool.connect();
  try {
    const {
      client_id, title, start_date, end_date, value,
      next_service_date, renewal_reminder_days = 30,
      services = [], pumps = [], po_number, plant_id, plant_name,
      visit_count, pumps_count, per_pump_price, total_price, gst_percent,
      last_service_date, breakdown_visit_count,
      service_date_1, service_date_2, service_date_3,
      service_date_4, service_date_5, service_date_6,
      service_date_7, service_date_8, nature,
    } = req.body;
    const serviceDates = {
      service_date_1, service_date_2, service_date_3, service_date_4,
      service_date_5, service_date_6, service_date_7, service_date_8,
    };

    const missing = [];
    if (!client_id)  missing.push('client_id');
    if (!title)      missing.push('title');
    if (!start_date) missing.push('start_date');
    if (!end_date)   missing.push('end_date');
    if (!value)      missing.push('value');
    if (missing.length > 0) {
      return sendError(res, 400, ERROR_CODES.MISSING_REQUIRED_FIELDS,
        `Please fill in all required fields: ${missing.join(', ')}.`,
        { missing_fields: missing });
    }

    if (new Date(end_date) <= new Date(start_date)) {
      return sendError(res, 400, ERROR_CODES.VALIDATION_ERROR,
        'end_date must be after start_date.');
    }

    if (renewal_reminder_days < 1 || renewal_reminder_days > 365) {
      return sendError(res, 400, ERROR_CODES.VALIDATION_ERROR,
        'renewal_reminder_days must be between 1 and 365.');
    }

    if (visit_count !== undefined && visit_count !== null && visit_count !== '') {
      const serviceDateCheck = validateServiceDates(parseInt(visit_count), serviceDates);
      if (serviceDateCheck) {
        if (serviceDateCheck.error) {
          return sendError(res, 400, ERROR_CODES.VALIDATION_ERROR, serviceDateCheck.error);
        }
        return sendError(res, 400, ERROR_CODES.VALIDATION_ERROR,
          `visit_count is ${visit_count}, so the following service dates are required: ${serviceDateCheck.missing.join(', ')}.`,
          { missing_fields: serviceDateCheck.missing });
      }
    }

    const natureRes = resolveNature(nature, visit_count);
    if (natureRes.error) return sendError(res, 400, ERROR_CODES.VALIDATION_ERROR, natureRes.error, { field: 'nature' });

    // ── Validate po_number uniqueness if provided ─────────────
    if (po_number) {
      const poCheck = await dbClient.query(
        'SELECT id FROM amc_contracts WHERE po_number = $1 LIMIT 1',
        [po_number]
      );
      if (poCheck.rows.length > 0) {
        return sendError(res, 400, ERROR_CODES.VALIDATION_ERROR,
          `PO Number "${po_number}" is already in use by another AMC contract.`,
          { field: 'po_number' });
      }
    }

    // Validate client exists + get email
    const clientCheck = await dbClient.query(
      'SELECT id, name, email, phone FROM clients WHERE id = $1', [client_id]
    );
    if (clientCheck.rows.length === 0) return Errors.clientNotFound(res);
    const clientRow = clientCheck.rows[0];

    await dbClient.query('BEGIN');

    const plantRes = await resolvePlant(dbClient, clientRow.id, plant_id, plant_name);
    if (plantRes.error) {
      await dbClient.query('ROLLBACK');
      return sendError(res, 400, ERROR_CODES.VALIDATION_ERROR, plantRes.error, { field: 'plant_id' });
    }
    const plant = plantRes.plant;

    const amcId = await generateAmcId(dbClient);
    const status = computeAmcStatus(end_date, renewal_reminder_days);

    const result = await dbClient.query(
      `INSERT INTO amc_contracts
         (id, client_id, title, start_date, end_date, value, status,
          next_service_date, renewal_reminder_days, po_number, created_by_user_id,
          visit_count, pumps_count, per_pump_price, total_price, gst_percent,
          last_service_date,
          service_date_1, service_date_2, service_date_3,
          service_date_4, service_date_5, service_date_6,
          breakdown_visit_count, plant_id, plant_name,
          service_date_7, service_date_8, nature)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29)
       RETURNING *`,
      [
        amcId, client_id, title.trim(), start_date, end_date,
        parseFloat(value), status,
        next_service_date || null, renewal_reminder_days,
        po_number || null, req.user.id,
        visit_count    !== undefined && visit_count    !== null && visit_count    !== '' ? parseInt(visit_count)      : null,
        pumps_count    !== undefined && pumps_count    !== null && pumps_count    !== '' ? parseInt(pumps_count)      : null,
        per_pump_price !== undefined && per_pump_price !== null && per_pump_price !== '' ? parseFloat(per_pump_price) : null,
        total_price    !== undefined && total_price    !== null && total_price    !== '' ? parseFloat(total_price)    : null,
        gst_percent    !== undefined && gst_percent    !== null && gst_percent    !== '' ? parseFloat(gst_percent)    : null,
        last_service_date || null,
        service_date_1 || null, service_date_2 || null, service_date_3 || null,
        service_date_4 || null, service_date_5 || null, service_date_6 || null,
        breakdown_visit_count !== undefined && breakdown_visit_count !== null && breakdown_visit_count !== '' ? parseInt(breakdown_visit_count) : null,
        plant ? plant.id : null, plant ? plant.plant_name : null,
        service_date_7 || null, service_date_8 || null, natureRes.nature,
      ]
    );

    const contract = result.rows[0];

    if (services.length > 0) {
      for (const svc of services) {
        await dbClient.query(
          'INSERT INTO amc_services (amc_id, service_name) VALUES ($1, $2)',
          [amcId, svc.trim()]
        );
      }
    }

    if (pumps.length > 0) {
      for (const pump of pumps) {
        if (!pump.serial_number || !pump.model_number) continue;
        await dbClient.query(
          'INSERT INTO amc_pumps (amc_id, serial_number, model_number) VALUES ($1, $2, $3)',
          [amcId, pump.serial_number.trim(), pump.model_number.trim()]
        );
      }
    }

    // AMC calendar → planned visits on the Visit Schedule
    contract.visit_sync = await syncAmcVisits(dbClient, amcId, { userId: req.user.id });

    await dbClient.query('COMMIT');

    const pumpsRows = await pool.query(
      'SELECT id, serial_number, model_number FROM amc_pumps WHERE amc_id = $1 ORDER BY id',
      [amcId]
    );
    contract.services    = services;
    contract.pumps       = pumpsRows.rows;
    contract.client_name = clientRow.name;
    contract.client_email = clientRow.email;
    contract.days_left   = Math.ceil((new Date(end_date) - new Date()) / (1000 * 60 * 60 * 24));

    // ── Respond IMMEDIATELY — never block on notifications ──
    res.status(201).json({
      success: true,
      message: `AMC contract ${amcId} created for ${contract.client_name}.`,
      data: contract,
    });

    // ── WhatsApp: fire-and-forget — client confirmation ──────
    const whatsappTo = formatWhatsAppNumber(clientRow.phone);
    if (!whatsappTo) {
      console.warn(`[WhatsApp] Skipped amc_created for ${amcId} — client "${clientRow.name}" (id=${client_id}) has no phone number on file.`);
    } else {
      sendWhatsAppTemplateMessage({
        to: whatsappTo,
        templateName: 'amc_created',
        components: [{
          type: 'body',
          parameters: [
            { type: 'text', text: clientRow.name },
            { type: 'text', text: amcId },
            { type: 'text', text: title.trim() },
            { type: 'text', text: formatDate(start_date) },
            { type: 'text', text: formatDate(end_date) },
            { type: 'text', text: `₹${parseFloat(value).toLocaleString('en-IN', { minimumFractionDigits: 2 })}` },
          ],
        }],
      }).catch(e => console.error('[WhatsApp] amc_created notify', e.message));
    }

    // ── WS notification + activity log: .catch so they never throw ──
    notify({
      event:       'amc_created',
      title:       'New AMC Contract Created',
      message:     `${amcId} — ${title.trim()} for ${contract.client_name}`,
      entity_type: 'amc',
      entity_id:   amcId,
      roles:       ['admin', 'manager'],
    }, wsManager).catch(e => console.error('[amc notify]', e.message));

    logActivity({
      type:         'amc',
      action:       `AMC ${amcId} created — ${title.trim()} for ${contract.client_name}`,
      entity_type:  'amc',
      entity_id:    amcId,
      performed_by: req.user.id,
    }).catch(e => console.error('[amc activity]', e.message));

  } catch (error) {
    await dbClient.query('ROLLBACK');
    console.error('Create AMC error:', error);
    if (!res.headersSent) return Errors.internalError(res);
  } finally {
    dbClient.release();
  }
};

// ────────────────────────────────────────────────────────────
// GET /api/amc/expiring — used by cron job
// ────────────────────────────────────────────────────────────
const getExpiringContracts = async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT
         a.id, a.client_id, c.name AS client_name,
         c.email AS client_email, c.contact_person,
         a.title, COALESCE(p.plant_name, a.plant_name) AS plant_name, p.location AS plant_location,
         a.po_number, a.end_date, a.renewal_reminder_days,
         a.next_service_date,
         (a.end_date - CURRENT_DATE) AS days_left
       FROM amc_contracts a
       LEFT JOIN clients c ON c.id = a.client_id
       LEFT JOIN client_plants p ON p.id = a.plant_id
       WHERE (a.end_date - a.renewal_reminder_days) <= CURRENT_DATE
         AND a.end_date >= CURRENT_DATE
       ORDER BY a.end_date ASC`
    );

    return res.status(200).json({ success: true, data: result.rows });

  } catch (error) {
    console.error('Get expiring AMC error:', error);
    return Errors.internalError(res);
  }
};

// ────────────────────────────────────────────────────────────
// GET /api/amc/:id
// ────────────────────────────────────────────────────────────
const getAmcById = async (req, res) => {
  try {
    const { id } = req.params;

    const result = await pool.query(
      `SELECT
         a.id, a.client_id, c.name AS client_name, c.email AS client_email,
         a.title,${AMC_PLANT_COLUMNS}
         a.po_number, a.start_date, a.end_date, a.value,
         a.status, a.next_service_date, a.renewal_reminder_days,
         a.visit_count, a.pumps_count, a.per_pump_price, a.total_price, a.gst_percent,
         a.last_service_date, a.breakdown_visit_count,
         a.service_date_1, a.service_date_2, a.service_date_3,
         a.service_date_4, a.service_date_5, a.service_date_6,
         a.service_date_7, a.service_date_8, a.nature,
         (a.end_date - CURRENT_DATE) AS days_left,
         a.created_by_user_id,
         NULLIF(TRIM(CONCAT(u.first_name, ' ', u.last_name)), '') AS created_by_name,
         a.created_at, a.updated_at
       FROM amc_contracts a
       LEFT JOIN clients c ON c.id = a.client_id
       LEFT JOIN client_plants p ON p.id = a.plant_id
       LEFT JOIN users   u ON u.id = a.created_by_user_id
       WHERE a.id = $1`,
      [id]
    );

    if (result.rows.length === 0) {
      return sendError(res, 404, ERROR_CODES.CLIENT_NOT_FOUND, 'AMC contract not found.');
    }

    const contract = result.rows[0];
    const [svc, pumpsRes] = await Promise.all([
      pool.query('SELECT service_name FROM amc_services WHERE amc_id = $1 ORDER BY id', [id]),
      pool.query('SELECT id, serial_number, model_number FROM amc_pumps WHERE amc_id = $1 ORDER BY id', [id]),
    ]);
    contract.services = svc.rows.map(r => r.service_name);
    contract.pumps    = pumpsRes.rows;
    await attachPumpHistory(pool, contract);

    return res.status(200).json({ success: true, data: contract });

  } catch (error) {
    console.error('Get AMC by ID error:', error);
    return Errors.internalError(res);
  }
};

// ────────────────────────────────────────────────────────────
// POST /api/amc/:id/send-email
// Manually send the AMC contract details to an email address
// supplied by the caller (not necessarily the client's stored email).
// ────────────────────────────────────────────────────────────
const sendAmcEmail = async (req, res) => {
  try {
    const { id } = req.params;
    const { email } = req.body;

    if (!email) {
      return sendError(res, 400, ERROR_CODES.MISSING_REQUIRED_FIELDS,
        'email is required.', { field: 'email' });
    }
    if (!isValidEmail(email)) {
      return sendError(res, 400, ERROR_CODES.VALIDATION_ERROR,
        'A valid email address is required.', { field: 'email' });
    }

    const result = await pool.query(
      `SELECT
         a.id, a.client_id, c.name AS client_name,
         a.title, COALESCE(p.plant_name, a.plant_name) AS plant_name, a.start_date, a.end_date, a.value,
         a.next_service_date
       FROM amc_contracts a
       LEFT JOIN clients c ON c.id = a.client_id
       LEFT JOIN client_plants p ON p.id = a.plant_id
       WHERE a.id = $1`,
      [id]
    );

    if (result.rows.length === 0) {
      return sendError(res, 404, ERROR_CODES.CLIENT_NOT_FOUND, 'AMC contract not found.');
    }

    const contract = result.rows[0];
    const svc = await pool.query(
      'SELECT service_name FROM amc_services WHERE amc_id = $1 ORDER BY id', [id]
    );
    contract.services = svc.rows.map(r => r.service_name);

    const html = buildAmcContractEmail(contract);
    sendNotification('amc_manual_email', {
      to:      email,
      subject: `AMC Contract ${id} Details — ${contract.title} | Electromech Engineering`,
      html,
    });

    logActivity({
      type:         'amc',
      action:       `AMC ${id} details emailed to ${email}`,
      entity_type:  'amc',
      entity_id:    id,
      performed_by: req.user.id,
    }).catch(e => console.error('[amc activity]', e.message));

    return res.status(200).json({
      success: true,
      message: `AMC contract ${id} details sent to ${email}.`,
    });

  } catch (error) {
    console.error('Send AMC email error:', error);
    return Errors.internalError(res);
  }
};

// ────────────────────────────────────────────────────────────
// PUT /api/amc/:id
// ────────────────────────────────────────────────────────────
const updateAmcContract = async (req, res) => {
  const dbClient = await pool.connect();
  try {
    const { id } = req.params;

    const existCheck = await dbClient.query('SELECT * FROM amc_contracts WHERE id = $1', [id]);
    if (existCheck.rows.length === 0) {
      return sendError(res, 404, ERROR_CODES.CLIENT_NOT_FOUND, 'AMC contract not found.');
    }

    const cur = existCheck.rows[0];
    const {
      title, end_date, value,
      next_service_date, renewal_reminder_days,
      services, pumps, po_number, plant_id, plant_name,
      visit_count, pumps_count, per_pump_price, total_price, gst_percent,
      last_service_date, breakdown_visit_count,
      service_date_1, service_date_2, service_date_3,
      service_date_4, service_date_5, service_date_6,
      service_date_7, service_date_8, nature,
    } = req.body;

    const newTitle           = title                ? title.trim()               : cur.title;
    const newEndDate         = end_date             || cur.end_date;
    const newValue           = value                !== undefined ? parseFloat(value) : cur.value;
    const newNextServiceDate = next_service_date    !== undefined ? next_service_date  : cur.next_service_date;
    const newReminderDays    = renewal_reminder_days !== undefined ? renewal_reminder_days : cur.renewal_reminder_days;
    const newPoNumber        = po_number            !== undefined ? po_number           : cur.po_number;
    const newLastServiceDate = last_service_date    !== undefined ? (last_service_date || null) : cur.last_service_date;

    const numOrNull = (v) => (v === '' || v === null ? null : v);
    const newVisitCount    = visit_count    !== undefined ? (numOrNull(visit_count)    === null ? null : parseInt(visit_count))      : cur.visit_count;
    const newPumpsCount    = pumps_count    !== undefined ? (numOrNull(pumps_count)    === null ? null : parseInt(pumps_count))      : cur.pumps_count;
    const newPerPumpPrice  = per_pump_price !== undefined ? (numOrNull(per_pump_price) === null ? null : parseFloat(per_pump_price)) : cur.per_pump_price;
    const newTotalPrice    = total_price    !== undefined ? (numOrNull(total_price)    === null ? null : parseFloat(total_price))    : cur.total_price;
    const newGstPercent    = gst_percent    !== undefined ? (numOrNull(gst_percent)    === null ? null : parseFloat(gst_percent))    : cur.gst_percent;
    const newBreakdownVisitCount = breakdown_visit_count !== undefined ? (numOrNull(breakdown_visit_count) === null ? null : parseInt(breakdown_visit_count)) : cur.breakdown_visit_count;

    const newServiceDate1 = service_date_1 !== undefined ? (service_date_1 || null) : cur.service_date_1;
    const newServiceDate2 = service_date_2 !== undefined ? (service_date_2 || null) : cur.service_date_2;
    const newServiceDate3 = service_date_3 !== undefined ? (service_date_3 || null) : cur.service_date_3;
    const newServiceDate4 = service_date_4 !== undefined ? (service_date_4 || null) : cur.service_date_4;
    const newServiceDate5 = service_date_5 !== undefined ? (service_date_5 || null) : cur.service_date_5;
    const newServiceDate6 = service_date_6 !== undefined ? (service_date_6 || null) : cur.service_date_6;
    const newServiceDate7 = service_date_7 !== undefined ? (service_date_7 || null) : cur.service_date_7;
    const newServiceDate8 = service_date_8 !== undefined ? (service_date_8 || null) : cur.service_date_8;

    const natureRes = nature !== undefined
      ? resolveNature(nature, newVisitCount)
      : { nature: cur.nature || natureFromVisitCount(newVisitCount) };
    if (natureRes.error) return sendError(res, 400, ERROR_CODES.VALIDATION_ERROR, natureRes.error, { field: 'nature' });

    if (newReminderDays < 1 || newReminderDays > 365) {
      return sendError(res, 400, ERROR_CODES.VALIDATION_ERROR,
        'renewal_reminder_days must be between 1 and 365.');
    }

    if (newVisitCount !== undefined && newVisitCount !== null) {
      const serviceDateCheck = validateServiceDates(newVisitCount, {
        service_date_1: newServiceDate1, service_date_2: newServiceDate2, service_date_3: newServiceDate3,
        service_date_4: newServiceDate4, service_date_5: newServiceDate5, service_date_6: newServiceDate6,
        service_date_7: newServiceDate7, service_date_8: newServiceDate8,
      });
      if (serviceDateCheck) {
        if (serviceDateCheck.error) {
          return sendError(res, 400, ERROR_CODES.VALIDATION_ERROR, serviceDateCheck.error);
        }
        return sendError(res, 400, ERROR_CODES.VALIDATION_ERROR,
          `visit_count is ${newVisitCount}, so the following service dates are required: ${serviceDateCheck.missing.join(', ')}.`,
          { missing_fields: serviceDateCheck.missing });
      }
    }

    // Check PO uniqueness if changing
    if (newPoNumber && newPoNumber !== cur.po_number) {
      const poCheck = await dbClient.query(
        'SELECT id FROM amc_contracts WHERE po_number = $1 AND id != $2 LIMIT 1',
        [newPoNumber, id]
      );
      if (poCheck.rows.length > 0) {
        return sendError(res, 400, ERROR_CODES.VALIDATION_ERROR,
          `PO Number "${newPoNumber}" is already in use by another AMC contract.`,
          { field: 'po_number' });
      }
    }

    const newStatus = computeAmcStatus(newEndDate, newReminderDays);

    await dbClient.query('BEGIN');

    // Plant: plant_id (or legacy plant_name) when sent, else keep current
    let newPlantId   = cur.plant_id;
    let newPlantName = cur.plant_name;
    if (plant_id !== undefined || plant_name !== undefined) {
      const plantRes = await resolvePlant(dbClient, cur.client_id, plant_id, plant_name);
      if (plantRes.error) {
        await dbClient.query('ROLLBACK');
        return sendError(res, 400, ERROR_CODES.VALIDATION_ERROR, plantRes.error, { field: 'plant_id' });
      }
      newPlantId   = plantRes.plant ? plantRes.plant.id : null;
      newPlantName = plantRes.plant ? plantRes.plant.plant_name : null;
    }

    const result = await dbClient.query(
      `UPDATE amc_contracts
       SET title=$1, end_date=$2, value=$3, status=$4,
           next_service_date=$5, renewal_reminder_days=$6, po_number=$7,
           visit_count=$8, pumps_count=$9, per_pump_price=$10,
           total_price=$11, gst_percent=$12, last_service_date=$13,
           service_date_1=$14, service_date_2=$15, service_date_3=$16,
           service_date_4=$17, service_date_5=$18, service_date_6=$19,
           breakdown_visit_count=$20, plant_name=$21, plant_id=$22,
           service_date_7=$24, service_date_8=$25, nature=$26
       WHERE id=$23
       RETURNING *`,
      [newTitle, newEndDate, newValue, newStatus,
       newNextServiceDate, newReminderDays, newPoNumber || null,
       newVisitCount, newPumpsCount, newPerPumpPrice, newTotalPrice, newGstPercent,
       newLastServiceDate,
       newServiceDate1, newServiceDate2, newServiceDate3,
       newServiceDate4, newServiceDate5, newServiceDate6,
       newBreakdownVisitCount, newPlantName, newPlantId,
       id, newServiceDate7, newServiceDate8, natureRes.nature]
    );

    if (Array.isArray(services)) {
      await dbClient.query('DELETE FROM amc_services WHERE amc_id = $1', [id]);
      for (const svc of services) {
        await dbClient.query(
          'INSERT INTO amc_services (amc_id, service_name) VALUES ($1, $2)',
          [id, svc.trim()]
        );
      }
    }

    if (Array.isArray(pumps)) {
      // Update pumps in place (matched by id, else serial number) so the
      // service history recorded against them is kept.
      const existingPumps = (await dbClient.query(
        'SELECT id, serial_number FROM amc_pumps WHERE amc_id = $1', [id]
      )).rows;
      const keep = new Set();
      for (const pump of pumps) {
        if (!pump.serial_number || !pump.model_number) continue;
        const serial = pump.serial_number.trim();
        const match = existingPumps.find(e => !keep.has(e.id) && (
          (pump.id && e.id === Number(pump.id)) || e.serial_number.trim().toLowerCase() === serial.toLowerCase()
        ));
        if (match) {
          await dbClient.query(
            'UPDATE amc_pumps SET serial_number = $1, model_number = $2 WHERE id = $3',
            [serial, pump.model_number.trim(), match.id]
          );
          keep.add(match.id);
        } else {
          const ins = await dbClient.query(
            'INSERT INTO amc_pumps (amc_id, serial_number, model_number) VALUES ($1, $2, $3) RETURNING id',
            [id, serial, pump.model_number.trim()]
          );
          keep.add(ins.rows[0].id);
        }
      }
      await dbClient.query(
        'DELETE FROM amc_pumps WHERE amc_id = $1 AND NOT (id = ANY($2::int[]))',
        [id, [...keep]]
      );
    }

    // AMC calendar → move / add / remove planned visits on the Visit Schedule
    const visitSync = await syncAmcVisits(dbClient, id, { userId: req.user.id });

    await dbClient.query('COMMIT');

    const updated = result.rows[0];
    updated.visit_sync = visitSync;
    const [svc, pumpsRes] = await Promise.all([
      pool.query('SELECT service_name FROM amc_services WHERE amc_id = $1 ORDER BY id', [id]),
      pool.query('SELECT id, serial_number, model_number FROM amc_pumps WHERE amc_id = $1 ORDER BY id', [id]),
    ]);
    updated.services = svc.rows.map(r => r.service_name);
    updated.pumps    = pumpsRes.rows;

    await logActivity({
      type:         'amc',
      action:       `AMC ${id} updated`,
      entity_type:  'amc',
      entity_id:    id,
      performed_by: req.user.id,
    });

    return res.status(200).json({
      success: true,
      message: 'AMC contract updated successfully.',
      data: updated,
    });

  } catch (error) {
    await dbClient.query('ROLLBACK');
    console.error('Update AMC error:', error);
    return Errors.internalError(res);
  } finally {
    dbClient.release();
  }
};

// ────────────────────────────────────────────────────────────
// DELETE /api/amc/:id  — admin only
// ────────────────────────────────────────────────────────────
const deleteAmcContract = async (req, res) => {
  try {
    const { id } = req.params;

    const existCheck = await pool.query('SELECT id, title FROM amc_contracts WHERE id = $1', [id]);
    if (existCheck.rows.length === 0) {
      return sendError(res, 404, ERROR_CODES.CLIENT_NOT_FOUND, 'AMC contract not found.');
    }

    // Planned calendar visits that never started go with the contract;
    // anything already assigned / worked on stays as history.
    await pool.query(
      `DELETE FROM jobs j
       WHERE j.amc_id = $1 AND j.amc_visit_no IS NOT NULL AND j.status = 'Raised'
         AND NOT EXISTS (SELECT 1 FROM reports r WHERE r.job_id = j.id)`,
      [id]
    );
    await pool.query('DELETE FROM amc_contracts WHERE id = $1', [id]);

    await logActivity({
      type:         'amc',
      action:       `AMC ${id} deleted — ${existCheck.rows[0].title}`,
      entity_type:  'amc',
      entity_id:    id,
      performed_by: req.user.id,
    });

    return res.status(200).json({
      success: true,
      message: `AMC contract "${existCheck.rows[0].title}" deleted successfully.`,
    });

  } catch (error) {
    console.error('Delete AMC error:', error);
    return Errors.internalError(res);
  }
};

// ────────────────────────────────────────────────────────────
// AMC Calendar — shared loader for the calendar page and its Excel export
// Contracts that run during the period, each with its visits in that
// period and its pumps (with per-pump service history). Calendar dates
// that have no visit job yet are included with unsynced: true.
// ────────────────────────────────────────────────────────────
const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const toYmd = ymdLocal;

// Period: calendar year (Jan–Dec) or financial year (Apr–Mar) with ?fy=1
const resolvePeriod = (q) => {
  const fy  = q.fy === '1' || q.fy === 'true' || q.fy === true;
  const now = new Date();
  const defaultYear = fy ? (now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1) : now.getFullYear();
  const year = parseInt(q.year) || defaultYear;
  const startMonth = fy ? 4 : 1;
  const months = Array.from({ length: 12 }, (_, i) => {
    const m = ((startMonth - 1 + i) % 12) + 1;
    const y = year + (startMonth - 1 + i >= 12 ? 1 : 0);
    return { y, m, label: `${MONTH_SHORT[m - 1]} ${String(y).slice(2)}` };
  });
  return {
    fy, year, months,
    start: fy ? `${year}-04-01` : `${year}-01-01`,
    end:   fy ? `${year + 1}-03-31` : `${year}-12-31`,
    label: fy ? `FY ${String(year).slice(2)}-${String(year + 1).slice(2)}` : String(year),
  };
};

const loadAmcCalendar = async ({ start, end, client_id, plant_id, status }) => {
  const values     = [start, end];
  const conditions = ['a.start_date <= $2::date', 'a.end_date >= $1::date'];

  if (status)    { values.push(status);              conditions.push(`a.status = $${values.length}`); }
  if (client_id) { values.push(parseInt(client_id)); conditions.push(`a.client_id = $${values.length}`); }
  if (plant_id)  { values.push(parseInt(plant_id));  conditions.push(`a.plant_id = $${values.length}`); }

  const amcRes = await pool.query(
    `SELECT
       a.id, a.client_id, c.name AS client_name, a.title, a.status,
       a.start_date, a.end_date, a.visit_count, a.nature, a.po_number,
       a.per_pump_price, a.total_price, a.breakdown_visit_count, a.renewal_reminder_days,
       (a.end_date - CURRENT_DATE) AS days_left,${AMC_PLANT_COLUMNS}
       a.pumps_count AS pumps_count_set,
       a.service_date_1, a.service_date_2, a.service_date_3, a.service_date_4,
       a.service_date_5, a.service_date_6, a.service_date_7, a.service_date_8
     FROM amc_contracts a
     LEFT JOIN clients c       ON c.id = a.client_id
     LEFT JOIN client_plants p ON p.id = a.plant_id
     WHERE ${conditions.join(' AND ')}
     ORDER BY c.name ASC, COALESCE(p.plant_name, a.plant_name, '') ASC, a.id ASC`,
    values
  );
  const amcs = amcRes.rows;
  if (!amcs.length) return amcs;
  const ids = amcs.map(a => a.id);

  const [visitRes, pumpRes, nextRes, history] = await Promise.all([
    pool.query(
      `SELECT
         j.id, j.amc_id, j.amc_visit_no, j.status, j.category, j.remarks,
         j.contact_person, j.plant_location,
         ${VISIT_DATE_SQL}   AS visit_date,
         ${VISIT_STATUS_SQL} AS visit_status,
         (
           SELECT string_agg(t.name, ', ' ORDER BY jt.assigned_at)
           FROM job_technicians jt
           JOIN technicians t ON t.id = jt.technician_id
           WHERE jt.job_id = j.id
         ) AS technician_names,
         EXISTS (SELECT 1 FROM reports r WHERE r.job_id = j.id) AS has_report
       FROM jobs j
       WHERE j.amc_id = ANY($1)
         AND j.status::text <> 'Cancelled'
         AND ${VISIT_DATE_SQL} BETWEEN $2::date AND $3::date
       ORDER BY ${VISIT_DATE_SQL} ASC, j.id ASC`,
      [ids, start, end]
    ),
    pool.query(
      'SELECT id, amc_id, serial_number, model_number FROM amc_pumps WHERE amc_id = ANY($1) ORDER BY amc_id, id',
      [ids]
    ),
    pool.query(
      `SELECT j.amc_id, MIN(${VISIT_DATE_SQL}) AS d FROM jobs j
       WHERE j.amc_id = ANY($1) AND j.status::text NOT IN ('Closed', 'Cancelled') AND ${VISIT_DATE_SQL} >= CURRENT_DATE
       GROUP BY j.amc_id`,
      [ids]
    ),
    loadPumpHistory(pool, ids),
  ]);

  const visitsByAmc = {};
  for (const v of visitRes.rows) {
    v.visit_date = toYmd(v.visit_date);
    (visitsByAmc[v.amc_id] = visitsByAmc[v.amc_id] || []).push(v);
  }
  const pumpsByAmc = {};
  for (const pump of pumpRes.rows) (pumpsByAmc[pump.amc_id] = pumpsByAmc[pump.amc_id] || []).push(pump);
  const nextPlannedByAmc = Object.fromEntries(nextRes.rows.map(r => [r.amc_id, toYmd(r.d)]));

  const today = toYmd(new Date());
  for (const amc of amcs) {
    const visits = visitsByAmc[amc.id] || [];
    const linkedNos = new Set(visits.map(v => v.amc_visit_no).filter(Boolean));
    const total = Math.min(parseInt(amc.visit_count) || SERVICE_DATE_FIELDS.length, SERVICE_DATE_FIELDS.length);

    // Calendar dates not yet on the Visit Schedule
    for (let no = 1; no <= total; no++) {
      const date = toYmd(amc[`service_date_${no}`]);
      if (!date || linkedNos.has(no) || date < start || date > end) continue;
      visits.push({
        id: null, amc_id: amc.id, amc_visit_no: no, status: null, category: 'AMC Visit',
        visit_date: date, visit_status: date < today ? 'Pending' : 'Planned',
        technician_names: null, has_report: false, remarks: null,
        contact_person: amc.contact_person, plant_location: amc.plant_location,
        unsynced: true,
      });
    }
    visits.sort((x, y) => (x.visit_date < y.visit_date ? -1 : x.visit_date > y.visit_date ? 1 : 0));

    SERVICE_DATE_FIELDS.forEach(f => delete amc[f]);
    amc.start_date  = toYmd(amc.start_date);
    amc.end_date    = toYmd(amc.end_date);
    amc.days_left   = amc.days_left === null ? null : parseInt(amc.days_left);
    amc.visits      = visits;
    amc.pumps       = (pumpsByAmc[amc.id] || []).map(pump => {
      const h = history.get(pump.id) || { service_dates: [], breakdown_dates: [] };
      return { ...pump, ...h, next_service: nextPumpService(amc, h, nextPlannedByAmc[amc.id]) };
    });
    amc.pumps_count = amc.pumps_count_set ?? amc.pumps.length;
    delete amc.pumps_count_set;
    amc.next_planned = nextPlannedByAmc[amc.id] || null;
    // Register status: Expired / About To Expire (within the renewal warning days) / On Time
    amc.register_status = amc.days_left < 0 ? 'Expired'
      : amc.days_left <= (amc.renewal_reminder_days || 30) ? 'About To Expire' : 'On Time';
  }
  return amcs;
};

// ────────────────────────────────────────────────────────────
// GET /api/amc/calendar?year=2026 &fy=1 &client_id= &plant_id= &status=
// Client-wise / plant-wise AMC visit calendar for a calendar year,
// or a financial year (Apr–Mar) with fy=1.
// ────────────────────────────────────────────────────────────
const getAmcCalendar = async (req, res) => {
  try {
    const period = resolvePeriod(req.query);
    const { client_id, plant_id, status } = req.query;
    const amcs = await loadAmcCalendar({ start: period.start, end: period.end, client_id, plant_id, status });

    const allVisits = amcs.flatMap(a => a.visits);
    const byStatus  = {};
    for (const v of allVisits) byStatus[v.visit_status] = (byStatus[v.visit_status] || 0) + 1;

    return res.status(200).json({
      success: true,
      year: period.year,
      period: { fy: period.fy, start: period.start, end: period.end, label: period.label, months: period.months },
      summary: {
        contracts: amcs.length,
        clients:   new Set(amcs.map(a => a.client_id)).size,
        plants:    new Set(amcs.map(a => a.plant_id).filter(Boolean)).size,
        pumps:     amcs.reduce((n, a) => n + (parseInt(a.pumps_count) || 0), 0),
        visits:    allVisits.length,
        by_status: byStatus,
      },
      data: amcs,
    });
  } catch (error) {
    console.error('AMC calendar error:', error);
    return Errors.internalError(res);
  }
};

// ────────────────────────────────────────────────────────────
// POST /api/amc/sync-visits — admin
// One-time back-fill: create Visit Schedule entries for the upcoming
// calendar dates of every running AMC (past dates are not created).
// ────────────────────────────────────────────────────────────
const syncAllAmcVisits = async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id FROM amc_contracts WHERE end_date >= CURRENT_DATE ORDER BY id`
    );
    const today  = toYmd(new Date());
    const totals = { contracts: rows.length, created: 0, updated: 0, removed: 0, failed: [] };

    for (const { id } of rows) {
      const db = await pool.connect();
      try {
        await db.query('BEGIN');
        const s = await syncAmcVisits(db, id, { userId: req.user.id, fromDate: today });
        await db.query('COMMIT');
        totals.created += s.created;
        totals.updated += s.updated;
        totals.removed += s.removed;
      } catch (e) {
        await db.query('ROLLBACK').catch(() => {});
        console.error(`[AMC sync] ${id}:`, e.message);
        totals.failed.push(id);
      } finally {
        db.release();
      }
    }

    logActivity({
      type: 'amc', action: `AMC calendar synced to Visit Schedule — ${totals.created} visits created`,
      entity_type: 'amc', performed_by: req.user.id,
    }).catch(e => console.error('[amc activity]', e.message));

    return res.status(200).json({ success: true, message: 'AMC calendar synced.', data: totals });
  } catch (error) {
    console.error('AMC sync-visits error:', error);
    return Errors.internalError(res);
  }
};

// ────────────────────────────────────────────────────────────
// GET /api/amc/export/excel?year=2026 &fy=1 &status= &client_id= &plant_id=
// AMC Calendar workbook (same layout as the office AMC Calendar file):
//   "AMC Register"  — one row per contract: status, days left, company,
//                     plant, region, user, PO, pumps, tenure, services,
//                     nature, breakdown, per pump, total, per visit
//   "Calender"      — one row per pump: 1st…Nth service dates actually
//                     done, breakdown dates, next service
//   "Month View"    — one row per contract, month columns with visits
//   "Visit List"    — one row per visit
//   "Region"        — pumps per region
// ────────────────────────────────────────────────────────────
const fmtDate = (d) => d
  ? new Date(d).toLocaleDateString('en-IN', { day: '2-digit', month: '2-digit', year: 'numeric' })
  : '—';

// "YYYY-MM-DD" → Excel date cell value (UTC so the day never shifts)
const xlDate = (ymd) => {
  if (!ymd) return null;
  const [y, m, d] = String(ymd).slice(0, 10).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
};
const DATE_FMT  = 'dd-mmm-yy';
const MONEY_FMT = '#,##0';

const VISIT_FILL = {
  Completed:   'FFD1FAE5',
  Planned:     'FFDBEAFE',
  Rescheduled: 'FFFEF3C7',
  Pending:     'FFFEE2E2',
};
const REGISTER_STATUS = {
  'Expired':         { font: 'FFB91C1C', fill: 'FFFEE2E2' },
  'About To Expire': { font: 'FFB45309', fill: 'FFFEF3C7' },
  'On Time':         { font: 'FF065F46', fill: 'FFD1FAE5' },
};

const HEADER_FILL = 'FF1F4E78';
const styleHeaderRow = (row) => {
  row.height = 30;
  row.eachCell((cell) => {
    cell.font      = { bold: true, size: 11, color: { argb: 'FFFFFFFF' } };
    cell.fill      = { type: 'pattern', pattern: 'solid', fgColor: { argb: HEADER_FILL } };
    cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
    cell.border    = { top: { style: 'thin' }, bottom: { style: 'thin' }, left: { style: 'thin' }, right: { style: 'thin' } };
  });
};

const THIN_BORDER = {
  top:    { style: 'thin', color: { argb: 'FFD1D5DB' } },
  bottom: { style: 'thin', color: { argb: 'FFD1D5DB' } },
  left:   { style: 'thin', color: { argb: 'FFD1D5DB' } },
  right:  { style: 'thin', color: { argb: 'FFD1D5DB' } },
};

const borderRow = (row, count) => {
  for (let c = 1; c <= count; c++) {
    const cell = row.getCell(c);
    cell.border = THIN_BORDER;
    cell.alignment = { vertical: 'middle', wrapText: true, ...(cell.alignment || {}) };
  }
};

const addTitle = (ws, colCount, title, info) => {
  ws.mergeCells(1, 1, 1, colCount);
  const t = ws.getCell(1, 1);
  t.value     = title;
  t.font      = { bold: true, size: 14, color: { argb: 'FF1F2937' } };
  t.alignment = { horizontal: 'left', vertical: 'middle' };
  ws.getRow(1).height = 28;

  ws.mergeCells(2, 1, 2, colCount);
  const i = ws.getCell(2, 1);
  i.value     = info;
  i.font      = { size: 10, italic: true, color: { argb: 'FF6B7280' } };
  i.alignment = { horizontal: 'left' };
};

const ordinalLabel = (n) => ['1st', '2nd', '3rd'][n - 1] || `${n}th`;

// ────────────────────────────────────────────────────────────
// Adds the AMC Calendar sheets to a workbook:
//   AMC Register · Calender (per pump) · [afterCalender sheets] ·
//   Month View · Visit List (optional) · Region
// ────────────────────────────────────────────────────────────
const addAmcCalendarSheets = async (wb, { period, amcs, status }, {
  registerSheetName = 'AMC Register', visitList = true, afterCalender = null,
} = {}) => {
  const today = toYmd(new Date());
  const generated = new Date().toLocaleDateString('en-IN', { day: '2-digit', month: 'long', year: 'numeric' });

  // ── Sheet 1: AMC Register ─────────────────────────────────
  const reg = wb.addWorksheet(registerSheetName, { views: [{ state: 'frozen', ySplit: 3 }] });
  const regHeaders = [
    'Status', 'Days Left', 'Company', 'Plant', 'Region', 'User', 'PO No.', 'No. of Pumps',
    'Tenure Start', 'Tenure End', 'No. of Service', 'Nature', 'Breakdown', 'Per Pump', 'Total', 'Per Visit',
  ];
  addTitle(reg, regHeaders.length,
    `AMC Register — ${period.label}${status ? ` (${status})` : ''}`,
    `Today's Date: ${fmtDate(today)}  |  Warning days: renewal reminder set on each contract  |  Contracts: ${amcs.length}  |  Generated: ${generated}`);
  styleHeaderRow(reg.addRow(regHeaders));

  [...amcs]
    .sort((x, y) => (x.end_date < y.end_date ? -1 : x.end_date > y.end_date ? 1 : 0))
    .forEach((a) => {
      const pumps    = parseInt(a.pumps_count) || 0;
      const perPump  = a.per_pump_price != null ? parseFloat(a.per_pump_price) : null;
      const total    = a.total_price != null ? parseFloat(a.total_price) : (perPump != null ? perPump * pumps : null);
      const services = parseInt(a.visit_count) || null;
      const row = reg.addRow([
        a.register_status,
        a.days_left,
        a.client_name || '—',
        a.plant_name || '—',
        a.region || '—',
        a.contact_person || '—',
        a.po_number || '—',
        pumps,
        xlDate(a.start_date),
        xlDate(a.end_date),
        services ?? '—',
        a.nature || '—',
        a.breakdown_visit_count ?? '—',
        perPump,
        total,
        perPump != null && services ? Math.round((perPump / services) * 100) / 100 : null,
      ]);
      borderRow(row, regHeaders.length);
      const st = REGISTER_STATUS[a.register_status];
      row.getCell(1).font = { bold: true, color: { argb: st.font } };
      row.getCell(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: st.fill } };
      row.getCell(2).font = { bold: true, color: { argb: st.font } };
      [9, 10].forEach(c => { row.getCell(c).numFmt = DATE_FMT; });
      [14, 15, 16].forEach(c => { row.getCell(c).numFmt = MONEY_FMT; });
      [1, 2, 8, 9, 10, 11, 13].forEach(c => { row.getCell(c).alignment = { horizontal: 'center', vertical: 'middle' }; });
    });

  reg.columns = [
    { width: 16 }, { width: 10 }, { width: 24 }, { width: 18 }, { width: 14 }, { width: 20 }, { width: 22 }, { width: 11 },
    { width: 12 }, { width: 12 }, { width: 11 }, { width: 12 }, { width: 11 }, { width: 12 }, { width: 13 }, { width: 11 },
  ];
  reg.autoFilter = { from: { row: 3, column: 1 }, to: { row: 3, column: regHeaders.length } };

  // ── Sheet 2: Calender — one row per pump ──────────────────
  const maxDone = Math.max(0, ...amcs.flatMap(a => a.pumps.map(p => p.service_dates.length)));
  const maxPlanned = Math.max(0, ...amcs.map(a => parseInt(a.visit_count) || 0));
  const serviceCols = Math.min(8, Math.max(4, maxDone, maxPlanned));

  const cal = wb.addWorksheet('Calender', { views: [{ state: 'frozen', xSplit: 3, ySplit: 3 }] });
  const calHeaders = [
    'No. of Service', 'Company', 'Plant', 'Users', 'Model', 'SR No.', 'Tenure Start', 'Tenure End',
    ...Array.from({ length: serviceCols }, (_, i) => `${ordinalLabel(i + 1)} Service`),
    'Breakdown', 'Next Service', 'AMC ID',
  ];
  const firstServiceCol = 9;
  const nextCol = firstServiceCol + serviceCols + 1;
  addTitle(cal, calHeaders.length,
    `AMC Calender — ${period.label}`,
    `Service dates are the dates each pump was actually serviced. Next Service = last service + interval for the AMC's nature. Generated: ${generated}`);
  styleHeaderRow(cal.addRow(calHeaders));

  let shade = false;
  for (const a of amcs) {
    shade = !shade;
    // AMC with no pumps registered: one row using its completed visits
    const pumpRows = a.pumps.length ? a.pumps : [{
      model_number: '—', serial_number: '—',
      service_dates: a.visits.filter(v => v.visit_status === 'Completed' && v.category !== 'Breakdown').map(v => v.visit_date),
      breakdown_dates: a.visits.filter(v => v.category === 'Breakdown').map(v => v.visit_date),
      next_service: a.next_planned,
    }];

    pumpRows.forEach((pump, idx) => {
      const row = cal.addRow([
        idx === 0 ? (parseInt(a.visit_count) || '—') : '',
        a.client_name || '—',
        a.plant_name || '—',
        a.contact_person || '—',
        pump.model_number || '—',
        pump.serial_number || '—',
        xlDate(a.start_date),
        xlDate(a.end_date),
        ...Array.from({ length: serviceCols }, (_, i) => xlDate(pump.service_dates[i])),
        pump.breakdown_dates.map(d => fmtDate(d)).join(', '),
        xlDate(pump.next_service),
        a.id,
      ]);
      borderRow(row, calHeaders.length);
      for (let c = 7; c < firstServiceCol + serviceCols; c++) {
        row.getCell(c).numFmt = DATE_FMT;
        row.getCell(c).alignment = { horizontal: 'center', vertical: 'middle' };
      }
      row.getCell(1).alignment = { horizontal: 'center', vertical: 'middle' };
      if (shade) {
        for (let c = 1; c <= calHeaders.length; c++) {
          row.getCell(c).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF3F4F6' } };
        }
      }
      // Next Service: red when due/overdue, amber within 15 days
      const nextCell = row.getCell(nextCol);
      nextCell.numFmt = DATE_FMT;
      nextCell.alignment = { horizontal: 'center', vertical: 'middle' };
      if (pump.next_service) {
        const daysTo = Math.round((xlDate(pump.next_service) - xlDate(today)) / 86400000);
        if (daysTo <= 0)       nextCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEE2E2' } };
        else if (daysTo <= 15) nextCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEF3C7' } };
        else                   nextCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD1FAE5' } };
        nextCell.font = { bold: true };
      }
    });
  }

  cal.columns = [
    { width: 9 }, { width: 24 }, { width: 18 }, { width: 18 }, { width: 14 }, { width: 18 }, { width: 12 }, { width: 12 },
    ...Array.from({ length: serviceCols }, () => ({ width: 12 })),
    { width: 22 }, { width: 13 }, { width: 11 },
  ];

  if (afterCalender) await afterCalender(wb);

  // ── Sheet 3: Month View — one row per contract ─────────────
  const ws = wb.addWorksheet('Month View', { views: [{ state: 'frozen', xSplit: 3, ySplit: 3 }] });
  const gridHeaders = [
    'Sr. No.', 'Client Name', 'Plant Name', 'Plant Location', 'Client User Name', 'Contact No.',
    'AMC ID', 'Pumps', 'Visits', ...period.months.map(m => m.label),
  ];
  const visitCount = amcs.reduce((n, a) => n + a.visits.length, 0);
  addTitle(ws, gridHeaders.length, `AMC Visit Calendar — ${period.label}`,
    `Contracts: ${amcs.length}  |  Visits: ${visitCount}  |  Colours: green Completed · blue Planned · amber Rescheduled · red Pending`);
  styleHeaderRow(ws.addRow(gridHeaders));
  const firstMonthCol = gridHeaders.length - 11;

  amcs.forEach((amc, i) => {
    const months = period.months.map(() => []);
    for (const v of amc.visits) {
      const y = parseInt(v.visit_date.slice(0, 4));
      const m = parseInt(v.visit_date.slice(5, 7));
      const idx = period.months.findIndex(pm => pm.y === y && pm.m === m);
      if (idx >= 0) months[idx].push(v);
    }
    const row = ws.addRow([
      i + 1, amc.client_name || '—', amc.plant_name || '—', amc.plant_location || '—',
      amc.contact_person || '—', amc.contact_phone || '—', amc.id,
      amc.pumps_count ?? '—', amc.visit_count ?? amc.visits.length,
      ...months.map(list => list.map(v => `${v.visit_date.slice(8, 10)}/${v.visit_date.slice(5, 7)} — ${v.visit_status}`).join('\n')),
    ]);
    borderRow(row, gridHeaders.length);
    months.forEach((list, m) => {
      if (!list.length) return;
      const cell = row.getCell(firstMonthCol + m);
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: VISIT_FILL[list[0].visit_status] || 'FFF3F4F6' } };
      cell.font = { size: 10, bold: true };
      cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
    });
  });
  ws.columns = [
    { width: 7 }, { width: 24 }, { width: 18 }, { width: 28 }, { width: 20 }, { width: 14 },
    { width: 11 }, { width: 8 }, { width: 8 }, ...period.months.map(() => ({ width: 16 })),
  ];

  // ── Sheet 4: Visit List ───────────────────────────────────
  if (visitList) {

    const wl = wb.addWorksheet('Visit List', { views: [{ state: 'frozen', ySplit: 3 }] });
    const listHeaders = [
      'Sr. No.', 'Visit Date', 'Client Name', 'Plant Name', 'Plant Location', 'Client User Name',
      'Visit No.', 'Visit Type', 'Technician Name', 'Visit Status', 'Service Report', 'Remarks', 'Visit ID', 'AMC ID',
    ];
    addTitle(wl, listHeaders.length, `AMC Visits — ${period.label}`, `Visits: ${visitCount}  |  Generated: ${generated}`);
    styleHeaderRow(wl.addRow(listHeaders));

    amcs
      .flatMap(a => a.visits.map(v => ({ ...v, amc: a })))
      .sort((x, y) => (x.visit_date < y.visit_date ? -1 : x.visit_date > y.visit_date ? 1 : 0))
      .forEach((v, i) => {
        const row = wl.addRow([
          i + 1,
          xlDate(v.visit_date),
          v.amc.client_name || '—',
          v.amc.plant_name || '—',
          v.plant_location || v.amc.plant_location || '—',
          v.contact_person || v.amc.contact_person || '—',
          v.amc_visit_no ? `${v.amc_visit_no} of ${v.amc.visit_count || v.amc.visits.length}` : 'Extra',
          v.category || 'AMC Visit',
          v.technician_names || 'Not Assigned',
          v.visit_status,
          v.has_report ? 'Received' : 'Not Received',
          v.remarks || '',
          v.id || 'Not on schedule',
          v.amc.id,
        ]);
        borderRow(row, listHeaders.length);
        row.getCell(2).numFmt = DATE_FMT;
        [1, 2, 7, 10, 11].forEach(c => { row.getCell(c).alignment = { horizontal: 'center', vertical: 'middle' }; });
        row.getCell(10).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: VISIT_FILL[v.visit_status] || 'FFF3F4F6' } };
        row.getCell(10).font = { bold: true };
      });
    wl.columns = [
      { width: 7 }, { width: 12 }, { width: 24 }, { width: 18 }, { width: 28 }, { width: 20 },
      { width: 10 }, { width: 14 }, { width: 24 }, { width: 13 }, { width: 14 }, { width: 30 }, { width: 13 }, { width: 11 },
    ];
  }

  // ── Sheet 5: Region — pumps per region ────────────────────
  const rg = wb.addWorksheet('Region');
  addTitle(rg, 3, `Pumps by Region — ${period.label}`, `Contracts running in the period`);
  styleHeaderRow(rg.addRow(['Region', 'No. of Pumps', 'Contracts']));
  const byRegion = new Map();
  for (const a of amcs) {
    const key = a.region || 'Not set';
    const cur = byRegion.get(key) || { pumps: 0, contracts: 0 };
    cur.pumps += parseInt(a.pumps_count) || 0;
    cur.contracts += 1;
    byRegion.set(key, cur);
  }
  const regionRows = [...byRegion.entries()].sort((x, y) => y[1].pumps - x[1].pumps);
  for (const [region, v] of regionRows) borderRow(rg.addRow([region, v.pumps, v.contracts]), 3);
  const totalRow = rg.addRow(['Grand Total',
    regionRows.reduce((n, [, v]) => n + v.pumps, 0),
    regionRows.reduce((n, [, v]) => n + v.contracts, 0)]);
  borderRow(totalRow, 3);
  totalRow.font = { bold: true };
  rg.columns = [{ width: 22 }, { width: 14 }, { width: 12 }];
};

const getAmcExcel = async (req, res) => {
  try {
    const period = resolvePeriod(req.query);
    const { status, client_id, plant_id } = req.query;
    const amcs = await loadAmcCalendar({ start: period.start, end: period.end, client_id, plant_id, status });

    const wb = new ExcelJS.Workbook();
    wb.creator = 'VDTI Service Hub';
    wb.created = new Date();

    await addAmcCalendarSheets(wb, { period, amcs, status });

    // ── Send file ─────────────────────────────────────────────
    const tag = period.fy ? `FY${String(period.year).slice(2)}-${String(period.year + 1).slice(2)}` : String(period.year);
    const filename = `AMC_Calendar_${tag}${status ? `_${status}` : ''}.xlsx`;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    await wb.xlsx.write(res);
    res.end();

  } catch (error) {
    console.error('AMC Excel export error:', error);
    if (!res.headersSent) return Errors.internalError(res);
  }
};

// ────────────────────────────────────────────────────────────
// GET /api/amc/export/full
//   ?year=2026 &fy=1 (default: current financial year)
//   &client_id= &plant_id= &status=
//   &planner_from=YYYY-MM-DD &planner_to=YYYY-MM-DD (default: this week + 6 weeks)
// One workbook in the office AMC Calendar format:
//   "26-27" register · Calender (per pump) · Visit Planner ·
//   Visit Schedule · Month View · Region
// ────────────────────────────────────────────────────────────
const getAmcFullExport = async (req, res) => {
  try {
    const period = resolvePeriod({ ...req.query, fy: req.query.fy === undefined ? '1' : req.query.fy });
    const { status, client_id, plant_id, planner_from, planner_to } = req.query;
    const amcs = await loadAmcCalendar({ start: period.start, end: period.end, client_id, plant_id, status });

    const yy = (y) => String(y).slice(2);
    const registerSheetName = period.fy ? `${yy(period.year)}-${yy(period.year + 1)}` : `AMC ${period.year}`;

    // Every visit in the period (AMC, service, breakdown …) for the Visit Schedule sheet
    const visitFilters = {};
    if (client_id) visitFilters.client_id = client_id;
    if (plant_id)  visitFilters.plant_id  = plant_id;
    const visits = await loadVisits({ from: period.start, to: period.end }, visitFilters);

    const wb = new ExcelJS.Workbook();
    wb.creator = 'VDTI Service Hub';
    wb.created = new Date();

    let plannerError = null;
    await addAmcCalendarSheets(wb, { period, amcs, status }, {
      registerSheetName,
      visitList: false,
      afterCalender: async (book) => {
        const out = await addVisitPlannerSheet(book, { from_date: planner_from, to_date: planner_to });
        if (out.error) plannerError = out.error;
        addVisitScheduleSheet(book, { label: period.label }, visits);
      },
    });
    if (plannerError) return sendError(res, 400, ERROR_CODES.VALIDATION_ERROR, plannerError);

    const tag = period.fy ? `FY${yy(period.year)}-${yy(period.year + 1)}` : String(period.year);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="AMC_Calendar_${tag}_Full.xlsx"`);
    await wb.xlsx.write(res);
    res.end();

  } catch (error) {
    console.error('AMC full export error:', error);
    if (!res.headersSent) return Errors.internalError(res);
  }
};


module.exports = {
  getAmcContracts,
  createAmcContract,
  getExpiringContracts,
  getAmcById,
  updateAmcContract,
  deleteAmcContract,
  sendAmcEmail,
  getAmcExcel,
  getAmcFullExport,
  getAmcCalendar,
  syncAllAmcVisits,
  // Email builders exported so amcExpiryJob can use them
  buildAmcRenewalEmail,
  buildServiceReminderEmail,
};