/**
 * Business accounts: an organisation (NGO, company, school…) lets its
 * staff take GoFair rides charged to the organisation. GoFair pays the
 * driver through their wallet and invoices the organisation monthly.
 *
 * - GoFair admin creates the account and gets a one-time manager code.
 * - The organisation's manager signs in at /business.html with that code,
 *   adds staff phone numbers, sees every ride and downloads a statement.
 * - A staff member ticks "Charge to <organisation>" when requesting a ride.
 */
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const { pool } = require('./db');

const JWT_SECRET = process.env.JWT_SECRET || 'dev-only-secret-change-this';
const newId = (p) => p + '_' + crypto.randomBytes(6).toString('hex');
const normPhone = (p) => String(p || '').replace(/[^\d+]/g, '').slice(0, 20);
// Compare on the last 9 digits so 0772…, +256772… and 256772… match.
const phoneKey = (p) => String(p || '').replace(/\D/g, '').slice(-9);

async function initBusiness() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS businesses (
      id             TEXT PRIMARY KEY,
      name           TEXT NOT NULL,
      contact_name   TEXT,
      contact_phone  TEXT,
      contact_email  TEXT,
      country        TEXT NOT NULL,
      code_hash      TEXT NOT NULL,
      monthly_limit  NUMERIC,
      active         BOOLEAN NOT NULL DEFAULT TRUE,
      created_at     BIGINT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS business_staff (
      business_id TEXT NOT NULL,
      phone_key   TEXT NOT NULL,
      phone       TEXT NOT NULL,
      name        TEXT,
      per_trip_limit NUMERIC,
      added_at    BIGINT NOT NULL,
      PRIMARY KEY (business_id, phone_key)
    );
    CREATE INDEX IF NOT EXISTS business_staff_phone ON business_staff (phone_key);
  `);
}

function monthStart(ts = Date.now()) { const d = new Date(ts); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1); }

async function createBusiness({ name, contactName, contactPhone, contactEmail, country, monthlyLimit }) {
  if (!name || !country) return { error: 'Name and country are required.' };
  const code = crypto.randomBytes(4).toString('hex').toUpperCase(); // 8 characters
  const id = newId('biz');
  await pool.query(`INSERT INTO businesses (id, name, contact_name, contact_phone, contact_email, country, code_hash, monthly_limit, created_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [id, String(name).slice(0, 100), contactName || null, normPhone(contactPhone) || null, contactEmail || null, country,
     await bcrypt.hash(code, 10), Number(monthlyLimit) > 0 ? Number(monthlyLimit) : null, Date.now()]);
  return { ok: true, id, code };
}
async function resetCode(id) {
  const code = crypto.randomBytes(4).toString('hex').toUpperCase();
  const { rowCount } = await pool.query('UPDATE businesses SET code_hash = $2 WHERE id = $1', [id, await bcrypt.hash(code, 10)]);
  return rowCount ? { ok: true, code } : { error: 'Not found' };
}
async function setActive(id, active) { await pool.query('UPDATE businesses SET active = $2 WHERE id = $1', [id, !!active]); return { ok: true }; }

async function getBusiness(id) {
  const { rows } = await pool.query('SELECT * FROM businesses WHERE id = $1', [id]);
  return rows[0] || null;
}
async function spentThisMonth(id) {
  const { rows } = await pool.query("SELECT COALESCE(SUM(final_price),0) s, COUNT(*)::int n FROM trips WHERE business_id = $1 AND status = 'completed' AND ended_at >= $2", [id, monthStart()]);
  return { spent: Number(rows[0].s), trips: rows[0].n };
}
async function listBusinesses() {
  const { rows } = await pool.query(`SELECT b.*, (SELECT COUNT(*) FROM business_staff s WHERE s.business_id = b.id)::int staff,
      (SELECT COALESCE(SUM(final_price),0) FROM trips t WHERE t.business_id = b.id AND t.status = 'completed' AND t.ended_at >= $1) month_spent
    FROM businesses b ORDER BY b.created_at DESC`, [monthStart()]);
  return rows.map(b => ({ id: b.id, name: b.name, contactName: b.contact_name, contactPhone: b.contact_phone, contactEmail: b.contact_email,
    country: b.country, monthlyLimit: b.monthly_limit != null ? Number(b.monthly_limit) : null, active: b.active, staff: b.staff,
    monthSpent: Number(b.month_spent), createdAt: Number(b.created_at) }));
}

