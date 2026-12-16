/**
 * Rides booked for later — designed around "name your price".
 *
 * 1. The rider picks a time (20 minutes to 7 days ahead) and proposes a fare.
 * 2. Matching drivers see it in "Booked rides". A driver can accept the
 *    rider's fare straight away, or send a different price.
 * 3. The rider sees those offers under "My bookings" and accepts one —
 *    whenever suits them; nobody has to be online at the same moment.
 * 4. Once confirmed, both get reminders 60 and 15 minutes before.
 * 5. 15 minutes before pickup the booking becomes a normal live trip
 *    (start code, tracking, safety checks all apply).
 *
 * Bookings are stored in the database so they survive server restarts.
 */
const { pool } = require('./db');

let seq = 0;
const newId = () => `bkg_${Date.now().toString(36)}_${(++seq).toString(36)}`;

const MIN_LEAD_MS = 20 * 60 * 1000;
const MAX_LEAD_MS = 7 * 24 * 3600 * 1000;
const ACTIVATE_BEFORE_MS = 15 * 60 * 1000;

async function initBookingsSchema() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS bookings (
      id               TEXT PRIMARY KEY,
      rider_phone      TEXT NOT NULL,
      rider_name       TEXT,
      country          TEXT NOT NULL,
      service_category TEXT NOT NULL,
      vehicle_type     TEXT NOT NULL,
      pickup           JSONB NOT NULL,
      drop_point       JSONB NOT NULL,
      stops            JSONB NOT NULL DEFAULT '[]',
      pickup_name      TEXT,
      drop_name        TEXT,
      km               DOUBLE PRECISION,
      proposed_fare    NUMERIC NOT NULL,
      car_type_note    TEXT,
      scheduled_at     BIGINT NOT NULL,
      status           TEXT NOT NULL DEFAULT 'open', -- open | confirmed | active | completed | cancelled | expired
      driver_id        TEXT,
      driver_name      TEXT,
      final_price      NUMERIC,
      offers           JSONB NOT NULL DEFAULT '[]',
      reminded_60      BOOLEAN NOT NULL DEFAULT FALSE,
      reminded_15      BOOLEAN NOT NULL DEFAULT FALSE,
      thread_id        TEXT,
      cancelled_by     TEXT,
      created_at       BIGINT NOT NULL
    );
    -- Booking for someone else (passenger) or a delivery to someone else (recipient): { name, phone }
    ALTER TABLE bookings ADD COLUMN IF NOT EXISTS passenger JSONB;
    ALTER TABLE bookings ADD COLUMN IF NOT EXISTS recipient JSONB;
    CREATE INDEX IF NOT EXISTS idx_bookings_status_time ON bookings(status, scheduled_at);
    CREATE INDEX IF NOT EXISTS idx_bookings_rider ON bookings(rider_phone);
    CREATE INDEX IF NOT EXISTS idx_bookings_driver ON bookings(driver_id);
  `);
}

function rowToBooking(r) {
  if (!r) return null;
  return {
    id: r.id, riderPhone: r.rider_phone, riderName: r.rider_name, country: r.country,
    serviceCategory: r.service_category, vehicleType: r.vehicle_type,
    pickup: r.pickup, drop: r.drop_point, stops: r.stops || [],
    pickupName: r.pickup_name, dropName: r.drop_name, km: r.km,
    proposedFare: Number(r.proposed_fare), carTypeNote: r.car_type_note,
    scheduledAt: Number(r.scheduled_at), status: r.status,
    driverId: r.driver_id, driverName: r.driver_name,
    finalPrice: r.final_price != null ? Number(r.final_price) : null,
    offers: r.offers || [], reminded60: r.reminded_60, reminded15: r.reminded_15,
    threadId: r.thread_id, cancelledBy: r.cancelled_by, createdAt: Number(r.created_at),
    passenger: r.passenger || null, recipient: r.recipient || null
  };
}

function validateTime(scheduledAt) {
  const t = Number(scheduledAt), now = Date.now();
  if (!Number.isFinite(t)) return 'Choose a date and time.';
  if (t < now + MIN_LEAD_MS) return 'Book at least 20 minutes ahead — for sooner, request a ride now.';
  if (t > now + MAX_LEAD_MS) return 'You can book up to 7 days ahead.';
  return null;
}

async function create(b) {
  const id = newId();
  await pool.query(
    `INSERT INTO bookings (id, rider_phone, rider_name, country, service_category, vehicle_type, pickup, drop_point, stops,
       pickup_name, drop_name, km, proposed_fare, car_type_note, scheduled_at, status, created_at, passenger, recipient)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,'open',$16,$17,$18)`,
    [id, b.riderPhone, b.riderName, b.country, b.serviceCategory, b.vehicleType, JSON.stringify(b.pickup), JSON.stringify(b.drop),
     JSON.stringify(b.stops || []), b.pickupName, b.dropName, b.km, b.proposedFare, b.carTypeNote || null, b.scheduledAt, Date.now(),
     b.passenger ? JSON.stringify(b.passenger) : null, b.recipient ? JSON.stringify(b.recipient) : null]
  );
  return get(id);
}

async function get(id) {
  const { rows } = await pool.query('SELECT * FROM bookings WHERE id = $1', [id]);
  return rowToBooking(rows[0]);
}

async function listForRider(phone) {
  const { rows } = await pool.query(
    `SELECT * FROM bookings WHERE rider_phone = $1 AND (status IN ('open','confirmed','active') OR scheduled_at > $2)
     ORDER BY scheduled_at ASC LIMIT 30`, [phone, Date.now() - 24 * 3600 * 1000]);
  return rows.map(rowToBooking);
}

// Open bookings a driver could take, plus the ones they've confirmed.
async function listForDriver(driverId, country, offerings) {
  const { rows } = await pool.query(
    `SELECT * FROM bookings WHERE scheduled_at > $1 AND (
       (status = 'open' AND country = $2) OR (driver_id = $3 AND status IN ('confirmed','active'))
     ) ORDER BY scheduled_at ASC LIMIT 50`, [Date.now(), country, driverId]);
  const can = new Set((offerings || []).map(o => `${o.category}:${o.subType}`));
  return rows.map(rowToBooking).filter(b => b.driverId === driverId || can.has(`${b.serviceCategory}:${b.vehicleType}`));
}

// Driver accepts the rider's fare outright → confirmed.
async function driverAccept(id, driver) {
  const { rows } = await pool.query(
    `UPDATE bookings SET status = 'confirmed', driver_id = $2, driver_name = $3, final_price = proposed_fare
     WHERE id = $1 AND status = 'open' AND scheduled_at > $4 RETURNING *`,
    [id, driver.id, driver.fullName, Date.now()]);
  return rowToBooking(rows[0]);
}

// Driver offers a different price; the rider decides later.
async function driverOffer(id, driver, price) {
  const b = await get(id);
  if (!b || b.status !== 'open') return { error: 'This booking is no longer open.' };
  const offers = b.offers.filter(o => o.driverId !== driver.id);
  offers.push({
    driverId: driver.id, driverName: driver.fullName, price,
    vehicle: [driver.vehicleColor, driver.vehicleModel].filter(Boolean).join(' ') || null, ts: Date.now()
  });
  await pool.query('UPDATE bookings SET offers = $2 WHERE id = $1 AND status = \'open\'', [id, JSON.stringify(offers.slice(-10))]);
  return { booking: await get(id) };
}

// Rider picks one driver's offer → confirmed at that price.
async function riderAcceptOffer(id, riderPhone, driverId) {
  const b = await get(id);
  if (!b || b.riderPhone !== riderPhone) return { error: 'Booking not found.' };
  if (b.status !== 'open') return { error: 'This booking is no longer open.' };
  const offer = b.offers.find(o => o.driverId === driverId);
  if (!offer) return { error: 'That offer was withdrawn.' };
  const { rows } = await pool.query(
    `UPDATE bookings SET status = 'confirmed', driver_id = $2, driver_name = $3, final_price = $4
     WHERE id = $1 AND status = 'open' RETURNING *`, [id, driverId, offer.driverName, offer.price]);
  return { booking: rowToBooking(rows[0]) };
}

async function riderCancel(id, riderPhone) {
  const { rows } = await pool.query(
    `UPDATE bookings SET status = 'cancelled', cancelled_by = 'rider'
     WHERE id = $1 AND rider_phone = $2 AND status IN ('open','confirmed') RETURNING *`, [id, riderPhone]);
  return rowToBooking(rows[0]);
}

// A driver dropping a confirmed booking puts it back on the open list.
async function driverCancel(id, driverId) {
  const { rows } = await pool.query(
    `UPDATE bookings SET status = 'open', driver_id = NULL, driver_name = NULL, final_price = NULL,
       offers = '[]', reminded_60 = FALSE, reminded_15 = FALSE
     WHERE id = $1 AND driver_id = $2 AND status = 'confirmed' RETURNING *`, [id, driverId]);
  return rowToBooking(rows[0]);
}

async function setStatus(id, status, extra = {}) {
  await pool.query('UPDATE bookings SET status = $2, thread_id = COALESCE($3, thread_id) WHERE id = $1', [id, status, extra.threadId || null]);
}
async function markReminded(id, which) {
  await pool.query(`UPDATE bookings SET ${which === 60 ? 'reminded_60' : 'reminded_15'} = TRUE WHERE id = $1`, [id]);
}

// Everything the scheduler needs to look at on each tick.
async function dueWork() {
  const now = Date.now();
  const { rows: confirmed } = await pool.query(
    `SELECT * FROM bookings WHERE status = 'confirmed' AND scheduled_at <= $1`, [now + 61 * 60 * 1000]);
  const { rows: stale } = await pool.query(
    `UPDATE bookings SET status = 'expired' WHERE status = 'open' AND scheduled_at <= $1 RETURNING *`, [now]);
  return { confirmed: confirmed.map(rowToBooking), expired: stale.map(rowToBooking) };
}

module.exports = {
  MIN_LEAD_MS, MAX_LEAD_MS, ACTIVATE_BEFORE_MS,
  initBookingsSchema, validateTime, create, get, listForRider, listForDriver,
  driverAccept, driverOffer, riderAcceptOffer, riderCancel, driverCancel,
  setStatus, markReminded, dueWork
};
