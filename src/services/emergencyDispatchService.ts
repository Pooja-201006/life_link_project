import { auth } from './firebase';

export const DEFAULT_EMERGENCY_VOICE_MESSAGE =
  'Emergency Alert! An accident has been detected involving your emergency contact. Immediate assistance may be required. Their current GPS location is available through the LIFE LINK emergency alert. Please respond immediately.';

export type CallStatusLabel = 'Initiated' | 'Ringing' | 'Answered' | 'Failed' | 'No Answer';

export interface EmergencyCallRecord {
  callSid: string;
  to: string;
  status: CallStatusLabel;
  rawStatus: string;
  attempt: number;
  maxRetries: number;
  answeredBy: string | null;
  voicemailDelivered: boolean;
  errorMessage: string | null;
  updatedAt: string;
}

export interface EmergencyDispatchStatus {
  smsConfigured: boolean;
  voiceCallConfigured: boolean;
  smsProvider: string | null;
  ambulanceDispatchConfigured: boolean;
  statusCallbackConfigured?: boolean;
  prerecordedAudioConfigured?: boolean;
  voicemailDetectionEnabled?: boolean;
  message: string;
}

export interface VoiceCallDispatchResult {
  called: boolean;
  status:
    | 'called'
    | 'voice_not_configured'
    | 'skipped_test_event'
    | 'consent_required'
    | 'duplicate_suppressed'
    | 'no_contacts'
    | 'unauthorized'
    | 'rate_limited'
    | 'invalid_payload'
    | 'failed';
  incidentId?: string;
  calledCount: number;
  failedCount: number;
  calls: EmergencyCallRecord[];
  message: string;
}

export interface SmsDispatchResult {
  sent: boolean;
  status:
    | 'sent'
    | 'sms_not_configured'
    | 'skipped_test_event'
    | 'duplicate_suppressed'
    | 'no_contacts'
    | 'unauthorized'
    | 'rate_limited'
    | 'invalid_payload'
    | 'failed';
  sentCount: number;
  failedCount: number;
  message: string;
}

export interface AmbulanceDispatchResult {
  dispatched: boolean;
  status:
    | 'dispatched'
    | 'dispatch_not_configured'
    | 'skipped_test_event'
    | 'no_gps'
    | 'unauthorized'
    | 'rate_limited'
    | 'invalid_payload'
    | 'dispatch_failed';
  dispatchReference: string | null;
  message: string;
}

export function formatEmergencySms(input: {
  victimName: string;
  alertDetails?: string;
  lat: number | null;
  lng: number | null;
  detectedAtIso: string;
  callbackPhone?: string | null;
}): string {
  const name = input.victimName.trim() || 'LIFE LINK driver';
  const details = input.alertDetails?.trim() || 'Severe vehicle accident detected.';
  const timeText = new Date(input.detectedAtIso).toLocaleString();
  const gpsText =
    input.lat !== null && input.lng !== null
      ? `GPS: ${input.lat.toFixed(5)}, ${input.lng.toFixed(5)} (https://maps.google.com/?q=${input.lat.toFixed(5)},${input.lng.toFixed(5)})`
      : 'GPS: Unavailable';
  const cb = input.callbackPhone?.trim();
  const callbackText = cb ? ` Callback: ${cb}.` : '';
  return `LIFE LINK EMERGENCY ALERT: ${name} — ${details} Time: ${timeText}. ${gpsText}.${callbackText} Please respond or call 112 immediately.`;
}

export async function fetchEmergencyDispatchStatus(): Promise<EmergencyDispatchStatus> {
  try {
    const res = await fetch('/api/emergency/dispatch-status', { cache: 'no-store' });
    if (!res.ok) {
      return {
        smsConfigured: false,
        voiceCallConfigured: false,
        smsProvider: null,
        ambulanceDispatchConfigured: false,
        statusCallbackConfigured: false,
        prerecordedAudioConfigured: false,
        voicemailDetectionEnabled: false,
        message: 'Could not verify SMS, voice call, and ambulance dispatch connection status.',
      };
    }
    return (await res.json()) as EmergencyDispatchStatus;
  } catch {
    return {
      smsConfigured: false,
      voiceCallConfigured: false,
      smsProvider: null,
      ambulanceDispatchConfigured: false,
      statusCallbackConfigured: false,
      prerecordedAudioConfigured: false,
      voicemailDetectionEnabled: false,
      message: 'Could not reach SMS, voice call, and ambulance dispatch status endpoint.',
    };
  }
}

