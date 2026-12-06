/**
 * Country configuration — the single place currency, fare rates, and
 * minimum wallet balance are defined per country. Adding Zambia or
 * Malawi later means adding an entry here; nothing else in the codebase
 * should ever hardcode a currency symbol or a fare rate again.
 *
 * Only Uganda is "real" today — the others are placeholder rates so the
 * architecture is proven out before real numbers matter. Update the
 * rates with real local pricing before actually launching in a new
 * country.
 */

const COUNTRIES = {
  UG: {
    name: 'Uganda',
    currency: 'UGX',
    flag: '🇺🇬',
    dialPrefix: '256',
    timezone: 'Africa/Kampala',
    fareRoundingStep: 500,
    minWalletBalance: 5000,
    mapCenter: [0.3476, 32.5825], // Kampala
    documentLabels: { national_id: 'National ID', driving_license: 'Driving Permit / Licence' },
    emergencyNumber: '999', // police / general emergency line
    mobileMoney: ['momo', 'airtel'],
    rates: {
      motorcycle: { base: 1000, perKm: 700 },
      car: { base: 2000, perKm: 1300 },
      // Cargo rates — placeholder, scaled from the car rate (1.5x/2.5x/4x). Not researched against real Uganda truck-hire pricing; confirm before this category goes live for real money.
      pickup_truck: { base: 3000, perKm: 1950 },
      small_truck: { base: 5000, perKm: 3250 },
      large_truck: { base: 8000, perKm: 5200 }
    },
    // Placeholder — not researched against real Uganda waste-management
    // pricing the way ride rates were. Confirm real numbers (e.g. against
    // KCCA-registered private collectors in Kampala) before this category
    // ever goes live for real money.
    wasteRates: { collectionFee: 5000, recyclingPerKg: 200 }
  },
  ZM: {
    // Calibrated against Yango's own published Lusaka pricing (~$2/km
    // for short trips, tapering for longer ones; typical short rides
    // $1.50-3 total) at roughly 25 ZMW/USD. GoFair's formula is linear
    // (no distance-based taper like Yango's), so long trips will price
    // somewhat higher here than Yango's own app — worth watching once
    // real rides start happening and adjusting if it feels off.
    name: 'Zambia',
    currency: 'ZMW',
    flag: '🇿🇲',
    dialPrefix: '260',
    timezone: 'Africa/Lusaka',
    fareRoundingStep: 1,
    documentLabels: { national_id: 'National Registration Card (NRC)', driving_license: 'Driving Licence' },
    minWalletBalance: 50,
    mapCenter: [-15.3875, 28.3228], // Lusaka
    // Recalibrated after real testing feedback flagged fares as too high
    // across Uganda, Zambia, and Malawi. Car rate grounded in a specific
    // real data point: Lusaka taxi rides run roughly $2.70 (≈67 ZMW) for
    // 5km. Motorcycle kept proportional to car, since Zambia doesn't have
    // Uganda's well-documented boda-boda pricing to solve against directly.
    emergencyNumber: '999', // police / general emergency line
    mobileMoney: ['momo', 'airtel'],
    rates: {
      motorcycle: { base: 13, perKm: 5 }, // motorcycle-taxi culture isn't well documented in Zambia the way it is in Uganda — confirm riders/drivers actually want this option before real launch
      car: { base: 22, perKm: 9 },
      pickup_truck: { base: 33, perKm: 14 }, // cargo rates — placeholder, scaled from the car rate, not independently researched
      small_truck: { base: 55, perKm: 23 },
      large_truck: { base: 88, perKm: 36 }
    },
    wasteRates: { collectionFee: 40, recyclingPerKg: 2 } // placeholder — not researched against real Zambia waste-management pricing
  },
  MW: {
    // Calibrated against a published Blantyre taxi rate of roughly
    // MWK 200/km — the earlier placeholder here was 5-8x too high,
    // a good reason this got checked against real data before
    // actually launching rather than left as a guess.
    name: 'Malawi',
    currency: 'MWK',
    flag: '🇲🇼',
    dialPrefix: '265',
    timezone: 'Africa/Blantyre',
    fareRoundingStep: 50,
    documentLabels: { national_id: 'National Identity Card', driving_license: 'Driving Licence' },
    minWalletBalance: 5000,
    mapCenter: [-13.9626, 33.7741], // Lilongwe
    // Recalibrated after real testing feedback flagged fares as too high.
    // Honest note: research turned up conflicting real data for Malawi —
    // one source gives an explicit taxi-calculator formula (5,000 MWK
    // base + 400 MWK/km, implying ~7,000 MWK for 5km) while another
    // (Blantyre-specific) suggests a much cheaper ~200 MWK/km with
    // almost no base fee — nearly a 10x gap between two "real" sources.
    // Kept this LOWER, since actual tester feedback (real usage
    // behavior) is stronger evidence than either published rate card,
    // and both sources agree the calculator figure may be skewed toward
    // a premium/airport-transfer tier rather than everyday local pricing.
    emergencyNumber: '997', // police / general emergency line
    mobileMoney: ['airtel'], // MTN does not operate in Malawi; TNM Mpamba is not integrated yet
    rates: {
      motorcycle: { base: 250, perKm: 60 },
      car: { base: 400, perKm: 100 },
      pickup_truck: { base: 600, perKm: 150 }, // cargo rates — placeholder, scaled from the car rate, not independently researched
      small_truck: { base: 1000, perKm: 250 },
      large_truck: { base: 1600, perKm: 400 }
    },
    wasteRates: { collectionFee: 800, recyclingPerKg: 30 } // placeholder — not researched against real Malawi waste-management pricing
  },
  BW: {
    // Recalibrated (Dec 2026) before going live. The old placeholder
    // (P25 + P15/km = ~P100 for 5km) was well above a Gaborone "special"
    // taxi (about P33 per town trip after the May 2022 gazetted fares).
    // Now ~P45 for 5km by car, in line with Zambia/Zimbabwe in USD terms
    // after tester feedback that fares felt too high.
    name: 'Botswana',
    currency: 'BWP',
    flag: '🇧🇼',
    dialPrefix: '267',
    timezone: 'Africa/Gaborone',
    fareRoundingStep: 1,
    documentLabels: { national_id: 'Omang (National ID)', driving_license: 'Driving Licence' },
    minWalletBalance: 50,
    mapCenter: [-24.6282, 25.9231], // Gaborone
    emergencyNumber: '999', // police / general emergency line
    mobileMoney: [], // Orange Money / MyZaka not integrated yet — card + manual top-up only
    rates: {
      motorcycle: { base: 8, perKm: 3 }, // motorcycle taxis are rare in Botswana — confirm drivers/riders actually want this option
      car: { base: 15, perKm: 6 },
      pickup_truck: { base: 23, perKm: 9 }, // cargo rates — placeholder, scaled from the car rate (1.5x/2.5x/4x)
      small_truck: { base: 38, perKm: 15 },
      large_truck: { base: 60, perKm: 24 }
    },
    wasteRates: { collectionFee: 40, recyclingPerKg: 2 } // placeholder — not researched against real Botswana waste-management pricing
  },
  ZW: {
    // Zimbabwe officially uses the ZiG (Zimbabwe Gold, introduced 2024),
    // but the US dollar accounts for roughly 70% of real transactions —
    // set to USD deliberately for that reason. Confirm this matches
    // reality on the ground before real money moves through it; switch
    // the `currency` value to 'ZWG' if you'd rather follow the official
    // currency instead.
    // Rates checked Dec 2026: ~$4 for 5km by car sits with what Harare
    // ride apps charge (inDrive/Hwindi ~$3-4 for Emerald Hill -> UZ).
    name: 'Zimbabwe',
    currency: 'USD',
    flag: '🇿🇼',
    dialPrefix: '263',
    timezone: 'Africa/Harare',
    fareRoundingStep: 0.5,
    documentLabels: { national_id: 'National Identity Card', driving_license: 'Driving Licence' },
    minWalletBalance: 2,
    mapCenter: [-17.8292, 31.0522], // Harare
    emergencyNumber: '999', // police / general emergency line
    mobileMoney: [], // EcoCash not integrated yet — card + manual top-up only
    rates: {
      motorcycle: { base: 0.5, perKm: 0.3 },
      car: { base: 1, perKm: 0.6 },
      pickup_truck: { base: 1.5, perKm: 0.9 }, // cargo rates — placeholder, scaled from the car rate, not independently researched
      small_truck: { base: 2.5, perKm: 1.5 },
      large_truck: { base: 4, perKm: 2.4 }
    },
    wasteRates: { collectionFee: 3, recyclingPerKg: 0.15 } // placeholder — not researched against real Zimbabwe waste-management pricing
  },
  RW: {
    // Motorcycle calibrated against RURA's regulated taxi-moto meter
    // tariff (Rwf 400 for the first 2km, Rwf 117/km after). Car kept
    // below the old RURA metered-cab rate (~Rwf 433-500/km), since that
    // is a street-taxi rate, not a ride-app one.
    name: 'Rwanda',
    currency: 'RWF',
    flag: '🇷🇼',
    dialPrefix: '250',
    timezone: 'Africa/Kigali',
    fareRoundingStep: 100,
    documentLabels: { national_id: 'National ID Card', driving_license: 'Driving Licence' },
    minWalletBalance: 2000,
    mapCenter: [-1.9441, 30.0619], // Kigali
    emergencyNumber: '112', // police / general emergency line
    mobileMoney: ['momo', 'airtel'],
    rates: {
      motorcycle: { base: 200, perKm: 120 },
      car: { base: 1000, perKm: 450 },
      pickup_truck: { base: 1500, perKm: 675 }, // cargo rates — placeholder, scaled from the car rate (1.5x/2.5x/4x)
      small_truck: { base: 2500, perKm: 1125 },
      large_truck: { base: 4000, perKm: 1800 }
    },
    wasteRates: { collectionFee: 3000, recyclingPerKg: 100 } // placeholder — not researched against real Rwanda waste-management pricing
  },
  KE: {
    // Calibrated a little under Uber Nairobi (KES 100 base + KES 42/km,
    // KES 300 minimum) and near UberBODA (KES 55 base + KES 14/km at
    // launch, since raised). NOTE: Kenya runs on M-Pesa (Safaricom). The
    // app's automatic top-up buttons are MTN MoMo + Airtel only, and MTN
    // does not operate in Kenya — add M-Pesa before real money moves.
    name: 'Kenya',
    currency: 'KES',
    flag: '🇰🇪',
    dialPrefix: '254',
    timezone: 'Africa/Nairobi',
    fareRoundingStep: 10,
    documentLabels: { national_id: 'National ID Card', driving_license: 'Driving Licence (NTSA)' },
    minWalletBalance: 200,
    mapCenter: [-1.2921, 36.8219], // Nairobi
    emergencyNumber: '999', // police / general emergency line
    mobileMoney: ['mpesa', 'airtel'], // MTN does not operate in Kenya
    rates: {
      motorcycle: { base: 50, perKm: 20 },
      car: { base: 100, perKm: 35 },
      pickup_truck: { base: 150, perKm: 53 }, // cargo rates — placeholder, scaled from the car rate (1.5x/2.5x/4x)
      small_truck: { base: 250, perKm: 88 },
      large_truck: { base: 400, perKm: 140 }
    },
    wasteRates: { collectionFee: 200, recyclingPerKg: 10 } // placeholder — not researched against real Kenya waste-management pricing
  },
  SS: {
    // The South Sudanese pound is losing value fast (black-market rate
    // moved from ~SSP 6,900 to ~7,800 per USD in 2026, and fuel rose
    // 45-105% in three months). These rates WILL go stale: review them
    // monthly in admin rate settings, or switch `currency` to 'USD' as
    // done for Zimbabwe. Motorcycle calibrated to Juba boda trips of
    // ~SSP 4,000-5,000 for a few km; car set well under Juba street
    // taxis (~$5 + $0.80/km). NOTE: Airtel does not operate in South
    // Sudan; MTN MoMo does.
    name: 'South Sudan',
    currency: 'SSP',
    flag: '🇸🇸',
    dialPrefix: '211',
    timezone: 'Africa/Juba',
    fareRoundingStep: 500,
    documentLabels: { national_id: 'National ID Card / Nationality Certificate', driving_license: 'Driving Licence' },
    minWalletBalance: 10000,
    mapCenter: [4.8594, 31.5713], // Juba
    emergencyNumber: '999', // police / general emergency line
    mobileMoney: ['momo'], // Airtel does not operate in South Sudan
    rates: {
      motorcycle: { base: 1500, perKm: 800 },
      car: { base: 15000, perKm: 4000 },
      pickup_truck: { base: 22500, perKm: 6000 }, // cargo rates — placeholder, scaled from the car rate (1.5x/2.5x/4x)
      small_truck: { base: 37500, perKm: 10000 },
      large_truck: { base: 60000, perKm: 16000 }
    },
    wasteRates: { collectionFee: 15000, recyclingPerKg: 500 } // placeholder — not researched against real South Sudan waste-management pricing
  }
};

