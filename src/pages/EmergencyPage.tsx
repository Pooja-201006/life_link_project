import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  AlertTriangle,
  CheckCircle2,
  Loader2,
  MessageSquare,
  Navigation,
  PhoneCall,
  Send,
  Share2,
  ShieldAlert,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import { CrashDetectionPanel } from '../components/CrashDetectionPanel';
import { CrashSeverityPanel } from '../components/CrashSeverityPanel';
import { useAuth } from '../hooks/useAuth';
import { useCrashDetection } from '../hooks/useCrashDetection';
import { useJourney } from '../hooks/useJourney';
import {
  activateEmergencyEvent,
  closeEmergencyEvent,
  createEmergencyEvent,
  listEmergencies,
} from '../services/emergencyService';
import { formatUserFacingError } from '../services/firebase';
import { listEmergencyContacts } from '../services/profileService';
import {
  cancelEmergencyCalls,
  DEFAULT_EMERGENCY_VOICE_MESSAGE,
  fetchEmergencyCallStatus,
  formatEmergencySms,
  requestAmbulanceDispatch,
  requestEmergencyVoiceCall,
  sendEmergencySms,
  type EmergencyCallRecord,
} from '../services/emergencyDispatchService';
import {
  createRescueMeshDispatch,
  getSavedDispatchRadiusKm,
} from '../services/rescueMeshService';
import type { EmergencyContact, EmergencyEvent } from '../types/models';
import { formatCoordinates } from '../utils/geo';

const COUNTDOWN_SECONDS = 10;

