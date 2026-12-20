import type { GpsPosition, RiskZone, WeatherData } from '../types/models';
import type {
  LiveRoadHazard,
  LiveRoadRoute,
  PredictedHazardType,
  PredictedSeverity,
  RoadScanResponse,
} from '../services/roadIntelService';
import { distanceKm, formatDistance } from './geo';
import { distancePointToSegmentKm, type RoutePoint } from './safeRoute';
import { evaluateWeatherSafety } from './weatherAdvisor';

export type OverallRiskTier = 'low' | 'medium' | 'high' | 'critical' | 'unverified';

export const PREDICTED_SEVERITY_META: Record<
  OverallRiskTier,
  {
    label: string;
    shortLabel: string;
    pinColor: string;
    borderColor: string;
    glyphColor: string;
    textClass: string;
    dotClass: string;
    bgClass: string;
    borderClass: string;
  }
> = {
  low: {
    label: 'Low Risk',
    shortLabel: 'Low',
    pinColor: '#16A34A',
    borderColor: '#14532D',
    glyphColor: '#FFFFFF',
    textClass: 'text-[#16A34A]',
    dotClass: 'bg-[#16A34A]',
    bgClass: 'bg-green-50 border-green-200',
    borderClass: 'border-green-200',
  },
  medium: {
    label: 'Medium Risk',
    shortLabel: 'Medium',
    pinColor: '#EAB308',
    borderColor: '#713F12',
    glyphColor: '#0B192C',
    textClass: 'text-[#A16207]',
    dotClass: 'bg-[#EAB308]',
    bgClass: 'bg-amber-50 border-amber-200',
    borderClass: 'border-amber-200',
  },
  high: {
    label: 'High Risk',
    shortLabel: 'High',
    pinColor: '#EA580C',
    borderColor: '#7C2D12',
    glyphColor: '#FFFFFF',
    textClass: 'text-[#EA580C]',
    dotClass: 'bg-[#EA580C]',
    bgClass: 'bg-orange-50 border-orange-300',
    borderClass: 'border-orange-300',
  },
  critical: {
    label: 'Critical Risk',
    shortLabel: 'Critical',
    pinColor: '#DC2626',
    borderColor: '#7F1D1D',
    glyphColor: '#FFFFFF',
    textClass: 'text-[#DC2626]',
    dotClass: 'bg-[#DC2626]',
    bgClass: 'bg-red-50 border-red-300',
    borderClass: 'border-red-300',
  },
  unverified: {
    label: 'Unverified Road',
    shortLabel: 'Unverified',
    pinColor: '#475569',
    borderColor: '#1E293B',
    glyphColor: '#FFFFFF',
    textClass: 'text-slate-700',
    dotClass: 'bg-slate-500',
    bgClass: 'bg-slate-100 border-slate-300',
    borderClass: 'border-slate-300',
  },
};

export const HAZARD_TYPE_META: Record<
  PredictedHazardType,
  { label: string; glyph: string; category: 'geometry' | 'sensitive' | 'highway' | 'risk' }
> = {
  sharp_curve: { label: 'Sharp Curve', glyph: '↻', category: 'geometry' },
  dangerous_bend: { label: 'Dangerous Bend', glyph: '↪', category: 'geometry' },
  narrow_road: { label: 'Narrow Road', glyph: '⇄', category: 'geometry' },
  poor_road_surface: { label: 'Rough / Unpaved Road', glyph: '≈', category: 'geometry' },
  poorly_lit: { label: 'Poorly Lit / Unlit Road', glyph: '☾', category: 'risk' },
  school_zone: { label: 'School Zone', glyph: 'S', category: 'sensitive' },
  hospital_zone: { label: 'Hospital Zone', glyph: 'H', category: 'sensitive' },
  pedestrian_crossing: { label: 'Pedestrian Crossing', glyph: 'P', category: 'sensitive' },
  highway_exit: { label: 'Highway Exit / Junction', glyph: 'E', category: 'highway' },
  highway_merge: { label: 'Highway Entry / Merge', glyph: 'M', category: 'highway' },
  accident_prone: { label: 'Accident-Prone Area', glyph: '!', category: 'risk' },
  road_risk_zone: { label: 'Road Risk Zone', glyph: '▲', category: 'risk' },
};

const SEVERITY_RANK: Record<PredictedSeverity, number> = {
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
};

const SEVERITY_WEIGHT: Record<PredictedSeverity, number> = {
  low: 1,
  medium: 3,
  high: 6,
  critical: 12,
};

