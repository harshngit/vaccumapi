// ============================================================
// src/controllers/plantController.js
// Client plants — one client can have many plants, each with
// its own location and contact person.
// ============================================================

const pool = require('../config/db');
const { sendError, Errors } = require('../utils/AppError');
const ERROR_CODES = require('../utils/errorCodes');
const { isValidEmail } = require('../utils/validators');
const { logActivity } = require('./activityController');

const PLANT_COLUMNS = `
  p.id, p.client_id, c.name AS client_name,
  p.plant_name, p.location, p.region, p.contact_person, p.contact_phone, p.contact_email,
  (SELECT COUNT(*)::int FROM amc_contracts a WHERE a.plant_id = p.id) AS amc_count,
  p.created_at, p.updated_at`;

const trimOrNull = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);

// ────────────────────────────────────────────────────────────
// GET /api/plants?client_id=5&search=pune
// ────────────────────────────────────────────────────────────
const getPlants = async (req, res) => {
  try {
    const { client_id, search } = req.query;
    const conditions = [];
    const values     = [];

    if (client_id) {
      values.push(parseInt(client_id));
      conditions.push(`p.client_id = $${values.length}`);
    }
    if (search) {
      values.push(`%${search.toLowerCase()}%`);
      conditions.push(`(LOWER(p.plant_name) LIKE $${values.length} OR LOWER(COALESCE(p.location, '')) LIKE $${values.length} OR LOWER(c.name) LIKE $${values.length})`);
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

    const result = await pool.query(
      `SELECT ${PLANT_COLUMNS}
       FROM client_plants p
       JOIN clients c ON c.id = p.client_id
       ${where}
       ORDER BY c.name ASC, p.plant_name ASC`,
      values
    );
    return res.status(200).json({ success: true, data: result.rows });
  } catch (error) {
    console.error('Get plants error:', error);
    return Errors.internalError(res);
  }
};

// ────────────────────────────────────────────────────────────
// Shared validation for create / update
// ────────────────────────────────────────────────────────────
const validatePlant = (res, { plant_name, location, contact_person, contact_email }, { partial }) => {
  const missing = [];
  if (!partial || plant_name !== undefined)     { if (!trimOrNull(plant_name))     missing.push('plant_name'); }
  if (!partial || location !== undefined)       { if (!trimOrNull(location))       missing.push('location'); }
  if (!partial || contact_person !== undefined) { if (!trimOrNull(contact_person)) missing.push('contact_person'); }
  if (missing.length) {
    sendError(res, 400, ERROR_CODES.MISSING_REQUIRED_FIELDS,
      `Please fill in all required fields: ${missing.join(', ')}.`, { missing_fields: missing });
    return false;
  }
  if (trimOrNull(contact_email) && !isValidEmail(contact_email.trim())) {
    sendError(res, 400, ERROR_CODES.VALIDATION_ERROR, 'A valid contact email is required.', { field: 'contact_email' });
    return false;
  }
  return true;
};

// ────────────────────────────────────────────────────────────
// POST /api/plants
// ────────────────────────────────────────────────────────────
const createPlant = async (req, res) => {
  try {
    const { client_id, plant_name, location, region, contact_person, contact_phone, contact_email } = req.body;
    if (!client_id) {
      return sendError(res, 400, ERROR_CODES.MISSING_REQUIRED_FIELDS,
        'Please fill in all required fields: client_id.', { missing_fields: ['client_id'] });
    }
    if (!validatePlant(res, req.body, { partial: false })) return;

    const clientCheck = await pool.query('SELECT id, name FROM clients WHERE id = $1', [client_id]);
    if (!clientCheck.rows.length) return Errors.clientNotFound(res);

    const dup = await pool.query(
      'SELECT id FROM client_plants WHERE client_id = $1 AND LOWER(plant_name) = LOWER($2)',
      [client_id, plant_name.trim()]
    );
    if (dup.rows.length) {
      return sendError(res, 409, ERROR_CODES.VALIDATION_ERROR,
        `Plant "${plant_name.trim()}" already exists for this client.`, { field: 'plant_name' });
    }

    const ins = await pool.query(
      `INSERT INTO client_plants (client_id, plant_name, location, region, contact_person, contact_phone, contact_email)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [client_id, plant_name.trim(), location.trim(), trimOrNull(region), contact_person.trim(),
       trimOrNull(contact_phone), trimOrNull(contact_email)]
    );
    const result = await pool.query(
      `SELECT ${PLANT_COLUMNS} FROM client_plants p JOIN clients c ON c.id = p.client_id WHERE p.id = $1`,
      [ins.rows[0].id]
    );

    logActivity({
      type: 'client', action: `Plant "${plant_name.trim()}" added for ${clientCheck.rows[0].name}`,
      entity_type: 'client', entity_id: String(client_id), performed_by: req.user.id,
    }).catch(e => console.error('[plant activity]', e.message));

    return res.status(201).json({ success: true, message: 'Plant added.', data: result.rows[0] });
  } catch (error) {
    console.error('Create plant error:', error);
    return Errors.internalError(res);
  }
};

// ────────────────────────────────────────────────────────────
// PUT /api/plants/:id
// Plant location / contact changes are copied onto visits that
// have not started yet (status Raised / Assigned).
// ────────────────────────────────────────────────────────────
const updatePlant = async (req, res) => {
  const dbClient = await pool.connect();
  try {
    const id = parseInt(req.params.id);
    const cur = await dbClient.query('SELECT * FROM client_plants WHERE id = $1', [id]);
    if (!cur.rows.length) return sendError(res, 404, ERROR_CODES.VALIDATION_ERROR, 'Plant not found.');
    if (!validatePlant(res, req.body, { partial: true })) return;

    const p = cur.rows[0];
    const pick = (field) => (req.body[field] !== undefined ? trimOrNull(req.body[field]) : p[field]);
    const next = {
      plant_name:     pick('plant_name'),
      location:       pick('location'),
      region:         pick('region'),
      contact_person: pick('contact_person'),
      contact_phone:  pick('contact_phone'),
      contact_email:  pick('contact_email'),
    };

    if (next.plant_name.toLowerCase() !== p.plant_name.toLowerCase()) {
      const dup = await dbClient.query(
        'SELECT id FROM client_plants WHERE client_id = $1 AND LOWER(plant_name) = LOWER($2) AND id <> $3',
        [p.client_id, next.plant_name, id]
      );
      if (dup.rows.length) {
        return sendError(res, 409, ERROR_CODES.VALIDATION_ERROR,
          `Plant "${next.plant_name}" already exists for this client.`, { field: 'plant_name' });
      }
    }

    await dbClient.query('BEGIN');
    await dbClient.query(
      `UPDATE client_plants
       SET plant_name = $1, location = $2, contact_person = $3, contact_phone = $4, contact_email = $5, region = $7
       WHERE id = $6`,
      [next.plant_name, next.location, next.contact_person, next.contact_phone, next.contact_email, id, next.region]
    );
    await dbClient.query(
      `UPDATE jobs
       SET plant_location = $2, contact_person = $3, contact_phone = $4
       WHERE plant_id = $1 AND status IN ('Raised', 'Assigned')`,
      [id, next.location, next.contact_person, next.contact_phone]
    );
    await dbClient.query('COMMIT');

    const result = await pool.query(
      `SELECT ${PLANT_COLUMNS} FROM client_plants p JOIN clients c ON c.id = p.client_id WHERE p.id = $1`,
      [id]
    );
    return res.status(200).json({ success: true, message: 'Plant updated.', data: result.rows[0] });
  } catch (error) {
    await dbClient.query('ROLLBACK').catch(() => {});
    console.error('Update plant error:', error);
    return Errors.internalError(res);
  } finally {
    dbClient.release();
  }
};

// ────────────────────────────────────────────────────────────
// DELETE /api/plants/:id — blocked while an AMC uses the plant
// ────────────────────────────────────────────────────────────
const deletePlant = async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const cur = await pool.query('SELECT id, plant_name FROM client_plants WHERE id = $1', [id]);
    if (!cur.rows.length) return sendError(res, 404, ERROR_CODES.VALIDATION_ERROR, 'Plant not found.');

    const amcs = await pool.query('SELECT id FROM amc_contracts WHERE plant_id = $1', [id]);
    if (amcs.rows.length) {
      return sendError(res, 409, ERROR_CODES.VALIDATION_ERROR,
        `This plant is used by AMC ${amcs.rows.map(r => r.id).join(', ')}. Move or delete those contracts first.`);
    }

    await pool.query('DELETE FROM client_plants WHERE id = $1', [id]);
    return res.status(200).json({ success: true, message: `Plant "${cur.rows[0].plant_name}" deleted.` });
  } catch (error) {
    console.error('Delete plant error:', error);
    return Errors.internalError(res);
  }
};

module.exports = { getPlants, createPlant, updatePlant, deletePlant };