export const EmergencyPage: React.FC = () => {
  const { user, profile, isEmailVerified } = useAuth();
  const gps = useJourney();
  const crash = useCrashDetection();

  const [contacts, setContacts] = useState<EmergencyContact[]>([]);
  const [events, setEvents] = useState<EmergencyEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [phase, setPhase] = useState<'idle' | 'countdown' | 'active'>('idle');
  const [secondsLeft, setSecondsLeft] = useState(COUNTDOWN_SECONDS);
  const [activeEventId, setActiveEventId] = useState<string | null>(null);
  const [dispatchNotice, setDispatchNotice] = useState<string | null>(null);
  const [callStatuses, setCallStatuses] = useState<EmergencyCallRecord[]>([]);
  const timerRef = useRef<number | null>(null);

  const loadData = useCallback(async () => {
    if (!user || !isEmailVerified) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const [contactList, eventList] = await Promise.all([
        listEmergencyContacts(user.uid),
        listEmergencies(user.uid, 10),
      ]);
      setContacts(contactList);
      setEvents(eventList);

      const openEvent = eventList.find((e) => e.status === 'active' || e.status === 'countdown');
      if (openEvent) {
        setActiveEventId(openEvent.id);
        setPhase(openEvent.status === 'active' ? 'active' : 'countdown');
      } else {
        setActiveEventId(null);
        setPhase((prev) => (prev === 'active' ? 'idle' : prev));
      }
    } catch (err) {
      setError(formatUserFacingError(err));
    } finally {
      setLoading(false);
    }
  }, [user, isEmailVerified]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  // Reload event log when crash detection records a new incident
  useEffect(() => {
    if (crash.notificationSummary?.savedToFirestore) {
      void loadData();
    }
  }, [crash.notificationSummary?.savedToFirestore, crash.notificationSummary?.firestoreEventId, loadData]);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const sendFullSignal = useCallback(
    async (
      eventId: string,
      triggerSource: 'manual_sos' | 'crash_detection',
      resend = false
    ) => {
      if (!user || !isEmailVerified) return;
      const coords = gps.position ? { lat: gps.position.lat, lng: gps.position.lng } : null;
      const driverName = profile?.name?.trim() || user.displayName || 'LIFE LINK driver';
      const detectedAtIso = new Date().toISOString();
      const smsMessage = formatEmergencySms({
        victimName: driverName,
        alertDetails:
          triggerSource === 'manual_sos'
            ? 'Manual SOS emergency alert triggered.'
            : 'Severe vehicle accident detected.',
        lat: coords?.lat ?? null,
        lng: coords?.lng ?? null,
        detectedAtIso,
        callbackPhone: profile?.phone,
      });
      const recipients = contacts.map((c) => c.phone);

      const parts: string[] = [];
      if (coords) {
        try {
          const radiusKm = getSavedDispatchRadiusKm();
          const dispatch = await createRescueMeshDispatch({
            ownerId: user.uid,
            lat: coords.lat,
            lng: coords.lng,
            radiusKm,
            isTestEvent: false,
            triggerSource,
            emergencyEventId: eventId,
          });
          parts.push(
            `RescueMesh notified ${dispatch.matchedCount} verified volunteer(s) within ${radiusKm} km.`
          );
        } catch {
          parts.push('RescueMesh volunteer alert could not be sent right now.');
        }
      } else {
        parts.push('Enable GPS to alert nearby RescueMesh volunteers.');
      }

      const [smsRes, voiceRes, ambRes] = await Promise.all([
        sendEmergencySms({
          incidentId: eventId,
          recipients,
          message: smsMessage,
          victimName: driverName,
          lat: coords?.lat ?? null,
          lng: coords?.lng ?? null,
          detectedAt: detectedAtIso,
          callbackPhone: profile?.phone,
          resend,
          isTestEvent: false,
        }),
        requestEmergencyVoiceCall({
          incidentId: eventId,
          recipients,
          message: DEFAULT_EMERGENCY_VOICE_MESSAGE,
          triggerSource,
          autoCallConsent:
            triggerSource === 'manual_sos' ? true : crash.config.autoCallConsent === true,
          maxRetries: crash.config.autoCallMaxRetries ?? 1,
          voicemailEnabled: crash.config.autoCallVoicemailEnabled !== false,
          resend,
          isTestEvent: false,
        }),
        requestAmbulanceDispatch({
          incidentId: eventId,
          lat: coords?.lat ?? null,
          lng: coords?.lng ?? null,
          triggerSource,
          callbackPhone: profile?.phone,
          isTestEvent: false,
        }),
      ]);
      if (voiceRes.calls.length > 0) {
        setCallStatuses(voiceRes.calls);
      }
      parts.push(smsRes.message, voiceRes.message, ambRes.message);
      setDispatchNotice(parts.join(' '));
    },
    [
      user,
      isEmailVerified,
      gps.position,
      contacts,
      profile?.name,
      profile?.phone,
      crash.config.autoCallConsent,
      crash.config.autoCallMaxRetries,
      crash.config.autoCallVoicemailEnabled,
    ]
  );

  useEffect(() => {
    const trackedId = activeEventId || crash.activeCallIncidentId;
    if (!trackedId || phase !== 'active') return;
    let stopped = false;
    let ticks = 0;
    const poll = async () => {
      if (stopped || ticks >= 30) return;
      ticks += 1;
      const res = await fetchEmergencyCallStatus(trackedId);
      if (stopped || !res.found) return;
      setCallStatuses(res.calls);
      const done =
        res.cancelled ||
        (res.calls.length > 0 &&
          res.calls.every(
            (c) =>
              c.status === 'Answered' ||
              c.status === 'Failed' ||
              (c.status === 'No Answer' && c.attempt >= c.maxRetries + 1)
          ));
      if (done) stopped = true;
    };
    void poll();
    const id = window.setInterval(() => {
      void poll();
    }, 3000);
    return () => {
      stopped = true;
      window.clearInterval(id);
    };
  }, [activeEventId, crash.activeCallIncidentId, phase]);

  const triggerActiveState = useCallback(
    async (eventId: string | null) => {
      setPhase('active');
      if (!user || !isEmailVerified || !eventId) return;
      const coords = gps.position ? { lat: gps.position.lat, lng: gps.position.lng } : null;
      try {
        await activateEmergencyEvent(
          user.uid,
          eventId,
          coords,
          'SOS countdown completed. Sending alerts to emergency contacts, RescueMesh, and dispatch.'
        );
        await sendFullSignal(eventId, 'manual_sos');
        await loadData();
      } catch (err) {
        setError(formatUserFacingError(err));
      }
    },
    [user, isEmailVerified, gps.position, sendFullSignal, loadData]
  );

  const countdownTriggeredRef = useRef(false);

  useEffect(() => {
    if (phase !== 'countdown') {
      clearTimer();
      countdownTriggeredRef.current = false;
      return;
    }
    clearTimer();
    timerRef.current = window.setInterval(() => {
      setSecondsLeft((prev) => {
        if (prev <= 1) {
          clearTimer();
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return clearTimer;
  }, [phase, clearTimer]);

  useEffect(() => {
    if (phase === 'countdown' && secondsLeft === 0 && !countdownTriggeredRef.current) {
      countdownTriggeredRef.current = true;
      void triggerActiveState(activeEventId);
    }
  }, [phase, secondsLeft, activeEventId, triggerActiveState]);

  const handleStartSos = async () => {
    setError(null);
    setDispatchNotice(null);
    setBusy(true);
    setSecondsLeft(COUNTDOWN_SECONDS);

    let createdId: string | null = null;
    if (user && isEmailVerified) {
      try {
        const coords = gps.position ? { lat: gps.position.lat, lng: gps.position.lng } : null;
        const created = await createEmergencyEvent(
          user.uid,
          'countdown',
          coords,
          'Emergency SOS countdown started by driver.',
          {
            triggerSource: 'manual_sos',
            isTestEvent: false,
            sensorConfidence: 'manual',
          }
        );
        createdId = created.id;
        setEvents((prev) => [created, ...prev]);
      } catch (err) {
        setError(formatUserFacingError(err));
      }
    }

    setActiveEventId(createdId);
    setPhase('countdown');
    setBusy(false);
  };

  const handleCancelFalseAlarm = async () => {
    clearTimer();
    setBusy(true);
    setError(null);
    setDispatchNotice(null);
    if (activeEventId) {
      void cancelEmergencyCalls(activeEventId);
    }
    if (user && isEmailVerified && activeEventId) {
      try {
        await closeEmergencyEvent(
          user.uid,
          activeEventId,
          'cancelled_false_alarm',
          'Cancelled as false alarm by driver.'
        );
        await loadData();
      } catch (err) {
        setError(formatUserFacingError(err));
      }
    }
    setCallStatuses([]);
    setActiveEventId(null);
    setPhase('idle');
    setSecondsLeft(COUNTDOWN_SECONDS);
    setBusy(false);
  };

  const handleResolveEmergency = async () => {
    clearTimer();
    setBusy(true);
    setError(null);
    setDispatchNotice(null);
    if (activeEventId) {
      void cancelEmergencyCalls(activeEventId);
    }
    if (user && isEmailVerified && activeEventId) {
      try {
        await closeEmergencyEvent(
          user.uid,
          activeEventId,
          'resolved',
          'Marked resolved by driver.'
        );
        await loadData();
      } catch (err) {
        setError(formatUserFacingError(err));
      }
    }
    setCallStatuses([]);
    setActiveEventId(null);
    setPhase('idle');
    setSecondsLeft(COUNTDOWN_SECONDS);
    setBusy(false);
  };

  const activeEvent = activeEventId
    ? events.find((e) => e.id === activeEventId) ?? null
    : null;
  const isActiveTest = Boolean(activeEvent?.isTestEvent);

  const driverDisplayName = profile?.name?.trim() || user?.displayName || 'LIFE LINK driver';
  const rawAlertText = gps.position
    ? `URGENT: ${driverDisplayName} may have met with a vehicle accident! Please call them or emergency services (112/108) immediately. GPS Location: ${gps.position.lat.toFixed(5)}, ${gps.position.lng.toFixed(5)} (https://maps.google.com/?q=${gps.position.lat.toFixed(5)},${gps.position.lng.toFixed(5)})`
    : `URGENT: ${driverDisplayName} may have met with a vehicle accident! Please call them or emergency services (112/108) immediately.`;
  const smsBody = encodeURIComponent(rawAlertText);
  const primaryContact = contacts.find((c) => c.isPrimary) || contacts[0] || null;
  const primaryContactPhone = (primaryContact?.phone || '').replace(/[^0-9+]/g, '');
  const smsHref = `sms:${primaryContactPhone}?body=${smsBody}`;

  const handleShareSignal = async () => {
    setError(null);
    if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
      try {
        await navigator.share({
          title: 'LIFE LINK Emergency Accident Alert',
          text: rawAlertText,
        });
        setDispatchNotice('Emergency accident alert shared via your device.');
        return;
      } catch {
        // User cancelled or share unavailable; fall back to clipboard copy
      }
    }
    try {
      await navigator.clipboard.writeText(rawAlertText);
      setDispatchNotice('Emergency accident message & GPS link copied — paste into SMS or WhatsApp to send.');
    } catch {
      setDispatchNotice('Use Open SMS Alert or Call 112 directly below to reach help.');
    }
  };

  const handleSendSignalNow = async () => {
    if (!activeEventId) return;
    setBusy(true);
    setError(null);
    try {
      await sendFullSignal(activeEventId, 'manual_sos', true);
    } catch (err) {
      setError(formatUserFacingError(err));
    } finally {
      setBusy(false);
    }
  };

  const statusConfig =
    phase === 'active'
      ? {
          bg: isActiveTest ? 'bg-[#B45309] text-white' : 'bg-[#DC2626] text-white',
          label: isActiveTest ? 'TEST SIMULATION — Active' : 'Emergency Active',
          description: isActiveTest
            ? 'This is a safe test event logged on your account. No real call, SMS, or ambulance was triggered. Tap Cancel False Alarm or Mark Emergency Resolved below to return to standby.'
            : crash.dispatchStatus.smsConfigured && crash.dispatchStatus.ambulanceDispatchConfigured
            ? 'Emergency event logged. Automated SMS, voice call, and ambulance dispatch have been triggered on the server.'
            : 'Emergency event logged. Tap Send Signal / Share Alert to broadcast the accident message + GPS, or call 112 and your primary contact below. Add Twilio & ambulance API keys on the server for hands-free automatic calling.',
        }
      : phase === 'countdown'
      ? {
          bg: 'bg-[#EA580C] text-white',
          label: `SOS Countdown · ${secondsLeft}s`,
          description:
            'Tap Cancel False Alarm below if this was pressed by mistake.',
        }
      : {
          bg: 'bg-[#0B192C] text-white',
          label: 'Standby — No Active Emergency',
          description:
            'Tap the SOS button below to start a 10-second emergency countdown.',
        };

  return (
    <div className="space-y-6">
      {error && (
        <div className="flex items-start gap-2.5 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800" role="alert">
          <AlertTriangle className="h-5 w-5 text-[#DC2626] shrink-0 mt-0.5" />
          <span>{error}</span>
        </div>
      )}

      {/* Primary Emergency Control Panel */}
      <section className={`rounded-2xl p-6 sm:p-8 text-center shadow-sm ${statusConfig.bg}`}>
        <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl bg-white/15">
          {phase === 'idle' ? (
            <ShieldCheck className="h-7 w-7" />
          ) : (
            <ShieldAlert className="h-7 w-7" />
          )}
        </div>
        <h2 className="mt-4 text-2xl sm:text-3xl font-extrabold tracking-tight">
          {statusConfig.label}
        </h2>
        <p className="mx-auto mt-2 max-w-lg text-sm leading-relaxed text-white/85">
          {statusConfig.description}
        </p>

        {gps.position && (
          <div className="mt-4 inline-flex items-center gap-2 rounded-lg bg-white/10 px-3 py-1.5 font-mono text-xs tabular-nums">
            GPS: {formatCoordinates(gps.position.lat, gps.position.lng)}
          </div>
        )}

        <div className="mt-8 flex flex-col items-center gap-4">
          {phase === 'idle' && (
            <>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleStartSos()}
                className="flex h-44 w-44 flex-col items-center justify-center gap-1.5 rounded-full bg-[#DC2626] text-white shadow-xl ring-8 ring-white/20 transition hover:bg-red-700 active:scale-95 disabled:opacity-60"
              >
                {busy ? (
                  <Loader2 className="h-8 w-8 animate-spin" />
                ) : (
                  <>
                    <ShieldAlert className="h-9 w-9" />
                    <span className="text-2xl font-extrabold tracking-wider">SOS</span>
                    <span className="text-xs font-medium text-red-100">Tap to start</span>
                  </>
                )}
              </button>
              <a
                href="tel:112"
                className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-xl bg-white/15 px-5 py-2 text-xs font-bold text-white hover:bg-white/25 transition"
              >
                <PhoneCall className="h-4 w-4" />
                Call 112 (Emergency Services)
              </a>
            </>
          )}

          {phase === 'countdown' && (
            <>
              <div className="flex h-40 w-40 flex-col items-center justify-center rounded-full bg-white text-[#EA580C] shadow-xl">
                <span className="text-6xl font-extrabold tabular-nums leading-none">
                  {secondsLeft}
                </span>
                <span className="mt-1 text-xs font-semibold text-slate-600">seconds</span>
              </div>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleCancelFalseAlarm()}
                className="inline-flex min-h-[52px] w-full max-w-xs items-center justify-center gap-2 rounded-xl bg-white px-6 py-3 text-base font-bold text-[#0B192C] shadow-md transition hover:bg-slate-100 disabled:opacity-60"
              >
                <XCircle className="h-5 w-5 text-[#DC2626]" />
                Cancel False Alarm
              </button>
            </>
          )}

          {phase === 'active' && (
            <div className="flex flex-col gap-3 w-full max-w-md">
              {!isActiveTest && (
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 mb-1">
                  <a
                    href="tel:112"
                    className="inline-flex min-h-[46px] items-center justify-center gap-2 rounded-xl bg-black/30 px-4 py-2.5 text-sm font-bold text-white hover:bg-black/40 transition"
                  >
                    <PhoneCall className="h-4 w-4" />
                    Call 112 (Emergency)
                  </a>
                  {primaryContactPhone ? (
                    <a
                      href={`tel:${primaryContactPhone}`}
                      className="inline-flex min-h-[46px] items-center justify-center gap-2 rounded-xl bg-black/30 px-4 py-2.5 text-sm font-bold text-white hover:bg-black/40 transition truncate"
                    >
                      <PhoneCall className="h-4 w-4 shrink-0" />
                      Call {primaryContact?.name.split(' ')[0] || 'Contact'}
                    </a>
                  ) : (
                    <Link
                      to="/profile"
                      className="inline-flex min-h-[46px] items-center justify-center gap-2 rounded-xl bg-black/25 px-4 py-2.5 text-sm font-bold text-white hover:bg-black/35 transition"
                    >
                      <PhoneCall className="h-4 w-4" />
                      Add Contact Phone
                    </Link>
                  )}
                  <a
                    href={smsHref}
                    className="inline-flex min-h-[46px] items-center justify-center gap-2 rounded-xl bg-black/25 px-4 py-2.5 text-sm font-bold text-white hover:bg-black/35 transition"
                  >
                    <MessageSquare className="h-4 w-4" />
                    Open SMS Alert
                  </a>
                  <button
                    type="button"
                    onClick={() => void handleShareSignal()}
                    className="inline-flex min-h-[46px] items-center justify-center gap-2 rounded-xl bg-black/25 px-4 py-2.5 text-sm font-bold text-white hover:bg-black/35 transition"
                  >
                    <Share2 className="h-4 w-4" />
                    Share Signal / GPS
                  </button>
                  <button
                    type="button"
                    disabled={busy || !activeEventId}
                    onClick={() => void handleSendSignalNow()}
                    className="sm:col-span-2 inline-flex min-h-[46px] items-center justify-center gap-2 rounded-xl bg-white/20 px-4 py-2.5 text-sm font-bold text-white hover:bg-white/30 transition disabled:opacity-60"
                  >
                    <Send className="h-4 w-4" />
                    Send Emergency Signal Again (SMS / Call / RescueMesh)
                  </button>
                  <Link
                    to="/rescue"
                    className="sm:col-span-2 inline-flex min-h-[44px] items-center justify-center gap-2 rounded-xl bg-white/15 px-4 py-2.5 text-sm font-semibold text-white hover:bg-white/25 transition"
                  >
                    <Navigation className="h-4 w-4" />
                    Open RescueMesh & Ambulance Tracking
                  </Link>
                </div>
              )}
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleCancelFalseAlarm()}
                className="inline-flex min-h-[48px] w-full items-center justify-center gap-2 rounded-xl bg-white px-5 py-2.5 text-sm font-bold text-[#DC2626] hover:bg-red-50 disabled:opacity-60"
              >
                <XCircle className="h-5 w-5" />
                Cancel False Alarm
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleResolveEmergency()}
                className="inline-flex min-h-[48px] w-full items-center justify-center gap-2 rounded-xl bg-white/15 px-5 py-2.5 text-sm font-semibold text-white hover:bg-white/25 disabled:opacity-60"
              >
                <CheckCircle2 className="h-5 w-5" />
                Mark Emergency Resolved
              </button>
            </div>
          )}
        </div>
      </section>

      {/* Smart Crash Detection Controls & Safe Test Simulation */}
      <CrashDetectionPanel />

      {/* Experimental AI-Based Crash Severity Estimation & Audio/MFCC Analysis */}
      <CrashSeverityPanel />

      {dispatchNotice && (
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between rounded-xl border border-slate-200 bg-white px-4 py-3 text-sm text-[#0B192C]">
          <span>{dispatchNotice}</span>
          <Link
            to="/rescue"
            className="inline-flex min-h-[36px] items-center justify-center rounded-lg bg-[#0B192C] px-3.5 text-xs font-semibold text-white hover:bg-[#132744] shrink-0"
          >
            Open RescueMesh
          </Link>
        </div>
      )}

      {callStatuses.length > 0 && (
        <section className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-5 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-sm font-bold text-[#0B192C]">Automated Call Status</h3>
            <span className="text-[11px] font-semibold text-slate-500">
              Live Twilio tracking
            </span>
          </div>
          <ul className="divide-y divide-slate-100">
            {callStatuses.map((call) => (
              <li
                key={`${call.to}-${call.callSid}`}
                className="py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs"
              >
                <div>
                  <span className="font-mono font-semibold text-[#0B192C]">{call.to}</span>
                  <span className="ml-2 text-slate-500">
                    Attempt {call.attempt}/{call.maxRetries + 1}
                  </span>
                </div>
                <div className="flex items-center gap-2 font-bold">
                  <span
                    className={
                      call.status === 'Answered'
                        ? 'text-[#16A34A]'
                        : call.status === 'Failed'
                        ? 'text-[#DC2626]'
                        : call.status === 'No Answer'
                        ? 'text-[#A16207]'
                        : 'text-[#1E3A5F]'
                    }
                  >
                    {call.status}
                  </span>
                  {call.voicemailDelivered && (
                    <span className="text-[#16A34A]">· Voicemail confirmed</span>
                  )}
                </div>
              </li>
            ))}
          </ul>
          <p className="text-[11px] text-slate-500">
            Voicemail delivery is only marked confirmed when reported by Twilio. 112 emergency services must always be dialed directly.
          </p>
        </section>
      )}

      {/* Safety Disclaimer Notice */}
      <div className="rounded-xl border border-slate-200 bg-slate-100 px-4 py-3 text-xs leading-relaxed text-slate-700">
        <strong>Important safety notice:</strong> LIFE LINK does not replace local emergency services. In any real emergency, immediately dial your local emergency number (such as 112, 911, or 108) using the native phone dialer.
      </div>

      {/* Direct SMS Gateway & Automated Ambulance Dispatch Connection Status */}
      <section className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-5">
        <h3 className="text-sm font-bold text-[#0B192C]">Automated Dispatch Integrations</h3>
        <p className="mt-0.5 text-xs text-slate-600">{crash.dispatchStatus.message}</p>
        <div className="mt-3 grid grid-cols-1 gap-2.5 sm:grid-cols-3 text-xs">
          <div className="flex items-center justify-between gap-2 rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5">
            <span className="font-semibold text-[#0B192C]">Direct SMS (Twilio)</span>
            <span
              className={`font-bold ${
                crash.dispatchStatus.smsConfigured ? 'text-[#16A34A]' : 'text-[#A16207]'
              }`}
            >
              {crash.dispatchStatus.smsConfigured ? 'Connected' : 'Credentials Needed'}
            </span>
          </div>
          <div className="flex items-center justify-between gap-2 rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5">
            <span className="font-semibold text-[#0B192C]">Auto Voice Call</span>
            <span
              className={`font-bold ${
                crash.dispatchStatus.voiceCallConfigured ? 'text-[#16A34A]' : 'text-[#A16207]'
              }`}
            >
              {crash.dispatchStatus.voiceCallConfigured ? 'Connected' : 'Credentials Needed'}
            </span>
          </div>
          <div className="flex items-center justify-between gap-2 rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5">
            <span className="font-semibold text-[#0B192C]">Ambulance Dispatch API</span>
            <span
              className={`font-bold ${
                crash.dispatchStatus.ambulanceDispatchConfigured ? 'text-[#16A34A]' : 'text-[#A16207]'
              }`}
            >
              {crash.dispatchStatus.ambulanceDispatchConfigured ? 'Connected' : 'API URL Needed'}
            </span>
          </div>
        </div>
      </section>

      {/* Emergency Contacts Quick Dial & Recent Logs */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <section className="rounded-2xl border border-slate-200 bg-white p-5 sm:p-6">
          <div className="flex items-center justify-between gap-2 pb-4 border-b border-slate-100">
            <h3 className="text-base font-bold text-[#0B192C]">Saved Emergency Contacts</h3>
            <Link to="/profile" className="text-xs font-semibold text-[#1E3A5F] hover:underline">
              Edit Contacts
            </Link>
          </div>

          {loading ? (
            <div className="py-6 flex items-center justify-center gap-2 text-sm text-slate-500">
              <Loader2 className="h-4 w-4 animate-spin" />
              Loading contacts...
            </div>
          ) : contacts.length === 0 ? (
            <div className="py-6 text-center">
              <p className="text-sm text-slate-600">No emergency contacts added yet.</p>
              <Link
                to="/profile"
                className="mt-3 inline-flex min-h-[40px] items-center justify-center rounded-xl bg-[#0B192C] px-4 py-2 text-xs font-semibold text-white"
              >
                Add Emergency Contact
              </Link>
            </div>
          ) : (
            <ul className="divide-y divide-slate-100">
              {contacts.map((contact) => (
                <li key={contact.id} className="py-3 flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-sm font-bold text-[#0B192C]">
                      {contact.name}
                      {contact.isPrimary && (
                        <span className="ml-2 text-xs font-semibold text-[#16A34A]">Primary</span>
                      )}
                    </div>
                    <div className="text-xs text-slate-500">
                      {contact.relationship || 'Contact'} · {contact.phone}
                    </div>
                  </div>
                  <a
                    href={`tel:${contact.phone.replace(/[^0-9+]/g, '')}`}
                    className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl bg-[#16A34A] px-3.5 py-2 text-xs font-semibold text-white hover:bg-green-700 shrink-0"
                  >
                    <PhoneCall className="h-3.5 w-3.5" />
                    Call
                  </a>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="rounded-2xl border border-slate-200 bg-white p-5 sm:p-6">
          <div className="flex items-center justify-between gap-2 pb-4 border-b border-slate-100">
            <h3 className="text-base font-bold text-[#0B192C]">Emergency Event Log</h3>
            <span className="text-xs text-slate-500 tabular-nums">{events.length} events</span>
          </div>

          {loading ? (
            <div className="py-6 flex items-center justify-center gap-2 text-sm text-slate-500">
              <Loader2 className="h-4 w-4 animate-spin" />
              Loading history...
            </div>
          ) : events.length === 0 ? (
            <div className="py-6 text-center text-sm text-slate-500">
              No SOS events recorded on this account.
            </div>
          ) : (
            <ul className="divide-y divide-slate-100">
              {events.slice(0, 6).map((evt) => (
                <li key={evt.id} className="py-3 flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-sm font-semibold text-[#0B192C]">
                      <span>
                        {evt.status === 'cancelled_false_alarm'
                          ? 'Cancelled (False Alarm)'
                          : evt.status === 'resolved'
                          ? 'Resolved'
                          : evt.status === 'active'
                          ? 'Active Incident'
                          : 'Countdown Started'}
                      </span>
                      {evt.isTestEvent && (
                        <span className="text-[11px] font-bold text-[#A16207]">TEST SIMULATION</span>
                      )}
                      {evt.triggerSource === 'crash_detection' && !evt.isTestEvent && (
                        <span className="text-[11px] font-bold text-[#DC2626]">Crash Sensor</span>
                      )}
                    </div>
                    <p className="text-xs text-slate-500 line-clamp-2">{evt.notes}</p>
                    {(typeof evt.peakAccelMs2 === 'number' || typeof evt.lat === 'number') && (
                      <p className="mt-0.5 font-mono text-[10px] text-slate-400 tabular-nums">
                        {typeof evt.peakAccelMs2 === 'number'
                          ? `Peak ${evt.peakAccelMs2.toFixed(1)} m/s²`
                          : ''}
                        {typeof evt.peakAccelMs2 === 'number' && typeof evt.peakGyroDegPerSec === 'number'
                          ? ` · ${Math.round(evt.peakGyroDegPerSec)} °/s`
                          : ''}
                        {typeof evt.lat === 'number' && typeof evt.lng === 'number'
                          ? ` · ${formatCoordinates(evt.lat, evt.lng)}`
                          : ''}
                      </p>
                    )}
                  </div>
                  <div className="text-right text-xs text-slate-400 tabular-nums shrink-0">
                    {evt.createdAt?.toDate ? evt.createdAt.toDate().toLocaleString() : 'Pending'}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
};