export async function sendEmergencySms(input: {
  incidentId?: string;
  recipients: string[];
  message: string;
  victimName?: string;
  lat?: number | null;
  lng?: number | null;
  detectedAt?: string;
  callbackPhone?: string;
  resend?: boolean;
  isTestEvent: boolean;
}): Promise<SmsDispatchResult> {
  if (input.isTestEvent) {
    return {
      sent: false,
      status: 'skipped_test_event',
      sentCount: 0,
      failedCount: 0,
      message: 'SMS skipped safely for test simulation events.',
    };
  }
  const cleanRecipients = input.recipients
    .map((r) => r.replace(/[\s()-]/g, ''))
    .filter((r) => /^\+?[0-9]{7,15}$/.test(r));
  if (cleanRecipients.length === 0) {
    return {
      sent: false,
      status: 'no_contacts',
      sentCount: 0,
      failedCount: 0,
      message: 'No valid emergency contact phone numbers saved.',
    };
  }

  try {
    const idToken = await auth.currentUser?.getIdToken().catch(() => null);
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (idToken) headers.Authorization = `Bearer ${idToken}`;

    const res = await fetch('/api/emergency/sms', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        incidentId: input.incidentId,
        recipients: cleanRecipients,
        message: input.message,
        victimName: input.victimName,
        lat: input.lat ?? null,
        lng: input.lng ?? null,
        detectedAt: input.detectedAt,
        callbackPhone: input.callbackPhone,
        resend: Boolean(input.resend),
        isTestEvent: false,
      }),
    });
    const data = (await res.json()) as Partial<SmsDispatchResult>;
    return {
      sent: Boolean(data.sent),
      status: data.status ?? (res.ok ? 'sent' : 'failed'),
      sentCount: typeof data.sentCount === 'number' ? data.sentCount : 0,
      failedCount: typeof data.failedCount === 'number' ? data.failedCount : 0,
      message: data.message ?? 'Direct SMS gateway did not confirm delivery.',
    };
  } catch {
    return {
      sent: false,
      status: 'failed',
      sentCount: 0,
      failedCount: cleanRecipients.length,
      message: 'Unable to reach SMS gateway endpoint. Use Open SMS Alert on your device.',
    };
  }
}

export async function requestAmbulanceDispatch(input: {
  incidentId: string;
  lat: number | null;
  lng: number | null;
  triggerSource: string;
  callbackPhone?: string;
  severityNote?: string;
  isTestEvent: boolean;
}): Promise<AmbulanceDispatchResult> {
  if (input.isTestEvent) {
    return {
      dispatched: false,
      status: 'skipped_test_event',
      dispatchReference: null,
      message: 'Ambulance dispatch skipped safely for test simulation events.',
    };
  }
  if (input.lat === null || input.lng === null) {
    return {
      dispatched: false,
      status: 'no_gps',
      dispatchReference: null,
      message: 'GPS location is required for automated ambulance dispatch. Call 112/911/108 directly.',
    };
  }

  try {
    const idToken = await auth.currentUser?.getIdToken().catch(() => null);
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (idToken) headers.Authorization = `Bearer ${idToken}`;

    const res = await fetch('/api/emergency/ambulance-dispatch', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        incidentId: input.incidentId,
        lat: input.lat,
        lng: input.lng,
        triggerSource: input.triggerSource,
        callbackPhone: input.callbackPhone,
        severityNote: input.severityNote,
        isTestEvent: false,
      }),
    });
    const data = (await res.json()) as Partial<AmbulanceDispatchResult>;
    return {
      dispatched: Boolean(data.dispatched),
      status: data.status ?? (res.ok ? 'dispatched' : 'dispatch_failed'),
      dispatchReference: typeof data.dispatchReference === 'string' ? data.dispatchReference : null,
      message: data.message ?? 'Automated ambulance dispatch API is not connected.',
    };
  } catch {
    return {
      dispatched: false,
      status: 'dispatch_failed',
      dispatchReference: null,
      message: 'Unable to reach ambulance dispatch endpoint. Call 112/911/108 directly.',
    };
  }
}

