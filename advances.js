/**
 * Driver cash advances (like inDrive.money / Bolt Drive loans).
 *
 * A driver with a steady record can ask for an advance against future
 * earnings. An admin approves it and it is paid to the driver's mobile
 * money. It is repaid automatically: a share of every completed trip's
 * fare is taken from the driver's GoFair wallet until it's cleared.
 *
 * IMPORTANT: lending money is regulated (in Uganda, for example, under the
 * Tier 4 Microfinance Institutions and Money Lenders Act). This stays OFF
 * until an admin turns it on — do that only once GoFair (or a licensed
 * partner lender named here) is allowed to lend in that country.
 */
const crypto = require('crypto');
const { pool } = require('./db');
const settings = require('./settings');

const newId = (p) => p + '_' + crypto.randomBytes(6).toString('hex');
const DEFAULTS = { enabled: false, lender: 'GoFair', feePct: 5, maxPctOfEarnings: 30, repayPctPerTrip: 20, minTrips30d: 20, minScore: 70, minDaysActive: 30, maxAmount: {} };

async function initAdvances() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS driver_advances (
      id           TEXT PRIMARY KEY,
      driver_id    TEXT NOT NULL,
      amount       NUMERIC NOT NULL,
      fee          NUMERIC NOT NULL,
      balance      NUMERIC NOT NULL,
      currency     TEXT,
      lender       TEXT,
      status       TEXT NOT NULL, -- requested | active | repaid | declined
      note         TEXT,
      payout_ref   TEXT,
      requested_at BIGINT NOT NULL,
      decided_at   BIGINT,
      repaid_at    BIGINT
    );
    CREATE INDEX IF NOT EXISTS driver_advances_driver ON driver_advances (driver_id, status);
    CREATE TABLE IF NOT EXISTS advance_repayments (
      id         TEXT PRIMARY KEY,
      advance_id TEXT NOT NULL,
      amount     NUMERIC NOT NULL,
      thread_id  TEXT,
      ts         BIGINT NOT NULL
    );
  `);
}

async function getConfig() { return { ...DEFAULTS, ...((await settings.getSetting('advancesConfig')) || {}) }; }
async function saveConfig(b) {
  const cur = await getConfig();
  const num = (v, d) => (v === '' || v == null || isNaN(Number(v))) ? d : Number(v);
  const cfg = { enabled: !!b.enabled, lender: String(b.lender || cur.lender).slice(0, 80), feePct: num(b.feePct, cur.feePct), maxPctOfEarnings: num(b.maxPctOfEarnings, cur.maxPctOfEarnings),
    repayPctPerTrip: Math.min(50, Math.max(5, num(b.repayPctPerTrip, cur.repayPctPerTrip))), minTrips30d: num(b.minTrips30d, cur.minTrips30d), minScore: num(b.minScore, cur.minScore),
    minDaysActive: num(b.minDaysActive, cur.minDaysActive), maxAmount: typeof b.maxAmount === 'object' && b.maxAmount ? b.maxAmount : cur.maxAmount };
  await settings.setSetting('advancesConfig', cfg);
  return { ok: true, config: cfg };
}

async function activeAdvance(driverId) {
  const { rows } = await pool.query("SELECT * FROM driver_advances WHERE driver_id = $1 AND status IN ('requested','active') ORDER BY requested_at DESC LIMIT 1", [driverId]);
  return rows[0] || null;
}
const view = (a) => a && ({ id: a.id, amount: Number(a.amount), fee: Number(a.fee), balance: Number(a.balance), currency: a.currency, lender: a.lender, status: a.status,
  note: a.note, requestedAt: Number(a.requested_at), decidedAt: a.decided_at ? Number(a.decided_at) : null });

// What the driver may borrow now, and why not if they can't.
async function offerFor(driver, scoreFn) {
  const cfg = await getConfig();
  if (!cfg.enabled) return { enabled: false };
  const cur = await activeAdvance(driver.id);
  const since = Date.now() - 30 * 86400000;
  const { rows } = await pool.query("SELECT COUNT(*)::int n, COALESCE(SUM(final_price),0) s FROM trips WHERE driver_id = $1 AND status = 'completed' AND ended_at > $2", [driver.id, since]);
  const trips30 = rows[0].n, earned30 = Number(rows[0].s);
  const score = scoreFn ? (await scoreFn(driver.id)).score : 100;
  const daysActive = driver.reviewedAt ? (Date.now() - driver.reviewedAt) / 86400000 : 0;
  const reasons = [];
  if (driver.status !== 'approved') reasons.push('Your account must be approved.');
  if (daysActive < cfg.minDaysActive) reasons.push(`Drive with GoFair for at least ${cfg.minDaysActive} days (you have ${Math.floor(daysActive)}).`);
  if (trips30 < cfg.minTrips30d) reasons.push(`Complete at least ${cfg.minTrips30d} trips in 30 days (you have ${trips30}).`);
  if (score < cfg.minScore) reasons.push(`Keep your safety score at ${cfg.minScore} or more (now ${score}).`);
  if (cur) reasons.push(cur.status === 'requested' ? 'Your request is being reviewed.' : 'Repay your current advance first.');
  const capCountry = Number(cfg.maxAmount?.[driver.country]) || Infinity;
  const limit = Math.floor(Math.min(capCountry, earned30 * cfg.maxPctOfEarnings / 100));
  return { enabled: true, lender: cfg.lender, feePct: cfg.feePct, repayPctPerTrip: cfg.repayPctPerTrip, eligible: !reasons.length && limit > 0,
    reasons, limit, trips30, earned30, score, current: view(cur) };
}

async function request(driver, amount, currency, scoreFn) {
  const offer = await offerFor(driver, scoreFn);
  if (!offer.enabled) return { error: 'Cash advances are not available yet.' };
  if (!offer.eligible) return { error: offer.reasons[0] || 'Not eligible yet.' };
  amount = Math.floor(Number(amount));
  if (!(amount > 0) || amount > offer.limit) return { error: `Choose an amount up to ${offer.limit.toLocaleString()}.` };
  const fee = Math.round(amount * offer.feePct) / 100;
  const id = newId('adv');
  await pool.query(`INSERT INTO driver_advances (id, driver_id, amount, fee, balance, currency, lender, status, requested_at) VALUES ($1,$2,$3,$4,$5,$6,$7,'requested',$8)`,
    [id, driver.id, amount, fee, amount + fee, currency, offer.lender, Date.now()]);
  return { ok: true, id, amount, fee, toRepay: amount + fee };
}

async function listForAdmin(status) {
  const { rows } = await pool.query(`SELECT a.*, d.full_name, d.phone, d.country FROM driver_advances a JOIN drivers d ON d.id = a.driver_id
    ${status && status !== 'all' ? 'WHERE a.status = $1' : ''} ORDER BY a.requested_at DESC LIMIT 200`, status && status !== 'all' ? [status] : []);
  return rows.map(r => ({ ...view(r), driverId: r.driver_id, fullName: r.full_name, phone: r.phone, country: r.country }));
}

async function decide(id, approve, note) {
  const { rows } = await pool.query("UPDATE driver_advances SET status = $2, note = $3, decided_at = $4 WHERE id = $1 AND status = 'requested' RETURNING *",
    [id, approve ? 'active' : 'declined', note || null, Date.now()]);
  return rows[0] ? { ok: true, advance: rows[0] } : { error: 'Not found or already decided.' };
}
async function setPayoutRef(id, ref) { await pool.query('UPDATE driver_advances SET payout_ref = $2 WHERE id = $1', [id, ref]); }

// Called after each completed trip: take repayPctPerTrip % of the fare from the wallet.
async function collect(driverId, fare, threadId) {
  const a = await activeAdvance(driverId);
  if (!a || a.status !== 'active') return null;
  const cfg = await getConfig();
  const take = Math.min(Number(a.balance), Math.round((Number(fare) || 0) * cfg.repayPctPerTrip) / 100);
  if (!(take > 0)) return null;
  const amt = Math.max(1, Math.round(take));
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`INSERT INTO ledger_entries (id, driver_id, type, provider, amount, status, note, ts) VALUES ($1,$2,'advance_repay','advance',$3,'applied',$4,$5)`,
      [newId('led'), driverId, -amt, `Cash advance repayment (${cfg.repayPctPerTrip}% of trip)`, Date.now()]);
    await client.query('UPDATE drivers SET wallet_balance = wallet_balance - $1 WHERE id = $2', [amt, driverId]);
    await client.query('INSERT INTO advance_repayments (id, advance_id, amount, thread_id, ts) VALUES ($1,$2,$3,$4,$5)', [newId('arp'), a.id, amt, threadId || null, Date.now()]);
    const left = Math.max(0, Number(a.balance) - amt);
    await client.query(`UPDATE driver_advances SET balance = $2, status = $3, repaid_at = $4 WHERE id = $1`, [a.id, left, left <= 0 ? 'repaid' : 'active', left <= 0 ? Date.now() : null]);
    await client.query('COMMIT');
    return { repaid: amt, balance: left, cleared: left <= 0 };
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}

module.exports = { initAdvances, getConfig, saveConfig, offerFor, request, listForAdmin, decide, setPayoutRef, collect };