export function bearingDeg(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const y = Math.sin(toRad(lng2 - lng1)) * Math.cos(toRad(lat2));
  const x =
    Math.cos(toRad(lat1)) * Math.sin(toRad(lat2)) -
    Math.sin(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.cos(toRad(lng2 - lng1));
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

export function compassDirection(deg: number): string {
  const dirs = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
  return dirs[Math.round((((deg % 360) + 360) % 360) / 45) % 8];
}

export function relativeDirection(bearingToHazardDeg: number, headingDeg: number | null): {
  label: string;
  isAhead: boolean;
} {
  if (headingDeg === null || !Number.isFinite(headingDeg)) {
    return { label: compassDirection(bearingToHazardDeg), isAhead: true };
  }
  const diff = ((bearingToHazardDeg - headingDeg + 540) % 360) - 180;
  const abs = Math.abs(diff);
  if (abs <= 30) return { label: 'Ahead', isAhead: true };
  if (abs <= 70) return { label: diff > 0 ? 'Ahead Right' : 'Ahead Left', isAhead: true };
  if (abs <= 125) return { label: diff > 0 ? 'Right' : 'Left', isAhead: false };
  return { label: 'Behind', isAhead: false };
}

export function formatEta(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds)) return 'ETA —';
  if (seconds < 5) return 'Now';
  if (seconds < 60) return `~${Math.round(seconds)}s`;
  const mins = Math.floor(seconds / 60);
  const rem = Math.round(seconds % 60);
  return rem > 0 ? `~${mins}m ${rem}s` : `~${mins}m`;
}

export function escalateSeverityForWeather(
  base: PredictedSeverity,
  hazardType: PredictedHazardType,
  weather: WeatherData | null
): PredictedSeverity {
  if (!weather) return base;
  const wetOrSlippery = weather.isRaining || weather.isHeavyRain || weather.isThunderstorm || (weather.rainfallMm ?? 0) >= 0.2;
  const severeWeather = weather.isHeavyRain || weather.isThunderstorm || (weather.visibilityMeters !== null && weather.visibilityMeters < 500);
  const fogOrLowVis = weather.isFog || (weather.visibilityMeters !== null && weather.visibilityMeters < 1000);

  let rank = SEVERITY_RANK[base];
  const weatherSensitive =
    hazardType === 'sharp_curve' ||
    hazardType === 'dangerous_bend' ||
    hazardType === 'narrow_road' ||
    hazardType === 'poor_road_surface' ||
    hazardType === 'poorly_lit' ||
    hazardType === 'highway_merge' ||
    hazardType === 'highway_exit';

  if (severeWeather && weatherSensitive) {
    rank = Math.min(4, rank + 1);
  } else if (
    (wetOrSlippery || fogOrLowVis) &&
    (hazardType === 'sharp_curve' || hazardType === 'poor_road_surface' || hazardType === 'poorly_lit')
  ) {
    rank = Math.min(4, rank + 1);
  }
  if (rank >= 4) return 'critical';
  if (rank === 3) return 'high';
  if (rank === 2) return 'medium';
  return 'low';
}

export interface PredictedHazard {
  id: string;
  type: PredictedHazardType;
  title: string;
  lat: number;
  lng: number;
  baseSeverity: PredictedSeverity;
  severity: PredictedSeverity; // escalated for live weather
  distanceKm: number;
  bearingDeg: number;
  compass: string;
  relativeDir: string;
  isAhead: boolean;
  etaSeconds: number | null;
  source: string;
  isDemo: boolean;
  isVerified: boolean;
  detail: string;
  speedLimitKmh: number | null;
  advisorySpeedCapKmh: number | null;
  turnAngleDeg?: number;
  estimatedRadiusM?: number;
  voicePriority: number;
}

export interface DynamicSpeedRecommendation {
  baseLimitKmh: number | null;
  baseLimitSource: string;
  isBaseVerified: boolean;
  recommendedKmh: number | null;
  adjustments: string[];
  isExceeding: boolean;
  overspeedDeltaKmh: number;
  isUnverifiedSpeed: boolean;
}

export interface RoadPredictionReport {
  overallTier: OverallRiskTier;
  isRoadVerified: boolean;
  verificationSummary: string;
  nearestRoadName: string | null;
  activeHazards: PredictedHazard[];
  upcomingHazards: PredictedHazard[];
  primaryHazard: PredictedHazard | null;
  speedRecommendation: DynamicSpeedRecommendation;
  countsByTier: Record<PredictedSeverity, number>;
  voiceAlert: {
    key: string;
    message: string;
    urgency: 'critical' | 'high' | 'medium' | 'low';
  } | null;
}

