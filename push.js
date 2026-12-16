/**
 * Push notifications (Web Push) — lets GoFair ring a provider's phone
 * even when the GoFair page is closed, once they've installed the app
 * (or allowed notifications) on Android Chrome. iPhones need iOS 16.4+
 * and GoFair added to the Home Screen.
 *
 * The VAPID keys that sign pushes are created automatically on first
 * start and kept in the settings table, so subscriptions keep working
 * across redeploys. Set VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY to use your own.
 */
const webpush = require('web-push');
const { pool } = require('./db');
const settings = require('./settings');

let ready = false;
let publicKey = null;

async function initPush() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      endpoint     TEXT PRIMARY KEY,
      keys         JSONB NOT NULL,
      driver_id    TEXT,
      rider_phone  TEXT,
      online       BOOLEAN NOT NULL DEFAULT TRUE,
      last_lat     DOUBLE PRECISION,
      last_lng     DOUBLE PRECISION,
      last_pos_at  BIGINT,
      created_at   BIGINT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_push_driver ON push_subscriptions(driver_id);
    CREATE INDEX IF NOT EXISTS idx_push_rider ON push_subscriptions(rider_phone);
  `);
  let keys = process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY
    ? { publicKey: process.env.VAPID_PUBLIC_KEY, privateKey: process.env.VAPID_PRIVATE_KEY }
    : await settings.getSetting('vapidKeys');
  if (!keys) {
    keys = webpush.generateVAPIDKeys();
    await settings.setSetting('vapidKeys', keys);
  }
  webpush.setVapidDetails(`mailto:${process.env.PUSH_CONTACT_EMAIL || 'support@gofair.app'}`, keys.publicKey, keys.privateKey);
  publicKey = keys.publicKey;
  ready = true;
}

async function saveSubscription(sub, { driverId = null, riderPhone = null } = {}) {
  if (!sub || !sub.endpoint || !sub.keys) return false;
  await pool.query(
    `INSERT INTO push_subscriptions (endpoint, keys, driver_id, rider_phone, created_at) VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (endpoint) DO UPDATE SET keys = EXCLUDED.keys,
       driver_id = COALESCE(EXCLUDED.driver_id, push_subscriptions.driver_id),
       rider_phone = COALESCE(EXCLUDED.rider_phone, push_subscriptions.rider_phone)`,
    [sub.endpoint, JSON.stringify(sub.keys), driverId, riderPhone, Date.now()]);
  return true;
}

async function setDriverState(driverId, { online, lat, lng } = {}) {
  if (online !== undefined) await pool.query('UPDATE push_subscriptions SET online = $2 WHERE driver_id = $1', [driverId, !!online]);
  if (Number.isFinite(lat) && Number.isFinite(lng)) {
    await pool.query('UPDATE push_subscriptions SET last_lat = $2, last_lng = $3, last_pos_at = $4 WHERE driver_id = $1', [driverId, lat, lng, Date.now()]);
  }
}

async function sendTo(rows, payload) {
  if (!ready) return 0;
  let sent = 0;
  await Promise.all(rows.map(async r => {
    try {
      await webpush.sendNotification({ endpoint: r.endpoint, keys: r.keys }, JSON.stringify(payload), { TTL: payload.ttl || 120, urgency: 'high' });
      sent++;
    } catch (e) {
      if (e.statusCode === 404 || e.statusCode === 410) await pool.query('DELETE FROM push_subscriptions WHERE endpoint = $1', [r.endpoint]).catch(() => {});
    }
  }));
  return sent;
}

function kmBetween(a, b) {
  const R = 6371, toRad = d => d * Math.PI / 180;
  const dLat = toRad(b[0] - a[0]), dLng = toRad(b[1] - a[1]);
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a[0])) * Math.cos(toRad(b[0])) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}

// Online providers who offer this service in this country and are near the pickup
// (or whose position we don't know recently — better to ring than to miss them).
// minRadiusKm / includeUnlocated let the widening search notify one ring
// at a time: only providers newly inside the circle, and providers with
// no known location only at the last step.
async function notifyProvidersOfRequest({ country, category, subType, pickup, radiusKm, minRadiusKm = 0, includeUnlocated = true, payload, excludeDriverIds = [], womenOnly = false }) {
  if (!ready) return 0;
  const { rows } = await pool.query(
    `SELECT p.* FROM push_subscriptions p JOIN drivers d ON d.id = p.driver_id
     WHERE p.online = TRUE AND d.status = 'approved' AND d.country = $1 ${womenOnly ? 'AND d.women_only_verified = TRUE' : ''} AND (
       (d.service_category = $2 AND d.vehicle_type = $3) OR EXISTS (
         SELECT 1 FROM driver_offerings o WHERE o.driver_id = d.id AND o.category = $2 AND o.sub_type = $3))`,
    [country, category, subType]);
  const fresh = Date.now() - 6 * 3600 * 1000;
  const targets = rows.filter(r => {
    if (excludeDriverIds.includes(r.driver_id)) return false;
    const unlocated = !Array.isArray(pickup) || !r.last_pos_at || Number(r.last_pos_at) < fresh;
    if (unlocated) return includeUnlocated;
    const km = kmBetween([r.last_lat, r.last_lng], pickup);
    return km <= radiusKm && (minRadiusKm <= 0 || km > minRadiusKm);
  });
  return sendTo(targets, payload);
}

async function notifyDriver(driverId, payload) {
  if (!ready || !driverId) return 0;
  const { rows } = await pool.query('SELECT * FROM push_subscriptions WHERE driver_id = $1', [driverId]);
  return sendTo(rows, payload);
}
async function notifyRider(phone, payload) {
  if (!ready || !phone) return 0;
  const { rows } = await pool.query('SELECT * FROM push_subscriptions WHERE rider_phone = $1', [phone]);
  return sendTo(rows, payload);
}

module.exports = { initPush, getPublicKey: () => publicKey, saveSubscription, setDriverState, notifyProvidersOfRequest, notifyDriver, notifyRider };
