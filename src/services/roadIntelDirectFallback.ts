import type {
  GeocodeResult,
  LiveRoadHazard,
  LiveRoadRoute,
  RoadRoutesResponse,
  RoadScanResponse,
  RouteCurveHazard,
  RouteTurn,
} from './roadIntelService';

const PHOTON_URL = 'https://photon.komoot.io/api/';
const NOMINATIM_URL = 'https://nominatim.openstreetmap.org/search';
const OSRM_BASE_URL = 'https://router.project-osrm.org/route/v1/driving';
const OVERPASS_ENDPOINTS = [
  'https://overpass.openstreetmap.fr/api/interpreter',
  'https://overpass-api.de/api/interpreter',
];

const SCAN_CACHE_TTL_MS = 3 * 60 * 1000;
const GEOCODE_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_CACHE_ENTRIES = 30;

interface CacheEntry<T> {
  expiresAt: number;
  data: T;
}

const directScanCache = new Map<string, CacheEntry<RoadScanResponse>>();
const directGeocodeCache = new Map<string, CacheEntry<GeocodeResult[]>>();

function setBoundedCache<T>(
  map: Map<string, CacheEntry<T>>,
  key: string,
  data: T,
  ttlMs: number
) {
  const now = Date.now();
  if (map.size >= MAX_CACHE_ENTRIES) {
    for (const [k, v] of map.entries()) {
      if (now >= v.expiresAt) map.delete(k);
    }
    if (map.size >= MAX_CACHE_ENTRIES) {
      const oldest = map.keys().next().value;
      if (oldest) map.delete(oldest);
    }
  }
  map.set(key, { expiresAt: now + ttlMs, data });
}

function haversineMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function bearingDeg(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const y = Math.sin(toRad(lng2 - lng1)) * Math.cos(toRad(lat2));
  const x =
    Math.cos(toRad(lat1)) * Math.sin(toRad(lat2)) -
    Math.sin(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.cos(toRad(lng2 - lng1));
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

function angleDiffDeg(a: number, b: number): number {
  const diff = Math.abs(a - b) % 360;
  return diff > 180 ? 360 - diff : diff;
}

function parseOsmMaxspeedKmh(raw: unknown): number | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim().toLowerCase();
  const numMatch = s.match(/^(\d+(?:\.\d+)?)\s*(km\/h|kmh|kph|mph)?$/);
  if (!numMatch) return null;
  const val = Number(numMatch[1]);
  if (!Number.isFinite(val) || val <= 0 || val > 180) return null;
  return numMatch[2] === 'mph' ? Math.round(val * 1.60934) : Math.round(val);
}

function parseOsmWidthMeters(raw: unknown): number | null {
  if (typeof raw !== 'string') return null;
  const m = raw.trim().toLowerCase().match(/^(\d+(?:\.\d+)?)\s*(m|ft)?$/);
  if (!m) return null;
  const val = Number(m[1]);
  if (!Number.isFinite(val) || val <= 0 || val > 100) return null;
  return m[2] === 'ft' ? val * 0.3048 : val;
}

function nearestRouteDistanceKm(
  targetLat: number,
  targetLng: number,
  cumKm: number[],
  points: Array<{ lat: number; lng: number }>
): number {
  let bestIdx = 0;
  let bestDist = Infinity;
  for (let i = 0; i < points.length; i += 1) {
    const d = haversineMeters(targetLat, targetLng, points[i].lat, points[i].lng);
    if (d < bestDist) {
      bestDist = d;
      bestIdx = i;
    }
  }
  return Number((cumKm[bestIdx] ?? 0).toFixed(2));
}

function formatManeuverInstruction(type: string, modifier: string | undefined, roadName: string): string {
  const onRoad = roadName ? ` onto ${roadName}` : '';
  const modText = modifier ? modifier.replace(/_/g, ' ') : '';
  switch (type) {
    case 'depart':
      return roadName ? `Start on ${roadName}` : 'Start your journey';
    case 'arrive':
      return 'Arrive at destination';
    case 'turn':
      return `Turn ${modText || 'ahead'}${onRoad}`;
    case 'new name':
      return roadName ? `Continue onto ${roadName}` : 'Continue straight';
    case 'continue':
      return modText && modText !== 'straight'
        ? `Keep ${modText}${onRoad}`
        : roadName
        ? `Continue on ${roadName}`
        : 'Continue straight';
    case 'merge':
      return `Merge ${modText || 'ahead'}${onRoad}`;
    case 'on ramp':
      return `Take entry ramp${onRoad}`;
    case 'off ramp':
      return `Take exit ramp${onRoad}`;
    case 'fork':
      return `Keep ${modText || 'straight'} at fork${onRoad}`;
    case 'roundabout':
    case 'rotary':
      return `Enter roundabout${onRoad}`;
    default:
      return roadName ? `Proceed on ${roadName}` : 'Continue ahead';
  }
}

function analyzePolylineCurves(
  points: Array<{ lat: number; lng: number }>,
  idPrefix: string,
  roadName: string | null,
  speedLimitKmh: number | null,
  minSpacingM = 75
): RouteCurveHazard[] {
  const curves: RouteCurveHazard[] = [];
  if (points.length < 3) return curves;

  let lastEmitted: { lat: number; lng: number } | null = null;
  for (let i = 1; i < points.length - 1; i += 1) {
    const p0 = points[i - 1];
    const p1 = points[i];
    const p2 = points[i + 1];
    const d1 = haversineMeters(p0.lat, p0.lng, p1.lat, p1.lng);
    const d2 = haversineMeters(p1.lat, p1.lng, p2.lat, p2.lng);
    if (d1 < 8 || d2 < 8 || d1 > 350 || d2 > 350) continue;

    const b1 = bearingDeg(p0.lat, p0.lng, p1.lat, p1.lng);
    const b2 = bearingDeg(p1.lat, p1.lng, p2.lat, p2.lng);
    const turn = angleDiffDeg(b1, b2);
    if (turn < 36) continue;

    const turnRad = (turn * Math.PI) / 180;
    const chord = haversineMeters(p0.lat, p0.lng, p2.lat, p2.lng);
    const denom = Math.max(0.05, 2 * Math.sin(turnRad));
    const radiusM = Math.max(5, Math.round(chord / denom));

    if (lastEmitted && haversineMeters(lastEmitted.lat, lastEmitted.lng, p1.lat, p1.lng) < minSpacingM) {
      continue;
    }

    const isSharp = turn >= 65 || radiusM <= 42;
    const isCritical = turn >= 100 || radiusM <= 22;
    curves.push({
      id: `${idPrefix}_c_${i}`,
      kind: isSharp ? 'sharp_curve' : 'dangerous_bend',
      title: isSharp
        ? roadName
          ? `Sharp Curve on ${roadName}`
          : 'Sharp Curve Ahead'
        : roadName
        ? `Road Bend on ${roadName}`
        : 'Dangerous Bend Ahead',
      lat: p1.lat,
      lng: p1.lng,
      turnAngleDeg: Math.round(turn),
      estimatedRadiusM: radiusM,
      severity: isCritical ? 'critical' : isSharp ? 'high' : 'medium',
      roadName,
      speedLimitKmh,
    });
    lastEmitted = p1;
    if (curves.length >= 25) break;
  }
  return curves;
}

export async function directSearchPlaces(
  query: string,
  near?: { lat: number; lng: number } | null,
  signal?: AbortSignal
): Promise<{ available: boolean; results: GeocodeResult[]; message?: string }> {
  const trimmed = query.trim();
  if (trimmed.length < 2) {
    return { available: true, results: [] };
  }

  const hasBias = Boolean(
    near &&
      Number.isFinite(near.lat) &&
      Number.isFinite(near.lng) &&
      near.lat >= -90 &&
      near.lat <= 90 &&
      near.lng >= -180 &&
      near.lng <= 180
  );
  const cacheKey = `${trimmed.toLowerCase()}|${hasBias ? `${near!.lat.toFixed(2)},${near!.lng.toFixed(2)}` : 'global'}`;
  const cached = directGeocodeCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt) {
    return { available: true, results: cached.data };
  }

  // 1) Try Photon (fast, CORS-enabled, great for type-ahead autocomplete with GPS bias)
  try {
    const pUrl = new URL(PHOTON_URL);
    pUrl.searchParams.set('q', trimmed);
    pUrl.searchParams.set('limit', '7');
    pUrl.searchParams.set('lang', 'en');
    if (hasBias && near) {
      pUrl.searchParams.set('lat', near.lat.toFixed(4));
      pUrl.searchParams.set('lon', near.lng.toFixed(4));
    }
    const pRes = await fetch(pUrl.toString(), {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal,
    });
    if (pRes.ok) {
      const geo = (await pRes.json()) as {
        features?: Array<{
          properties?: Record<string, unknown>;
          geometry?: { coordinates?: [number, number] };
        }>;
      };
      const results: GeocodeResult[] = (Array.isArray(geo.features) ? geo.features : [])
        .map((f): GeocodeResult | null => {
          const props = f.properties || {};
          const coords = f.geometry?.coordinates;
          if (!Array.isArray(coords) || coords.length < 2) return null;
          const lngVal = Number(coords[0]);
          const latVal = Number(coords[1]);
          if (!Number.isFinite(latVal) || !Number.isFinite(lngVal)) return null;

          const nameRaw = typeof props.name === 'string' ? props.name.trim() : '';
          const street = typeof props.street === 'string' ? props.street.trim() : '';
          const locality = typeof props.locality === 'string' ? props.locality.trim() : '';
          const district = typeof props.district === 'string' ? props.district.trim() : '';
          const city = typeof props.city === 'string' ? props.city.trim() : '';
          const state = typeof props.state === 'string' ? props.state.trim() : '';
          const country = typeof props.country === 'string' ? props.country.trim() : '';
          const parts = [nameRaw, street, locality, district, city, state, country].filter(Boolean);
          const uniqueParts = parts.filter((part, idx) => parts.indexOf(part) === idx);
          const address = uniqueParts.join(', ').slice(0, 180);
          if (!address) return null;

          const catRaw =
            typeof props.osm_value === 'string'
              ? props.osm_value
              : typeof props.type === 'string'
              ? props.type
              : '';
          const distanceKm =
            hasBias && near
              ? Number((haversineMeters(near.lat, near.lng, latVal, lngVal) / 1000).toFixed(1))
              : null;

          return {
            name: (nameRaw || uniqueParts[0] || address).slice(0, 80),
            address,
            label: address,
            category: catRaw.replace(/_/g, ' '),
            lat: latVal,
            lng: lngVal,
            distanceKm,
          };
        })
        .filter((item): item is GeocodeResult => item !== null);

      if (results.length > 0) {
        setBoundedCache(directGeocodeCache, cacheKey, results, GEOCODE_CACHE_TTL_MS);
        return { available: true, results };
      }
    }
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
  }

  // 2) Try OpenStreetMap Nominatim directly (CORS-enabled fallback)
  try {
    const nUrl = new URL(NOMINATIM_URL);
    nUrl.searchParams.set('q', trimmed);
    nUrl.searchParams.set('format', 'json');
    nUrl.searchParams.set('limit', '7');
    nUrl.searchParams.set('addressdetails', '1');
    if (hasBias && near) {
      const delta = 0.8;
      nUrl.searchParams.set(
        'viewbox',
        `${(near.lng - delta).toFixed(3)},${(near.lat + delta).toFixed(3)},${(near.lng + delta).toFixed(3)},${(near.lat - delta).toFixed(3)}`
      );
      nUrl.searchParams.set('bounded', '0');
    }
    const nRes = await fetch(nUrl.toString(), {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal,
    });
    if (nRes.ok) {
      const raw = (await nRes.json()) as Array<Record<string, unknown>>;
      const results: GeocodeResult[] = (Array.isArray(raw) ? raw : [])
        .map((item): GeocodeResult | null => {
          const displayName = typeof item.display_name === 'string' ? item.display_name.trim() : '';
          const rawName = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : '';
          const firstSegment = displayName.split(',')[0]?.trim() || displayName;
          const placeName = (rawName || firstSegment).slice(0, 80);
          const address = displayName.slice(0, 180);
          const cat = typeof item.type === 'string' ? item.type.replace(/_/g, ' ') : '';
          const latVal = Number(item.lat);
          const lngVal = Number(item.lon);
          if (!address || !Number.isFinite(latVal) || !Number.isFinite(lngVal)) return null;
          const distanceKm =
            hasBias && near
              ? Number((haversineMeters(near.lat, near.lng, latVal, lngVal) / 1000).toFixed(1))
              : null;
          return {
            name: placeName,
            address,
            label: address,
            category: cat,
            lat: latVal,
            lng: lngVal,
            distanceKm,
          };
        })
        .filter((r): r is GeocodeResult => r !== null);

      setBoundedCache(directGeocodeCache, cacheKey, results, GEOCODE_CACHE_TTL_MS);
      return { available: true, results };
    }
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
  }

  return {
    available: false,
    results: [],
    message: 'Place search is temporarily unavailable.',
  };
}

