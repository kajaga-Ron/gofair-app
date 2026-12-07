/**
 * Competitive extras: passenger ratings (drivers rate riders), trip audio
 * recordings for safety reports, the driver referral programme, and the
 * route-deviation check.
 */
const crypto = require('crypto');
const { pool } = require('./db');
const config = require('./config');

let seq = 0;
const newId = (p) => `${p}_${Date.now().toString(36)}_${(++seq).toString(36)}`;

// ---------------- Passenger ratings ----------------

async function rateRider({ riderPhone, driverId, threadId, stars }) {
  await pool.query(
    `INSERT INTO rider_ratings (id, rider_phone, driver_id, thread_id, stars, ts) VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (thread_id, driver_id) DO UPDATE SET stars = EXCLUDED.stars, ts = EXCLUDED.ts`,
    [newId('rrt'), riderPhone, driverId, threadId, stars, Date.now()]
  );
}

// What a driver sees about a passenger before accepting.
async function riderStats(phone) {
  if (!phone) return { isNew: true, trips: 0, rating: null, ratingCount: 0, cancelled: 0 };
  const [{ rows: r }, { rows: t }] = await Promise.all([
    pool.query('SELECT AVG(stars)::numeric(10,2) AS avg, COUNT(*)::int AS n FROM rider_ratings WHERE rider_phone = $1', [phone]),
    pool.query(`SELECT COUNT(*) FILTER (WHERE status = 'completed')::int AS done,
                       COUNT(*) FILTER (WHERE status = 'cancelled' AND cancelled_by = 'rider')::int AS cancelled
                FROM trips WHERE rider_phone = $1`, [phone])
  ]);
  const trips = t[0].done, ratingCount = r[0].n;
  return {
    isNew: trips === 0,
    trips,
    rating: ratingCount ? Number(r[0].avg) : null,
    ratingCount,
    cancelled: t[0].cancelled
  };
}

// ---------------- Trip audio recordings ----------------

const MAX_RECORDING_BYTES = 60 * 1024 * 1024; // ~3.5 h of audio, or ~1 h of low-resolution dashcam video

async function saveRecording({ threadId, role, phone, driverId, mime, data, seconds }) {
  const id = newId('rec');
  await pool.query(
    'INSERT INTO trip_recordings (id, thread_id, role, phone, driver_id, mime, data, seconds, ts) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
    [id, threadId || null, role, phone || null, driverId || null, mime, data, seconds || null, Date.now()]
  );
  return id;
}
async function linkRecordingToReport(recordingId, reportId) {
  await pool.query('UPDATE trip_recordings SET report_id = $1 WHERE id = $2', [reportId, recordingId]);
}
async function getRecording(id) {
  const { rows } = await pool.query('SELECT * FROM trip_recordings WHERE id = $1', [id]);
  return rows[0] || null;
}
async function deleteOldRecordings(days = 30) {
  await pool.query('DELETE FROM trip_recordings WHERE ts < $1', [Date.now() - days * 86400000]);
}

// ---------------- Driver referrals ----------------

const REFERRAL_TRIPS_NEEDED = Number(process.env.REFERRAL_TRIPS_NEEDED || 5);
// Bonus paid into the referring driver's wallet, in each country's currency.
const REFERRAL_BONUS = { UG: 10000, ZM: 50, MW: 5000, BW: 40, ZW: 3, RW: 3000, KE: 300, SS: 15000, TZ: 10000, NG: 3000, GH: 50, MZ: 300, NA: 50 };

function referralBonusFor(country) {
  const envKey = `REFERRAL_BONUS_${country}`;
  if (process.env[envKey]) return Number(process.env[envKey]);
  return REFERRAL_BONUS[country] ?? 0;
}

async function getOrCreateReferralCode(driverId) {
  const { rows } = await pool.query('SELECT referral_code FROM drivers WHERE id = $1', [driverId]);
  if (!rows[0]) return null;
  if (rows[0].referral_code) return rows[0].referral_code;
  for (let i = 0; i < 5; i++) {
    const code = 'GF' + crypto.randomBytes(4).toString('base64').replace(/[^A-Z0-9]/gi, '').toUpperCase().slice(0, 5).padEnd(5, '7');
    try {
      const { rowCount } = await pool.query('UPDATE drivers SET referral_code = $1 WHERE id = $2 AND referral_code IS NULL', [code, driverId]);
      if (rowCount) return code;
      const again = await pool.query('SELECT referral_code FROM drivers WHERE id = $1', [driverId]);
      if (again.rows[0]?.referral_code) return again.rows[0].referral_code;
    } catch (e) { /* duplicate code — try another */ }
  }
  return null;
}

