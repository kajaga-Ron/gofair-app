/**
 * Customer money & care features:
 *  - GoFair wallet: customers top up by mobile money or card and pay trips
 *    from their balance. Refunds, split-fare payments from friends and
 *    rewards land here too.
 *  - Split fare: the customer asks friends for their share; each friend
 *    gets an SMS link and pays by mobile money; the money goes into the
 *    customer's wallet.
 *  - GoFair Points: points on every completed trip, turned into wallet
 *    money (cashback). Monthly tiers for regular customers.
 *  - Live support chat between customers / drivers and GoFair staff.
 */
const crypto = require('crypto');
const { pool } = require('./db');
const settings = require('./settings');

const newId = (p) => p + '_' + crypto.randomBytes(6).toString('hex');
const phoneKey = (p) => String(p || '').replace(/\D/g, '').slice(-9);

async function initCustomer() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS rider_wallets (
      phone_key  TEXT PRIMARY KEY,
      phone      TEXT NOT NULL,
      balance    NUMERIC NOT NULL DEFAULT 0,
      currency   TEXT,
      points     INT NOT NULL DEFAULT 0,
      updated_at BIGINT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS rider_wallet_tx (
      id         TEXT PRIMARY KEY,
      phone_key  TEXT NOT NULL,
      kind       TEXT NOT NULL,     -- topup | trip | split_in | reward | refund | adjust
      amount     NUMERIC NOT NULL,  -- + in, - out
      status     TEXT NOT NULL,     -- pending | done | failed
      method     TEXT,
      provider_ref TEXT,
      note       TEXT,
      ts         BIGINT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS rider_wallet_tx_phone ON rider_wallet_tx (phone_key, ts DESC);
    CREATE TABLE IF NOT EXISTS split_requests (
      id             TEXT PRIMARY KEY,
      thread_id      TEXT,
      requester_phone TEXT NOT NULL,
      requester_name TEXT,
      friend_phone   TEXT NOT NULL,
      friend_name    TEXT,
      amount         NUMERIC NOT NULL,
      currency       TEXT,
      country        TEXT,
      trip_label     TEXT,
      status         TEXT NOT NULL DEFAULT 'pending', -- pending | paying | paid | failed | cancelled
      method         TEXT,
      provider_ref   TEXT,
      created_at     BIGINT NOT NULL,
      paid_at        BIGINT
    );
    CREATE TABLE IF NOT EXISTS support_messages (
      id        TEXT PRIMARY KEY,
      conv_id   TEXT NOT NULL,       -- 'r:<phoneKey>' or 'd:<driverId>'
      who       TEXT NOT NULL,       -- user | agent | bot
      name      TEXT,
      text      TEXT NOT NULL,
      ts        BIGINT NOT NULL,
      seen      BOOLEAN NOT NULL DEFAULT FALSE
    );
    CREATE INDEX IF NOT EXISTS support_messages_conv ON support_messages (conv_id, ts);
    CREATE TABLE IF NOT EXISTS support_convs (
      conv_id    TEXT PRIMARY KEY,
      name       TEXT,
      phone      TEXT,
      role       TEXT,
      country    TEXT,
      status     TEXT NOT NULL DEFAULT 'open', -- open | closed
      last_ts    BIGINT NOT NULL,
      unread     INT NOT NULL DEFAULT 0
    );
  `);
}

// ---------------- Wallet ----------------
async function wallet(phone) {
  const key = phoneKey(phone);
  const { rows } = await pool.query('SELECT * FROM rider_wallets WHERE phone_key = $1', [key]);
  const w = rows[0];
  const { rows: tx } = await pool.query("SELECT kind, amount, status, method, note, ts FROM rider_wallet_tx WHERE phone_key = $1 AND status <> 'failed' ORDER BY ts DESC LIMIT 20", [key]);
  return { balance: w ? Number(w.balance) : 0, currency: w?.currency || null, points: w ? w.points : 0,
    history: tx.map(t => ({ kind: t.kind, amount: Number(t.amount), status: t.status, method: t.method, note: t.note, at: Number(t.ts) })) };
}
async function ensure(client, phone, currency) {
  await client.query(`INSERT INTO rider_wallets (phone_key, phone, currency, updated_at) VALUES ($1,$2,$3,$4) ON CONFLICT (phone_key) DO NOTHING`,
    [phoneKey(phone), String(phone).slice(0, 20), currency || null, Date.now()]);
}
// Adds (or removes, if negative) money in one transaction. Refuses to go below zero.
async function move(phone, amount, kind, { currency, method, note, ref } = {}) {
  const key = phoneKey(phone);
  if (key.length < 9) return { error: 'Add your phone number first.' };
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await ensure(client, phone, currency);
    const { rows } = await client.query('SELECT balance FROM rider_wallets WHERE phone_key = $1 FOR UPDATE', [key]);
    const bal = Number(rows[0].balance);
    if (bal + Number(amount) < -0.001) { await client.query('ROLLBACK'); return { error: 'Not enough money in your GoFair wallet.', balance: bal }; }
    await client.query('UPDATE rider_wallets SET balance = balance + $2, currency = COALESCE(currency, $3), updated_at = $4 WHERE phone_key = $1', [key, amount, currency || null, Date.now()]);
    await client.query('INSERT INTO rider_wallet_tx (id, phone_key, kind, amount, status, method, provider_ref, note, ts) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
      [newId('rwt'), key, kind, amount, 'done', method || null, ref || null, note || null, Date.now()]);
    await client.query('COMMIT');
    return { ok: true, balance: Math.round((bal + Number(amount)) * 100) / 100 };
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}
async function startTopup(phone, amount, method, ref, currency) {
  const id = newId('rwt');
  const client = await pool.connect();
  try {
    await ensure(client, phone, currency);
    await client.query('INSERT INTO rider_wallet_tx (id, phone_key, kind, amount, status, method, provider_ref, note, ts) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
      [id, phoneKey(phone), 'topup', amount, 'pending', method, ref || null, 'Wallet top-up', Date.now()]);
  } finally { client.release(); }
  return id;
}
async function setTopupRef(id, ref) { await pool.query('UPDATE rider_wallet_tx SET provider_ref = $2 WHERE id = $1', [id, ref]); }
async function getTx(id) { const { rows } = await pool.query('SELECT * FROM rider_wallet_tx WHERE id = $1', [id]); return rows[0] || null; }
async function finishTopup(id, ok) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query("SELECT * FROM rider_wallet_tx WHERE id = $1 AND status = 'pending' FOR UPDATE", [id]);
    const t = rows[0];
    if (!t) { await client.query('ROLLBACK'); return null; }
    await client.query('UPDATE rider_wallet_tx SET status = $2 WHERE id = $1', [id, ok ? 'done' : 'failed']);
    if (ok) await client.query('UPDATE rider_wallets SET balance = balance + $2, updated_at = $3 WHERE phone_key = $1', [t.phone_key, t.amount, Date.now()]);
    await client.query('COMMIT');
    return { ok, amount: Number(t.amount) };
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}

// ---------------- Split fare ----------------
async function createSplits({ threadId, requesterPhone, requesterName, friends, total, currency, country, tripLabel }) {
  const list = (Array.isArray(friends) ? friends : []).filter(f => f && phoneKey(f.phone).length >= 9).slice(0, 4);
  if (!list.length) return { error: 'Add at least one friend\'s phone number.' };
  const share = Math.round((Number(total) / (list.length + 1)) * 100) / 100;
  if (!(share > 0)) return { error: 'Nothing to split.' };
  const out = [];
  for (const f of list) {
    const id = newId('spl');
    await pool.query(`INSERT INTO split_requests (id, thread_id, requester_phone, requester_name, friend_phone, friend_name, amount, currency, country, trip_label, created_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [id, threadId || null, requesterPhone, requesterName || null, String(f.phone).slice(0, 20), String(f.name || '').slice(0, 60) || null, share, currency, country, String(tripLabel || '').slice(0, 120), Date.now()]);
    out.push({ id, phone: f.phone, name: f.name, amount: share });
  }
  return { ok: true, share, splits: out };
}
async function getSplit(id) { const { rows } = await pool.query('SELECT * FROM split_requests WHERE id = $1', [id]); return rows[0] || null; }
async function updateSplit(id, fields) {
  const keys = Object.keys(fields);
  await pool.query(`UPDATE split_requests SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')} WHERE id = $1`, [id, ...keys.map(k => fields[k])]);
}
async function splitsFor(threadId, requesterPhone) {
  const { rows } = await pool.query('SELECT id, friend_phone, friend_name, amount, currency, status FROM split_requests WHERE thread_id = $1 AND requester_phone = $2 ORDER BY created_at', [threadId, requesterPhone]);
  return rows.map(r => ({ id: r.id, phone: r.friend_phone, name: r.friend_name, amount: Number(r.amount), currency: r.currency, status: r.status }));
}

