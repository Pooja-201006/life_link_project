import type { RiskSeverity, RiskZone } from '../types/models';
import { distanceKm } from './geo';

export interface RoutePoint {
  lat: number;
  lng: number;
}

export interface RouteHazard {
  zone: RiskZone;
  distanceFromRouteKm: number;
}

export interface SafeRouteAssessment {
  directDistanceKm: number;
  directHazards: RouteHazard[];
  directScore: number;
  directLevel: RiskSeverity;
  recommendedWaypoint: RoutePoint | null;
  detourDistanceKm: number;
  detourHazards: RouteHazard[];
  detourScore: number;
  detourLevel: RiskSeverity;
  shouldDetour: boolean;
  hazardsAvoided: number;
  summary: string;
  googleMapsUrl: string;
}

const SEVERITY_WEIGHT: Record<RiskSeverity, number> = {
  high: 5,
  moderate: 3,
  caution: 1,
  safe: 0,
};

function toLocalKm(p: RoutePoint, ref: RoutePoint): { x: number; y: number } {
  const cosLat = Math.cos((ref.lat * Math.PI) / 180);
  return {
    x: (p.lng - ref.lng) * 111.32 * cosLat,
    y: (p.lat - ref.lat) * 110.574,
  };
}

function fromLocalKm(xy: { x: number; y: number }, ref: RoutePoint): RoutePoint {
  const cosLat = Math.max(0.01, Math.cos((ref.lat * Math.PI) / 180));
  return {
    lat: ref.lat + xy.y / 110.574,
    lng: ref.lng + xy.x / (111.32 * cosLat),
  };
}

export function distancePointToSegmentKm(
  point: RoutePoint,
  segStart: RoutePoint,
  segEnd: RoutePoint
): number {
  const ref = segStart;
  const p = toLocalKm(point, ref);
  const a = { x: 0, y: 0 };
  const b = toLocalKm(segEnd, ref);
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-9) return Math.hypot(p.x, p.y);
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq));
  const projX = a.x + t * dx;
  const projY = a.y + t * dy;
  return Math.hypot(p.x - projX, p.y - projY);
}

function evaluateSegmentHazards(
  points: RoutePoint[],
  zones: RiskZone[],
  bufferKm: number
): { hazards: RouteHazard[]; score: number; level: RiskSeverity } {
  const seen = new Map<string, RouteHazard>();
  for (const zone of zones) {
    if (zone.severity === 'safe') continue;
    let minD = Infinity;
    for (let i = 0; i < points.length - 1; i++) {
      const d = distancePointToSegmentKm(zone, points[i], points[i + 1]);
      if (d < minD) minD = d;
    }
    if (minD <= bufferKm) {
      seen.set(zone.id, { zone, distanceFromRouteKm: minD });
    }
  }
  const hazards = Array.from(seen.values()).sort(
    (a, b) => SEVERITY_WEIGHT[b.zone.severity] - SEVERITY_WEIGHT[a.zone.severity] || a.distanceFromRouteKm - b.distanceFromRouteKm
  );
  const score = hazards.reduce((sum, h) => sum + SEVERITY_WEIGHT[h.zone.severity], 0);
  const hasHigh = hazards.some((h) => h.zone.severity === 'high');
  const hasModerate = hazards.some((h) => h.zone.severity === 'moderate');
  const level: RiskSeverity = hasHigh ? 'high' : hasModerate ? 'moderate' : hazards.length > 0 ? 'caution' : 'safe';
  return { hazards, score, level };
}

function buildMapsUrl(
  origin: RoutePoint,
  destination: RoutePoint,
  waypoint: RoutePoint | null
): string {
  const params = new URLSearchParams({
    api: '1',
    origin: `${origin.lat.toFixed(6)},${origin.lng.toFixed(6)}`,
    destination: `${destination.lat.toFixed(6)},${destination.lng.toFixed(6)}`,
    travelmode: 'driving',
  });
  if (waypoint) {
    params.set('waypoints', `${waypoint.lat.toFixed(6)},${waypoint.lng.toFixed(6)}`);
  }
  return `https://www.google.com/maps/dir/?${params.toString()}`;
}

