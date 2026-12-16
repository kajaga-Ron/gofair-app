/**
 * GoFair — real-time fare negotiation backend.
 *
 * One rider posts a trip with a proposed fare. Any connected driver can
 * accept it outright, or open a "negotiation thread" with a counter-offer.
 * Offers can go back and forth on that thread until either side accepts
 * or declines. When one thread is accepted, the ride is matched and every
 * other driver's thread on that request is closed automatically.
 *
 * Ride requests and negotiation threads stay in-memory (Map objects) —
 * they're short-lived by nature (minutes, not months), so losing them on
 * a restart is a minor inconvenience, not data loss. Driver accounts,
 * wallets, and documents are NOT in-memory — see db.js/drivers.js, which
 * persist to Postgres (works against a local install or Supabase).
 */

const express = require('express');
const crypto = require('crypto');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');
const { initSchema, pool } = require('./db');
const config = require('./config');
const categories = require('./categories');
const drivers = require('./drivers');
const riders = require('./riders');
const ratings = require('./ratings');
const payments = require('./payments');
const trips = require('./trips');
const shops = require('./shops');
const settings = require('./settings');
const pricecheck = require('./pricecheck');
const matching = require('./matching');

// Safety net: a failed database call inside a socket handler must not take
// the whole server (every rider and driver) down. Log it and carry on.
process.on('unhandledRejection', (err) => {
  console.error('Unhandled promise rejection (server kept running):', err && err.stack || err);
});
const roadguide = require('./roadguide');
const extras = require('./extras');
const bookings = require('./bookings');
const push = require('./push');
const selfiecheck = require('./selfiecheck');
const trust = require('./trust');
const growth = require('./growth');
const business = require('./business');
const intercity = require('./intercity');
const safetydesk = require('./safetydesk');
const insurance = require('./insurance');
const advances = require('./advances');
const food = require('./food');
const customer = require('./customer');
const passes = require('./passes');
const ussd = require('./ussd');
const auth = require('./auth');
const sms = require('./sms');
const accounts = require('./accounts');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' } // demo-friendly; tighten this to your real domain before going further
});

app.use(express.json({ limit: '15mb' })); // documents arrive as base64 images
app.use(express.static(path.join(__dirname, 'public')));

// ---------------- Driver registration & login ----------------

// No auth needed — just tells the app which countries are live and what
// currency/vehicle-type combinations to offer. Adding a country later
// means adding it to config.js, not touching this route.
app.get('/api/config/countries', (req, res) => {
  res.json({ countries: config.publicCountryList(), allCountries: config.fullCountryList(), defaultCountry: config.DEFAULT_COUNTRY });
});

app.get('/api/config/categories', (req, res) => {
  res.json({ categories: categories.publicCategoryList() });
});

// A sensible starting guess for the unit based on the item name (e.g.
// "rice" -> kg, "fabric" -> meter) — the seller can always override it,
// or pick "other" and describe the unit freely.
app.get('/api/shop/suggest-unit', (req, res) => {
  res.json({ unit: shops.suggestUnit(req.query.name) });
});

// Rider-facing: browse active listings from approved shops in a country.
app.get('/api/shop/browse', async (req, res) => {
  const country = config.isValidCountry(req.query.country) ? req.query.country : config.DEFAULT_COUNTRY;
  res.json({ listings: await shops.browseListings(country) });
});

app.get('/api/driver/shop/listings', requireDriver, async (req, res) => {
  res.json({ listings: await shops.listListingsForDriver(req.driver.id) });
});

app.post('/api/driver/shop/listings', requireDriver, async (req, res) => {
  const { name, price, unit, unitCustomText, photo, photos } = req.body || {};
  const currency = config.getCountry(req.driver.country).currency;
  const result = await shops.createListing(req.driver.id, { name, price: Number(price), unit, unitCustomText, currency, photo, photos });
  if (result.error) return res.status(400).json({ error: result.error });
  res.json({ listing: (await shops.listListingsForDriver(req.driver.id)).find(l => l.id === result.id) });
});

app.patch('/api/driver/shop/listings/:id', requireDriver, async (req, res) => {
  const ok = await shops.setListingActive(req.params.id, req.driver.id, !!req.body?.active);
  if (!ok) return res.status(404).json({ error: 'Listing not found' });
  res.json({ ok: true });
});

app.put('/api/driver/shop/listings/:id/photos', requireDriver, async (req, res) => {
  const result = await shops.setListingPhotos(req.params.id, req.driver.id, req.body?.photos);
  if (result.error) return res.status(result.error === 'Listing not found' ? 404 : 400).json({ error: result.error });
  res.json({ listing: (await shops.listListingsForDriver(req.driver.id)).find(l => l.id === req.params.id) });
});

app.delete('/api/driver/shop/listings/:id', requireDriver, async (req, res) => {
  const ok = await shops.deleteListing(req.params.id, req.driver.id);
  if (!ok) return res.status(404).json({ error: 'Listing not found' });
  res.json({ ok: true });
});

app.post('/api/driver/register', async (req, res) => {
  const { phone, password, fullName, country, serviceCategory, documentType, documentNumber, vehicleType, vehiclePlate, vehicleModel, vehicleColor, trustRefereeName, trustRefereePhone, trustRefereeType, fixedRate, additionalOfferings, documentPhoto, selfie } = req.body || {};
  if (!phone || !password || !fullName || !documentPhoto || !selfie) {
    return res.status(400).json({ error: 'Missing required fields.' });
  }
  if (!['national_id', 'driving_license'].includes(documentType) || !documentNumber) {
    return res.status(400).json({ error: 'Choose an ID type and enter its number.' });
  }
  const categoryCode = categories.isValidCategory(serviceCategory) ? serviceCategory : 'ride';
  if (!categories.isValidSubType(categoryCode, vehicleType)) {
    return res.status(400).json({ error: 'Choose a valid option for what you\'re offering.' });
  }
  // Vehicle-plate requirement is category-specific — drivers.registerOrResubmit
  // enforces this (and the trust-referee requirement) against the real
  // category definition, so server.js doesn't hardcode "always need a plate" anymore.
  try {
    const result = await drivers.registerOrResubmit({ phone, password, fullName, country, serviceCategory: categoryCode, documentType, documentNumber, vehicleType, vehiclePlate, vehicleModel, vehicleColor, trustRefereeName, trustRefereePhone, trustRefereeType, fixedRate, additionalOfferings, documentPhoto, selfie });
    if (result.error) return res.status(400).json({ error: result.error });
    if (req.body?.referralCode) await extras.attachReferral(result.driver.id, req.body.referralCode).catch(e => console.warn('referral attach failed', e.message));
    const token = drivers.signDriverToken(result.driver);
    res.json({ token, driver: drivers.publicDriverView(result.driver) });
  } catch (e) {
    console.error('register error', e);
    res.status(500).json({ error: 'Could not complete registration — please try again.' });
  }
});

app.post('/api/driver/login', async (req, res) => {
  const { phone, password } = req.body || {};
  if (!phone || !password) return res.status(400).json({ error: 'Phone and password required.' });
  const result = await drivers.login({ phone, password });
  if (result.error) return res.status(401).json({ error: result.error });
  const token = drivers.signDriverToken(result.driver);
  res.json({ token, driver: drivers.publicDriverView(result.driver) });
});

app.get('/api/driver/me', async (req, res) => {
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const driver = await drivers.verifyDriverToken(token);
  if (!driver) return res.status(401).json({ error: 'Invalid or expired session.' });
  res.json({ driver: drivers.publicDriverView(driver) });
});

// ---------------- Admin: review applications ----------------

function requireAdmin(req, res, next) {
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '') || (req.method === 'GET' && /\/(bordereau|statement)/.test(req.path) ? String(req.query.token || '') : '');
  if (!drivers.verifyAdminToken(token)) return res.status(401).json({ error: 'Admin session required.' });
  next();
}

app.post('/api/admin/login', (req, res) => {
  const { password } = req.body || {};
  if (password !== drivers.ADMIN_PASSWORD) return res.status(401).json({ error: 'Incorrect admin password.' });
  res.json({ token: drivers.signAdminToken() });
});

app.get('/api/admin/drivers', requireAdmin, async (req, res) => {
  const list = await drivers.listByStatus(req.query.status || 'pending');
  const summaries = await ratings.getRatingSummaries(list.map(d => d.id));
  res.json({ drivers: list.map(d => ({ ...d, rating: summaries[d.id] })) });
});

// Streams a driver's ID/selfie photo to the admin panel. Never publicly
// served — only reachable with a valid admin session, and only these two
// field names are accepted (no arbitrary file paths from the client).
app.get('/api/admin/drivers/:id/document/:field', requireAdmin, async (req, res) => {
  const { field } = req.params;
  if (!['document', 'selfie'].includes(field)) return res.status(400).end();
  const result = await drivers.getDocumentDiskPath(req.params.id, field);
  if (!result) return res.status(404).end();
  if (result.data) {
    const match = /^data:([^;]+);base64,(.+)$/.exec(result.data);
    if (!match) return res.status(500).end();
    res.set('Content-Type', match[1]);
    return res.send(Buffer.from(match[2], 'base64'));
  }
  res.sendFile(result.diskPath); // legacy record — old on-disk file, still supported
});

app.post('/api/admin/drivers/:id/approve', requireAdmin, async (req, res) => {
  const result = await drivers.setStatus(req.params.id, 'approved', req.body?.note);
  if (result.error) return res.status(404).json({ error: result.error });
  const d = result.driver;
  const targetSocketId = driverSocketsByDriverId.get(d.id);
  if (targetSocketId) await admitDriverIfEligible(targetSocketId, d);
  res.json({ driver: drivers.publicDriverView(d) });
});

app.post('/api/admin/drivers/:id/reject', requireAdmin, async (req, res) => {
  const result = await drivers.setStatus(req.params.id, 'rejected', req.body?.note || 'Application did not meet requirements.');
  if (result.error) return res.status(404).json({ error: result.error });
  const d = result.driver;
  const targetSocketId = driverSocketsByDriverId.get(d.id);
  if (targetSocketId) io.to(targetSocketId).emit('driver:status', { status: 'rejected', reviewNote: d.reviewNote });
  res.json({ driver: drivers.publicDriverView(d) });
});

// ---------------- Wallet: driver-side ----------------

async function requireDriver(req, res, next) {
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const driver = await drivers.verifyDriverToken(token);
  if (!driver) return res.status(401).json({ error: 'Invalid or expired session.' });
  req.driver = driver;
  next();
}

roadguide.register(app, { requireDriver });

// ---------------- Push notifications ----------------
app.get('/api/push/key', (req, res) => res.json({ publicKey: push.getPublicKey() }));
app.post('/api/push/subscribe', async (req, res) => {
  const { subscription, role, phone } = req.body || {};
  let driverId = null, riderPhone = null;
  if (role === 'driver') {
    const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const d = await drivers.verifyDriverToken(token);
    if (!d) return res.status(401).json({ error: 'Not signed in' });
    driverId = d.id;
  } else if (phone) riderPhone = String(phone).slice(0, 20);
  const ok = await push.saveSubscription(subscription, { driverId, riderPhone }).catch(() => false);
  res.json({ ok });
});
app.post('/api/push/driver-state', requireDriver, async (req, res) => {
  const { online, lat, lng } = req.body || {};
  await push.setDriverState(req.driver.id, { online, lat: Number(lat), lng: Number(lng) }).catch(() => {});
  if (Number.isFinite(Number(lat)) && Number.isFinite(Number(lng))) {
    driverLivePos.set(req.driver.id, { lat: Number(lat), lng: Number(lng), at: Date.now() });
    const sid = driverSocketsByDriverId.get(req.driver.id);
    if (sid) offerCatchUp(sid).catch(() => {});
    pool.query('UPDATE driver_sms_alerts SET lat = $2, lng = $3, updated_at = $4 WHERE driver_id = $1', [req.driver.id, Number(lat), Number(lng), Date.now()]).catch(() => {});
  }
  if (online === false) pool.query('UPDATE driver_sms_alerts SET enabled = FALSE WHERE driver_id = $1', [req.driver.id]).catch(() => {});
  res.json({ ok: true });
});

// ---------------- Phone verification (SMS code) ----------------
app.get('/api/auth/status', (req, res) => res.json({ verificationRequired: auth.verificationRequired() }));
app.post('/api/auth/otp/request', async (req, res) => {
  const r = await auth.requestCode(req.body?.phone, req.body?.country).catch(e => ({ error: 'Could not send a code right now.' }));
  res.status(r.error ? 400 : 200).json(r);
});
app.post('/api/auth/otp/verify', async (req, res) => {
  const r = await auth.verifyCode(req.body?.phone, req.body?.code, req.body?.country).catch(() => ({ error: 'Could not check the code.' }));
  if (r.token) {
    await pool.query('UPDATE riders SET phone_verified_at = $2 WHERE phone = $1', [String(req.body.phone).trim(), Date.now()]).catch(() => {});
  }
  res.status(r.error ? 400 : 200).json(r);
});

// ---------------- Driver earnings ----------------
app.get('/api/driver/earnings', requireDriver, async (req, res) => {
  const tz = config.getCountry(req.driver.country).timezone || 'Africa/Kampala';
  const startOf = (unit) => {
    const now = new Date();
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short' }).formatToParts(now).reduce((o, p) => (o[p.type] = p.value, o), {});
    const localMidnight = new Date(`${parts.year}-${parts.month}-${parts.day}T00:00:00`);
    const offsetMs = now.getTime() - new Date(now.toLocaleString('en-US', { timeZone: tz })).getTime();
    let t = localMidnight.getTime() + offsetMs;
    if (unit === 'week') { const dow = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(parts.weekday); t -= dow * 86400000; }
    if (unit === 'month') t -= (Number(parts.day) - 1) * 86400000;
    return t;
  };
  const periods = { today: startOf('day'), week: startOf('week'), month: startOf('month') };
  const out = { currency: config.getCountry(req.driver.country).currency };
  for (const [k, since] of Object.entries(periods)) {
    const { rows } = await pool.query(
      `SELECT COUNT(*)::int AS trips, COALESCE(SUM(final_price),0)::numeric AS fares, COALESCE(SUM(commission_amount),0)::numeric AS commission,
              COALESCE(SUM(tip_amount),0)::numeric AS tips
       FROM trips WHERE driver_id = $1 AND status = 'completed' AND ended_at >= $2`, [req.driver.id, since]);
    const r = rows[0];
    out[k] = { trips: r.trips, fares: Number(r.fares), commission: Number(r.commission), tips: Number(r.tips), net: Number(r.fares) - Number(r.commission) + Number(r.tips) };
  }
  res.json(out);
});

// ---------------- Demand map for providers ----------------
// Where customers are asking for this provider's service: open requests
// right now, plus pickups from the last 14 days around this time of day.
// Points are grouped into ~500 m squares so no customer's exact spot is shown.
app.get('/api/driver/demand', requireDriver, async (req, res) => {
  const d = req.driver;
  const offerings = await drivers.getAllOfferings(d).catch(() => [{ category: d.serviceCategory || 'ride' }]);
  const cats = [...new Set(offerings.map(o => o.category))];
  const cell = 0.005; // about 500 m
  const cells = new Map();
  const add = (lat, lng, w, live) => {
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
    const key = Math.floor(lat / cell) + ':' + Math.floor(lng / cell);
    const c = cells.get(key) || { lat: (Math.floor(lat / cell) + 0.5) * cell, lng: (Math.floor(lng / cell) + 0.5) * cell, weight: 0, open: 0 };
    c.weight += w; if (live) c.open += 1;
    cells.set(key, c);
  };
  for (const r of requests.values()) {
    if (r.status === 'open' && r.country === d.country && cats.includes(r.serviceCategory || 'ride') && r.pickup) { const pl = latLngOf(r.pickup); if (pl) add(pl.lat, pl.lng, 3, true); }
  }
  const since = Date.now() - 14 * 86400000;
  const { rows } = await pool.query(
    `SELECT pickup_lat, pickup_lng, created_at FROM trips
     WHERE country = $1 AND service_category = ANY($2) AND created_at >= $3 AND pickup_lat IS NOT NULL
     ORDER BY created_at DESC LIMIT 5000`, [d.country, cats, since]).catch(() => ({ rows: [] }));
  const tz = config.getCountry(d.country).timezone || 'Africa/Kampala';
  const hourFmt = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', hour12: false });
  const nowHour = localHour(d.country);
  const nearHour = rows.filter(t => { const h = parseInt(hourFmt.format(new Date(Number(t.created_at))), 10) % 24; const diff = Math.abs(h - nowHour); return Math.min(diff, 24 - diff) <= 1; });
  const useRows = nearHour.length >= 5 ? nearHour : rows;
  useRows.forEach(t => add(Number(t.pickup_lat), Number(t.pickup_lng), 1, false));
  const list = [...cells.values()].sort((a, b) => b.weight - a.weight).slice(0, 60);
  res.json({ cells: list, basis: nearHour.length >= 5 ? 'time' : 'all', openNow: list.reduce((n, c) => n + c.open, 0), trips: useRows.length });
});

// ---------------- Waiting information for riders ----------------
// How many providers are online near the pickup, and how long requests
// have recently taken to be accepted in this country and service.
app.get('/api/rider/wait-info', async (req, res) => {
  const { country, category = 'ride', vehicleType } = req.query;
  const point = { lat: Number(req.query.lat), lng: Number(req.query.lng) };
  const room = io.sockets.adapter.rooms.get(driverRoom(country, category, vehicleType || 'motorcycle'));
  const sids = room ? [...room] : [];
  let near = 0, located = 0;
  const nearKm = ((await matching.stepsFor(country, category, vehicleType || 'motorcycle')) || [5])[0];
  for (const sid of sids) {
    const did = io.sockets.sockets.get(sid)?.data?.driverId;
    const pos = did && driverLivePos.get(did);
    if (!pos || Date.now() - pos.at > 15 * 60000) continue;
    located++;
    if (Number.isFinite(point.lat) && growth.meters(pos, point) <= nearKm * 1000) near++;
  }
  const recent = matchTimes.filter(m => m.country === country && m.category === category && Date.now() - m.at < 7 * 86400000).map(m => m.minutes).sort((a, b) => a - b);
  const median = recent.length >= 3 ? recent[Math.floor(recent.length / 2)] : null;
  res.json({ online: sids.length, nearby: located ? near : null, typicalMinutes: median != null ? Math.max(1, Math.round(median)) : null, samples: recent.length });
});

// ---------------- Promo codes ----------------
app.post('/api/rider/promo/check', async (req, res) => {
  const { code, phone, country, fare } = req.body || {};
  const r = await growth.checkPromo(code, phone, country, fare != null ? Number(fare) : null).catch(() => ({ error: 'Could not check the code.' }));
  res.status(r.error ? 400 : 200).json(r);
});
app.get('/api/admin/promos', requireAdmin, async (req, res) => res.json({ promos: await growth.listPromos() }));
app.post('/api/admin/promos', requireAdmin, async (req, res) => {
  const r = await growth.savePromo(req.body || {});
  res.status(r.error ? 400 : 200).json(r);
});

// ---------------- Driver safety score ----------------
app.get('/api/driver/score', requireDriver, async (req, res) => res.json(await growth.driverScore(req.driver.id)));
app.get('/api/admin/driver-scores', requireAdmin, async (req, res) => {
  const list = await drivers.listByStatus('approved');
  const out = [];
  for (const d of list.slice(0, 300)) {
    const sc = await growth.driverScore(d.id).catch(() => null);
    if (sc) out.push({ id: d.id, fullName: d.fullName, phone: d.phone, country: d.country, serviceCategory: d.serviceCategory, vehiclePlate: d.vehiclePlate, ...sc });
  }
  out.sort((a, b) => a.score - b.score);
  res.json({ drivers: out });
});

