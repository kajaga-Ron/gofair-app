/**
 * Intercity trips — town to town, seat by seat (e.g. Kampala → Gulu,
 * Lusaka → Kitwe). A driver posts a trip with a date, time, number of
 * seats and a price per seat; riders find it and book seats. Fares are
 * paid to the driver at departure; GoFair's commission is taken from the
 * driver's wallet when the driver marks the trip as departed.
 */
const crypto = require('crypto');
const { pool } = require('./db');

const newId = (p) => p + '_' + crypto.randomBytes(6).toString('hex');
const town = (s) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 60);
const norm = (s) => town(s).toLowerCase();

async function initIntercity() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS intercity_trips (
      id             TEXT PRIMARY KEY,
      driver_id      TEXT NOT NULL,
      country        TEXT NOT NULL,
      from_town      TEXT NOT NULL,
      to_town        TEXT NOT NULL,
      from_key       TEXT NOT NULL,
      to_key         TEXT NOT NULL,
      depart_at      BIGINT NOT NULL,
      seats_total    INT NOT NULL,
      seats_left     INT NOT NULL,
      price_per_seat NUMERIC NOT NULL,
      currency       TEXT,
      meeting_point  TEXT,
      note           TEXT,
      status         TEXT NOT NULL DEFAULT 'open', -- open | departed | cancelled
      created_at     BIGINT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS intercity_search ON intercity_trips (country, from_key, to_key, depart_at);
    ALTER TABLE intercity_trips ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'intercity'; -- intercity | city
    CREATE TABLE IF NOT EXISTS intercity_bookings (
      id          TEXT PRIMARY KEY,
      trip_id     TEXT NOT NULL,
      rider_phone TEXT NOT NULL,
      rider_name  TEXT,
      seats       INT NOT NULL,
      status      TEXT NOT NULL DEFAULT 'booked', -- booked | cancelled | cancelled_by_driver
      ts          BIGINT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS intercity_bookings_trip ON intercity_bookings (trip_id);
    CREATE INDEX IF NOT EXISTS intercity_bookings_rider ON intercity_bookings (rider_phone);
  `);
}

function tripView(r, driver) {
  return {
    id: r.id, country: r.country, from: r.from_town, to: r.to_town, departAt: Number(r.depart_at),
    seatsTotal: r.seats_total, seatsLeft: r.seats_left, pricePerSeat: Number(r.price_per_seat), currency: r.currency,
    meetingPoint: r.meeting_point, note: r.note, status: r.status, kind: r.kind || 'intercity',
    driver: driver ? { name: driver.full_name, phone: driver.phone, vehicle: [driver.vehicle_color, driver.vehicle_model].filter(Boolean).join(' '), plate: driver.vehicle_plate } : undefined
  };
}

async function postTrip(driver, b, currency) {
  const from = town(b.from), to = town(b.to);
  const departAt = Number(new Date(b.departAt).getTime());
  const seats = Math.round(Number(b.seats));
  const price = Number(b.pricePerSeat);
  if (!from || !to || norm(from) === norm(to)) return { error: 'Enter the town you leave from and the town you go to.' };
  const kind = b.kind === 'city' ? 'city' : 'intercity';
  const minLead = kind === 'city' ? 10 * 60000 : 30 * 60000;
  if (!Number.isFinite(departAt) || departAt < Date.now() + minLead || departAt > Date.now() + 30 * 86400000) return { error: `Departure must be at least ${kind === 'city' ? 10 : 30} minutes from now and within 30 days.` };
  if (!(seats >= 1 && seats <= 30)) return { error: 'Seats must be between 1 and 30.' };
  if (!(price > 0)) return { error: 'Enter the price per seat.' };
  const id = newId('ict');
  await pool.query(`INSERT INTO intercity_trips (id, driver_id, country, from_town, to_town, from_key, to_key, depart_at, seats_total, seats_left, price_per_seat, currency, meeting_point, note, created_at, kind)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$9,$10,$11,$12,$13,$14,$15)`,
    [id, driver.id, driver.country, from, to, norm(from), norm(to), departAt, seats, price, currency, town(b.meetingPoint) || null, String(b.note || '').slice(0, 200) || null, Date.now(), kind]);
  return { ok: true, id };
}

async function search({ country, from, to, date, kind }) {
  const params = [country, Date.now()];
  let where = "t.country = $1 AND t.status = 'open' AND t.depart_at > $2 AND t.seats_left > 0";
  if (kind === 'city' || kind === 'intercity') { params.push(kind); where += ` AND t.kind = $${params.length}`; }
  if (from) { params.push('%' + norm(from) + '%'); where += ` AND t.from_key LIKE $${params.length}`; }
  if (to) { params.push('%' + norm(to) + '%'); where += ` AND t.to_key LIKE $${params.length}`; }
  if (/^\d{4}-\d{2}-\d{2}$/.test(date || '')) {
    const s = new Date(date + 'T00:00:00').getTime() - 12 * 3600000; // generous window across time zones
    params.push(s, s + 48 * 3600000); where += ` AND t.depart_at >= $${params.length - 1} AND t.depart_at < $${params.length}`;
  }
  const { rows } = await pool.query(`SELECT t.*, d.full_name, d.phone, d.vehicle_model, d.vehicle_color, d.vehicle_plate
    FROM intercity_trips t JOIN drivers d ON d.id = t.driver_id WHERE ${where} ORDER BY t.depart_at LIMIT 50`, params);
  // Riders only see the driver's phone after they book.
  return rows.map(r => { const v = tripView(r, r); delete v.driver.phone; return v; });
}

async function popularRoutes(country) {
  const { rows } = await pool.query(`SELECT from_town, to_town, COUNT(*)::int n FROM intercity_trips WHERE country = $1 AND created_at > $2
    GROUP BY from_town, to_town ORDER BY n DESC LIMIT 6`, [country, Date.now() - 60 * 86400000]);
  return rows.map(r => ({ from: r.from_town, to: r.to_town }));
}

async function book(tripId, { phone, name, seats }) {
  seats = Math.round(Number(seats) || 1);
  if (!(seats >= 1 && seats <= 10)) return { error: 'Choose 1 to 10 seats.' };
  if (!phone || String(phone).replace(/\D/g, '').length < 9) return { error: 'Add your phone number first.' };
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query('SELECT * FROM intercity_trips WHERE id = $1 FOR UPDATE', [tripId]);
    const t = rows[0];
    if (!t || t.status !== 'open' || Number(t.depart_at) < Date.now()) { await client.query('ROLLBACK'); return { error: 'This trip is no longer taking bookings.' }; }
    if (t.seats_left < seats) { await client.query('ROLLBACK'); return { error: `Only ${t.seats_left} seat${t.seats_left === 1 ? '' : 's'} left.` }; }
    const { rows: dup } = await client.query("SELECT 1 FROM intercity_bookings WHERE trip_id = $1 AND rider_phone = $2 AND status = 'booked'", [tripId, phone]);
    if (dup.length) { await client.query('ROLLBACK'); return { error: 'You already have seats on this trip.' }; }
    const id = newId('icb');
    await client.query('INSERT INTO intercity_bookings (id, trip_id, rider_phone, rider_name, seats, ts) VALUES ($1,$2,$3,$4,$5,$6)', [id, tripId, phone, String(name || '').slice(0, 80), seats, Date.now()]);
    await client.query('UPDATE intercity_trips SET seats_left = seats_left - $2 WHERE id = $1', [tripId, seats]);
    await client.query('COMMIT');
    return { ok: true, id, driverId: t.driver_id, total: seats * Number(t.price_per_seat), currency: t.currency, trip: tripView({ ...t, seats_left: t.seats_left - seats }) };
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}

async function cancelBooking(bookingId, phone) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query("SELECT b.*, t.driver_id, t.from_town, t.to_town, t.depart_at FROM intercity_bookings b JOIN intercity_trips t ON t.id = b.trip_id WHERE b.id = $1 AND b.rider_phone = $2 AND b.status = 'booked' FOR UPDATE", [bookingId, phone]);
    const b = rows[0];
    if (!b) { await client.query('ROLLBACK'); return { error: 'Booking not found.' }; }
    await client.query("UPDATE intercity_bookings SET status = 'cancelled' WHERE id = $1", [bookingId]);
    await client.query('UPDATE intercity_trips SET seats_left = seats_left + $2 WHERE id = $1', [b.trip_id, b.seats]);
    await client.query('COMMIT');
    return { ok: true, driverId: b.driver_id, seats: b.seats, route: `${b.from_town} → ${b.to_town}` };
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}

async function riderBookings(phone) {
  const { rows } = await pool.query(`SELECT b.id AS booking_id, b.seats, b.status AS booking_status, t.*, d.full_name, d.phone, d.vehicle_model, d.vehicle_color, d.vehicle_plate
    FROM intercity_bookings b JOIN intercity_trips t ON t.id = b.trip_id JOIN drivers d ON d.id = t.driver_id
    WHERE b.rider_phone = $1 AND t.depart_at > $2 ORDER BY t.depart_at LIMIT 30`, [phone, Date.now() - 2 * 86400000]);
  return rows.map(r => ({ bookingId: r.booking_id, seats: r.seats, bookingStatus: r.booking_status, total: r.seats * Number(r.price_per_seat), ...tripView(r, r) }));
}

async function driverTrips(driverId) {
  const { rows } = await pool.query(`SELECT * FROM intercity_trips WHERE driver_id = $1 AND depart_at > $2 ORDER BY depart_at LIMIT 30`, [driverId, Date.now() - 2 * 86400000]);
  if (!rows.length) return [];
  const { rows: bk } = await pool.query("SELECT id, trip_id, rider_name, rider_phone, seats FROM intercity_bookings WHERE trip_id = ANY($1) AND status = 'booked' ORDER BY ts", [rows.map(r => r.id)]);
  return rows.map(r => ({ ...tripView(r), passengers: bk.filter(b => b.trip_id === r.id).map(b => ({ name: b.rider_name, phone: b.rider_phone, seats: b.seats })) }));
}

async function setTripStatus(driverId, tripId, status) {
  const { rows } = await pool.query("UPDATE intercity_trips SET status = $3 WHERE id = $1 AND driver_id = $2 AND status = 'open' RETURNING *", [tripId, driverId, status]);
  if (!rows[0]) return { error: 'Trip not found or already closed.' };
  const { rows: bk } = await pool.query("SELECT rider_phone, rider_name, seats FROM intercity_bookings WHERE trip_id = $1 AND status = 'booked'", [tripId]);
  if (status === 'cancelled') await pool.query("UPDATE intercity_bookings SET status = 'cancelled_by_driver' WHERE trip_id = $1 AND status = 'booked'", [tripId]);
  const t = rows[0];
  const seats = bk.reduce((s, b) => s + b.seats, 0);
  return { ok: true, trip: tripView(t), passengers: bk, seatsSold: seats, fareTotal: seats * Number(t.price_per_seat) };
}

module.exports = { initIntercity, postTrip, search, popularRoutes, book, cancelBooking, riderBookings, driverTrips, setTripStatus };