export function computeSafeRoute(
  origin: RoutePoint,
  destination: RoutePoint,
  zones: RiskZone[],
  bufferKm = 0.65
): SafeRouteAssessment {
  const directDistanceKm = distanceKm(origin.lat, origin.lng, destination.lat, destination.lng);
  const directEval = evaluateSegmentHazards([origin, destination], zones, bufferKm);

  if (directEval.score === 0 || directDistanceKm < 0.15) {
    return {
      directDistanceKm,
      directHazards: directEval.hazards,
      directScore: directEval.score,
      directLevel: directEval.level,
      recommendedWaypoint: null,
      detourDistanceKm: directDistanceKm,
      detourHazards: directEval.hazards,
      detourScore: directEval.score,
      detourLevel: directEval.level,
      shouldDetour: false,
      hazardsAvoided: 0,
      summary:
        directEval.hazards.length === 0
          ? 'No recorded road risk zones lie along your direct corridor.'
          : 'Short trip — stay alert near the nearby risk zone.',
      googleMapsUrl: buildMapsUrl(origin, destination, null),
    };
  }

  // Build perpendicular unit vector in local km coordinates around the primary hazard midpoint
  const endKm = toLocalKm(destination, origin);
  const len = Math.max(0.01, Math.hypot(endKm.x, endKm.y));
  const perpX = -endKm.y / len;
  const perpY = endKm.x / len;

  // Center the detour perpendicular to the highest-severity hazard cluster
  const primary = directEval.hazards[0].zone;
  const primaryKm = toLocalKm(primary, origin);
  const offsetDistances = [
    Math.max(bufferKm + 0.45, Math.min(2.5, directDistanceKm * 0.28)),
    Math.max(bufferKm + 1.0, Math.min(4.0, directDistanceKm * 0.4)),
  ];

  let bestWaypoint: RoutePoint | null = null;
  let bestEval = directEval;
  let bestDistance = directDistanceKm;

  for (const offset of offsetDistances) {
    for (const sign of [1, -1]) {
      const candidateKm = {
        x: primaryKm.x + sign * perpX * offset,
        y: primaryKm.y + sign * perpY * offset,
      };
      const candidate = fromLocalKm(candidateKm, origin);
      const ev = evaluateSegmentHazards([origin, candidate, destination], zones, bufferKm);
      const dist =
        distanceKm(origin.lat, origin.lng, candidate.lat, candidate.lng) +
        distanceKm(candidate.lat, candidate.lng, destination.lat, destination.lng);

      if (
        ev.score < bestEval.score ||
        (ev.score === bestEval.score && dist < bestDistance - 0.05)
      ) {
        bestEval = ev;
        bestWaypoint = candidate;
        bestDistance = dist;
      }
    }
  }

  const shouldDetour = bestWaypoint !== null && bestEval.score < directEval.score;
  const hazardsAvoided = shouldDetour
    ? Math.max(0, directEval.hazards.length - bestEval.hazards.length)
    : 0;

  return {
    directDistanceKm,
    directHazards: directEval.hazards,
    directScore: directEval.score,
    directLevel: directEval.level,
    recommendedWaypoint: shouldDetour ? bestWaypoint : null,
    detourDistanceKm: shouldDetour ? bestDistance : directDistanceKm,
    detourHazards: shouldDetour ? bestEval.hazards : directEval.hazards,
    detourScore: shouldDetour ? bestEval.score : directEval.score,
    detourLevel: shouldDetour ? bestEval.level : directEval.level,
    shouldDetour,
    hazardsAvoided,
    summary: shouldDetour
      ? `Safer detour bypasses ${hazardsAvoided > 0 ? `${hazardsAvoided} hazard zone(s)` : 'higher-risk segments'} (adds ${Math.max(0, bestDistance - directDistanceKm).toFixed(2)} km est.).`
      : `Direct route contains ${directEval.hazards.length} risk zone(s), but no lower-risk corridor was found within nearby detour range. Reduce speed and drive cautiously.`,
    googleMapsUrl: buildMapsUrl(origin, destination, shouldDetour ? bestWaypoint : null),
  };
}

export function parseDestinationCoords(raw: string): RoutePoint | null {
  const match = raw.trim().match(/^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/);
  if (!match) return null;
  const lat = Number(match[1]);
  const lng = Number(match[2]);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    return null;
  }
  return { lat, lng };
}
