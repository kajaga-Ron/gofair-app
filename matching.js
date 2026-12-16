/**
 * How far away a provider can be and still be offered a request.
 *
 * A request is shown first to the nearest providers, then the circle
 * widens step by step if nobody has responded. Dense cities (Lagos,
 * Nairobi, Kampala) get matched inside the first circle; quiet ones
 * (Windhoek, Gaborone, Juba) simply widen. That's why one set of
 * defaults works across every country. A country can still get its own
 * distances from the admin panel (settings key `radius:<country>:<group>`).
 *
 * The same steps drive everything: the in-app request list, the ringing,
 * phone notifications and SMS alerts. Nothing beyond the last step is
 * ever offered. A provider whose location the app doesn't know only
 * sees a request once it reaches the last step.
 */

const settings = require('./settings');

// Kilometres, straight-line from the provider to the pickup.
const DEFAULT_STEPS = {
  motorbike: [3, 6, 10],   // motorcycle / bicycle rides and deliveries
  foot:      [1, 2, 4],    // on-foot deliveries
  car:       [5, 10, 15],  // car rides and deliveries
  service:   [5, 10, 20],  // household, gig and waste jobs
  cargo:     [15, 30, 50]  // trucks
};
const GROUP_LABELS = {
  motorbike: 'Motorbike & bicycle', foot: 'On foot', car: 'Car', service: 'Household, gig & waste', cargo: 'Cargo trucks'
};

// How long each circle gets before widening.
const STEP_MS = Number(process.env.MATCH_STEP_MS || 35000);
// A provider location older than this counts as unknown.
const POSITION_FRESH_MS = 10 * 60 * 1000;

// Which distance group a category + sub-type belongs to. null = location
// doesn't matter (remote "digital" gigs), so the whole country sees it.
function groupFor(category, subType) {
  if (category === 'gig' && subType === 'digital') return null;
  if (category === 'cargo') return 'cargo';
  if (['household', 'gig', 'waste'].includes(category)) return 'service';
  if (subType === 'on_foot') return 'foot';
  if (subType === 'motorcycle' || subType === 'bicycle') return 'motorbike';
  if (subType === 'car') return 'car';
  return 'service';
}

function cleanSteps(steps) {
  if (!Array.isArray(steps)) return null;
  const s = steps.map(Number).filter(n => Number.isFinite(n) && n > 0 && n <= 500);
  if (!s.length || s.length > 5) return null;
  for (let i = 1; i < s.length; i++) if (s[i] <= s[i - 1]) return null; // must widen
  return s;
}

async function stepsFor(country, category, subType) {
  const group = groupFor(category, subType);
  if (!group) return null;
  const override = await settings.getSetting(`radius:${country}:${group}`);
  return cleanSteps(override) || DEFAULT_STEPS[group];
}

// Longest trip each vehicle can be booked for. A safety net: a wrong
// place match (e.g. "Lilong" found in India instead of Lilongwe) must
// never turn into a 7,000 km fare. Car allows long intercity trips
// (Lagos–Abuja ~750 km, Lilongwe–Karonga ~600 km).
const MAX_TRIP_KM = {
  on_foot: 10, bicycle: 30, motorcycle: 150, car: 1000,
  pickup_truck: 2500, small_truck: 2500, large_truck: 2500
};
function maxTripKm(subType) { return MAX_TRIP_KM[subType] || null; }

module.exports = { MAX_TRIP_KM, maxTripKm, DEFAULT_STEPS, GROUP_LABELS, STEP_MS, POSITION_FRESH_MS, groupFor, stepsFor, cleanSteps };
