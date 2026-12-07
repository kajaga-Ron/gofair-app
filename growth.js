/**
 * Growth & safety helpers:
 *  - Promo codes (first-ride discounts etc.), paid for by GoFair: the rider
 *    pays less, and GoFair adds the discount to the driver's wallet.
 *  - Safety incidents with a location, used to warn drivers about pickups
 *    or destinations near places where trouble has been reported.
 *  - Driver safety score (like Bolt's driver score).
 *  - Driver events (speeding warnings etc.) reported by the driver's phone.
 */
const crypto = require('crypto');
const { pool } = require('./db');

const id = (p) => p + '_' + crypto.randomBytes(6).toString('hex');

async function initGrowth() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS promo_codes (
      code            TEXT PRIMARY KEY,
      country         TEXT,                  -- NULL = every country
      kind            TEXT NOT NULL,         -- 'amount' | 'percent'
      value           NUMERIC NOT NULL,
      max_discount    NUMERIC,               -- cap for percent codes
      max_uses        INT,                   -- NULL = unlimited
      uses            INT NOT NULL DEFAULT 0,
      per_rider       INT NOT NULL DEFAULT 1,
      first_ride_only BOOLEAN NOT NULL DEFAULT FALSE,
      expires_at      BIGINT,
      active          BOOLEAN NOT NULL DEFAULT TRUE,
      note            TEXT,
      created_at      BIGINT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS promo_redemptions (
      id          TEXT PRIMARY KEY,
      code        TEXT NOT NULL,
      rider_phone TEXT NOT NULL,
      thread_id   TEXT,
      driver_id   TEXT,
      discount    NUMERIC NOT NULL,
      currency    TEXT,
      ts          BIGINT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS promo_redemptions_rider ON promo_redemptions (rider_phone);
    CREATE TABLE IF NOT EXISTS safety_incidents (
      id        TEXT PRIMARY KEY,
      lat       DOUBLE PRECISION NOT NULL,
      lng       DOUBLE PRECISION NOT NULL,
      kind      TEXT NOT NULL,     -- stopped | help | crash | sos | route
      country   TEXT,
      thread_id TEXT,
      driver_id TEXT,
      ts        BIGINT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS safety_incidents_ts ON safety_incidents (country, ts);
    CREATE TABLE IF NOT EXISTS driver_events (
      id        TEXT PRIMARY KEY,
      driver_id TEXT NOT NULL,
      kind      TEXT NOT NULL,     -- speeding | stopped_alert | help | crash | route
      meta      TEXT,
      ts        BIGINT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS driver_events_driver ON driver_events (driver_id, ts);
    ALTER TABLE trips ADD COLUMN IF NOT EXISTS discount_amount NUMERIC;
    ALTER TABLE trips ADD COLUMN IF NOT EXISTS promo_code TEXT;
    ALTER TABLE trips ADD COLUMN IF NOT EXISTS business_id TEXT;
  `);
}

// ---------------- Wallet credit (GoFair pays the driver) ----------------
async function creditWallet(driverId, amount, note, provider = 'gofair') {
  amount = Math.round(Number(amount) || 0);
  if (amount <= 0) return null;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO ledger_entries (id, driver_id, type, provider, amount, status, note, ts) VALUES ($1,$2,'credit',$3,$4,'applied',$5,$6)`,
      [id('led'), driverId, provider, amount, String(note || '').slice(0, 200), Date.now()]);
    const { rows } = await client.query('UPDATE drivers SET wallet_balance = wallet_balance + $1 WHERE id = $2 RETURNING wallet_balance', [amount, driverId]);
    await client.query('COMMIT');
    return Number(rows[0]?.wallet_balance);
  } catch (e) {
    await client.query('ROLLBACK'); throw e;
  } finally { client.release(); }
}

// ---------------- Promo codes ----------------
const cleanCode = (c) => String(c || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 24);

async function checkPromo(code, riderPhone, country, fare) {
  code = cleanCode(code);
  if (!code) return { error: 'Enter a promo code.' };
  const { rows } = await pool.query('SELECT * FROM promo_codes WHERE code = $1', [code]);
  const p = rows[0];
  if (!p || !p.active) return { error: 'That promo code is not valid.' };
  if (p.country && p.country !== country) return { error: 'That promo code is not for this country.' };
  if (p.expires_at && Date.now() > Number(p.expires_at)) return { error: 'That promo code has expired.' };
  if (p.max_uses != null && p.uses >= p.max_uses) return { error: 'That promo code has been used up.' };
  if (!riderPhone || /^guest/.test(riderPhone)) return { error: 'Add your phone number to use a promo code.' };
  const { rows: mine } = await pool.query('SELECT COUNT(*)::int n FROM promo_redemptions WHERE code = $1 AND rider_phone = $2', [code, riderPhone]);
  if (mine[0].n >= p.per_rider) return { error: 'You have already used this promo code.' };
  if (p.first_ride_only) {
    const { rows: t } = await pool.query("SELECT 1 FROM trips WHERE rider_phone = $1 AND status = 'completed' LIMIT 1", [riderPhone]);
    if (t.length) return { error: 'This code is for your first GoFair trip only.' };
  }
  const value = Number(p.value);
  let discount = p.kind === 'percent' ? (Number(fare) || 0) * value / 100 : value;
  if (p.max_discount != null) discount = Math.min(discount, Number(p.max_discount));
  if (fare != null) discount = Math.min(discount, Number(fare) || 0);
  discount = Math.round(discount * 100) / 100;
  const label = p.kind === 'percent' ? `${value}% off${p.max_discount != null ? ' (up to ' + Number(p.max_discount).toLocaleString() + ')' : ''}` : `${value.toLocaleString()} off`;
  return { ok: true, code, kind: p.kind, value, maxDiscount: p.max_discount != null ? Number(p.max_discount) : null, discount, label };
}

async function redeemPromo({ code, riderPhone, threadId, driverId, discount, currency }) {
  await pool.query('INSERT INTO promo_redemptions (id, code, rider_phone, thread_id, driver_id, discount, currency, ts) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
    [id('prm'), code, riderPhone, threadId, driverId, discount, currency, Date.now()]);
  await pool.query('UPDATE promo_codes SET uses = uses + 1 WHERE code = $1', [code]);
}

async function listPromos() {
  const { rows } = await pool.query(`SELECT p.*, COALESCE(SUM(r.discount),0) AS total_discount FROM promo_codes p
    LEFT JOIN promo_redemptions r ON r.code = p.code GROUP BY p.code ORDER BY p.created_at DESC`);
  return rows.map(p => ({ code: p.code, country: p.country, kind: p.kind, value: Number(p.value), maxDiscount: p.max_discount != null ? Number(p.max_discount) : null,
    maxUses: p.max_uses, uses: p.uses, perRider: p.per_rider, firstRideOnly: p.first_ride_only, expiresAt: p.expires_at ? Number(p.expires_at) : null,
    active: p.active, note: p.note, totalDiscount: Number(p.total_discount) }));
}

async function savePromo(b) {
  const code = cleanCode(b.code);
  if (!code) return { error: 'Code is required (letters and numbers).' };
  const kind = b.kind === 'percent' ? 'percent' : 'amount';
  const value = Number(b.value);
  if (!(value > 0) || (kind === 'percent' && value > 100)) return { error: 'Enter a valid discount.' };
  const num = (v) => (v === '' || v == null || isNaN(Number(v))) ? null : Number(v);
  await pool.query(`INSERT INTO promo_codes (code, country, kind, value, max_discount, max_uses, per_rider, first_ride_only, expires_at, active, note, created_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
    ON CONFLICT (code) DO UPDATE SET country=$2, kind=$3, value=$4, max_discount=$5, max_uses=$6, per_rider=$7, first_ride_only=$8, expires_at=$9, active=$10, note=$11`,
    [code, b.country || null, kind, value, num(b.maxDiscount), num(b.maxUses), Math.max(1, num(b.perRider) || 1), !!b.firstRideOnly,
     b.expiresAt ? Number(new Date(b.expiresAt).getTime()) || null : null, b.active !== false, String(b.note || '').slice(0, 200), Date.now()]);
  return { ok: true, code };
}

// ---------------- Safety incidents & risky areas ----------------
async function recordIncident({ lat, lng, kind, country, threadId, driverId }) {
  if (!Number.isFinite(Number(lat)) || !Number.isFinite(Number(lng))) return;
  await pool.query('INSERT INTO safety_incidents (id, lat, lng, kind, country, thread_id, driver_id, ts) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
    [id('inc'), Number(lat), Number(lng), kind, country || null, threadId || null, driverId || null, Date.now()]);
}

function meters(a, b) {
  const R = 6371000, toR = Math.PI / 180;
  const dLat = (b.lat - a.lat) * toR, dLng = (b.lng - a.lng) * toR;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * toR) * Math.cos(b.lat * toR) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}

