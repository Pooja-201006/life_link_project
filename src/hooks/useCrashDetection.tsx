import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { createEmergencyEvent } from '../services/emergencyService';
import {
  fetchMlServiceStatus,
  requestCrashSeverityEstimate,
  type MlServiceStatus,
  type SeverityAnalysisResult,
} from '../services/crashSeverityService';
import {
  cancelEmergencyCalls,
  DEFAULT_EMERGENCY_VOICE_MESSAGE,
  fetchEmergencyCallStatus,
  fetchEmergencyDispatchStatus,
  formatEmergencySms,
  requestAmbulanceDispatch,
  requestEmergencyVoiceCall,
  sendEmergencySms,
  type EmergencyCallRecord,
  type EmergencyDispatchStatus,
} from '../services/emergencyDispatchService';
import { formatUserFacingError } from '../services/firebase';
import { listEmergencyContacts } from '../services/profileService';
import {
  createRescueMeshDispatch,
  getSavedDispatchRadiusKm,
} from '../services/rescueMeshService';
import type {
  CrashDetectionConfig,
  CrashDetectionEvent,
  EmergencyContact,
  SensorConfidence,
} from '../types/models';
import { createEmergencyAlarm } from '../utils/alarmAudio';
import { useAudioMonitor } from './useAudioMonitor';
import { useAuth } from './useAuth';
import { useJourney } from './useJourney';

export type MotionPermissionState =
  | 'unknown'
  | 'prompt'
  | 'granted'
  | 'denied'
  | 'unsupported';

export type CrashAlertPhase = 'idle' | 'warning' | 'incident_recorded';

export interface LiveSensorTelemetry {
  accelMs2: number | null;
  gyroDegPerSec: number | null;
  hasAccelerometer: boolean;
  hasGyroscope: boolean;
  sampleCount: number;
  lastSampleAt: number | null;
}

export interface IncidentNotificationSummary {
  savedToFirestore: boolean;
  firestoreEventId: string | null;
  firestoreError: string | null;
  browserNotificationSent: boolean;
  contactsCount: number;
  contacts: EmergencyContact[];
  smsWorkflowNote: string;
}

interface CrashDetectionContextValue {
  config: CrashDetectionConfig;
  updateConfig: (patch: Partial<CrashDetectionConfig>) => void;
  permissionState: MotionPermissionState;
  monitoringActive: boolean;
  sensorError: string | null;
  telemetry: LiveSensorTelemetry;
  requestPermissionAndEnable: () => Promise<boolean>;
  disableMonitoring: () => void;

  alertPhase: CrashAlertPhase;
  secondsLeft: number;
  activeEvent: CrashDetectionEvent | null;
  alarmMuted: boolean;
  toggleMuteAlarm: () => void;
  incidentBusy: boolean;
  notificationSummary: IncidentNotificationSummary | null;

  mlStatus: MlServiceStatus;
  dispatchStatus: EmergencyDispatchStatus;
  latestSeverityAnalysis: SeverityAnalysisResult | null;
  callStatuses: EmergencyCallRecord[];
  activeCallIncidentId: string | null;
  refreshMlStatus: () => Promise<void>;

  triggerTestCrash: () => void;
  cancelFalseAlarm: () => void;
  confirmNeedHelp: () => Promise<void>;
  dismissIncidentScreen: () => void;
}

const STORAGE_KEY = 'lifelink_crash_detection_config_v1';

const DEFAULT_CONFIG: CrashDetectionConfig = {
  enabled: false,
  accelThresholdMs2: 28,
  gyroThresholdDegPerSec: 180,
  countdownSeconds: 15,
  alarmSoundEnabled: true,
  requireMultipleSignals: true,
  autoCallConsent: false,
  autoCallMaxRetries: 1,
  autoCallVoicemailEnabled: true,
};

const COOLDOWN_AFTER_CANCEL_MS = 15_000;
const CONFIRMATION_WINDOW_MS = 1_500;