export async function directFetchRoadRoutes(
  origin: { lat: number; lng: number },
  destination: { lat: number; lng: number },
  waypoints?: Array<{ lat: number; lng: number }>,
  signal?: AbortSignal
): Promise<RoadRoutesResponse> {
  const coordParts = [`${origin.lng.toFixed(6)},${origin.lat.toFixed(6)}`];
  for (const wp of (waypoints ?? []).slice(0, 2)) {
    if (Number.isFinite(wp.lat) && Number.isFinite(wp.lng)) {
      coordParts.push(`${wp.lng.toFixed(6)},${wp.lat.toFixed(6)}`);
    }
  }
  coordParts.push(`${destination.lng.toFixed(6)},${destination.lat.toFixed(6)}`);

  const url = new URL(`${OSRM_BASE_URL}/${coordParts.join(';')}`);
  url.searchParams.set('alternatives', 'true');
  url.searchParams.set('overview', 'full');
  url.searchParams.set('geometries', 'geojson');
  url.searchParams.set('steps', 'true');

  try {
    const osrmRes = await fetch(url.toString(), {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal,
    });
    if (!osrmRes.ok) {
      return {
        available: false,
        status: 'unavailable',
        routes: [],
        message: 'Live road routing service returned an error.',
      };
    }

    const data = (await osrmRes.json()) as {
      code?: string;
      routes?: Array<{
        distance?: number;
        duration?: number;
        geometry?: { coordinates?: Array<[number, number]> };
        legs?: Array<{
          steps?: Array<{
            name?: string;
            distance?: number;
            duration?: number;
            maneuver?: {
              type?: string;
              modifier?: string;
              location?: [number, number];
            };
          }>;
        }>;
      }>;
    };

    if (data.code !== 'Ok' || !Array.isArray(data.routes) || data.routes.length === 0) {
      return {
        available: false,
        status: 'no_route',
        routes: [],
        message: 'No driving road route found between those locations.',
      };
    }

    const routes: LiveRoadRoute[] = data.routes.slice(0, 3).map((route, idx) => {
      const rawCoords = Array.isArray(route.geometry?.coordinates)
        ? route.geometry.coordinates
        : [];
      const points = rawCoords
        .filter((c) => Array.isArray(c) && typeof c[0] === 'number' && typeof c[1] === 'number')
        .map((c) => ({ lat: c[1], lng: c[0] }));

      const cumKm: number[] = [0];
      for (let i = 1; i < points.length; i += 1) {
        cumKm.push(
          cumKm[i - 1] +
            haversineMeters(points[i - 1].lat, points[i - 1].lng, points[i].lat, points[i].lng) /
              1000
        );
      }

      const curvesRaw = analyzePolylineCurves(points, `osrm_r${idx}`, null, null, 120);
      const curves: RouteCurveHazard[] = curvesRaw.map((c) => ({
        ...c,
        distanceAlongRouteKm: nearestRouteDistanceKm(c.lat, c.lng, cumKm, points),
      }));

      const mergeHazards: LiveRoadHazard[] = [];
      const roadNames: string[] = [];
      const seenRoads = new Set<string>();
      const turns: RouteTurn[] = [];
      let runningKm = 0;

      for (const leg of route.legs ?? []) {
        for (const step of leg.steps ?? []) {
          const roadName = typeof step.name === 'string' ? step.name.trim() : '';
          if (roadName && !seenRoads.has(roadName.toLowerCase()) && roadNames.length < 12) {
            seenRoads.add(roadName.toLowerCase());
            roadNames.push(roadName);
          }

          const mType = (step.maneuver?.type || '').toLowerCase();
          const modifier = typeof step.maneuver?.modifier === 'string' ? step.maneuver.modifier : undefined;
          const loc = step.maneuver?.location;
          const stepDistM =
            typeof step.distance === 'number' && Number.isFinite(step.distance)
              ? Math.round(step.distance)
              : 0;
          const stepDurSec =
            typeof step.duration === 'number' && Number.isFinite(step.duration)
              ? Math.round(step.duration)
              : 0;

          if (loc && Array.isArray(loc) && loc.length >= 2) {
            turns.push({
              instruction: formatManeuverInstruction(mType, modifier, roadName),
              roadName: roadName || null,
              type: mType,
              modifier: modifier || null,
              distanceM: stepDistM,
              durationSec: stepDurSec,
              distanceFromStartKm: Number(runningKm.toFixed(2)),
              lat: loc[1],
              lng: loc[0],
            });

            if (['on ramp', 'off ramp', 'merge', 'fork', 'roundabout', 'rotary'].includes(mType)) {
              mergeHazards.push({
                id: `osrm_m_${idx}_${mergeHazards.length}`,
                type:
                  mType === 'off ramp' || mType === 'roundabout' || mType === 'rotary'
                    ? 'highway_exit'
                    : 'highway_merge',
                title:
                  mType === 'on ramp'
                    ? `Highway Entry Ramp${roadName ? ` · ${roadName}` : ''}`
                    : mType === 'off ramp'
                    ? `Highway Exit Ramp${roadName ? ` · ${roadName}` : ''}`
                    : mType === 'merge'
                    ? `Merging Zone${roadName ? ` · ${roadName}` : ''}`
                    : mType === 'fork'
                    ? `Road Fork / Split${roadName ? ` · ${roadName}` : ''}`
                    : `Roundabout${roadName ? ` · ${roadName}` : ''}`,
                lat: loc[1],
                lng: loc[0],
                distanceAlongRouteKm: Number(runningKm.toFixed(2)),
                severity: mType === 'merge' || mType === 'off ramp' || mType === 'on ramp' ? 'medium' : 'low',
                source: 'OSRM Maneuver (Live)',
                isDemo: false,
                isVerified: true,
                detail: `Live route maneuver: ${mType}${modifier ? ` (${modifier})` : ''}.`,
              });
            }
          }
          runningKm += stepDistM / 1000;
        }
      }

      const distKm =
        typeof route.distance === 'number' && Number.isFinite(route.distance)
          ? Number((route.distance / 1000).toFixed(2))
          : Number((cumKm[cumKm.length - 1] ?? 0).toFixed(2));
      const durSec =
        typeof route.duration === 'number' && Number.isFinite(route.duration)
          ? Math.round(route.duration)
          : 0;

      return {
        routeIndex: idx,
        label: idx === 0 ? 'Primary Route' : `Alternative Route ${idx}`,
        distanceKm: distKm,
        durationSec: durSec,
        path: points,
        roadNames,
        turns: turns.slice(0, 40),
        curves,
        mergeHazards,
        source: 'OSRM Public Routing (Live)',
      };
    });

    return {
      available: true,
      status: 'verified_live',
      source: 'OSRM Public Routing (Live)',
      routes,
    };
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    return {
      available: false,
      status: 'unavailable',
      routes: [],
      message: 'Live road routing service is currently unavailable.',
    };
  }
}