// ---- Manager sign-in ----
async function login(id, code) {
  const b = await getBusiness(String(id || '').trim());
  if (!b || !b.active || !(await bcrypt.compare(String(code || '').trim().toUpperCase(), b.code_hash))) return { error: 'Wrong account ID or access code.' };
  return { ok: true, token: jwt.sign({ kind: 'business', bid: b.id }, JWT_SECRET, { expiresIn: '30d' }), name: b.name };
}
function verifyToken(token) {
  try { const d = jwt.verify(token, JWT_SECRET); return d.kind === 'business' ? d.bid : null; } catch (e) { return null; }
}

// ---- Staff ----
async function listStaff(bid) {
  const { rows } = await pool.query('SELECT phone, name, per_trip_limit, added_at FROM business_staff WHERE business_id = $1 ORDER BY name', [bid]);
  return rows.map(r => ({ phone: r.phone, name: r.name, perTripLimit: r.per_trip_limit != null ? Number(r.per_trip_limit) : null, addedAt: Number(r.added_at) }));
}
async function addStaff(bid, { phone, name, perTripLimit }) {
  const p = normPhone(phone);
  if (phoneKey(p).length < 9) return { error: 'Enter a valid phone number.' };
  await pool.query(`INSERT INTO business_staff (business_id, phone_key, phone, name, per_trip_limit, added_at) VALUES ($1,$2,$3,$4,$5,$6)
    ON CONFLICT (business_id, phone_key) DO UPDATE SET phone = $3, name = $4, per_trip_limit = $5`,
    [bid, phoneKey(p), p, String(name || '').slice(0, 80) || null, Number(perTripLimit) > 0 ? Number(perTripLimit) : null, Date.now()]);
  return { ok: true };
}
async function removeStaff(bid, phone) {
  await pool.query('DELETE FROM business_staff WHERE business_id = $1 AND phone_key = $2', [bid, phoneKey(phone)]);
  return { ok: true };
}

// The business a rider can charge rides to (first active one), with what's left this month.
async function forRider(phone, country) {
  const key = phoneKey(phone);
  if (key.length < 9) return null;
  const { rows } = await pool.query(`SELECT b.*, s.per_trip_limit, s.name AS staff_name FROM business_staff s JOIN businesses b ON b.id = s.business_id
    WHERE s.phone_key = $1 AND b.active = TRUE ${country ? 'AND b.country = $2' : ''} ORDER BY b.created_at LIMIT 1`, country ? [key, country] : [key]);
  const b = rows[0];
  if (!b) return null;
  const { spent } = await spentThisMonth(b.id);
  const limit = b.monthly_limit != null ? Number(b.monthly_limit) : null;
  return { id: b.id, name: b.name, perTripLimit: b.per_trip_limit != null ? Number(b.per_trip_limit) : null,
    monthlyLimit: limit, remaining: limit != null ? Math.max(0, limit - spent) : null };
}
async function checkRide(phone, country, fare) {
  const b = await forRider(phone, country);
  if (!b) return { error: 'This number is not on a GoFair business account.' };
  if (b.perTripLimit != null && fare > b.perTripLimit) return { error: `${b.name} allows up to ${b.perTripLimit.toLocaleString()} per trip.` };
  if (b.remaining != null && fare > b.remaining) return { error: `${b.name}'s monthly ride budget is used up.` };
  return { ok: true, id: b.id, name: b.name };
}

async function statement(bid, month) {
  // month = 'YYYY-MM' (defaults to this month)
  let start = monthStart();
  if (/^\d{4}-\d{2}$/.test(month || '')) { const [y, m] = month.split('-').map(Number); start = Date.UTC(y, m - 1, 1); }
  const d = new Date(start); const end = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
  const { rows } = await pool.query(`SELECT thread_id, rider_name, rider_phone, driver_name, pickup_name, drop_name, km, final_price, currency, ended_at
    FROM trips WHERE business_id = $1 AND status = 'completed' AND ended_at >= $2 AND ended_at < $3 ORDER BY ended_at`, [bid, start, end]);
  const tripsList = rows.map(r => ({ tripId: r.thread_id, staff: r.rider_name, phone: r.rider_phone, driver: r.driver_name, from: r.pickup_name, to: r.drop_name,
    km: r.km != null ? Math.round(Number(r.km) * 10) / 10 : null, amount: Number(r.final_price), currency: r.currency, at: Number(r.ended_at) }));
  return { month: new Date(start).toISOString().slice(0, 7), trips: tripsList, total: tripsList.reduce((s, t) => s + t.amount, 0), currency: tripsList[0]?.currency || null };
}

module.exports = { initBusiness, createBusiness, resetCode, setActive, getBusiness, listBusinesses, spentThisMonth,
  login, verifyToken, listStaff, addStaff, removeStaff, forRider, checkRide, statement };
