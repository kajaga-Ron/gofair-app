/**
 * Road Guide — spoken alerts for drivers about what's coming up on the road.
 *
 * Two sources of points:
 *  1. Fixed places from OpenStreetMap (free, worldwide, no API key): schools,
 *     speed humps / bumps, speed cameras, hospitals and clinics, police
 *     stations, railway level crossings, and named towns / trading centres.
 *     Fetched through the public Overpass API and cached per ~2 km map tile,
 *     so each area is fetched at most once every CACHE_HOURS.
 *  2. Live reports from GoFair drivers (like Waze): traffic police,
 *     accidents and roadblocks/hazards. A report lasts REPORT_TTL minutes,
 *     and is removed early if two other drivers say it's gone.
 *
 * The phone does the speaking (browser speech) — the server only supplies
 * the points. Live reports are kept in memory, so they reset if the server
 * restarts; that's acceptable because they're short-lived anyway.
 *
 * Env vars (all optional):
 *   OVERPASS_URL   default https://overpass-api.de/api/interpreter
 *   ROAD_GUIDE_CACHE_HOURS  default 24
 */

// Several public Overpass servers — if one is busy or refuses, try the next.
const OVERPASS_URLS = (process.env.OVERPASS_URL ? [process.env.OVERPASS_URL] : [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter'
]);
let lastMapError = null;
const CACHE_HOURS = Number(process.env.ROAD_GUIDE_CACHE_HOURS) || 24;
const TILE = 0.02;            // ~2.2 km tiles
const RADIUS_M = 3000;        // fetch radius around a tile's centre — covers the tile plus ~1.4 km look-ahead
const MAX_TILES_CACHED = 5000;

const REPORT_TYPES = {
  police:   { ttlMin: 60, label: 'Traffic police' },
  accident: { ttlMin: 90, label: 'Accident' },
  hazard:   { ttlMin: 120, label: 'Roadblock or hazard' }
};

const tileCache = new Map();  // key -> { at, points, pending }
const reports = new Map();    // id -> { id, type, lat, lng, at, expiresAt, by, goneVotes:Set, stillVotes }
const lastReportBy = new Map(); // driverId -> timestamp (rate limit)
let reportSeq = 0;

function tileKey(lat, lng) {
  return `${Math.round(lat / TILE)}:${Math.round(lng / TILE)}`;
}
function tileCentre(key) {
  const [a, b] = key.split(':').map(Number);
  return { lat: a * TILE, lng: b * TILE };
}

function metersBetween(a, b) {
  const R = 6371000, toRad = d => d * Math.PI / 180;
  const dLat = toRad(b.lat - a.lat), dLng = toRad(b.lng - a.lng);
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}

function buildQuery({ lat, lng }) {
  const r = RADIUS_M, rPlace = RADIUS_M * 2;
  const at = `(around:${r},${lat},${lng})`;
  const atPlace = `(around:${rPlace},${lat},${lng})`;
  // A box around the tile with exact tag matches — far lighter for the map
  // server than circular "around" searches.
  void at; void atPlace;
  const bbox = [lat - 0.03, lng - 0.03, lat + 0.03, lng + 0.03].map(n => n.toFixed(4)).join(',');
  const amen = ['school', 'kindergarten', 'college', 'university', 'hospital', 'police'].map(v => `nw[amenity=${v}];`).join('');
  const places = ['city', 'town', 'village', 'suburb'].map(v => `node[place=${v}][name];`).join('');
  return `[out:json][timeout:25][bbox:${bbox}];(${amen}node[traffic_calming];node[highway=speed_camera];node[railway=level_crossing];${places});out center 1500;`;
}

// Turns one OpenStreetMap element into a GoFair road point, or null.
function toPoint(el) {
  const t = el.tags || {};
  const lat = el.lat ?? el.center?.lat, lng = el.lon ?? el.center?.lon;
  if (lat == null || lng == null) return null;
  let type = null;
  if (['school', 'kindergarten', 'college', 'university'].includes(t.amenity)) type = 'school';
  else if (['hospital', 'clinic'].includes(t.amenity)) type = 'hospital';
  else if (t.amenity === 'police') type = 'police_station';
  else if (t.traffic_calming) type = 'hump';
  else if (t.highway === 'speed_camera') type = 'speed_camera';
  else if (t.railway === 'level_crossing') type = 'rail_crossing';
  else if (t.place) type = 'place';
  if (!type) return null;
  return {
    id: `osm_${el.type[0]}${el.id}`,
    type,
    lat: Math.round(lat * 1e6) / 1e6,
    lng: Math.round(lng * 1e6) / 1e6,
    name: t['name:en'] || t.name || null,
    placeKind: type === 'place' ? t.place : undefined
  };
}

async function queryOverpass(query) {
  const errors = [];
  for (const url of OVERPASS_URLS) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': 'GoFair-RoadGuide/1.0 (+https://gofair-app.onrender.com)',
          'Accept': 'application/json'
        },
        body: 'data=' + encodeURIComponent(query),
        signal: AbortSignal.timeout(30000)
      });
      const text = await res.text();
      let data;
      try { data = JSON.parse(text); }
      catch (e) {
        // Overpass answers errors (busy, rate limit, bad query) as HTML/XML — keep the gist for diagnosis.
        const gist = text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160);
        errors.push(`${new URL(url).host} ${res.status}: ${gist}`);
        continue;
      }
      if (!res.ok) { errors.push(`${new URL(url).host} ${res.status}`); continue; }
      if (data.remark && /error|timed out/i.test(data.remark) && !(data.elements || []).length) { errors.push(`${new URL(url).host}: ${data.remark.slice(0, 80)}`); continue; }
      lastMapError = null;
      return data;
    } catch (e) {
      errors.push(`${new URL(url).host}: ${e.name === 'TimeoutError' ? 'timeout' : e.message}${e.cause?.code ? ' (' + e.cause.code + ')' : ''}`);
    }
  }
  lastMapError = { at: new Date().toISOString(), errors };
  throw new Error(errors.join('; '));
}

