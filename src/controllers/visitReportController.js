// ============================================================
// src/controllers/visitReportController.js
// Visit Schedule — Excel download + JSON
// ============================================================

const pool    = require('../config/db');
const ExcelJS = require('exceljs');
const { sendError, Errors } = require('../utils/AppError');
const ERROR_CODES = require('../utils/errorCodes');
const { VISIT_STATUSES, isValidVisitStatus, VISIT_DATE_SQL, VISIT_STATUS_SQL } = require('../utils/visits');

const MONTHS = [
  'January','February','March','April','May','June',
  'July','August','September','October','November','December',
];

const fmtDate = (d) => d
  ? new Date(d).toLocaleDateString('en-IN', { day: '2-digit', month: '2-digit', year: 'numeric' })
  : '—';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// ────────────────────────────────────────────────────────────
// Work out the date range + label from the query.
//   ?from_date=2026-04-01&to_date=2026-06-30  — any range
//   ?month=6&year=2026                        — full month
//   ?month=6&year=2026&day=15                 — single day
// ────────────────────────────────────────────────────────────
const resolveRange = (q) => {
  if (q.from_date || q.to_date) {
    if ((q.from_date && !DATE_RE.test(q.from_date)) || (q.to_date && !DATE_RE.test(q.to_date))) {
      return { error: 'from_date / to_date must be in YYYY-MM-DD format.' };
    }
    const label = `${q.from_date ? fmtDate(q.from_date) : 'Start'} to ${q.to_date ? fmtDate(q.to_date) : 'End'}`;
    return { from: q.from_date || null, to: q.to_date || null, label, fileTag: `${q.from_date || 'start'}_to_${q.to_date || 'end'}` };
  }

  const year  = parseInt(q.year)  || new Date().getFullYear();
  const month = parseInt(q.month) || (new Date().getMonth() + 1);
  const day   = q.day ? parseInt(q.day) : null;
  if (month < 1 || month > 12) return { error: 'Month must be between 1 and 12.' };

  const mm = String(month).padStart(2, '0');
  if (day) {
    const d = `${year}-${mm}-${String(day).padStart(2, '0')}`;
    return { from: d, to: d, label: `${String(day).padStart(2, '0')} ${MONTHS[month - 1]} ${year}`, fileTag: `${String(day).padStart(2, '0')}_${MONTHS[month - 1]}_${year}` };
  }
  const lastDay = new Date(year, month, 0).getDate();
  return { from: `${year}-${mm}-01`, to: `${year}-${mm}-${lastDay}`, label: `${MONTHS[month - 1]} ${year}`, fileTag: `${MONTHS[month - 1]}_${year}` };
};

// ────────────────────────────────────────────────────────────
// Shared query — one row per visit (job), ordered by visit date
// Filters: technician_id, status (job), visit_status, category,
//          client_id, plant_id, amc_id
// ────────────────────────────────────────────────────────────
const loadVisits = async ({ from, to }, q) => {
  const values     = [];
  const conditions = [`${VISIT_DATE_SQL} IS NOT NULL`];

  if (from) { values.push(from); conditions.push(`${VISIT_DATE_SQL} >= $${values.length}::date`); }
  if (to)   { values.push(to);   conditions.push(`${VISIT_DATE_SQL} <= $${values.length}::date`); }

  if (q.technician_id) {
    values.push(parseInt(q.technician_id));
    conditions.push(`EXISTS (SELECT 1 FROM job_technicians jt2 WHERE jt2.job_id = j.id AND jt2.technician_id = $${values.length})`);
  }
  if (q.status)       { values.push(q.status);              conditions.push(`j.status = $${values.length}`); }
  if (q.visit_status) { values.push(q.visit_status);        conditions.push(`${VISIT_STATUS_SQL} = $${values.length}`); }
  if (q.category)     { values.push(q.category);            conditions.push(`j.category = $${values.length}`); }
  if (q.client_id)    { values.push(parseInt(q.client_id)); conditions.push(`j.client_id = $${values.length}`); }
  if (q.plant_id)     { values.push(parseInt(q.plant_id));  conditions.push(`j.plant_id = $${values.length}`); }
  if (q.amc_id)       { values.push(q.amc_id);              conditions.push(`j.amc_id = $${values.length}`); }

  const result = await pool.query(
    `SELECT
       j.id                                     AS job_id,
       ${VISIT_DATE_SQL}                        AS visit_date,
       j.end_date,
       c.name                                   AS client_name,
       COALESCE(jp.plant_name, a.plant_name)    AS plant_name,
       j.plant_location,
       j.category                               AS visit_type,
       (
         SELECT string_agg(t2.name, ', ' ORDER BY jt.assigned_at)
         FROM job_technicians jt
         JOIN technicians t2 ON t2.id = jt.technician_id
         WHERE jt.job_id = j.id
       )                                        AS technician_names,
       j.contact_person,
       j.contact_phone,
       ${VISIT_STATUS_SQL}                      AS visit_status,
       j.status,
       j.remarks,
       j.amc_id,
       EXISTS (SELECT 1 FROM reports r WHERE r.job_id = j.id) AS has_report
     FROM jobs j
     LEFT JOIN clients       c  ON c.id  = j.client_id
     LEFT JOIN amc_contracts a  ON a.id  = j.amc_id
     LEFT JOIN client_plants jp ON jp.id = j.plant_id
     WHERE ${conditions.join(' AND ')}
     ORDER BY ${VISIT_DATE_SQL} ASC, c.name ASC, j.id ASC`,
    values
  );
  return result.rows;
};