function mapFirestoreZoneToHazard(zone: RiskZone): LiveRoadHazard {
  const type: PredictedHazardType =
    zone.geometryType === 'sharp_curve' || zone.category === 'dangerous_curve'
      ? 'sharp_curve'
      : zone.geometryType === 'road_bend'
      ? 'dangerous_bend'
      : zone.geometryType === 'narrow_road' || zone.category === 'narrow_road'
      ? 'narrow_road'
      : zone.category === 'school_zone'
      ? 'school_zone'
      : zone.category === 'hospital_zone'
      ? 'hospital_zone'
      : zone.category === 'pedestrian_crossing'
      ? 'pedestrian_crossing'
      : zone.category === 'highway_junction' || zone.geometryType === 'junction'
      ? 'highway_merge'
      : zone.category === 'accident_prone'
      ? 'accident_prone'
      : zone.category === 'poor_road_condition'
      ? 'poor_road_surface'
      : 'road_risk_zone';

  const baseSeverity: PredictedSeverity =
    zone.severity === 'high'
      ? zone.category === 'accident_prone' || zone.geometryType === 'sharp_curve'
        ? 'critical'
        : 'high'
      : zone.severity === 'moderate'
      ? 'medium'
      : zone.severity === 'caution'
      ? 'low'
      : 'low';

  return {
    id: `fs_${zone.id}`,
    type,
    title: zone.title,
    lat: zone.lat,
    lng: zone.lng,
    severity: baseSeverity,
    source: zone.isDemo
      ? 'DEMO DATA (Sample)'
      : zone.verified
      ? 'Firestore Verified'
      : 'Admin Advisory',
    isDemo: Boolean(zone.isDemo),
    isVerified: Boolean(zone.verified && !zone.isDemo),
    detail: zone.description || zone.locationLabel || 'Recorded road risk marker.',
    speedLimitKmh:
      zone.speedDataVerified && !zone.isDemo ? zone.recommendedSpeedKmh : null,
    advisorySpeedCapKmh: zone.recommendedSpeedKmh,
  };
}