// Cached per country for 5 minutes — called on every request broadcast.
const incidentCache = new Map();
async function recentIncidents(country) {
  const c = incidentCache.get(country);
  if (c && Date.now() - c.at < 300000) return c.rows;
  const { rows } = await pool.query('SELECT lat, lng, kind, ts FROM safety_incidents WHERE country = $1 AND ts > $2',
    [country, Date.now() - 90 * 86400000]).catch(() => ({ rows: [] }));
  incidentCache.set(country, { at: Date.now(), rows });
  return rows;
}
// How many safety reports in the last 90 days within 500 m of a point.
// Two or more counts as a "reported area"; single reports are ignored so
// one bad night doesn't mark a neighbourhood.
async function areaRisk(country, point) {
  if (!point || !Number.isFinite(Number(point.lat))) return 0;
  const rows = await recentIncidents(country);
  const n = rows.filter(r => meters({ lat: Number(r.lat), lng: Number(r.lng) }, point) <= 500).length;
  return n >= 2 ? n : 0;
}
function clearIncidentCache(country) { incidentCache.delete(country); }

// ---------------- Driver events & safety score ----------------
async function driverEvent(driverId, kind, meta) {
  if (!driverId) return;
  if (kind === 'speeding') {
    // At most one speeding event counted per 10 minutes.
    const { rows } = await pool.query("SELECT 1 FROM driver_events WHERE driver_id = $1 AND kind = 'speeding' AND ts > $2 LIMIT 1", [driverId, Date.now() - 600000]);
    if (rows.length) return;
  }
  await pool.query('INSERT INTO driver_events (id, driver_id, kind, meta, ts) VALUES ($1,$2,$3,$4,$5)',
    [id('dev'), driverId, kind, meta ? String(meta).slice(0, 200) : null, Date.now()]);
}