export async function requestEmergencyVoiceCall(input: {
  incidentId?: string;
  recipients: string[];
  message?: string;
  triggerSource?: 'manual_sos' | 'crash_detection';
  autoCallConsent?: boolean;
  maxRetries?: number;
  voicemailEnabled?: boolean;
  resend?: boolean;
  isTestEvent: boolean;
}): Promise<VoiceCallDispatchResult> {
  if (input.isTestEvent) {
    return {
      called: false,
      status: 'skipped_test_event',
      calledCount: 0,
      failedCount: 0,
      calls: [],
      message: 'Automated voice calls skipped safely for test simulation events.',
    };
  }

  if (input.triggerSource === 'crash_detection' && input.autoCallConsent !== true) {
    return {
      called: false,
      status: 'consent_required',
      calledCount: 0,
      failedCount: 0,
      calls: [],
      message:
        'Automatic emergency calling skipped — enable explicit consent in Smart Crash Detection settings.',
    };
  }

  const cleanRecipients = input.recipients
    .map((r) => r.replace(/[\s()-]/g, ''))
    .filter((r) => /^\+?[0-9]{7,15}$/.test(r));

  if (cleanRecipients.length === 0) {
    return {
      called: false,
      status: 'no_contacts',
      calledCount: 0,
      failedCount: 0,
      calls: [],
      message: 'No valid emergency contact phone numbers saved for automated voice calling.',
    };
  }

  try {
    const idToken = await auth.currentUser?.getIdToken().catch(() => null);
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (idToken) headers.Authorization = `Bearer ${idToken}`;

    const res = await fetch('/api/emergency/voice-call', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        incidentId: input.incidentId,
        recipients: cleanRecipients,
        message: input.message || DEFAULT_EMERGENCY_VOICE_MESSAGE,
        triggerSource: input.triggerSource || 'manual_sos',
        autoCallConsent: Boolean(input.autoCallConsent),
        maxRetries: input.maxRetries ?? 1,
        voicemailEnabled: input.voicemailEnabled !== false,
        resend: Boolean(input.resend),
        isTestEvent: false,
      }),
    });
    const data = (await res.json()) as Partial<VoiceCallDispatchResult>;
    return {
      called: Boolean(data.called),
      status: data.status ?? (res.ok ? 'called' : 'failed'),
      incidentId: typeof data.incidentId === 'string' ? data.incidentId : input.incidentId,
      calledCount: typeof data.calledCount === 'number' ? data.calledCount : 0,
      failedCount: typeof data.failedCount === 'number' ? data.failedCount : 0,
      calls: Array.isArray(data.calls) ? (data.calls as EmergencyCallRecord[]) : [],
      message: data.message ?? 'Automated voice call could not be placed.',
    };
  } catch {
    return {
      called: false,
      status: 'failed',
      calledCount: 0,
      failedCount: cleanRecipients.length,
      calls: [],
      message: 'Unable to reach voice call endpoint. Call 112 or your saved contacts directly.',
    };
  }
}

export async function fetchEmergencyCallStatus(incidentId: string): Promise<{
  found: boolean;
  cancelled: boolean;
  calls: EmergencyCallRecord[];
}> {
  if (!incidentId) return { found: false, cancelled: false, calls: [] };
  try {
    const idToken = await auth.currentUser?.getIdToken().catch(() => null);
    const headers: Record<string, string> = {};
    if (idToken) headers.Authorization = `Bearer ${idToken}`;
    const res = await fetch(`/api/emergency/call-status/${encodeURIComponent(incidentId)}`, {
      headers,
      cache: 'no-store',
    });
    if (!res.ok) return { found: false, cancelled: false, calls: [] };
    const data = (await res.json()) as {
      found?: boolean;
      cancelled?: boolean;
      calls?: EmergencyCallRecord[];
    };
    return {
      found: Boolean(data.found),
      cancelled: Boolean(data.cancelled),
      calls: Array.isArray(data.calls) ? data.calls : [],
    };
  } catch {
    return { found: false, cancelled: false, calls: [] };
  }
}

export async function cancelEmergencyCalls(incidentId: string): Promise<{
  cancelled: boolean;
  cancelledCalls: number;
  message: string;
}> {
  if (!incidentId) {
    return { cancelled: false, cancelledCalls: 0, message: 'No active call session to cancel.' };
  }
  try {
    const idToken = await auth.currentUser?.getIdToken().catch(() => null);
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (idToken) headers.Authorization = `Bearer ${idToken}`;
    const res = await fetch(`/api/emergency/call-cancel/${encodeURIComponent(incidentId)}`, {
      method: 'POST',
      headers,
    });
    const data = (await res.json()) as {
      cancelled?: boolean;
      cancelledCalls?: number;
      message?: string;
    };
    return {
      cancelled: Boolean(data.cancelled),
      cancelledCalls: typeof data.cancelledCalls === 'number' ? data.cancelledCalls : 0,
      message: data.message ?? 'Cancellation request processed.',
    };
  } catch {
    return {
      cancelled: false,
      cancelledCalls: 0,
      message: 'Could not reach server to cancel in-flight calls.',
    };
  }
}