const DEFAULT_COUNTRY = 'UG';
// Only countries actually ready to operate — others exist in COUNTRIES
// above so their config is ready, but won't show as a choice in the app
// until you're actually ready to launch there.
const ACTIVE_COUNTRIES = ['UG', 'ZM', 'MW', 'BW', 'ZW', 'RW', 'KE', 'SS'];

function isValidCountry(code) {
  return Object.prototype.hasOwnProperty.call(COUNTRIES, code);
}
function getCountry(code) {
  return COUNTRIES[code] || COUNTRIES[DEFAULT_COUNTRY];
}
// Rounds a suggested fare to a sensible step for that currency — 500 for
// UGX, but 1 for ZMW/BWP and 0.5 for USD, so small-unit currencies never
// round a real fare down to zero.
function roundFare(code, amount) {
  const step = getCountry(code).fareRoundingStep || 1;
  const rounded = Math.round(amount / step) * step;
  return Math.max(step, Math.round(rounded * 100) / 100);
}
function publicCountryList() {
  return ACTIVE_COUNTRIES.map(code => ({
    code, name: COUNTRIES[code].name, currency: COUNTRIES[code].currency, flag: COUNTRIES[code].flag,
    mapCenter: COUNTRIES[code].mapCenter, documentLabels: COUNTRIES[code].documentLabels,
    minWalletBalance: COUNTRIES[code].minWalletBalance,
    mobileMoney: COUNTRIES[code].mobileMoney || [],
    emergencyNumber: COUNTRIES[code].emergencyNumber || null
  }));
}
// Includes countries that exist in config but aren't launched yet — used
// so the app can tell "we don't operate here yet" apart from "we've
// never heard of this country," when detecting location via GPS.
function fullCountryList() {
  return Object.keys(COUNTRIES).map(code => ({
    code, name: COUNTRIES[code].name, currency: COUNTRIES[code].currency, flag: COUNTRIES[code].flag,
    mapCenter: COUNTRIES[code].mapCenter, active: ACTIVE_COUNTRIES.includes(code)
  }));
}

module.exports = { COUNTRIES, DEFAULT_COUNTRY, ACTIVE_COUNTRIES, isValidCountry, getCountry, roundFare, publicCountryList, fullCountryList };