// ---------------- Business accounts ----------------
app.get('/api/rider/business', async (req, res) => {
  const b = await business.forRider(req.query.phone, req.query.country).catch(() => null);
  res.json({ business: b });
});
app.get('/api/admin/businesses', requireAdmin, async (req, res) => res.json({ businesses: await business.listBusinesses() }));
app.post('/api/admin/businesses', requireAdmin, async (req, res) => {
  const r = await business.createBusiness(req.body || {});
  res.status(r.error ? 400 : 200).json(r);
});
app.post('/api/admin/businesses/:id/reset-code', requireAdmin, async (req, res) => res.json(await business.resetCode(req.params.id)));
app.post('/api/admin/businesses/:id/active', requireAdmin, async (req, res) => res.json(await business.setActive(req.params.id, !!req.body?.active)));
app.get('/api/admin/businesses/:id/statement', requireAdmin, async (req, res) => res.json(await business.statement(req.params.id, req.query.month)));
function requireBusiness(req, res, next) {
  const bid = business.verifyToken((req.headers.authorization || '').replace(/^Bearer\s+/i, '') || req.query.token);
  if (!bid) return res.status(401).json({ error: 'Please sign in again.' });
  req.businessId = bid; next();
}
app.post('/api/business/login', async (req, res) => {
  const r = await business.login(req.body?.accountId, req.body?.code);
  res.status(r.error ? 401 : 200).json(r);
});
app.get('/api/business/me', requireBusiness, async (req, res) => {
  const b = await business.getBusiness(req.businessId);
  if (!b) return res.status(404).json({ error: 'Not found' });
  res.json({ id: b.id, name: b.name, country: b.country, currency: config.getCountry(b.country).currency,
    monthlyLimit: b.monthly_limit != null ? Number(b.monthly_limit) : null, ...(await business.spentThisMonth(b.id)), staff: await business.listStaff(b.id) });
});
app.post('/api/business/staff', requireBusiness, async (req, res) => {
  const r = await business.addStaff(req.businessId, req.body || {});
  res.status(r.error ? 400 : 200).json(r);
});
app.delete('/api/business/staff/:phone', requireBusiness, async (req, res) => res.json(await business.removeStaff(req.businessId, req.params.phone)));
app.get('/api/business/statement', requireBusiness, async (req, res) => {
  const st = await business.statement(req.businessId, req.query.month);
  if (req.query.format !== 'csv') return res.json(st);
  const esc = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
  const lines = [['Date', 'Staff', 'Phone', 'From', 'To', 'Km', 'Driver', 'Amount', 'Currency', 'Trip ID'].join(',')]
    .concat(st.trips.map(t => [new Date(t.at).toISOString().slice(0, 16).replace('T', ' '), t.staff, t.phone, t.from, t.to, t.km, t.driver, t.amount, t.currency, t.tripId].map(esc).join(',')))
    .concat([['', '', '', '', '', '', 'TOTAL', st.total, st.currency || '', ''].map(esc).join(',')]);
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="gofair-statement-${st.month}.csv"`);
  res.send(lines.join('\n'));
});

// ---------------- Intercity trips ----------------
app.get('/api/intercity/search', async (req, res) => {
  const country = req.query.country || config.DEFAULT_COUNTRY;
  res.json({ trips: await intercity.search({ country, from: req.query.from, to: req.query.to, date: req.query.date, kind: req.query.kind }),
    popular: await intercity.popularRoutes(country).catch(() => []) });
});
app.post('/api/intercity/trips/:id/book', async (req, res) => {
  const { phone, name, seats, riderToken, country } = req.body || {};
  if (auth.verificationRequired()) {
    const proof = auth.verifyRiderToken(riderToken);
    if (!proof || auth.canonicalPhone(proof.phone, country) !== auth.canonicalPhone(phone, country)) return res.status(401).json({ needVerification: true, error: 'Verify your phone number first.' });
  }
  const r = await intercity.book(req.params.id, { phone, name, seats }).catch(() => ({ error: 'Could not book — try again.' }));
  if (r.error) return res.status(400).json(r);
  const when = new Date(r.trip.departAt).toLocaleString('en-GB', { timeZone: config.getCountry(r.trip.country).timezone, weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  push.notifyDriver(r.driverId, { title: '🚌 New intercity booking', body: `${name || 'A rider'} booked ${seats} seat(s) ${r.trip.from} → ${r.trip.to}, ${when}`, url: '/?provider=1', tag: 'ic-' + req.params.id }).catch(() => {});
  const sid = driverSocketsByDriverId.get(r.driverId);
  if (sid) io.to(sid).emit('intercity:booked', { tripId: req.params.id, name, seats });
  sms.sendSms([phone], `GoFair: ${seats} seat(s) booked ${r.trip.from} -> ${r.trip.to}, ${when}. Pay ${r.currency} ${r.total.toLocaleString()} to the driver. Meet at: ${r.trip.meetingPoint || 'see the app'}.`, r.trip.country).catch(() => {});
  res.json(r);
});
app.get('/api/intercity/bookings', async (req, res) => res.json({ bookings: await intercity.riderBookings(String(req.query.phone || '')) }));
app.post('/api/intercity/bookings/:id/cancel', async (req, res) => {
  const r = await intercity.cancelBooking(req.params.id, req.body?.phone);
  if (r.error) return res.status(400).json(r);
  push.notifyDriver(r.driverId, { title: '🚌 Booking cancelled', body: `${r.seats} seat(s) freed on ${r.route}`, url: '/?provider=1' }).catch(() => {});
  const sid = driverSocketsByDriverId.get(r.driverId);
  if (sid) io.to(sid).emit('intercity:booked', {});
  res.json(r);
});
app.post('/api/intercity/trips', requireDriver, async (req, res) => {
  if (req.driver.status !== 'approved') return res.status(403).json({ error: 'Your account must be approved first.' });
  const offers = await drivers.getAllOfferings(req.driver).catch(() => []);
  if (!offers.some(o => o.category === 'ride' && o.subType !== 'motorcycle')) return res.status(403).json({ error: 'Shared seats need a car or minibus registered on your GoFair account.' });
  const r = await intercity.postTrip(req.driver, req.body || {}, config.getCountry(req.driver.country).currency);
  res.status(r.error ? 400 : 200).json(r);
});
app.get('/api/intercity/mine', requireDriver, async (req, res) => res.json({ trips: await intercity.driverTrips(req.driver.id) }));
app.post('/api/intercity/trips/:id/:action', requireDriver, async (req, res) => {
  const action = req.params.action;
  if (!['cancel', 'depart'].includes(action)) return res.status(404).end();
  const r = await intercity.setTripStatus(req.driver.id, req.params.id, action === 'cancel' ? 'cancelled' : 'departed');
  if (r.error) return res.status(400).json(r);
  if (action === 'cancel') {
    const phones = r.passengers.map(p => p.rider_phone);
    if (phones.length) sms.sendSms(phones, `GoFair: Sorry — the driver cancelled the ${r.trip.from} -> ${r.trip.to} trip. Please book another one in the app.`, r.trip.country).catch(() => {});
    phones.forEach(ph => push.notifyRider(ph, { title: 'Intercity trip cancelled', body: `${r.trip.from} → ${r.trip.to} was cancelled by the driver.`, url: '/' }).catch(() => {}));
  } else if (r.fareTotal > 0) {
    const rate = await passes.rateFor(req.driver.id, await drivers.getEffectiveCommissionRate('ride', 'car'));
    const c = await drivers.deductCommission(req.driver.id, r.fareTotal, rate);
    r.commission = c.commission;
    await insurance.recordCoveredTrip({ t: { id: req.params.id, driverId: req.driver.id, driverName: req.driver.fullName, vehiclePlate: req.driver.vehiclePlate, riderName: `${r.passengers.length} intercity passenger(s)` },
      country: req.driver.country, fare: r.fareTotal, currency: config.getCountry(req.driver.country).currency, kind: 'intercity' }).catch(() => {});
    await advances.collect(req.driver.id, r.fareTotal, req.params.id).catch(() => {});
    await broadcastWalletUpdate(req.driver.id, c.driver).catch(() => {});
  }
  res.json(r);
});

// ---------------- SMS alerts for providers whose phone can't ring (e.g. iPhones) ----------------
// Opt-in. Only providers who are not connected right now, offer this
// service, were near the pickup recently, and weren't texted in the last
// 5 minutes. At most 15 texts per request.
async function smsAlertProviders({ country, category, subType, pickup, womenOnly, text, radiusKm, minRadiusKm = 0 }) {
  const p = latLngOf(pickup); if (!p) return;
  const { rows } = await pool.query(`SELECT a.driver_id, a.lat, a.lng, d.phone FROM driver_sms_alerts a JOIN drivers d ON d.id = a.driver_id
    WHERE ((d.service_category = $2 AND d.vehicle_type = $3) OR EXISTS (SELECT 1 FROM driver_offerings o WHERE o.driver_id = d.id AND o.category = $2 AND o.sub_type = $3))
      AND a.enabled = TRUE AND d.status = 'approved' AND d.country = $1 AND a.lat IS NOT NULL AND a.updated_at > $4 AND (a.last_sent IS NULL OR a.last_sent < $5)
      ${womenOnly ? 'AND d.women_only_verified = TRUE' : ''}`,
    [country, category, subType, Date.now() - 6 * 3600000, Date.now() - 300000]).catch(() => ({ rows: [] }));
  const radius = (radiusKm || 10) * 1000, inner = minRadiusKm * 1000;
  const pick = rows.filter(r => {
    if (driverSocketsByDriverId.get(r.driver_id)) return false;
    const m = growth.meters({ lat: r.lat, lng: r.lng }, p);
    return m <= radius && (inner <= 0 || m > inner);
  }).slice(0, 15);
  if (!pick.length) return;
  await sms.sendSms(pick.map(r => r.phone), text, country);
  await pool.query('UPDATE driver_sms_alerts SET last_sent = $2 WHERE driver_id = ANY($1)', [pick.map(r => r.driver_id), Date.now()]);
}
app.get('/api/driver/sms-alerts', requireDriver, async (req, res) => {
  const { rows } = await pool.query('SELECT enabled FROM driver_sms_alerts WHERE driver_id = $1', [req.driver.id]);
  res.json({ enabled: !!rows[0]?.enabled, smsLive: !!sms.SMS_ENABLED });
});
app.post('/api/driver/sms-alerts', requireDriver, async (req, res) => {
  const { enabled, lat, lng } = req.body || {};
  await pool.query(`INSERT INTO driver_sms_alerts (driver_id, enabled, lat, lng, updated_at) VALUES ($1,$2,$3,$4,$5)
    ON CONFLICT (driver_id) DO UPDATE SET enabled = $2, lat = COALESCE($3, driver_sms_alerts.lat), lng = COALESCE($4, driver_sms_alerts.lng), updated_at = $5`,
    [req.driver.id, !!enabled, Number.isFinite(Number(lat)) ? Number(lat) : null, Number.isFinite(Number(lng)) ? Number(lng) : null, Date.now()]);
  res.json({ ok: true, enabled: !!enabled });
});

// ---------------- Safety desk & responders ----------------
app.get('/api/admin/safety/alerts', requireAdmin, async (req, res) => res.json({ alerts: await safetydesk.listAlerts(req.query.status), open: await safetydesk.openCount() }));
app.post('/api/admin/safety/alerts/:id', requireAdmin, async (req, res) => res.json(await safetydesk.setAlertStatus(req.params.id, req.body?.status, req.body?.note)));
app.get('/api/admin/responders', requireAdmin, async (req, res) => res.json({ responders: await safetydesk.listResponders() }));
app.post('/api/admin/responders', requireAdmin, async (req, res) => { const r = await safetydesk.saveResponder(req.body || {}); res.status(r.error ? 400 : 200).json(r); });
app.delete('/api/admin/responders/:id', requireAdmin, async (req, res) => res.json(await safetydesk.deleteResponder(req.params.id)));
app.post('/api/admin/responders/:id/test', requireAdmin, async (req, res) => {
  const list = await safetydesk.listResponders();
  const rsp = list.find(x => x.id === req.params.id);
  if (!rsp) return res.status(404).json({ error: 'Not found' });
  const fake = { id: 'test_' + Date.now(), country: rsp.country, riderName: 'TEST rider', riderPhone: '0700000000', driverName: 'TEST driver', driverPhone: '0700000001', vehiclePlate: 'TEST' };
  const center = config.getCountry(rsp.country).mapCenter || [0, 0];
  const a = await safetydesk.raise({ kind: (rsp.kinds.split(',')[0] || 'sos'), t: fake, lat: center[0], lng: center[1], message: 'TEST ALERT — please ignore. Checking that GoFair alerts reach you.', trackUrl: null, sendSms: sms.sendSms });
  res.json({ ok: true, notified: a.notified });
});

// ---------------- Trip insurance ----------------
app.get('/api/insurance/cover', async (req, res) => res.json({ cover: await insurance.publicCover(req.query.country || config.DEFAULT_COUNTRY) }));
app.post('/api/insurance/claims', async (req, res) => {
  const b = req.body || {};
  if (b.role === 'driver') {
    const d = await drivers.verifyDriverToken((req.headers.authorization || '').replace(/^Bearer\s+/i, ''));
    if (!d) return res.status(401).json({ error: 'Sign in again.' });
    b.phone = d.phone; b.name = d.fullName; b.country = d.country;
  }
  const r = await insurance.fileClaim(b);
  if (r.error) return res.status(400).json(r);
  drivers.createSupportReport({ reporterRole: b.role === 'driver' ? 'driver' : 'rider', reporterPhone: b.phone, threadId: b.threadId || null,
    message: `INSURANCE CLAIM ${r.id}${b.injured ? ' (someone injured)' : ''}: ${String(b.what).slice(0, 300)}` }).catch(() => {});
  res.json(r);
});
app.get('/api/admin/insurance', requireAdmin, async (req, res) => res.json({ configs: await insurance.listConfigs() }));
app.post('/api/admin/insurance', requireAdmin, async (req, res) => { const r = await insurance.saveConfig(req.body || {}); res.status(r.error ? 400 : 200).json(r); });
app.get('/api/admin/insurance/claims', requireAdmin, async (req, res) => res.json({ claims: await insurance.listClaims(req.query.status) }));
app.post('/api/admin/insurance/claims/:id', requireAdmin, async (req, res) => res.json(await insurance.setClaimStatus(req.params.id, req.body?.status, req.body?.note)));
app.get('/api/admin/insurance/bordereau', requireAdmin, async (req, res) => {
  const b = await insurance.bordereau(req.query.country, req.query.month);
  if (req.query.format !== 'csv') return res.json(b);
  const esc = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
  const out = [['Date', 'Trip ID', 'Kind', 'Rider', 'Rider phone', 'Driver', 'Vehicle', 'Fare', 'Premium', 'Currency', 'Insurer', 'Policy'].join(',')]
    .concat(b.rows.map(r => [new Date(r.at).toISOString().slice(0, 16).replace('T', ' '), r.tripId, r.kind, r.rider, r.riderPhone, r.driver, r.vehicle, r.fare, r.premium, r.currency, r.insurer, r.policy].map(esc).join(',')))
    .concat([['', '', '', '', '', '', 'TOTAL', '', b.totalPremium, '', '', ''].map(esc).join(',')]);
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="gofair-insured-trips-${req.query.country}-${b.month}.csv"`);
  res.send(out.join('\n'));
});

// ---------------- Driver cash advances ----------------
app.get('/api/driver/advance', requireDriver, async (req, res) => {
  const o = await advances.offerFor(req.driver, growth.driverScore);
  res.json({ ...o, currency: config.getCountry(req.driver.country).currency });
});
app.post('/api/driver/advance', requireDriver, async (req, res) => {
  const r = await advances.request(req.driver, req.body?.amount, config.getCountry(req.driver.country).currency, growth.driverScore);
  if (r.error) return res.status(400).json(r);
  drivers.createSupportReport({ reporterRole: 'driver', reporterPhone: req.driver.phone, threadId: null, message: `CASH ADVANCE request ${r.id}: ${req.driver.fullName} asks for ${r.amount.toLocaleString()} (repay ${r.toRepay.toLocaleString()}). Review in Advances.` }).catch(() => {});
  res.json(r);
});
app.get('/api/admin/advances', requireAdmin, async (req, res) => res.json({ advances: await advances.listForAdmin(req.query.status), config: await advances.getConfig() }));
app.post('/api/admin/advances/config', requireAdmin, async (req, res) => res.json(await advances.saveConfig(req.body || {})));
app.post('/api/admin/advances/:id/decide', requireAdmin, async (req, res) => {
  const { approve, note, payout } = req.body || {};
  const r = await advances.decide(req.params.id, !!approve, note);
  if (r.error) return res.status(400).json(r);
  let payoutResult = null;
  if (approve && payout !== 'manual') {
    const d = await drivers.findById(r.advance.driver_id);
    try {
      const p = await payments.flwPayoutToMobileMoney({ amount: Number(r.advance.amount), currency: r.advance.currency, phoneNumber: d.phone, country: d.country, reference: `${r.advance.id}_adv`, narration: 'GoFair cash advance' });
      await advances.setPayoutRef(r.advance.id, p.transferId || 'sent');
      payoutResult = { sent: true, simulated: !!p.simulated };
    } catch (e) { payoutResult = { sent: false, error: e.message }; }
  }
  const sid = driverSocketsByDriverId.get(r.advance.driver_id);
  if (sid) io.to(sid).emit('advance:decided', { approved: !!approve, amount: Number(r.advance.amount), note: note || null });
  res.json({ ok: true, payout: payoutResult });
});

// ---------------- Food delivery ----------------
function deliveryFeeFor(country, km) {
  const c = config.getCountry(country);
  const rate = (c.rates && (c.rates.motorcycle || Object.values(c.rates)[0])) || { base: 0, perKm: 0 };
  return config.roundFare(country, Math.max(Number(rate.base) || 0, (Number(rate.base) || 0) + (Number(rate.perKm) || 0) * km));
}
const kmBetween = (a, b) => growth.meters(a, b) / 1000 * 1.3; // straight line × 1.3 ≈ road distance
app.get('/api/food/places', async (req, res) => {
  const country = req.query.country || config.DEFAULT_COUNTRY;
  const point = { lat: Number(req.query.lat), lng: Number(req.query.lng) };
  const list = await food.listPlaces(country, config.getCountry(country).timezone, Number.isFinite(point.lat) ? point : null);
  res.json({ places: list.map(p => ({ ...p, deliveryFee: Number.isFinite(point.lat) ? deliveryFeeFor(country, kmBetween(p, point)) : null })) });
});
app.get('/api/food/places/:id/menu', async (req, res) => res.json({ place: await food.getPlace(req.params.id), items: await food.menu(req.params.id) }));
app.post('/api/food/orders', async (req, res) => {
  const b = req.body || {};
  const country = b.country || config.DEFAULT_COUNTRY;
  if (auth.verificationRequired()) {
    const proof = auth.verifyRiderToken(b.riderToken);
    if (!proof || auth.canonicalPhone(proof.phone, country) !== auth.canonicalPhone(b.phone, country)) return res.status(401).json({ needVerification: true, error: 'Verify your phone number first.' });
  }
  if (!b.phone || String(b.phone).replace(/\D/g, '').length < 9) return res.status(400).json({ error: 'Add your phone number first.' });
  const place = await food.getPlace(b.placeId);
  if (!place || place.lat == null) return res.status(400).json({ error: 'This restaurant is not taking orders.' });
  const drop = latLngOf(b.drop);
  const fee = drop ? deliveryFeeFor(country, kmBetween(place, drop)) : 0;
  const payMethod = ['cash', 'momo', 'airtel', 'mpesa', 'card'].includes(b.payMethod) ? b.payMethod : 'cash';
  if (!['cash', 'card'].includes(payMethod) && !(config.getCountry(country).mobileMoney || []).includes(payMethod)) return res.status(400).json({ error: 'That payment method is not available in this country.' });
  const r = await food.createOrder({ placeId: b.placeId, riderPhone: b.phone, riderName: b.name, items: b.items, drop, dropName: b.dropName, note: b.note,
    payMethod, deliveryFee: fee, country, currency: config.getCountry(country).currency, tz: config.getCountry(country).timezone });
  if (r.error) return res.status(400).json(r);
  let pay = null;
  if (payMethod !== 'cash') {
    try {
      const amount = r.foodTotal; const currency = config.getCountry(country).currency;
      let result;
      if (payMethod === 'momo') result = await payments.momoRequestToPay({ amount, phoneNumber: b.payPhone || b.phone, externalId: r.id, payerMessage: 'GoFair food order', payeeNote: 'GoFair food', country });
      else if (payMethod === 'airtel') result = await payments.airtelRequestToPay({ amount, phoneNumber: b.payPhone || b.phone, reference: r.id, country });
      else if (['mpesa', 'ecocash'].includes(payMethod)) result = await payments.requestByProvider(payMethod, { amount, phoneNumber: b.payPhone || b.phone, reference: r.id });
      else result = await payments.flwInitiatePayment({ amount, currency, txRef: r.id, customerPhone: b.phone, customerName: b.name || 'Customer' });
      await food.update(r.id, { pay_status: 'pending', pay_ref: result.providerReferenceId || r.id });
      pay = { simulated: !!result.simulated, checkoutLink: result.link || null };
    } catch (e) {
      await food.update(r.id, { status: 'cancelled', pay_status: 'failed' });
      return res.status(502).json({ error: 'Could not start the payment — try again or choose another way to pay.' });
    }
  } else await notifyRestaurant(r.id);
  res.json({ ok: true, id: r.id, foodTotal: r.foodTotal, deliveryFee: fee, pay });
});
async function notifyRestaurant(orderId) {
  const o = await food.getOrder(orderId);
  if (!o) return;
  const sid = driverSocketsByDriverId.get(o.placeId);
  if (sid) io.to(sid).emit('food:newOrder', o);
  push.notifyDriver(o.placeId, { kind: 'order', title: '🍲 New food order', body: `${o.riderName || 'A customer'}: ${o.items.map(i => i.qty + '× ' + i.name).join(', ')}`, tag: o.id, url: '/?provider=1', ttl: 3600 }).catch(() => {});
}
async function pushFoodStatus(o) {
  const sid = riderSocketsByPhone.get(o.riderPhone);
  if (sid) io.to(sid).emit('food:status', o);
  const txt = { accepted: 'is preparing your order', ready: 'has your order ready — a rider is on the way to collect it', declined: 'could not take your order', on_the_way: 'Your food is on the way', delivered: 'Enjoy your meal!' }[o.status];
  if (txt) push.notifyRider(o.riderPhone, { title: `🍲 ${o.placeName || 'Your order'}`, body: o.status === 'on_the_way' || o.status === 'delivered' ? txt : `${o.placeName} ${txt}`, url: '/', tag: o.id }).catch(() => {});
}
app.get('/api/food/orders/:id', async (req, res) => {
  const o = await food.getOrder(req.params.id);
  if (!o || o.riderPhone !== String(req.query.phone || '')) return res.status(404).json({ error: 'Not found' });
  if (o.payStatus === 'pending') {
    try {
      let check;
      if (o.payMethod === 'momo') check = await payments.momoGetStatus((await pool.query('SELECT pay_ref FROM food_orders WHERE id = $1', [o.id])).rows[0].pay_ref);
      else if (o.payMethod === 'airtel') check = await payments.airtelGetStatus((await pool.query('SELECT pay_ref FROM food_orders WHERE id = $1', [o.id])).rows[0].pay_ref, o.country);
      else if (['mpesa', 'ecocash'].includes(o.payMethod)) check = await payments.statusByProvider(o.payMethod, (await pool.query('SELECT pay_ref FROM food_orders WHERE id = $1', [o.id])).rows[0].pay_ref);
      else check = await payments.flwVerifyByTxRef(o.id);
      if (check.status === 'SUCCESSFUL') { await food.update(o.id, { pay_status: 'paid', status: 'placed' }); await notifyRestaurant(o.id); }
      else if (check.status === 'FAILED') await food.update(o.id, { pay_status: 'failed', status: 'cancelled' });
    } catch (e) {}
  }
  res.json({ order: await food.getOrder(req.params.id) });
});
app.get('/api/food/my-orders', async (req, res) => res.json({ orders: await food.ordersForRider(String(req.query.phone || '')) }));
// Restaurant side
app.get('/api/food/place', requireDriver, async (req, res) => res.json({ place: await food.getPlace(req.driver.id) }));
app.post('/api/food/place', requireDriver, async (req, res) => {
  if ((req.driver.serviceCategory || 'ride') !== 'market') return res.status(403).json({ error: 'Only shop accounts can be restaurants.' });
  const r = await food.savePlace(req.driver, req.body || {});
  res.status(r.error ? 400 : 200).json(r);
});
app.get('/api/food/place/orders', requireDriver, async (req, res) => res.json({ orders: await food.ordersForPlace(req.driver.id) }));
app.post('/api/food/place/orders/:id/:action', requireDriver, async (req, res) => {
  const o = await food.getOrder(req.params.id);
  if (!o || o.placeId !== req.driver.id) return res.status(404).json({ error: 'Order not found' });
  const action = req.params.action;
  if (action === 'accept' && o.status === 'placed') {
    const place = await food.getPlace(req.driver.id);
    const mins = Math.min(120, Math.max(5, Math.round(Number(req.body?.prepMin) || place.prepMin || 20)));
    await food.update(o.id, { status: 'accepted', ready_by: Date.now() + mins * 60000 });
    await dispatchFoodDelivery(o.id).catch(e => console.warn('food dispatch', e.message));
  } else if (action === 'ready' && ['accepted'].includes(o.status)) {
    await food.update(o.id, { status: 'ready' });
    const fo = await food.getOrder(o.id);
    if (fo.threadId) { const t = threads.get(fo.threadId); if (t && t.driverSocketId) io.to(t.driverSocketId).emit('food:ready', { orderId: o.id, place: fo.placeName }); }
  } else if (action === 'decline' && o.status === 'placed') {
    await food.update(o.id, { status: 'declined' });
    if (o.payStatus === 'paid') drivers.createSupportReport({ reporterRole: 'driver', reporterPhone: req.driver.phone, threadId: null, message: `FOOD REFUND DUE: order ${o.id} was paid (${o.currency} ${o.foodTotal}) by ${o.riderPhone} but the restaurant declined it. Refund the customer.` }).catch(() => {});
  } else return res.status(400).json({ error: 'That can\'t be done for this order now.' });
  const fo = await food.getOrder(o.id);
  await pushFoodStatus(fo);
  res.json({ ok: true, order: fo });
});
// Creates a delivery request from the restaurant to the customer.
async function dispatchFoodDelivery(orderId) {
  const o = await food.getOrder(orderId);
  const place = await food.getPlace(o.placeId);
  const id = nextId('req');
  const items = o.items.map(i => `${i.qty}× ${i.name}`).join(', ');
  const cod = o.payMethod === 'cash';
  const r = {
    id, riderSocketId: riderSocketsByPhone.get(o.riderPhone) || null, riderName: o.riderName || 'Customer', riderPhone: o.riderPhone,
    country: o.country, serviceCategory: 'delivery', vehicleType: 'motorcycle',
    pickup: [place.lat, place.lng], drop: [o.drop.lat, o.drop.lng], pickupName: `🍲 ${place.displayName}${place.address ? ', ' + place.address : ''}`, dropName: o.dropName || 'Customer',
    proposedFare: o.deliveryFee, km: Math.round(kmBetween(place, o.drop) * 10) / 10, status: 'open', createdAt: Date.now(), stops: [],
    foodOrderId: o.id,
    pickupNote: `Food order: ${items}. Ready about ${new Date(o.readyBy || Date.now()).toLocaleTimeString('en-GB', { timeZone: config.getCountry(o.country).timezone, hour: '2-digit', minute: '2-digit' })}.` +
      (cod ? ` CASH ORDER: pay the restaurant ${o.currency} ${o.foodTotal.toLocaleString()} at pickup, then collect ${o.currency} ${(o.foodTotal + o.deliveryFee).toLocaleString()} from the customer.` : ' Food is paid — collect only your delivery fee.')
  };
  try { r.riderStats = await extras.riderStats(r.riderPhone); } catch (e) { r.riderStats = null; }
  requests.set(id, r);
  await food.update(o.id, { request_id: id });
  const cur = config.getCountry(o.country).currency;
  await broadcastRideToRoomTiered(o.country, 'delivery', 'motorcycle', requestPublicView(r), {
    push: { kind: 'request', title: '🍲 New food delivery', body: `${place.displayName} → ${r.dropName} · ${cur} ${Number(o.deliveryFee).toLocaleString()}`, tag: id, url: '/?provider=1', ttl: 300 } });
}
async function foodDelivered(t) {
  const o = await food.getOrder(t.foodOrderId);
  if (!o || o.status === 'delivered') return;
  await food.update(o.id, { status: 'delivered' });
  const rate = await drivers.getEffectiveCommissionRate('market', 'general_store');
  if (o.payStatus === 'paid') {
    // Pay the restaurant (food minus commission) to its mobile money.
    const d = await drivers.findById(o.placeId);
    const payoutAmount = Math.round((o.foodTotal - o.foodTotal * rate) * 100) / 100;
    payments.flwPayoutToMobileMoney({ amount: payoutAmount, currency: o.currency, phoneNumber: d.phone, country: d.country, reference: `${o.id}_payout`, narration: 'GoFair food order payout' })
      .catch(e => drivers.createSupportReport({ reporterRole: 'driver', reporterPhone: d.phone, threadId: null, message: `FOOD PAYOUT FAILED for order ${o.id} (${o.currency} ${payoutAmount}): ${e.message}` }).catch(() => {}));
  } else {
    // Cash order: the restaurant was paid by the rider, so commission comes from its wallet.
    await drivers.deductCommission(o.placeId, o.foodTotal, rate).catch(() => {});
  }
  await pushFoodStatus(await food.getOrder(o.id));
}

// ---------------- Split fare: friend's pay page ----------------
app.get('/api/split/:id', async (req, res) => {
  const sp = await customer.getSplit(req.params.id);
  if (!sp) return res.status(404).json({ error: 'This payment link is not valid.' });
  res.json({ id: sp.id, from: sp.requester_name || 'Your friend', amount: Number(sp.amount), currency: sp.currency, trip: sp.trip_label, status: sp.status,
    methods: (config.getCountry(sp.country || config.DEFAULT_COUNTRY).mobileMoney || []).concat(['card']) });
});
app.post('/api/split/:id/pay', async (req, res) => {
  const sp = await customer.getSplit(req.params.id);
  if (!sp || !['pending', 'failed', 'paying'].includes(sp.status)) return res.status(400).json({ error: sp && sp.status === 'paid' ? 'Already paid — thank you!' : 'This payment link is not valid.' });
  const { method, payPhone } = req.body || {};
  const country = sp.country || config.DEFAULT_COUNTRY; const amount = Number(sp.amount);
  try {
    let r;
    if (method === 'momo') r = await payments.momoRequestToPay({ amount, phoneNumber: payPhone || sp.friend_phone, externalId: sp.id, payerMessage: 'GoFair shared trip', payeeNote: 'GoFair split', country });
    else if (method === 'airtel') r = await payments.airtelRequestToPay({ amount, phoneNumber: payPhone || sp.friend_phone, reference: sp.id, country });
    else if (['mpesa', 'ecocash'].includes(method)) r = await payments.requestByProvider(method, { amount, phoneNumber: payPhone || sp.friend_phone, reference: sp.id });
    else if (method === 'card') r = await payments.flwInitiatePayment({ amount, currency: sp.currency, txRef: sp.id, customerPhone: sp.friend_phone, customerName: sp.friend_name || 'Friend' });
    else return res.status(400).json({ error: 'Choose how to pay.' });
    await customer.updateSplit(sp.id, { status: 'paying', method, provider_ref: method === 'card' ? sp.id : (r.providerReferenceId || null) });
    res.json({ ok: true, simulated: !!r.simulated, checkoutLink: r.link || null });
  } catch (e) { res.status(502).json({ error: 'Could not start the payment — try again.' }); }
});
app.get('/api/split/:id/status', async (req, res) => {
  const sp = await customer.getSplit(req.params.id);
  if (!sp) return res.status(404).json({ error: 'Not found' });
  if (sp.status === 'paying') {
    try {
      let check;
      if (sp.method === 'momo') check = await payments.momoGetStatus(sp.provider_ref);
      else if (sp.method === 'airtel') check = await payments.airtelGetStatus(sp.provider_ref, sp.country);
      else if (['mpesa', 'ecocash'].includes(sp.method)) check = await payments.statusByProvider(sp.method, sp.provider_ref);
      else check = await payments.flwVerifyByTxRef(sp.provider_ref || sp.id);
      if (check.status === 'SUCCESSFUL') {
        await customer.updateSplit(sp.id, { status: 'paid', paid_at: Date.now() });
        await customer.move(sp.requester_phone, Number(sp.amount), 'split_in', { currency: sp.currency, method: sp.method, note: `Share from ${sp.friend_name || sp.friend_phone}` });
        const sid = riderSocketsByPhone.get(sp.requester_phone);
        if (sid) io.to(sid).emit('split:paid', { name: sp.friend_name || sp.friend_phone, amount: Number(sp.amount), currency: sp.currency });
        push.notifyRider(sp.requester_phone, { title: '💸 Your friend paid their share', body: `${sp.friend_name || sp.friend_phone} sent ${sp.currency} ${Number(sp.amount).toLocaleString()} to your GoFair wallet`, url: '/' }).catch(() => {});
      } else if (check.status === 'FAILED') await customer.updateSplit(sp.id, { status: 'failed' });
    } catch (e) {}
  }
  const now = await customer.getSplit(req.params.id);
  res.json({ status: now.status });
});

