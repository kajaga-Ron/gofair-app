/**
 * Trust features:
 *
 * 1. Rider photo check (like Bolt's rider selfie). A customer takes one
 *    selfie. Their requests then show "Photo-verified" to providers, and
 *    once a provider has accepted, the provider can see the photo to check
 *    they are picking up the right person. Set RIDER_SELFIE_REQUIRED=true
 *    to make it compulsory before a first ride request.
 *
 * 2. Women-only rides (like Uber's Women Preferences). A woman provider
 *    asks to receive women-only requests; an admin confirms it against her
 *    registration selfie. Only confirmed women providers see, get pushed,
 *    or can bid on a request marked women-only.
 */
const { pool } = require('./db');
const documents = require('./documents');

const RIDER_SELFIE_REQUIRED = process.env.RIDER_SELFIE_REQUIRED === 'true';

async function initTrust() {
  await pool.query(`
    ALTER TABLE riders ADD COLUMN IF NOT EXISTS selfie_data TEXT;
    ALTER TABLE riders ADD COLUMN IF NOT EXISTS selfie_at BIGINT;
    ALTER TABLE drivers ADD COLUMN IF NOT EXISTS women_only_claimed_at BIGINT;
    ALTER TABLE drivers ADD COLUMN IF NOT EXISTS women_only_verified BOOLEAN NOT NULL DEFAULT FALSE;
  `);
}

// ---- Rider photo ----
async function riderPhotoStatus(phone) {
  if (!phone) return { verified: false, required: RIDER_SELFIE_REQUIRED };
  const { rows } = await pool.query('SELECT selfie_at FROM riders WHERE phone = $1', [String(phone).trim()]);
  return { verified: !!rows[0]?.selfie_at, at: rows[0]?.selfie_at ? Number(rows[0].selfie_at) : null, required: RIDER_SELFIE_REQUIRED };
}

// A photo can be added freely, but replacing an existing one needs a
// signed-in (SMS-verified) rider, so nobody can swap someone else's photo.
async function saveRiderPhoto(phone, name, photo, provenPhone) {
  phone = String(phone || '').trim();
  if (phone.replace(/\D/g, '').length < 9) return { error: 'Add your phone number first.' };
  let data = null;
  try { data = documents.validateDocumentDataUrl(photo); } catch (e) { data = null; }
  if (!data || !/^data:image\//.test(data) || data.length > 3_000_000) return { error: 'Please take a clear photo of your face.' };
  const { rows } = await pool.query('SELECT selfie_at FROM riders WHERE phone = $1', [phone]);
  if (rows[0]?.selfie_at && !provenPhone) {
    return { error: 'This number already has a photo. Verify your number by SMS to change it.' };
  }
  if (!rows.length) {
    await pool.query('INSERT INTO riders (phone, full_name, created_at) VALUES ($1,$2,$3) ON CONFLICT (phone) DO NOTHING',
      [phone, String(name || 'Rider').slice(0, 80), Date.now()]);
  }
  await pool.query('UPDATE riders SET selfie_data = $2, selfie_at = $3 WHERE phone = $1', [phone, data, Date.now()]);
  return { ok: true };
}

async function riderPhoto(phone) {
  const { rows } = await pool.query('SELECT selfie_data FROM riders WHERE phone = $1', [String(phone || '').trim()]);
  return rows[0]?.selfie_data || null;
}

// ---- Women-only rides ----
async function womenOnlyStatus(driverId) {
  const { rows } = await pool.query('SELECT women_only_claimed_at, women_only_verified FROM drivers WHERE id = $1', [driverId]);
  const r = rows[0] || {};
  return { claimed: !!r.women_only_claimed_at, verified: !!r.women_only_verified };
}
async function claimWomenOnly(driverId, on) {
  if (on) await pool.query('UPDATE drivers SET women_only_claimed_at = COALESCE(women_only_claimed_at, $2) WHERE id = $1', [driverId, Date.now()]);
  else await pool.query('UPDATE drivers SET women_only_claimed_at = NULL, women_only_verified = FALSE WHERE id = $1', [driverId]);
  return womenOnlyStatus(driverId);
}
async function listWomenOnly() {
  const { rows } = await pool.query(
    `SELECT id, full_name, phone, country, service_category, vehicle_plate, women_only_claimed_at, women_only_verified
     FROM drivers WHERE women_only_claimed_at IS NOT NULL ORDER BY women_only_verified, women_only_claimed_at DESC LIMIT 300`);
  return rows.map(r => ({ id: r.id, fullName: r.full_name, phone: r.phone, country: r.country, serviceCategory: r.service_category,
    vehiclePlate: r.vehicle_plate, claimedAt: Number(r.women_only_claimed_at), verified: r.women_only_verified }));
}
async function setWomenOnlyVerified(driverId, verified) {
  const { rowCount } = await pool.query(
    verified ? 'UPDATE drivers SET women_only_verified = TRUE WHERE id = $1 AND women_only_claimed_at IS NOT NULL'
             : 'UPDATE drivers SET women_only_verified = FALSE, women_only_claimed_at = NULL WHERE id = $1', [driverId]);
  return rowCount ? { ok: true } : { error: 'Provider not found or has not asked.' };
}

module.exports = {
  RIDER_SELFIE_REQUIRED, initTrust,
  riderPhotoStatus, saveRiderPhoto, riderPhoto,
  womenOnlyStatus, claimWomenOnly, listWomenOnly, setWomenOnlyVerified
};