// ---------------- Points ----------------
// Points are earned per this much money spent; 100 points = cashbackPct % of what earned them.
const POINT_UNIT = { UGX: 1000, ZMW: 5, MWK: 500, BWP: 5, USD: 0.25, RWF: 300, KES: 30, SSP: 300, TZS: 1000, NGN: 500, GHS: 5, MZN: 25, NAD: 5 };
const TIERS = [{ name: 'Gold', trips: 40, bonus: 2 }, { name: 'Silver', trips: 20, bonus: 1.5 }, { name: 'Bronze', trips: 0, bonus: 1 }];
async function pointsConfig() { return { enabled: true, cashbackPct: 3, ...((await settings.getSetting('pointsConfig')) || {}) }; }
async function savePointsConfig(b) {
  const cfg = { enabled: b.enabled !== false, cashbackPct: Math.min(20, Math.max(0, Number(b.cashbackPct) || 0)) };
  await settings.setSetting('pointsConfig', cfg); return { ok: true, config: cfg };
}
async function tierFor(phone) {
  const { rows } = await pool.query("SELECT COUNT(*)::int n FROM trips WHERE rider_phone = $1 AND status = 'completed' AND ended_at > $2", [phone, Date.now() - 30 * 86400000]);
  const n = rows[0].n;
  const t = TIERS.find(x => n >= x.trips);
  const next = TIERS.slice().reverse().find(x => x.trips > n);
  return { tier: t.name, bonus: t.bonus, trips30: n, next: next ? { name: next.name, tripsNeeded: next.trips - n } : null };
}
async function earnPoints(phone, fare, currency) {
  const cfg = await pointsConfig();
  if (!cfg.enabled || !phone || /^guest/.test(phone) || phoneKey(phone).length < 9) return null;
  const unit = POINT_UNIT[currency] || 1;
  const tier = await tierFor(phone);
  const pts = Math.floor((Number(fare) || 0) / unit * tier.bonus);
  if (pts <= 0) return null;
  const client = await pool.connect();
  try { await ensure(client, phone, currency); await client.query('UPDATE rider_wallets SET points = points + $2, updated_at = $3 WHERE phone_key = $1', [phoneKey(phone), pts, Date.now()]); }
  finally { client.release(); }
  return { points: pts, tier: tier.tier };
}
async function redeemPoints(phone, currency) {
  const cfg = await pointsConfig();
  if (!cfg.enabled) return { error: 'Rewards are paused.' };
  const w = await wallet(phone);
  const blocks = Math.floor(w.points / 100);
  if (!blocks) return { error: 'You need at least 100 points.' };
  const unit = POINT_UNIT[currency] || 1;
  const value = Math.round(blocks * 100 * unit * cfg.cashbackPct) / 100; // 100 points ≈ cashbackPct% of 100 units spent
  await pool.query('UPDATE rider_wallets SET points = points - $2 WHERE phone_key = $1', [phoneKey(phone), blocks * 100]);
  const r = await move(phone, value, 'reward', { currency, note: `${blocks * 100} GoFair Points` });
  return { ok: true, value, pointsUsed: blocks * 100, balance: r.balance };
}
async function rewardsView(phone, currency) {
  const cfg = await pointsConfig();
  const w = await wallet(phone);
  const tier = await tierFor(phone);
  const unit = POINT_UNIT[currency] || 1;
  return { enabled: cfg.enabled, points: w.points, worth: Math.round(Math.floor(w.points / 100) * 100 * unit * cfg.cashbackPct) / 100,
    cashbackPct: cfg.cashbackPct, perPointSpend: unit, ...tier };
}