export function buildRoadRiskPrediction(params: {
  position: GpsPosition | null;
  estimatedSpeedKmh: number | null;
  zones: RiskZone[];
  liveScan: RoadScanResponse | null;
  weather: WeatherData | null;
  approachRadiusKm?: number;
}): RoadPredictionReport {
  const {
    position,
    estimatedSpeedKmh,
    zones,
    liveScan,
    weather,
    approachRadiusKm = 1.2,
  } = params;

  const isRoadVerified = Boolean(liveScan?.available && (liveScan.roadSegmentCount ?? 0) > 0);
  const weatherEval = evaluateWeatherSafety(weather);

  if (!position) {
    return {
      overallTier: 'unverified',
      isRoadVerified: false,
      verificationSummary:
        'Live GPS not enabled — road risk cannot be verified. Never assume an unverified road is safe.',
      nearestRoadName: null,
      activeHazards: [],
      upcomingHazards: [],
      primaryHazard: null,
      speedRecommendation: {
        baseLimitKmh: null,
        baseLimitSource: 'GPS required',
        isBaseVerified: false,
        recommendedKmh: null,
        adjustments: [],
        isExceeding: false,
        overspeedDeltaKmh: 0,
        isUnverifiedSpeed: true,
      },
      countsByTier: { low: 0, medium: 0, high: 0, critical: 0 },
      voiceAlert: null,
    };
  }

  const combinedRaw: LiveRoadHazard[] = [
    ...zones.map(mapFirestoreZoneToHazard),
    ...(liveScan?.available ? liveScan.hazards : []),
  ];

  // Deduplicate very close identical-type hazards (prefer verified live/Firestore over demo)
  const deduped: LiveRoadHazard[] = [];
  for (const h of combinedRaw) {
    const existingIdx = deduped.findIndex(
      (e) =>
        e.type === h.type &&
        distanceKm(e.lat, e.lng, h.lat, h.lng) < 0.045
    );
    if (existingIdx === -1) {
      deduped.push(h);
    } else if (deduped[existingIdx].isDemo && !h.isDemo) {
      deduped[existingIdx] = h;
    }
  }

  const speedMs =
    estimatedSpeedKmh !== null && estimatedSpeedKmh >= 3
      ? estimatedSpeedKmh / 3.6
      : null;

  const enriched: PredictedHazard[] = deduped
    .map((h) => {
      const dKm = distanceKm(position.lat, position.lng, h.lat, h.lng);
      const bDeg = bearingDeg(position.lat, position.lng, h.lat, h.lng);
      const rel = relativeDirection(bDeg, position.heading);
      const escalated = escalateSeverityForWeather(h.severity, h.type, weather);
      const etaSeconds =
        speedMs !== null && dKm > 0.005 ? (dKm * 1000) / speedMs : null;

      // Priority favors ahead + closer + higher severity
      const aheadBonus = rel.isAhead ? 1.5 : 0.6;
      const distFactor = 1 / Math.max(0.08, dKm);
      const voicePriority = SEVERITY_WEIGHT[escalated] * aheadBonus * distFactor;

      return {
        id: h.id,
        type: h.type,
        title: h.title,
        lat: h.lat,
        lng: h.lng,
        baseSeverity: h.severity,
        severity: escalated,
        distanceKm: dKm,
        bearingDeg: Math.round(bDeg),
        compass: compassDirection(bDeg),
        relativeDir: rel.label,
        isAhead: rel.isAhead,
        etaSeconds,
        source: h.source,
        isDemo: h.isDemo,
        isVerified: h.isVerified,
        detail: h.detail,
        speedLimitKmh: h.speedLimitKmh ?? null,
        advisorySpeedCapKmh: h.advisorySpeedCapKmh ?? null,
        turnAngleDeg: h.turnAngleDeg,
        estimatedRadiusM: h.estimatedRadiusM,
        voicePriority,
      };
    })
    .filter((h) => h.distanceKm <= approachRadiusKm)
    .sort((a, b) => {
      if (a.isAhead !== b.isAhead) return a.isAhead ? -1 : 1;
      return b.voicePriority - a.voicePriority || a.distanceKm - b.distanceKm;
    });

  const countsByTier: Record<PredictedSeverity, number> = {
    low: 0,
    medium: 0,
    high: 0,
    critical: 0,
  };
  for (const h of enriched) {
    countsByTier[h.severity] += 1;
  }

  const upcomingHazards = enriched.filter((h) => h.isAhead);
  const immediateHazards = enriched.filter((h) => h.distanceKm <= 0.65);
  const primaryHazard = upcomingHazards[0] ?? immediateHazards[0] ?? enriched[0] ?? null;

  // Dynamic recommended speed calculation
  const osmVerifiedSpeed = liveScan?.available ? liveScan.verifiedSpeedLimitKmh ?? null : null;
  const fsVerifiedSpeed =
    zones
      .filter(
        (z) =>
          z.speedDataVerified &&
          !z.isDemo &&
          z.recommendedSpeedKmh !== null &&
          distanceKm(position.lat, position.lng, z.lat, z.lng) <= 0.5
      )
      .sort(
        (a, b) =>
          distanceKm(position.lat, position.lng, a.lat, a.lng) -
          distanceKm(position.lat, position.lng, b.lat, b.lng)
      )[0]?.recommendedSpeedKmh ?? null;
  const fsAdvisorySpeed =
    zones
      .filter(
        (z) =>
          z.recommendedSpeedKmh !== null &&
          distanceKm(position.lat, position.lng, z.lat, z.lng) <= 0.5
      )
      .sort(
        (a, b) =>
          distanceKm(position.lat, position.lng, a.lat, a.lng) -
          distanceKm(position.lat, position.lng, b.lat, b.lng)
      )[0] ?? null;

  let baseLimitKmh: number | null = null;
  let baseLimitSource = 'No verified speed limit tagged here';
  let isBaseVerified = false;

  if (osmVerifiedSpeed !== null) {
    baseLimitKmh = osmVerifiedSpeed;
    baseLimitSource = `Verified OSM maxspeed${
      liveScan?.verifiedSpeedLimitRoad ? ` (${liveScan.verifiedSpeedLimitRoad})` : ''
    }`;
    isBaseVerified = true;
  } else if (fsVerifiedSpeed !== null) {
    baseLimitKmh = fsVerifiedSpeed;
    baseLimitSource = 'Verified Firestore road data';
    isBaseVerified = true;
  } else if (fsAdvisorySpeed?.recommendedSpeedKmh != null) {
    baseLimitKmh = fsAdvisorySpeed.recommendedSpeedKmh;
    baseLimitSource = fsAdvisorySpeed.isDemo
      ? 'DEMO DATA · Advisory only'
      : 'Admin advisory · Not legal limit';
    isBaseVerified = false;
  }

  const adjustments: string[] = [];
  let recommendedKmh: number | null = baseLimitKmh;

  // Apply weather-based reductions ONLY when we have a real base limit or active hazard cap
  let weatherFactor = 1;
  if (weather) {
    if (weather.isFog || (weather.visibilityMeters !== null && weather.visibilityMeters < 500)) {
      weatherFactor = Math.min(weatherFactor, 0.65);
      adjustments.push('Dense fog / low visibility (−35%)');
    } else if (weather.visibilityMeters !== null && weather.visibilityMeters < 1000) {
      weatherFactor = Math.min(weatherFactor, 0.75);
      adjustments.push('Reduced visibility (−25%)');
    }
    if (weather.isHeavyRain || weather.isThunderstorm || (weather.rainfallMm ?? 0) >= 7.5) {
      weatherFactor = Math.min(weatherFactor, 0.75);
      adjustments.push('Heavy rain / slippery road (−25%)');
    } else if (weather.isRaining || (weather.rainfallMm ?? 0) >= 0.2) {
      weatherFactor = Math.min(weatherFactor, 0.85);
      adjustments.push('Wet road (−15%)');
    }
    if (weather.isStrongWind || (weather.windSpeedKmh ?? 0) >= 40) {
      weatherFactor = Math.min(weatherFactor, 0.85);
      adjustments.push('Strong crosswinds (−15%)');
    }
  }

  if (recommendedKmh !== null && weatherFactor < 1) {
    recommendedKmh = Math.max(15, Math.round((recommendedKmh * weatherFactor) / 5) * 5);
  }

  // Apply immediate ahead hazard advisory caps
  const hazardCapCandidates = immediateHazards.filter(
    (h) => h.isAhead && h.advisorySpeedCapKmh !== null && h.distanceKm <= 0.45
  );
  for (const hc of hazardCapCandidates) {
    const cap = hc.advisorySpeedCapKmh!;
    const adjustedCap =
      weatherFactor < 1 ? Math.max(15, Math.round((cap * weatherFactor) / 5) * 5) : cap;
    if (recommendedKmh === null || adjustedCap < recommendedKmh) {
      recommendedKmh = adjustedCap;
      adjustments.push(`${HAZARD_TYPE_META[hc.type].label} cap (${adjustedCap} km/h)`);
      if (baseLimitKmh === null) {
        baseLimitSource = `${hc.source} hazard advisory`;
      }
    }
  }

  const isExceeding =
    estimatedSpeedKmh !== null &&
    recommendedKmh !== null &&
    estimatedSpeedKmh > recommendedKmh + 2;
  const overspeedDeltaKmh =
    isExceeding && estimatedSpeedKmh !== null && recommendedKmh !== null
      ? Math.round(estimatedSpeedKmh - recommendedKmh)
      : 0;

  // Overall 4-tier + Unverified status (NEVER declare unverified road as Low/Safe!)
  let overallTier: OverallRiskTier = 'unverified';
  const hasCritical = immediateHazards.some((h) => h.severity === 'critical') || (isExceeding && overspeedDeltaKmh >= 20);
  const hasHigh =
    immediateHazards.some((h) => h.severity === 'high') ||
    weatherEval.weatherRiskLevel === 'high' ||
    isExceeding;
  const hasMedium =
    immediateHazards.some((h) => h.severity === 'medium') ||
    weatherEval.weatherRiskLevel === 'moderate';
  const hasLow =
    immediateHazards.some((h) => h.severity === 'low') ||
    weatherEval.weatherRiskLevel === 'caution';

  if (hasCritical) overallTier = 'critical';
  else if (hasHigh) overallTier = 'high';
  else if (hasMedium) overallTier = 'medium';
  else if (hasLow) overallTier = 'low';
  else if (isRoadVerified) overallTier = 'low';
  else overallTier = 'unverified';

  const verificationSummary = isRoadVerified
    ? `Live road scan verified (${liveScan?.roadSegmentCount ?? 0} OpenStreetMap road segments${
        liveScan?.nearestRoadName ? ` · on ${liveScan.nearestRoadName}` : ''
      }).${weather ? ` Live weather: ${weather.condition}.` : ' Weather data unavailable.'}`
    : liveScan?.status === 'unavailable'
    ? 'Live road scan unavailable — road is UNVERIFIED. Never assume an unverified road is safe.'
    : 'No live OpenStreetMap road geometry loaded yet for this location — road is UNVERIFIED.';

  // Advance voice warning selection
  let voiceAlert: RoadPredictionReport['voiceAlert'] = null;
  if (isExceeding && recommendedKmh !== null) {
    voiceAlert = {
      key: `dyn_speed_${recommendedKmh}`,
      urgency: overspeedDeltaKmh >= 20 ? 'critical' : 'high',
      message: `Slow down. Current speed ${estimatedSpeedKmh} kilometers per hour exceeds recommended ${recommendedKmh} kilometers per hour.`,
    };
  } else if (primaryHazard && primaryHazard.isAhead && primaryHazard.distanceKm <= 0.65) {
    const distWords =
      primaryHazard.distanceKm < 1
        ? `${Math.round(primaryHazard.distanceKm * 1000)} meters`
        : `${primaryHazard.distanceKm.toFixed(1)} kilometers`;
    const etaWords =
      primaryHazard.etaSeconds !== null && primaryHazard.etaSeconds >= 3 && primaryHazard.etaSeconds <= 180
        ? ` Estimated arrival in ${Math.round(primaryHazard.etaSeconds)} seconds.`
        : '';
    const speedWords =
      primaryHazard.advisorySpeedCapKmh !== null
        ? ` Slow down to ${primaryHazard.advisorySpeedCapKmh} kilometers per hour.`
        : ' Reduce speed and stay alert.';
    voiceAlert = {
      key: `haz_${primaryHazard.id}`,
      urgency: primaryHazard.severity,
      message: `${
        primaryHazard.severity === 'critical'
          ? 'Critical warning.'
          : primaryHazard.severity === 'high'
          ? 'Warning.'
          : 'Caution ahead.'
      } ${HAZARD_TYPE_META[primaryHazard.type].label} ${distWords} ${primaryHazard.relativeDir.toLowerCase()}.${etaWords}${speedWords}`,
    };
  } else if (weatherEval.weatherRiskLevel === 'high' && weatherEval.warnings.length > 0) {
    voiceAlert = {
      key: `wx_${weatherEval.warnings[0].type}`,
      urgency: 'high',
      message: `Weather warning. ${weatherEval.warnings[0].headline}`,
    };
  }

  return {
    overallTier,
    isRoadVerified,
    verificationSummary,
    nearestRoadName: liveScan?.nearestRoadName ?? null,
    activeHazards: enriched,
    upcomingHazards,
    primaryHazard,
    speedRecommendation: {
      baseLimitKmh,
      baseLimitSource,
      isBaseVerified,
      recommendedKmh,
      adjustments,
      isExceeding,
      overspeedDeltaKmh,
      isUnverifiedSpeed: !isBaseVerified && recommendedKmh === null,
    },
    countsByTier,
    voiceAlert,
  };
}

