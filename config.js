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
    ratesReviewed: '2026-12-16', // checked against 2026 market prices; see the notes above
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
    // Lowered Dec 2026: the car rate below the old notes (22 + 9/km, K67
    // for 5km) was ~60% above Yango Lusaka's published Economy tariff
    // (K22 minimum incl. 1.8km, then at most K3.6/km + K0.9/min: about
    // K42 for 5km, K70 for 10km). Now K46 for 5km and K76 for 10km, level
    // with Yango, and well under a street taxi. Motorbike set below car
    // (it was above Yango's car minimum). Older notes kept for history:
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
    ratesReviewed: '2026-12-16', // checked against 2026 market prices; see the notes above
    // Recalibrated after real testing feedback flagged fares as too high
    // across Uganda, Zambia, and Malawi. Car rate grounded in a specific
    // real data point: Lusaka taxi rides run roughly $2.70 (≈67 ZMW) for
    // 5km. Motorcycle kept proportional to car, since Zambia doesn't have
    // Uganda's well-documented boda-boda pricing to solve against directly.
    emergencyNumber: '999', // police / general emergency line
    mobileMoney: ['momo', 'airtel'],
    rates: {
      motorcycle: { base: 8, perKm: 3 }, // motorcycle-taxi culture isn't well documented in Zambia the way it is in Uganda — confirm riders/drivers actually want this option before real launch
      car: { base: 16, perKm: 6 },
      pickup_truck: { base: 24, perKm: 9 }, // cargo rates — placeholder, scaled from the car rate (1.5x/2.5x/4x), not independently researched
      small_truck: { base: 40, perKm: 15 },
      large_truck: { base: 64, perKm: 24 }
    },
    wasteRates: { collectionFee: 40, recyclingPerKg: 2 } // placeholder — not researched against real Zambia waste-management pricing
  },
  MW: {
    // Dec 2026, second pass: matched to the market, not under it.
    // Owner's rule: GoFair's suggested fare should EQUAL what taxis charge,
    // not undercut them, or drivers won't accept (riders can still offer
    // more and drivers can counter). Market checks:
    //  - normal Lilongwe taxi, 8km: about MWK 9,800 (Expatistan, 2026)
    //  - fare guide: MWK 5,000 start + 400/km (about 7,000 for 5km)
    //  - airport (~25km): MWK 15,000-40,000 quoted
    //  - Sky e-Ride (electric, premium): MWK 2,000-2,500 per km
    // New car rate: 5km = 7,500, 8km = 9,900, 25km = 23,500.
    // Kabaza short trips are MWK 1,000-2,000: motorbike 3km = 1,800.
    // Previous: car 2000 + 500/km, motorbike 700 + 200/km.
    name: 'Malawi',
    currency: 'MWK',
    flag: '🇲🇼',
    dialPrefix: '265',
    timezone: 'Africa/Blantyre',
    fareRoundingStep: 50,
    documentLabels: { national_id: 'National Identity Card', driving_license: 'Driving Licence' },
    minWalletBalance: 5000,
    mapCenter: [-13.9626, 33.7741], // Lilongwe
    ratesReviewed: '2026-12-16',
    emergencyNumber: '997', // police / general emergency line
    mobileMoney: ['airtel'], // MTN does not operate in Malawi; TNM Mpamba is not integrated yet
    rates: {
      motorcycle: { base: 900, perKm: 300 },
      car: { base: 3500, perKm: 800 },
      pickup_truck: { base: 5000, perKm: 1200 }, // cargo rates — placeholder, scaled from the car rate (1.5x/2.5x/4x), not independently researched
      small_truck: { base: 8500, perKm: 2000 },
      large_truck: { base: 14000, perKm: 3200 }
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
    ratesReviewed: '2026-12-16', // checked against 2026 market prices; see the notes above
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
    ratesReviewed: '2026-12-16', // checked against 2026 market prices; see the notes above
    emergencyNumber: '999', // police / general emergency line
    mobileMoney: ['ecocash'], // EcoCash through Paynow (PAYNOW_INTEGRATION_ID/KEY); OneMoney / InnBucks not integrated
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
    ratesReviewed: '2026-12-16', // checked against 2026 market prices; see the notes above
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
    // Raised Dec 2026: the old car rate (100 + 35/km, KES 275 for 5km) was
    // about 45% under Nairobi apps. 2026 Bolt is ~KES 100 base + 50-65/km
    // + ~5/min (one real 4.7km Bolt trip cost KES 490), Uber ~100 + 60-75/km
    // with a KES 300 minimum. Now KES 425 for 5km, still a little under
    // Bolt. Motorbike unchanged: near UberBODA, and boda hops of KES 100-200. NOTE: Kenya runs on M-Pesa (Safaricom). The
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
    ratesReviewed: '2026-12-16', // checked against 2026 market prices; see the notes above
    emergencyNumber: '999', // police / general emergency line
    mobileMoney: ['mpesa', 'airtel'], // MTN does not operate in Kenya
    rates: {
      motorcycle: { base: 50, perKm: 20 },
      car: { base: 150, perKm: 55 },
      pickup_truck: { base: 230, perKm: 85 }, // cargo rates — placeholder, scaled from the car rate (1.5x/2.5x/4x)
      small_truck: { base: 380, perKm: 140 },
      large_truck: { base: 600, perKm: 220 }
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
    ratesReviewed: '2026-12-16', // checked against 2026 market prices; see the notes above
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
  },
  TZ: {
    // Added Dec 2026. LATRA sets ride-hailing guide fares (2026: first km TZS 4,000-5,000, then 1,100-1,300/km); car rates sit inside that range. LATRA also caps commission (GoFair's 7% is well under).
    name: 'Tanzania',
    currency: 'TZS',
    flag: '🇹🇿',
    dialPrefix: '255',
    timezone: 'Africa/Dar_es_Salaam',
    fareRoundingStep: 500,
    documentLabels: { national_id: 'NIDA National ID', driving_license: 'Driving Licence' },
    minWalletBalance: 10000,
    mapCenter: [-6.7924, 39.2083], // Dar es Salaam
    ratesReviewed: '2026-12-16', // checked against 2026 market prices; see the notes above
    emergencyNumber: '112', // police / ambulance / fire
    mobileMoney: ['airtel'], // Airtel Money via the Airtel Africa API. Vodacom M-Pesa Tanzania uses a different API from Kenya's M-Pesa — not integrated yet; Tigo Pesa/Mixx not integrated
    rates: {
      motorcycle: { base: 1500, perKm: 500 }, // boda/bajaji — estimate, about 40% of the car rate
      car: { base: 4000, perKm: 1200 },
      pickup_truck: { base: 6000, perKm: 1800 }, // cargo rates — placeholder, scaled from the car rate (1.5x/2.5x/4x)
      small_truck: { base: 10000, perKm: 3000 },
      large_truck: { base: 16000, perKm: 4800 }
    },
    wasteRates: { collectionFee: 5000, recyclingPerKg: 200 } // placeholder — not researched against real local waste-management pricing
  },
  NG: {
    // Added Dec 2026. Bolt Abuja 2024: start NGN 884 + NGN 152/km; fuel up ~60% in 2026, so car rates set a little higher (8 km ≈ NGN 3,000, in line with app estimates).
    name: 'Nigeria',
    currency: 'NGN',
    flag: '🇳🇬',
    dialPrefix: '234',
    timezone: 'Africa/Lagos',
    fareRoundingStep: 100,
    documentLabels: { national_id: 'NIN slip / National ID', driving_license: "Driver's Licence" },
    minWalletBalance: 2000,
    mapCenter: [6.5244, 3.3792], // Lagos
    ratesReviewed: '2026-12-16', // checked against 2026 market prices; see the notes above
    emergencyNumber: '112', // national emergency line
    mobileMoney: ['airtel'], // Airtel SmartCash via the Airtel Africa API; MTN MoMo PSB / OPay / PalmPay not integrated — card (Flutterwave) works
    rates: {
      motorcycle: { base: 500, perKm: 120 }, // okada are banned in many Lagos LGAs — check local rules before enabling bodas in a city
      car: { base: 1000, perKm: 250 },
      pickup_truck: { base: 1500, perKm: 375 }, // cargo rates — placeholder, scaled from the car rate (1.5x/2.5x/4x)
      small_truck: { base: 2500, perKm: 625 },
      large_truck: { base: 4000, perKm: 1000 }
    },
    wasteRates: { collectionFee: 2000, recyclingPerKg: 50 } // placeholder — not researched against real local waste-management pricing
  },
  GH: {
    // Added Dec 2026. Uber Accra 2026 examples: Accra Mall to Osu about GHS 24; car rates give ≈ GHS 25 for 6.5 km.
    name: 'Ghana',
    currency: 'GHS',
    flag: '🇬🇭',
    dialPrefix: '233',
    timezone: 'Africa/Accra',
    fareRoundingStep: 1,
    documentLabels: { national_id: 'Ghana Card', driving_license: "Driver's Licence" },
    minWalletBalance: 50,
    mapCenter: [5.6037, -0.1870], // Accra
    ratesReviewed: '2026-12-16', // checked against 2026 market prices; see the notes above
    emergencyNumber: '112', // national emergency line
    mobileMoney: ['momo'], // MTN MoMo Ghana via the MoMo API; Telecel Cash / AT Money not integrated
    rates: {
      motorcycle: { base: 3, perKm: 1.5 }, // okada are common but their legal status varies — confirm before launch
      car: { base: 6, perKm: 3 },
      pickup_truck: { base: 9, perKm: 4.5 }, // cargo rates — placeholder, scaled from the car rate (1.5x/2.5x/4x)
      small_truck: { base: 15, perKm: 7.5 },
      large_truck: { base: 24, perKm: 12 }
    },
    wasteRates: { collectionFee: 30, recyclingPerKg: 1 } // placeholder — not researched against real local waste-management pricing
  },
  MZ: {
    // Added Dec 2026. Yango Maputo rides start from 60 MT; metered taxis are 100 MT/km, apps are much cheaper. 8 km ≈ 380 MT by car.
    name: 'Mozambique',
    currency: 'MZN',
    flag: '🇲🇿',
    dialPrefix: '258',
    timezone: 'Africa/Maputo',
    fareRoundingStep: 10,
    documentLabels: { national_id: 'Bilhete de Identidade (BI)', driving_license: 'Carta de Condução' },
    minWalletBalance: 500,
    mapCenter: [-25.9692, 32.5732], // Maputo
    ratesReviewed: '2026-12-16', // checked against 2026 market prices; see the notes above
    emergencyNumber: '119', // police (ambulance 117)
    mobileMoney: [], // Vodacom M-Pesa Mozambique and e-Mola not integrated yet — card + manual top-up only
    rates: {
      motorcycle: { base: 30, perKm: 15 }, // txopela/mototaxi — estimate
      car: { base: 60, perKm: 40 },
      pickup_truck: { base: 90, perKm: 60 }, // cargo rates — placeholder, scaled from the car rate (1.5x/2.5x/4x)
      small_truck: { base: 150, perKm: 100 },
      large_truck: { base: 240, perKm: 160 }
    },
    wasteRates: { collectionFee: 150, recyclingPerKg: 5 } // placeholder — not researched against real local waste-management pricing
  },
  NA: {
    // Added Dec 2026. Windhoek shared taxis are N$15 a seat (May 2026); private taxi about N$13/km. Car rates give ≈ N$65 for 5 km.
    name: 'Namibia',
    currency: 'NAD',
    flag: '🇳🇦',
    dialPrefix: '264',
    timezone: 'Africa/Windhoek',
    fareRoundingStep: 1,
    documentLabels: { national_id: 'Namibian ID Card', driving_license: "Driver's Licence" },
    minWalletBalance: 50,
    mapCenter: [-22.5609, 17.0658], // Windhoek
    ratesReviewed: '2026-12-16', // checked against 2026 market prices; see the notes above
    emergencyNumber: '10111', // police (112 from mobiles)
    mobileMoney: [], // MTC Maris / bank wallets not integrated yet — card + manual top-up only
    rates: {
      motorcycle: { base: 8, perKm: 4 }, // motorcycle taxis are rare in Namibia — confirm demand
      car: { base: 15, perKm: 10 },
      pickup_truck: { base: 22.5, perKm: 15 }, // cargo rates — placeholder, scaled from the car rate (1.5x/2.5x/4x)
      small_truck: { base: 37.5, perKm: 25 },
      large_truck: { base: 60, perKm: 40 }
    },
    wasteRates: { collectionFee: 40, recyclingPerKg: 2 } // placeholder — not researched against real local waste-management pricing
  }
};

const DEFAULT_COUNTRY = 'UG';
// Only countries actually ready to operate — others exist in COUNTRIES
// above so their config is ready, but won't show as a choice in the app
// until you're actually ready to launch there.
// Bicycle and on-foot couriers carry small parcels short distances, so
// they cost less than a motorbike. Unless a country sets its own, they get
// a share of that country's motorbike rate (bicycle 70%, on foot 50%).
// They appear in Admin -> Rates like any other vehicle and can be
// overridden there per country.
const LIGHT_COURIER_SHARE = { bicycle: 0.7, on_foot: 0.5 };
function niceRate(x) {
  if (x >= 100) return Math.round(x / 10) * 10;
  if (x >= 10) return Math.round(x);
  return Math.round(x * 10) / 10;
}
for (const c of Object.values(COUNTRIES)) {
  const moto = c.rates && c.rates.motorcycle;
  if (!moto) continue;
  for (const [vehicle, share] of Object.entries(LIGHT_COURIER_SHARE)) {
    if (!c.rates[vehicle]) c.rates[vehicle] = { base: niceRate(moto.base * share), perKm: niceRate(moto.perKm * share) };
  }
}

const ACTIVE_COUNTRIES = ['UG', 'ZM', 'MW', 'BW', 'ZW', 'RW', 'KE', 'SS', 'TZ', 'NG', 'GH', 'MZ', 'NA'];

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