// ---------------- Admin: support chat & rewards ----------------
app.get('/api/admin/support', requireAdmin, async (req, res) => res.json({ conversations: await customer.conversations(req.query.status) }));
app.get('/api/admin/support/:convId', requireAdmin, async (req, res) => { await customer.markSeen(req.params.convId); res.json({ messages: await customer.messages(req.params.convId) }); });
app.post('/api/admin/support/:convId', requireAdmin, async (req, res) => {
  if (req.body?.status) return res.json(await customer.setConvStatus(req.params.convId, req.body.status));
  const m = await customer.addMessage({ convId: req.params.convId, who: 'agent', name: 'GoFair support', text: req.body?.text });
  if (!m) return res.status(400).json({ error: 'Type a message.' });
  await customer.markSeen(req.params.convId);
  io.to('support:' + req.params.convId).emit('support:message', m);
  // If the person isn't in the app, nudge them by push.
  const c = req.params.convId;
  if (c.startsWith('d:')) push.notifyDriver(c.slice(2), { title: '💬 GoFair support replied', body: m.text.slice(0, 120), url: '/?provider=1' }).catch(() => {});
  else { const { rows } = await pool.query('SELECT phone FROM support_convs WHERE conv_id = $1', [c]); if (rows[0]?.phone) push.notifyRider(rows[0].phone, { title: '💬 GoFair support replied', body: m.text.slice(0, 120), url: '/' }).catch(() => {}); }
  res.json({ ok: true, message: m });
});
app.get('/api/admin/points', requireAdmin, async (req, res) => res.json(await customer.pointsConfig()));
app.post('/api/admin/points', requireAdmin, async (req, res) => res.json(await customer.savePointsConfig(req.body || {})));

// ---------------- Driver passes (keep 100%) ----------------
app.get('/api/driver/pass', requireDriver, async (req, res) => res.json({ ...(await passes.view(req.driver)), currency: config.getCountry(req.driver.country).currency }));
app.post('/api/driver/pass', requireDriver, async (req, res) => {
  const r = await passes.buy(req.driver, req.body?.kind);
  if (r.error) return res.status(400).json(r);
  const d = await drivers.findById(req.driver.id); if (d) await broadcastWalletUpdate(req.driver.id, d).catch(() => {});
  res.json(r);
});
app.get('/api/admin/passes', requireAdmin, async (req, res) => res.json({ ...(await passes.config()), stats: await passes.stats() }));
app.post('/api/admin/passes', requireAdmin, async (req, res) => res.json(await passes.saveConfig(req.body || {})));

// ---------------- Fair-price guide ----------------
app.get('/api/fare-guide', async (req, res) => {
  const q = req.query;
  const pickup = Number.isFinite(Number(q.plat)) ? { lat: Number(q.plat), lng: Number(q.plng) } : null;
  const drop = Number.isFinite(Number(q.dlat)) ? { lat: Number(q.dlat), lng: Number(q.dlng) } : null;
  res.json({ guide: await growth.fareGuide({ country: q.country || config.DEFAULT_COUNTRY, category: q.category || 'ride', vehicleType: q.vehicleType || null, pickup, drop, km: Number(q.km) || null }).catch(() => null) });
});

// ---------------- Booking by USSD / SMS (basic phones) ----------------
async function geocodeText(text, country) {
  const c = config.getCountry(country);
  try {
    const url = `https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=${country.toLowerCase()}&q=${encodeURIComponent(text)}`;
    const r = await fetch(url, { headers: { 'User-Agent': 'GoFair/1.0 (ride booking)' }, signal: AbortSignal.timeout(4000) });
    const j = await r.json();
    if (j[0]) return { lat: Number(j[0].lat), lng: Number(j[0].lon), approx: false };
  } catch (e) {}
  const [lat, lng] = c.mapCenter || [0, 0];
  return { lat, lng, approx: true };
}
async function suggestPhoneFare(country, vehicleType, p, d) {
  const c = config.getCountry(country);
  const rate = (c.rates && c.rates[vehicleType]) || { base: 0, perKm: 0 };
  const km = p && d && !p.approx && !d.approx ? growth.meters(p, d) / 1000 * 1.3 : 5;
  return config.roundFare(country, (Number(rate.base) || 0) + (Number(rate.perKm) || 0) * km);
}
function openPhoneRequest(phone) { for (const r of requests.values()) if (r.ussd && r.riderPhone === phone && r.status === 'open') return r; return null; }
async function createPhoneRequest({ phone, country, vehicleType, pickupName, dropName, pickup, drop, fare, via }) {
  if (!config.ACTIVE_COUNTRIES.includes(country)) return { error: 'GoFair is not available in your country yet.' };
  if (!(Number(fare) > 0)) return { error: 'Please give a fare.' };
  if (openPhoneRequest(phone)) return { error: 'You already have a request waiting. Send CANCEL or dial again and choose Cancel.' };
  const id = nextId('req');
  const km = !pickup.approx && !drop.approx ? Math.round(growth.meters(pickup, drop) / 1000 * 1.3 * 10) / 10 : null;
  const r = {
    id, riderSocketId: 'ussd:' + phone, riderName: 'Phone customer', riderPhone: phone, country, serviceCategory: 'ride',
    pickup: [pickup.lat, pickup.lng], drop: [drop.lat, drop.lng], pickupName: String(pickupName).slice(0, 80), dropName: String(dropName).slice(0, 80),
    proposedFare: Number(fare), vehicleType, km, status: 'open', createdAt: Date.now(), stops: [], ussd: true, via,
    pickupNote: `📞 ${via === 'sms' ? 'SMS' : 'USSD'} booking from a basic phone — fixed fare.${pickup.approx ? ' Location not found on the map: CALL the customer for the exact pickup.' : ' Call the customer if you can\'t find them.'}`
  };
  try { r.riderStats = await extras.riderStats(phone); } catch (e) { r.riderStats = null; }
  requests.set(id, r);
  const cur = config.getCountry(country).currency;
  // An approximate pickup (place not found on the map) goes straight to the widest circle.
  await broadcastRideToRoomTiered(country, 'ride', vehicleType, requestPublicView(r), {
    startWide: !!pickup.approx,
    push: { kind: 'request', title: '📞 New phone booking', body: `${r.pickupName} → ${r.dropName} · ${cur} ${Number(fare).toLocaleString()}`, tag: id, url: '/?provider=1', ttl: 300 },
    sms: `GoFair: phone booking ${r.pickupName} -> ${r.dropName}, ${cur} ${Number(fare).toLocaleString()}. Open GoFair to accept.` });
  // No driver after 15 minutes → tell the customer.
  setTimeout(() => {
    const still = requests.get(id);
    if (still && still.status === 'open') {
      requests.delete(id);
      io.to(driverRoom(country, 'ride', vehicleType)).emit('ride:removed', { requestId: id });
      sms.sendSms([phone], `GoFair: sorry, no driver accepted ${r.pickupName} -> ${r.dropName} at ${cur} ${Number(fare).toLocaleString()}. Try again with a higher fare.`, country).catch(() => {});
    }
  }, 15 * 60000);
  return { ok: true, id };
}
async function phoneTripStatus(phone) {
  const open = openPhoneRequest(phone);
  if (open) return `Waiting for a driver: ${open.pickupName} to ${open.dropName}, ${config.getCountry(open.country).currency} ${open.proposedFare.toLocaleString()}.`;
  for (const t of threads.values()) {
    if (t.ussd && t.riderPhone === phone && t.status === 'accepted') {
      const car = [t.vehicleColor, t.vehicleModel, t.vehiclePlate].filter(Boolean).join(' ');
      return `${t.driverName || 'Your driver'}${car ? ' (' + car + ')' : ''} is ${t.started ? 'driving you' : 'on the way'}. Driver phone ${t.driverPhone || ''}. Trip code ${t.startCode || '-'}.`;
    }
  }
  return 'You have no GoFair ride right now. Dial again to book.';
}
async function cancelPhoneRequest(phone) {
  const open = openPhoneRequest(phone);
  if (open) {
    requests.delete(open.id);
    io.to(driverRoom(open.country, 'ride', open.vehicleType)).emit('ride:removed', { requestId: open.id });
    return 'Your request is cancelled.';
  }
  for (const t of threads.values()) {
    if (t.ussd && t.riderPhone === phone && t.status === 'accepted' && !t.started) {
      t.status = 'cancelled';
      if (t.driverSocketId) io.to(t.driverSocketId).emit('trip:cancelledByRider', { threadId: t.id, penalized: false });
      return 'Your ride is cancelled. The driver has been told.';
    }
  }
  return 'Nothing to cancel.';
}
ussd.register(app, { config, geocode: geocodeText, createPhoneRequest, phoneTripStatus, cancelPhoneRequest, suggestFare: suggestPhoneFare, sendSms: sms.sendSms });

// ---------------- Rider photo check ----------------
app.get('/api/rider/photo-status', async (req, res) => {
  res.json(await trust.riderPhotoStatus(req.query.phone).catch(() => ({ verified: false })));
});
app.post('/api/rider/photo', async (req, res) => {
  const { phone, name, selfie, riderToken } = req.body || {};
  const proof = auth.verifyRiderToken(riderToken);
  const proven = !!proof && auth.canonicalPhone(proof.phone, req.body?.country) === auth.canonicalPhone(phone, req.body?.country);
  const r = await trust.saveRiderPhoto(phone, name, selfie, proven).catch(() => ({ error: 'Could not save your photo.' }));
  res.status(r.error ? 400 : 200).json(r);
});
// The provider on an accepted trip can see the customer's photo.
app.get('/api/driver/rider-photo/:threadId', requireDriver, async (req, res) => {
  const t = threads.get(req.params.threadId);
  if (!t || t.driverId !== req.driver.id || !['accepted', 'completed'].includes(t.status)) return res.status(404).end();
  const data = await trust.riderPhoto(t.riderPhone);
  const m = /^data:([^;]+);base64,(.+)$/.exec(data || '');
  if (!m) return res.status(404).end();
  res.set('Content-Type', m[1]); res.set('Cache-Control', 'private, no-store'); res.send(Buffer.from(m[2], 'base64'));
});
app.get('/api/admin/riders/:phone/photo', requireAdmin, async (req, res) => {
  const m = /^data:([^;]+);base64,(.+)$/.exec(await trust.riderPhoto(req.params.phone) || '');
  if (!m) return res.status(404).end();
  res.set('Content-Type', m[1]); res.send(Buffer.from(m[2], 'base64'));
});

// ---------------- Women-only rides ----------------
app.get('/api/driver/women-only', requireDriver, async (req, res) => res.json(await trust.womenOnlyStatus(req.driver.id)));
app.post('/api/driver/women-only', requireDriver, async (req, res) => {
  const st = await trust.claimWomenOnly(req.driver.id, !!req.body?.on);
  const sid = driverSocketsByDriverId.get(req.driver.id);
  if (sid) { const s = io.sockets.sockets.get(sid); if (s) s.data.womenOnly = st.verified; }
  res.json(st);
});
app.get('/api/admin/women-only', requireAdmin, async (req, res) => res.json({ providers: await trust.listWomenOnly() }));
app.post('/api/admin/women-only/:driverId', requireAdmin, async (req, res) => {
  const r = await trust.setWomenOnlyVerified(req.params.driverId, !!req.body?.verified);
  if (r.error) return res.status(404).json(r);
  const sid = driverSocketsByDriverId.get(req.params.driverId);
  if (sid) {
    const d = await drivers.findById(req.params.driverId);
    if (d) await admitDriverIfEligible(sid, d).catch(() => {});
    io.to(sid).emit('driver:womenOnly', await trust.womenOnlyStatus(req.params.driverId));
  }
  res.json(r);
});

// ---------------- Weekly selfie check ----------------
app.get('/api/driver/selfie-check', requireDriver, async (req, res) => {
  res.json(await selfiecheck.statusFor(req.driver) || { disabled: true });
});
app.post('/api/driver/selfie-check', requireDriver, async (req, res) => {
  const r = await selfiecheck.submit(req.driver.id, req.body?.selfie).catch(() => ({ error: 'Could not save the selfie.' }));
  if (r.error) return res.status(400).json(r);
  // Let them straight back in to receive requests.
  const sid = driverSocketsByDriverId.get(req.driver.id);
  if (sid) await admitDriverIfEligible(sid, req.driver).catch(() => {});
  res.json({ ok: true, status: await selfiecheck.statusFor(req.driver) });
});
app.get('/api/admin/selfie-checks', requireAdmin, async (req, res) => {
  res.json({ checks: await selfiecheck.listForAdmin(req.query.status || 'pending') });
});
app.get('/api/admin/selfie-checks/:id/photo', requireAdmin, async (req, res) => {
  const data = await selfiecheck.getPhoto(req.params.id);
  const m = /^data:([^;]+);base64,(.+)$/.exec(data || '');
  if (!m) return res.status(404).end();
  res.set('Content-Type', m[1]); res.send(Buffer.from(m[2], 'base64'));
});
app.post('/api/admin/selfie-checks/:id/review', requireAdmin, async (req, res) => {
  const { decision, note } = req.body || {};
  const r = await selfiecheck.review(req.params.id, decision, note);
  if (r.error) return res.status(404).json(r);
  if (r.status === 'mismatch') {
    // Pause the account: back to review, with the reason shown to the provider.
    const result = await drivers.setStatus(r.driverId, 'pending', note || "Your weekly selfie didn't match your registration photo. Your account is paused while GoFair checks it.");
    const sid = driverSocketsByDriverId.get(r.driverId);
    if (sid && result.driver) await admitDriverIfEligible(sid, result.driver).catch(() => {});
  }
  res.json(r);
});

// ---------------- Driver referral programme ----------------
app.get('/api/driver/referral', requireDriver, async (req, res) => {
  res.json(await extras.referralSummary(req.driver.id));
});

// ---------------- Trip audio recordings ----------------
// The phone records locally; nothing is uploaded unless the person taps
// "Send to GoFair safety team". The upload becomes a safety report an
// admin can listen to. Recordings are deleted after 30 days.
app.post('/api/recordings', express.raw({ type: ['audio/*', 'video/webm', 'application/octet-stream'], limit: extras.MAX_RECORDING_BYTES }), async (req, res) => {
  const { threadId, role, phone, seconds } = req.query;
  const note = String(req.query.note || '').slice(0, 1000);
  if (!Buffer.isBuffer(req.body) || req.body.length < 200) return res.status(400).json({ error: 'The recording is empty.' });
  let driverId = null, ok = false;
  if (role === 'driver') {
    const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const driver = await drivers.verifyDriverToken(token);
    if (driver) { driverId = driver.id; ok = true; }
  } else if (role === 'rider' && threadId && phone) {
    const t = threads.get(threadId);
    if (t && t.riderPhone === phone) ok = true;
    else {
      const past = await trips.getTripByThreadId(threadId).catch(() => null);
      if (past && past.rider_phone === phone) ok = true;
    }
  }
  if (!ok) return res.status(403).json({ error: 'Could not confirm this trip belongs to you.' });
  const mime = String(req.headers['content-type'] || 'audio/webm').split(';')[0];
  const recId = await extras.saveRecording({ threadId, role, phone: phone || null, driverId, mime, data: req.body, seconds: Number(seconds) || null });
  const t = threads.get(threadId);
  const who = role === 'driver' ? `Driver ${t?.driverName || ''}` : `Rider ${t?.riderName || ''} ${phone || ''}`;
  const report = await drivers.createSupportReport({
    reporterRole: role, reporterPhone: phone || t?.driverPhone || null, threadId: threadId || null,
    message: `AUDIO RECORDING sent by ${who} for trip ${threadId || '?'} (${Math.round((Number(seconds) || 0) / 60)} min). [recording:${recId}]${note ? ' Note: ' + note : ''}`
  });
  await extras.linkRecordingToReport(recId, report.id);
  res.json({ ok: true, recordingId: recId, reportId: report.id });
});

// Admin playback. The token can come as a query parameter so an <audio> tag can load it.
app.get('/api/admin/recordings/:id', async (req, res) => {
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '') || req.query.token;
  if (!drivers.verifyAdminToken(token)) return res.status(401).json({ error: 'Admin only' });
  const rec = await extras.getRecording(req.params.id);
  if (!rec) return res.status(404).json({ error: 'Recording not found or already deleted (kept 30 days).' });
  res.setHeader('Content-Type', rec.mime);
  res.setHeader('Cache-Control', 'private, no-store');
  res.send(rec.data);
});
setInterval(() => extras.deleteOldRecordings(30).catch(() => {}), 6 * 3600 * 1000);

// No auth needed — this is just informational (where to send money),
// not sensitive. Configure your real numbers via env vars before deploying.
app.get('/api/config/topup-numbers', (req, res) => {
  res.json({
    momoNumber: process.env.ADMIN_MOMO_NUMBER || null,
    momoName: process.env.ADMIN_MOMO_NAME || null,
    airtelNumber: process.env.ADMIN_AIRTEL_NUMBER || null,
    airtelName: process.env.ADMIN_AIRTEL_NAME || null
  });
});

// Support/safety contact — same "just informational" reasoning as the
// top-up numbers: no auth needed, and it's shown right on the trip
// screen where someone might need it urgently.
// Android app (Trusted Web Activity) — proves the Play Store app and this site belong together.
app.get('/.well-known/assetlinks.json', (req, res) => {
  // GoFair's upload key, plus Google Play's app-signing key once Play App Signing is on (add it in ANDROID_CERT_SHA256).
  const fps = ['DC:97:96:0E:57:47:90:47:5C:45:0A:21:AE:67:FB:A7:15:D9:83:2E:2C:BA:00:37:6C:06:95:CD:04:9F:82:67']
    .concat(String(process.env.ANDROID_CERT_SHA256 || '').split(',').map(s => s.trim()).filter(Boolean));
  res.json(fps.length ? [{ relation: ['delegate_permission/common.handle_all_urls'],
    target: { namespace: 'android_app', package_name: process.env.ANDROID_PACKAGE || 'africa.gofair.app', sha256_cert_fingerprints: fps } }] : []);
});

app.get('/api/admin/phone-privacy', requireAdmin, (req, res) => res.json({ mode: PHONE_PRIVACY }));
app.post('/api/admin/phone-privacy', requireAdmin, async (req, res) => {
  const mode = req.body?.mode;
  if (!['show', 'during_trip', 'hidden'].includes(mode)) return res.status(400).json({ error: 'Bad mode' });
  await settings.setSetting('phonePrivacy', mode); PHONE_PRIVACY = mode;
  res.json({ ok: true, mode });
});