async function driverScore(driverId) {
  const since = Date.now() - 60 * 86400000;
  const [{ rows: rt }, { rows: tr }, { rows: ev }] = await Promise.all([
    pool.query('SELECT AVG(stars)::float AS avg, COUNT(*)::int AS n FROM (SELECT stars FROM ratings WHERE driver_id = $1 ORDER BY ts DESC LIMIT 50) s', [driverId]),
    pool.query(`SELECT COUNT(*) FILTER (WHERE status = 'completed')::int AS done,
                       COUNT(*) FILTER (WHERE status = 'cancelled' AND cancelled_by = 'driver')::int AS cancelled
                FROM trips WHERE driver_id = $1 AND ended_at > $2`, [driverId, since]),
    pool.query(`SELECT kind, COUNT(*)::int AS n FROM driver_events WHERE driver_id = $1 AND ts > $2 GROUP BY kind`, [driverId, since])
  ]);
  const evn = Object.fromEntries(ev.map(e => [e.kind, e.n]));
  const avg = rt[0].n ? rt[0].avg : null;
  const done = tr[0].done, cancelled = tr[0].cancelled;
  const cancelRate = done + cancelled ? cancelled / (done + cancelled) : 0;
  const parts = [];
  let score = 100;
  const take = (pts, label, tip) => { pts = Math.round(pts); if (pts > 0) { score -= pts; parts.push({ label, points: -pts, tip }); } };
  if (avg != null && rt[0].n >= 3) take(Math.max(0, (4.9 - avg) * 15), `Average rating ${avg.toFixed(1)}★ from ${rt[0].n} trips`, 'Be polite, keep your vehicle clean, follow the route the customer wants.');
  take(Math.min(30, cancelRate * 60), `${cancelled} trip${cancelled === 1 ? '' : 's'} you cancelled after accepting`, 'Only accept trips you will complete.');
  const alerts = (evn.stopped_alert || 0) + (evn.route || 0);
  take(Math.min(30, alerts * 8), `${alerts} safety check${alerts === 1 ? '' : 's'} on your trips (long stops or wrong route)`, 'Tell the customer before stopping, and follow the planned route.');
  take(Math.min(25, (evn.help || 0) * 15), `${evn.help || 0} time${evn.help === 1 ? '' : 's'} a customer asked for help`, '');
  take(Math.min(20, (evn.speeding || 0) * 2), `${evn.speeding || 0} speeding warning${evn.speeding === 1 ? '' : 's'}`, 'Keep to the speed limit, especially near schools.');
  score = Math.max(0, Math.min(100, score));
  const band = score >= 85 ? 'excellent' : score >= 70 ? 'good' : score >= 50 ? 'needs work' : 'at risk';
  return { score, band, rating: avg != null ? Math.round(avg * 10) / 10 : null, ratings: rt[0].n, tripsCompleted: done, cancelled, parts, periodDays: 60 };
}