export interface ScoredLiveRoute {
  route: LiveRoadRoute;
  riskScore: number;
  riskTier: OverallRiskTier;
  matchedZoneHazards: Array<{ zone: RiskZone; distanceFromRouteKm: number }>;
  totalHazardCount: number;
  criticalCount: number;
  highCount: number;
  curveCount: number;
  mergeCount: number;
  isRecommended: boolean;
  avoidedHighRiskCount: number;
  googleMapsUrl: string;
}

export function scoreLiveRoadRoutes(
  routes: LiveRoadRoute[],
  zones: RiskZone[],
  weather: WeatherData | null,
  origin: RoutePoint,
  destination: RoutePoint
): ScoredLiveRoute[] {
  const scored: ScoredLiveRoute[] = routes.map((route) => {
    const matchedZoneHazards: Array<{ zone: RiskZone; distanceFromRouteKm: number }> = [];
    for (const zone of zones) {
      if (zone.severity === 'safe') continue;
      let minD = Infinity;
      for (let i = 0; i < route.path.length - 1; i += 1) {
        const d = distancePointToSegmentKm(zone, route.path[i], route.path[i + 1]);
        if (d < minD) minD = d;
      }
      if (minD <= 0.35) {
        matchedZoneHazards.push({ zone, distanceFromRouteKm: minD });
      }
    }

    let riskScore = 0;
    let criticalCount = 0;
    let highCount = 0;

    for (const m of matchedZoneHazards) {
      const baseSev: PredictedSeverity =
        m.zone.severity === 'high' ? 'high' : m.zone.severity === 'moderate' ? 'medium' : 'low';
      const esc = escalateSeverityForWeather(
        baseSev,
        m.zone.category === 'dangerous_curve' ? 'sharp_curve' : 'road_risk_zone',
        weather
      );
      riskScore += SEVERITY_WEIGHT[esc];
      if (esc === 'critical') criticalCount += 1;
      else if (esc === 'high') highCount += 1;
    }

    for (const c of route.curves) {
      const esc = escalateSeverityForWeather(c.severity, c.kind, weather);
      riskScore += SEVERITY_WEIGHT[esc];
      if (esc === 'critical') criticalCount += 1;
      else if (esc === 'high') highCount += 1;
    }

    for (const mh of route.mergeHazards) {
      const esc = escalateSeverityForWeather(mh.severity, mh.type, weather);
      riskScore += SEVERITY_WEIGHT[esc];
      if (esc === 'critical') criticalCount += 1;
      else if (esc === 'high') highCount += 1;
    }

    const totalHazardCount =
      matchedZoneHazards.length + route.curves.length + route.mergeHazards.length;

    const riskTier: OverallRiskTier =
      criticalCount > 0 || riskScore >= 30
        ? 'critical'
        : highCount > 0 || riskScore >= 14
        ? 'high'
        : riskScore >= 5
        ? 'medium'
        : route.path.length >= 2
        ? 'low'
        : 'unverified';

    const params = new URLSearchParams({
      api: '1',
      origin: `${origin.lat.toFixed(6)},${origin.lng.toFixed(6)}`,
      destination: `${destination.lat.toFixed(6)},${destination.lng.toFixed(6)}`,
      travelmode: 'driving',
    });
    if (route.path.length >= 4 && route.routeIndex > 0) {
      const mid = route.path[Math.floor(route.path.length / 2)];
      params.set('waypoints', `${mid.lat.toFixed(6)},${mid.lng.toFixed(6)}`);
    }

    return {
      route,
      riskScore,
      riskTier,
      matchedZoneHazards,
      totalHazardCount,
      criticalCount,
      highCount,
      curveCount: route.curves.length,
      mergeCount: route.mergeHazards.length,
      isRecommended: false,
      avoidedHighRiskCount: 0,
      googleMapsUrl: `https://www.google.com/maps/dir/?${params.toString()}`,
    };
  });

  if (scored.length === 0) return scored;

  const primary = scored[0];
  let best = primary;
  for (const s of scored) {
    if (
      s.riskScore < best.riskScore ||
      (s.riskScore === best.riskScore && s.route.distanceKm < best.route.distanceKm)
    ) {
      best = s;
    }
  }
  best.isRecommended = true;
  best.avoidedHighRiskCount = Math.max(
    0,
    primary.criticalCount + primary.highCount - (best.criticalCount + best.highCount)
  );
  return scored;
}