function loadSavedConfig(): CrashDetectionConfig {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_CONFIG;
    const parsed = JSON.parse(raw) as Partial<CrashDetectionConfig>;
    return {
      enabled: Boolean(parsed.enabled),
      accelThresholdMs2: clampNumber(parsed.accelThresholdMs2, 15, 60, DEFAULT_CONFIG.accelThresholdMs2),
      gyroThresholdDegPerSec: clampNumber(
        parsed.gyroThresholdDegPerSec,
        80,
        500,
        DEFAULT_CONFIG.gyroThresholdDegPerSec
      ),
      countdownSeconds: Math.round(
        clampNumber(parsed.countdownSeconds, 5, 45, DEFAULT_CONFIG.countdownSeconds)
      ),
      alarmSoundEnabled:
        typeof parsed.alarmSoundEnabled === 'boolean'
          ? parsed.alarmSoundEnabled
          : DEFAULT_CONFIG.alarmSoundEnabled,
      requireMultipleSignals:
        typeof parsed.requireMultipleSignals === 'boolean'
          ? parsed.requireMultipleSignals
          : DEFAULT_CONFIG.requireMultipleSignals,
      autoCallConsent: parsed.autoCallConsent === true,
      autoCallMaxRetries: Math.round(
        clampNumber(parsed.autoCallMaxRetries, 0, 3, DEFAULT_CONFIG.autoCallMaxRetries ?? 1)
      ),
      autoCallVoicemailEnabled:
        typeof parsed.autoCallVoicemailEnabled === 'boolean'
          ? parsed.autoCallVoicemailEnabled
          : DEFAULT_CONFIG.autoCallVoicemailEnabled,
    };
  } catch {
    return DEFAULT_CONFIG;
  }
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

interface DeviceMotionEventConstructorWithPermission {
  requestPermission?: () => Promise<'granted' | 'denied'>;
}

const CrashDetectionContext = createContext<CrashDetectionContextValue | undefined>(undefined);

