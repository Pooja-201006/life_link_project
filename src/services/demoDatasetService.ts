import { seedDemoHazardsAndWeather } from './adminAnalyticsService';
import { seedDemoAmbulances, seedSampleHospitals } from './ambulanceHospitalService';
import type { SeverityRequestPayload } from './crashSeverityService';
import { seedPrototypeTestVolunteers } from './rescueMeshService';
import { seedDemoRiskZones } from './riskZoneService';

export const DEFAULT_DEMO_ANCHOR = {
  lat: 11.02141,
  lng: 76.93518,
};

export interface DemoDatasetSeedSummary {
  riskZonesAdded: number;
  hazardsAdded: number;
  weatherAdded: number;
  ambulancesSeeded: number;
  hospitalsSeeded: number;
  volunteersSeeded: number;
  anchor: { lat: number; lng: number };
}

/**
 * Admin-only unified seeder that populates every LIFE LINK module with
 * explicitly labeled synthetic DEMO DATA records anchored near the user's
 * current GPS coordinates (or DEFAULT_DEMO_ANCHOR when GPS is unavailable).
 */
export async function seedAllDemoDatasets(
  adminUid: string,
  anchor?: { lat: number; lng: number } | null
): Promise<DemoDatasetSeedSummary> {
  const safeAnchor =
    anchor && Number.isFinite(anchor.lat) && Number.isFinite(anchor.lng)
      ? { lat: anchor.lat, lng: anchor.lng }
      : DEFAULT_DEMO_ANCHOR;

  const [riskZonesAdded, hazardWeather, ambulancesSeeded, hospitalsSeeded, volunteersSeeded] =
    await Promise.all([
      seedDemoRiskZones(adminUid, safeAnchor),
      seedDemoHazardsAndWeather(adminUid, safeAnchor),
      seedDemoAmbulances(adminUid, safeAnchor.lat, safeAnchor.lng),
      seedSampleHospitals(adminUid, safeAnchor.lat, safeAnchor.lng),
      seedPrototypeTestVolunteers(safeAnchor.lat, safeAnchor.lng),
    ]);

  return {
    riskZonesAdded,
    hazardsAdded: hazardWeather.hazardsAdded,
    weatherAdded: hazardWeather.weatherAdded,
    ambulancesSeeded,
    hospitalsSeeded,
    volunteersSeeded,
    anchor: safeAnchor,
  };
}

export interface DemoCrashScenario {
  id: 'minor' | 'moderate' | 'severe';
  label: string;
  description: string;
  payload: SeverityRequestPayload;
}

/**
 * Synthetic telemetry samples strictly for testing the AI Crash Severity model.
 * Never triggers emergency alerts, SMS, voice calls, or ambulance dispatch.
 */
export const DEMO_CRASH_SCENARIOS: DemoCrashScenario[] = [
  {
    id: 'minor',
    label: 'Minor · Low-Speed Bump',
    description: 'Parking-lot contact with mild deceleration and no rollover rotation.',
    payload: {
      peakAccelMs2: 12.6,
      avgAccelMs2: 6.4,
      jerkMs3: 42.0,
      peakGyroDegPerSec: 28.0,
      angularEnergy: 14.5,
      durationMs: 650,
      signalsTriggered: ['low_accel_bump'],
      audio: null,
    },
  },
  {
    id: 'moderate',
    label: 'Moderate · Side Impact',
    description: 'City intersection impact with noticeable lateral jerk and rotation.',
    payload: {
      peakAccelMs2: 27.4,
      avgAccelMs2: 14.2,
      jerkMs3: 185.0,
      peakGyroDegPerSec: 118.5,
      angularEnergy: 74.0,
      durationMs: 1150,
      signalsTriggered: ['high_accel_spike', 'rapid_deceleration'],
      audio: null,
    },
  },
  {
    id: 'severe',
    label: 'Severe · High-Energy Rollover',
    description: 'High-G crash with sharp jerk, rollover rotation, and acoustic cues.',
    payload: {
      peakAccelMs2: 44.8,
      avgAccelMs2: 26.5,
      jerkMs3: 490.0,
      peakGyroDegPerSec: 312.0,
      angularEnergy: 285.0,
      durationMs: 2100,
      signalsTriggered: [
        'extreme_accel_spike',
        'rapid_deceleration',
        'rollover_rotation',
        'possible_impact_sound',
        'possible_glass_break_sound',
      ],
      audio: {
        rms: 0.68,
        peakAmplitude: 0.96,
        zcr: 0.42,
        spectralCentroidHz: 3450,
        highFreqRatio: 0.61,
        spectralFlatness: 0.54,
        mfcc: [-18.2, 12.4, -7.1, 9.8, -5.2, 4.3, -3.1, 2.7, -1.9, 1.4, -0.8, 0.9, -0.5],
        possibleImpactSound: true,
        possibleGlassBreak: true,
        capturedAtMs: Date.now(),
      },
    },
  },
];