app.get('/api/config/support', (req, res) => {
  res.json({
    phone: process.env.SUPPORT_PHONE_NUMBER || null,
    whatsapp: process.env.SUPPORT_WHATSAPP_NUMBER || null,
    smsEnabled: sms.SMS_ENABLED,
    // In-app calls: free public STUN works on most networks; add a TURN
    // server (TURN_URL / TURN_USERNAME / TURN_CREDENTIAL) for strict mobile networks.
    iceServers: [
      { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
      ...(process.env.TURN_URL ? [{ urls: process.env.TURN_URL.split(','), username: process.env.TURN_USERNAME, credential: process.env.TURN_CREDENTIAL }] : [])
    ]
  });
});

app.post('/api/support/report', async (req, res) => {
  const { reporterRole, reporterPhone, threadId, message } = req.body || {};
  if (!['rider', 'driver'].includes(reporterRole) || !message || !message.trim()) {
    return res.status(400).json({ error: 'Missing report details.' });
  }
  const result = await drivers.createSupportReport({ reporterRole, reporterPhone, threadId, message: message.trim().slice(0, 2000) });
  res.json({ ok: true, id: result.id });
});

app.get('/api/admin/support-reports', requireAdmin, async (req, res) => {
  res.json({ reports: await drivers.listSupportReports(req.query.status || 'open') });
});

app.post('/api/admin/support-reports/:id/resolve', requireAdmin, async (req, res) => {
  await drivers.resolveSupportReport(req.params.id);
  res.json({ ok: true });
});

// Public, read-only trip status for the "share my trip" safety feature —
// deliberately unauthenticated (a friend/family member opening a shared
// link has no account) and deliberately minimal: driver identity, vehicle,
// fare, and coarse status only. No live GPS coordinates are exposed here.
app.get('/api/trip/:threadId/share', (req, res) => {
  const t = threads.get(req.params.threadId);
  if (!t) return res.status(404).json({ error: 'Trip not found or already finished.' });
  res.json({
    status: t.status,
    driverName: t.driverName || null,
    vehiclePlate: t.vehiclePlate || null,
    vehicleModel: t.vehicleModel || null,
    vehicleColor: t.vehicleColor || null,
    fare: t.finalPrice || null,
    driverArrived: !!t.driverArrived
  });
});

app.get('/api/driver/wallet', requireDriver, async (req, res) => {
  res.json(await drivers.walletView(req.driver));
});

// Trip history for the driver themselves — previously the only record
// of a completed trip was a wallet ledger line; now the full details
// (customer, category, price, rating) are actually retrievable.
app.get('/api/driver/trips', requireDriver, async (req, res) => {
  res.json({ trips: (await trips.listTripsForDriver(req.driver.id)).map(r => ({ ...r, rider_phone: pastPhone(r.rider_phone) })) });
});

// Rider-facing trip history — looked up by phone since riders don't
// have accounts/tokens the way drivers do.
app.get('/api/rider/trips', async (req, res) => {
  const { phone } = req.query;
  if (!phone) return res.status(400).json({ error: 'Phone number required' });
  res.json({ trips: await trips.listTripsForRider(phone) });
});

app.post('/api/driver/wallet/topup-request', requireDriver, async (req, res) => {
  const { amount, momoRef } = req.body || {};
  const result = await drivers.requestTopup(req.driver.id, Number(amount), momoRef);
  if (result.error) return res.status(400).json({ error: result.error });
  res.json({ entry: result.entry, wallet: await drivers.walletView(result.driver) });
});

// Withdraw wallet balance back to mobile money — for a driver who
// topped up more than they needed, or is going inactive and wants
// their deposit back.
// Update a provider's fixed rate without forcing a full re-approval —
// same verified identity, just a price change.
app.post('/api/driver/profile/rate', requireDriver, async (req, res) => {
  const { fixedRate, category, subType } = req.body || {};
  const result = await drivers.updateFixedRate(req.driver.id, Number(fixedRate), category, subType);
  if (result.error) return res.status(400).json({ error: result.error });
  res.json({ driver: drivers.publicDriverView(result.driver) });
});

app.post('/api/driver/wallet/withdraw', requireDriver, async (req, res) => {
  const { amount } = req.body || {};
  const amt = Number(amount);
  if (!amt || amt <= 0) return res.status(400).json({ error: 'Enter a valid amount.' });
  try {
    const result = await drivers.requestWithdrawal(req.driver.id, amt);
    if (result.error) {
      const wallet = result.driver ? await drivers.walletView(result.driver) : undefined;
      return res.status(400).json({ error: result.error, wallet });
    }
    res.json({ status: result.status, wallet: await drivers.walletView(result.driver) });
  } catch (e) {
    res.status(500).json({ error: 'Withdrawal failed — please try again.' });
  }
});

// Real-time top-up via MTN MoMo, Airtel Money, or Visa/Mastercard: sends
// a payment prompt straight to the driver's registered phone (mobile
// money) or opens a Flutterwave card checkout.
app.post('/api/driver/wallet/topup/initiate', requireDriver, async (req, res) => {
  const { provider, amount } = req.body || {};
  if (!['momo', 'airtel', 'mpesa', 'ecocash', 'card'].includes(provider)) return res.status(400).json({ error: 'Choose a mobile money service or card.' });
  const supported = config.getCountry(req.driver.country).mobileMoney || [];
  if (provider !== 'card' && !supported.includes(provider)) {
    return res.status(400).json({ error: 'That mobile money service is not available in your country yet.' });
  }
  const amt = Number(amount);
  if (!amt || amt <= 0) return res.status(400).json({ error: 'Enter a valid amount.' });

  const created = await drivers.createProviderTopup(req.driver.id, amt, provider);
  if (created.error) return res.status(400).json({ error: created.error });
  const entry = created.entry;
  const currency = config.getCountry(req.driver.country).currency;

  try {
    let result;
    if (provider === 'momo') {
      result = await payments.momoRequestToPay({ amount: amt, phoneNumber: req.driver.phone, externalId: entry.id, country: req.driver.country });
    } else if (provider === 'airtel') {
      result = await payments.airtelRequestToPay({ amount: amt, phoneNumber: req.driver.phone, reference: entry.id, country: req.driver.country });
    } else if (['mpesa', 'ecocash'].includes(provider)) {
      result = await payments.requestByProvider(provider, { amount: amt, phoneNumber: req.driver.phone, reference: entry.id });
    } else {
      result = await payments.flwInitiatePayment({
        amount: amt, currency, txRef: entry.id,
        customerPhone: req.driver.phone, customerName: req.driver.fullName
      });
    }
    await drivers.attachProviderReference(req.driver.id, entry.id, provider === 'card' ? entry.id : result.providerReferenceId);
    res.json({ entryId: entry.id, status: 'processing', simulated: !!result.simulated, checkoutLink: result.link || null });
  } catch (e) {
    await drivers.decideTopup(req.driver.id, entry.id, false, 'Payment request could not be sent: ' + e.message);
    res.status(502).json({ error: 'Could not reach the payment provider. Please try again.' });
  }
});

// The frontend polls this while a payment is pending — it asks the
// provider directly, so it works even before you've wired up a public
// webhook URL for instant push confirmation.
app.get('/api/driver/wallet/topup/:entryId/status', requireDriver, async (req, res) => {
  const entry = await drivers.getTopupEntry(req.driver.id, req.params.entryId);
  if (!entry) return res.status(404).json({ error: 'Top-up not found.' });

  if (entry.status !== 'processing') {
    return res.json({ status: entry.status, wallet: await drivers.walletView(await drivers.findById(req.driver.id)) });
  }
  try {
    let check;
    if (entry.provider === 'momo') check = await payments.momoGetStatus(entry.providerReferenceId);
    else if (entry.provider === 'airtel') check = await payments.airtelGetStatus(entry.providerReferenceId, req.driver.country);
    else if (['mpesa', 'ecocash'].includes(entry.provider)) check = await payments.statusByProvider(entry.provider, entry.providerReferenceId);
    else check = await payments.flwVerifyByTxRef(entry.providerReferenceId);

    if (check.status === 'SUCCESSFUL') {
      const result = await drivers.decideTopup(req.driver.id, entry.id, true);
      await broadcastWalletUpdate(req.driver.id, result.driver);
      return res.json({ status: 'confirmed', wallet: await drivers.walletView(result.driver) });
    }
    if (check.status === 'FAILED') {
      const result = await drivers.decideTopup(req.driver.id, entry.id, false, 'Payment was not completed.');
      return res.json({ status: 'rejected', wallet: await drivers.walletView(result.driver) });
    }
    res.json({ status: 'processing' });
  } catch (e) {
    res.json({ status: 'processing' }); // transient provider error — let the frontend retry on its next poll
  }
});

// Providers POST here the instant a payment resolves, for faster
// confirmation than polling. Requires a public HTTPS URL once deployed —
// register {your-domain}/webhooks/momo/callback (and the Airtel
// equivalent) with each provider's dashboard. A shared-secret query
// param guards against random internet traffic hitting this endpoint.
function verifyWebhookSecret(req, res) {
  const expected = process.env.WEBHOOK_SECRET;
  if (expected && req.query.token !== expected) {
    res.status(401).end();
    return false;
  }
  return true;
}

app.post('/webhooks/momo/callback', async (req, res) => {
  if (!verifyWebhookSecret(req, res)) return;
  const { externalId, status } = req.body || {};
  const found = await drivers.findTopupByEntryIdGlobal(externalId);
  if (!found) return res.status(200).end(); // unknown reference — ack anyway, nothing more we can do
  const result = await drivers.decideTopup(found.driverId, found.entry.id, status === 'SUCCESSFUL', req.body?.reason);
  if (!result.error) await broadcastWalletUpdate(found.driverId, result.driver);
  res.status(200).end();
});

app.post('/webhooks/airtel/callback', async (req, res) => {
  if (!verifyWebhookSecret(req, res)) return;
  const txn = req.body?.transaction || req.body?.data?.transaction || {};
  const entryId = txn.id || txn.airtel_money_id;
  const status = ['TS', 'SUCCESS', 'SUCCESSFUL'].includes(txn.status) ? 'SUCCESSFUL' : 'FAILED';
  const found = await drivers.findTopupByEntryIdGlobal(entryId);
  if (!found) return res.status(200).end();
  const result = await drivers.decideTopup(found.driverId, found.entry.id, status === 'SUCCESSFUL', txn.message);
  if (!result.error) await broadcastWalletUpdate(found.driverId, result.driver);
  res.status(200).end();
});

// Safaricom posts the STK Push result here. Register nothing on the
// portal: the URL is sent with each request (built from PUBLIC_BASE_URL).
// Safaricom expects a ResultCode 0 acknowledgement either way.
// Paynow (EcoCash) posts payment results here. GoFair confirms payments
// by polling Paynow itself, so this only acknowledges the message.
app.post('/webhooks/paynow', (req, res) => res.type('text').send('OK'));

app.post('/webhooks/mpesa/callback', async (req, res) => {
  if (!verifyWebhookSecret(req, res)) return;
  const cb = req.body?.Body?.stkCallback || {};
  const found = cb.CheckoutRequestID ? await drivers.findTopupByProviderRefGlobal(cb.CheckoutRequestID) : null;
  if (found && found.entry.status === 'processing') {
    const ok = payments.mapMpesaResultCode(cb.ResultCode) === 'SUCCESSFUL';
    const result = await drivers.decideTopup(found.driverId, found.entry.id, ok, ok ? undefined : cb.ResultDesc);
    if (!result.error) await broadcastWalletUpdate(found.driverId, result.driver);
  }
  res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
});

// ---------------- Rider pays fare by card (Visa/Mastercard via Flutterwave) ----------------
//
// This is the one place real money conceptually flows THROUGH the app
// rather than directly rider-to-driver — which is exactly why it's built
// entirely on top of Flutterwave (a Bank-of-Uganda-licensed Payment
// Service Provider): Flutterwave is legally the one moving the money,
// GoFair is a merchant using their checkout and transfer APIs. Get
// this reviewed by a lawyer before real cards touch it — the legal
// position here is genuinely different from every other payment path
// in this app, all of which only ever move the driver's own money.

app.post('/api/rider/fare/pay/initiate', async (req, res) => {
  const { threadId, riderPhone, riderName } = req.body || {};
  const t = threads.get(threadId);
  if (!t || t.status !== 'accepted' || t.riderPhone !== riderPhone) {
    return res.status(400).json({ error: 'This trip is not ready for payment, or the details don\'t match.' });
  }
  const currency = config.getCountry(t.country || config.DEFAULT_COUNTRY).currency;
  const commissionRate = await passes.rateFor(t.driverId, await drivers.getEffectiveCommissionRate(t.serviceCategory || 'ride', t.vehicleType));
  const commission = Math.round(t.finalPrice * commissionRate * 100) / 100; // 2dp so USD fares (Zimbabwe) don't round commission to 0

  if (t.business) return res.status(400).json({ error: `This ride is charged to ${t.business.name} — nothing to pay.` });
  const due = amountDue(t);
  const payment = await drivers.createCardFarePayment({
    threadId, driverId: t.driverId, riderPhone, fareAmount: t.finalPrice, commission, currency
  });

  try {
    const result = await payments.flwInitiatePayment({
      amount: due, currency, txRef: payment.id,
      customerPhone: riderPhone, customerName: riderName || 'Rider'
    });
    res.json({ paymentId: payment.id, checkoutLink: result.link, simulated: !!result.simulated, amount: due, currency });
  } catch (e) {
    await drivers.updateCardFarePayment(payment.id, { status: 'payout_failed', note: 'Could not start payment: ' + e.message });
    res.status(502).json({ error: 'Could not reach the payment provider. Please try again.' });
  }
});

// ---------------- Rider pays fare by mobile money (MoMo / Airtel / M-Pesa) ----------------
// Same model as card: the rider's phone gets a payment prompt, GoFair
// collects the fare, then pays the driver (fare minus commission) to their
// mobile money. Runs in simulation until the provider keys are set.
const MM_LABELS = { momo: 'MTN MoMo', airtel: 'Airtel Money', mpesa: 'M-Pesa', ecocash: 'EcoCash' };
app.post('/api/rider/fare/mobile/initiate', async (req, res) => {
  const { threadId, riderPhone, provider, payPhone } = req.body || {};
  const t = threads.get(threadId);
  if (!t || t.status !== 'accepted' || t.riderPhone !== riderPhone) {
    return res.status(400).json({ error: 'This trip is not ready for payment, or the details don\'t match.' });
  }
  const country = t.country || config.DEFAULT_COUNTRY;
  const supported = config.getCountry(country).mobileMoney || [];
  if (!supported.includes(provider)) return res.status(400).json({ error: 'That mobile money service is not available in this country.' });
  const phone = String(payPhone || riderPhone).trim();
  if (phone.replace(/\D/g, '').length < 9) return res.status(400).json({ error: 'Enter the mobile money number to pay from.' });
  const currency = config.getCountry(country).currency;
  const commissionRate = await passes.rateFor(t.driverId, await drivers.getEffectiveCommissionRate(t.serviceCategory || 'ride', t.vehicleType));
  const commission = Math.round(t.finalPrice * commissionRate * 100) / 100;
  if (t.business) return res.status(400).json({ error: `This ride is charged to ${t.business.name} — nothing to pay.` });
  const due = amountDue(t);
  const payment = await drivers.createCardFarePayment({ threadId, driverId: t.driverId, riderPhone, fareAmount: t.finalPrice, commission, currency });
  await drivers.updateCardFarePayment(payment.id, { method: provider });
  try {
    let result;
    if (provider === 'momo') result = await payments.momoRequestToPay({ amount: due, phoneNumber: phone, externalId: payment.id, payerMessage: 'GoFair trip fare', payeeNote: 'GoFair trip', country });
    else if (provider === 'airtel') result = await payments.airtelRequestToPay({ amount: due, phoneNumber: phone, reference: payment.id, country });
    else result = await payments.requestByProvider(provider, { amount: due, phoneNumber: phone, reference: payment.id });
    await drivers.updateCardFarePayment(payment.id, { provider_ref: result.providerReferenceId });
    const dsid = driverSocketsByDriverId.get(t.driverId);
    if (dsid) io.to(dsid).emit('trip:paymentPending', { threadId, method: MM_LABELS[provider], amount: due, currency });
    res.json({ paymentId: payment.id, simulated: !!result.simulated, amount: due, currency, label: MM_LABELS[provider] });
  } catch (e) {
    await drivers.updateCardFarePayment(payment.id, { status: 'failed', note: 'Could not start payment: ' + e.message });
    res.status(502).json({ error: 'Could not reach ' + MM_LABELS[provider] + '. Please try again or pay cash.' });
  }
});

// Frontend polls this after the rider completes (or is shown) the card
// checkout. On confirmed payment, this is also where the driver's payout
// (fare minus commission) actually gets triggered.
app.get('/api/rider/fare/pay/:paymentId/status', async (req, res) => {
  const payment = await drivers.getCardFarePayment(req.params.paymentId);
  if (!payment) return res.status(404).json({ error: 'Payment not found.' });

  if (payment.status !== 'pending') {
    return res.json({ status: payment.status });
  }
  const method = payment.method || 'card';
  try {
    let check;
    if (method === 'momo') check = await payments.momoGetStatus(payment.provider_ref);
    else if (method === 'airtel') check = await payments.airtelGetStatus(payment.provider_ref, (threads.get(payment.thread_id) || {}).country);
    else if (['mpesa', 'ecocash'].includes(method)) check = await payments.statusByProvider(method, payment.provider_ref);
    else check = await payments.flwVerifyByTxRef(payment.id);
    if (check.status === 'FAILED' && method !== 'card') {
      await drivers.updateCardFarePayment(payment.id, { status: 'failed', note: 'Rider did not approve, or not enough balance.' });
      const t0 = threads.get(payment.thread_id);
      const dsid0 = t0 && driverSocketsByDriverId.get(payment.driver_id);
      if (dsid0) io.to(dsid0).emit('trip:paymentFailed', { threadId: payment.thread_id });
      return res.json({ status: 'failed' });
    }
    if (check.status !== 'SUCCESSFUL') {
      return res.json({ status: 'pending' }); // keep polling — not yet paid or still processing
    }

    await drivers.updateCardFarePayment(payment.id, { status: 'paid', tx_ref: payment.id });

    const driver = await drivers.findById(payment.driver_id);
    try {
      const payout = await payments.flwPayoutToMobileMoney({
        amount: payment.payout_amount, currency: payment.currency,
        phoneNumber: driver.phone, country: driver.country, reference: `${payment.id}_payout`,
        narration: 'GoFair trip payout'
      });
      // (mobile money fares are paid out the same way: fare minus commission to the driver's number)
      await drivers.updateCardFarePayment(payment.id, { status: 'completed', transfer_ref: payout.transferId });
    } catch (e) {
      // The rider's card WAS charged successfully — this failure is on the payout side only.
      // Flagged clearly so an admin can pay the driver manually and investigate.
      await drivers.updateCardFarePayment(payment.id, { status: 'payout_failed', note: 'Driver payout failed: ' + e.message });
      return res.json({ status: 'payout_failed', amount: payment.fare_amount, currency: payment.currency });
    }

    // Same completion side-effects as the cash-payment trip:complete path
    const t = threads.get(payment.thread_id);
    if (t && t.status === 'accepted') {
      t.status = 'completed';
      const r = requests.get(t.requestId);
      await trips.recordTrip({
        requestId: t.requestId, threadId: t.id, riderPhone: payment.rider_phone, riderName: r?.riderName,
        driverId: payment.driver_id, driverName: t.driverName,
        serviceCategory: t.serviceCategory || 'ride', vehicleType: t.vehicleType, country: r?.country || config.DEFAULT_COUNTRY,
        currency: payment.currency,
        pickupName: r?.pickupName, dropName: r?.dropName, pickup: r?.pickup, drop: r?.drop, km: r?.km,
        finalPrice: payment.fare_amount, commissionAmount: payment.commission,
        commissionRate: payment.fare_amount ? payment.commission / payment.fare_amount : null,
        paymentMethod: method, status: 'completed', createdAt: r?.createdAt,
        ...priceCheckFields(t)
      });
      await finishPromo(t, r?.country || t.country, { creditDriver: false }).catch(e => console.warn('promo', e.message));
      await afterTripDone(t, r?.country || t.country, Number(payment.fare_amount));
      const driverSocketId = driverSocketsByDriverId.get(payment.driver_id);
      const receipt = tripReceipt({ ...t, finalPrice: payment.fare_amount }, { commission: payment.commission, paymentMethod: method, country: r?.country || t.country });
      const { commission: _c, driverKeeps: _k, ...riderReceipt } = receipt;
      if (driverSocketId) io.to(driverSocketId).emit('trip:completed', { threadId: t.id, price: payment.fare_amount, role: 'driver', paidByCard: true, receipt });
      if (t.riderSocketId) io.to(t.riderSocketId).emit('trip:completed', { threadId: t.id, price: payment.fare_amount, role: 'rider', driverName: t.driverName, paidByCard: true, receipt: riderReceipt });
    }
    res.json({ status: 'completed', payoutAmount: payment.payout_amount, currency: payment.currency });
  } catch (e) {
    res.json({ status: 'pending' }); // transient provider error — let the frontend retry on its next poll
  }
});

// ---------------- Wallet: admin-side ----------------

// Real, permanent trip history — replaces "no historical record exists
// anywhere" with an actual queryable list, for disputes, driver
// disagreements, or basic accounting.
app.get('/api/admin/trips', requireAdmin, async (req, res) => {
  res.json({ trips: await trips.listRecentTrips(200) });
});

// Admin-editable rates and commission — the actual point of the
// settings override system: change a price without a code deploy.
app.get('/api/admin/settings/rates', requireAdmin, async (req, res) => {
  const countries = Object.keys(config.COUNTRIES);
  const cats = categories.publicCategoryList();
  const rateRows = [];
  for (const code of countries) {
    const country = config.getCountry(code);
    for (const vehicleType of Object.keys(country.rates)) {
      const override = await settings.getRateOverride(code, vehicleType);
      rateRows.push({ country: code, vehicleType, base: (override || country.rates[vehicleType]).base, perKm: (override || country.rates[vehicleType]).perKm, isOverridden: !!override });
    }
  }
  const wasteRows = [];
  for (const code of countries) {
    const country = config.getCountry(code);
    if (!country.wasteRates) continue;
    const override = await settings.getWasteRateOverride(code);
    wasteRows.push({ country: code, collectionFee: (override || country.wasteRates).collectionFee, recyclingPerKg: (override || country.wasteRates).recyclingPerKg, isOverridden: !!override });
  }
  const commissionRows = [];
  for (const cat of cats) {
    for (const sub of cat.subTypes) {
      const rate = await drivers.getEffectiveCommissionRate(cat.code, sub.value);
      const override = await settings.getCommissionOverride(cat.code, sub.value);
      commissionRows.push({ category: cat.code, subType: sub.value, rate, isOverridden: override !== null });
    }
  }
  res.json({ rates: rateRows, wasteRates: wasteRows, commissions: commissionRows });
});

// How far the widening search reaches, per country and provider group.
app.get('/api/admin/settings/radii', requireAdmin, async (req, res) => {
  const rows = [];
  for (const code of config.ACTIVE_COUNTRIES) {
    for (const group of Object.keys(matching.DEFAULT_STEPS)) {
      const override = matching.cleanSteps(await settings.getSetting(`radius:${code}:${group}`));
      rows.push({ country: code, countryName: config.getCountry(code).name, group, label: matching.GROUP_LABELS[group],
        steps: override || matching.DEFAULT_STEPS[group], isOverridden: !!override });
    }
  }
  res.json({ rows, stepSeconds: Math.round(matching.STEP_MS / 1000) });
});
app.post('/api/admin/settings/radius', requireAdmin, async (req, res) => {
  const { country, group, steps } = req.body || {};
  const clean = matching.cleanSteps(steps);
  if (!config.isValidCountry(country) || !matching.DEFAULT_STEPS[group]) return res.status(400).json({ error: 'Unknown country or group.' });
  if (!clean) return res.status(400).json({ error: 'Give 1 to 5 distances in km, each bigger than the one before (for example 3, 6, 10).' });
  await settings.setSetting(`radius:${country}:${group}`, clean);
  res.json({ ok: true, steps: clean });
});
app.delete('/api/admin/settings/radius/:country/:group', requireAdmin, async (req, res) => {
  await settings.deleteSetting(`radius:${req.params.country}:${req.params.group}`);
  res.json({ ok: true });
});

// Price check: agreed prices vs the rate card, per country and vehicle,
// with a recommended new rate where they have drifted apart.
// Go-live checklist: which outside services are really connected and
// which still run in test (simulation) mode. Reports only on/off, never a
// key's value.
app.get('/api/admin/setup-status', requireAdmin, (req, res) => {
  const base = (process.env.PUBLIC_BASE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
  const on = (...names) => names.every(n => !!process.env[n]);
  const providerLive = { momo: payments.MOMO_ENABLED, airtel: payments.AIRTEL_ENABLED, mpesa: payments.MPESA_ENABLED, ecocash: payments.PAYNOW_ENABLED, card: payments.FLW_ENABLED };
  const label = { momo: 'MTN MoMo', airtel: 'Airtel Money', mpesa: 'M-Pesa', ecocash: 'EcoCash', card: 'Card / Flutterwave checkout' };
  const countries = config.ACTIVE_COUNTRIES.map(code => {
    const c = config.getCountry(code);
    const methods = (c.mobileMoney || []).concat(['card']);
    return {
      code, name: c.name,
      methods: methods.map(m => ({ method: m, label: label[m] || m, live: !!providerLive[m] })),
      checkoutMobileMoney: payments.checkoutOptionsFor(c.currency).includes(',')
    };
  });
  res.json({
    baseUrl: base,
    items: [
      { key: 'sms', group: 'SMS & basic phones', label: "SMS (Africa's Talking)", live: sms.SMS_ENABLED,
        detail: sms.SMS_ENABLED ? (process.env.AT_USERNAME === 'sandbox' ? 'Connected to the SANDBOX only: messages do not reach real phones.' : 'Sending real SMS.') : 'Test mode: SMS are only written to the server log. Phone-number checks are off.',
        howTo: ["Sign up at africastalking.com and create an app (one account covers most of your countries).", 'Top up SMS credit, then copy the username and API key.', 'On Render: Environment -> add AT_USERNAME and AT_API_KEY, then save (the app restarts).', 'Optional: request a sender ID (e.g. GOFAIR) per country and set AT_SENDER_ID.'] },
      { key: 'ussd', group: 'SMS & basic phones', label: 'USSD & SMS booking (basic phones)', live: sms.SMS_ENABLED,
        detail: sms.SMS_ENABLED ? 'SMS is on. Booking by USSD also needs a USSD code linked to the address below.' : 'Needs SMS switched on first.',
        howTo: ["In Africa's Talking: USSD -> request a service code per country (shared codes like *384*123# are cheapest).", `Set the USSD callback to ${base}/ussd`, `Set the incoming SMS callback (SMS -> Callback URLs) to ${base}/sms/inbound`] },
      { key: 'momo', group: 'Payments', label: 'MTN MoMo', live: payments.MOMO_ENABLED,
        detail: payments.MOMO_ENABLED ? 'Connected.' : 'Test mode: payments confirm themselves after a few seconds.',
        howTo: ['Register at momodeveloper.mtn.com, subscribe to Collections, then apply for production with MTN in each country.', 'Set MOMO_SUBSCRIPTION_KEY, MOMO_API_USER, MOMO_API_KEY and MOMO_TARGET_ENVIRONMENT on Render.'] },
      { key: 'airtel', group: 'Payments', label: 'Airtel Money', live: payments.AIRTEL_ENABLED,
        detail: payments.AIRTEL_ENABLED ? 'Connected.' : 'Test mode.',
        howTo: ['Register at developers.airtel.africa and request Collections for each country.', 'Set AIRTEL_CLIENT_ID, AIRTEL_CLIENT_SECRET and AIRTEL_ENVIRONMENT=production on Render.'] },
      { key: 'mpesa', group: 'Payments', label: 'M-Pesa Kenya (Safaricom Daraja)', live: payments.MPESA_ENABLED,
        detail: payments.MPESA_ENABLED ? 'Connected.' : 'Test mode.',
        howTo: ['Create an app at developer.safaricom.co.ke and go live with your paybill or till number.', 'Set MPESA_CONSUMER_KEY, MPESA_CONSUMER_SECRET, MPESA_SHORTCODE, MPESA_PASSKEY and MPESA_ENVIRONMENT=production.', `Payment results come back to ${base}/webhooks/mpesa/callback`] },
      { key: 'ecocash', group: 'Payments', label: 'EcoCash Zimbabwe (Paynow)', live: payments.PAYNOW_ENABLED,
        detail: payments.PAYNOW_ENABLED ? 'Connected.' : 'Test mode.',
        howTo: ['Open a merchant account at paynow.co.zw and create an integration (Settings -> Integrations).', 'Set PAYNOW_INTEGRATION_ID, PAYNOW_INTEGRATION_KEY and PAYNOW_AUTH_EMAIL on Render.', 'Test with a small real payment before telling customers.'] },
      { key: 'card', group: 'Payments', label: 'Cards + mobile money on Flutterwave checkout', live: payments.FLW_ENABLED,
        detail: payments.FLW_ENABLED ? 'Connected. Riders in Uganda, Rwanda, Zambia, Ghana, Tanzania and Kenya also see local mobile money on the checkout page, if switched on in your Flutterwave account.' : 'Test mode. One Flutterwave account also covers mobile money where GoFair has no direct telco contract (e.g. Tanzania M-Pesa and Tigo Pesa).',
        howTo: ['Open a business account at flutterwave.com and complete KYC.', 'Switch on card and mobile-money collections for each country in the Flutterwave dashboard.', 'Set FLUTTERWAVE_SECRET_KEY on Render.'] },
      { key: 'android', group: 'Google Play', label: 'Android app linked to the website', live: on('ANDROID_CERT_SHA256'),
        detail: on('ANDROID_CERT_SHA256') ? 'Google Play signing key added: the Play Store app opens full screen.' : 'Your upload key is built in. After the first Play upload, add Google Play signing key, or the Play Store app shows a browser bar.',
        howTo: ['See android/PLAY_STORE.md in the code for the full steps.', 'Copy the SHA-256 fingerprint from Play Console -> Setup -> App signing into ANDROID_CERT_SHA256 on Render.'] },
      { key: 'base', group: 'Basics', label: 'Public web address set', live: on('PUBLIC_BASE_URL'),
        detail: on('PUBLIC_BASE_URL') ? process.env.PUBLIC_BASE_URL : `Not set; links in SMS use ${base}.`,
        howTo: ['Set PUBLIC_BASE_URL=https://gofair-app.onrender.com (or your own domain) on Render.'] },
      { key: 'trial', group: 'Basics', label: 'Free trial mode off (drivers pay commission)', live: process.env.FREE_TRIAL_MODE !== 'true',
        detail: process.env.FREE_TRIAL_MODE === 'true' ? 'Free trial is ON: drivers are not charged commission.' : 'Commission is being charged.',
        howTo: ['Remove FREE_TRIAL_MODE on Render when you are ready to charge commission.'] }
    ],
    countries
  });
});

// ---- Account deletion (Google Play requirement) ----
app.post('/api/account/delete-request', async (req, res) => {
  const r = await accounts.requestDeletion(req.body || {}).catch(() => ({ error: 'Could not save your request. Please try again.' }));
  if (r.error) return res.status(400).json(r);
  res.json(r);
});
app.get('/api/admin/deletion-requests', requireAdmin, async (req, res) => res.json({ requests: await accounts.list(req.query.status || 'open') }));
app.post('/api/admin/deletion-requests/:id/done', requireAdmin, async (req, res) => { await accounts.markDone(req.params.id); res.json({ ok: true }); });

// ---- Driver recruitment page (/drive.html) ----
app.get('/api/config/drive', async (req, res) => {
  const passCfg = await passes.config().catch(() => ({ enabled: false, prices: {} }));
  const carRate = await drivers.getEffectiveCommissionRate('ride', 'car').catch(() => null);
  const motoRate = await drivers.getEffectiveCommissionRate('ride', 'motorcycle').catch(() => null);
  res.json({
    freeTrial: process.env.FREE_TRIAL_MODE === 'true',
    countries: config.ACTIVE_COUNTRIES.map(code => {
      const c = config.getCountry(code);
      return {
        code, name: c.name, flag: c.flag, currency: c.currency,
        commissionPct: carRate != null ? Math.round(carRate * 1000) / 10 : null,
        motoCommissionPct: motoRate != null ? Math.round(motoRate * 1000) / 10 : null,
        pass: passCfg.enabled && passCfg.prices[code] ? passCfg.prices[code] : null,
        documents: Object.values(c.documentLabels || {}),
        mobileMoney: c.mobileMoney || []
      };
    })
  });
});

// Sends one real test SMS so the owner can see it arrive.
app.post('/api/admin/setup/test-sms', requireAdmin, async (req, res) => {
  const { phone, country } = req.body || {};
  if (!phone || !config.isValidCountry(country)) return res.status(400).json({ error: 'Enter a phone number and pick its country.' });
  const r = await sms.sendSms([phone], 'GoFair test message: SMS is working.', country);
  if (r.simulated) return res.json({ ok: false, note: 'SMS is in test mode, so nothing was sent. Add AT_USERNAME and AT_API_KEY on Render first.' });
  res.json({ ok: r.sent > 0, note: r.sent > 0 ? 'Sent. It should arrive within a minute.' : "Africa's Talking did not accept the message: " + (r.error || 'check your SMS credit and the number.') });
});

app.get('/api/admin/price-check', requireAdmin, async (req, res) => {
  try { res.json(await pricecheck.priceCheck()); }
  catch (e) { console.error('price-check', e); res.status(500).json({ error: 'Could not run the price check.' }); }
});

app.post('/api/admin/settings/rate', requireAdmin, async (req, res) => {
  const { country, vehicleType, base, perKm } = req.body || {};
  if (!config.isValidCountry(country) || !vehicleType || !base || !perKm) return res.status(400).json({ error: 'Missing or invalid fields' });
  await settings.setRateOverride(country, vehicleType, Number(base), Number(perKm));
  res.json({ ok: true });
});

app.post('/api/admin/settings/waste-rate', requireAdmin, async (req, res) => {
  const { country, collectionFee, recyclingPerKg } = req.body || {};
  if (!config.isValidCountry(country) || collectionFee == null || recyclingPerKg == null) return res.status(400).json({ error: 'Missing or invalid fields' });
  await settings.setWasteRateOverride(country, Number(collectionFee), Number(recyclingPerKg));
  res.json({ ok: true });
});

app.post('/api/admin/settings/commission', requireAdmin, async (req, res) => {
  const { category, subType, rate } = req.body || {};
  if (!categories.isValidCategory(category) || !categories.isValidSubType(category, subType) || rate == null || rate < 0 || rate > 1) {
    return res.status(400).json({ error: 'Missing or invalid fields — rate must be between 0 and 1' });
  }
  await settings.setCommissionOverride(category, subType, Number(rate));
  res.json({ ok: true });
});

app.delete('/api/admin/settings/:type/:country/:key?', requireAdmin, async (req, res) => {
  const { type, country, key } = req.params;
  if (type === 'rate') await settings.deleteSetting(`rate:${country}:${key}`);
  else if (type === 'waste-rate') await settings.deleteSetting(`wasteRate:${country}`);
  else if (type === 'commission') await settings.deleteSetting(`commission:${country}:${key}`); // 'country' param reused as category here
  else return res.status(400).json({ error: 'Unknown setting type' });
  res.json({ ok: true });
});

app.get('/api/admin/topups', requireAdmin, async (req, res) => {
  res.json({ topups: await drivers.listPendingTopups() });
});

app.post('/api/admin/topups/:driverId/:topupId/confirm', requireAdmin, async (req, res) => {
  const result = await drivers.decideTopup(req.params.driverId, req.params.topupId, true, req.body?.note);
  if (result.error) return res.status(404).json({ error: result.error });
  await broadcastWalletUpdate(req.params.driverId, result.driver);
  res.json({ wallet: await drivers.walletView(result.driver) });
});

app.post('/api/admin/topups/:driverId/:topupId/reject', requireAdmin, async (req, res) => {
  const result = await drivers.decideTopup(req.params.driverId, req.params.topupId, false, req.body?.note || 'Could not verify this transaction.');
  if (result.error) return res.status(404).json({ error: result.error });
  await broadcastWalletUpdate(req.params.driverId, result.driver);
  res.json({ wallet: await drivers.walletView(result.driver) });
});

// ---- In-memory state (rides + negotiations — short-lived by nature) ----
const requests = new Map();
const threads = new Map();
const driverSocketsByDriverId = new Map(); // driverId -> current socket.id, for pushing instant wallet/status updates
const riderSocketsByPhone = new Map();     // rider phone -> current socket.id (booked rides, reconnects)

// Up to 2 stops between pickup and destination: [{ latlng:[lat,lng], name }]
function cleanStops(stops) {
  if (!Array.isArray(stops)) return [];
  return stops.slice(0, 2).map(s => {
    const ll = s && Array.isArray(s.latlng) ? s.latlng.map(Number) : null;
    if (!ll || ll.length !== 2 || !ll.every(Number.isFinite) || Math.abs(ll[0]) > 90 || Math.abs(ll[1]) > 180) return null;
    return { latlng: ll, name: String(s.name || 'Stop').slice(0, 120) };
  }).filter(Boolean);
}

let counter = 1;
function nextId(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${(counter++).toString(36)}`;
}

// ---------------- Stopped-ride safety check ----------------
// Once a ride has started, if the driver's phone shows no real movement
// (more than ~60 m) for STOP_ALERT_MINUTES (default 10), the rider gets an
// in-app check: "Your ride has stopped for a while — are you okay?" with
// buttons to call emergency services or GoFair support, or tap "I'm okay".
const STOP_ALERT_MS = (Number(process.env.STOP_ALERT_MINUTES) || 10) * 60 * 1000;
const STOP_MOVE_METERS = 60;

function metersBetween(a, b) {
  const R = 6371000, toRad = d => d * Math.PI / 180;
  const dLat = toRad(b.lat - a.lat), dLng = toRad(b.lng - a.lng);
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}

function noteDriverMovement(t, lat, lng) {
  t.lastDriverPos = { lat, lng, at: Date.now() };
  if (!t.started) return;
  // Off-route check: two readings in a row far from the pickup→destination line.
  if (t.drop && !t.routeAlertSent && (t.serviceCategory || 'ride') === 'ride') {
    if (extras.isOffRoute({ lat, lng }, t.pickup, t.drop, t.stops)) {
      t.offRouteCount = (t.offRouteCount || 0) + 1;
      if (t.offRouteCount >= 2) { t.routeAlertSent = true; sendSafetyCheck(t, 'route'); }
    } else t.offRouteCount = 0;
  }
  if (!t.lastMove || t.lastMove.lat === null || metersBetween(t.lastMove, { lat, lng }) > STOP_MOVE_METERS) {
    t.lastMove = { lat, lng, at: Date.now() };
    t.stopAlertSent = false; // moving again — a later stop can trigger a fresh check
  }
}

function trackLink(t) {
  const base = (process.env.PUBLIC_BASE_URL || 'https://gofair-app.onrender.com').replace(/\/$/, '');
  return `${base}/track.html?trip=${t.id}`;
}

// Texts the rider's trusted contacts (if they shared any for this trip).
async function smsTrustedContacts(t, message) {
  if (!t.trustedContacts || !t.trustedContacts.length) return { sent: 0 };
  return sms.sendSms(t.trustedContacts.map(c => c.phone), message, t.country);
}

// "Is everything okay?" — reason 'stop' (not moving) or 'route' (far off the expected route).
function sendSafetyCheck(t, reason) {
  const now = Date.now();
  growth.driverEvent(t.driverId, reason === 'route' ? 'route' : 'stopped_alert').catch(() => {});
  const country = config.getCountry(t.country || config.DEFAULT_COUNTRY);
  const minutes = t.lastMove ? Math.round((now - t.lastMove.at) / 60000) : 0;
  const riderOnline = t.riderSocketId && io.sockets.sockets.get(t.riderSocketId);
  if (riderOnline) {
    io.to(t.riderSocketId).emit('trip:safetyCheck', {
      threadId: t.id, reason, minutes,
      emergencyNumber: country.emergencyNumber || null,
      supportPhone: process.env.SUPPORT_PHONE_NUMBER || null
    });
  } else {
    const what = reason === 'route' ? 'Ride went far off the expected route' : `Ride stopped for ${minutes} min`;
    raiseStoppedRideReport(t, `${what} and the rider's app is offline.`);
    smsTrustedContacts(t, `GoFair safety alert: ${t.riderName || 'Your contact'}'s ride ${reason === 'route' ? 'has gone off its expected route' : 'has not moved for ' + minutes + ' minutes'} and we can't reach them in the app. Driver ${t.driverName || ''} ${t.vehiclePlate || ''}. Live trip: ${trackLink(t)}`);
    if (t.riderPhone) sms.sendSms([t.riderPhone], `GoFair: Is everything okay on your ride? If you need help call ${country.emergencyNumber || 'emergency services'}${process.env.SUPPORT_PHONE_NUMBER ? ' or GoFair on ' + process.env.SUPPORT_PHONE_NUMBER : ''}. If all is fine, ignore this message.`, t.country);
  }
}

async function raiseStoppedRideReport(t, reason) {
  const r = requests.get(t.requestId);
  const pos = t.lastDriverPos ? ` Last driver location: https://maps.google.com/?q=${t.lastDriverPos.lat},${t.lastDriverPos.lng}` : '';
  const car = [t.vehicleColor, t.vehicleModel, t.vehiclePlate].filter(Boolean).join(' ');
  const msg = `STOPPED RIDE ALERT — ${reason} Driver: ${t.driverName || '?'} (${t.driverPhone || 'no phone'})${car ? ', ' + car : ''}. ` +
    `Rider: ${t.riderName || r?.riderName || ''} ${t.riderPhone || ''}. Trip ${t.id}.${pos}`;
  try { await drivers.createSupportReport({ reporterRole: 'rider', reporterPhone: t.riderPhone, threadId: t.id, message: msg }); }
  catch (e) { console.error('stopped-ride report failed', e); }
  const kind = /CRASH/.test(reason) ? 'crash' : /need help/i.test(reason) ? 'help' : /route/i.test(reason) ? 'route' : 'stopped';
  const at = t.lastDriverPos || latLngOf(t.pickup);
  if (at) growth.recordIncident({ lat: at.lat, lng: at.lng, kind, country: t.country, threadId: t.id, driverId: t.driverId })
    .then(() => growth.clearIncidentCache(t.country)).catch(() => {});
  if (kind === 'help') growth.driverEvent(t.driverId, 'help').catch(() => {});
  safetydesk.raise({ kind, t, lat: at?.lat, lng: at?.lng, message: msg, trackUrl: trackLink(t), sendSms: sms.sendSms })
    .then(a => { if (a && !a.repeat) io.to('admin:safety').emit('safety:alert', { id: a.id, kind }); })
    .catch(e => console.warn('safety desk', e.message));
}

setInterval(() => {
  const now = Date.now();
  for (const t of threads.values()) {
    if (t.status !== 'accepted' || !t.started || t.stopAlertSent || !t.lastMove) continue;
    if (now - t.lastMove.at < STOP_ALERT_MS) continue;
    t.stopAlertSent = true;
    sendSafetyCheck(t, 'stop');
  }
}, 30000);

// ---------------- Booked rides: helpers and scheduler ----------------
function fmtWhen(b) {
  const tz = config.getCountry(b.country).timezone || 'Africa/Kampala';
  return new Intl.DateTimeFormat('en-GB', { timeZone: tz, weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(new Date(b.scheduledAt));
}
async function bookingViewForDrivers(b) {
  let riderStats = null;
  try { riderStats = await extras.riderStats(b.riderPhone); } catch (e) {}
  return {
    id: b.id, riderName: b.riderName, pickup: b.pickup, drop: b.drop, stops: b.stops, pickupName: b.pickupName, dropName: b.dropName,
    km: b.km, proposedFare: b.proposedFare, vehicleType: b.vehicleType, serviceCategory: b.serviceCategory, carTypeNote: b.carTypeNote,
    scheduledAt: b.scheduledAt, status: b.status, driverId: b.driverId, finalPrice: b.finalPrice, riderStats,
    passengerName: b.passenger ? b.passenger.name : null, recipientName: b.recipient ? b.recipient.name : null,
    currency: config.getCountry(b.country).currency
  };
}
function notifyRider(phone, event, payload, smsText, country) {
  const sid = riderSocketsByPhone.get(phone);
  const online = sid && io.sockets.sockets.get(sid);
  if (online) io.to(sid).emit(event, payload);
  if (smsText) sms.sendSms([phone], smsText, country);
  if (payload?.message) push.notifyRider(phone, { kind: 'booking', title: 'GoFair', body: payload.message, tag: payload.booking?.id || 'gofair', url: '/', ttl: 3600 }).catch(() => {});
}
async function notifyDriver(driverId, event, payload, smsText) {
  const sid = driverSocketsByDriverId.get(driverId);
  if (sid && io.sockets.sockets.get(sid)) io.to(sid).emit(event, payload);
  if (payload?.message) push.notifyDriver(driverId, { kind: 'booking', title: 'GoFair', body: payload.message, tag: payload.booking?.id || 'gofair', url: '/?provider=1', ttl: 3600 }).catch(() => {});
  if (smsText) {
    const d = await drivers.findById(driverId).catch(() => null);
    if (d) sms.sendSms([d.phone], smsText, d.country);
  }
}
async function bookingDriver(socket, id) {
  if (socket.data.role !== 'driver' || !socket.data.approved) return { error: 'Only approved drivers can take bookings.' };
  const driver = await drivers.findById(socket.data.driverId);
  const b = await bookings.get(id);
  if (!driver || !b) return { error: 'Booking not found.' };
  const offers = socket.data.offerings || [];
  if (!offers.some(o => o.category === b.serviceCategory && o.subType === b.vehicleType) || b.country !== driver.country) {
    return { error: 'This booking is for a different service or country.' };
  }
  if (!drivers.hasSufficientBalance(driver, b.serviceCategory)) return { error: 'Top up your wallet before taking bookings.' };
  return { driver, booking: b };
}
async function afterBookingConfirmed(b, riderLine) {
  const cur = config.getCountry(b.country).currency;
  const when = fmtWhen(b);
  io.to(driverRoom(b.country, b.serviceCategory, b.vehicleType)).emit('booking:removed', { id: b.id });
  notifyRider(b.riderPhone, 'booking:update', { booking: b, message: `Booked! ${riderLine} — ${cur} ${Number(b.finalPrice).toLocaleString()} on ${when}.` },
    `GoFair: your ride on ${when} is confirmed with ${b.driverName} for ${cur} ${Number(b.finalPrice).toLocaleString()}.`, b.country);
  await notifyDriver(b.driverId, 'booking:update', { booking: await bookingViewForDrivers(b), message: `Booking confirmed: ${when}, ${cur} ${Number(b.finalPrice).toLocaleString()}. Pickup: ${b.pickupName || 'see map'}.` },
    `GoFair: booking confirmed for ${when}, ${cur} ${Number(b.finalPrice).toLocaleString()}. Pickup: ${b.pickupName || 'see app'}.`);
  if (b.passenger) sms.sendSms([b.passenger.phone], `${b.riderName || 'Someone'} booked a GoFair ride for you on ${when} from ${b.pickupName || 'the pickup'}. Driver: ${b.driverName}. We'll text your trip code about 15 minutes before.`, b.country);
  if (b.recipient) sms.sendSms([b.recipient.phone], `${b.riderName || 'Someone'} booked a GoFair delivery to you for ${when}. Courier: ${b.driverName}. We'll text again when it's on the way.`, b.country);
}

// A person the customer named: the passenger of a ride booked for someone
// else, or who receives a delivery. Phone is required, name optional.
function cleanContact(c, fallbackName) {
  if (!c || !c.phone) return null;
  const phone = String(c.phone).replace(/[^\d+ ]/g, '').trim().slice(0, 20);
  if (phone.replace(/\D/g, '').length < 9) return null;
  return { name: String(c.name || fallbackName).replace(/\s+/g, ' ').trim().slice(0, 60) || fallbackName, phone };
}
// Texts the people a booking names once they have a driver: the passenger
// gets the trip code, the delivery recipient gets the courier's details.
function smsNamedPeople(t, bookerName, country) {
  const car = [t.vehicleColor, t.vehicleModel, t.vehiclePlate].filter(Boolean).join(' ');
  if (t.passenger) {
    sms.sendSms([t.passenger.phone], `${bookerName || 'Someone'} booked a GoFair ride for you. Driver: ${t.driverName}${car ? ', ' + car : ''}, ${t.driverPhone || ''}. Give the driver this trip code when you get in: ${t.startCode || '-'}. Follow: ${trackLink(t)}`, country);
  }
  if (t.recipient) {
    sms.sendSms([t.recipient.phone], `${bookerName || 'Someone'} is sending you a delivery with GoFair${t.dropName ? ' to ' + t.dropName : ''}. Courier: ${t.driverName}${car ? ', ' + car : ''}, ${t.driverPhone || ''}. Follow: ${trackLink(t)}`, country);
  }
}

function driverMatchedPayload(t) {
  return {
    threadId: t.id, price: t.finalPrice, role: 'driver', counterpartName: t.riderName || 'Rider',
    counterpartPhone: t.ussd ? t.riderPhone : livePhone(t.riderPhone), pickup: t.pickup, drop: t.drop, pickupName: t.pickupName, dropName: t.dropName,
    km: t.km, requiresStartCode: !!t.startCode, stops: t.stops || [], fromBooking: !!t.fromBooking,
    ...(t.passenger ? { counterpartName: t.passenger.name, counterpartPhone: livePhone(t.passenger.phone), bookedBy: { name: t.riderName, phone: t.riderPhone } } : {}),
    recipient: t.recipient ? { name: t.recipient.name, phone: livePhone(t.recipient.phone) } : null
  };
}
function riderMatchedPayload(t) {
  return {
    startCode: t.startCode || null, threadId: t.id, price: t.finalPrice, role: 'rider', counterpartName: t.driverName,
    counterpartPhone: livePhone(t.driverPhone), vehiclePlate: t.vehiclePlate, vehicleModel: t.vehicleModel, vehicleColor: t.vehicleColor,
    serviceCategory: t.serviceCategory || 'ride', vehicleType: t.vehicleType,
    negotiationLabel: categories.getCategory(t.serviceCategory || 'ride').negotiationLabel,
    moneyDirection: categories.moneyDirectionFor(t.serviceCategory || 'ride', t.vehicleType), fromBooking: !!t.fromBooking,
    passenger: t.passenger || null, recipient: t.recipient || null
  };
}

// 15 minutes before pickup the booking becomes a normal live trip.
async function activateBooking(b) {
  const d = await drivers.findById(b.driverId);
  if (!d) { await bookings.setStatus(b.id, 'cancelled'); return; }
  const reqId = nextId('req'), threadId = nextId('thr');
  const driverSocketId = driverSocketsByDriverId.get(d.id) || null;
  const riderSocketId = riderSocketsByPhone.get(b.riderPhone) || null;
  // No entry in the open-requests list: it's already matched, exactly like a normal trip after acceptance.
  const t = {
    id: threadId, requestId: reqId, driverSocketId, driverName: d.fullName, driverPhone: d.phone, driverId: d.id,
    vehiclePlate: d.vehiclePlate, vehicleModel: d.vehicleModel, vehicleColor: d.vehicleColor,
    pricingModel: 'negotiate', serviceCategory: b.serviceCategory, vehicleType: b.vehicleType,
    offers: [{ by: 'driver', price: b.finalPrice, ts: Date.now() }], status: 'accepted', finalPrice: b.finalPrice,
    riderSocketId, riderPhone: b.riderPhone, riderName: b.riderName, country: b.country,
    pickup: b.pickup, drop: b.drop, stops: b.stops, pickupName: b.pickupName, dropName: b.dropName, km: b.km,
    fromBooking: b.id, createdAt: b.createdAt,
    passenger: b.serviceCategory === 'ride' ? b.passenger || null : null,
    recipient: b.serviceCategory === 'delivery' ? b.recipient || null : null
  };
  if (b.serviceCategory === 'ride') { t.startCode = String(crypto.randomInt(1000, 10000)); t.codeAttempts = 0; }
  threads.set(threadId, t);
  smsNamedPeople(t, b.riderName, b.country);
  await bookings.setStatus(b.id, 'active', { threadId });
  if (driverSocketId) io.to(driverSocketId).emit('ride:matched', driverMatchedPayload(t));
  if (riderSocketId) io.to(riderSocketId).emit('ride:matched', riderMatchedPayload(t));
  push.notifyDriver(d.id, { kind: 'trip', title: 'Booked trip starting', body: `Pick up ${b.riderName || 'your customer'} at ${b.pickupName || 'the pickup'} in about 15 minutes.`, tag: threadId, url: '/?provider=1', ttl: 900 }).catch(() => {});
  push.notifyRider(b.riderPhone, { kind: 'trip', title: 'Your booked ride', body: `${d.fullName} is getting ready to pick you up. Open GoFair for your trip code.`, tag: threadId, url: '/', ttl: 900 }).catch(() => {});
}

// When someone opens the app after their booking went live, hand them the trip.
function reattachBookedTrips(socket, who) {
  for (const t of threads.values()) {
    if (!t.fromBooking || t.status !== 'accepted') continue;
    if (who === 'rider' && t.riderPhone === socket.data.riderPhone) {
      t.riderSocketId = socket.id;
      const r = requests.get(t.requestId); if (r) r.riderSocketId = socket.id;
      socket.emit('ride:matched', riderMatchedPayload(t));
      if (t.started) socket.emit('trip:started', { threadId: t.id, vehicleType: t.vehicleType });
    }
    if (who === 'driver' && t.driverId === socket.data.driverId) {
      t.driverSocketId = socket.id;
      socket.emit('ride:matched', driverMatchedPayload(t));
    }
  }
}

setInterval(async () => {
  try {
    const { confirmed, expired } = await bookings.dueWork();
    for (const b of expired) {
      notifyRider(b.riderPhone, 'booking:update', { booking: b, message: `No driver took your booked ride for ${fmtWhen(b)}. Try requesting a ride now, or a higher fare next time.` },
        `GoFair: sorry, no driver accepted your booked ride for ${fmtWhen(b)}. Open GoFair to request a ride now.`, b.country);
      io.to(driverRoom(b.country, b.serviceCategory, b.vehicleType)).emit('booking:removed', { id: b.id });
    }
    const now = Date.now();
    for (const b of confirmed) {
      const minsLeft = (b.scheduledAt - now) / 60000;
      if (minsLeft <= 15) { await bookings.markReminded(b.id, 15); await activateBooking(b); continue; }
      if (minsLeft <= 60 && !b.reminded60) {
        await bookings.markReminded(b.id, 60);
        notifyRider(b.riderPhone, 'booking:update', { booking: b, message: `Reminder: your ride with ${b.driverName} is at ${fmtWhen(b)}.` },
          `GoFair reminder: your ride with ${b.driverName} is at ${fmtWhen(b)}. Pickup: ${b.pickupName || 'as booked'}.`, b.country);
        notifyDriver(b.driverId, 'booking:update', { booking: await bookingViewForDrivers(b), message: `Reminder: booked pickup at ${fmtWhen(b)} — ${b.pickupName || 'see map'}.` },
          `GoFair reminder: booked pickup at ${fmtWhen(b)}, ${b.pickupName || 'see app'}. Open GoFair 15 minutes before.`);
      }
    }
  } catch (e) { console.warn('booking scheduler error', e.message); }
}, 30000);

// What both phones show when a trip ends — the total to pay, and the details.
function tripReceipt(t, { commission = null, paymentMethod = 'cash', country } = {}) {
  const c = config.getCountry(country || t.country || config.DEFAULT_COUNTRY);
  const total = Number(t.finalPrice) || 0;
  const now = Date.now();
  return {
    tripId: t.id, total, currency: c.currency, paymentMethod,
    serviceCategory: t.serviceCategory || 'ride', vehicleType: t.vehicleType || null,
    pickupName: t.pickupName || null, dropName: t.dropName || null, stops: (t.stops || []).map(s => s.name),
    km: t.km != null ? Math.round(Number(t.km) * 10) / 10 : null,
    startedAt: t.startedAt || null, endedAt: now,
    minutes: t.startedAt ? Math.max(1, Math.round((now - t.startedAt) / 60000)) : null,
    driverName: t.driverName || null, driverPhone: pastPhone(t.driverPhone || null),
    vehicle: [t.vehicleColor, t.vehicleModel, t.vehiclePlate].filter(Boolean).join(' ') || null,
    riderName: t.riderName || null, riderPhone: pastPhone(t.riderPhone || null),
    commission: commission != null ? Number(commission) : null,
    driverKeeps: commission != null ? Math.round((total - Number(commission)) * 100) / 100 : null,
    insuredBy: t.insured ? t.insured.insurer : null, policyNumber: t.insured ? t.insured.policyNumber : null,
    discount: t.promoApplied ? t.promoApplied.discount : 0, promoCode: t.promoApplied ? t.promoApplied.code : null,
    businessName: t.business ? t.business.name : null,
    toPay: t.business ? 0 : Math.max(0, Math.round((total - (t.promoApplied ? t.promoApplied.discount : 0)) * 100) / 100)
  };
}

// What the rider actually pays: fare minus any promo discount (GoFair pays the rest).
function promoDiscountFor(t) {
  if (!t.promo) return 0;
  const fare = Number(t.finalPrice) || 0;
  let d = t.promo.kind === 'percent' ? fare * t.promo.value / 100 : t.promo.value;
  if (t.promo.maxDiscount != null) d = Math.min(d, t.promo.maxDiscount);
  return Math.max(0, Math.min(fare, Math.round(d * 100) / 100));
}
// Shared after every completed trip: insurance record, advance repayment, food order status.
async function afterTripDone(t, country, fare) {
  const currency = config.getCountry(country || config.DEFAULT_COUNTRY).currency;
  t.insured = await insurance.recordCoveredTrip({ t, country, fare, currency }).catch(e => { console.warn('insurance', e.message); return null; });
  const rep = await advances.collect(t.driverId, fare, t.id).catch(e => { console.warn('advance', e.message); return null; });
  if (rep) {
    const sid = driverSocketsByDriverId.get(t.driverId);
    if (sid) io.to(sid).emit('advance:repaid', { ...rep, currency });
  }
  if (t.foodOrderId) await foodDelivered(t).catch(e => console.warn('food', e.message));
  if (t.riderPhone && !t.business) {
    const earned = await customer.earnPoints(t.riderPhone, amountDue(t) || fare, currency).catch(() => null);
    if (earned) { const sid = riderSocketsByPhone.get(t.riderPhone); if (sid) io.to(sid).emit('rewards:earned', earned); }
  }
}
function amountDue(t) { return t.business ? 0 : Math.max(0, Math.round(((Number(t.finalPrice) || 0) - promoDiscountFor(t)) * 100) / 100); }
// Records the promo use; for cash trips GoFair adds the discount to the driver's wallet.
async function finishPromo(t, country, { creditDriver }) {
  if (!t.promo || t.business) return;
  const discount = promoDiscountFor(t);
  if (!(discount > 0)) return;
  t.promoApplied = { code: t.promo.code, discount };
  const currency = config.getCountry(country || config.DEFAULT_COUNTRY).currency;
  await growth.redeemPromo({ code: t.promo.code, riderPhone: t.riderPhone, threadId: t.id, driverId: t.driverId, discount, currency });
  await pool.query('UPDATE trips SET promo_code = $2, discount_amount = $3 WHERE thread_id = $1', [t.id, t.promo.code, discount]).catch(() => {});
  if (creditDriver) {
    await growth.creditWallet(t.driverId, discount, `GoFair promo ${t.promo.code} — paid for the customer's discount`, 'promo');
    const d = await drivers.findById(t.driverId);
    if (d) await broadcastWalletUpdate(t.driverId, d);
  }
}
function latLngOf(p) {
  if (!p) return null;
  if (Array.isArray(p)) return { lat: Number(p[0]), lng: Number(p[1]) };
  if (p.lat != null) return { lat: Number(p.lat), lng: Number(p.lng) };
  return null;
}
const driverLivePos = new Map(); // driverId -> { lat, lng, at }
const RIDE_PREFS = ['quiet', 'ac', 'luggage', 'child_seat', 'pet', 'wheelchair'];
// Phone number privacy: 'show' (always), 'during_trip' (only while a trip is on), 'hidden' (in-app calls only).
let PHONE_PRIVACY = 'during_trip';
async function loadPhonePrivacy() { const v = await settings.getSetting('phonePrivacy').catch(() => null); if (['show', 'during_trip', 'hidden'].includes(v)) PHONE_PRIVACY = v; }
const livePhone = (p) => PHONE_PRIVACY === 'hidden' ? null : p;   // during a trip
const pastPhone = (p) => PHONE_PRIVACY === 'show' ? p : null;     // after a trip (receipts, history)
const matchTimes = [];           // { country, category, minutes, at } — recent request → match times

function requestPublicView(r) {
  return {
    id: r.id, riderName: r.riderName, pickup: r.pickup, drop: r.drop,
    pickupName: r.pickupName, dropName: r.dropName, proposedFare: r.proposedFare,
    vehicleType: r.vehicleType, serviceCategory: r.serviceCategory || 'ride', carTypeNote: r.carTypeNote || null,
    country: r.country, km: r.km, status: r.status, createdAt: r.createdAt,
    riderStats: r.riderStats || null, stops: r.stops || [], passengerName: r.passenger ? r.passenger.name : null, recipientName: r.recipient ? r.recipient.name : null,
    womenOnly: !!r.womenOnly, pickupNote: r.pickupNote || null, riderPhotoVerified: !!r.riderPhotoVerified, foodOrder: !!r.foodOrderId, prefs: r.prefs || [],
    fairGuide: r.fairGuide || null, phoneBooking: r.ussd ? (r.via || 'ussd') : null,
    riskPickup: r.riskPickup || 0, riskDrop: r.riskDrop || 0, hasPromo: !!r.promo, businessName: r.business ? r.business.name : null,
    scheduledAt: r.scheduledAt || null
  };
}
function threadPublicView(t) {
  return {
    id: t.id, requestId: t.requestId, driverName: t.driverName,
    vehiclePlate: t.vehiclePlate, vehicleModel: t.vehicleModel, vehicleColor: t.vehicleColor,
    pricingModel: t.pricingModel, serviceCategory: t.serviceCategory, vehicleType: t.vehicleType,
    negotiationLabel: categories.getCategory(t.serviceCategory || 'ride').negotiationLabel,
    moneyDirection: categories.moneyDirectionFor(t.serviceCategory || 'ride', t.vehicleType),
    offers: t.offers, status: t.status
  };
}
function driverRoom(country, category, subType) {
  return `driver:${country}:${category}:${subType}`;
}

// ---------------- Fare suggestion: base + time-of-day + live demand ----------------
// Mirrors the client-side formula in public/index.html so the two stay in
// sync, but only this server-side version factors in real-time demand and
// a rider's cancellation penalty — the client can't see either of those.

// What a finished negotiation tells the Price check: the rate-card fare,
// the rider's opening offer, and how many counter-offers came after the
// driver's first reply.
function priceCheckFields(t) {
  if (!t || (t.pricingModel && t.pricingModel !== 'negotiate')) return {};
  return { listFare: t.listFare, proposedFare: t.proposedFare, offerCount: Array.isArray(t.offers) ? Math.max(0, t.offers.length - 1) : null };
}

// Lowest price a rider may offer, as a share of the plain rate-card
// fare (MIN_OFFER_SHARE, default 0.8 = 80%). Offers far below what taxis
// charge just sit unanswered because drivers won't take them; this keeps
// room to haggle without letting a request go out at a price no driver
// will accept. Only for negotiated rides, deliveries and cargo with a
// per-km vehicle rate; 0 means no floor.
const MIN_OFFER_SHARE = (() => {
  const raw = String(process.env.MIN_OFFER_SHARE ?? '').trim();
  const v = Number(raw);
  return raw !== '' && Number.isFinite(v) && v >= 0 && v <= 1 ? v : 0.8;
})();
async function offerFloor({ country, category, vehicleType, km, pickup, drop }) {
  if (!MIN_OFFER_SHARE || !['ride', 'delivery', 'cargo'].includes(category)) return 0;
  if (categories.pricingModelFor(category, vehicleType) !== 'negotiate') return 0;
  const override = await settings.getRateOverride(country, vehicleType);
  if (!override && !config.getCountry(country).rates[vehicleType]) return 0;
  // The app sends the road distance; never trust less than the straight line.
  const pl = latLngOf(pickup), dl = latLngOf(drop);
  const straight = pl && dl ? growth.meters(pl, dl) / 1000 : 0;
  const tripKm = Math.max(Number(km) || 0, straight);
  if (!(tripKm > 0)) return 0;
  return config.roundFare(country, (await baseFareForKm(tripKm, vehicleType, country)) * MIN_OFFER_SHARE);
}
function lowOfferMessage(country, floor) {
  return `That price is too low for this trip. Drivers won't take it. Please offer at least ${config.getCountry(country).currency} ${floor.toLocaleString()}.`;
}

async function baseFareForKm(km, vehicleType, country) {
  const override = await settings.getRateOverride(country, vehicleType);
  const rates = config.getCountry(country).rates;
  const r = override || rates[vehicleType] || rates.car;
  return r.base + r.perKm * km;
}

// Local time in the rider's country, regardless of where the server
// itself is hosted — rush hour in Lusaka (UTC+2) is not rush hour in
// Nairobi (UTC+3), and a US-hosted Render instance knows neither.
function localHour(country) {
  const tz = config.getCountry(country).timezone || 'Africa/Kampala';
  const fmt = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', hour12: false });
  return parseInt(fmt.format(new Date()), 10) % 24;
}

function timeOfDayMultiplier(country) {
  const hour = localHour(country);
  const isWeekdayRush = (hour >= 7 && hour < 9) || (hour >= 17 && hour < 20);
  const isLateNight = hour >= 23 || hour < 5;
  if (isWeekdayRush) return 1.2;
  if (isLateNight) return 1.15;
  return 1.0;
}

// Live ratio of open requests to currently-available (connected, approved,
// funded) drivers for that country + vehicle type — the same signal
// Uber/Yango call "surge," computed here from data the server already
// has, no new infrastructure required.
function demandMultiplier(country, category, vehicleType) {
  const openCount = Array.from(requests.values()).filter(r => r.status === 'open' && r.vehicleType === vehicleType && r.country === country && (r.serviceCategory || 'ride') === category).length;
  const room = io.sockets.adapter.rooms.get(driverRoom(country, category, vehicleType));
  const driverCount = room ? room.size : 0;
  if (driverCount === 0) return openCount > 0 ? 1.3 : 1.0; // no one online at all — a mild nudge, not a guess at infinity
  const ratio = openCount / driverCount;
  if (ratio >= 2) return 1.4;
  if (ratio >= 1) return 1.2;
  if (ratio >= 0.5) return 1.1;
  return 1.0;
}

function roundToNearest(n, step) {
  return Math.round(n / step) * step;
}

// ---------------- Widening search: who gets offered a request ----------------
// A request goes first to providers in the smallest circle around the
// pickup, then the circle widens every matching.STEP_MS until someone
// responds or the last step is reached (see matching.js). Providers with
// no known location only see it at the last step. Within each step,
// well-rated providers still get a head start (ratings.PRIORITY_DELAY_MS).
const reachState = new Map(); // requestId -> { steps, p, stage, sent:Set<socketId>, country, category, vehicleType, alerts, timer }

function freshDriverPos(driverId) {
  const pos = driverId && driverLivePos.get(driverId);
  return pos && Date.now() - pos.at <= matching.POSITION_FRESH_MS ? pos : null;
}

// Is this provider's connection inside the request's current circle?
function withinReach(sid, requestId) {
  const st = reachState.get(requestId);
  if (!st || !st.steps) return true; // location doesn't matter (remote gig) or the pickup has no coordinates
  const pos = freshDriverPos(io.sockets.sockets.get(sid)?.data?.driverId);
  if (!pos) return st.stage >= st.steps.length - 1;
  return growth.meters(pos, st.p) <= st.steps[st.stage] * 1000;
}

function sendTiered(socketIds, requestView) {
  const driverIdBySocket = {};
  socketIds.forEach(sid => { const s = io.sockets.sockets.get(sid); if (s?.data?.driverId) driverIdBySocket[sid] = s.data.driverId; });
  return ratings.getRatingSummaries(Object.values(driverIdBySocket)).then(summaries => {
    const highTier = [], lowTier = [];
    socketIds.forEach(sid => {
      const driverId = driverIdBySocket[sid];
      (ratings.isHighTier(driverId ? summaries[driverId] : null) ? highTier : lowTier).push(sid);
    });
    highTier.forEach(sid => io.to(sid).emit('ride:available', requestView));
    if (lowTier.length) {
      setTimeout(() => {
        const current = requests.get(requestView.id);
        if (current && current.status === 'open') lowTier.forEach(sid => io.to(sid).emit('ride:available', requestView));
      }, ratings.PRIORITY_DELAY_MS);
    }
  });
}

// alerts: { push: payload, sms: text, startWide: bool } for providers whose app is closed.
async function broadcastRideToRoomTiered(country, category, vehicleType, requestView, alerts = {}) {
  const steps = await matching.stepsFor(country, category, vehicleType);
  const p = latLngOf(requestView.pickup);
  const located = p && Number.isFinite(p.lat) && Number.isFinite(p.lng);
  const st = { steps: located ? steps : null, p, stage: 0, sent: new Set(), country, category, vehicleType, alerts };
  if (st.steps && alerts.startWide) st.stage = st.steps.length - 1;
  reachState.set(requestView.id, st);
  await offerAtCurrentStep(requestView.id);
}

async function offerAtCurrentStep(requestId) {
  const st = reachState.get(requestId);
  const r = requests.get(requestId);
  if (!st || !r || r.status !== 'open') { if (st) clearTimeout(st.timer); reachState.delete(requestId); return; }
  const view = requestPublicView(r);
  const room = io.sockets.adapter.rooms.get(driverRoom(st.country, st.category, st.vehicleType));
  const fresh = (room ? [...room] : []).filter(sid => !st.sent.has(sid)
    && (!r.womenOnly || io.sockets.sockets.get(sid)?.data?.womenOnly) && withinReach(sid, requestId));
  fresh.forEach(sid => st.sent.add(sid));
  if (fresh.length) await sendTiered(fresh, view).catch(e => console.warn('offer', e.message));

  // Providers with the app closed: only the ring newly inside this circle.
  const last = !st.steps || st.stage >= st.steps.length - 1;
  const radiusKm = st.steps ? st.steps[st.stage] : 100000;
  const minRadiusKm = st.steps && st.stage > 0 && !st.alerts.startWide ? st.steps[st.stage - 1] : 0;
  const pickupArr = st.p ? [st.p.lat, st.p.lng] : null;
  if (st.alerts.push) {
    push.notifyProvidersOfRequest({ country: st.country, category: st.category, subType: st.vehicleType, pickup: pickupArr, womenOnly: r.womenOnly,
      radiusKm, minRadiusKm, includeUnlocated: last, payload: st.alerts.push }).catch(() => {});
  }
  if (st.alerts.sms && pickupArr) {
    smsAlertProviders({ country: st.country, category: st.category, subType: st.vehicleType, pickup: pickupArr, womenOnly: r.womenOnly,
      radiusKm, minRadiusKm, text: st.alerts.sms }).catch(() => {});
  }

  if (!last) {
    st.timer = setTimeout(() => { st.stage++; offerAtCurrentStep(requestId).catch(e => console.warn('widen', e.message)); }, matching.STEP_MS);
  }
}

// A provider's location just arrived or changed: offer any open request
// whose current circle now includes them.
async function offerCatchUp(sid) {
  const s = io.sockets.sockets.get(sid);
  if (!s || !s.data.approved || s.data.offline) return;
  for (const [id, st] of reachState) {
    const r = requests.get(id);
    if (!r || r.status !== 'open') continue;
    if (st.sent.has(sid) || !s.rooms.has(driverRoom(st.country, st.category, st.vehicleType))) continue;
    if (r.womenOnly && !s.data.womenOnly) continue;
    if (!withinReach(sid, id)) continue;
    st.sent.add(sid);
    io.to(sid).emit('ride:available', requestPublicView(r));
  }
}

// Forget finished requests.
setInterval(() => {
  for (const [id, st] of reachState) {
    const r = requests.get(id);
    if (!r || r.status !== 'open') { clearTimeout(st.timer); reachState.delete(id); }
  }
}, 5 * 60000).unref();

async function broadcastWalletUpdate(driverId, driver) {
  const targetSocketId = driverSocketsByDriverId.get(driverId);
  if (!targetSocketId) return;
  io.to(targetSocketId).emit('wallet:update', await drivers.walletView(driver));
  await admitDriverIfEligible(targetSocketId, driver);
}

// Puts a driver's live connection into the request pool for their vehicle
// type IF they're approved and above the minimum wallet balance — the
// single choke point both the socket 'identify' handler and every wallet
// change call, so a driver who tops up while connected gets unlocked
// immediately without needing to reconnect.
async function admitDriverIfEligible(socketId, driver) {
  const socket = io.sockets.sockets.get(socketId);
  if (!socket) return;
  socket.data.approved = driver.status === 'approved';
  socket.data.vehicleType = driver.vehicleType;
  socket.data.serviceCategory = driver.serviceCategory || 'ride';
  socket.data.country = driver.country;

  if (driver.status !== 'approved') {
    for (const room of [...socket.rooms]) if (room.startsWith('driver:')) socket.leave(room);
    socket.emit('driver:status', { status: driver.status, reviewNote: driver.reviewNote, serviceCategory: driver.serviceCategory });
    return;
  }
  const wallet = await drivers.walletView(driver);
  socket.emit('driver:status', { status: 'approved', wallet, serviceCategory: driver.serviceCategory });

  // A driver can offer more than one category on the same verified
  // identity (e.g. ride + delivery on the same motorcycle) — each
  // offering is matched independently, with its own deposit check,
  // rather than the driver being all-or-nothing across every category
  // they've registered.
  const offerings = await drivers.getAllOfferings(driver);
  socket.data.offerings = offerings;
  socket.data.womenOnly = (await trust.womenOnlyStatus(driver.id).catch(() => ({}))).verified || false;

  const eligibleOfferings = offerings.filter(o => drivers.hasSufficientBalance(driver, o.category));
  if (!eligibleOfferings.length) return; // approved, but not funded for anything they're registered to offer yet
  if (socket.data.offline) return; // provider switched themselves offline — no requests until they switch back

  // Weekly selfie check: remind when due; pause new requests once overdue.
  const sc = await selfiecheck.statusFor(driver).catch(() => null);
  if (sc) socket.emit('driver:selfieCheck', sc);
  if (sc && sc.blocked) {
    for (const room of [...socket.rooms]) if (room.startsWith('driver:')) socket.leave(room);
    return;
  }

  const open = [];
  for (const o of eligibleOfferings) {
    socket.join(driverRoom(driver.country, o.category, o.subType));
    Array.from(requests.values())
      .filter((r) => r.status === 'open' && r.vehicleType === o.subType && r.country === driver.country && (r.serviceCategory || 'ride') === o.category && (!r.womenOnly || socket.data.womenOnly))
      .filter((r) => withinReach(socketId, r.id))
      .forEach(r => { reachState.get(r.id)?.sent.add(socketId); open.push(requestPublicView(r)); });
  }
  socket.emit('ride:list', open);
}

io.on('connection', (socket) => {
  socket.data.role = null;
  socket.data.name = null;

  // Client identifies itself as rider or driver. Riders just need a name.
  // Drivers must present a valid token for an APPROVED, adequately-funded
  // account — enforced here (and again at thread:start) regardless of
  // what the frontend UI shows.
  socket.on('identify', async ({ role, name, token, phone, country, riderToken, online }) => {
    if (role === 'driver') socket.data.offline = online === false;
    socket.data.role = role;

    if (role === 'driver') {
      const driver = token ? await drivers.verifyDriverToken(token) : null;
      if (!driver) {
        socket.data.approved = false;
        socket.emit('driver:status', { status: 'unauthenticated' });
        return;
      }
      driverSocketsByDriverId.set(driver.id, socket.id);
      socket.data.driverId = driver.id;
      socket.data.name = driver.fullName; // use the verified name, not a free-typed one
      socket.data.phone = driver.phone;
      socket.data.vehiclePlate = driver.vehiclePlate;
      socket.data.vehicleModel = driver.vehicleModel;
      socket.data.vehicleColor = driver.vehicleColor;
      await admitDriverIfEligible(socket.id, driver);
    } else {
      socket.data.name = (name || '').trim() || 'Rider';
      socket.data.country = config.isValidCountry(country) ? country : config.DEFAULT_COUNTRY;
      if (phone) {
        const rider = await riders.findOrCreateRider(phone, socket.data.name);
        socket.data.riderPhone = rider.phone;
        const proof = auth.verifyRiderToken(riderToken);
        socket.data.riderVerified = !!proof && auth.canonicalPhone(proof.phone, socket.data.country) === auth.canonicalPhone(rider.phone, socket.data.country);
        riderSocketsByPhone.set(rider.phone, socket.id);
        reattachBookedTrips(socket, 'rider');
      }
    }
    if (role === 'driver' && socket.data.driverId) reattachBookedTrips(socket, 'driver');
  });

  // ---------------- Booked rides (for later) ----------------
  socket.on('booking:create', async (data, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    if (socket.data.role !== 'rider' || !socket.data.riderPhone) return reply({ error: 'Add your phone number first.' });
    if (auth.verificationRequired() && !socket.data.riderVerified) return reply({ error: 'Please confirm your phone number first.', needVerification: true });
    const category = categories.isValidCategory(data?.serviceCategory) ? data.serviceCategory : 'ride';
    if (!['ride', 'delivery', 'cargo'].includes(category)) return reply({ error: 'Booking ahead is for rides, deliveries and cargo.' });
    if (!categories.isValidSubType(category, data.vehicleType)) return reply({ error: 'Choose a valid option.' });
    const timeError = bookings.validateTime(data.scheduledAt);
    if (timeError) return reply({ error: timeError });
    const fare = Number(data.proposedFare);
    if (!Number.isFinite(fare) || fare <= 0) return reply({ error: 'Enter the fare you want to pay.' });
    if (!Array.isArray(data.pickup) || !Array.isArray(data.drop)) return reply({ error: 'Set pickup and destination.' });
    {
      const bkCountry = socket.data.country || config.DEFAULT_COUNTRY;
      const floor = await offerFloor({ country: bkCountry, category, vehicleType: data.vehicleType, km: data.km, pickup: data.pickup, drop: data.drop }).catch(() => 0);
      if (floor && fare < floor) return reply({ error: lowOfferMessage(bkCountry, floor), minFare: floor });
    }
    const b = await bookings.create({
      riderPhone: socket.data.riderPhone, riderName: socket.data.name, country: socket.data.country || config.DEFAULT_COUNTRY,
      serviceCategory: category, vehicleType: data.vehicleType, pickup: data.pickup, drop: data.drop,
      stops: category === 'cargo' ? [] : cleanStops(data.stops), pickupName: data.pickupName, dropName: data.dropName,
      km: Number(data.km) || null, proposedFare: fare, carTypeNote: data.carTypeNote && data.carTypeNote !== 'Any' ? data.carTypeNote : null,
      scheduledAt: Number(data.scheduledAt),
      passenger: category === 'ride' ? cleanContact(data.passenger, 'Passenger') : null,
      recipient: category === 'delivery' ? cleanContact(data.recipient, 'Recipient') : null
    });
    io.to(driverRoom(b.country, b.serviceCategory, b.vehicleType)).emit('booking:new', await bookingViewForDrivers(b));
    reply({ ok: true, booking: b });
    push.notifyProvidersOfRequest({
      country: b.country, category: b.serviceCategory, subType: b.vehicleType, pickup: b.pickup, radiusKm: 25,
      payload: { kind: 'booking', title: '📅 New booked ride', body: `${fmtWhen(b)} · ${b.pickupName || 'Pickup'} · ${config.getCountry(b.country).currency} ${b.proposedFare.toLocaleString()}`, tag: b.id, url: '/?provider=1', ttl: 3600 }
    }).catch(() => {});
  });

  socket.on('booking:mine', async (_, ack) => {
    if (typeof ack !== 'function') return;
    if (!socket.data.riderPhone) return ack({ bookings: [] });
    ack({ bookings: await bookings.listForRider(socket.data.riderPhone) });
  });

  socket.on('booking:list', async (_, ack) => {
    if (typeof ack !== 'function') return;
    if (socket.data.role !== 'driver' || !socket.data.approved) return ack({ bookings: [] });
    const list = await bookings.listForDriver(socket.data.driverId, socket.data.country, socket.data.offerings);
    ack({ bookings: await Promise.all(list.map(bookingViewForDrivers)) });
  });

  socket.on('booking:accept', async ({ id }, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    const driver = await bookingDriver(socket, id);
    if (driver.error) return reply(driver);
    const b = await bookings.driverAccept(id, driver.driver);
    if (!b) return reply({ error: 'Another driver already took this booking.' });
    await afterBookingConfirmed(b, `${driver.driver.fullName} accepted your fare`);
    reply({ ok: true, booking: b });
  });

  socket.on('booking:offer', async ({ id, price }, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    const driver = await bookingDriver(socket, id);
    if (driver.error) return reply(driver);
    const p = Number(price);
    if (!Number.isFinite(p) || p <= 0) return reply({ error: 'Enter your price.' });
    const result = await bookings.driverOffer(id, driver.driver, p);
    if (result.error) return reply(result);
    const sid = riderSocketsByPhone.get(result.booking.riderPhone);
    if (sid) io.to(sid).emit('booking:update', { booking: result.booking, message: `${driver.driver.fullName} offered ${config.getCountry(result.booking.country).currency} ${p.toLocaleString()} for your booked ride` });
    reply({ ok: true });
  });

  socket.on('booking:acceptOffer', async ({ id, driverId }, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    if (!socket.data.riderPhone) return reply({ error: 'Not signed in.' });
    const result = await bookings.riderAcceptOffer(id, socket.data.riderPhone, driverId);
    if (result.error || !result.booking) return reply({ error: result.error || 'Could not confirm.' });
    await afterBookingConfirmed(result.booking, 'You accepted the driver\'s offer');
    reply({ ok: true, booking: result.booking });
  });

  socket.on('booking:cancel', async ({ id }, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    const b = await bookings.riderCancel(id, socket.data.riderPhone);
    if (!b) return reply({ error: 'This booking can no longer be cancelled here.' });
    io.to(driverRoom(b.country, b.serviceCategory, b.vehicleType)).emit('booking:removed', { id });
    if (b.driverId) notifyDriver(b.driverId, 'booking:update', { booking: b, message: `${b.riderName || 'The rider'} cancelled the booked ride for ${fmtWhen(b)}.` },
      `GoFair: the booked ride for ${fmtWhen(b)} was cancelled by the rider.`);
    reply({ ok: true });
  });

  socket.on('booking:driverCancel', async ({ id }, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    if (!socket.data.driverId) return reply({ error: 'Not signed in.' });
    const b = await bookings.driverCancel(id, socket.data.driverId);
    if (!b) return reply({ error: 'Could not cancel this booking.' });
    io.to(driverRoom(b.country, b.serviceCategory, b.vehicleType)).emit('booking:new', await bookingViewForDrivers(b));
    notifyRider(b.riderPhone, 'booking:update', { booking: b, message: `Your driver can no longer make the ${fmtWhen(b)} ride. We've reopened it for other drivers.` },
      `GoFair: your driver can no longer make your ride on ${fmtWhen(b)}. It is open again for other drivers.`, b.country);
    reply({ ok: true });
  });

  // Rider checks the live suggested fare before submitting a request —
  // this is the one place demand, time-of-day, and any cancellation
  // penalty actually get applied; the client only shows what this
  // returns, it doesn't compute pricing itself.
  socket.on('fare:suggest', async ({ vehicleType, km, serviceCategory }, ack) => {
    if (!ack) return;
    const category = categories.isValidCategory(serviceCategory) ? serviceCategory : 'ride';
    if (!categories.isValidSubType(category, vehicleType) || typeof km !== 'number') {
      return ack({ error: 'Invalid request' });
    }
    const country = socket.data.country || config.DEFAULT_COUNTRY;
    const pricingModel = categories.pricingModelFor(category, vehicleType);
    const negotiationLabel = categories.getCategory(category).negotiationLabel;
    const currency = config.getCountry(country).currency;

    if (pricingModel === 'fixed_platform_rate') {
      const fee = (await getWasteRatesFor(country)).collectionFee || 0;
      return ack({ suggestedFare: fee, currency, negotiationLabel, fixed: true });
    }
    if (pricingModel === 'fixed_per_kg') {
      const perKg = (await getWasteRatesFor(country)).recyclingPerKg || 0;
      return ack({ suggestedFare: Math.round(perKg * km), currency, negotiationLabel, fixed: true, perKg });
    }
    if (pricingModel === 'fixed_by_provider') {
      // No suggestion is possible here — each provider sets their own
      // rate, which isn't known until one actually picks up the request.
      return ack({ suggestedFare: null, currency, negotiationLabel, fixed: true, setByProvider: true });
    }

    const maxKm = ['ride', 'delivery', 'cargo'].includes(category) ? matching.maxTripKm(vehicleType) : null;
    if (maxKm && km > maxKm) return ack({ error: 'too_far', km: Math.round(km), maxKm, currency });
    const base = await baseFareForKm(km, vehicleType, country);
    const tMult = timeOfDayMultiplier(country);
    const dMult = demandMultiplier(country, category, vehicleType);
    let penaltyPct = 0;
    if (socket.data.riderPhone) {
      const penalty = await riders.peekPenalty(socket.data.riderPhone);
      if (penalty.active) penaltyPct = penalty.pct;
    }
    const suggested = config.roundFare(country, base * tMult * dMult * (1 + penaltyPct));
    const minFare = await offerFloor({ country, category, vehicleType, km }).catch(() => 0);
    ack({
      suggestedFare: suggested,
      minFare: minFare || null,
      currency,
      negotiationLabel,
      demandMultiplier: dMult,
      timeMultiplier: tMult,
      penaltyApplied: penaltyPct > 0,
      penaltyPct
    });
  });

  // Rider posts a new trip + proposed price, for a specific category + sub-type
  socket.on('ride:create', async (data, ack) => {
    if (socket.data.role !== 'rider') return ack && ack({ error: 'not a rider' });
    if (auth.verificationRequired() && !socket.data.riderVerified) return ack && ack({ error: 'Please confirm your phone number first.', needVerification: true });
    const category = categories.isValidCategory(data.serviceCategory) ? data.serviceCategory : 'ride';
    if (!categories.isValidSubType(category, data.vehicleType)) return ack && ack({ error: 'choose a valid option' });
    const country = socket.data.country || config.DEFAULT_COUNTRY;

    for (const [id, r] of requests) {
      if (r.riderSocketId === socket.id && r.status === 'open') {
        requests.delete(id);
        io.to(driverRoom(r.country, r.serviceCategory || 'ride', r.vehicleType)).emit('ride:removed', { requestId: id });
      }
    }

    const maxKm = ['ride', 'delivery', 'cargo'].includes(category) ? matching.maxTripKm(data.vehicleType) : null;
    if (maxKm && Number(data.km) > maxKm) {
      return ack && ack({ error: `This trip is ${Math.round(Number(data.km)).toLocaleString()} km, too far for this vehicle (up to ${maxKm.toLocaleString()} km). Please check the pickup and destination.` });
    }

    if (socket.data.riderPhone) await riders.consumePenalty(socket.data.riderPhone); // one-time nudge, not a standing surcharge

    const id = nextId('req');
    const r = {
      id, riderSocketId: socket.id, riderName: socket.data.name, riderPhone: socket.data.riderPhone || null,
      country, serviceCategory: category,
      pickup: data.pickup, drop: data.drop, pickupName: data.pickupName, dropName: data.dropName,
      proposedFare: data.proposedFare, vehicleType: data.vehicleType, km: data.km,
      carTypeNote: data.carTypeNote && data.carTypeNote !== 'Any' ? data.carTypeNote : null,
      status: 'open', createdAt: Date.now()
    };
    // Drivers see the passenger's rating and trip history before accepting.
    try { r.riderStats = await extras.riderStats(r.riderPhone); } catch (e) { r.riderStats = null; }
    r.stops = ['ride', 'delivery'].includes(category) ? cleanStops(data.stops) : [];
    if (category === 'ride' && data.passenger && data.passenger.phone) {
      r.passenger = { name: String(data.passenger.name || 'Passenger').slice(0, 60), phone: String(data.passenger.phone).slice(0, 20) };
    }
    if (category === 'delivery') r.recipient = cleanContact(data.recipient, 'Recipient');
    r.womenOnly = category === 'ride' && !!data.womenOnly;
    r.prefs = (Array.isArray(data.prefs) ? data.prefs : []).filter(p => RIDE_PREFS.includes(p)).slice(0, 6);
    r.pickupNote = data.pickupNote ? String(data.pickupNote).replace(/\s+/g, ' ').trim().slice(0, 120) : null;
    const photo = await trust.riderPhotoStatus(r.riderPhone).catch(() => ({ verified: false }));
    r.riderPhotoVerified = !!photo.verified;
    if (trust.RIDER_SELFIE_REQUIRED && !r.riderPhotoVerified && category !== 'market') return ack && ack({ needSelfie: true });
    if (data.business && category !== 'market') {
      const b = await business.checkRide(r.riderPhone, country, Number(data.proposedFare) || 0).catch(() => ({ error: 'Could not check your business account.' }));
      if (b.error) return ack && ack({ error: b.error });
      r.business = { id: b.id, name: b.name };
    } else if (data.promoCode && category !== 'market') {
      const pc = await growth.checkPromo(data.promoCode, r.riderPhone, country, Number(data.proposedFare) || 0).catch(() => ({ error: 'Could not check the promo code.' }));
      if (pc.error) return ack && ack({ error: pc.error });
      r.promo = { code: pc.code, kind: pc.kind, value: pc.value, maxDiscount: pc.maxDiscount };
    }
    // The plain rate-card fare (no rush-hour/demand uplift), kept so the
    // admin Price check can compare it with what was actually agreed.
    if (categories.pricingModelFor(category, r.vehicleType) === 'negotiate' && Number(r.km) > 0) {
      r.listFare = config.roundFare(country, await baseFareForKm(Number(r.km), r.vehicleType, country));
    }
    const floor = await offerFloor({ country, category, vehicleType: r.vehicleType, km: r.km, pickup: r.pickup, drop: r.drop }).catch(() => 0);
    if (floor && !(Number(r.proposedFare) >= floor)) return ack && ack({ error: lowOfferMessage(country, floor), minFare: floor });
    r.minFare = floor || null;
    const pl = latLngOf(r.pickup), dl = latLngOf(r.drop);
    if (['ride', 'delivery', 'cargo'].includes(category)) r.fairGuide = await growth.fareGuide({ country, category, vehicleType: data.vehicleType, pickup: pl, drop: dl, km: r.km }).catch(() => null);
    r.riskPickup = await growth.areaRisk(country, pl).catch(() => 0);
    r.riskDrop = await growth.areaRisk(country, dl).catch(() => 0);

    // Market is fundamentally different from every other category: the
    // item and its price are already fixed by a specific shop's
    // listing, so there's nothing to broadcast or negotiate — the
    // order goes straight to that one seller and matches immediately.
    if (category === 'market') {
      const listing = await shops.getListing(data.listingId);
      if (!listing || !listing.active || listing.shopStatus !== 'approved' || listing.shopCountry !== country) {
        return ack && ack({ error: 'This item is no longer available.' });
      }
      const quantity = Math.max(1, Math.round(Number(data.quantity) || 1));
      const totalPrice = listing.price * quantity;
      r.proposedFare = totalPrice;
      r.listingId = listing.id;
      r.listingName = listing.name;
      r.quantity = quantity;
      r.status = 'matched';
      requests.set(id, r);

      const threadId = nextId('thr');
      const driverSocketId = driverSocketsByDriverId.get(listing.driverId) || null;
      const unitLabel = listing.unit === 'other' ? listing.unitCustomText : listing.unit;
      const t = {
        id: threadId, requestId: id, driverSocketId, driverId: listing.driverId,
        driverName: listing.shopName, driverPhone: listing.shopPhone,
        vehiclePlate: null, vehicleModel: null, vehicleColor: null,
        pricingModel: 'per_listing', serviceCategory: category, vehicleType: data.vehicleType,
        riderPhone: socket.data.riderPhone, riderSocketId: socket.id,
        offers: [{ by: 'driver', price: totalPrice, ts: Date.now() }],
        status: 'accepted', finalPrice: totalPrice
      };
      threads.set(threadId, t);

      socket.emit('ride:matched', {
        threadId, price: totalPrice, role: 'rider', counterpartName: listing.shopName, counterpartPhone: listing.shopPhone,
        serviceCategory: category, vehicleType: data.vehicleType,
        negotiationLabel: `${listing.name} × ${quantity} ${unitLabel}`,
        moneyDirection: 'requester_pays_provider'
      });
      if (driverSocketId) {
        io.to(driverSocketId).emit('ride:matched', {
          threadId, price: totalPrice, role: 'driver', counterpartName: r.riderName, counterpartPhone: r.riderPhone, pickup: r.pickup,
          orderDetail: `${listing.name} × ${quantity} ${unitLabel}`
        });
      }
      push.notifyDriver(listing.driverId, { kind: 'order', title: 'New shop order', body: `${r.riderName || 'A customer'}: ${listing.name} × ${quantity} ${unitLabel}`, tag: threadId, url: '/?provider=1', ttl: 3600 }).catch(() => {});
      return ack && ack({ requestId: id, threadId, matched: true });
    }

    requests.set(id, r);
    const cur = config.getCountry(country).currency;
    await broadcastRideToRoomTiered(country, category, data.vehicleType, requestPublicView(r), {
      push: { kind: 'request', title: `New ${categories.getCategory(category).label.toLowerCase()} request`, body: `${r.pickupName || 'Nearby'}${r.dropName && r.dropName !== r.pickupName ? ' → ' + r.dropName : ''} · ${cur} ${Number(r.proposedFare || 0).toLocaleString()}`, tag: id, url: '/?provider=1', ttl: 120 },
      sms: `GoFair: new ${categories.getCategory(category).label.toLowerCase()} request near ${r.pickupName || 'you'} - ${cur} ${Number(r.proposedFare || 0).toLocaleString()}. Open GoFair to accept: ${process.env.PUBLIC_BASE_URL || 'https://gofair-app.onrender.com'}/?provider=1`
    });
    let note = null;
    if (r.womenOnly) {
      const room = io.sockets.adapter.rooms.get(driverRoom(country, category, data.vehicleType));
      const women = room ? [...room].filter(sid => io.sockets.sockets.get(sid)?.data?.womenOnly).length : 0;
      if (!women) note = 'No verified women drivers are online near you right now. We\'ve alerted the ones who have the app installed — or turn off "women drivers only" to reach everyone.';
    }
    ack && ack({ requestId: id, note });
  });

  socket.on('ride:cancel', ({ requestId }) => {
    const r = requests.get(requestId);
    if (!r || r.riderSocketId !== socket.id) return;
    requests.delete(requestId);
    io.to(driverRoom(r.country, r.serviceCategory || 'ride', r.vehicleType)).emit('ride:removed', { requestId });
    for (const [tid, t] of threads) {
      if (t.requestId === requestId && t.status === 'open') {
        t.status = 'declined';
        io.to(t.driverSocketId).emit('thread:closed', { threadId: tid });
      }
    }
  });

  // Driver opens a negotiation thread on a request (first offer = their price;
  // if it equals the rider's ask, the frontend can treat it as a straight accept)
// The server, never the client, decides the price for any category that
// isn't 'negotiate' — a driver's app could send any number it wants, but
// for fixed pricing that number is never trusted; it's computed here
// from the driver's own set rate or the country's published rate.
async function getWasteRatesFor(countryCode) {
  const override = await settings.getWasteRateOverride(countryCode);
  return override || config.getCountry(countryCode).wasteRates || {};
}

async function resolveFixedPrice(pricingModel, driverRecord, request) {
  if (pricingModel === 'fixed_by_provider') {
    const rate = await drivers.getEffectiveFixedRate(driverRecord, request.serviceCategory || 'ride', request.vehicleType);
    return rate || 0;
  }
  const wasteRates = await getWasteRatesFor(request.country);
  if (pricingModel === 'fixed_platform_rate') return wasteRates.collectionFee || 0;
  if (pricingModel === 'fixed_per_kg') {
    // 'km' doubles as the recyclables' weight in kilograms for this
    // sub-type — reusing the existing field rather than adding a whole
    // separate quantity concept for one sub-type.
    return Math.round((wasteRates.recyclingPerKg || 0) * (request.km || 0));
  }
  return null; // 'negotiate' — caller should use the client-provided price instead
}

  socket.on('thread:start', async ({ requestId, price }, ack) => {
    if (socket.data.role !== 'driver' || !socket.data.approved) {
      return ack && ack({ error: 'Your driver account is not approved yet.' });
    }
    const driverRecord = await drivers.findById(socket.data.driverId);
    if (!driverRecord) return ack && ack({ error: 'Driver not found.' });
    const r = requests.get(requestId);
    if (!r || r.status !== 'open') return ack && ack({ error: 'request no longer open' });
    if (r.womenOnly && !socket.data.womenOnly) return ack && ack({ error: 'This customer asked for a woman provider.' });
    if (r.ussd) price = r.proposedFare; // basic-phone bookings: the customer's fare, no haggling

    const requestCategory = r.serviceCategory || 'ride';
    const offerings = socket.data.offerings || [{ category: socket.data.serviceCategory, subType: socket.data.vehicleType }];
    const matchesAnOffering = offerings.some(o => o.category === requestCategory && o.subType === r.vehicleType);
    if (!matchesAnOffering) {
      return ack && ack({ error: 'category or sub-type mismatch' });
    }
    if (!drivers.hasSufficientBalance(driverRecord, requestCategory)) {
      return ack && ack({ error: 'Top up your wallet before accepting rides.' });
    }

    const pricingModel = categories.pricingModelFor(requestCategory, r.vehicleType);
    const fixedPrice = await resolveFixedPrice(pricingModel, driverRecord, r);
    const openingPrice = fixedPrice !== null ? fixedPrice : price;

    const id = nextId('thr');
    const t = {
      id, requestId, driverSocketId: socket.id, driverName: socket.data.name, driverPhone: socket.data.phone,
      vehiclePlate: socket.data.vehiclePlate, vehicleModel: socket.data.vehicleModel, vehicleColor: socket.data.vehicleColor,
      pricingModel, serviceCategory: r.serviceCategory || 'ride', vehicleType: r.vehicleType,
      offers: [{ by: 'driver', price: openingPrice, ts: Date.now() }], status: 'open',
      listFare: r.listFare, proposedFare: r.ussd ? null : r.proposedFare
    };
    threads.set(id, t);
    io.to(r.riderSocketId).emit('thread:new', threadPublicView(t));
    ack && ack({ threadId: id });
  });

  // Either side sends a counter-offer on an existing thread — refused
  // outright for anything priced outside 'negotiate', since letting
  // either side "counter" a fixed platform or provider rate would defeat
  // the entire point of it being fixed.
  socket.on('thread:offer', ({ threadId, price, by } = {}, ack) => {
    if (by === 'driver' && !socket.data.approved) return;
    const t = threads.get(threadId);
    if (!t || t.status !== 'open') return;
    if (t.pricingModel && t.pricingModel !== 'negotiate') return; // fixed pricing — no counter-offers permitted
    if (requests.get(t.requestId)?.ussd) return; // phone bookings can't take counter-offers
    {
      const req = requests.get(t.requestId);
      if (by === 'rider' && req && req.minFare && !(Number(price) >= req.minFare)) {
        return typeof ack === 'function' && ack({ error: lowOfferMessage(req.country, req.minFare), minFare: req.minFare });
      }
    }
    t.offers.push({ by, price, ts: Date.now() });
    if (typeof ack === 'function') ack({ ok: true });
    const r = requests.get(t.requestId);
    if (by === 'rider' && r && r.riderSocketId === socket.id) {
      io.to(t.driverSocketId).emit('thread:update', threadPublicView(t));
    } else if (by === 'driver' && t.driverSocketId === socket.id) {
      if (r) io.to(r.riderSocketId).emit('thread:update', threadPublicView(t));
    }
  });

  // Either side accepts the latest offer on a thread -> ride matched
  socket.on('thread:accept', async ({ threadId }) => {
    const t = threads.get(threadId);
    if (!t || t.status !== 'open' || !t.offers.length) return;
    const finalPrice = t.offers[t.offers.length - 1].price;
    t.status = 'accepted';
    t.finalPrice = finalPrice;
    const r = requests.get(t.requestId);
    t.cover = await insurance.publicCover((r && r.country) || t.country || config.DEFAULT_COUNTRY).catch(() => null);
    if (r) {
      r.status = 'matched';
      t.riderSocketId = r.riderSocketId;
      t.riderPhone = r.riderPhone;
      t.country = r.country;
      t.riderName = r.riderName;
      t.pickup = r.pickup; t.drop = r.drop; t.stops = r.stops || [];
      t.pickupName = r.pickupName; t.dropName = r.dropName; t.km = r.km; t.createdAt = r.createdAt;
      t.passenger = r.passenger || null;
      t.recipient = r.recipient || null;
      t.promo = r.promo || null; t.business = r.business || null; t.foodOrderId = r.foodOrderId || null; t.ussd = !!r.ussd;
      if (t.foodOrderId) food.update(t.foodOrderId, { thread_id: t.id, courier_name: t.driverName || null, courier_phone: t.driverPhone || null, status: 'on_the_way' })
        .then(() => food.getOrder(t.foodOrderId)).then(o => o && pushFoodStatus(o)).catch(() => {});
      if (r.createdAt) {
        matchTimes.push({ country: r.country, category: r.serviceCategory || 'ride', minutes: (Date.now() - r.createdAt) / 60000, at: Date.now() });
        if (matchTimes.length > 500) matchTimes.splice(0, matchTimes.length - 500);
      }
    }
    const driverSocket = io.sockets.sockets.get(t.driverSocketId);
    if (driverSocket) t.driverId = driverSocket.data.driverId;

    // Rides use a start code (like Yego/Uber PIN): the rider sees it, the
    // driver must type it in before the trip can start. Proves the right
    // passenger got into the right car.
    if ((t.serviceCategory || 'ride') === 'ride') {
      t.startCode = String(crypto.randomInt(1000, 10000));
      t.codeAttempts = 0;
    }

    io.to(t.driverSocketId).emit('ride:matched', {
      threadId, price: finalPrice, role: 'driver',
      counterpartName: t.passenger ? t.passenger.name : (r ? r.riderName : 'Rider'),
      counterpartPhone: (r && r.ussd) ? r.riderPhone : livePhone(t.passenger ? t.passenger.phone : (r ? r.riderPhone : null)),
      bookedBy: t.passenger && r ? { name: r.riderName, phone: r.riderPhone } : null,
      pickup: r ? r.pickup : null,
      drop: r ? r.drop : null, pickupName: r ? r.pickupName : null, dropName: r ? r.dropName : null,
      km: r ? r.km : null, requiresStartCode: !!t.startCode, stops: r ? (r.stops || []) : [],
      pickupNote: r ? r.pickupNote || null : null, riderPhotoVerified: !!(r && r.riderPhotoVerified && !t.passenger),
      businessName: t.business ? t.business.name : null, promoCode: t.promo ? t.promo.code : null, cover: t.cover || null, prefs: r ? (r.prefs || []) : [],
      recipient: t.recipient ? { name: t.recipient.name, phone: livePhone(t.recipient.phone) } : null
    });
    if (r) {
      smsNamedPeople(t, r.riderName, r.country);
      if (r.ussd && r.riderPhone) {
        const car = [t.vehicleColor, t.vehicleModel, t.vehiclePlate].filter(Boolean).join(' ');
        sms.sendSms([r.riderPhone], `GoFair: ${t.driverName || 'Your driver'} is coming${car ? ' - ' + car : ''}. Driver phone: ${t.driverPhone || ''}. Fare ${config.getCountry(r.country).currency} ${Number(finalPrice).toLocaleString()} (pay the driver). Trip code: ${t.startCode || '-'} - give it to the driver when you get in.`, r.country).catch(() => {});
      }
      io.to(r.riderSocketId).emit('ride:matched', {
        passenger: t.passenger || null, recipient: t.recipient || null,
        businessName: t.business ? t.business.name : null, promoCode: t.promo ? t.promo.code : null, cover: t.cover || null,
        startCode: t.startCode || null,
        threadId, price: finalPrice, role: 'rider', counterpartName: t.driverName,
        counterpartPhone: livePhone(t.driverPhone),
        vehiclePlate: t.vehiclePlate, vehicleModel: t.vehicleModel, vehicleColor: t.vehicleColor,
        serviceCategory: t.serviceCategory || 'ride', vehicleType: t.vehicleType,
        negotiationLabel: categories.getCategory(t.serviceCategory || 'ride').negotiationLabel,
        moneyDirection: categories.moneyDirectionFor(t.serviceCategory || 'ride', t.vehicleType)
      });
      for (const [tid2, t2] of threads) {
        if (t2.requestId === r.id && tid2 !== threadId && t2.status === 'open') {
          t2.status = 'declined';
          io.to(t2.driverSocketId).emit('ride:closed', { requestId: r.id });
        }
      }
      requests.delete(r.id);
      io.to(driverRoom(r.country, r.serviceCategory || 'ride', r.vehicleType)).emit('ride:removed', { requestId: r.id });
    }
  });

  // Driver marks a ride as physically completed (fare collected directly
  // from the rider) — this is the trigger that deducts the platform's
  // commission from the driver's wallet.
  socket.on('trip:complete', async ({ threadId }) => {
    const t = threads.get(threadId);
    if (!t || t.status !== 'accepted' || t.driverSocketId !== socket.id) return;
    if (t.startCode && !t.started) {
      return socket.emit('trip:error', { threadId, error: 'Enter the rider\'s trip code to start the trip first.' });
    }
    const { rows: inApp } = await pool.query(
      `SELECT 1 FROM card_fare_payments WHERE thread_id = $1 AND (status IN ('paid','completed') OR (status = 'pending' AND method <> 'card' AND ts > $2)) LIMIT 1`,
      [threadId, Date.now() - 3 * 60000]).catch(() => ({ rows: [] }));
    if (inApp.length) {
      return socket.emit('trip:error', { threadId, error: 'The customer is paying in the app. The trip will complete by itself once the payment goes through.' });
    }
    t.status = 'completed';

    const resolvedBaseRate = await drivers.getEffectiveCommissionRate(t.serviceCategory || 'ride', t.vehicleType);
    const ratingSummary = await ratings.getDriverRatingSummary(t.driverId);
    const commissionRate = await passes.rateFor(t.driverId, ratings.applyRewardDiscount(resolvedBaseRate, ratingSummary));
    if (commissionRate === 0) passes.noteSaving(t.driverId, t.finalPrice, resolvedBaseRate).catch(() => {});
    // Business rides: the organisation pays, so GoFair puts the whole fare in the driver's wallet first.
    if (t.business) await growth.creditWallet(t.driverId, t.finalPrice, `Business ride for ${t.business.name}`, 'business').catch(e => console.warn('business credit', e.message));
    const result = await drivers.deductCommission(t.driverId, t.finalPrice, commissionRate);
    if (!result.error) {
      socket.emit('wallet:update', await drivers.walletView(result.driver));
    }

    const r = requests.get(t.requestId);
    const country = r?.country || t.country || socket.data.country || config.DEFAULT_COUNTRY;
    await trips.recordTrip({
      requestId: t.requestId, threadId, riderPhone: t.riderPhone, riderName: r?.riderName ?? t.riderName,
      driverId: t.driverId, driverName: t.driverName,
      serviceCategory: t.serviceCategory || 'ride', vehicleType: t.vehicleType, country,
      currency: config.getCountry(country).currency,
      pickupName: r?.pickupName ?? t.pickupName, dropName: r?.dropName ?? t.dropName, pickup: r?.pickup ?? t.pickup, drop: r?.drop ?? t.drop, km: r?.km ?? t.km,
      finalPrice: t.finalPrice, commissionAmount: result.commission, commissionRate,
      paymentMethod: t.business ? 'business' : (t.paidBy || 'cash'), status: 'completed', createdAt: r?.createdAt ?? t.createdAt,
      ...priceCheckFields(t)
    });
    if (t.business) pool.query('UPDATE trips SET business_id = $2 WHERE thread_id = $1', [threadId, t.business.id]).catch(() => {});
    await finishPromo(t, country, { creditDriver: true }).catch(e => console.warn('promo', e.message));
    await afterTripDone(t, country, t.finalPrice);

    if (t.fromBooking) bookings.setStatus(t.fromBooking, 'completed').catch(() => {});
    if (t.passenger) pool.query('UPDATE trips SET passenger_name = $2 WHERE thread_id = $1', [threadId, t.passenger.name]).catch(() => {});
    extras.maybePayReferralBonus(t.driverId).then(async paid => {
      if (paid && paid.bonus > 0) {
        const referrer = await drivers.findById(paid.referrerId);
        if (referrer) await broadcastWalletUpdate(paid.referrerId, referrer);
        const sid = driverSocketsByDriverId.get(paid.referrerId);
        if (sid) io.to(sid).emit('referral:bonus', { bonus: paid.bonus, currency: config.getCountry(referrer.country).currency });
      }
    }).catch(e => console.warn('referral check failed', e.message));

    const receipt = tripReceipt(t, { commission: result.commission, paymentMethod: t.business ? 'business' : (t.paidBy || 'cash'), country });
    socket.emit('wallet:update', await drivers.walletView(await drivers.findById(t.driverId)));
    socket.emit('trip:completed', { threadId, price: t.finalPrice, role: 'driver', serviceCategory: t.serviceCategory || 'ride', hasRider: !!t.riderPhone, receipt });
    if (t.ussd && t.riderPhone) sms.sendSms([t.riderPhone], `GoFair: trip complete. Please pay ${t.driverName || 'the driver'} ${receipt.currency} ${Number(receipt.toPay).toLocaleString()}. Thank you! Trip ID ${t.id}`, country).catch(() => {});
    if (t.riderSocketId) {
      const { commission: _c, driverKeeps: _k, ...riderReceipt } = receipt; // riders don't see GoFair's cut
      io.to(t.riderSocketId).emit('trip:completed', { threadId, price: t.finalPrice, role: 'rider', driverName: t.driverName, receipt: riderReceipt });
    }
  });

  // Driver marks that they've physically reached the pickup point — this
  // is the trigger that determines whether a later cancellation is "free"
  // or earns the rider a fine on their next fare suggestion.
  // Simple in-trip chat — either side can message the other once matched.
  // Deliberately minimal: no history persistence, since this is a
  // short-lived per-trip channel, not a general messaging feature.
  socket.on('chat:send', ({ threadId, text }) => {
    const t = threads.get(threadId);
    if (!t || !text || !text.trim()) return;
    const trimmed = text.trim().slice(0, 500); // basic length guard
    let from;
    if (t.driverSocketId === socket.id) from = 'driver';
    else if (t.riderSocketId === socket.id) from = 'rider';
    else return; // not a participant in this thread

    const payload = { threadId, from, text: trimmed, ts: Date.now() };
    if (from === 'driver' && t.riderSocketId) io.to(t.riderSocketId).emit('chat:message', payload);
    if (from === 'rider' && t.driverSocketId) io.to(t.driverSocketId).emit('chat:message', payload);
  });

  // Real-time location sharing — only relayed once a thread is actually
  // matched ('accepted'), never during open bidding, and only ever to
  // the OTHER party in that specific thread. This replaces what used to
  // be a simulated, fake-animated driver marker with each side's real
  // device location.
  // Online providers report where they are about every 30 seconds, so the
  // widening search knows who is inside each circle.
  socket.on('driver:position', ({ lat, lng } = {}) => {
    if (socket.data.role !== 'driver' || !socket.data.driverId) return;
    if (typeof lat !== 'number' || typeof lng !== 'number' || Math.abs(lat) > 90 || Math.abs(lng) > 180) return;
    driverLivePos.set(socket.data.driverId, { lat, lng, at: Date.now() });
    offerCatchUp(socket.id).catch(() => {});
  });

  socket.on('location:update', ({ threadId, lat, lng }) => {
    const t = threads.get(threadId);
    if (!t || t.status !== 'accepted' || typeof lat !== 'number' || typeof lng !== 'number') return;
    if (t.driverSocketId === socket.id) noteDriverMovement(t, lat, lng);
    if (t.driverSocketId === socket.id && t.riderSocketId) {
      io.to(t.riderSocketId).emit('location:update', { threadId, lat, lng, from: 'driver' });
    } else if (t.riderSocketId === socket.id && t.driverSocketId) {
      io.to(t.driverSocketId).emit('location:update', { threadId, lat, lng, from: 'rider' });
    }
  });

  // Driver types in the code the rider reads out. 5 wrong tries locks
  // entry for a minute, so the code can't be guessed by trial and error.
  socket.on('trip:start', ({ threadId, code }, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    const t = threads.get(threadId);
    if (!t || t.status !== 'accepted' || t.driverSocketId !== socket.id) return reply({ error: 'Trip not found.' });
    if (!t.startCode) return reply({ error: 'This trip does not use a start code.' });
    if (t.started) return reply({ ok: true });
    if (t.codeLockedUntil && Date.now() < t.codeLockedUntil) {
      return reply({ error: 'Too many wrong codes. Wait a minute, then ask the rider to read the code on their screen.' });
    }
    if (String(code || '').trim() !== t.startCode) {
      t.codeAttempts = (t.codeAttempts || 0) + 1;
      if (t.codeAttempts >= 5) { t.codeLockedUntil = Date.now() + 60000; t.codeAttempts = 0; }
      return reply({ error: 'Wrong code. Ask the rider for the 4-digit code on their screen.' });
    }
    t.started = true;
    t.startedAt = Date.now();
    t.lastMove = t.lastDriverPos ? { ...t.lastDriverPos, at: Date.now() } : { lat: null, lng: null, at: Date.now() };
    t.stopAlertSent = false;
    reply({ ok: true });
    socket.emit('trip:started', { threadId, vehicleType: t.vehicleType || null });
    if (t.riderSocketId) io.to(t.riderSocketId).emit('trip:started', { threadId, vehicleType: t.vehicleType || null });
  });

  // Rider's answer to the "your ride has stopped" check.
  socket.on('trip:safetyResponse', async ({ threadId, needHelp }) => {
    const t = threads.get(threadId);
    if (!t || t.riderSocketId !== socket.id) return;
    if (!needHelp) { t.safetyOkAt = Date.now(); return; }
    await raiseStoppedRideReport(t, 'Rider pressed "I need help" during the ride safety check.');
    const smsResult = await smsTrustedContacts(t, `GoFair safety alert: ${t.riderName || 'Your contact'} pressed "I need help" during a GoFair ride. Driver ${t.driverName || ''} ${t.vehiclePlate || ''}. Live trip: ${trackLink(t)}. Please try to call them.`);
    socket.emit('trip:safetyHelpSent', { threadId, contactsTexted: smsResult.sent || 0 });
  });

  // Possible crash detected by a phone's motion sensors (rider or driver),
  // sent after the person said they need help or didn't answer in 30 s.
  socket.on('trip:crash', async ({ threadId, auto }, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    const t = threads.get(threadId);
    if (!t || (t.riderSocketId !== socket.id && t.driverSocketId !== socket.id)) return reply({ error: 'Trip not found' });
    if (t.crashAlertAt && Date.now() - t.crashAlertAt < 10 * 60000) return reply({ ok: true, repeat: true });
    t.crashAlertAt = Date.now();
    const who = t.riderSocketId === socket.id ? 'rider' : 'driver';
    await raiseStoppedRideReport(t, `POSSIBLE CRASH detected on the ${who}'s phone — ${auto ? 'no answer to "Were you in a crash?" within 30 seconds' : 'they pressed "I need help"'}. Call both now.`);
    const sms = await smsTrustedContacts(t, `GoFair safety alert: a possible crash was detected on ${t.riderName || 'your contact'}'s GoFair trip (driver ${t.driverName || ''} ${t.vehiclePlate || ''}). Live trip: ${trackLink(t)}. Please call them now.`);
    const other = who === 'rider' ? t.driverSocketId : t.riderSocketId;
    if (other) io.to(other).emit('trip:crashReported', { threadId, by: who });
    reply({ ok: true, contactsTexted: sms.sent || 0 });
  });

  // SOS button (rider or driver): straight to the safety desk, responders and trusted contacts.
  socket.on('trip:sos', async ({ threadId, lat, lng }, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    const t = threads.get(threadId);
    if (!t || (t.riderSocketId !== socket.id && t.driverSocketId !== socket.id)) return reply({ error: 'Trip not found' });
    const who = t.riderSocketId === socket.id ? 'rider' : 'driver';
    if (Number.isFinite(Number(lat))) t.lastDriverPos = t.lastDriverPos || { lat: Number(lat), lng: Number(lng), at: Date.now() };
    const at = Number.isFinite(Number(lat)) ? { lat: Number(lat), lng: Number(lng) } : (t.lastDriverPos || latLngOf(t.pickup));
    const msg = `SOS pressed by the ${who}. Trip ${t.id}.`;
    try { await drivers.createSupportReport({ reporterRole: who, reporterPhone: who === 'rider' ? t.riderPhone : t.driverPhone, threadId: t.id, message: 'STOPPED RIDE ALERT — ' + msg }); } catch (e) {}
    if (at) growth.recordIncident({ lat: at.lat, lng: at.lng, kind: 'sos', country: t.country, threadId: t.id, driverId: t.driverId }).catch(() => {});
    const a = await safetydesk.raise({ kind: 'sos', t, lat: at?.lat, lng: at?.lng, message: msg, trackUrl: trackLink(t), sendSms: sms.sendSms }).catch(() => null);
    if (a && !a.repeat) io.to('admin:safety').emit('safety:alert', { id: a.id, kind: 'sos' });
    const c = await smsTrustedContacts(t, `GoFair SOS: ${t.riderName || 'your contact'} pressed SOS on a GoFair trip (driver ${t.driverName || ''} ${t.vehiclePlate || ''}). Live: ${trackLink(t)}. Call them now.`).catch(() => ({}));
    const other = who === 'rider' ? t.driverSocketId : t.riderSocketId;
    if (other) io.to(other).emit('trip:crashReported', { threadId, by: who });
    reply({ ok: true, notified: a?.notified || [], contactsTexted: c?.sent || 0 });
  });

  // Admin dashboards join rooms for live safety alerts and support chats.
  socket.on('admin:join', ({ token }) => { if (drivers.verifyAdminToken(token)) { socket.join('admin:safety'); socket.join('admin:support'); } });

  // ---------------- Customer wallet ----------------
  const myPhone = () => socket.data.role === 'rider' && socket.data.riderPhone && !/^guest/.test(socket.data.riderPhone) ? socket.data.riderPhone : null;
  socket.on('wallet:get', async (_, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    const ph = myPhone(); if (!ph) return reply({ error: 'Add your phone number first.' });
    const cur = config.getCountry(socket.data.country || config.DEFAULT_COUNTRY).currency;
    reply({ ...(await customer.wallet(ph)), currency: cur, rewards: await customer.rewardsView(ph, cur), mobileMoney: config.getCountry(socket.data.country || config.DEFAULT_COUNTRY).mobileMoney || [] });
  });
  socket.on('wallet:topup', async ({ amount, method, payPhone }, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    const ph = myPhone(); if (!ph) return reply({ error: 'Add your phone number first.' });
    const country = socket.data.country || config.DEFAULT_COUNTRY; const cur = config.getCountry(country).currency;
    amount = Math.round(Number(amount) * 100) / 100;
    if (!(amount > 0)) return reply({ error: 'Enter an amount.' });
    if (method !== 'card' && !(config.getCountry(country).mobileMoney || []).includes(method)) return reply({ error: 'That payment method is not available here.' });
    const txId = await customer.startTopup(ph, amount, method, null, cur);
    try {
      let r;
      if (method === 'momo') r = await payments.momoRequestToPay({ amount, phoneNumber: payPhone || ph, externalId: txId, payerMessage: 'GoFair wallet top-up', payeeNote: 'GoFair wallet', country });
      else if (method === 'airtel') r = await payments.airtelRequestToPay({ amount, phoneNumber: payPhone || ph, reference: txId, country });
      else if (['mpesa', 'ecocash'].includes(method)) r = await payments.requestByProvider(method, { amount, phoneNumber: payPhone || ph, reference: txId });
      else r = await payments.flwInitiatePayment({ amount, currency: cur, txRef: txId, customerPhone: ph, customerName: socket.data.name || 'Customer' });
      await customer.setTopupRef(txId, r.providerReferenceId || txId);
      reply({ ok: true, txId, simulated: !!r.simulated, checkoutLink: r.link || null });
    } catch (e) { await customer.finishTopup(txId, false); reply({ error: 'Could not start the payment — try again.' }); }
  });
  socket.on('wallet:topupStatus', async ({ txId }, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    const tx = await customer.getTx(txId);
    const ph = myPhone();
    if (!tx || !ph || tx.phone_key !== customer.phoneKey(ph)) return reply({ error: 'Not found' });
    if (tx.status !== 'pending') return reply({ status: tx.status, wallet: await customer.wallet(ph) });
    let check;
    try {
      if (tx.method === 'momo') check = await payments.momoGetStatus(tx.provider_ref);
      else if (tx.method === 'airtel') check = await payments.airtelGetStatus(tx.provider_ref, socket.data.country);
      else if (['mpesa', 'ecocash'].includes(tx.method)) check = await payments.statusByProvider(tx.method, tx.provider_ref);
      else check = await payments.flwVerifyByTxRef(tx.id);
    } catch (e) { return reply({ status: 'pending' }); }
    if (check.status === 'SUCCESSFUL') await customer.finishTopup(txId, true);
    else if (check.status === 'FAILED') await customer.finishTopup(txId, false);
    const after = await customer.getTx(txId);
    reply({ status: after.status, wallet: await customer.wallet(ph) });
  });
  socket.on('trip:payWallet', async ({ threadId }, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    const t = threads.get(threadId); const ph = myPhone();
    if (!t || t.status !== 'accepted' || !ph || t.riderPhone !== ph) return reply({ error: 'This trip is not ready for payment.' });
    if (t.business) return reply({ error: `This ride is charged to ${t.business.name}.` });
    if (t.paidBy) return reply({ error: 'This trip is already paid.' });
    const due = amountDue(t);
    const country = t.country || config.DEFAULT_COUNTRY; const cur = config.getCountry(country).currency;
    const m = await customer.move(ph, -due, 'trip', { currency: cur, method: 'wallet', note: `Trip with ${t.driverName || 'driver'}`, ref: t.id });
    if (m.error) return reply(m);
    t.paidBy = 'wallet';
    await growth.creditWallet(t.driverId, due, 'Trip paid from the customer\'s GoFair wallet', 'rider_wallet').catch(e => console.warn('wallet credit', e.message));
    const d = await drivers.findById(t.driverId); if (d) await broadcastWalletUpdate(t.driverId, d).catch(() => {});
    if (t.driverSocketId) io.to(t.driverSocketId).emit('trip:paidWallet', { threadId, amount: due, currency: cur });
    reply({ ok: true, paid: due, balance: m.balance });
  });

  // ---------------- Split fare ----------------
  socket.on('split:create', async ({ threadId, friends }, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    const t = threads.get(threadId); const ph = myPhone();
    if (!t || !ph || t.riderPhone !== ph) return reply({ error: 'Trip not found.' });
    const country = t.country || config.DEFAULT_COUNTRY; const cur = config.getCountry(country).currency;
    const total = t.business ? 0 : amountDue(t);
    const r = await customer.createSplits({ threadId, requesterPhone: ph, requesterName: t.riderName || socket.data.name, friends, total, currency: cur, country,
      tripLabel: `${t.pickupName || ''}${t.dropName ? ' → ' + t.dropName : ''}` });
    if (r.error) return reply(r);
    const base = process.env.PUBLIC_BASE_URL || 'https://gofair-app.onrender.com';
    for (const sp of r.splits) {
      sms.sendSms([sp.phone], `${t.riderName || 'Your friend'} asks you to pay your share of a GoFair trip: ${cur} ${sp.amount.toLocaleString()}. Pay here: ${base}/pay.html?s=${sp.id}`, country).catch(() => {});
      sp.link = `${base}/pay.html?s=${sp.id}`;
    }
    reply(r);
  });
  socket.on('split:list', async ({ threadId }, ack) => {
    const ph = myPhone(); if (typeof ack === 'function') ack({ splits: ph ? await customer.splitsFor(threadId, ph) : [] });
  });

  // ---------------- Rewards ----------------
  socket.on('rewards:redeem', async (_, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    const ph = myPhone(); if (!ph) return reply({ error: 'Add your phone number first.' });
    reply(await customer.redeemPoints(ph, config.getCountry(socket.data.country || config.DEFAULT_COUNTRY).currency));
  });

  // ---------------- Live support chat ----------------
  const convOf = () => socket.data.role === 'driver' && socket.data.driverId ? 'd:' + socket.data.driverId
    : (myPhone() ? 'r:' + customer.phoneKey(myPhone()) : null);
  socket.on('support:open', async (_, ack) => {
    const c = convOf(); if (!c) return typeof ack === 'function' && ack({ error: 'Add your phone number first.' });
    socket.join('support:' + c);
    const room = io.sockets.adapter.rooms.get('admin:support');
    if (typeof ack === 'function') ack({ convId: c, messages: await customer.messages(c), agentsOnline: room ? room.size : 0 });
  });
  socket.on('support:send', async ({ text }, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    const c = convOf(); if (!c) return reply({ error: 'Add your phone number first.' });
    const isDriver = c.startsWith('d:');
    const before = await customer.messages(c);
    const m = await customer.addMessage({ convId: c, who: 'user', name: socket.data.name || (isDriver ? 'Driver' : 'Customer'),
      text, phone: isDriver ? socket.data.phone : myPhone(), role: isDriver ? 'driver' : 'rider', country: socket.data.country });
    if (!m) return reply({ error: 'Type a message.' });
    socket.join('support:' + c);
    io.to('support:' + c).emit('support:message', m);
    io.to('admin:support').emit('support:new', { convId: c, name: m.name, text: m.text });
    reply({ ok: true });
    const room = io.sockets.adapter.rooms.get('admin:support');
    const recentBot = before.slice(-3).some(x => x.who === 'bot');
    if (!(room && room.size) && !recentBot) {
      const bot = await customer.addMessage({ convId: c, who: 'bot', name: 'GoFair', text: 'Thanks — your message is with the GoFair team and we\'ll reply here as soon as someone is available. If you are in danger, use the 🚨 SOS button in your trip or call the emergency number.' });
      io.to('support:' + c).emit('support:message', bot);
    }
  });

  // Driver's phone reports its own speeding warnings (counted in the safety score).

  // Driver's phone reports its own speeding warnings (counted in the safety score).
  socket.on('driver:event', ({ kind }) => {
    if (!socket.data.driverId || !['speeding'].includes(kind)) return;
    growth.driverEvent(socket.data.driverId, kind).catch(() => {});
  });

  // Rider shares the trip with trusted contacts when it starts. With SMS
  // configured the server texts them; otherwise the phone opens WhatsApp/SMS.
  socket.on('trip:notifyContacts', async ({ threadId, contacts }, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    const t = threads.get(threadId);
    if (!t || t.riderSocketId !== socket.id) return reply({ error: 'Trip not found' });
    t.trustedContacts = (Array.isArray(contacts) ? contacts : [])
      .filter(c => c && c.phone).slice(0, 3)
      .map(c => ({ name: String(c.name || '').slice(0, 40), phone: String(c.phone).slice(0, 20) }));
    const car = [t.vehicleColor, t.vehicleModel, t.vehiclePlate].filter(Boolean).join(' ');
    const msg = `${t.riderName || 'Your contact'} is on a GoFair trip with ${t.driverName || 'a driver'}${car ? ' (' + car + ')' : ''}. Follow it live: ${trackLink(t)}`;
    const result = await smsTrustedContacts(t, msg);
    reply({ ok: true, sent: result.sent || 0, simulated: !!result.simulated, message: msg });
  });

  // ---------------- In-app calls (WebRTC voice) ----------------
  // The server only passes messages between the two phones of a matched
  // trip; the voice itself goes directly phone-to-phone.
  function callPeer(threadId) {
    const t = threads.get(threadId);
    if (!t || !['accepted'].includes(t.status)) return null;
    if (t.driverSocketId === socket.id) return { t, to: t.riderSocketId, from: 'driver', name: t.driverName };
    if (t.riderSocketId === socket.id) return { t, to: t.driverSocketId, from: 'rider', name: t.riderName || 'Customer' };
    return null;
  }
  socket.on('call:invite', ({ threadId }, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    const p = callPeer(threadId);
    if (!p) return reply({ error: 'Calls are available during a matched trip.' });
    if (!p.to || !io.sockets.sockets.get(p.to)) return reply({ error: 'offline' });
    io.to(p.to).emit('call:incoming', { threadId, from: p.from, name: p.name });
    reply({ ok: true });
  });
  for (const ev of ['call:accept', 'call:decline', 'call:end', 'call:signal']) {
    socket.on(ev, (payload) => {
      const p = callPeer(payload?.threadId);
      if (p && p.to) io.to(p.to).emit(ev, { threadId: payload.threadId, data: payload.data, from: p.from });
    });
  }

  // Provider goes online / offline.
  socket.on('driver:setOnline', async ({ online }, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    if (socket.data.role !== 'driver' || !socket.data.driverId) return reply({ error: 'Not signed in' });
    socket.data.offline = !online;
    if (!online) {
      for (const room of socket.rooms) if (room.startsWith('driver:')) socket.leave(room);
    } else {
      const d = await drivers.findById(socket.data.driverId);
      if (d) await admitDriverIfEligible(socket.id, d);
    }
    push.setDriverState(socket.data.driverId, { online: !!online }).catch(() => {});
    reply({ ok: true, online: !!online });
  });

  // Customer adds a tip after the trip (paid to the driver directly; no commission).
  socket.on('trip:tip', async ({ threadId, amount }, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    const a = Number(amount);
    if (!socket.data.riderPhone || !Number.isFinite(a) || a <= 0) return reply({ error: 'Enter a tip amount.' });
    const trip = await trips.getTripByThreadId(threadId).catch(() => null);
    if (!trip || trip.rider_phone !== socket.data.riderPhone || trip.status !== 'completed') return reply({ error: 'Trip not found.' });
    if (Date.now() - Number(trip.ended_at) > 24 * 3600 * 1000) return reply({ error: 'Tips can be added within a day of the trip.' });
    await pool.query('UPDATE trips SET tip_amount = $2 WHERE thread_id = $1', [threadId, a]);
    const msg = `${trip.rider_name || 'Your customer'} added a tip of ${trip.currency || ''} ${a.toLocaleString()} — collect it with the fare. You keep all of it.`;
    const sid = driverSocketsByDriverId.get(trip.driver_id);
    if (sid) io.to(sid).emit('trip:tip', { threadId, amount: a, currency: trip.currency, message: msg });
    push.notifyDriver(trip.driver_id, { kind: 'tip', title: '🎉 You got a tip', body: msg, tag: 'tip-' + threadId, url: '/?provider=1', ttl: 3600 }).catch(() => {});
    reply({ ok: true });
  });

  // Customer reports something left in the vehicle.
  socket.on('trip:lostItem', async ({ threadId, text }, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    const trip = await trips.getTripByThreadId(threadId).catch(() => null);
    if (!trip || !socket.data.riderPhone || trip.rider_phone !== socket.data.riderPhone) return reply({ error: 'Trip not found.' });
    const what = String(text || '').trim().slice(0, 500);
    if (!what) return reply({ error: 'Describe what you left behind.' });
    const d = trip.driver_id ? await drivers.findById(trip.driver_id).catch(() => null) : null;
    await drivers.createSupportReport({
      reporterRole: 'rider', reporterPhone: socket.data.riderPhone, threadId,
      message: `LOST ITEM — "${what}". Trip ${threadId} on ${new Date(Number(trip.ended_at)).toISOString().slice(0, 16).replace('T', ' ')}. Driver: ${trip.driver_name || '?'} ${d?.phone || ''}. Customer: ${trip.rider_name || ''} ${trip.rider_phone || ''}.`
    });
    const msg = `${trip.rider_name || 'A customer'} thinks they left something in your vehicle: "${what}". Please call them on ${trip.rider_phone}.`;
    const sid = driverSocketsByDriverId.get(trip.driver_id);
    if (sid) io.to(sid).emit('trip:lostItem', { threadId, message: msg });
    push.notifyDriver(trip.driver_id, { kind: 'lost', title: 'Lost item report', body: msg, tag: 'lost-' + threadId, url: '/?provider=1', ttl: 86400 }).catch(() => {});
    if (d?.phone) sms.sendSms([d.phone], `GoFair: ${msg}`, d.country);
    reply({ ok: true });
  });

  // Driver rates the passenger after the trip.
  socket.on('trip:rateRider', async ({ threadId, stars }, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    const t = threads.get(threadId);
    const n = Number(stars);
    if (!t || t.driverSocketId !== socket.id || !t.riderPhone || !Number.isInteger(n) || n < 1 || n > 5) return reply({ error: 'Could not save rating' });
    await extras.rateRider({ riderPhone: t.riderPhone, driverId: t.driverId, threadId, stars: n });
    reply({ ok: true });
  });

  // Tell the other person that audio recording is on (like Uber does).
  socket.on('trip:recording', ({ threadId, on }) => {
    const t = threads.get(threadId);
    if (!t) return;
    const by = t.driverSocketId === socket.id ? 'driver' : t.riderSocketId === socket.id ? 'rider' : null;
    if (!by) return;
    const other = by === 'driver' ? t.riderSocketId : t.driverSocketId;
    if (other) io.to(other).emit('trip:recording', { threadId, by, on: !!on });
  });

  socket.on('trip:arrived', ({ threadId }) => {
    const t = threads.get(threadId);
    if (!t || t.status !== 'accepted' || t.driverSocketId !== socket.id) return;
    t.driverArrived = true;
    t.arrivedAt = Date.now();
    if (t.riderSocketId) io.to(t.riderSocketId).emit('trip:driverArrived', { threadId });
  });

  // Rider cancels after being matched. Free if the driver hasn't arrived
  // yet; past that point, it cost the driver real time and fuel, so the
  // rider's NEXT fare suggestion carries a small bump — a nudge, not a
  // ban, and it clears itself the moment they actually request again.
  socket.on('trip:cancel', async ({ threadId }) => {
    const t = threads.get(threadId);
    if (!t || t.status !== 'accepted' || t.riderSocketId !== socket.id) return;
    t.status = 'declined';

    let penalized = false;
    if (t.driverArrived && t.riderPhone) {
      await riders.applyCancellationPenalty(t.riderPhone);
      penalized = true;
    }

    const r = requests.get(t.requestId);
    await trips.recordTrip({
      requestId: t.requestId, threadId, riderPhone: t.riderPhone, riderName: r?.riderName,
      driverId: t.driverId, driverName: t.driverName,
      serviceCategory: t.serviceCategory || 'ride', vehicleType: t.vehicleType, country: r?.country || config.DEFAULT_COUNTRY,
      currency: config.getCountry(r?.country || config.DEFAULT_COUNTRY).currency,
      pickupName: r?.pickupName, dropName: r?.dropName, pickup: r?.pickup, drop: r?.drop, km: r?.km,
      finalPrice: t.finalPrice, status: 'cancelled', cancelledBy: 'rider', penalized, createdAt: r?.createdAt
    });

    io.to(t.driverSocketId).emit('trip:cancelledByRider', { threadId, penalized });
    socket.emit('trip:cancelConfirmed', { threadId, penalized });
  });

  // Rider rates the driver once a trip is complete. The thread record is
  // kept around after completion specifically so this still works —
  // nothing to look up on the (now-deleted) original ride request.
  socket.on('trip:rate', async ({ threadId, stars }, ack) => {
    const t = threads.get(threadId);
    const n = Number(stars);
    if (!t || t.riderSocketId !== socket.id || !Number.isInteger(n) || n < 1 || n > 5) {
      return ack && ack({ error: 'Invalid rating' });
    }
    const summary = await ratings.addRating(t.driverId, t.riderPhone, n);
    await trips.attachRatingToTrip(threadId, n);
    const driverSocketId = driverSocketsByDriverId.get(t.driverId);
    if (driverSocketId) io.to(driverSocketId).emit('rating:received', { stars: n, summary });
    ack && ack({ ok: true, summary });
  });

  socket.on('thread:decline', ({ threadId, by }) => {
    const t = threads.get(threadId);
    if (!t) return;
    t.status = 'declined';
    const r = requests.get(t.requestId);
    if (by === 'driver') {
      if (r) io.to(r.riderSocketId).emit('thread:closed', { threadId });
    } else {
      io.to(t.driverSocketId).emit('thread:closed', { threadId });
    }
  });

  socket.on('disconnect', () => {
    if (socket.data.role === 'rider') {
      for (const [id, r] of requests) {
        if (r.riderSocketId === socket.id) {
          requests.delete(id);
          io.emit('ride:removed', { requestId: id });
          for (const [tid, t] of threads) {
            if (t.requestId === id && t.status === 'open') {
              t.status = 'declined';
              io.to(t.driverSocketId).emit('thread:closed', { threadId: tid });
            }
          }
        }
      }
    } else if (socket.data.role === 'driver') {
      if (socket.data.driverId) driverSocketsByDriverId.delete(socket.data.driverId);
      for (const [tid, t] of threads) {
        if (t.driverSocketId === socket.id && t.status === 'open') {
          t.status = 'declined';
          const r = requests.get(t.requestId);
          if (r) io.to(r.riderSocketId).emit('thread:closed', { threadId: tid });
        }
      }
    }
  });
});

const PORT = process.env.PORT || 3000;

initSchema()
  .then(() => bookings.initBookingsSchema())
  .then(() => auth.initAuth())
  .then(() => push.initPush().catch(e => console.warn('Push notifications unavailable:', e.message)))
  .then(() => selfiecheck.initSelfieChecks())
  .then(() => trust.initTrust())
  .then(() => growth.initGrowth())
  .then(() => business.initBusiness())
  .then(() => intercity.initIntercity())
  .then(() => safetydesk.initSafetyDesk())
  .then(() => insurance.initInsurance())
  .then(() => advances.initAdvances())
  .then(() => food.initFood())
  .then(() => customer.initCustomer())
  .then(() => passes.initPasses())
  .then(() => accounts.initAccounts())
  .then(() => pool.query(`CREATE TABLE IF NOT EXISTS driver_sms_alerts (driver_id TEXT PRIMARY KEY, enabled BOOLEAN NOT NULL DEFAULT TRUE, lat DOUBLE PRECISION, lng DOUBLE PRECISION, last_sent BIGINT, updated_at BIGINT NOT NULL)`))
  .then(() => loadPhonePrivacy())
  .then(() => {
    server.listen(PORT, () => console.log(`GoFair server listening on port ${PORT}`));
  })
  .catch((e) => {
    console.error('✖ Could not set up the database schema — check DATABASE_URL.', e);
    process.exit(1);
  });