export const CrashDetectionProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { user, profile, isEmailVerified } = useAuth();
  const journey = useJourney();
  const audioMonitor = useAudioMonitor();

  const [config, setConfig] = useState<CrashDetectionConfig>(() => loadSavedConfig());
  const [permissionState, setPermissionState] = useState<MotionPermissionState>(() => {
    if (typeof window === 'undefined' || !('DeviceMotionEvent' in window)) return 'unsupported';
    const dme = window.DeviceMotionEvent as unknown as DeviceMotionEventConstructorWithPermission;
    if (typeof dme?.requestPermission === 'function') return 'prompt';
    return 'unknown';
  });
  const [sensorError, setSensorError] = useState<string | null>(null);
  const [telemetry, setTelemetry] = useState<LiveSensorTelemetry>({
    accelMs2: null,
    gyroDegPerSec: null,
    hasAccelerometer: false,
    hasGyroscope: false,
    sampleCount: 0,
    lastSampleAt: null,
  });

  const [alertPhase, setAlertPhase] = useState<CrashAlertPhase>('idle');
  const [secondsLeft, setSecondsLeft] = useState<number>(config.countdownSeconds);
  const [activeEvent, setActiveEvent] = useState<CrashDetectionEvent | null>(null);
  const [alarmMuted, setAlarmMuted] = useState(false);
  const [incidentBusy, setIncidentBusy] = useState(false);
  const [notificationSummary, setNotificationSummary] =
    useState<IncidentNotificationSummary | null>(null);
  const [callStatuses, setCallStatuses] = useState<EmergencyCallRecord[]>([]);
  const [activeCallIncidentId, setActiveCallIncidentId] = useState<string | null>(null);
  const [mlStatus, setMlStatus] = useState<MlServiceStatus>({
    available: false,
    status: 'model_not_connected',
    modelVersion: null,
    message: 'AI model not connected',
  });
  const [dispatchStatus, setDispatchStatus] = useState<EmergencyDispatchStatus>({
    smsConfigured: false,
    voiceCallConfigured: false,
    smsProvider: null,
    ambulanceDispatchConfigured: false,
    message: 'Checking SMS, voice call, and ambulance dispatch status...',
  });
  const [latestSeverityAnalysis, setLatestSeverityAnalysis] =
    useState<SeverityAnalysisResult | null>(null);

  const alarmRef = useRef<ReturnType<typeof createEmergencyAlarm> | null>(null);
  const countdownTimerRef = useRef<number | null>(null);
  const cooldownUntilRef = useRef<number>(0);

  const refreshMlStatus = useCallback(async () => {
    const [status, dispatch] = await Promise.all([
      fetchMlServiceStatus(),
      fetchEmergencyDispatchStatus(),
    ]);
    setMlStatus(status);
    setDispatchStatus(dispatch);
  }, []);

  useEffect(() => {
    void refreshMlStatus();
  }, [refreshMlStatus]);

  // Sensor filtering & multi-signal sliding window refs
  const gravityRef = useRef({ x: 0, y: 0, z: 9.81 });
  const prevAccelMagRef = useRef<number>(0);
  const prevSampleTsRef = useRef<number>(0);
  const windowPeaksRef = useRef<{
    accelPeak: number;
    accelTs: number;
    gyroPeak: number;
    gyroTs: number;
    jerkPeak: number;
    jerkTs: number;
    elevatedHits: number;
    lastHitTs: number;
  }>({
    accelPeak: 0,
    accelTs: 0,
    gyroPeak: 0,
    gyroTs: 0,
    jerkPeak: 0,
    jerkTs: 0,
    elevatedHits: 0,
    lastHitTs: 0,
  });
  const speedHistoryRef = useRef<{ speedKmh: number; ts: number }[]>([]);
  const lastTelemetryFlushRef = useRef<number>(0);
  const latestPositionRef = useRef(journey.position);
  const alertPhaseRef = useRef<CrashAlertPhase>(alertPhase);
  const activeEventRef = useRef<CrashDetectionEvent | null>(activeEvent);
  const configRef = useRef<CrashDetectionConfig>(config);
  const severityRef = useRef<SeverityAnalysisResult | null>(latestSeverityAnalysis);
  const finalizeIncidentRef = useRef<(() => Promise<void>) | null>(null);

  useEffect(() => {
    severityRef.current = latestSeverityAnalysis;
  }, [latestSeverityAnalysis]);

  useEffect(() => {
    latestPositionRef.current = journey.position;
  }, [journey.position]);

  useEffect(() => {
    alertPhaseRef.current = alertPhase;
  }, [alertPhase]);

  useEffect(() => {
    activeEventRef.current = activeEvent;
  }, [activeEvent]);

  useEffect(() => {
    configRef.current = config;
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
    } catch {
      // Ignore storage quota errors
    }
  }, [config]);

  // Track recent GPS speed samples for optional multi-signal sudden deceleration corroboration
  useEffect(() => {
    if (journey.estimatedSpeedKmh === null) return;
    const now = Date.now();
    const history = speedHistoryRef.current;
    history.push({ speedKmh: journey.estimatedSpeedKmh, ts: now });
    speedHistoryRef.current = history.filter((item) => now - item.ts <= 6000);
  }, [journey.estimatedSpeedKmh]);

  const stopAlarm = useCallback(() => {
    if (alarmRef.current) {
      alarmRef.current.stop();
    }
  }, []);

  const startAlarm = useCallback(() => {
    if (!configRef.current.alarmSoundEnabled) return;
    if (!alarmRef.current) {
      alarmRef.current = createEmergencyAlarm();
    }
    alarmRef.current.start();
    setAlarmMuted(false);
  }, []);

  const clearCountdownTimer = useCallback(() => {
    if (countdownTimerRef.current !== null) {
      window.clearInterval(countdownTimerRef.current);
      countdownTimerRef.current = null;
    }
  }, []);

  const updateConfig = useCallback((patch: Partial<CrashDetectionConfig>) => {
    setConfig((prev) => {
      const next: CrashDetectionConfig = {
        ...prev,
        ...patch,
        accelThresholdMs2: clampNumber(
          patch.accelThresholdMs2 ?? prev.accelThresholdMs2,
          15,
          60,
          DEFAULT_CONFIG.accelThresholdMs2
        ),
        gyroThresholdDegPerSec: clampNumber(
          patch.gyroThresholdDegPerSec ?? prev.gyroThresholdDegPerSec,
          80,
          500,
          DEFAULT_CONFIG.gyroThresholdDegPerSec
        ),
        countdownSeconds: Math.round(
          clampNumber(
            patch.countdownSeconds ?? prev.countdownSeconds,
            5,
            45,
            DEFAULT_CONFIG.countdownSeconds
          )
        ),
      };
      return next;
    });
  }, []);

  const triggerWarning = useCallback(
    (
      event: CrashDetectionEvent,
      motionFeatures?: {
        avgAccelMs2: number;
        jerkMs3: number;
        angularEnergy: number;
        durationMs: number;
      }
    ) => {
      if (alertPhaseRef.current !== 'idle') return;
      const audioSnap = audioMonitor.getRecentPeakFeatures();
      const enrichedSignals = [...event.signalsTriggered];
      if (audioSnap?.possibleImpactSound && !enrichedSignals.includes('possible_impact_sound')) {
        enrichedSignals.push('possible_impact_sound');
      }
      if (audioSnap?.possibleGlassBreak && !enrichedSignals.includes('possible_glass_break_sound')) {
        enrichedSignals.push('possible_glass_break_sound');
      }

      const enrichedEvent: CrashDetectionEvent = {
        ...event,
        signalsTriggered: enrichedSignals,
      };

      setActiveEvent(enrichedEvent);
      setNotificationSummary(null);
      setSecondsLeft(configRef.current.countdownSeconds);
      setAlertPhase('warning');
      startAlarm();

      setLatestSeverityAnalysis({
        available: false,
        status: 'analyzing',
        severity: null,
        confidence: null,
        detectedSignals: enrichedSignals,
        analyzedAt: new Date().toISOString(),
        modelVersion: null,
        message: 'Running AI severity estimation...',
      });

      void requestCrashSeverityEstimate({
        peakAccelMs2: event.peakAccelMs2,
        avgAccelMs2: motionFeatures?.avgAccelMs2 ?? event.peakAccelMs2 * 0.55,
        jerkMs3: motionFeatures?.jerkMs3 ?? event.peakAccelMs2 * 3.5,
        peakGyroDegPerSec: event.peakGyroDegPerSec,
        angularEnergy: motionFeatures?.angularEnergy ?? event.peakGyroDegPerSec * 0.6,
        durationMs: motionFeatures?.durationMs ?? 1200,
        signalsTriggered: enrichedSignals,
        audio: audioSnap,
      }).then((result) => {
        setLatestSeverityAnalysis(result);
        setMlStatus((prev) => ({
          available: result.available,
          status: result.available ? 'ready' : 'model_not_connected',
          modelVersion: result.modelVersion ?? prev.modelVersion,
          message: result.available
            ? result.modelVersion === 'gemini-helium'
              ? 'Gemini AI crash severity model connected.'
              : 'Trained Python ML model connected.'
            : result.message || 'AI model not connected',
        }));
      });
    },
    [startAlarm, audioMonitor]
  );

  const finalizeIncident = useCallback(async () => {
    const evt = activeEventRef.current;
    if (!evt) return;
    clearCountdownTimer();
    setAlertPhase('incident_recorded');
    setIncidentBusy(true);

    const latestPos = latestPositionRef.current;
    const coords = latestPos
      ? { lat: latestPos.lat, lng: latestPos.lng }
      : evt.gpsLat !== null && evt.gpsLng !== null
      ? { lat: evt.gpsLat, lng: evt.gpsLng }
      : null;

    const updatedEvent: CrashDetectionEvent = {
      ...evt,
      gpsLat: coords?.lat ?? null,
      gpsLng: coords?.lng ?? null,
    };
    setActiveEvent(updatedEvent);

    let savedToFirestore = false;
    let firestoreEventId: string | null = null;
    let firestoreError: string | null = null;
    let contacts: EmergencyContact[] = [];

    if (user && isEmailVerified) {
      const accelG = (evt.peakAccelMs2 / 9.81).toFixed(1);
      const signalsText = evt.signalsTriggered.join(', ') || 'impact';
      const sev = severityRef.current;
      const aiNote =
        sev && sev.available && sev.severity && sev.confidence !== null
          ? `AI est: ${sev.severity} (${Math.round(sev.confidence * 100)}%, exp).`
          : 'AI severity: AI model not connected.';
      const notePrefix = evt.isTest
        ? 'TEST SIMULATION — Demo'
        : 'Possible accident detected';
      const notes = `${notePrefix} (not medical diagnosis). Peak ${evt.peakAccelMs2.toFixed(
        1
      )} m/s² (${accelG} g), ${Math.round(evt.peakGyroDegPerSec)} °/s. ${aiNote} Signals: ${signalsText}.`;

      try {
        const created = await createEmergencyEvent(user.uid, 'active', coords, notes, {
          triggerSource: evt.isTest ? 'test_crash_detection' : 'crash_detection',
          isTestEvent: evt.isTest,
          peakAccelMs2: evt.peakAccelMs2,
          peakGyroDegPerSec: evt.peakGyroDegPerSec,
          signalsTriggered: signalsText,
          sensorConfidence: evt.sensorConfidence,
        });
        savedToFirestore = true;
        firestoreEventId = created.id;
      } catch (err) {
        firestoreError = formatUserFacingError(err);
      }

      try {
        contacts = await listEmergencyContacts(user.uid);
      } catch {
        contacts = [];
      }
    } else {
      firestoreError = 'Sign in with a verified email to persist emergency incidents to Firestore.';
    }

    // Trigger configured browser notification workflow where supported & permitted.
    // Android Chrome throws TypeError on `new Notification()` when a Service Worker is active,
    // so prefer ServiceWorkerRegistration.showNotification() first.
    let browserNotificationSent = false;
    if (
      typeof Notification !== 'undefined' &&
      Notification.permission === 'granted' &&
      (profile?.fcmEnabled || !evt.isTest)
    ) {
      const notifTitle = evt.isTest
        ? 'LIFE LINK — TEST Crash Alert Simulation'
        : 'LIFE LINK — Possible Accident Alert';
      const notifOptions: NotificationOptions = {
        body: coords
          ? `Emergency incident recorded near ${coords.lat.toFixed(4)}, ${coords.lng.toFixed(4)}.`
          : 'Emergency incident recorded. Open LIFE LINK for contact quick-dial.',
        tag: 'lifelink-crash-alert',
        icon: '/pwa-192x192.png',
        badge: '/pwa-192x192.png',
      };
      try {
        if ('serviceWorker' in navigator) {
          const reg = await navigator.serviceWorker.getRegistration();
          if (reg && typeof reg.showNotification === 'function') {
            await reg.showNotification(notifTitle, notifOptions);
            browserNotificationSent = true;
          }
        }
        if (!browserNotificationSent) {
          new Notification(notifTitle, notifOptions);
          browserNotificationSent = true;
        }
      } catch {
        browserNotificationSent = false;
      }
    }

    let rescueMeshNote =
      'RescueMesh volunteer dispatch skipped (requires verified account and GPS coordinates).';
    if (user && isEmailVerified && coords) {
      try {
        const radiusKm = getSavedDispatchRadiusKm();
        const dispatch = await createRescueMeshDispatch({
          ownerId: user.uid,
          lat: coords.lat,
          lng: coords.lng,
          radiusKm,
          isTestEvent: evt.isTest,
          triggerSource: evt.isTest ? 'test_crash_detection' : 'crash_detection',
          emergencyEventId: firestoreEventId,
        });
        rescueMeshNote = `RescueMesh notified ${dispatch.matchedCount} verified available volunteer(s) within ${radiusKm} km (zero medical info shared).`;
      } catch {
        rescueMeshNote =
          'RescueMesh volunteer alert could not be dispatched automatically. Open Rescue Tracking to retry.';
      }
    }

    let smsNote = 'SMS skipped safely for test simulation events.';
    let voiceNote = 'Automated voice calls skipped safely for test simulation events.';
    let ambulanceNote = 'Ambulance dispatch skipped safely for test simulation events.';

    if (!evt.isTest && user && isEmailVerified) {
      const driverName = profile?.name?.trim() || user.displayName || 'LIFE LINK driver';
      const incidentId = firestoreEventId || `crash_${Date.now()}`;
      const smsMsg = formatEmergencySms({
        victimName: driverName,
        alertDetails: 'Severe vehicle accident detected by LIFE LINK sensors.',
        lat: coords?.lat ?? null,
        lng: coords?.lng ?? null,
        detectedAtIso: evt.detectedAtIso,
        callbackPhone: profile?.phone,
      });
      const recipients = contacts.map((c) => c.phone);

      const [smsRes, voiceRes, ambRes] = await Promise.all([
        sendEmergencySms({
          incidentId,
          recipients,
          message: smsMsg,
          victimName: driverName,
          lat: coords?.lat ?? null,
          lng: coords?.lng ?? null,
          detectedAt: evt.detectedAtIso,
          callbackPhone: profile?.phone,
          isTestEvent: false,
        }),
        requestEmergencyVoiceCall({
          incidentId,
          recipients,
          message: DEFAULT_EMERGENCY_VOICE_MESSAGE,
          triggerSource: 'crash_detection',
          autoCallConsent: configRef.current.autoCallConsent === true,
          maxRetries: configRef.current.autoCallMaxRetries ?? 1,
          voicemailEnabled: configRef.current.autoCallVoicemailEnabled !== false,
          isTestEvent: false,
        }),
        requestAmbulanceDispatch({
          incidentId,
          lat: coords?.lat ?? null,
          lng: coords?.lng ?? null,
          triggerSource: 'crash_detection',
          callbackPhone: profile?.phone,
          severityNote:
            severityRef.current && severityRef.current.available && severityRef.current.severity
              ? `AI est: ${severityRef.current.severity}`
              : undefined,
          isTestEvent: false,
        }),
      ]);
      smsNote = smsRes.message;
      voiceNote = voiceRes.message;
      ambulanceNote = ambRes.message;
      if (voiceRes.calls.length > 0) {
        setCallStatuses(voiceRes.calls);
        setActiveCallIncidentId(voiceRes.incidentId || incidentId);
      }
    }

    setNotificationSummary({
      savedToFirestore,
      firestoreEventId,
      firestoreError,
      browserNotificationSent,
      contactsCount: contacts.length,
      contacts,
      smsWorkflowNote: `${rescueMeshNote} ${smsNote} ${voiceNote} ${ambulanceNote}`,
    });
    setIncidentBusy(false);
  }, [clearCountdownTimer, user, isEmailVerified, profile?.fcmEnabled, profile?.phone, profile?.name]);

  useEffect(() => {
    finalizeIncidentRef.current = finalizeIncident;
  }, [finalizeIncident]);

  const warningFinalizedRef = useRef(false);

  // Countdown loop during warning screen
  useEffect(() => {
    if (alertPhase !== 'warning') {
      clearCountdownTimer();
      warningFinalizedRef.current = false;
      return;
    }
    clearCountdownTimer();
    countdownTimerRef.current = window.setInterval(() => {
      setSecondsLeft((prev) => {
        if (prev <= 1) {
          clearCountdownTimer();
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return clearCountdownTimer;
  }, [alertPhase, clearCountdownTimer]);

  useEffect(() => {
    if (alertPhase === 'warning' && secondsLeft === 0 && !warningFinalizedRef.current) {
      warningFinalizedRef.current = true;
      if (finalizeIncidentRef.current) {
        void finalizeIncidentRef.current();
      }
    }
  }, [alertPhase, secondsLeft]);

  // Subscribe to browser DeviceMotionEvent when enabled & permitted (foreground only)
  const monitoringActive =
    config.enabled && permissionState !== 'unsupported' && permissionState !== 'denied';

  useEffect(() => {
    if (!monitoringActive || typeof window === 'undefined') return;

    const handleMotion = (event: DeviceMotionEvent) => {
      const now = Date.now();
      const lin = event.acceleration;
      const inc = event.accelerationIncludingGravity;
      const rot = event.rotationRate;

      let accelMag: number | null = null;
      const hasLinear =
        lin !== null &&
        typeof lin.x === 'number' &&
        typeof lin.y === 'number' &&
        typeof lin.z === 'number';
      const hasIncluding =
        inc !== null &&
        typeof inc.x === 'number' &&
        typeof inc.y === 'number' &&
        typeof inc.z === 'number';

      if (hasLinear && lin) {
        accelMag = Math.hypot(lin.x ?? 0, lin.y ?? 0, lin.z ?? 0);
      } else if (hasIncluding && inc) {
        // High-pass filter to separate sudden impact from stationary gravity/phone tilt
        const alpha = 0.85;
        const g = gravityRef.current;
        g.x = alpha * g.x + (1 - alpha) * (inc.x ?? 0);
        g.y = alpha * g.y + (1 - alpha) * (inc.y ?? 0);
        g.z = alpha * g.z + (1 - alpha) * (inc.z ?? 0);
        accelMag = Math.hypot(
          (inc.x ?? 0) - g.x,
          (inc.y ?? 0) - g.y,
          (inc.z ?? 0) - g.z
        );
      }

      const hasGyro =
        rot !== null &&
        (typeof rot.alpha === 'number' ||
          typeof rot.beta === 'number' ||
          typeof rot.gamma === 'number');
      const gyroMag = hasGyro && rot
        ? Math.hypot(rot.alpha ?? 0, rot.beta ?? 0, rot.gamma ?? 0)
        : null;

      // Throttle React state updates to ~4 Hz so UI stays buttery on mobile
      if (now - lastTelemetryFlushRef.current >= 250) {
        lastTelemetryFlushRef.current = now;
        setTelemetry((prev) => ({
          accelMs2: accelMag !== null ? Number(accelMag.toFixed(1)) : prev.accelMs2,
          gyroDegPerSec: gyroMag !== null ? Math.round(gyroMag) : prev.gyroDegPerSec,
          hasAccelerometer: prev.hasAccelerometer || accelMag !== null,
          hasGyroscope: prev.hasGyroscope || gyroMag !== null,
          sampleCount: prev.sampleCount + 1,
          lastSampleAt: now,
        }));
      }

      if (alertPhaseRef.current !== 'idle' || now < cooldownUntilRef.current) {
        if (accelMag !== null) prevAccelMagRef.current = accelMag;
        return;
      }

      const cfg = configRef.current;
      const peaks = windowPeaksRef.current;

      // Decay expired peaks outside the 1.5s multi-signal confirmation window
      if (now - peaks.accelTs > CONFIRMATION_WINDOW_MS) peaks.accelPeak = 0;
      if (now - peaks.gyroTs > CONFIRMATION_WINDOW_MS) peaks.gyroPeak = 0;
      if (now - peaks.jerkTs > CONFIRMATION_WINDOW_MS) peaks.jerkPeak = 0;
      if (now - peaks.lastHitTs > CONFIRMATION_WINDOW_MS) peaks.elevatedHits = 0;

      if (accelMag !== null) {
        const dtSec =
          prevSampleTsRef.current > 0
            ? Math.min(Math.max((now - prevSampleTsRef.current) / 1000, 0.01), 0.5)
            : 0.05;
        const deltaAccel = Math.abs(accelMag - prevAccelMagRef.current);
        const jerkMs3 = deltaAccel / dtSec;
        prevAccelMagRef.current = accelMag;
        prevSampleTsRef.current = now;

        if (accelMag > peaks.accelPeak) {
          peaks.accelPeak = accelMag;
          peaks.accelTs = now;
        }
        if (jerkMs3 > peaks.jerkPeak) {
          peaks.jerkPeak = jerkMs3;
          peaks.jerkTs = now;
        }
        if (accelMag >= cfg.accelThresholdMs2 * 0.65) {
          peaks.elevatedHits += 1;
          peaks.lastHitTs = now;
        }
      }

      if (gyroMag !== null && gyroMag > peaks.gyroPeak) {
        peaks.gyroPeak = gyroMag;
        peaks.gyroTs = now;
      }

      // Check GPS sudden deceleration corroboration when moving
      const speedHist = speedHistoryRef.current;
      let suddenGpsDrop = false;
      if (speedHist.length >= 2) {
        const latestSpeed = speedHist[speedHist.length - 1].speedKmh;
        const maxRecentSpeed = Math.max(...speedHist.map((s) => s.speedKmh));
        if (maxRecentSpeed >= 15 && maxRecentSpeed - latestSpeed >= 12) {
          suddenGpsDrop = true;
        }
      }

      const impactMatched = peaks.accelPeak >= cfg.accelThresholdMs2;
      const rotationMatched = peaks.gyroPeak >= cfg.gyroThresholdDegPerSec;
      const jerkMatched =
        peaks.jerkPeak >= cfg.accelThresholdMs2 * 8 && peaks.elevatedHits >= 2;

      if (!impactMatched) return;

      const signals: string[] = ['impact'];
      if (rotationMatched) signals.push('rotation');
      if (jerkMatched) signals.push('rapid_deceleration');
      if (suddenGpsDrop) signals.push('gps_speed_drop');

      const hasCorroboratingSignal = rotationMatched || jerkMatched || suddenGpsDrop;
      if (cfg.requireMultipleSignals && !hasCorroboratingSignal) {
        // Avoid treating ordinary single-axis phone bumps as crashes
        return;
      }

      const confidence: SensorConfidence =
        rotationMatched || suddenGpsDrop ? 'multi_sensor' : 'accelerometer_only';

      const pos = latestPositionRef.current;
      triggerWarning({
        detectedAtIso: new Date().toISOString(),
        isTest: false,
        peakAccelMs2: peaks.accelPeak,
        peakGyroDegPerSec: peaks.gyroPeak,
        signalsTriggered: signals,
        sensorConfidence: confidence,
        gpsLat: pos?.lat ?? null,
        gpsLng: pos?.lng ?? null,
      });

      // Reset rolling peaks after triggering
      peaks.accelPeak = 0;
      peaks.gyroPeak = 0;
      peaks.jerkPeak = 0;
      peaks.elevatedHits = 0;
    };

    window.addEventListener('devicemotion', handleMotion);
    return () => {
      window.removeEventListener('devicemotion', handleMotion);
    };
  }, [monitoringActive, triggerWarning]);

  const requestPermissionAndEnable = useCallback(async (): Promise<boolean> => {
    setSensorError(null);
    if (typeof window === 'undefined' || !('DeviceMotionEvent' in window)) {
      setPermissionState('unsupported');
      setSensorError(
        'This browser or device does not expose motion sensors (accelerometer / gyroscope). You can still use TEST CRASH DETECTION for safe demonstrations.'
      );
      return false;
    }

    const dme = window.DeviceMotionEvent as unknown as DeviceMotionEventConstructorWithPermission;
    if (typeof dme?.requestPermission === 'function') {
      try {
        const result = await dme.requestPermission();
        if (result === 'granted') {
          setPermissionState('granted');
          updateConfig({ enabled: true });
          return true;
        }
        setPermissionState('denied');
        updateConfig({ enabled: false });
        setSensorError('Motion sensor permission was denied in your browser settings.');
        return false;
      } catch {
        setPermissionState('denied');
        updateConfig({ enabled: false });
        setSensorError('Unable to request motion sensor permission on this device.');
        return false;
      }
    }

    setPermissionState('granted');
    updateConfig({ enabled: true });
    return true;
  }, [updateConfig]);

  const disableMonitoring = useCallback(() => {
    updateConfig({ enabled: false });
    setSensorError(null);
  }, [updateConfig]);

  const toggleMuteAlarm = useCallback(() => {
    if (!alarmRef.current) return;
    if (alarmMuted) {
      alarmRef.current.start();
      setAlarmMuted(false);
    } else {
      alarmRef.current.stop();
      setAlarmMuted(true);
    }
  }, [alarmMuted]);

  const triggerTestCrash = useCallback(() => {
    const pos = latestPositionRef.current;
    triggerWarning({
      detectedAtIso: new Date().toISOString(),
      isTest: true,
      peakAccelMs2: Math.max(36.4, configRef.current.accelThresholdMs2 + 8),
      peakGyroDegPerSec: Math.max(245, configRef.current.gyroThresholdDegPerSec + 45),
      signalsTriggered: ['simulated_impact', 'simulated_rotation', 'test_demo'],
      sensorConfidence: 'simulated',
      gpsLat: pos?.lat ?? null,
      gpsLng: pos?.lng ?? null,
    });
  }, [triggerWarning]);

  // Poll live Twilio call status while any call is Initiated/Ringing or awaiting retry
  useEffect(() => {
    if (!activeCallIncidentId) return;
    let stopped = false;
    let polls = 0;
    const poll = async () => {
      if (stopped || polls >= 30) return;
      polls += 1;
      const res = await fetchEmergencyCallStatus(activeCallIncidentId);
      if (stopped || !res.found) return;
      setCallStatuses(res.calls);
      const allTerminal =
        res.cancelled ||
        (res.calls.length > 0 &&
          res.calls.every(
            (c) =>
              c.status === 'Answered' ||
              c.status === 'Failed' ||
              (c.status === 'No Answer' && c.attempt >= c.maxRetries + 1)
          ));
      if (allTerminal) {
        stopped = true;
      }
    };
    const interval = window.setInterval(() => {
      void poll();
    }, 3000);
    return () => {
      stopped = true;
      window.clearInterval(interval);
    };
  }, [activeCallIncidentId]);

  const cancelFalseAlarm = useCallback(() => {
    clearCountdownTimer();
    stopAlarm();
    if (activeCallIncidentId) {
      void cancelEmergencyCalls(activeCallIncidentId);
    }
    setActiveCallIncidentId(null);
    setCallStatuses([]);
    setAlarmMuted(false);
    setAlertPhase('idle');
    setActiveEvent(null);
    setNotificationSummary(null);
    setSecondsLeft(configRef.current.countdownSeconds);
    cooldownUntilRef.current = Date.now() + COOLDOWN_AFTER_CANCEL_MS;
  }, [clearCountdownTimer, stopAlarm, activeCallIncidentId]);

  const confirmNeedHelp = useCallback(async () => {
    await finalizeIncident();
  }, [finalizeIncident]);

  const dismissIncidentScreen = useCallback(() => {
    clearCountdownTimer();
    stopAlarm();
    setAlarmMuted(false);
    setAlertPhase('idle');
    setActiveEvent(null);
    setNotificationSummary(null);
    setSecondsLeft(configRef.current.countdownSeconds);
    cooldownUntilRef.current = Date.now() + COOLDOWN_AFTER_CANCEL_MS;
  }, [clearCountdownTimer, stopAlarm]);

  useEffect(() => {
    return () => {
      clearCountdownTimer();
      stopAlarm();
    };
  }, [clearCountdownTimer, stopAlarm]);

  return (
    <CrashDetectionContext.Provider
      value={{
        config,
        updateConfig,
        permissionState,
        monitoringActive,
        sensorError,
        telemetry,
        requestPermissionAndEnable,
        disableMonitoring,
        alertPhase,
        secondsLeft,
        activeEvent,
        alarmMuted,
        toggleMuteAlarm,
        incidentBusy,
        notificationSummary,
        mlStatus,
        dispatchStatus,
        latestSeverityAnalysis,
        callStatuses,
        activeCallIncidentId,
        refreshMlStatus,
        triggerTestCrash,
        cancelFalseAlarm,
        confirmNeedHelp,
        dismissIncidentScreen,
      }}
    >
      {children}
    </CrashDetectionContext.Provider>
  );
};

export function useCrashDetection(): CrashDetectionContextValue {
  const ctx = useContext(CrashDetectionContext);
  if (!ctx) {
    throw new Error('useCrashDetection must be used inside CrashDetectionProvider');
  }
  return ctx;
}