module.exports = {
  initGrowth, creditWallet,
  cleanCode, checkPromo, redeemPromo, listPromos, savePromo,
  recordIncident, areaRisk, clearIncidentCache,
  driverEvent, driverScore, meters
};

// ---------------- Fair-price guide ----------------
// What fares people actually agreed on GoFair for a similar trip: same
// country and service, pickup and destination each within ~1.5 km, last
// 90 days. With fewer than 3 such trips it falls back to the typical
// price per km for that service, times this trip's distance.
function pct(sorted, p) { if (!sorted.length) return null; const i = (sorted.length - 1) * p; const lo = Math.floor(i), hi = Math.ceil(i); return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo); }
async function fareGuide({ country, category = 'ride', vehicleType, pickup, drop, km }) {
  const since = Date.now() - 90 * 86400000;
  const { rows } = await pool.query(`SELECT pickup_lat, pickup_lng, drop_lat, drop_lng, km, final_price FROM trips
    WHERE country = $1 AND service_category = $2 AND ($3::text IS NULL OR vehicle_type = $3) AND status = 'completed' AND final_price > 0 AND ended_at > $4
    ORDER BY ended_at DESC LIMIT 3000`, [country, category, vehicleType || null, since]).catch(() => ({ rows: [] }));
  if (pickup && drop) {
    const near = rows.filter(r => r.pickup_lat != null && r.drop_lat != null &&
      meters({ lat: Number(r.pickup_lat), lng: Number(r.pickup_lng) }, pickup) < 1500 && meters({ lat: Number(r.drop_lat), lng: Number(r.drop_lng) }, drop) < 1500)
      .map(r => Number(r.final_price)).sort((a, b) => a - b);
    if (near.length >= 3) return { basis: 'route', trips: near.length, low: Math.round(pct(near, 0.25)), high: Math.round(pct(near, 0.75)), typical: Math.round(pct(near, 0.5)) };
  }
  const perKm = rows.filter(r => Number(r.km) >= 1).map(r => Number(r.final_price) / Number(r.km)).sort((a, b) => a - b);
  if (perKm.length >= 5 && Number(km) > 0) {
    const k = Number(km);
    return { basis: 'distance', trips: perKm.length, low: Math.round(pct(perKm, 0.25) * k), high: Math.round(pct(perKm, 0.75) * k), typical: Math.round(pct(perKm, 0.5) * k) };
  }
  return null;
}
module.exports.fareGuide = fareGuide;
