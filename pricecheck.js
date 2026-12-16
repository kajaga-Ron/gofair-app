/**
 * Price check: are our fare rates in line with what people actually pay?
 *
 * GoFair riders and drivers bargain, and every finished trip records
 * its distance and the price they agreed. That makes the platform its
 * own market survey. For each country and vehicle this compares the
 * agreed prices with what the rate card suggested. If people keep
 * agreeing well above (or below) the suggestion, the rates are off, and
 * it recommends new ones for an admin to approve. Nothing changes until
 * an admin presses the button.
 *
 * Two extra signals:
 *   - how often the rider ended up paying more than they first offered
 *     (drivers pushing the price up means the suggestion is too low)
 *   - when the rates were last reviewed, so no country is forgotten.
 */

const { pool } = require('./db');
const config = require('./config');
const settings = require('./settings');

const WINDOW_DAYS = 90;
const MIN_TRIPS = 20;       // fewer than this and the numbers are noise
const DRIFT_TOLERANCE = 0.10; // within ±10% of the rate card counts as "in line"
const STALE_DAYS = 90;      // flag rates nobody has looked at for this long

function median(sorted) {
  if (!sorted.length) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function roundTo(code, amount) {
  return config.roundFare(code, amount);
}

async function rateUpdatedAt(country, vehicleType) {
  const { rows } = await pool.query('SELECT updated_at FROM settings WHERE key = $1', [`rate:${country}:${vehicleType}`])
    .catch(() => ({ rows: [] }));
  return rows[0] ? Number(rows[0].updated_at) : null;
}

async function priceCheck({ now = Date.now() } = {}) {
  const since = now - WINDOW_DAYS * 86400000;
  const { rows } = await pool.query(
    `SELECT country, vehicle_type, km, final_price, list_fare, proposed_fare, offer_count
       FROM trips
      WHERE status = 'completed' AND final_price > 0 AND km >= 1 AND ended_at > $1
        AND service_category IN ('ride', 'delivery', 'cargo')`,
    [since]
  );

  const byKey = new Map();
  for (const r of rows) {
    const key = `${r.country}|${r.vehicle_type}`;
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(r);
  }

  const out = [];
  for (const code of config.ACTIVE_COUNTRIES) {
    const country = config.getCountry(code);
    for (const vehicleType of Object.keys(country.rates)) {
      const override = await settings.getRateOverride(code, vehicleType);
      const current = override || country.rates[vehicleType];
      const overriddenAt = override ? await rateUpdatedAt(code, vehicleType) : null;
      const reviewedAt = overriddenAt || (country.ratesReviewed ? Date.parse(country.ratesReviewed) : null);

      const trips = byKey.get(`${code}|${vehicleType}`) || [];
      const ratios = [];
      let pushedUp = 0, withProposal = 0;
      for (const t of trips) {
        const km = Number(t.km);
        const final = Number(t.final_price);
        // Always compare with TODAY's rates, not the rate card at the time of
        // the trip (list_fare). Otherwise, after an admin approves a new rate,
        // the same old trips would keep recommending yet another change.
        const list = current.base + current.perKm * km;
        if (list > 0) ratios.push(final / list);
        if (Number(t.proposed_fare) > 0) {
          withProposal++;
          if (final > Number(t.proposed_fare)) pushedUp++;
        }
      }
      ratios.sort((a, b) => a - b);
      const ratio = median(ratios);

      let verdict = 'not_enough_data';
      let recommended = null;
      if (ratios.length >= MIN_TRIPS && ratio) {
        if (ratio > 1 + DRIFT_TOLERANCE) verdict = 'too_low';
        else if (ratio < 1 - DRIFT_TOLERANCE) verdict = 'too_high';
        else verdict = 'in_line';
        if (verdict !== 'in_line') {
          recommended = { base: roundTo(code, current.base * ratio), perKm: roundTo(code, current.perKm * ratio) };
        }
      }

      out.push({
        country: code, countryName: country.name, currency: country.currency, vehicleType,
        current: { base: current.base, perKm: current.perKm }, isOverridden: !!override,
        trips: ratios.length, minTrips: MIN_TRIPS,
        agreedVsSuggested: ratio ? Math.round(ratio * 100) / 100 : null,
        riderPaidMoreThanOffered: withProposal ? Math.round((pushedUp / withProposal) * 100) / 100 : null,
        verdict, recommended,
        reviewedAt, stale: !reviewedAt || now - reviewedAt > STALE_DAYS * 86400000
      });
    }
  }
  return { windowDays: WINDOW_DAYS, tolerance: DRIFT_TOLERANCE, staleDays: STALE_DAYS, rows: out };
}

module.exports = { priceCheck, median };
