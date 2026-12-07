/**
 * Trip insurance. GoFair signs a group policy with an insurer in each
 * country (e.g. passenger personal-accident cover). Here GoFair records
 * which trips were covered and the premium owed for each — the insurer
 * gets a monthly list (bordereau) — shows the cover on the trip screen and
 * receipt, and takes claims from riders and drivers.
 *
 * Nothing is "insured" until an admin turns cover on for a country with a
 * real insurer and policy number.
 */
const crypto = require('crypto');
const { pool } = require('./db');

const newId = (p) => p + '_' + crypto.randomBytes(6).toString('hex');

async function initInsurance() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS insurance_config (
      country        TEXT PRIMARY KEY,
      active         BOOLEAN NOT NULL DEFAULT FALSE,
      insurer        TEXT,
      policy_number  TEXT,
      cover_summary  TEXT,
      premium_kind   TEXT NOT NULL DEFAULT 'fixed', -- fixed | percent
      premium_value  NUMERIC NOT NULL DEFAULT 0,
      claims_phone   TEXT,
      claims_email   TEXT,
      updated_at     BIGINT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS insurance_premiums (
      id         TEXT PRIMARY KEY,
      thread_id  TEXT NOT NULL,
      country    TEXT NOT NULL,
      insurer    TEXT,
      policy     TEXT,
      fare       NUMERIC,
      premium    NUMERIC NOT NULL,
      currency   TEXT,
      rider_name TEXT, rider_phone TEXT, driver_id TEXT, driver_name TEXT, vehicle TEXT,
      trip_kind  TEXT,
      ts         BIGINT NOT NULL,
      UNIQUE (thread_id)
    );
    CREATE INDEX IF NOT EXISTS insurance_premiums_ts ON insurance_premiums (country, ts);
    CREATE TABLE IF NOT EXISTS insurance_claims (
      id           TEXT PRIMARY KEY,
      thread_id    TEXT,
      country      TEXT,
      role         TEXT,
      name         TEXT,
      phone        TEXT,
      what         TEXT NOT NULL,
      injured      BOOLEAN NOT NULL DEFAULT FALSE,
      happened_at  BIGINT,
      photos       JSONB,
      status       TEXT NOT NULL DEFAULT 'new', -- new | sent | closed
      note         TEXT,
      created_at   BIGINT NOT NULL
    );
  `);
}

const cache = new Map();
async function configFor(country) {
  const c = cache.get(country);
  if (c && Date.now() - c.at < 60000) return c.v;
  const { rows } = await pool.query('SELECT * FROM insurance_config WHERE country = $1', [country]);
  const r = rows[0];
  const v = r ? { country, active: r.active, insurer: r.insurer, policyNumber: r.policy_number, coverSummary: r.cover_summary,
    premiumKind: r.premium_kind, premiumValue: Number(r.premium_value), claimsPhone: r.claims_phone, claimsEmail: r.claims_email } : { country, active: false };
  cache.set(country, { at: Date.now(), v });
  return v;
}
async function publicCover(country) {
  const c = await configFor(country);
  if (!c.active || !c.insurer) return null;
  return { insurer: c.insurer, policyNumber: c.policyNumber, coverSummary: c.coverSummary, claimsPhone: c.claimsPhone };
}
async function listConfigs() {
  const { rows } = await pool.query('SELECT country FROM insurance_config');
  return Promise.all(rows.map(r => configFor(r.country)));
}
async function saveConfig(b) {
  if (!b.country) return { error: 'Country required' };
  if (b.active && (!b.insurer || !b.policyNumber)) return { error: 'To turn cover on, enter the insurer and the policy number.' };
  await pool.query(`INSERT INTO insurance_config (country, active, insurer, policy_number, cover_summary, premium_kind, premium_value, claims_phone, claims_email, updated_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
    ON CONFLICT (country) DO UPDATE SET active=$2, insurer=$3, policy_number=$4, cover_summary=$5, premium_kind=$6, premium_value=$7, claims_phone=$8, claims_email=$9, updated_at=$10`,
    [b.country, !!b.active, b.insurer || null, b.policyNumber || null, String(b.coverSummary || '').slice(0, 300) || null,
     b.premiumKind === 'percent' ? 'percent' : 'fixed', Number(b.premiumValue) || 0, b.claimsPhone || null, b.claimsEmail || null, Date.now()]);
  cache.delete(b.country);
  return { ok: true };
}

// Called when a trip completes (or an intercity trip departs).
async function recordCoveredTrip({ t, country, fare, currency, kind = 'trip' }) {
  const c = await configFor(country);
  if (!c.active || !c.insurer) return null;
  const premium = c.premiumKind === 'percent' ? Math.round((Number(fare) || 0) * c.premiumValue) / 100 : c.premiumValue;
  await pool.query(`INSERT INTO insurance_premiums (id, thread_id, country, insurer, policy, fare, premium, currency, rider_name, rider_phone, driver_id, driver_name, vehicle, trip_kind, ts)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) ON CONFLICT (thread_id) DO NOTHING`,
    [newId('ins'), t.id, country, c.insurer, c.policyNumber, fare, premium, currency, t.riderName || null, t.riderPhone || null, t.driverId || null, t.driverName || null,
     [t.vehicleColor, t.vehicleModel, t.vehiclePlate].filter(Boolean).join(' ') || null, kind, Date.now()]);
  return { insurer: c.insurer, policyNumber: c.policyNumber, premium };
}

async function bordereau(country, month) {
  let start; const d = new Date();
  if (/^\d{4}-\d{2}$/.test(month || '')) { const [y, m] = month.split('-').map(Number); start = Date.UTC(y, m - 1, 1); }
  else start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
  const s = new Date(start); const end = Date.UTC(s.getUTCFullYear(), s.getUTCMonth() + 1, 1);
  const { rows } = await pool.query('SELECT * FROM insurance_premiums WHERE country = $1 AND ts >= $2 AND ts < $3 ORDER BY ts', [country, start, end]);
  return { month: new Date(start).toISOString().slice(0, 7), rows: rows.map(r => ({ tripId: r.thread_id, at: Number(r.ts), rider: r.rider_name, riderPhone: r.rider_phone,
    driver: r.driver_name, vehicle: r.vehicle, fare: Number(r.fare), premium: Number(r.premium), currency: r.currency, policy: r.policy, insurer: r.insurer, kind: r.trip_kind })),
    trips: rows.length, totalPremium: rows.reduce((a, r) => a + Number(r.premium), 0) };
}

async function fileClaim(b) {
  const what = String(b.what || '').trim();
  if (what.length < 10) return { error: 'Please describe what happened.' };
  if (!b.phone) return { error: 'Add your phone number.' };
  const photos = (Array.isArray(b.photos) ? b.photos : []).filter(p => typeof p === 'string' && /^data:image\//.test(p) && p.length < 2_500_000).slice(0, 3);
  const id = newId('clm');
  await pool.query(`INSERT INTO insurance_claims (id, thread_id, country, role, name, phone, what, injured, happened_at, photos, created_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [id, b.threadId || null, b.country || null, b.role === 'driver' ? 'driver' : 'rider', String(b.name || '').slice(0, 80), String(b.phone).slice(0, 20),
     what.slice(0, 3000), !!b.injured, b.happenedAt ? Number(new Date(b.happenedAt).getTime()) || null : null, JSON.stringify(photos), Date.now()]);
  return { ok: true, id };
}
async function listClaims(status) {
  const { rows } = await pool.query(`SELECT c.*, p.insurer, p.policy FROM insurance_claims c LEFT JOIN insurance_premiums p ON p.thread_id = c.thread_id
    ${status && status !== 'all' ? 'WHERE c.status = $1' : ''} ORDER BY c.created_at DESC LIMIT 200`, status && status !== 'all' ? [status] : []);
  return rows.map(r => ({ id: r.id, threadId: r.thread_id, country: r.country, role: r.role, name: r.name, phone: r.phone, what: r.what, injured: r.injured,
    happenedAt: r.happened_at ? Number(r.happened_at) : null, photos: r.photos || [], status: r.status, note: r.note, createdAt: Number(r.created_at),
    covered: !!r.insurer, insurer: r.insurer, policy: r.policy }));
}
async function setClaimStatus(id, status, note) {
  if (!['new', 'sent', 'closed'].includes(status)) return { error: 'Bad status' };
  await pool.query('UPDATE insurance_claims SET status = $2, note = COALESCE($3, note) WHERE id = $1', [id, status, note || null]);
  return { ok: true };
}

module.exports = { initInsurance, configFor, publicCover, listConfigs, saveConfig, recordCoveredTrip, bordereau, fileClaim, listClaims, setClaimStatus };