const validateFilters = (res, q) => {
  if (q.visit_status && !isValidVisitStatus(q.visit_status)) {
    sendError(res, 400, ERROR_CODES.VALIDATION_ERROR,
      `Invalid visit_status. Allowed: ${VISIT_STATUSES.join(', ')}.`, { field: 'visit_status' });
    return false;
  }
  return true;
};

// ────────────────────────────────────────────────────────────
// GET /api/reports/visit-schedule/excel
// Columns: Sr. No. | Visit Date | Client Name | Plant Location |
//          Visit Type | Technician Name | Client User Name |
//          then Plant Name, Contact No., Visit Status, Remarks,
//          Service Report, Visit ID, AMC ID
// ────────────────────────────────────────────────────────────
const VISIT_FILL = {
  Completed:   'FFD1FAE5',
  Planned:     'FFDBEAFE',
  Rescheduled: 'FFFEF3C7',
  Pending:     'FFFEE2E2',
};

const getMonthlyVisitExcel = async (req, res) => {
  try {
    const range = resolveRange(req.query);
    if (range.error) return sendError(res, 400, ERROR_CODES.VALIDATION_ERROR, range.error);
    if (!validateFilters(res, req.query)) return;

    const visits = await loadVisits(range, req.query);

    const wb = new ExcelJS.Workbook();
    wb.creator = 'VDTI Service Hub';
    wb.created = new Date();
    const ws = wb.addWorksheet('Visit Schedule', { views: [{ state: 'frozen', ySplit: 4 }] });

    const headers = [
      'Sr. No.', 'Visit Date', 'Client Name', 'Plant Location', 'Visit Type', 'Technician Name', 'Client User Name',
      'Plant Name', 'Contact No.', 'Visit Status', 'Remarks', 'Service Report', 'Visit ID', 'AMC ID',
    ];

    // ── Title + info ─────────────────────────────────────
    ws.mergeCells(1, 1, 1, headers.length);
    const titleCell = ws.getCell(1, 1);
    titleCell.value     = `Visit Schedule — ${range.label}`;
    titleCell.font      = { bold: true, size: 16, color: { argb: 'FF1F2937' } };
    titleCell.alignment = { horizontal: 'center', vertical: 'middle' };
    ws.getRow(1).height = 35;

    ws.mergeCells(2, 1, 2, headers.length);
    const infoCell = ws.getCell(2, 1);
    infoCell.value     = `Generated on: ${new Date().toLocaleDateString('en-IN', { day: '2-digit', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' })}  |  Total Visits: ${visits.length}`;
    infoCell.font      = { size: 10, italic: true, color: { argb: 'FF6B7280' } };
    infoCell.alignment = { horizontal: 'center' };
    ws.addRow([]);

    // ── Header ───────────────────────────────────────────
    const headerRow = ws.addRow(headers);
    headerRow.height = 30;
    headerRow.eachCell((cell) => {
      cell.font      = { bold: true, size: 11, color: { argb: 'FFFFFFFF' } };
      cell.fill      = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF065F46' } };
      cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
      cell.border    = { top: { style: 'thin' }, bottom: { style: 'thin' }, left: { style: 'thin' }, right: { style: 'thin' } };
    });

    // ── Rows ─────────────────────────────────────────────
    visits.forEach((v, i) => {
      const dateText = v.end_date && fmtDate(v.end_date) !== fmtDate(v.visit_date)
        ? `${fmtDate(v.visit_date)} – ${fmtDate(v.end_date)}`
        : fmtDate(v.visit_date);

      const row = ws.addRow([
        i + 1,
        dateText,
        v.client_name      || '—',
        v.plant_location   || '—',
        v.visit_type       || '—',
        v.technician_names || 'Not Assigned',
        v.contact_person   || '—',
        v.plant_name       || '—',
        v.contact_phone    || '—',
        v.status === 'Cancelled' ? 'Cancelled' : v.visit_status,
        v.remarks          || '',
        v.has_report ? 'Received' : 'Not Received',
        v.job_id,
        v.amc_id           || '—',
      ]);

      row.eachCell({ includeEmpty: true }, (cell) => {
        cell.alignment = { vertical: 'middle', wrapText: true };
        cell.border    = {
          top:    { style: 'thin', color: { argb: 'FFE5E7EB' } },
          bottom: { style: 'thin', color: { argb: 'FFE5E7EB' } },
          left:   { style: 'thin', color: { argb: 'FFE5E7EB' } },
          right:  { style: 'thin', color: { argb: 'FFE5E7EB' } },
        };
      });
      [1, 2, 10, 12].forEach(c => { row.getCell(c).alignment = { horizontal: 'center', vertical: 'middle' }; });

      const vs = row.getCell(10);
      vs.font = { bold: true };
      vs.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: VISIT_FILL[v.visit_status] || 'FFF3F4F6' } };

      const sr = row.getCell(12);
      sr.font = { bold: true, color: { argb: v.has_report ? 'FF065F46' : 'FFB91C1C' } };
    });

    ws.columns = [
      { width: 7 },  { width: 14 }, { width: 28 }, { width: 32 }, { width: 16 }, { width: 24 }, { width: 22 },
      { width: 20 }, { width: 15 }, { width: 13 }, { width: 30 }, { width: 14 }, { width: 12 }, { width: 11 },
    ];

    // ── Summary ──────────────────────────────────────────
    ws.addRow([]);
    ws.addRow(['', 'Summary']).getCell(2).font = { bold: true, size: 13 };
    const counts = {};
    for (const v of visits) {
      const k = v.status === 'Cancelled' ? 'Cancelled' : v.visit_status;
      counts[k] = (counts[k] || 0) + 1;
    }
    for (const [k, n] of Object.entries(counts)) ws.addRow(['', k, n]);
    ws.addRow(['', 'Total', visits.length]).getCell(3).font = { bold: true };

    // ── Send ─────────────────────────────────────────────
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="Visit_Schedule_${range.fileTag}.xlsx"`);
    await wb.xlsx.write(res);
    res.end();

  } catch (error) {
    console.error('Visit schedule Excel error:', error);
    if (!res.headersSent) return Errors.internalError(res);
  }
};

// ────────────────────────────────────────────────────────────
// GET /api/reports/visit-schedule
// JSON version — same rows and filters, paginated
// ────────────────────────────────────────────────────────────
const getMonthlyVisitJSON = async (req, res) => {
  try {
    const range = resolveRange(req.query);
    if (range.error) return sendError(res, 400, ERROR_CODES.VALIDATION_ERROR, range.error);
    if (!validateFilters(res, req.query)) return;

    const page  = Math.max(1, parseInt(req.query.page)  || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 50));

    const visits = await loadVisits(range, req.query);
    const total  = visits.length;

    const summary = { total_visits: total };
    for (const s of VISIT_STATUSES) summary[s.toLowerCase()] = visits.filter(v => v.status !== 'Cancelled' && v.visit_status === s).length;
    summary.cancelled       = visits.filter(v => v.status === 'Cancelled').length;
    summary.report_received = visits.filter(v => v.has_report).length;

    return res.status(200).json({
      success: true,
      range:   { from: range.from, to: range.to, label: range.label },
      summary,
      data: visits.slice((page - 1) * limit, page * limit),
      pagination: { total, page, limit, total_pages: Math.ceil(total / limit) },
    });

  } catch (error) {
    console.error('Visit schedule JSON error:', error);
    return Errors.internalError(res);
  }
};

module.exports = {
  getMonthlyVisitExcel,
  getMonthlyVisitJSON,
};