async function fetchTile(key) {
  const centre = tileCentre(key);
  const data = await queryOverpass(buildQuery(centre));
  const seen = new Set();
  const points = [];
  for (const el of data.elements || []) {
    const p = toPoint(el);
    if (p && !seen.has(p.id)) { seen.add(p.id); points.push(p); }
  }
  return points;
}

async function pointsForTile(key) {
  const hit = tileCache.get(key);
  const fresh = hit && hit.points && (Date.now() - hit.at < CACHE_HOURS * 3600 * 1000);
  if (fresh) return hit.points;
  if (hit && hit.pending) return hit.pending;
  const pending = fetchTile(key)
    .then(points => {
      if (tileCache.size > MAX_TILES_CACHED) tileCache.delete(tileCache.keys().next().value);
      tileCache.set(key, { at: Date.now(), points });
      return points;
    })
    .catch(err => {
      console.warn('Road guide: map lookup failed for tile', key, err.message);
      // Keep any older copy rather than nothing; retry after 5 minutes.
      const old = hit?.points || [];
      tileCache.set(key, { at: Date.now() - (CACHE_HOURS * 3600 * 1000) + 5 * 60 * 1000, points: old });
      return old;
    });
  tileCache.set(key, { ...(hit || {}), pending });
  return pending;
}

function liveReportsNear(lat, lng, radiusM) {
  const now = Date.now();
  const out = [];
  for (const r of reports.values()) {
    if (r.expiresAt <= now) { reports.delete(r.id); continue; }
    if (metersBetween({ lat, lng }, r) <= radiusM) {
      out.push({
        id: r.id, type: r.type, lat: r.lat, lng: r.lng, live: true,
        minutesAgo: Math.round((now - r.at) / 60000), confirmations: r.stillVotes
      });
    }
  }
  return out;
}

function register(app, { requireDriver }) {
  // Points around the driver: fixed map points + live driver reports.
  app.get('/api/road/points', async (req, res) => {
    const lat = Number(req.query.lat), lng = Number(req.query.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
      return res.status(400).json({ error: 'lat and lng are required' });
    }
    const key = tileKey(lat, lng);
    const points = await pointsForTile(key);
    res.json({ tile: key, points, live: liveReportsNear(lat, lng, RADIUS_M), mapStatus: lastMapError ? { ok: false, ...lastMapError } : { ok: true } });
  });

  // A driver reports traffic police / an accident / a hazard where they are now.
  app.post('/api/road/report', requireDriver, (req, res) => {
    const { type } = req.body || {};
    const lat = Number(req.body?.lat), lng = Number(req.body?.lng);
    if (!REPORT_TYPES[type]) return res.status(400).json({ error: 'Unknown report type' });
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return res.status(400).json({ error: 'Location needed — turn on GPS' });
    const last = lastReportBy.get(req.driver.id) || 0;
    if (Date.now() - last < 60000) return res.status(429).json({ error: 'You just reported — wait a minute before reporting again.' });

    // If the same thing was already reported within 300 m, count it as a confirmation instead of a duplicate.
    for (const r of reports.values()) {
      if (r.type === type && r.expiresAt > Date.now() && metersBetween(r, { lat, lng }) < 300) {
        r.stillVotes += 1;
        r.expiresAt = Date.now() + REPORT_TYPES[type].ttlMin * 60000;
        lastReportBy.set(req.driver.id, Date.now());
        return res.json({ ok: true, id: r.id, merged: true });
      }
    }
    const id = `rep_${Date.now().toString(36)}_${++reportSeq}`;
    reports.set(id, {
      id, type, lat, lng, at: Date.now(), by: req.driver.id,
      expiresAt: Date.now() + REPORT_TYPES[type].ttlMin * 60000,
      goneVotes: new Set(), stillVotes: 0
    });
    lastReportBy.set(req.driver.id, Date.now());
    res.json({ ok: true, id });
  });

  // "Still there?" — two "gone" votes from other drivers remove a report early.
  app.post('/api/road/report/:id/vote', requireDriver, (req, res) => {
    const r = reports.get(req.params.id);
    if (!r) return res.json({ ok: true, removed: true });
    if (req.body?.stillThere) {
      r.stillVotes += 1;
      r.expiresAt = Math.max(r.expiresAt, Date.now() + REPORT_TYPES[r.type].ttlMin * 60000 / 2);
    } else if (r.by !== req.driver.id) {
      r.goneVotes.add(req.driver.id);
      if (r.goneVotes.size >= 2) reports.delete(r.id);
    } else {
      reports.delete(r.id); // the person who reported it can clear it themselves
    }
    res.json({ ok: true, removed: !reports.has(req.params.id) });
  });
}

module.exports = { register, toPoint, buildQuery, tileKey, metersBetween, _reports: reports, _tileCache: tileCache };
