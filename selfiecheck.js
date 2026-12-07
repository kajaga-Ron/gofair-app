/**
 * Weekly selfie check — like Uber's "Real-Time ID Check".
 *
 * Every approved provider re-takes a selfie every SELFIE_CHECK_DAYS days
 * (default 7). The phone prompts them when it is due. If they still
 * haven't done it SELFIE_CHECK_GRACE_HOURS later (default 24), they stop
 * receiving new requests until they do. An admin compares each new selfie
 * with the registration selfie and marks it "Same person" or "Not the same
 * person" (which pauses the account for review).
 *
 * The clock for providers who were already approved when this feature went
 * live starts on that day, so nobody is blocked the moment it is deployed.
 */
const crypto = require('crypto');
const { pool } = require('./db');
const settings = require('./settings');
const documents = require('./documents');

const DAYS = Math.max(1, Number(process.env.SELFIE_CHECK_DAYS || 7));
const GRACE_MS = Math.max(1, Number(process.env.SELFIE_CHECK_GRACE_HOURS || 24)) * 3600 * 1000;
const ENABLED = process.env.SELFIE_CHECK !== 'off';
let featureStart = Date.now();

async function initSelfieChecks() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS driver_selfie_checks (
      id          TEXT PRIMARY KEY,
      driver_id   TEXT NOT NULL,
      photo_data  TEXT NOT NULL,
      status      TEXT NOT NULL DEFAULT 'pending',
      note        TEXT,
      created_at  BIGINT NOT NULL,
      reviewed_at BIGINT
    );
    CREATE INDEX IF NOT EXISTS driver_selfie_checks_driver ON driver_selfie_checks (driver_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS driver_selfie_checks_status ON driver_selfie_checks (status, created_at);
  `);
  const saved = await settings.getSetting('selfieCheckStart');
  if (saved) featureStart = Number(saved);
  else await settings.setSetting('selfieCheckStart', featureStart);
}

async function statusFor(driver) {
  if (!ENABLED || !driver || driver.status !== 'approved') return null;
  const { rows: d } = await pool.query('SELECT reviewed_at, submitted_at FROM drivers WHERE id = $1', [driver.id]);
  const { rows: last } = await pool.query(
    `SELECT created_at, status FROM driver_selfie_checks WHERE driver_id = $1 AND status <> 'mismatch'
     ORDER BY created_at DESC LIMIT 1`, [driver.id]);
  const approvedAt = Number(d[0]?.reviewed_at || d[0]?.submitted_at || Date.now());
  const base = last[0] ? Number(last[0].created_at) : Math.max(approvedAt, featureStart);
  const dueAt = base + DAYS * 86400000;
  const now = Date.now();
  return {
    everyDays: DAYS,
    lastAt: last[0] ? Number(last[0].created_at) : null,
    dueAt,
    due: now >= dueAt,
    blocked: now >= dueAt + GRACE_MS,
    blockAt: dueAt + GRACE_MS
  };
}

async function submit(driverId, photo) {
  let data = null;
  try { data = documents.validateDocumentDataUrl(photo); } catch (e) { data = null; }
  if (!data || !/^data:image\//.test(data)) return { error: 'Please take a clear selfie photo.' };
  const id = 'sc_' + crypto.randomBytes(8).toString('hex');
  await pool.query(
    'INSERT INTO driver_selfie_checks (id, driver_id, photo_data, created_at) VALUES ($1,$2,$3,$4)',
    [id, driverId, data, Date.now()]);
  return { ok: true, id };
}

async function listForAdmin(status = 'pending') {
  const where = status === 'all' ? '' : 'WHERE c.status = $1';
  const { rows } = await pool.query(
    `SELECT c.id, c.driver_id, c.status, c.note, c.created_at, c.reviewed_at,
            d.full_name, d.phone, d.country, d.vehicle_plate, d.service_category
     FROM driver_selfie_checks c JOIN drivers d ON d.id = c.driver_id
     ${where} ORDER BY c.created_at DESC LIMIT 200`, status === 'all' ? [] : [status]);
  return rows.map(r => ({
    id: r.id, driverId: r.driver_id, status: r.status, note: r.note,
    createdAt: Number(r.created_at), reviewedAt: r.reviewed_at ? Number(r.reviewed_at) : null,
    fullName: r.full_name, phone: r.phone, country: r.country, vehiclePlate: r.vehicle_plate,
    serviceCategory: r.service_category
  }));
}

async function getPhoto(id) {
  const { rows } = await pool.query('SELECT photo_data FROM driver_selfie_checks WHERE id = $1', [id]);
  return rows[0]?.photo_data || null;
}

async function review(id, decision, note) {
  const status = decision === 'ok' ? 'ok' : 'mismatch';
  const { rows } = await pool.query(
    'UPDATE driver_selfie_checks SET status = $2, note = $3, reviewed_at = $4 WHERE id = $1 RETURNING driver_id',
    [id, status, String(note || '').slice(0, 500), Date.now()]);
  if (!rows[0]) return { error: 'Selfie check not found' };
  return { ok: true, driverId: rows[0].driver_id, status };
}

module.exports = { initSelfieChecks, statusFor, submit, listForAdmin, getPhoto, review, DAYS };