export function formatHazardSummaryLine(h: PredictedHazard): string {
  const eta = formatEta(h.etaSeconds);
  return `${formatDistance(h.distanceKm)} · ${h.relativeDir} (${h.compass}) · ${eta}`;
}

export interface RouteHazardItem {
  id: string;
  type: PredictedHazardType;
  title: string;
  severity: PredictedSeverity;
  distanceAlongRouteKm: number;
  source: string;
  isDemo: boolean;
  detail: string;
  lat: number;
  lng: number;
}

export interface RouteSafetyChecklist {
  accidentProneCount: number;
  curveCount: number;
  sensitiveZoneCount: number;
  narrowRoadCount: number;
  poorlyLitCount: number;
  lightingDataNote: string;
  mergeExitCount: number;
  weatherHazardLabel: string | null;
  hazardsAlongRoute: RouteHazardItem[];
}

export function buildRouteHazardBreakdown(
  scoredRoute: ScoredLiveRoute,
  liveScan: RoadScanResponse | null,
  weather: WeatherData | null
): RouteSafetyChecklist {
  const path = scoredRoute.route.path;
  const cumKm: number[] = [0];
  for (let i = 1; i < path.length; i += 1) {
    cumKm.push(
      cumKm[i - 1] + distanceKm(path[i - 1].lat, path[i - 1].lng, path[i].lat, path[i].lng)
    );
  }

  const distAlong = (lat: number, lng: number): number => {
    let bestIdx = 0;
    let bestD = Infinity;
    for (let i = 0; i < path.length; i += 1) {
      const d = distanceKm(lat, lng, path[i].lat, path[i].lng);
      if (d < bestD) {
        bestD = d;
        bestIdx = i;
      }
    }
    return Number((cumKm[bestIdx] ?? 0).toFixed(2));
  };

  const items: RouteHazardItem[] = [];
  const seen = new Set<string>();
  const addItem = (item: RouteHazardItem, key: string) => {
    if (seen.has(key)) return;
    seen.add(key);
    items.push(item);
  };

  // 1. Firestore recorded risk zones near route
  for (const m of scoredRoute.matchedZoneHazards) {
    const mapped = mapFirestoreZoneToHazard(m.zone);
    const sev = escalateSeverityForWeather(mapped.severity, mapped.type, weather);
    addItem(
      {
        id: mapped.id,
        type: mapped.type,
        title: mapped.title,
        severity: sev,
        distanceAlongRouteKm: distAlong(m.zone.lat, m.zone.lng),
        source: mapped.source,
        isDemo: mapped.isDemo,
        detail: mapped.detail,
        lat: m.zone.lat,
        lng: m.zone.lng,
      },
      `${mapped.type}_${m.zone.lat.toFixed(4)}_${m.zone.lng.toFixed(4)}`
    );
  }

  // 2. Live OSM Overpass hazards within 250 m of route (schools, hospitals, narrow, unlit, rough surface)
  if (liveScan?.available) {
    for (const h of liveScan.hazards) {
      let minD = Infinity;
      for (let i = 0; i < path.length - 1; i += 1) {
        const d = distancePointToSegmentKm(h, path[i], path[i + 1]);
        if (d < minD) minD = d;
      }
      if (minD <= 0.25) {
        const sev = escalateSeverityForWeather(h.severity, h.type, weather);
        addItem(
          {
            id: h.id,
            type: h.type,
            title: h.title,
            severity: sev,
            distanceAlongRouteKm: distAlong(h.lat, h.lng),
            source: h.source,
            isDemo: h.isDemo,
            detail: h.detail,
            lat: h.lat,
            lng: h.lng,
          },
          `${h.type}_${h.lat.toFixed(4)}_${h.lng.toFixed(4)}`
        );
      }
    }
  }

  // 3. OSRM live geometry curves
  for (const c of scoredRoute.route.curves) {
    const sev = escalateSeverityForWeather(c.severity, c.kind, weather);
    addItem(
      {
        id: c.id,
        type: c.kind,
        title: c.title,
        severity: sev,
        distanceAlongRouteKm:
          typeof c.distanceAlongRouteKm === 'number'
            ? c.distanceAlongRouteKm
            : distAlong(c.lat, c.lng),
        source: 'OSRM Geometry (Live)',
        isDemo: false,
        detail: `${c.turnAngleDeg}° turn (est. ${c.estimatedRadiusM} m radius)`,
        lat: c.lat,
        lng: c.lng,
      },
      `${c.kind}_${c.lat.toFixed(4)}_${c.lng.toFixed(4)}`
    );
  }

  // 4. OSRM highway entry/exit/merge maneuvers
  for (const mh of scoredRoute.route.mergeHazards) {
    const sev = escalateSeverityForWeather(mh.severity, mh.type, weather);
    addItem(
      {
        id: mh.id,
        type: mh.type,
        title: mh.title,
        severity: sev,
        distanceAlongRouteKm:
          typeof mh.distanceAlongRouteKm === 'number'
            ? mh.distanceAlongRouteKm
            : distAlong(mh.lat, mh.lng),
        source: mh.source,
        isDemo: false,
        detail: mh.detail,
        lat: mh.lat,
        lng: mh.lng,
      },
      `${mh.type}_${mh.lat.toFixed(4)}_${mh.lng.toFixed(4)}`
    );
  }

  items.sort((a, b) => a.distanceAlongRouteKm - b.distanceAlongRouteKm);

  const weatherEval = evaluateWeatherSafety(weather);
  const poorlyLitCount = items.filter((i) => i.type === 'poorly_lit').length;

  return {
    accidentProneCount: items.filter(
      (i) => i.type === 'accident_prone' || i.type === 'road_risk_zone'
    ).length,
    curveCount: items.filter(
      (i) => i.type === 'sharp_curve' || i.type === 'dangerous_bend'
    ).length,
    sensitiveZoneCount: items.filter(
      (i) =>
        i.type === 'school_zone' ||
        i.type === 'hospital_zone' ||
        i.type === 'pedestrian_crossing'
    ).length,
    narrowRoadCount: items.filter(
      (i) => i.type === 'narrow_road' || i.type === 'poor_road_surface'
    ).length,
    poorlyLitCount,
    lightingDataNote:
      poorlyLitCount > 0
        ? `${poorlyLitCount} segment(s) explicitly tagged unlit (lit=no) in OpenStreetMap.`
        : 'No unlit segments tagged in scanned area (many OSM roads lack lighting tags — verify visually at night).',
    mergeExitCount: items.filter(
      (i) => i.type === 'highway_merge' || i.type === 'highway_exit'
    ).length,
    weatherHazardLabel:
      weatherEval.warnings.length > 0 ? weatherEval.warnings[0].headline : null,
    hazardsAlongRoute: items,
  };
}