export async function directScanLiveRoadIntel(
  lat: number,
  lng: number,
  radiusM = 1200,
  signal?: AbortSignal
): Promise<RoadScanResponse> {
  const clampedR = Math.min(2200, Math.max(300, Math.round(radiusM)));
  const cacheKey = `${lat.toFixed(3)}:${lng.toFixed(3)}:${clampedR}`;
  const cached = directScanCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt) {
    return { ...cached.data, cached: true };
  }

  const query = `[out:json][timeout:8];(
    nwr(around:${clampedR},${lat.toFixed(5)},${lng.toFixed(5)})["amenity"~"^(school|college|kindergarten|university|hospital|clinic|nursing_home)$"];
    node(around:${clampedR},${lat.toFixed(5)},${lng.toFixed(5)})["highway"~"^(crossing|motorway_junction)$"];
    way(around:${Math.min(clampedR, 1400)},${lat.toFixed(5)},${lng.toFixed(5)})["highway"~"^(motorway|motorway_link|trunk|trunk_link|primary|primary_link|secondary|secondary_link|tertiary|residential|unclassified|service)$"];
  );out tags center geom 250;`;

  let osm: Record<string, unknown> | null = null;
  for (const endpoint of OVERPASS_ENDPOINTS) {
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: `data=${encodeURIComponent(query)}`,
        signal,
      });
      if (!res.ok) continue;
      const parsed = (await res.json()) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && Array.isArray(parsed.elements)) {
        osm = parsed;
        break;
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') throw err;
    }
  }

  if (!osm) {
    return {
      available: false,
      status: 'unavailable',
      source: 'OpenStreetMap Overpass',
      hazards: [],
      message:
        'Live OpenStreetMap road geometry service is unavailable. Unverified roads must not be treated as safe.',
    };
  }

  const elements = osm.elements as Array<Record<string, unknown>>;
  const hazards: LiveRoadHazard[] = [];
  const roadSegments: Array<{
    name: string | null;
    highway: string;
    speedLimitKmh: number | null;
    distanceM: number;
  }> = [];
  const seenKeys = new Set<string>();

  const pushHazard = (h: LiveRoadHazard, dedupKey: string) => {
    if (seenKeys.has(dedupKey)) return;
    seenKeys.add(dedupKey);
    hazards.push(h);
  };

  for (const el of elements) {
    const type = typeof el.type === 'string' ? el.type : '';
    const idNum = typeof el.id === 'number' || typeof el.id === 'string' ? String(el.id) : '';
    const tags =
      el.tags && typeof el.tags === 'object' && !Array.isArray(el.tags)
        ? (el.tags as Record<string, unknown>)
        : {};
    const center =
      el.center && typeof el.center === 'object' && !Array.isArray(el.center)
        ? (el.center as Record<string, unknown>)
        : null;
    const elLat =
      typeof el.lat === 'number'
        ? el.lat
        : center && typeof center.lat === 'number'
        ? center.lat
        : null;
    const elLng =
      typeof el.lon === 'number'
        ? el.lon
        : center && typeof center.lon === 'number'
        ? center.lon
        : null;

    const name = typeof tags.name === 'string' && tags.name.trim() ? tags.name.trim().slice(0, 90) : null;
    const amenity = typeof tags.amenity === 'string' ? tags.amenity : '';
    const highway = typeof tags.highway === 'string' ? tags.highway : '';

    if (amenity && elLat !== null && elLng !== null) {
      if (amenity === 'school' || amenity === 'kindergarten' || amenity === 'college' || amenity === 'university') {
        pushHazard(
          {
            id: `osm_${type}_${idNum}`,
            type: 'school_zone',
            title: name || `School Zone (${amenity})`,
            lat: elLat,
            lng: elLng,
            severity: 'medium',
            source: 'OpenStreetMap (Live)',
            isDemo: false,
            isVerified: true,
            detail: 'Sensitive educational zone — slow down and watch for pedestrians.',
            speedLimitKmh: parseOsmMaxspeedKmh(tags.maxspeed),
            advisorySpeedCapKmh: 30,
          },
          `school_${elLat.toFixed(4)}_${elLng.toFixed(4)}`
        );
      } else if (amenity === 'hospital' || amenity === 'clinic' || amenity === 'nursing_home') {
        pushHazard(
          {
            id: `osm_${type}_${idNum}`,
            type: 'hospital_zone',
            title: name || `Hospital / Medical Zone (${amenity})`,
            lat: elLat,
            lng: elLng,
            severity: 'medium',
            source: 'OpenStreetMap (Live)',
            isDemo: false,
            isVerified: true,
            detail: 'Hospital sensitive zone — reduce speed, avoid honking, yield to ambulances.',
            speedLimitKmh: parseOsmMaxspeedKmh(tags.maxspeed),
            advisorySpeedCapKmh: 30,
          },
          `hosp_${elLat.toFixed(4)}_${elLng.toFixed(4)}`
        );
      }
    }

    if (highway === 'crossing' && elLat !== null && elLng !== null) {
      pushHazard(
        {
          id: `osm_${type}_${idNum}`,
          type: 'pedestrian_crossing',
          title: name || 'Pedestrian Crossing',
          lat: elLat,
          lng: elLng,
          severity: 'low',
          source: 'OpenStreetMap (Live)',
          isDemo: false,
          isVerified: true,
          detail: 'Marked crosswalk ahead — prepare to yield.',
          speedLimitKmh: null,
          advisorySpeedCapKmh: 35,
        },
        `cross_${elLat.toFixed(4)}_${elLng.toFixed(4)}`
      );
    }

    if (highway === 'motorway_junction' && elLat !== null && elLng !== null) {
      const refLabel = typeof tags.ref === 'string' && tags.ref.trim() ? ` (Exit ${tags.ref.trim()})` : '';
      pushHazard(
        {
          id: `osm_${type}_${idNum}`,
          type: 'highway_exit',
          title: `${name || 'Highway Junction / Exit'}${refLabel}`,
          lat: elLat,
          lng: elLng,
          severity: 'high',
          source: 'OpenStreetMap (Live)',
          isDemo: false,
          isVerified: true,
          detail: 'Highway exit / merging zone — check blind spots and watch merging traffic.',
          speedLimitKmh: parseOsmMaxspeedKmh(tags.maxspeed),
          advisorySpeedCapKmh: 50,
        },
        `junc_${elLat.toFixed(4)}_${elLng.toFixed(4)}`
      );
    }

    if (type === 'way' && highway && Array.isArray(el.geometry)) {
      const pts = (el.geometry as Array<Record<string, unknown>>)
        .filter((g) => typeof g.lat === 'number' && typeof g.lon === 'number')
        .map((g) => ({ lat: g.lat as number, lng: g.lon as number }));

      const speedLimitKmh = parseOsmMaxspeedKmh(tags.maxspeed);
      const widthM = parseOsmWidthMeters(tags.width);
      const lanesNum = typeof tags.lanes === 'string' ? Number(tags.lanes) : null;
      const lanes =
        lanesNum !== null && Number.isFinite(lanesNum) && lanesNum > 0 && lanesNum <= 16
          ? Math.round(lanesNum)
          : null;
      const surface =
        typeof tags.surface === 'string' ? tags.surface.trim().toLowerCase().slice(0, 40) : null;

      if (pts.length > 0) {
        let minD = Infinity;
        for (const p of pts) {
          const d = haversineMeters(lat, lng, p.lat, p.lng);
          if (d < minD) minD = d;
        }
        roadSegments.push({ name, highway, speedLimitKmh, distanceM: Math.round(minD) });

        if (highway === 'motorway_link' || highway === 'trunk_link' || highway === 'primary_link') {
          const mid = pts[Math.floor(pts.length / 2)];
          pushHazard(
            {
              id: `osm_merge_${idNum}`,
              type: 'highway_merge',
              title: name ? `Highway Ramp / Merge · ${name}` : 'Highway Entry / Exit Ramp',
              lat: mid.lat,
              lng: mid.lng,
              severity: highway === 'motorway_link' ? 'high' : 'medium',
              source: 'OpenStreetMap (Live)',
              isDemo: false,
              isVerified: true,
              detail: 'Highway ramp or merging lane — adjust speed and monitor adjacent traffic.',
              speedLimitKmh,
              advisorySpeedCapKmh: speedLimitKmh ? Math.min(speedLimitKmh, 50) : 45,
            },
            `merge_${mid.lat.toFixed(4)}_${mid.lng.toFixed(4)}`
          );
        }

        const isNarrow =
          (widthM !== null && widthM < 4.5) ||
          (lanes === 1 && !['motorway_link', 'trunk_link', 'primary_link', 'service'].includes(highway));
        if (isNarrow && pts.length >= 2) {
          const mid = pts[Math.floor(pts.length / 2)];
          pushHazard(
            {
              id: `osm_narrow_${idNum}`,
              type: 'narrow_road',
              title: name ? `Narrow Road · ${name}` : 'Narrow Roadway',
              lat: mid.lat,
              lng: mid.lng,
              severity: widthM !== null && widthM < 3.5 ? 'high' : 'medium',
              source: 'OpenStreetMap (Live)',
              isDemo: false,
              isVerified: true,
              detail:
                widthM !== null
                  ? `Tagged road width is ${widthM.toFixed(1)} m — reduce speed and yield carefully.`
                  : 'Single-lane roadway tagged in OpenStreetMap — proceed with caution.',
              speedLimitKmh,
              advisorySpeedCapKmh: 30,
            },
            `narrow_${mid.lat.toFixed(4)}_${mid.lng.toFixed(4)}`
          );
        }

        const litTag = typeof tags.lit === 'string' ? tags.lit.trim().toLowerCase() : null;
        if (litTag === 'no' && pts.length >= 2) {
          const mid = pts[Math.floor(pts.length / 2)];
          pushHazard(
            {
              id: `osm_unlit_${idNum}`,
              type: 'poorly_lit',
              title: name ? `Unlit Road · ${name}` : 'Unlit / Poorly Lit Road Segment',
              lat: mid.lat,
              lng: mid.lng,
              severity: 'medium',
              source: 'OpenStreetMap (Live)',
              isDemo: false,
              isVerified: true,
              detail: 'Tagged as lit=no (no street lighting) in OpenStreetMap — use proper headlights and reduce speed at night.',
              speedLimitKmh,
              advisorySpeedCapKmh: 40,
            },
            `unlit_${mid.lat.toFixed(4)}_${mid.lng.toFixed(4)}`
          );
        }

        if (
          surface &&
          ['unpaved', 'gravel', 'dirt', 'sand', 'mud', 'cobblestone', 'ground', 'earth'].includes(surface)
        ) {
          const mid = pts[Math.floor(pts.length / 2)];
          pushHazard(
            {
              id: `osm_surf_${idNum}`,
              type: 'poor_road_surface',
              title: name ? `Rough Surface (${surface}) · ${name}` : `Unpaved / Rough Road (${surface})`,
              lat: mid.lat,
              lng: mid.lng,
              severity: surface === 'mud' || surface === 'sand' ? 'high' : 'medium',
              source: 'OpenStreetMap (Live)',
              isDemo: false,
              isVerified: true,
              detail: `Surface tagged as "${surface}" — reduced tire traction expected.`,
              speedLimitKmh,
              advisorySpeedCapKmh: 30,
            },
            `surf_${mid.lat.toFixed(4)}_${mid.lng.toFixed(4)}`
          );
        }

        const curves = analyzePolylineCurves(pts, `osm_${idNum}`, name, speedLimitKmh, 85);
        for (const c of curves.slice(0, 4)) {
          pushHazard(
            {
              id: c.id,
              type: c.kind,
              title: c.title,
              lat: c.lat,
              lng: c.lng,
              severity: c.severity,
              source: 'OpenStreetMap Geometry (Live)',
              isDemo: false,
              isVerified: true,
              detail: `Turn angle ~${c.turnAngleDeg}° (approx. ${c.estimatedRadiusM} m radius).`,
              turnAngleDeg: c.turnAngleDeg,
              estimatedRadiusM: c.estimatedRadiusM,
              speedLimitKmh: c.speedLimitKmh,
              advisorySpeedCapKmh: c.severity === 'critical' ? 25 : c.severity === 'high' ? 35 : 45,
            },
            `curve_${c.lat.toFixed(4)}_${c.lng.toFixed(4)}`
          );
        }
      }
    }
  }

  roadSegments.sort((a, b) => a.distanceM - b.distanceM);
  const nearest = roadSegments[0] ?? null;
  const speedSeg = roadSegments.find((s) => s.speedLimitKmh !== null) ?? null;

  const response: RoadScanResponse = {
    available: true,
    status: 'verified_live',
    source: 'OpenStreetMap Overpass (Live)',
    scannedAt: new Date().toISOString(),
    nearestRoadName: nearest?.name ?? null,
    nearestHighwayType: nearest?.highway ?? null,
    verifiedSpeedLimitKmh: speedSeg?.speedLimitKmh ?? null,
    verifiedSpeedLimitRoad: speedSeg?.name ?? null,
    roadSegmentCount: roadSegments.length,
    hazards: hazards.slice(0, 80),
    cached: false,
  };

  setBoundedCache(directScanCache, cacheKey, response, SCAN_CACHE_TTL_MS);
  return response;
}
