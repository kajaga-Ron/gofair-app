/**
 * SMS through Africa's Talking — one account covers Uganda, Kenya, Rwanda,
 * Malawi, Zambia and other African networks.
 *
 * Used for messages that must reach someone whose GoFair app is closed:
 * trusted contacts when a trip starts, and safety alerts (ride stopped,
 * ride off its route, "I need help").
 *
 * Env vars:
 *   AT_USERNAME   your Africa's Talking app username ('sandbox' for testing)
 *   AT_API_KEY    the API key for that app
 *   AT_SENDER_ID  optional approved sender name, e.g. GOFAIR (needs approval per country)
 *
 * Without AT_USERNAME/AT_API_KEY, messages are only logged (simulation mode)
 * and the app falls back to one-tap WhatsApp/SMS sharing from the phone.
 */
const payments = require('./payments');

const SMS_ENABLED = !!(process.env.AT_USERNAME && process.env.AT_API_KEY);
const AT_URL = process.env.AT_USERNAME === 'sandbox'
  ? 'https://api.sandbox.africastalking.com/version1/messaging'
  : 'https://api.africastalking.com/version1/messaging';

if (!SMS_ENABLED) console.warn("⚠ Africa's Talking credentials not set — SMS runs in SIMULATION MODE (messages are only logged).");

function toInternational(phone, country) {
  if (!phone) return null;
  const raw = String(phone).trim();
  const digits = payments.normalizeMsisdn(raw.startsWith('+') ? raw.slice(1) : raw, country);
  return digits.length >= 9 ? '+' + digits : null;
}

// Sends one message to up to 5 numbers. Never throws — safety flows must
// carry on even if SMS fails.
async function sendSms(numbers, message, country) {
  const to = [...new Set((numbers || []).map(n => toInternational(n, country)).filter(Boolean))].slice(0, 5);
  if (!to.length || !message) return { sent: 0, simulated: !SMS_ENABLED };
  if (!SMS_ENABLED) {
    console.log(`[SMS simulation] to ${to.join(', ')}: ${message}`);
    return { sent: 0, simulated: true };
  }
  try {
    const body = new URLSearchParams({ username: process.env.AT_USERNAME, to: to.join(','), message: message.slice(0, 459) });
    if (process.env.AT_SENDER_ID) body.set('from', process.env.AT_SENDER_ID);
    const res = await fetch(AT_URL, {
      method: 'POST',
      headers: { apiKey: process.env.AT_API_KEY, Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      signal: AbortSignal.timeout(15000)
    });
    const data = await res.json().catch(() => ({}));
    const recipients = data?.SMSMessageData?.Recipients || [];
    const sent = recipients.filter(r => /success/i.test(r.status)).length;
    if (!res.ok || !sent) console.warn('SMS not delivered', res.status, JSON.stringify(data).slice(0, 300));
    return { sent, simulated: false };
  } catch (e) {
    console.warn('SMS failed', e.message);
    return { sent: 0, simulated: false, error: e.message };
  }
}

module.exports = { SMS_ENABLED, sendSms, toInternational };