// Called at registration with whatever the new driver typed.
async function attachReferral(newDriverId, code) {
  const clean = String(code || '').trim().toUpperCase();
  if (!clean) return;
  const { rows } = await pool.query('SELECT id FROM drivers WHERE referral_code = $1', [clean]);
  if (!rows[0] || rows[0].id === newDriverId) return;
  await pool.query('UPDATE drivers SET referred_by = $1 WHERE id = $2 AND referred_by IS NULL', [rows[0].id, newDriverId]);
}

// After each completed trip: once a referred driver reaches the target,
// pay the person who invited them, exactly once.
async function maybePayReferralBonus(driverId) {
  const { rows } = await pool.query('SELECT referred_by, referral_bonus_paid FROM drivers WHERE id = $1', [driverId]);
  const d = rows[0];
  if (!d || !d.referred_by || d.referral_bonus_paid) return null;
  const { rows: c } = await pool.query(`SELECT COUNT(*)::int AS n FROM trips WHERE driver_id = $1 AND status = 'completed'`, [driverId]);
  if (c[0].n < REFERRAL_TRIPS_NEEDED) return null;

  const { rows: ref } = await pool.query('SELECT id, country FROM drivers WHERE id = $1', [d.referred_by]);
  if (!ref[0]) return null;
  const bonus = referralBonusFor(ref[0].country);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Mark paid first (guarded) so two trips finishing at once can't pay twice.
    const { rowCount } = await client.query('UPDATE drivers SET referral_bonus_paid = TRUE WHERE id = $1 AND referral_bonus_paid = FALSE', [driverId]);
    if (!rowCount) { await client.query('ROLLBACK'); return null; }
    if (bonus > 0) {
      await client.query(
        `INSERT INTO ledger_entries (id, driver_id, type, amount, status, note, ts) VALUES ($1,$2,'bonus',$3,'applied',$4,$5)`,
        [newId('led'), ref[0].id, bonus, `Referral bonus — a driver you invited completed ${REFERRAL_TRIPS_NEEDED} trips`, Date.now()]
      );
      await client.query('UPDATE drivers SET wallet_balance = wallet_balance + $1 WHERE id = $2', [bonus, ref[0].id]);
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    console.error('referral bonus failed', e);
    return null;
  } finally {
    client.release();
  }
  return { referrerId: ref[0].id, bonus };
}

async function referralSummary(driverId) {
  const code = await getOrCreateReferralCode(driverId);
  const { rows } = await pool.query('SELECT country FROM drivers WHERE id = $1', [driverId]);
  const country = rows[0]?.country || config.DEFAULT_COUNTRY;
  const { rows: invited } = await pool.query(
    `SELECT COUNT(*)::int AS invited, COUNT(*) FILTER (WHERE referral_bonus_paid)::int AS paid FROM drivers WHERE referred_by = $1`, [driverId]
  );
  return {
    code, bonus: referralBonusFor(country), currency: config.getCountry(country).currency,
    tripsNeeded: REFERRAL_TRIPS_NEEDED, invited: invited[0].invited, bonusesEarned: invited[0].paid
  };
}

// ---------------- Route deviation ----------------

// Distance in metres from point p to the straight line between a and b.
function metersFromSegment(p, a, b) {
  const toRad = d => d * Math.PI / 180;
  const R = 6371000, lat0 = toRad((a.lat + b.lat + p.lat) / 3);
  const proj = q => ({ x: toRad(q.lng) * Math.cos(lat0) * R, y: toRad(q.lat) * R });
  const P = proj(p), A = proj(a), B = proj(b);
  const dx = B.x - A.x, dy = B.y - A.y;
  const len2 = dx * dx + dy * dy;
  let t = len2 ? ((P.x - A.x) * dx + (P.y - A.y) * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  const cx = A.x + t * dx, cy = A.y + t * dy;
  return Math.hypot(P.x - cx, P.y - cy);
}

// Roads aren't straight, so the allowance is generous: at least 2 km, or
// 60% of the trip's straight-line length for longer trips.
// With stops, the route is pickup → stop 1 → stop 2 → destination.
function isOffRoute(pos, pickup, drop, stops = []) {
  if (!pickup || !drop) return false;
  const pts = [pickup, ...(stops || []).map(s => s.latlng || s), drop]
    .filter(p => Array.isArray(p) && p.length === 2)
    .map(p => ({ lat: p[0], lng: p[1] }));
  let tripM = 0, nearest = Infinity;
  for (let i = 0; i < pts.length - 1; i++) {
    tripM += metersFromSegment(pts[i], pts[i + 1], pts[i + 1]);
    nearest = Math.min(nearest, metersFromSegment(pos, pts[i], pts[i + 1]));
  }
  const allowance = Math.max(2000, tripM * 0.6);
  return nearest > allowance;
}

module.exports = {
  rateRider, riderStats,
  MAX_RECORDING_BYTES, saveRecording, linkRecordingToReport, getRecording, deleteOldRecordings,
  getOrCreateReferralCode, attachReferral, maybePayReferralBonus, referralSummary, referralBonusFor,
  metersFromSegment, isOffRoute
};
