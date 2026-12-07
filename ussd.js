/**
 * Booking without a smartphone: USSD (e.g. *384*123#) and plain SMS,
 * through Africa's Talking.
 *
 * USSD menu:
 *   1 Boda  2 Car  3 My ride  4 Cancel my ride
 *   → pickup (typed) → destination (typed) → fare (or 0 for the suggested one) → confirm
 * SMS: "BODA Wandegeya stage TO Ntinda 5000" (or CAR ...), "STATUS", "CANCEL".
 *
 * Phone bookings are fixed-fare (the customer can't answer counter-offers
 * on a basic phone). The customer gets the driver's name, phone, plate and
 * trip code by SMS, and the driver sees the customer's number to call them.
 *
 * Africa's Talking setup: USSD callback URL  https://<site>/ussd
 *                         SMS inbound URL     https://<site>/sms/inbound
 */
const express = require('express');

const sessions = new Map(); // sessionId -> { places }
setInterval(() => { const cut = Date.now() - 600000; for (const [k, v] of sessions) if (v.at < cut) sessions.delete(k); }, 120000);

function register(app, deps) {
  const { config, geocode, createPhoneRequest, phoneTripStatus, cancelPhoneRequest, suggestFare, sendSms } = deps;
  const form = express.urlencoded({ extended: false });

  const countryFromPhone = (phone) => {
    const p = String(phone || '').replace(/\D/g, '');
    const map = { '256': 'UG', '260': 'ZM', '265': 'MW', '267': 'BW', '263': 'ZW', '250': 'RW', '254': 'KE', '211': 'SS', '255': 'TZ', '234': 'NG', '233': 'GH', '258': 'MZ', '264': 'NA' };
    for (const [code, c] of Object.entries(map)) if (p.startsWith(code)) return c;
    return config.DEFAULT_COUNTRY;
  };
  const cur = (c) => config.getCountry(c).currency;

  app.post('/ussd', form, async (req, res) => {
    const { sessionId, phoneNumber, text = '' } = req.body || {};
    const reply = (s) => res.set('Content-Type', 'text/plain').send(s);
    const country = countryFromPhone(phoneNumber);
    const parts = String(text).split('*').map(s => s.trim());
    const s = sessions.get(sessionId) || { at: Date.now() };
    sessions.set(sessionId, s); s.at = Date.now();
    try {
      if (!text) return reply('CON Welcome to GoFair - you name the price\n1. Book a boda\n2. Book a car\n3. My ride\n4. Cancel my ride');
      if (parts[0] === '3') return reply('END ' + await phoneTripStatus(phoneNumber));
      if (parts[0] === '4') return reply('END ' + await cancelPhoneRequest(phoneNumber));
      if (!['1', '2'].includes(parts[0])) return reply('END Please choose 1, 2, 3 or 4.');
      const vehicleType = parts[0] === '1' ? 'motorcycle' : 'car';
      if (parts.length === 1) return reply('CON Where are you? Type a place or landmark\n(e.g. Wandegeya stage)');
      if (parts.length === 2) return reply('CON Where are you going?');
      if (parts.length === 3) {
        const [p, d] = await Promise.all([geocode(parts[1], country), geocode(parts[2], country)]);
        s.p = p; s.d = d;
        s.fare = await suggestFare(country, vehicleType, p, d);
        return reply(`CON Your fare offer in ${cur(country)}?\nSuggested: ${s.fare.toLocaleString()}\nType an amount, or 0 for ${s.fare.toLocaleString()}`);
      }
      if (parts.length === 4) {
        const offer = Number(parts[3].replace(/[^\d.]/g, '')) || s.fare;
        s.offer = offer;
        return reply(`CON ${vehicleType === 'car' ? 'Car' : 'Boda'}: ${parts[1]} to ${parts[2]}\nFare: ${cur(country)} ${offer.toLocaleString()} (pay the driver)\n1. Confirm\n2. Cancel`);
      }
      if (parts.length === 5) {
        if (parts[4] !== '1') return reply('END Cancelled. Dial again any time.');
        if (!s.p) { s.p = await geocode(parts[1], country); s.d = await geocode(parts[2], country); }
        const r = await createPhoneRequest({ phone: phoneNumber, country, vehicleType, pickupName: parts[1], dropName: parts[2], pickup: s.p, drop: s.d, fare: s.offer || s.fare, via: 'ussd' });
        sessions.delete(sessionId);
        return reply(r.error ? 'END ' + r.error : 'END Request sent to nearby drivers. You will get an SMS with the driver details when one accepts.');
      }
      return reply('END Something went wrong. Please dial again.');
    } catch (e) {
      console.warn('ussd', e.message);
      return reply('END Sorry, GoFair is busy. Please try again.');
    }
  });

  // Inbound SMS (Africa's Talking posts: from, to, text)
  app.post('/sms/inbound', form, async (req, res) => {
    res.status(200).end();
    const from = req.body?.from; const text = String(req.body?.text || '').trim();
    if (!from || !text) return;
    const country = countryFromPhone(from);
    const upper = text.toUpperCase();
    try {
      if (/^STATUS\b/.test(upper)) return sendSms([from], 'GoFair: ' + await phoneTripStatus(from), country);
      if (/^CANCEL\b/.test(upper)) return sendSms([from], 'GoFair: ' + await cancelPhoneRequest(from), country);
      const m = /^(BODA|CAR|RIDE)\s+(.+?)\s+TO\s+(.+?)(?:\s+(\d[\d,.]*))?\s*$/i.exec(text);
      if (!m) return sendSms([from], 'GoFair: to book, send  BODA <where you are> TO <where you go> <your fare>  e.g. BODA Wandegeya stage TO Ntinda 5000. Send STATUS or CANCEL any time.', country);
      const vehicleType = m[1].toUpperCase() === 'CAR' ? 'car' : 'motorcycle';
      const [p, d] = await Promise.all([geocode(m[2], country), geocode(m[3], country)]);
      const fare = Number(String(m[4] || '').replace(/[^\d.]/g, '')) || await suggestFare(country, vehicleType, p, d);
      const r = await createPhoneRequest({ phone: from, country, vehicleType, pickupName: m[2], dropName: m[3], pickup: p, drop: d, fare, via: 'sms' });
      sendSms([from], r.error ? 'GoFair: ' + r.error : `GoFair: request sent - ${m[2]} to ${m[3]}, ${cur(country)} ${fare.toLocaleString()}. We'll text you the driver details when one accepts. Send CANCEL to cancel.`, country);
    } catch (e) { console.warn('sms inbound', e.message); }
  });
}

module.exports = { register };