// ---------------- Support chat ----------------
async function addMessage({ convId, who, name, text, phone, role, country }) {
  text = String(text || '').trim().slice(0, 1000);
  if (!text) return null;
  const now = Date.now();
  const m = { id: newId('msg'), convId, who, name: name || null, text, ts: now };
  await pool.query('INSERT INTO support_messages (id, conv_id, who, name, text, ts) VALUES ($1,$2,$3,$4,$5,$6)', [m.id, convId, who, m.name, text, now]);
  await pool.query(`INSERT INTO support_convs (conv_id, name, phone, role, country, status, last_ts, unread) VALUES ($1,$2,$3,$4,$5,'open',$6,$7)
    ON CONFLICT (conv_id) DO UPDATE SET last_ts = $6, status = 'open', unread = CASE WHEN $7 = 1 THEN support_convs.unread + 1 ELSE 0 END,
      name = COALESCE($2, support_convs.name), phone = COALESCE($3, support_convs.phone), role = COALESCE($4, support_convs.role), country = COALESCE($5, support_convs.country)`,
    [convId, who === 'user' ? name : null, who === 'user' ? phone || null : null, who === 'user' ? role : null, who === 'user' ? country || null : null, now, who === 'user' ? 1 : 0]);
  return m;
}
async function messages(convId) {
  const { rows } = await pool.query('SELECT id, conv_id, who, name, text, ts FROM support_messages WHERE conv_id = $1 ORDER BY ts DESC LIMIT 100', [convId]);
  return rows.reverse().map(r => ({ id: r.id, convId: r.conv_id, who: r.who, name: r.name, text: r.text, ts: Number(r.ts) }));
}
async function conversations(status) {
  const { rows } = await pool.query(`SELECT c.*, (SELECT text FROM support_messages m WHERE m.conv_id = c.conv_id ORDER BY ts DESC LIMIT 1) AS last_text
    FROM support_convs c ${status === 'all' ? '' : "WHERE c.status = 'open'"} ORDER BY c.unread DESC, c.last_ts DESC LIMIT 100`);
  return rows.map(r => ({ convId: r.conv_id, name: r.name, phone: r.phone, role: r.role, country: r.country, status: r.status, lastTs: Number(r.last_ts), unread: r.unread, lastText: r.last_text }));
}
async function setConvStatus(convId, status) { await pool.query('UPDATE support_convs SET status = $2, unread = 0 WHERE conv_id = $1', [convId, status]); return { ok: true }; }
async function markSeen(convId) { await pool.query('UPDATE support_convs SET unread = 0 WHERE conv_id = $1', [convId]); }

module.exports = {
  initCustomer, phoneKey, wallet, move, startTopup, setTopupRef, getTx, finishTopup,
  createSplits, getSplit, updateSplit, splitsFor,
  pointsConfig, savePointsConfig, earnPoints, redeemPoints, rewardsView, tierFor,
  addMessage, messages, conversations, setConvStatus, markSeen
};
