/**
 * Phone verification with a one-time SMS code, for customers.
 *
 * Switches on automatically once Africa's Talking SMS is configured
 * (AT_USERNAME / AT_API_KEY). Until then, customers carry on without
 * codes, exactly as before. Set REQUIRE_PHONE_VERIFICATION=false to keep
 * it off even with SMS configured.
 */
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { pool } = require('./db');
const sms = require('./sms');

const JWT_SECRET = process.env.JWT_SECRET || 'dev-only-secret-change-this';
const CODE_TTL_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 5;

function verificationRequired() {
  return sms.SMS_ENABLED && process.env.REQUIRE_PHONE_VERIFICATION !== 'false';
}

async function initAuth() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS otp_codes (
      phone      TEXT PRIMARY KEY,
      code_hash  TEXT NOT NULL,
      expires_at BIGINT NOT NULL,
      attempts   INT NOT NULL DEFAULT 0,
      sent_count INT NOT NULL DEFAULT 1,
      window_start BIGINT NOT NULL
    );
    ALTER TABLE riders ADD COLUMN IF NOT EXISTS phone_verified_at BIGINT;
  `);
}

// Stores phone numbers in one shape so "0772…" and "+256772…" are the same person.
function canonicalPhone(phone, country) {
  return sms.toInternational(phone, country) || String(phone || '').trim();
}

const hash = (phone, code) => crypto.createHash('sha256').update(`${phone}:${code}:${JWT_SECRET}`).digest('hex');

async function requestCode(phone, country) {
  if (!verificationRequired()) return { required: false };
  const p = canonicalPhone(phone, country);
  if (!/^\+\d{9,15}$/.test(p)) return { error: 'Enter a valid phone number.' };
  const now = Date.now();
  const { rows } = await pool.query('SELECT * FROM otp_codes WHERE phone = $1', [p]);
  const prev = rows[0];
  if (prev && now - Number(prev.window_start) < 3600000 && prev.sent_count >= 5) return { error: 'Too many codes requested. Try again in an hour.' };
  if (prev && now - (Number(prev.expires_at) - CODE_TTL_MS) < 30000) return { error: 'Please wait 30 seconds before asking for another code.' };
  const code = String(crypto.randomInt(100000, 1000000));
  const inWindow = prev && now - Number(prev.window_start) < 3600000;
  await pool.query(
    `INSERT INTO otp_codes (phone, code_hash, expires_at, attempts, sent_count, window_start) VALUES ($1,$2,$3,0,1,$4)
     ON CONFLICT (phone) DO UPDATE SET code_hash = $2, expires_at = $3, attempts = 0,
       sent_count = $5, window_start = $6`,
    [p, hash(p, code), now + CODE_TTL_MS, now, inWindow ? prev.sent_count + 1 : 1, inWindow ? prev.window_start : now]);
  const r = await sms.sendSms([p], `Your GoFair code is ${code}. It expires in 10 minutes. Don't share it with anyone.`, country);
  if (!r.sent) return { error: 'Could not send the SMS. Check the number and try again.' };
  return { required: true, sent: true };
}

async function verifyCode(phone, code, country) {
  const p = canonicalPhone(phone, country);
  const { rows } = await pool.query('SELECT * FROM otp_codes WHERE phone = $1', [p]);
  const row = rows[0];
  if (!row || Date.now() > Number(row.expires_at)) return { error: 'That code has expired. Ask for a new one.' };
  if (row.attempts >= MAX_ATTEMPTS) return { error: 'Too many wrong tries. Ask for a new code.' };
  if (hash(p, String(code || '').trim()) !== row.code_hash) {
    await pool.query('UPDATE otp_codes SET attempts = attempts + 1 WHERE phone = $1', [p]);
    return { error: 'Wrong code. Check the SMS and try again.' };
  }
  await pool.query('DELETE FROM otp_codes WHERE phone = $1', [p]);
  return { token: jwt.sign({ kind: 'rider', phone: String(phone).trim(), canon: p }, JWT_SECRET, { expiresIn: '365d' }) };
}

// Returns the phone a rider token proves, or null.
function verifyRiderToken(token) {
  if (!token) return null;
  try {
    const d = jwt.verify(token, JWT_SECRET);
    return d.kind === 'rider' ? d : null;
  } catch (e) { return null; }
}

module.exports = { initAuth, verificationRequired, requestCode, verifyCode, verifyRiderToken, canonicalPhone };
