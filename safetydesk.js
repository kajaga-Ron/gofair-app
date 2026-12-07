/**
 * Safety desk: every serious safety alert (SOS button, "I need help",
 * possible crash, ride stopped with the rider unreachable) becomes a live
 * alert that GoFair staff see in the admin "Safety desk", and is sent at
 * once to the emergency responder partners set up for that country
 * (a private security / ambulance company, a police control room, etc.)
 * by SMS and, if they have one, to their system by webhook.
 */
const crypto = require('crypto');
const { pool } = require('./db');

const newId = (p) => p + '_' + crypto.randomBytes(6).toString('hex');
const KINDS = ['sos', 'help', 'crash', 'stopped', 'route'];

async function initSafetyDesk() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS responders (
      id          TEXT PRIMARY KEY,
      country     TEXT NOT NULL,
      name        TEXT NOT NULL,
      sms_phones  TEXT,                 -- comma-separated
      webhook_url TEXT,
      kinds       TEXT NOT NULL DEFAULT 'sos,help,crash',
      active      BOOLEAN NOT NULL DEFAULT TRUE,
      created_at  BIGINT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS safety_alerts (
      id           TEXT PRIMARY KEY,
      kind         TEXT NOT NULL,
      thread_id    TEXT,
      country      TEXT,
      lat          DOUBLE PRECISION,
      lng          DOUBLE PRECISION,
      rider_name   TEXT, rider_phone TEXT,
      driver_name  TEXT, driver_phone TEXT, vehicle TEXT,
      message      TEXT,
      track_url    TEXT,
      notified     TEXT,                -- who was alerted
      status       TEXT NOT NULL DEFAULT 'open', -- open | acknowledged | resolved
      handled_note TEXT,
      created_at   BIGINT NOT NULL,
      updated_at   BIGINT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS safety_alerts_status ON safety_alerts (status, created_at DESC);
  `);
}

async function listResponders() {
  const { rows } = await pool.query('SELECT * FROM responders ORDER BY country, name');
  return rows.map(r => ({ id: r.id, country: r.country, name: r.name, smsPhones: r.sms_phones, webhookUrl: r.webhook_url, kinds: r.kinds, active: r.active }));
}
async function saveResponder(b) {
  if (!b.country || !b.name) return { error: 'Country and name are required.' };
  if (!b.smsPhones && !b.webhookUrl) return { error: 'Add at least one phone number or a webhook address.' };
  if (b.webhookUrl && !/^https:\/\//i.test(b.webhookUrl)) return { error: 'The webhook address must start with https://' };
  const kinds = (Array.isArray(b.kinds) ? b.kinds : String(b.kinds || 'sos,help,crash').split(',')).map(s => s.trim()).filter(k => KINDS.includes(k));
  const id = b.id || newId('rsp');
  await pool.query(`INSERT INTO responders (id, country, name, sms_phones, webhook_url, kinds, active, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
    ON CONFLICT (id) DO UPDATE SET country=$2, name=$3, sms_phones=$4, webhook_url=$5, kinds=$6, active=$7`,
    [id, b.country, String(b.name).slice(0, 80), String(b.smsPhones || '').slice(0, 200) || null, b.webhookUrl || null, kinds.join(',') || 'sos', b.active !== false, Date.now()]);
  return { ok: true, id };
}
async function deleteResponder(id) { await pool.query('DELETE FROM responders WHERE id = $1', [id]); return { ok: true }; }

const LABEL = { sos: 'SOS', help: 'Rider asked for help', crash: 'Possible crash', stopped: 'Ride stopped, rider unreachable', route: 'Ride far off route' };

/**
 * Create an alert and send it to responders. `sendSms(numbers, text, country)` is passed in.
 */
async function raise({ kind, t, lat, lng, message, trackUrl, sendSms }) {
  const id = newId('alr');
  const vehicle = [t.vehicleColor, t.vehicleModel, t.vehiclePlate].filter(Boolean).join(' ');
  const now = Date.now();
  // Same trip, same kind within 10 minutes → one alert, not many.
  const { rows: dup } = await pool.query("SELECT id FROM safety_alerts WHERE thread_id = $1 AND kind = $2 AND created_at > $3 AND status <> 'resolved' LIMIT 1", [t.id, kind, now - 600000]);
  if (dup.length) return { id: dup[0].id, repeat: true };
  const notified = [];
  const { rows: resp } = await pool.query('SELECT * FROM responders WHERE country = $1 AND active = TRUE', [t.country]);
  const mine = resp.filter(r => r.kinds.split(',').includes(kind));
  const where = Number.isFinite(lat) ? `https://maps.google.com/?q=${lat},${lng}` : 'location unknown';
  const sms = `GoFair ${LABEL[kind] || kind.toUpperCase()}: ${t.riderName || 'Rider'} ${t.riderPhone || ''} with driver ${t.driverName || ''} ${t.driverPhone || ''} ${vehicle}. Location: ${where}${trackUrl ? ' Live: ' + trackUrl : ''}`;
  for (const r of mine) {
    const phones = String(r.sms_phones || '').split(',').map(s => s.trim()).filter(Boolean);
    if (phones.length && sendSms) {
      try { await sendSms(phones, sms, t.country); notified.push(`${r.name} (SMS)`); } catch (e) { notified.push(`${r.name} (SMS failed)`); }
    }
    if (r.webhook_url) {
      try {
        const res = await fetch(r.webhook_url, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(8000),
          body: JSON.stringify({ alertId: id, kind, label: LABEL[kind], country: t.country, lat, lng, mapUrl: where, trackUrl,
            rider: { name: t.riderName, phone: t.riderPhone }, driver: { name: t.driverName, phone: t.driverPhone, vehicle }, message, at: now })
        });
        notified.push(`${r.name} (system ${res.ok ? 'OK' : res.status})`);
      } catch (e) { notified.push(`${r.name} (system unreachable)`); }
    }
  }
  // GoFair's own on-call phones.
  const desk = String(process.env.SAFETY_DESK_PHONES || '').split(',').map(s => s.trim()).filter(Boolean);
  if (desk.length && sendSms && ['sos', 'help', 'crash'].includes(kind)) {
    try { await sendSms(desk, sms, t.country); notified.push('GoFair on-call (SMS)'); } catch (e) {}
  }
  await pool.query(`INSERT INTO safety_alerts (id, kind, thread_id, country, lat, lng, rider_name, rider_phone, driver_name, driver_phone, vehicle, message, track_url, notified, created_at, updated_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$15)`,
    [id, kind, t.id, t.country, Number.isFinite(lat) ? lat : null, Number.isFinite(lng) ? lng : null, t.riderName || null, t.riderPhone || null,
     t.driverName || null, t.driverPhone || null, vehicle || null, String(message || '').slice(0, 1000), trackUrl || null, notified.join(', ') || null, now]);
  return { id, notified };
}

async function listAlerts(status) {
  const where = status === 'all' ? '' : status === 'resolved' ? "WHERE status = 'resolved'" : "WHERE status <> 'resolved'";
  const { rows } = await pool.query(`SELECT * FROM safety_alerts ${where} ORDER BY created_at DESC LIMIT 200`);
  return rows.map(r => ({ id: r.id, kind: r.kind, label: LABEL[r.kind] || r.kind, threadId: r.thread_id, country: r.country, lat: r.lat, lng: r.lng,
    riderName: r.rider_name, riderPhone: r.rider_phone, driverName: r.driver_name, driverPhone: r.driver_phone, vehicle: r.vehicle,
    message: r.message, trackUrl: r.track_url, notified: r.notified, status: r.status, handledNote: r.handled_note,
    createdAt: Number(r.created_at), updatedAt: Number(r.updated_at) }));
}
async function setAlertStatus(id, status, note) {
  if (!['acknowledged', 'resolved', 'open'].includes(status)) return { error: 'Bad status' };
  const { rowCount } = await pool.query('UPDATE safety_alerts SET status = $2, handled_note = COALESCE($3, handled_note), updated_at = $4 WHERE id = $1',
    [id, status, note ? String(note).slice(0, 500) : null, Date.now()]);
  return rowCount ? { ok: true } : { error: 'Not found' };
}
async function openCount() {
  const { rows } = await pool.query("SELECT COUNT(*)::int n FROM safety_alerts WHERE status = 'open'");
  return rows[0].n;
}

module.exports = { initSafetyDesk, listResponders, saveResponder, deleteResponder, raise, listAlerts, setAlertStatus, openCount, LABEL };
