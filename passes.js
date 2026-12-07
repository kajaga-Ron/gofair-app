/**
 * Driver passes: instead of paying commission on every trip, a driver can
 * buy a day or week pass from their GoFair wallet and keep 100% of every
 * fare until it runs out. Prices are set per country by the admin.
 */
const crypto = require('crypto');
const { pool } = require('./db');
const settings = require('./settings');

const newId = (p) => p + '_' + crypto.randomBytes(6).toString('hex');
// Starting prices (local currency). Roughly a few trips' worth of commission.
const DEFAULT_PRICES = {
  UG: { day: 5000, week: 30000 }, ZM: { day: 30, week: 180 }, MW: { day: 3000, week: 18000 }, BW: { day: 25, week: 150 },
  ZW: { day: 2, week: 12 }, RW: { day: 1500, week: 9000 }, KE: { day: 150, week: 900 }, SS: { day: 3000, week: 18000 },
  TZ: { day: 5000, week: 30000 }, NG: { day: 2000, week: 12000 }, GH: { day: 20, week: 120 }, MZ: { day: 150, week: 900 }, NA: { day: 30, week: 180 }
};
const LENGTH = { day: 86400000, week: 7 * 86400000 };

async function initPasses() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS driver_passes (
      id         TEXT PRIMARY KEY,
      driver_id  TEXT NOT NULL,
      kind       TEXT NOT NULL,
      price      NUMERIC NOT NULL,
      currency   TEXT,
      starts_at  BIGINT NOT NULL,
      ends_at    BIGINT NOT NULL,
      saved      NUMERIC NOT NULL DEFAULT 0  -- commission the driver didn't pay thanks to the pass
    );
    CREATE INDEX IF NOT EXISTS driver_passes_driver ON driver_passes (driver_id, ends_at DESC);
  `);
}

async function config() {
  const s = (await settings.getSetting('passConfig')) || {};
  return { enabled: s.enabled !== false, prices: { ...DEFAULT_PRICES, ...(s.prices || {}) } };
}
async function saveConfig(b) {
  const cur = await config();
  const prices = { ...cur.prices };
  for (const [c, p] of Object.entries(b.prices || {})) {
    const day = Number(p.day), week = Number(p.week);
    if (day > 0 && week > 0) prices[c] = { day, week };
  }
  await settings.setSetting('passConfig', { enabled: b.enabled !== false, prices });
  return { ok: true };
}

async function active(driverId) {
  const { rows } = await pool.query('SELECT * FROM driver_passes WHERE driver_id = $1 AND ends_at > $2 ORDER BY ends_at DESC LIMIT 1', [driverId, Date.now()]);
  return rows[0] || null;
}
// Commission rate after a pass: 0 while a pass is running.
async function rateFor(driverId, baseRate) {
  const p = await active(driverId).catch(() => null);
  return p ? 0 : baseRate;
}
async function noteSaving(driverId, fare, baseRate) {
  const p = await active(driverId).catch(() => null);
  if (!p) return;
  await pool.query('UPDATE driver_passes SET saved = saved + $2 WHERE id = $1', [p.id, Math.round((Number(fare) || 0) * baseRate * 100) / 100]).catch(() => {});
}

async function view(driver) {
  const cfg = await config();
  const p = await active(driver.id);
  return { enabled: cfg.enabled, prices: cfg.prices[driver.country] || null,
    active: p ? { kind: p.kind, endsAt: Number(p.ends_at), saved: Number(p.saved) } : null };
}

async function buy(driver, kind) {
  const cfg = await config();
  if (!cfg.enabled) return { error: 'Passes are not available right now.' };
  if (!LENGTH[kind]) return { error: 'Choose a day or week pass.' };
  const price = Number(cfg.prices[driver.country]?.[kind]);
  if (!(price > 0)) return { error: 'No pass price set for your country yet.' };
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query('SELECT wallet_balance FROM drivers WHERE id = $1 FOR UPDATE', [driver.id]);
    const bal = Number(rows[0]?.wallet_balance || 0);
    if (bal < price) { await client.query('ROLLBACK'); return { error: `Top up your wallet first — the ${kind} pass costs ${price.toLocaleString()} and you have ${bal.toLocaleString()}.` }; }
    // A new pass starts when the current one ends, so buying early never wastes time.
    const { rows: cur } = await client.query('SELECT ends_at FROM driver_passes WHERE driver_id = $1 AND ends_at > $2 ORDER BY ends_at DESC LIMIT 1', [driver.id, Date.now()]);
    const start = cur[0] ? Number(cur[0].ends_at) : Date.now();
    await client.query('UPDATE drivers SET wallet_balance = wallet_balance - $1 WHERE id = $2', [price, driver.id]);
    await client.query(`INSERT INTO ledger_entries (id, driver_id, type, provider, amount, status, note, ts) VALUES ($1,$2,'pass','gofair',$3,'applied',$4,$5)`,
      [newId('led'), driver.id, -price, `${kind === 'day' ? 'Day' : 'Week'} pass — keep 100% of fares`, Date.now()]);
    await client.query('INSERT INTO driver_passes (id, driver_id, kind, price, currency, starts_at, ends_at) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [newId('pas'), driver.id, kind, price, null, start, start + LENGTH[kind]]);
    await client.query('COMMIT');
    return { ok: true, endsAt: start + LENGTH[kind], price };
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}

async function stats() {
  const { rows } = await pool.query(`SELECT COUNT(*)::int sold, COALESCE(SUM(price),0) revenue, COALESCE(SUM(saved),0) saved,
    COUNT(*) FILTER (WHERE ends_at > $1)::int active FROM driver_passes WHERE starts_at > $2`, [Date.now(), Date.now() - 30 * 86400000]);
  return { sold30: rows[0].sold, revenue30: Number(rows[0].revenue), driversSaved30: Number(rows[0].saved), activeNow: rows[0].active };
}

module.exports = { initPasses, config, saveConfig, active, rateFor, noteSaving, view, buy, stats };
