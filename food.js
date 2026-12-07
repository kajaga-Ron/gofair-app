/**
 * Food delivery from restaurants.
 *
 * A restaurant is a GoFair shop account (category "Shop") that switches on
 * "Restaurant / food" and sets its location, opening hours and preparation
 * time. Its shop items are its menu. Customers browse open restaurants,
 * fill a basket and order. The restaurant accepts, cooks and taps "Ready";
 * GoFair then sends a delivery request to nearby delivery riders, who take
 * the food to the customer.
 *
 * Money: the customer pays for the food in the app (mobile money / card,
 * paid out to the restaurant minus commission) or — only where the
 * restaurant allows it — in cash to the rider, who then pays the restaurant
 * at pickup. The delivery fee is always paid to the rider.
 */
const crypto = require('crypto');
const { pool } = require('./db');

const newId = (p) => p + '_' + crypto.randomBytes(6).toString('hex');

async function initFood() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS food_places (
      driver_id    TEXT PRIMARY KEY,
      active       BOOLEAN NOT NULL DEFAULT TRUE,
      display_name TEXT,
      cuisine      TEXT,
      lat          DOUBLE PRECISION,
      lng          DOUBLE PRECISION,
      address      TEXT,
      prep_min     INT NOT NULL DEFAULT 20,
      open_from    TEXT NOT NULL DEFAULT '08:00',
      open_to      TEXT NOT NULL DEFAULT '22:00',
      cod_allowed  BOOLEAN NOT NULL DEFAULT FALSE,
      updated_at   BIGINT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS food_orders (
      id            TEXT PRIMARY KEY,
      place_id      TEXT NOT NULL,
      rider_phone   TEXT NOT NULL,
      rider_name    TEXT,
      items         JSONB NOT NULL,
      food_total    NUMERIC NOT NULL,
      delivery_fee  NUMERIC NOT NULL,
      currency      TEXT,
      country       TEXT,
      drop_lat      DOUBLE PRECISION,
      drop_lng      DOUBLE PRECISION,
      drop_name     TEXT,
      note          TEXT,
      pay_method    TEXT NOT NULL,          -- cash | momo | airtel | mpesa | card
      pay_status    TEXT NOT NULL DEFAULT 'unpaid', -- unpaid | pending | paid | cod
      pay_ref       TEXT,
      status        TEXT NOT NULL DEFAULT 'placed', -- awaiting_payment | placed | accepted | ready | on_the_way | delivered | declined | cancelled
      request_id    TEXT,
      thread_id     TEXT,
      courier_name  TEXT,
      courier_phone TEXT,
      ready_by      BIGINT,
      created_at    BIGINT NOT NULL,
      updated_at    BIGINT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS food_orders_place ON food_orders (place_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS food_orders_rider ON food_orders (rider_phone, created_at DESC);
  `);
}

function isOpenNow(p, tz) {
  const hm = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date());
  const [from, to] = [p.open_from || '00:00', p.open_to || '23:59'];
  return from <= to ? (hm >= from && hm < to) : (hm >= from || hm < to); // handles past-midnight closing
}

async function getPlace(driverId) {
  const { rows } = await pool.query('SELECT * FROM food_places WHERE driver_id = $1', [driverId]);
  const p = rows[0];
  return p ? { driverId, active: p.active, displayName: p.display_name, cuisine: p.cuisine, lat: p.lat, lng: p.lng, address: p.address,
    prepMin: p.prep_min, openFrom: p.open_from, openTo: p.open_to, codAllowed: p.cod_allowed } : null;
}
async function savePlace(driver, b) {
  const lat = Number(b.lat), lng = Number(b.lng);
  if (b.active !== false && !(Number.isFinite(lat) && Number.isFinite(lng))) return { error: 'Set the restaurant location (use "My location" while at the restaurant).' };
  const t = (s, d) => /^\d{2}:\d{2}$/.test(s || '') ? s : d;
  await pool.query(`INSERT INTO food_places (driver_id, active, display_name, cuisine, lat, lng, address, prep_min, open_from, open_to, cod_allowed, updated_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
    ON CONFLICT (driver_id) DO UPDATE SET active=$2, display_name=$3, cuisine=$4, lat=$5, lng=$6, address=$7, prep_min=$8, open_from=$9, open_to=$10, cod_allowed=$11, updated_at=$12`,
    [driver.id, b.active !== false, String(b.displayName || driver.fullName).slice(0, 80), String(b.cuisine || '').slice(0, 60) || null,
     Number.isFinite(lat) ? lat : null, Number.isFinite(lng) ? lng : null, String(b.address || '').slice(0, 120) || null,
     Math.min(120, Math.max(5, Math.round(Number(b.prepMin) || 20))), t(b.openFrom, '08:00'), t(b.openTo, '22:00'), !!b.codAllowed, Date.now()]);
  return { ok: true };
}

// Restaurants open in a country, nearest first when the customer's location is known.
async function listPlaces(country, tz, point) {
  const { rows } = await pool.query(`SELECT f.*, d.full_name, d.phone,
      (SELECT COUNT(*) FROM shop_listings s WHERE s.driver_id = f.driver_id AND s.active = TRUE)::int AS items,
      (SELECT photos_data->>0 FROM shop_listings s WHERE s.driver_id = f.driver_id AND s.active = TRUE AND jsonb_array_length(COALESCE(s.photos_data,'[]'::jsonb)) > 0 ORDER BY s.created_at LIMIT 1) AS cover
    FROM food_places f JOIN drivers d ON d.id = f.driver_id
    WHERE f.active = TRUE AND d.status = 'approved' AND d.country = $1 AND f.lat IS NOT NULL`, [country]);
  const dist = (p) => point && Number.isFinite(point.lat) ? Math.hypot((p.lat - point.lat) * 111, (p.lng - point.lng) * 111 * Math.cos(point.lat * Math.PI / 180)) : null;
  return rows.filter(r => r.items > 0).map(r => ({ id: r.driver_id, name: r.display_name || r.full_name, cuisine: r.cuisine, address: r.address, lat: r.lat, lng: r.lng,
    prepMin: r.prep_min, openFrom: r.open_from, openTo: r.open_to, open: isOpenNow(r, tz), codAllowed: r.cod_allowed, cover: r.cover || null, items: r.items,
    km: dist(r) != null ? Math.round(dist(r) * 10) / 10 : null }))
    .sort((a, b) => (b.open - a.open) || ((a.km ?? 999) - (b.km ?? 999)));
}

async function menu(placeId) {
  const { rows } = await pool.query(`SELECT id, name, price, unit, unit_custom_text, currency, photos_data, photo_data FROM shop_listings WHERE driver_id = $1 AND active = TRUE ORDER BY name`, [placeId]);
  return rows.map(r => ({ id: r.id, name: r.name, price: Number(r.price), currency: r.currency, unit: r.unit === 'other' ? r.unit_custom_text : r.unit,
    photo: (Array.isArray(r.photos_data) && r.photos_data[0]) || r.photo_data || null }));
}

async function createOrder({ placeId, riderPhone, riderName, items, drop, dropName, note, payMethod, deliveryFee, country, currency, tz }) {
  const place = await getPlace(placeId);
  if (!place || !place.active) return { error: 'This restaurant is not taking orders.' };
  if (!isOpenNow({ open_from: place.openFrom, open_to: place.openTo }, tz)) return { error: `This restaurant is closed now. It opens at ${place.openFrom}.` };
  const m = await menu(placeId);
  const lines = [];
  for (const it of Array.isArray(items) ? items : []) {
    const mi = m.find(x => x.id === it.id);
    const qty = Math.min(50, Math.max(1, Math.round(Number(it.qty) || 1)));
    if (mi) lines.push({ id: mi.id, name: mi.name, price: mi.price, qty });
  }
  if (!lines.length) return { error: 'Your basket is empty.' };
  if (!drop || !Number.isFinite(Number(drop.lat))) return { error: 'Set where the food should be delivered.' };
  if (payMethod === 'cash' && !place.codAllowed) return { error: 'This restaurant only accepts payment in the app.' };
  const foodTotal = lines.reduce((s, l) => s + l.price * l.qty, 0);
  const id = newId('fo');
  const now = Date.now();
  const status = payMethod === 'cash' ? 'placed' : 'awaiting_payment';
  await pool.query(`INSERT INTO food_orders (id, place_id, rider_phone, rider_name, items, food_total, delivery_fee, currency, country, drop_lat, drop_lng, drop_name, note, pay_method, pay_status, status, created_at, updated_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$17)`,
    [id, placeId, riderPhone, String(riderName || '').slice(0, 80), JSON.stringify(lines), foodTotal, Math.max(0, Math.round(Number(deliveryFee) || 0)), currency, country,
     Number(drop.lat), Number(drop.lng), String(dropName || '').slice(0, 120), String(note || '').slice(0, 200) || null, payMethod, payMethod === 'cash' ? 'cod' : 'unpaid', status, now]);
  return { ok: true, id, foodTotal, place };
}

const orderView = (o) => o && ({ id: o.id, placeId: o.place_id, riderPhone: o.rider_phone, riderName: o.rider_name, items: o.items, foodTotal: Number(o.food_total),
  deliveryFee: Number(o.delivery_fee), currency: o.currency, country: o.country, drop: { lat: o.drop_lat, lng: o.drop_lng }, dropName: o.drop_name, note: o.note,
  payMethod: o.pay_method, payStatus: o.pay_status, status: o.status, requestId: o.request_id, threadId: o.thread_id, courierName: o.courier_name,
  courierPhone: o.courier_phone, readyBy: o.ready_by ? Number(o.ready_by) : null, createdAt: Number(o.created_at), updatedAt: Number(o.updated_at),
  placeName: o.place_name || undefined, placePhone: o.place_phone || undefined });

async function getOrder(id) {
  const { rows } = await pool.query(`SELECT o.*, COALESCE(f.display_name, d.full_name) AS place_name, d.phone AS place_phone FROM food_orders o
    JOIN drivers d ON d.id = o.place_id LEFT JOIN food_places f ON f.driver_id = o.place_id WHERE o.id = $1`, [id]);
  return orderView(rows[0]);
}
async function update(id, fields) {
  const keys = Object.keys(fields);
  if (!keys.length) return;
  const sets = keys.map((k, i) => `${k} = $${i + 2}`).join(', ');
  await pool.query(`UPDATE food_orders SET ${sets}, updated_at = $${keys.length + 2} WHERE id = $1`, [id, ...keys.map(k => fields[k]), Date.now()]);
}
async function ordersForPlace(placeId) {
  const { rows } = await pool.query(`SELECT * FROM food_orders WHERE place_id = $1 AND created_at > $2 AND status <> 'awaiting_payment' ORDER BY created_at DESC LIMIT 60`, [placeId, Date.now() - 2 * 86400000]);
  return rows.map(orderView);
}
async function ordersForRider(phone) {
  const { rows } = await pool.query(`SELECT o.*, COALESCE(f.display_name, d.full_name) AS place_name, d.phone AS place_phone FROM food_orders o
    JOIN drivers d ON d.id = o.place_id LEFT JOIN food_places f ON f.driver_id = o.place_id
    WHERE o.rider_phone = $1 ORDER BY o.created_at DESC LIMIT 20`, [phone]);
  return rows.map(orderView);
}
async function findByRequest(requestId) {
  const { rows } = await pool.query('SELECT id FROM food_orders WHERE request_id = $1', [requestId]);
  return rows[0] ? getOrder(rows[0].id) : null;
}

module.exports = { initFood, isOpenNow, getPlace, savePlace, listPlaces, menu, createOrder, getOrder, update, ordersForPlace, ordersForRider, findByRequest };
