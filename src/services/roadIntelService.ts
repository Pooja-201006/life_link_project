import {
  directFetchRoadRoutes,
  directScanLiveRoadIntel,
  directSearchPlaces,
} from './roadIntelDirectFallback';

export type PredictedSeverity = 'low' | 'medium' | 'high' | 'critical';

export type PredictedHazardType =
  | 'sharp_curve'
  | 'dangerous_bend'
  | 'narrow_road'
  | 'poor_road_surface'
  | 'poorly_lit'
  | 'school_zone'
  | 'hospital_zone'
  | 'pedestrian_crossing'
  | 'highway_exit'
  | 'highway_merge'
  | 'accident_prone'
  | 'road_risk_zone';

export interface LiveRoadHazard {
  id: string;
  type: PredictedHazardType;
  title: string;
  lat: number;
  lng: number;
  severity: PredictedSeverity;
  source: string;
  isDemo: boolean;
  isVerified: boolean;
  detail: string;
  turnAngleDeg?: number;
  estimatedRadiusM?: number;
  speedLimitKmh?: number | null;
  advisorySpeedCapKmh?: number | null;
  distanceAlongRouteKm?: number;
}

export interface RoadScanResponse {
  available: boolean;
  status: string;
  source: string;
  scannedAt?: string;
  nearestRoadName?: string | null;
  nearestHighwayType?: string | null;
  verifiedSpeedLimitKmh?: number | null;
  verifiedSpeedLimitRoad?: string | null;
  roadSegmentCount?: number;
  hazards: LiveRoadHazard[];
  cached?: boolean;
  message?: string;
}

export interface RouteCurveHazard {
  id: string;
  kind: 'sharp_curve' | 'dangerous_bend';
  title: string;
  lat: number;
  lng: number;
  turnAngleDeg: number;
  estimatedRadiusM: number;
  severity: 'medium' | 'high' | 'critical';
  roadName: string | null;
  speedLimitKmh: number | null;
  distanceAlongRouteKm?: number;
}

export interface RouteTurn {
  instruction: string;
  roadName: string | null;
  type: string;
  modifier: string | null;
  distanceM: number;
  durationSec: number;
  distanceFromStartKm: number;
  lat: number;
  lng: number;
}

export interface LiveRoadRoute {
  routeIndex: number;
  label: string;
  distanceKm: number;
  durationSec: number;
  path: Array<{ lat: number; lng: number }>;
  roadNames?: string[];
  turns?: RouteTurn[];
  curves: RouteCurveHazard[];
  mergeHazards: LiveRoadHazard[];
  source: string;
}

export interface RoadRoutesResponse {
  available: boolean;
  status: string;
  source?: string;
  routes: LiveRoadRoute[];
  message?: string;
}

export interface GeocodeResult {
  name: string;
  address: string;
  label: string;
  category?: string;
  lat: number;
  lng: number;
  distanceKm?: number | null;
}

export async function scanLiveRoadIntel(
  lat: number,
  lng: number,
  radiusM = 1200,
  signal?: AbortSignal
): Promise<RoadScanResponse> {
  const params = new URLSearchParams({
    lat: lat.toFixed(5),
    lng: lng.toFixed(5),
    radiusM: String(Math.min(2200, Math.max(300, Math.round(radiusM)))),
  });
  let shouldFallback = false;
  let errorBody: RoadScanResponse | null = null;
  try {
    const res = await fetch(`/api/road-intel/scan?${params.toString()}`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      cache: 'no-store',
      signal,
    });
    const body = (await res.json().catch(() => null)) as RoadScanResponse | null;
    if (res.ok && body && typeof body.available === 'boolean') {
      return {
        ...body,
        hazards: Array.isArray(body.hazards) ? body.hazards : [],
      };
    }
    errorBody = body;
    shouldFallback =
      !body ||
      res.status === 404 ||
      res.status === 405 ||
      body.status === 'unavailable';
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    shouldFallback = true;
  }

  if (shouldFallback) {
    return directScanLiveRoadIntel(lat, lng, radiusM, signal);
  }

  return {
    available: false,
    status: errorBody?.status || 'unavailable',
    source: errorBody?.source || 'OpenStreetMap Overpass',
    hazards: [],
    message:
      errorBody?.message ||
      'Live OpenStreetMap road geometry service is unavailable. Unverified roads must not be treated as safe.',
  };
}

export async function fetchLiveRoadRoutes(
  origin: { lat: number; lng: number },
  destination: { lat: number; lng: number },
  waypoints?: Array<{ lat: number; lng: number }>,
  signal?: AbortSignal
): Promise<RoadRoutesResponse> {
  let shouldFallback = false;
  let errorBody: RoadRoutesResponse | null = null;
  try {
    const res = await fetch('/api/road-intel/route', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ origin, destination, waypoints }),
      signal,
    });
    const body = (await res.json().catch(() => null)) as RoadRoutesResponse | null;
    if (res.ok && body && typeof body.available === 'boolean') {
      return {
        ...body,
        routes: Array.isArray(body.routes) ? body.routes : [],
      };
    }
    errorBody = body;
    shouldFallback =
      !body ||
      res.status === 404 ||
      res.status === 405 ||
      body.status === 'unavailable';
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    shouldFallback = true;
  }

  if (shouldFallback) {
    return directFetchRoadRoutes(origin, destination, waypoints, signal);
  }

  return {
    available: false,
    status: errorBody?.status || 'unavailable',
    routes: [],
    message: errorBody?.message || 'Live road routing service is currently unavailable.',
  };
}

export async function searchPlaces(
  query: string,
  near?: { lat: number; lng: number } | null,
  signal?: AbortSignal
): Promise<{ available: boolean; results: GeocodeResult[]; message?: string }> {
  const params = new URLSearchParams({ q: query.trim() });
  if (near && Number.isFinite(near.lat) && Number.isFinite(near.lng)) {
    params.set('nearLat', near.lat.toFixed(4));
    params.set('nearLng', near.lng.toFixed(4));
  }
  let shouldFallback = false;
  let errorBody: { available?: boolean; results?: GeocodeResult[]; message?: string } | null = null;
  try {
    const res = await fetch(`/api/road-intel/geocode?${params.toString()}`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal,
    });
    const body = (await res.json().catch(() => null)) as
      | { available?: boolean; results?: GeocodeResult[]; message?: string }
      | null;
    if (res.ok && body && typeof body.available === 'boolean') {
      return {
        available: Boolean(body.available),
        results: Array.isArray(body.results) ? body.results : [],
        message: body.message,
      };
    }
    errorBody = body;
    shouldFallback = !body || res.status === 404 || res.status === 405 || res.status >= 500;
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    shouldFallback = true;
  }

  if (shouldFallback) {
    return directSearchPlaces(query, near, signal);
  }

  return {
    available: false,
    results: [],
    message: errorBody?.message || 'Place search is temporarily unavailable.',
  };
}
