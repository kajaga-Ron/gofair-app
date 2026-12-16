/**
 * Account deletion requests (required by Google Play for apps with
 * accounts). Anyone can ask from /delete-account.html or from the app;
 * an admin confirms it is really them (calls the number) and then removes
 * the account, and marks the request done in Admin -> Go-live checklist.
 */
const { pool } = require('./db');

async function initAccounts() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS deletion_requests (
      id          SERIAL PRIMARY KEY,
      phone       TEXT NOT NULL,
      role        TEXT NOT NULL,
      country     TEXT,
      note        TEXT,
      status      TEXT NOT NULL DEFAULT 'open',
      created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
      done_at     TIMESTAMPTZ
    )`);
}

async function requestDeletion({ phone, role, country, note }) {
  const digits = String(phone || '').replace(/[^\d+]/g, '');
  if (digits.replace(/\D/g, '').length < 9) return { error: 'Enter the phone number on your GoFair account.' };
  const r = ['rider', 'driver'].includes(role) ? role : 'rider';
  const open = await pool.query(`SELECT id FROM deletion_requests WHERE phone = $1 AND role = $2 AND status = 'open'`, [digits, r]);
  if (open.rows.length) return { ok: true, already: true };
  await pool.query(`INSERT INTO deletion_requests (phone, role, country, note) VALUES ($1, $2, $3, $4)`,
    [digits, r, country ? String(country).slice(0, 2).toUpperCase() : null, note ? String(note).slice(0, 300) : null]);
  return { ok: true };
}

async function list(status = 'open') {
  const r = await pool.query(`SELECT id, phone, role, country, note, status, created_at AS "createdAt", done_at AS "doneAt"
    FROM deletion_requests WHERE ($1 = 'all' OR status = $1) ORDER BY created_at DESC LIMIT 200`, [status]);
  return r.rows;
}

async function markDone(id) {
  await pool.query(`UPDATE deletion_requests SET status = 'done', done_at = now() WHERE id = $1`, [Number(id)]);
}

module.exports = { initAccounts, requestDeletion, list, markDone };
