import 'dotenv/config';
import express, { type Request, type Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { GoogleGenAI } from '@google/genai';

const GEMINI_SEVERITY_MODEL = 'gemini-helium';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';

const OPEN_METEO_ENDPOINT = 'https://api.open-meteo.com/v1/forecast';
const OPENWEATHER_ENDPOINT = 'https://api.openweathermap.org/data/2.5/weather';
const UPSTREAM_TIMEOUT_MS = 7000;
const CACHE_TTL_MS = 3 * 60 * 1000;
const MAX_CACHE_ENTRIES = 500;
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX_REQUESTS = 30;

interface NormalizedWeather {
  lat: number;
  lng: number;
  source: 'Open-Meteo' | 'OpenWeatherMap';
  condition: string;
  weatherCode: number | null;
  temperatureC: number | null;
  rainfallMm: number | null;
  windSpeedKmh: number | null;
  visibilityMeters: number | null;
  rainProbabilityPct: number | null;
  isHeavyRain: boolean;
  isRaining: boolean;
  isFog: boolean;
  isThunderstorm: boolean;
  isStrongWind: boolean;
  observedAt: string | null;
  updatedAt: string;
}

interface CacheEntry {
  expiresAt: number;
  data: NormalizedWeather;
}

const weatherCache = new Map<string, CacheEntry>();
const rateLimitBuckets = new Map<string, { count: number; resetAt: number }>();

function getClientIp(req: Request): string {
  return req.ip || req.socket.remoteAddress || 'unknown';
}

function getFirebaseWebApiKey(): string {
  const fromEnv = (process.env.FIREBASE_WEB_API_KEY || '').trim();
  if (fromEnv) return fromEnv;
  try {
    const configPath = path.resolve(__dirname, 'firebase-applet-config.json');
    if (fs.existsSync(configPath)) {
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8')) as { apiKey?: unknown };
      if (typeof parsed.apiKey === 'string' && parsed.apiKey.trim()) {
        return parsed.apiKey.trim();
      }
    }
  } catch {
    // Ignore unreadable config; verification will fail closed.
  }
  return '';
}

interface VerifiedCaller {
  uid: string;
  emailVerified: boolean;
}

async function verifyFirebaseIdToken(req: Request): Promise<
  | { ok: true; caller: VerifiedCaller }
  | { ok: false; status: 401 | 403 | 503; message: string }
> {
  const authHeader = req.headers.authorization;
  if (typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
    return { ok: false, status: 401, message: 'Authentication required to dispatch notifications.' };
  }
  const idToken = authHeader.slice('Bearer '.length).trim();
  if (!idToken || idToken.length > 4096) {
    return { ok: false, status: 401, message: 'Invalid authentication token.' };
  }

  const apiKey = getFirebaseWebApiKey();
  if (!apiKey) {
    return {
      ok: false,
      status: 503,
      message: 'Server authentication verification is not configured.',
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const lookupRes = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken }),
        signal: controller.signal,
      }
    );
    if (!lookupRes.ok) {
      return { ok: false, status: 401, message: 'Authentication token could not be verified.' };
    }
    const payload = (await lookupRes.json()) as {
      users?: Array<{ localId?: unknown; emailVerified?: unknown; disabled?: unknown }>;
    };
    const user = payload.users?.[0];
    if (!user || typeof user.localId !== 'string' || !user.localId || user.disabled === true) {
      return { ok: false, status: 401, message: 'Invalid or disabled user account.' };
    }
    if (user.emailVerified !== true) {
      return {
        ok: false,
        status: 403,
        message: 'A verified email address is required to trigger RescueMesh notifications.',
      };
    }
    return { ok: true, caller: { uid: user.localId, emailVerified: true } };
  } catch {
    return {
      ok: false,
      status: 503,
      message: 'Unable to verify authentication token right now.',
    };
  } finally {
    clearTimeout(timer);
  }
}

function isRateLimited(ip: string): boolean {
  const now = Date.now();
  const bucket = rateLimitBuckets.get(ip);
  if (!bucket || now >= bucket.resetAt) {
    if (rateLimitBuckets.size > 1000) {
      for (const [k, v] of rateLimitBuckets.entries()) {
        if (now >= v.resetAt) rateLimitBuckets.delete(k);
      }
    }
    rateLimitBuckets.set(ip, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    return false;
  }
  if (bucket.count >= RATE_LIMIT_MAX_REQUESTS) {
    return true;
  }
  bucket.count += 1;
  return false;
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function describeWmoCode(code: number | null): {
  label: string;
  isFog: boolean;
  isRaining: boolean;
  isHeavyRain: boolean;
  isThunderstorm: boolean;
} {
  if (code === null) {
    return { label: 'Unknown condition', isFog: false, isRaining: false, isHeavyRain: false, isThunderstorm: false };
  }
  const map: Record<number, { label: string; isFog?: boolean; isRaining?: boolean; isHeavyRain?: boolean; isThunderstorm?: boolean }> = {
    0: { label: 'Clear sky' },
    1: { label: 'Mainly clear' },
    2: { label: 'Partly cloudy' },
    3: { label: 'Overcast' },
    45: { label: 'Fog', isFog: true },
    48: { label: 'Depositing rime fog', isFog: true },
    51: { label: 'Light drizzle', isRaining: true },
    53: { label: 'Moderate drizzle', isRaining: true },
    55: { label: 'Dense drizzle', isRaining: true },
    56: { label: 'Light freezing drizzle', isRaining: true },
    57: { label: 'Dense freezing drizzle', isRaining: true },
    61: { label: 'Slight rain', isRaining: true },
    63: { label: 'Moderate rain', isRaining: true },
    65: { label: 'Heavy rain', isRaining: true, isHeavyRain: true },
    66: { label: 'Light freezing rain', isRaining: true },
    67: { label: 'Heavy freezing rain', isRaining: true, isHeavyRain: true },
    71: { label: 'Slight snow fall' },
    73: { label: 'Moderate snow fall' },
    75: { label: 'Heavy snow fall' },
    77: { label: 'Snow grains' },
    80: { label: 'Slight rain showers', isRaining: true },
    81: { label: 'Moderate rain showers', isRaining: true },
    82: { label: 'Violent rain showers', isRaining: true, isHeavyRain: true },
    85: { label: 'Slight snow showers' },
    86: { label: 'Heavy snow showers' },
    95: { label: 'Thunderstorm', isRaining: true, isHeavyRain: true, isThunderstorm: true },
    96: { label: 'Thunderstorm with slight hail', isRaining: true, isHeavyRain: true, isThunderstorm: true },
    99: { label: 'Thunderstorm with heavy hail', isRaining: true, isHeavyRain: true, isThunderstorm: true },
  };
  const found = map[code];
  if (!found) {
    return { label: `Weather code ${code}`, isFog: false, isRaining: false, isHeavyRain: false, isThunderstorm: false };
  }
  return {
    label: found.label,
    isFog: Boolean(found.isFog),
    isRaining: Boolean(found.isRaining),
    isHeavyRain: Boolean(found.isHeavyRain),
    isThunderstorm: Boolean(found.isThunderstorm),
  };
}

function findMatchingHourlyIndex(times: unknown, targetTime: string | null): number {
  if (!Array.isArray(times) || times.length === 0) return -1;
  if (targetTime) {
    const exact = times.findIndex((t) => t === targetTime);
    if (exact !== -1) return exact;
    const hourPrefix = targetTime.slice(0, 13);
    const sameHour = times.findIndex((t) => typeof t === 'string' && t.startsWith(hourPrefix));
    if (sameHour !== -1) return sameHour;
  }
  return 0;
}

async function fetchJsonWithTimeout(url: URL): Promise<Record<string, unknown>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      method: 'GET',
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    if (!response.ok) {
      throw new Error(`Upstream weather provider returned HTTP ${response.status}`);
    }
    const data: unknown = await response.json();
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error('Upstream weather provider returned invalid payload');
    }
    return data as Record<string, unknown>;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchFromOpenMeteo(lat: number, lng: number): Promise<NormalizedWeather> {
  const url = new URL(OPEN_METEO_ENDPOINT);
  url.searchParams.set('latitude', lat.toFixed(4));
  url.searchParams.set('longitude', lng.toFixed(4));
  url.searchParams.set(
    'current',
    'temperature_2m,precipitation,rain,showers,weather_code,wind_speed_10m'
  );
  url.searchParams.set('hourly', 'precipitation_probability,visibility');
  url.searchParams.set('wind_speed_unit', 'kmh');
  url.searchParams.set('timezone', 'GMT');
  url.searchParams.set('forecast_days', '1');

  const raw = await fetchJsonWithTimeout(url);
  const current = (raw.current && typeof raw.current === 'object'
    ? raw.current
    : null) as Record<string, unknown> | null;

  if (!current) {
    throw new Error('Missing current observation from Open-Meteo');
  }

  const hourly = (raw.hourly && typeof raw.hourly === 'object'
    ? raw.hourly
    : null) as Record<string, unknown> | null;
  const observedAt = typeof current.time === 'string' ? `${current.time}Z` : null;
  const hourIndex = hourly
    ? findMatchingHourlyIndex(hourly.time, typeof current.time === 'string' ? current.time : null)
    : -1;

  const weatherCode = finiteOrNull(current.weather_code);
  const wmo = describeWmoCode(weatherCode);

  const rainPart = finiteOrNull(current.rain);
  const showersPart = finiteOrNull(current.showers);
  const precipPart = finiteOrNull(current.precipitation);
  const rainfallMm =
    precipPart !== null
      ? precipPart
      : rainPart !== null || showersPart !== null
      ? (rainPart ?? 0) + (showersPart ?? 0)
      : null;

  const windSpeedKmh = finiteOrNull(current.wind_speed_10m);
  const temperatureC = finiteOrNull(current.temperature_2m);

  let visibilityMeters: number | null = null;
  let rainProbabilityPct: number | null = null;
  if (hourly && hourIndex >= 0) {
    if (Array.isArray(hourly.visibility)) {
      visibilityMeters = finiteOrNull(hourly.visibility[hourIndex]);
    }
    if (Array.isArray(hourly.precipitation_probability)) {
      rainProbabilityPct = finiteOrNull(hourly.precipitation_probability[hourIndex]);
    }
  }

  const isHeavyRain = wmo.isHeavyRain || (rainfallMm !== null && rainfallMm >= 7.5);
  const isRaining = wmo.isRaining || isHeavyRain || (rainfallMm !== null && rainfallMm >= 0.2);
  const isFog = wmo.isFog || (visibilityMeters !== null && visibilityMeters < 1000);
  const isStrongWind = windSpeedKmh !== null && windSpeedKmh >= 40;

  return {
    lat,
    lng,
    source: 'Open-Meteo',
    condition: wmo.label,
    weatherCode,
    temperatureC,
    rainfallMm,
    windSpeedKmh,
    visibilityMeters,
    rainProbabilityPct,
    isHeavyRain,
    isRaining,
    isFog,
    isThunderstorm: wmo.isThunderstorm,
    isStrongWind,
    observedAt,
    updatedAt: new Date().toISOString(),
  };
}

async function fetchFromOpenWeatherMap(
  lat: number,
  lng: number,
  apiKey: string
): Promise<NormalizedWeather> {
  const url = new URL(OPENWEATHER_ENDPOINT);
  url.searchParams.set('lat', lat.toFixed(4));
  url.searchParams.set('lon', lng.toFixed(4));
  url.searchParams.set('units', 'metric');
  url.searchParams.set('appid', apiKey);

  const raw = await fetchJsonWithTimeout(url);
  const main = (raw.main && typeof raw.main === 'object'
    ? raw.main
    : null) as Record<string, unknown> | null;
  const wind = (raw.wind && typeof raw.wind === 'object'
    ? raw.wind
    : null) as Record<string, unknown> | null;
  const rain = (raw.rain && typeof raw.rain === 'object'
    ? raw.rain
    : null) as Record<string, unknown> | null;
  const weatherArr = Array.isArray(raw.weather) ? raw.weather : [];
  const primary =
    weatherArr.length > 0 && typeof weatherArr[0] === 'object' && weatherArr[0] !== null
      ? (weatherArr[0] as Record<string, unknown>)
      : null;

  const weatherCode = primary ? finiteOrNull(primary.id) : null;
  const rawDesc = primary && typeof primary.description === 'string' ? primary.description : 'Unknown condition';
  const condition = rawDesc.charAt(0).toUpperCase() + rawDesc.slice(1);

  const temperatureC = main ? finiteOrNull(main.temp) : null;
  const windMs = wind ? finiteOrNull(wind.speed) : null;
  const windSpeedKmh = windMs !== null ? Math.round(windMs * 3.6 * 10) / 10 : null;
  const visibilityMeters = finiteOrNull(raw.visibility);
  const rainfallMm = rain
    ? finiteOrNull(rain['1h']) ?? (finiteOrNull(rain['3h']) !== null ? Number((Number(rain['3h']) / 3).toFixed(2)) : null)
    : 0;

  const isThunderstorm = weatherCode !== null && weatherCode >= 200 && weatherCode < 300;
  const isHeavyRain =
    isThunderstorm ||
    (weatherCode !== null && [502, 503, 504, 522, 531].includes(weatherCode)) ||
    (rainfallMm !== null && rainfallMm >= 7.5);
  const isRaining =
    isHeavyRain ||
    (weatherCode !== null && weatherCode >= 300 && weatherCode < 600) ||
    (rainfallMm !== null && rainfallMm >= 0.2);
  const isFog =
    (weatherCode !== null && [701, 711, 721, 741].includes(weatherCode)) ||
    (visibilityMeters !== null && visibilityMeters < 1000);
  const isStrongWind = windSpeedKmh !== null && windSpeedKmh >= 40;

  const dtSec = finiteOrNull(raw.dt);

  return {
    lat,
    lng,
    source: 'OpenWeatherMap',
    condition,
    weatherCode,
    temperatureC,
    rainfallMm,
    windSpeedKmh,
    visibilityMeters,
    rainProbabilityPct: null,
    isHeavyRain,
    isRaining,
    isFog,
    isThunderstorm,
    isStrongWind,
    observedAt: dtSec !== null ? new Date(dtSec * 1000).toISOString() : null,
    updatedAt: new Date().toISOString(),
  };
}

function setCachedWeather(key: string, data: NormalizedWeather): void {
  const now = Date.now();
  if (weatherCache.size >= MAX_CACHE_ENTRIES) {
    for (const [k, v] of weatherCache.entries()) {
      if (now >= v.expiresAt) weatherCache.delete(k);
    }
    if (weatherCache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = weatherCache.keys().next().value;
      if (oldestKey) weatherCache.delete(oldestKey);
    }
  }
  weatherCache.set(key, { expiresAt: now + CACHE_TTL_MS, data });
}

async function startServer(): Promise<void> {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    if (IS_PROD) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
  });

  app.get('/api/weather', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');

    const ip = getClientIp(req);
    if (isRateLimited(ip)) {
      res.status(429).json({
        error: 'Too many weather requests. Please wait a moment and try again.',
        code: 'rate_limited',
      });
      return;
    }

    const latRaw = typeof req.query.lat === 'string' ? req.query.lat.trim() : '';
    const lngRaw = typeof req.query.lng === 'string' ? req.query.lng.trim() : '';
    if (!latRaw || !lngRaw) {
      res.status(400).json({
        error: 'Latitude and longitude query parameters are required.',
        code: 'invalid_coordinates',
      });
      return;
    }

    const lat = Number(latRaw);
    const lng = Number(lngRaw);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      res.status(400).json({
        error: 'Coordinates must be valid finite numbers (lat -90..90, lng -180..180).',
        code: 'invalid_coordinates',
      });
      return;
    }

    const configuredProvider = (process.env.WEATHER_PROVIDER || '').trim().toLowerCase();
    const apiKey = (process.env.WEATHER_API_KEY || '').trim();
    const useOpenWeather =
      configuredProvider === 'openweathermap' || (configuredProvider === '' && apiKey.length > 0);

    if (configuredProvider === 'openweathermap' && apiKey.length === 0) {
      res.status(503).json({
        error: 'Weather API key is not configured on the server.',
        code: 'weather_api_unconfigured',
      });
      return;
    }

    const cacheKey = `${useOpenWeather ? 'owm' : 'om'}:${lat.toFixed(2)}:${lng.toFixed(2)}`;
    const cached = weatherCache.get(cacheKey);
    if (cached && Date.now() < cached.expiresAt) {
      res.status(200).json({ ...cached.data, cached: true });
      return;
    }

    try {
      const data = useOpenWeather
        ? await fetchFromOpenWeatherMap(lat, lng, apiKey)
        : await fetchFromOpenMeteo(lat, lng);
      setCachedWeather(cacheKey, data);
      res.status(200).json({ ...data, cached: false });
    } catch {
      res.status(503).json({
        error: 'Real-time weather information is currently unavailable from the weather API.',
        code: 'weather_unavailable',
      });
    }
  });

  // Helper to resolve operator-configured Python ML service URL securely (never from client input)
  function getConfiguredMlBaseUrl(): URL | null {
    const raw = (process.env.ML_SERVICE_URL || '').trim();
    if (!raw) return null;
    try {
      const parsed = new URL(raw);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
      return parsed;
    } catch {
      return null;
    }
  }

  function getGeminiClient(): GoogleGenAI | null {
    const apiKey = (process.env.GEMINI_API_KEY || '').trim();
    if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') return null;
    return new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
  }

  function clampFinite(val: unknown, min: number, max: number): number | null {
    if (typeof val !== 'number' || !Number.isFinite(val)) return null;
    if (val < min || val > max) return null;
    return val;
  }

  app.get('/api/crash-severity/status', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    if (isRateLimited(getClientIp(req))) {
      res.status(429).json({ available: false, status: 'rate_limited', message: 'Too many requests.' });
      return;
    }

    const baseUrl = getConfiguredMlBaseUrl();
    if (baseUrl) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3500);
      try {
        const healthUrl = new URL('/health', baseUrl);
        const mlRes = await fetch(healthUrl, { signal: controller.signal });
        if (mlRes.ok) {
          const data = (await mlRes.json()) as Record<string, unknown>;
          if (Boolean(data.model_loaded)) {
            res.status(200).json({
              available: true,
              status: 'ready',
              modelVersion: typeof data.model_version === 'string' ? data.model_version : 'python-ml',
              message: 'Trained Python ML model connected.',
            });
            return;
          }
        }
      } catch {
        // Fall through to check Gemini AI model availability
      } finally {
        clearTimeout(timer);
      }
    }

    if (getGeminiClient()) {
      res.status(200).json({
        available: true,
        status: 'ready',
        modelVersion: GEMINI_SEVERITY_MODEL,
        message: 'Gemini AI crash severity model connected.',
      });
      return;
    }

    res.status(200).json({
      available: false,
      status: 'model_not_connected',
      modelVersion: null,
      message: 'AI model not connected',
    });
  });

  app.post('/api/crash-severity', express.json({ limit: '16kb' }), async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');

    if (isRateLimited(getClientIp(req))) {
      res.status(429).json({
        available: false,
        status: 'rate_limited',
        message: 'Too many analysis requests. Please wait a moment.',
      });
      return;
    }

    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body)
      ? (req.body as Record<string, unknown>)
      : null;
    if (!body) {
      res.status(400).json({
        available: false,
        status: 'invalid_payload',
        message: 'Valid JSON feature payload is required.',
      });
      return;
    }

    const peakAccelMs2 = clampFinite(body.peakAccelMs2, 0, 500);
    const avgAccelMs2 = clampFinite(body.avgAccelMs2 ?? 0, 0, 500);
    const jerkMs3 = clampFinite(body.jerkMs3 ?? 0, 0, 5000);
    const peakGyroDegPerSec = clampFinite(body.peakGyroDegPerSec ?? 0, 0, 2000);
    const angularEnergy = clampFinite(body.angularEnergy ?? 0, 0, 5000);
    const durationMs = clampFinite(body.durationMs ?? 1000, 0, 60000);

    if (
      peakAccelMs2 === null ||
      avgAccelMs2 === null ||
      jerkMs3 === null ||
      peakGyroDegPerSec === null ||
      angularEnergy === null ||
      durationMs === null
    ) {
      res.status(400).json({
        available: false,
        status: 'invalid_payload',
        message: 'Motion sensor feature values are missing or out of bounds.',
      });
      return;
    }

    const signalsTriggered = Array.isArray(body.signalsTriggered)
      ? body.signalsTriggered
          .filter((item): item is string => typeof item === 'string')
          .map((item) => item.trim().slice(0, 60))
          .slice(0, 16)
      : [];

    let audioPayload: Record<string, unknown> | null = null;
    if (body.audio && typeof body.audio === 'object' && !Array.isArray(body.audio)) {
      const a = body.audio as Record<string, unknown>;
      const rms = clampFinite(a.rms, 0, 2);
      const peakAmplitude = clampFinite(a.peakAmplitude, 0, 2);
      const zcr = clampFinite(a.zcr, 0, 1);
      const spectralCentroidHz = clampFinite(a.spectralCentroidHz, 0, 24000);
      const highFreqRatio = clampFinite(a.highFreqRatio, 0, 1);
      const spectralFlatness = clampFinite(a.spectralFlatness, 0, 1);
      const mfcc = Array.isArray(a.mfcc)
        ? a.mfcc
            .slice(0, 13)
            .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 1000)
        : [];
      if (
        rms !== null &&
        peakAmplitude !== null &&
        zcr !== null &&
        spectralCentroidHz !== null &&
        highFreqRatio !== null &&
        spectralFlatness !== null
      ) {
        audioPayload = {
          rms,
          peakAmplitude,
          zcr,
          spectralCentroidHz,
          highFreqRatio,
          spectralFlatness,
          mfcc,
        };
      }
    }

    const baseUrl = getConfiguredMlBaseUrl();
    if (baseUrl) {
      const apiKey = (process.env.ML_SERVICE_API_KEY || '').trim();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      try {
        const predictUrl = new URL('/predict', baseUrl);
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        };
        if (apiKey) headers['X-API-Key'] = apiKey;

        const mlRes = await fetch(predictUrl, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            peakAccelMs2,
            avgAccelMs2,
            jerkMs3,
            peakGyroDegPerSec,
            angularEnergy,
            durationMs,
            signalsTriggered,
            audio: audioPayload,
          }),
          signal: controller.signal,
        });

        if (mlRes.ok) {
          const raw = (await mlRes.json()) as Record<string, unknown>;
          const severity = raw.severity;
          const confidence = clampFinite(raw.confidence, 0, 1);
          if (
            (severity === 'Minor' || severity === 'Moderate' || severity === 'Severe') &&
            confidence !== null
          ) {
            res.status(200).json({
              available: true,
              status: 'available',
              severity,
              confidence,
              detectedSignals: Array.isArray(raw.detected_signals)
                ? raw.detected_signals.filter((s): s is string => typeof s === 'string').slice(0, 20)
                : signalsTriggered,
              analyzedAt: typeof raw.analyzed_at === 'string' ? raw.analyzed_at : new Date().toISOString(),
              modelVersion: typeof raw.model_version === 'string' ? raw.model_version : 'python-ml',
              message: 'Experimental crash severity estimation only — not a medical diagnosis.',
            });
            return;
          }
        }
      } catch {
        // Fall through to Gemini AI model if configured
      } finally {
        clearTimeout(timer);
      }
    }

    const ai = getGeminiClient();
    if (!ai) {
      res.status(503).json({
        available: false,
        status: 'model_not_connected',
        severity: null,
        confidence: null,
        detectedSignals: signalsTriggered,
        analyzedAt: new Date().toISOString(),
        modelVersion: null,
        message: 'AI model not connected',
      });
      return;
    }

    try {
      const featureSummary = {
        peakAccelMs2,
        avgAccelMs2,
        jerkMs3,
        peakGyroDegPerSec,
        angularEnergy,
        durationMs,
        signalsTriggered,
        audio: audioPayload,
      };

      const interaction = await ai.interactions.create({
        model: GEMINI_SEVERITY_MODEL,
        store: false,
        generation_config: { thinking_level: 'low' },
        system_instruction:
          'You are a vehicle collision telemetry classifier. Estimate experimental crash severity strictly from accelerometer, gyroscope, jerk, angular energy, duration, and optional acoustic features. Classify as "Minor", "Moderate", or "Severe" with a calibrated confidence score between 0.0 and 1.0 (lower confidence when signals are weak, contradictory, or missing audio). Typical reference points: Minor (<18 m/s^2 peak accel, low rotation/jerk), Moderate (18-32 m/s^2 peak accel or notable rotation/jerk/impact sound), Severe (>32 m/s^2 peak accel, very high jerk, rollover-level rotation >=250 deg/s, or combined high-energy + impact/glass cues). Return concise detected_signals labels and a one-sentence plain-English rationale. Never claim a confirmed injury or medical diagnosis.',
        input: `Classify this telemetry snapshot:\n${JSON.stringify(featureSummary)}`,
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: {
            type: 'object',
            properties: {
              severity: {
                type: 'string',
                enum: ['Minor', 'Moderate', 'Severe'],
              },
              confidence: {
                type: 'number',
                description: 'Confidence score between 0 and 1.',
              },
              detected_signals: {
                type: 'array',
                items: { type: 'string' },
              },
              rationale: {
                type: 'string',
                description: 'One-sentence explanation referencing sensor values.',
              },
            },
            required: ['severity', 'confidence', 'detected_signals'],
          },
        },
      });

      const rawText = (interaction.output_text ?? '').trim();
      if (!rawText) {
        res.status(503).json({
          available: false,
          status: 'model_not_connected',
          severity: null,
          confidence: null,
          detectedSignals: signalsTriggered,
          analyzedAt: new Date().toISOString(),
          modelVersion: null,
          message: 'Gemini AI returned an empty response. Please try again.',
        });
        return;
      }

      const parsed = JSON.parse(rawText) as Record<string, unknown>;
      const severity = parsed.severity;
      const confidence = clampFinite(parsed.confidence, 0, 1);
      if (
        (severity !== 'Minor' && severity !== 'Moderate' && severity !== 'Severe') ||
        confidence === null
      ) {
        res.status(503).json({
          available: false,
          status: 'model_not_connected',
          severity: null,
          confidence: null,
          detectedSignals: signalsTriggered,
          analyzedAt: new Date().toISOString(),
          modelVersion: null,
          message: 'Gemini AI returned an invalid severity payload. Please try again.',
        });
        return;
      }

      const detectedSignals = Array.isArray(parsed.detected_signals)
        ? parsed.detected_signals
            .filter((s): s is string => typeof s === 'string')
            .map((s) => s.trim().slice(0, 60))
            .filter(Boolean)
            .slice(0, 16)
        : signalsTriggered;

      const rationale =
        typeof parsed.rationale === 'string' && parsed.rationale.trim().length > 0
          ? parsed.rationale.trim().slice(0, 260)
          : null;

      res.status(200).json({
        available: true,
        status: 'available',
        severity,
        confidence,
        detectedSignals: detectedSignals.length > 0 ? detectedSignals : signalsTriggered,
        rationale,
        analyzedAt: new Date().toISOString(),
        modelVersion: GEMINI_SEVERITY_MODEL,
        message: 'Experimental Gemini AI crash severity estimation only — not a medical diagnosis.',
      });
    } catch {
      res.status(503).json({
        available: false,
        status: 'model_not_connected',
        severity: null,
        confidence: null,
        detectedSignals: signalsTriggered,
        analyzedAt: new Date().toISOString(),
        modelVersion: null,
        message: 'Gemini AI severity service is temporarily unavailable. Please try again.',
      });
    }
  });

  // RescueMesh server-side FCM notification status & dispatch endpoint
  app.get('/api/rescuemesh/fcm-status', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    if (isRateLimited(getClientIp(req))) {
      res.status(429).json({ configured: false, status: 'rate_limited', message: 'Too many requests.' });
      return;
    }
    const projectId = (process.env.FCM_PROJECT_ID || '').trim();
    const accessToken = (process.env.FCM_ACCESS_TOKEN || '').trim();
    const configured = projectId.length > 0 && accessToken.length > 0;
    res.status(200).json({
      configured,
      status: configured ? 'configured' : 'not_configured',
      message: configured
        ? 'Server-side FCM HTTP v1 credentials are configured.'
        : 'Server-side FCM push credentials are not configured. Real-time Firestore dispatch alerts remain active.',
    });
  });

  app.post('/api/rescuemesh/notify', express.json({ limit: '16kb' }), async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    if (isRateLimited(getClientIp(req))) {
      res.status(429).json({
        sent: false,
        fcmStatus: 'failed',
        message: 'Too many notification requests. Please wait a moment.',
      });
      return;
    }

    const authCheck = await verifyFirebaseIdToken(req);
    if (!authCheck.ok) {
      res.status(authCheck.status).json({
        sent: false,
        fcmStatus: 'failed',
        message: authCheck.message,
      });
      return;
    }

    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body)
      ? (req.body as Record<string, unknown>)
      : null;
    if (!body) {
      res.status(400).json({
        sent: false,
        fcmStatus: 'failed',
        message: 'Valid JSON payload is required.',
      });
      return;
    }

    const incidentId = typeof body.incidentId === 'string' ? body.incidentId.trim().slice(0, 128) : '';
    const lat = clampFinite(body.lat, -90, 90);
    const lng = clampFinite(body.lng, -180, 180);
    const radiusKm = clampFinite(body.radiusKm, 1, 50);
    const isTestEvent = Boolean(body.isTestEvent);
    const volunteerTokens = Array.isArray(body.tokens)
      ? body.tokens
          .filter((t): t is string => typeof t === 'string' && t.trim().length >= 20 && t.trim().length <= 512)
          .slice(0, 25)
      : [];

    if (!incidentId || !/^[a-zA-Z0-9_-]+$/.test(incidentId) || lat === null || lng === null || radiusKm === null) {
      res.status(400).json({
        sent: false,
        fcmStatus: 'failed',
        message: 'Valid incidentId, lat, lng, and radiusKm (1–50) are required.',
      });
      return;
    }

    const projectId = (process.env.FCM_PROJECT_ID || '').trim();
    const accessToken = (process.env.FCM_ACCESS_TOKEN || '').trim();

    if (!projectId || !accessToken) {
      res.status(200).json({
        sent: false,
        fcmStatus: 'not_configured',
        deliveredCount: 0,
        message:
          'FCM server credentials are not configured. Dispatch requests are still delivered in real time inside the RescueMesh Volunteer Dashboard.',
      });
      return;
    }

    if (volunteerTokens.length === 0) {
      res.status(200).json({
        sent: false,
        fcmStatus: 'no_tokens',
        deliveredCount: 0,
        message: 'No registered volunteer FCM push tokens were provided.',
      });
      return;
    }

    // Never include victim medical info, name, phone, or email in FCM payloads
    const title = isTestEvent
      ? 'LIFE LINK RescueMesh — TEST Alert'
      : 'LIFE LINK RescueMesh — Emergency Nearby';
    const messageBody = `Verified first-aid request within ${radiusKm} km near ${lat.toFixed(4)}, ${lng.toFixed(4)}. Open LIFE LINK to accept or decline.`;

    let deliveredCount = 0;
    for (const token of volunteerTokens) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      try {
        const fcmRes = await fetch(
          `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/messages:send`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              message: {
                token,
                notification: { title, body: messageBody },
                data: {
                  type: 'rescuemesh_dispatch',
                  incidentId,
                  lat: String(lat),
                  lng: String(lng),
                  isTestEvent: String(isTestEvent),
                },
              },
            }),
            signal: controller.signal,
          }
        );
        if (fcmRes.ok) deliveredCount += 1;
      } catch {
        // Count undelivered token silently; continue notifying remaining tokens
      } finally {
        clearTimeout(timer);
      }
    }

    res.status(200).json({
      sent: deliveredCount > 0,
      fcmStatus: deliveredCount > 0 ? 'sent' : 'failed',
      deliveredCount,
      message:
        deliveredCount > 0
          ? `FCM push notification sent to ${deliveredCount} volunteer device(s).`
          : 'FCM push delivery failed; real-time Firestore dispatch requests remain active.',
    });
  });

  // Direct SMS Gateway (Twilio), Automated Emergency Calling, Status Tracking, Retries & Voicemail
  const DEFAULT_EMERGENCY_VOICE_MESSAGE =
    'Emergency Alert! An accident has been detected involving your emergency contact. Immediate assistance may be required. Their current GPS location is available through the LIFE LINK emergency alert. Please respond immediately.';
  const DUPLICATE_ALERT_WINDOW_MS = 2 * 60 * 1000;
  const MAX_TRACKED_INCIDENTS = 200;
  const CALL_RETRY_DELAY_MS = 4000;

  type NormalizedCallStatus = 'Initiated' | 'Ringing' | 'Answered' | 'Failed' | 'No Answer';

  interface TrackedCallRecord {
    callSid: string;
    to: string;
    status: NormalizedCallStatus;
    rawStatus: string;
    attempt: number;
    maxRetries: number;
    answeredBy: string | null;
    voicemailDelivered: boolean;
    errorMessage: string | null;
    updatedAt: string;
  }

  interface TrackedIncidentCalls {
    incidentId: string;
    ownerUid: string;
    spokenMessage: string;
    audioUrl: string | null;
    voicemailEnabled: boolean;
    maxRetries: number;
    cancelled: boolean;
    createdAtMs: number;
    lastDispatchAtMs: number;
    calls: Map<string, TrackedCallRecord>; // keyed by recipient phone
    sidToPhone: Map<string, string>;
    retryTimers: Set<ReturnType<typeof setTimeout>>;
  }

  const emergencyIncidentCalls = new Map<string, TrackedIncidentCalls>();
  const emergencySmsDedup = new Map<string, number>();

  function pruneEmergencyLedgers() {
    const now = Date.now();
    if (emergencySmsDedup.size > MAX_TRACKED_INCIDENTS * 2) {
      for (const [k, ts] of emergencySmsDedup.entries()) {
        if (now - ts > DUPLICATE_ALERT_WINDOW_MS * 10) emergencySmsDedup.delete(k);
      }
    }
    if (emergencyIncidentCalls.size > MAX_TRACKED_INCIDENTS) {
      const oldest = Array.from(emergencyIncidentCalls.entries()).sort(
        (a, b) => a[1].createdAtMs - b[1].createdAtMs
      );
      const removeCount = emergencyIncidentCalls.size - MAX_TRACKED_INCIDENTS;
      for (let i = 0; i < removeCount; i += 1) {
        const [id, rec] = oldest[i];
        for (const t of rec.retryTimers) clearTimeout(t);
        emergencyIncidentCalls.delete(id);
      }
    }
  }

  function getSmsConfig() {
    const accountSid = (process.env.TWILIO_ACCOUNT_SID || '').trim();
    const authToken = (process.env.TWILIO_AUTH_TOKEN || '').trim();
    const fromNumber = (process.env.TWILIO_FROM_NUMBER || '').trim();
    const configured = Boolean(accountSid && authToken && fromNumber);
    return { accountSid, authToken, fromNumber, configured };
  }

  function getPublicAppBaseUrl(): URL | null {
    const raw = (process.env.APP_URL || '').trim();
    if (!raw || raw === 'MY_APP_URL') return null;
    try {
      const parsed = new URL(raw);
      if (parsed.protocol === 'https:') return parsed;
      return null;
    } catch {
      return null;
    }
  }

  function getConfiguredVoiceAudioUrl(): string | null {
    const raw = (process.env.TWILIO_VOICE_AUDIO_URL || '').trim();
    if (!raw) return null;
    try {
      const parsed = new URL(raw);
      if (parsed.protocol === 'https:') return parsed.toString();
      return null;
    } catch {
      return null;
    }
  }

  function normalizeTwilioCallStatus(raw: string | null | undefined): NormalizedCallStatus {
    const s = (raw || '').toLowerCase().trim();
    if (s === 'ringing') return 'Ringing';
    if (s === 'in-progress' || s === 'completed' || s === 'answered') return 'Answered';
    if (s === 'busy' || s === 'no-answer' || s === 'canceled') return 'No Answer';
    if (s === 'failed') return 'Failed';
    return 'Initiated';
  }

  function isVoicemailConfirmedByProvider(answeredBy: string | null | undefined, rawStatus: string): boolean {
    const ab = (answeredBy || '').toLowerCase().trim();
    const st = (rawStatus || '').toLowerCase().trim();
    // Only confirm voicemail delivery when Twilio AMD explicitly reports the answering machine beep/message end
    // and the call actually connected/completed.
    return (
      (ab === 'machine_end_beep' || ab === 'machine_end_silence' || ab === 'machine_end_other') &&
      (st === 'in-progress' || st === 'completed' || st === 'answered')
    );
  }

  function buildEmergencyTwiml(spokenMessage: string, audioUrl: string | null): string {
    const safeMsg = escapeXml(spokenMessage);
    if (audioUrl) {
      const safeUrl = escapeXml(audioUrl);
      return `<Response><Play>${safeUrl}</Play><Pause length="1"/><Say voice="alice">${safeMsg}</Say></Response>`;
    }
    return `<Response><Say voice="alice">${safeMsg}</Say><Pause length="1"/><Say voice="alice">Repeating emergency alert. ${safeMsg}</Say></Response>`;
  }

  function verifyTwilioSignature(
    authToken: string,
    fullUrl: string,
    params: Record<string, unknown>,
    signatureHeader: string | undefined
  ): boolean {
    if (!authToken || !signatureHeader) return false;
    const keys = Object.keys(params).sort();
    let payload = fullUrl;
    for (const key of keys) {
      payload += key + String(params[key] ?? '');
    }
    const expected = crypto
      .createHmac('sha1', authToken)
      .update(payload, 'utf8')
      .digest('base64');
    const a = Buffer.from(expected, 'utf8');
    const b = Buffer.from(signatureHeader, 'utf8');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }

  function getAmbulanceDispatchUrl(): URL | null {
    const raw = (process.env.AMBULANCE_DISPATCH_URL || '').trim();
    if (!raw) return null;
    try {
      const parsed = new URL(raw);
      const isLocal =
        parsed.hostname === 'localhost' ||
        parsed.hostname === '127.0.0.1' ||
        parsed.hostname === '::1';
      if (parsed.protocol === 'https:' || (parsed.protocol === 'http:' && isLocal)) {
        return parsed;
      }
      return null;
    } catch {
      return null;
    }
  }

  async function placeSingleTwilioCall(params: {
    sms: { accountSid: string; authToken: string; fromNumber: string };
    to: string;
    incident: TrackedIncidentCalls;
    attempt: number;
  }): Promise<TrackedCallRecord> {
    const { sms, to, incident, attempt } = params;
    const twiml = buildEmergencyTwiml(incident.spokenMessage, incident.audioUrl);
    const basicAuth = Buffer.from(`${sms.accountSid}:${sms.authToken}`).toString('base64');
    const twilioCallsUrl = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sms.accountSid)}/Calls.json`;
    const publicBase = getPublicAppBaseUrl();

    const form = new URLSearchParams({
      To: to,
      From: sms.fromNumber,
      Twiml: twiml,
    });
    if (incident.voicemailEnabled) {
      form.set('MachineDetection', 'DetectMessageEnd');
      form.set('MachineDetectionTimeout', '20');
    }
    if (publicBase) {
      const callbackUrl = new URL('/api/emergency/voice-status', publicBase);
      callbackUrl.searchParams.set('incidentId', incident.incidentId);
      form.set('StatusCallback', callbackUrl.toString());
      form.set('StatusCallbackMethod', 'POST');
      form.append('StatusCallbackEvent', 'initiated');
      form.append('StatusCallbackEvent', 'ringing');
      form.append('StatusCallbackEvent', 'answered');
      form.append('StatusCallbackEvent', 'completed');
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const twRes = await fetch(twilioCallsUrl, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${basicAuth}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: form.toString(),
        signal: controller.signal,
      });
      if (!twRes.ok) {
        const failedRec: TrackedCallRecord = {
          callSid: `failed_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          to,
          status: 'Failed',
          rawStatus: `http_${twRes.status}`,
          attempt,
          maxRetries: incident.maxRetries,
          answeredBy: null,
          voicemailDelivered: false,
          errorMessage: `Twilio rejected call (HTTP ${twRes.status}).`,
          updatedAt: new Date().toISOString(),
        };
        incident.calls.set(to, failedRec);
        return failedRec;
      }
      const data = (await twRes.json()) as Record<string, unknown>;
      const callSid = typeof data.sid === 'string' ? data.sid : `call_${Date.now()}`;
      const rawStatus = typeof data.status === 'string' ? data.status : 'queued';
      const rec: TrackedCallRecord = {
        callSid,
        to,
        status: normalizeTwilioCallStatus(rawStatus),
        rawStatus,
        attempt,
        maxRetries: incident.maxRetries,
        answeredBy: null,
        voicemailDelivered: false,
        errorMessage: null,
        updatedAt: new Date().toISOString(),
      };
      incident.calls.set(to, rec);
      incident.sidToPhone.set(callSid, to);
      return rec;
    } catch {
      const failedRec: TrackedCallRecord = {
        callSid: `err_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        to,
        status: 'Failed',
        rawStatus: 'network_error',
        attempt,
        maxRetries: incident.maxRetries,
        answeredBy: null,
        voicemailDelivered: false,
        errorMessage: 'Network error placing call via Twilio.',
        updatedAt: new Date().toISOString(),
      };
      incident.calls.set(to, failedRec);
      return failedRec;
    } finally {
      clearTimeout(timer);
    }
  }

  function scheduleCallRetryIfEligible(incident: TrackedIncidentCalls, rec: TrackedCallRecord) {
    if (incident.cancelled) return;
    if (rec.status !== 'No Answer') return;
    if (rec.attempt >= rec.maxRetries + 1) return;
    const sms = getSmsConfig();
    if (!sms.configured) return;

    const timer = setTimeout(() => {
      incident.retryTimers.delete(timer);
      if (incident.cancelled) return;
      const latest = incident.calls.get(rec.to);
      if (!latest || latest.status === 'Answered' || latest.attempt > rec.attempt) return;
      void placeSingleTwilioCall({
        sms,
        to: rec.to,
        incident,
        attempt: rec.attempt + 1,
      });
    }, CALL_RETRY_DELAY_MS);
    incident.retryTimers.add(timer);
  }

  app.get('/api/emergency/dispatch-status', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    if (isRateLimited(getClientIp(req))) {
      res.status(429).json({
        smsConfigured: false,
        voiceCallConfigured: false,
        smsProvider: null,
        ambulanceDispatchConfigured: false,
        statusCallbackConfigured: false,
        prerecordedAudioConfigured: false,
        voicemailDetectionEnabled: false,
        message: 'Too many status requests.',
      });
      return;
    }
    const sms = getSmsConfig();
    const ambulanceUrl = getAmbulanceDispatchUrl();
    const ambulanceConfigured = Boolean(ambulanceUrl);
    const voiceConfigured = sms.configured;
    const statusCallbackConfigured = Boolean(sms.configured && getPublicAppBaseUrl());
    const prerecordedAudioConfigured = Boolean(getConfiguredVoiceAudioUrl());
    res.status(200).json({
      smsConfigured: sms.configured,
      voiceCallConfigured: voiceConfigured,
      smsProvider: sms.configured ? 'Twilio' : null,
      ambulanceDispatchConfigured: ambulanceConfigured,
      statusCallbackConfigured,
      prerecordedAudioConfigured,
      voicemailDetectionEnabled: voiceConfigured,
      message:
        sms.configured && ambulanceConfigured
          ? 'Direct SMS, automated voice calls, and ambulance dispatch API are connected.'
          : !sms.configured && !ambulanceConfigured
          ? 'Direct SMS / voice calling (Twilio) and ambulance dispatch API credentials are not configured on the server.'
          : !sms.configured
          ? 'Automated ambulance dispatch is connected; Twilio SMS/voice credentials are not configured.'
          : 'Twilio SMS & automated voice calls are connected; ambulance dispatch API URL is not configured.',
    });
  });

  function escapeXml(value: string): string {
    return value
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');
  }

  // TwiML generator endpoint for optional webhook-based Twilio call flows
  app.post('/api/emergency/voice-twiml', express.urlencoded({ extended: false }), (_req: Request, res: Response) => {
    const audioUrl = getConfiguredVoiceAudioUrl();
    res.setHeader('Content-Type', 'text/xml; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).send(buildEmergencyTwiml(DEFAULT_EMERGENCY_VOICE_MESSAGE, audioUrl));
  });

  // Twilio StatusCallback webhook — verifies X-Twilio-Signature, tracks status, confirms voicemail, schedules retries
  app.post('/api/emergency/voice-status', express.urlencoded({ extended: false }), (req: Request, res: Response) => {
    const sms = getSmsConfig();
    const publicBase = getPublicAppBaseUrl();
    const params =
      req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    if (sms.authToken && publicBase) {
      const fullUrl = new URL(req.originalUrl, publicBase).toString();
      const sig = req.header('X-Twilio-Signature');
      if (!verifyTwilioSignature(sms.authToken, fullUrl, params, sig)) {
        res.status(403).send('Invalid Twilio signature.');
        return;
      }
    }

    const incidentId =
      typeof req.query.incidentId === 'string'
        ? req.query.incidentId.trim().slice(0, 128)
        : '';
    const callSid = typeof params.CallSid === 'string' ? params.CallSid.trim() : '';
    const rawStatus = typeof params.CallStatus === 'string' ? params.CallStatus.trim() : '';
    const answeredBy =
      typeof params.AnsweredBy === 'string' && params.AnsweredBy.trim().length > 0
        ? params.AnsweredBy.trim().toLowerCase()
        : null;

    if (!incidentId || !callSid) {
      res.status(204).end();
      return;
    }

    const incident = emergencyIncidentCalls.get(incidentId);
    if (!incident) {
      res.status(204).end();
      return;
    }
    const phone = incident.sidToPhone.get(callSid);
    if (!phone) {
      res.status(204).end();
      return;
    }
    const existing = incident.calls.get(phone);
    if (!existing) {
      res.status(204).end();
      return;
    }

    const normalized = normalizeTwilioCallStatus(rawStatus);
    const updated: TrackedCallRecord = {
      ...existing,
      status: normalized,
      rawStatus: rawStatus || existing.rawStatus,
      answeredBy: answeredBy ?? existing.answeredBy,
      voicemailDelivered:
        existing.voicemailDelivered || isVoicemailConfirmedByProvider(answeredBy, rawStatus),
      updatedAt: new Date().toISOString(),
    };
    incident.calls.set(phone, updated);
    scheduleCallRetryIfEligible(incident, updated);
    res.status(204).end();
  });

  app.get('/api/emergency/call-status/:incidentId', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    if (isRateLimited(getClientIp(req))) {
      res.status(429).json({ found: false, calls: [], message: 'Too many status requests.' });
      return;
    }
    const authCheck = await verifyFirebaseIdToken(req);
    if (!authCheck.ok) {
      res.status(authCheck.status).json({ found: false, calls: [], message: authCheck.message });
      return;
    }
    const incidentId = (req.params.incidentId || '').trim().slice(0, 128);
    if (!incidentId || !/^[a-zA-Z0-9_-]+$/.test(incidentId)) {
      res.status(400).json({ found: false, calls: [], message: 'Invalid incidentId.' });
      return;
    }
    const incident = emergencyIncidentCalls.get(incidentId);
    if (!incident) {
      res.status(200).json({ found: false, cancelled: false, calls: [] });
      return;
    }
    if (incident.ownerUid !== authCheck.caller.uid) {
      res.status(403).json({ found: false, calls: [], message: 'Not authorized for this incident.' });
      return;
    }

    // Poll Twilio REST API directly for any non-terminal real call SIDs so status stays accurate
    // even in environments without public inbound webhooks.
    const sms = getSmsConfig();
    if (sms.configured) {
      const basicAuth = Buffer.from(`${sms.accountSid}:${sms.authToken}`).toString('base64');
      for (const rec of Array.from(incident.calls.values())) {
        if (
          !rec.callSid.startsWith('CA') ||
          rec.status === 'Answered' ||
          rec.status === 'Failed' ||
          (rec.status === 'No Answer' && rec.attempt >= rec.maxRetries + 1)
        ) {
          continue;
        }
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 5000);
        try {
          const pollUrl = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sms.accountSid)}/Calls/${encodeURIComponent(rec.callSid)}.json`;
          const pollRes = await fetch(pollUrl, {
            headers: { Authorization: `Basic ${basicAuth}` },
            signal: controller.signal,
          });
          if (pollRes.ok) {
            const data = (await pollRes.json()) as Record<string, unknown>;
            const rawStatus = typeof data.status === 'string' ? data.status : rec.rawStatus;
            const answeredBy =
              typeof data.answered_by === 'string' && data.answered_by.trim().length > 0
                ? data.answered_by.trim().toLowerCase()
                : rec.answeredBy;
            const updated: TrackedCallRecord = {
              ...rec,
              rawStatus,
              status: normalizeTwilioCallStatus(rawStatus),
              answeredBy,
              voicemailDelivered:
                rec.voicemailDelivered || isVoicemailConfirmedByProvider(answeredBy, rawStatus),
              updatedAt: new Date().toISOString(),
            };
            incident.calls.set(rec.to, updated);
            if (!getPublicAppBaseUrl()) {
              scheduleCallRetryIfEligible(incident, updated);
            }
          }
        } catch {
          // Keep last known status
        } finally {
          clearTimeout(timer);
        }
      }
    }

    res.status(200).json({
      found: true,
      cancelled: incident.cancelled,
      calls: Array.from(incident.calls.values()),
    });
  });

  app.post('/api/emergency/call-cancel/:incidentId', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const authCheck = await verifyFirebaseIdToken(req);
    if (!authCheck.ok) {
      res.status(authCheck.status).json({ cancelled: false, message: authCheck.message });
      return;
    }
    const incidentId = (req.params.incidentId || '').trim().slice(0, 128);
    const incident = emergencyIncidentCalls.get(incidentId);
    if (!incident) {
      res.status(200).json({ cancelled: false, cancelledCalls: 0, message: 'No active call job found.' });
      return;
    }
    if (incident.ownerUid !== authCheck.caller.uid) {
      res.status(403).json({ cancelled: false, message: 'Not authorized for this incident.' });
      return;
    }
    incident.cancelled = true;
    for (const timer of incident.retryTimers) clearTimeout(timer);
    incident.retryTimers.clear();

    let cancelledCalls = 0;
    const sms = getSmsConfig();
    if (sms.configured) {
      const basicAuth = Buffer.from(`${sms.accountSid}:${sms.authToken}`).toString('base64');
      for (const rec of incident.calls.values()) {
        if (!rec.callSid.startsWith('CA') || rec.status === 'Answered' || rec.status === 'Failed') {
          continue;
        }
        try {
          const url = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sms.accountSid)}/Calls/${encodeURIComponent(rec.callSid)}.json`;
          const cancelRes = await fetch(url, {
            method: 'POST',
            headers: {
              Authorization: `Basic ${basicAuth}`,
              'Content-Type': 'application/x-www-form-urlencoded',
            },
            body: new URLSearchParams({ Status: 'canceled' }).toString(),
          });
          if (cancelRes.ok) {
            cancelledCalls += 1;
            incident.calls.set(rec.to, {
              ...rec,
              status: 'No Answer',
              rawStatus: 'canceled',
              updatedAt: new Date().toISOString(),
            });
          }
        } catch {
          // Best-effort cancellation
        }
      }
    }

    res.status(200).json({
      cancelled: true,
      cancelledCalls,
      message: `Stopped pending retries and cancelled ${cancelledCalls} active call(s).`,
    });
  });

  app.post('/api/emergency/voice-call', express.json({ limit: '16kb' }), async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    if (isRateLimited(getClientIp(req))) {
      res.status(429).json({
        called: false,
        status: 'rate_limited',
        calledCount: 0,
        failedCount: 0,
        calls: [],
        message: 'Too many call requests. Please wait a moment.',
      });
      return;
    }

    const authCheck = await verifyFirebaseIdToken(req);
    if (!authCheck.ok) {
      res.status(authCheck.status).json({
        called: false,
        status: 'unauthorized',
        calledCount: 0,
        failedCount: 0,
        calls: [],
        message: authCheck.message,
      });
      return;
    }

    const body =
      req.body && typeof req.body === 'object' && !Array.isArray(req.body)
        ? (req.body as Record<string, unknown>)
        : null;
    if (!body) {
      res.status(400).json({
        called: false,
        status: 'invalid_payload',
        calledCount: 0,
        failedCount: 0,
        calls: [],
        message: 'Valid JSON payload is required.',
      });
      return;
    }

    if (body.isTestEvent === true) {
      res.status(200).json({
        called: false,
        status: 'skipped_test_event',
        calledCount: 0,
        failedCount: 0,
        calls: [],
        message: 'Automated voice calls skipped safely for test simulation events.',
      });
      return;
    }

    const triggerSource =
      typeof body.triggerSource === 'string' ? body.triggerSource.trim() : 'manual_sos';
    if (triggerSource === 'crash_detection' && body.autoCallConsent !== true) {
      res.status(403).json({
        called: false,
        status: 'consent_required',
        calledCount: 0,
        failedCount: 0,
        calls: [],
        message:
          'Automatic emergency calling requires explicit user consent in Smart Crash Detection settings.',
      });
      return;
    }

    const incidentIdRaw =
      typeof body.incidentId === 'string' ? body.incidentId.trim().slice(0, 128) : '';
    const incidentId =
      incidentIdRaw && /^[a-zA-Z0-9_-]+$/.test(incidentIdRaw)
        ? incidentIdRaw
        : `inc_${Date.now()}`;
    const resend = body.resend === true;

    const existingIncident = emergencyIncidentCalls.get(incidentId);
    if (
      existingIncident &&
      !resend &&
      existingIncident.ownerUid === authCheck.caller.uid &&
      Date.now() - existingIncident.lastDispatchAtMs < DUPLICATE_ALERT_WINDOW_MS
    ) {
      res.status(200).json({
        called: false,
        status: 'duplicate_suppressed',
        calledCount: 0,
        failedCount: 0,
        incidentId,
        calls: Array.from(existingIncident.calls.values()),
        message: 'Duplicate emergency voice alert suppressed within 2-minute window.',
      });
      return;
    }

    const rawRecipients = Array.isArray(body.recipients) ? body.recipients : [];
    const dispatchNum = (process.env.EMERGENCY_DISPATCH_NUMBER || '').replace(/[\s()-]/g, '').trim();
    const combined = dispatchNum ? [...rawRecipients, dispatchNum] : rawRecipients;
    const recipients = Array.from(
      new Set(
        combined
          .filter((r): r is string => typeof r === 'string')
          .map((r) => r.replace(/[\s()-]/g, ''))
          .filter((r) => /^\+?[0-9]{7,15}$/.test(r))
      )
    ).slice(0, 5);

    const spokenMessage =
      typeof body.message === 'string' && body.message.trim()
        ? body.message.trim().slice(0, 420)
        : DEFAULT_EMERGENCY_VOICE_MESSAGE;
    const maxRetries =
      typeof body.maxRetries === 'number' && Number.isFinite(body.maxRetries)
        ? Math.min(3, Math.max(0, Math.round(body.maxRetries)))
        : 1;
    const voicemailEnabled = body.voicemailEnabled !== false;

    if (recipients.length === 0) {
      res.status(400).json({
        called: false,
        status: 'invalid_payload',
        calledCount: 0,
        failedCount: 0,
        calls: [],
        message: 'No valid phone numbers provided for automated voice call.',
      });
      return;
    }

    const sms = getSmsConfig();
    if (!sms.configured) {
      res.status(503).json({
        called: false,
        status: 'voice_not_configured',
        calledCount: 0,
        failedCount: 0,
        calls: [],
        message:
          'Automated voice calling is not configured on the server (set TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, and TWILIO_FROM_NUMBER). Use Call 112 or quick-call buttons.',
      });
      return;
    }

    pruneEmergencyLedgers();
    const incident: TrackedIncidentCalls = existingIncident ?? {
      incidentId,
      ownerUid: authCheck.caller.uid,
      spokenMessage,
      audioUrl: getConfiguredVoiceAudioUrl(),
      voicemailEnabled,
      maxRetries,
      cancelled: false,
      createdAtMs: Date.now(),
      lastDispatchAtMs: Date.now(),
      calls: new Map(),
      sidToPhone: new Map(),
      retryTimers: new Set(),
    };
    incident.spokenMessage = spokenMessage;
    incident.audioUrl = getConfiguredVoiceAudioUrl();
    incident.voicemailEnabled = voicemailEnabled;
    incident.maxRetries = maxRetries;
    incident.cancelled = false;
    incident.lastDispatchAtMs = Date.now();
    emergencyIncidentCalls.set(incidentId, incident);

    const results: TrackedCallRecord[] = [];
    for (const to of recipients) {
      const rec = await placeSingleTwilioCall({
        sms,
        to,
        incident,
        attempt: 1,
      });
      results.push(rec);
    }

    const calledCount = results.filter((r) => r.status !== 'Failed').length;
    const failedCount = results.length - calledCount;

    res.status(calledCount > 0 ? 200 : 502).json({
      called: calledCount > 0,
      status: calledCount > 0 ? 'called' : 'failed',
      incidentId,
      calledCount,
      failedCount,
      calls: results,
      message:
        calledCount > 0
          ? `Automated voice call initiated to ${calledCount} contact(s)${failedCount > 0 ? ` (${failedCount} failed)` : ''}. Tracking live status.`
          : 'Automated voice calls failed. Use Call 112 or contact quick-dial buttons immediately.',
    });
  });

  app.post('/api/emergency/sms', express.json({ limit: '16kb' }), async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    if (isRateLimited(getClientIp(req))) {
      res.status(429).json({
        sent: false,
        status: 'rate_limited',
        sentCount: 0,
        failedCount: 0,
        message: 'Too many SMS requests. Please wait a moment.',
      });
      return;
    }

    const authCheck = await verifyFirebaseIdToken(req);
    if (!authCheck.ok) {
      res.status(authCheck.status).json({
        sent: false,
        status: 'unauthorized',
        sentCount: 0,
        failedCount: 0,
        message: authCheck.message,
      });
      return;
    }

    const body =
      req.body && typeof req.body === 'object' && !Array.isArray(req.body)
        ? (req.body as Record<string, unknown>)
        : null;
    if (!body) {
      res.status(400).json({
        sent: false,
        status: 'invalid_payload',
        sentCount: 0,
        failedCount: 0,
        message: 'Valid JSON payload is required.',
      });
      return;
    }

    if (body.isTestEvent === true) {
      res.status(200).json({
        sent: false,
        status: 'skipped_test_event',
        sentCount: 0,
        failedCount: 0,
        message: 'SMS skipped safely for test simulation events.',
      });
      return;
    }

    const incidentId =
      typeof body.incidentId === 'string' && /^[a-zA-Z0-9_-]+$/.test(body.incidentId.trim())
        ? body.incidentId.trim().slice(0, 128)
        : '';
    const resend = body.resend === true;
    if (incidentId && !resend) {
      const dedupKey = `${authCheck.caller.uid}:${incidentId}`;
      const lastSent = emergencySmsDedup.get(dedupKey);
      if (lastSent && Date.now() - lastSent < DUPLICATE_ALERT_WINDOW_MS) {
        res.status(200).json({
          sent: false,
          status: 'duplicate_suppressed',
          sentCount: 0,
          failedCount: 0,
          message: 'Duplicate emergency SMS suppressed within 2-minute window.',
        });
        return;
      }
      emergencySmsDedup.set(dedupKey, Date.now());
      pruneEmergencyLedgers();
    }

    const rawRecipients = Array.isArray(body.recipients) ? body.recipients : [];
    const recipients = Array.from(
      new Set(
        rawRecipients
          .filter((r): r is string => typeof r === 'string')
          .map((r) => r.replace(/[\s()-]/g, ''))
          .filter((r) => /^\+?[0-9]{7,15}$/.test(r))
      )
    ).slice(0, 5);

    const victimName =
      typeof body.victimName === 'string' && body.victimName.trim()
        ? body.victimName.trim().slice(0, 80)
        : 'LIFE LINK driver';
    const lat = clampFinite(body.lat, -90, 90);
    const lng = clampFinite(body.lng, -180, 180);
    const detectedAt =
      typeof body.detectedAt === 'string' && body.detectedAt.trim()
        ? body.detectedAt.trim().slice(0, 64)
        : new Date().toISOString();
    const callbackPhone =
      typeof body.callbackPhone === 'string' && body.callbackPhone.trim()
        ? body.callbackPhone.trim().slice(0, 24)
        : '';

    let messageText =
      typeof body.message === 'string' ? body.message.trim().slice(0, 640) : '';
    if (!messageText) {
      const gpsLine =
        lat !== null && lng !== null
          ? `GPS: ${lat.toFixed(5)}, ${lng.toFixed(5)} https://maps.google.com/?q=${lat.toFixed(5)},${lng.toFixed(5)}`
          : 'GPS: Unavailable';
      const callbackLine = callbackPhone ? ` Callback: ${callbackPhone}` : '';
      messageText = `LIFE LINK EMERGENCY ALERT: ${victimName} may have been in a vehicle accident. Time: ${detectedAt}. ${gpsLine}.${callbackLine} Please respond or call 112 immediately.`;
    }

    if (recipients.length === 0 || !messageText) {
      res.status(400).json({
        sent: false,
        status: 'invalid_payload',
        sentCount: 0,
        failedCount: 0,
        message: 'Provide at least one valid phone number and a non-empty SMS message.',
      });
      return;
    }

    const sms = getSmsConfig();
    if (!sms.configured) {
      res.status(503).json({
        sent: false,
        status: 'sms_not_configured',
        sentCount: 0,
        failedCount: 0,
        message:
          'Direct SMS gateway is not configured on the server (set TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, and TWILIO_FROM_NUMBER). Use Open SMS Alert to text from your device.',
      });
      return;
    }

    const basicAuth = Buffer.from(`${sms.accountSid}:${sms.authToken}`).toString('base64');
    const twilioUrl = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sms.accountSid)}/Messages.json`;

    let sentCount = 0;
    let failedCount = 0;
    for (const to of recipients) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 7000);
      try {
        const form = new URLSearchParams({
          To: to,
          From: sms.fromNumber,
          Body: messageText,
        });
        const twRes = await fetch(twilioUrl, {
          method: 'POST',
          headers: {
            Authorization: `Basic ${basicAuth}`,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: form.toString(),
          signal: controller.signal,
        });
        if (twRes.ok) sentCount += 1;
        else failedCount += 1;
      } catch {
        failedCount += 1;
      } finally {
        clearTimeout(timer);
      }
    }

    res.status(sentCount > 0 ? 200 : 502).json({
      sent: sentCount > 0,
      status: sentCount > 0 ? 'sent' : 'failed',
      sentCount,
      failedCount,
      message:
        sentCount > 0
          ? `Direct SMS sent to ${sentCount} contact(s)${failedCount > 0 ? ` (${failedCount} failed)` : ''}.`
          : 'Twilio SMS delivery failed for all recipients. Use Open SMS Alert on your device.',
    });
  });

  app.post('/api/emergency/ambulance-dispatch', express.json({ limit: '16kb' }), async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    if (isRateLimited(getClientIp(req))) {
      res.status(429).json({
        dispatched: false,
        status: 'rate_limited',
        dispatchReference: null,
        message: 'Too many dispatch requests. Please wait a moment.',
      });
      return;
    }

    const authCheck = await verifyFirebaseIdToken(req);
    if (!authCheck.ok) {
      res.status(authCheck.status).json({
        dispatched: false,
        status: 'unauthorized',
        dispatchReference: null,
        message: authCheck.message,
      });
      return;
    }

    const body =
      req.body && typeof req.body === 'object' && !Array.isArray(req.body)
        ? (req.body as Record<string, unknown>)
        : null;
    if (!body) {
      res.status(400).json({
        dispatched: false,
        status: 'invalid_payload',
        dispatchReference: null,
        message: 'Valid JSON payload is required.',
      });
      return;
    }

    if (body.isTestEvent === true) {
      res.status(200).json({
        dispatched: false,
        status: 'skipped_test_event',
        dispatchReference: null,
        message: 'Ambulance dispatch skipped safely for test simulation events.',
      });
      return;
    }

    const incidentId =
      typeof body.incidentId === 'string' ? body.incidentId.trim().slice(0, 128) : '';
    const lat = clampFinite(body.lat, -90, 90);
    const lng = clampFinite(body.lng, -180, 180);
    const triggerSource =
      typeof body.triggerSource === 'string' ? body.triggerSource.trim().slice(0, 48) : 'manual_sos';
    const callbackPhone =
      typeof body.callbackPhone === 'string'
        ? body.callbackPhone.replace(/[\s()-]/g, '').slice(0, 20)
        : '';
    const severityNote =
      typeof body.severityNote === 'string' ? body.severityNote.trim().slice(0, 120) : '';

    if (!incidentId || !/^[a-zA-Z0-9_-]+$/.test(incidentId) || lat === null || lng === null) {
      res.status(400).json({
        dispatched: false,
        status: 'invalid_payload',
        dispatchReference: null,
        message: 'Valid incidentId, lat, and lng are required for ambulance dispatch.',
      });
      return;
    }

    const dispatchUrl = getAmbulanceDispatchUrl();
    if (!dispatchUrl) {
      res.status(503).json({
        dispatched: false,
        status: 'dispatch_not_configured',
        dispatchReference: null,
        message:
          'Automated ambulance dispatch API is not connected on the server (set AMBULANCE_DISPATCH_URL). Call 112/911/108 directly.',
      });
      return;
    }

    const apiKey = (process.env.AMBULANCE_DISPATCH_API_KEY || '').trim();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 7000);
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      };
      if (apiKey) {
        headers['X-API-Key'] = apiKey;
        headers.Authorization = `Bearer ${apiKey}`;
      }
      const dispatchRes = await fetch(dispatchUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          source: 'LIFE_LINK',
          incidentId,
          reporterUid: authCheck.caller.uid,
          location: { lat, lng },
          triggerSource,
          callbackPhone: /^\+?[0-9]{7,15}$/.test(callbackPhone) ? callbackPhone : null,
          severityNote: severityNote || null,
          timestamp: new Date().toISOString(),
        }),
        signal: controller.signal,
      });

      if (!dispatchRes.ok) {
        res.status(502).json({
          dispatched: false,
          status: 'dispatch_failed',
          dispatchReference: null,
          message: 'External ambulance dispatch API rejected the request. Call 112/911/108 immediately.',
        });
        return;
      }

      let dispatchReference: string | null = null;
      try {
        const data = (await dispatchRes.json()) as Record<string, unknown>;
        if (typeof data.dispatchId === 'string') dispatchReference = data.dispatchId.slice(0, 80);
        else if (typeof data.reference === 'string') dispatchReference = data.reference.slice(0, 80);
        else if (typeof data.id === 'string') dispatchReference = data.id.slice(0, 80);
      } catch {
        dispatchReference = null;
      }

      res.status(200).json({
        dispatched: true,
        status: 'dispatched',
        dispatchReference,
        message: dispatchReference
          ? `Ambulance dispatch request accepted (Ref: ${dispatchReference}).`
          : 'Ambulance dispatch request accepted by connected EMS API.',
      });
    } catch {
      res.status(502).json({
        dispatched: false,
        status: 'dispatch_failed',
        dispatchReference: null,
        message: 'Could not reach automated ambulance dispatch API. Call 112/911/108 immediately.',
      });
    } finally {
      clearTimeout(timer);
    }
  });

  // ============================================================================
  // Intelligent Road Risk Prediction & Prevention — Live OSM / OSRM / Nominatim
  // ============================================================================
  const OVERPASS_ENDPOINTS = [
    'https://overpass.openstreetmap.fr/api/interpreter',
    'https://overpass-api.de/api/interpreter',
  ];
  const OSRM_BASE_URL = 'https://router.project-osrm.org/route/v1/driving';
  const NOMINATIM_SEARCH_URL = 'https://nominatim.openstreetmap.org/search';
  const ROAD_INTEL_USER_AGENT = 'LIFE-LINK-RoadRisk/1.0 (+https://lifelink.safety)';
  const ROAD_INTEL_CACHE_TTL_MS = 3 * 60 * 1000;
  const GEOCODE_CACHE_TTL_MS = 15 * 60 * 1000;
  const MAX_INTEL_CACHE_ENTRIES = 250;

  interface RoadIntelCacheEntry<T> {
    expiresAt: number;
    data: T;
  }

  const roadScanCache = new Map<string, RoadIntelCacheEntry<Record<string, unknown>>>();
  const geocodeCache = new Map<string, RoadIntelCacheEntry<Array<Record<string, unknown>>>>();

  function setBoundedCache<T>(
    map: Map<string, RoadIntelCacheEntry<T>>,
    key: string,
    data: T,
    ttlMs: number
  ) {
    const now = Date.now();
    if (map.size >= MAX_INTEL_CACHE_ENTRIES) {
      for (const [k, v] of map.entries()) {
        if (now >= v.expiresAt) map.delete(k);
      }
      if (map.size >= MAX_INTEL_CACHE_ENTRIES) {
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

  interface DetectedCurveHazard {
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
  }

  function analyzePolylineCurves(
    points: Array<{ lat: number; lng: number }>,
    idPrefix: string,
    roadName: string | null,
    speedLimitKmh: number | null,
    minSpacingM = 75
  ): DetectedCurveHazard[] {
    const curves: DetectedCurveHazard[] = [];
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

      // Approximate turning radius R ≈ avgSegment / (2 * sin(turn/2))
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

  async function queryOverpassJson(query: string): Promise<Record<string, unknown>> {
    let lastError: Error | null = null;
    for (const endpoint of OVERPASS_ENDPOINTS) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 9000);
      try {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Accept: 'application/json',
            'User-Agent': ROAD_INTEL_USER_AGENT,
          },
          body: new URLSearchParams({ data: query }).toString(),
          signal: controller.signal,
        });
        if (!res.ok) {
          lastError = new Error(`Overpass HTTP ${res.status}`);
          continue;
        }
        const text = await res.text();
        if (!text.trim().startsWith('{')) {
          lastError = new Error('Overpass returned non-JSON payload');
          continue;
        }
        const parsed = JSON.parse(text) as Record<string, unknown>;
        if (parsed && Array.isArray(parsed.elements)) {
          return parsed;
        }
        lastError = new Error('Overpass response missing elements');
      } catch (err) {
        lastError = err instanceof Error ? err : new Error('Overpass query failed');
      } finally {
        clearTimeout(timer);
      }
    }
    throw lastError ?? new Error('Overpass unavailable');
  }

  app.get('/api/road-intel/scan', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    if (isRateLimited(getClientIp(req))) {
      res.status(429).json({
        available: false,
        status: 'rate_limited',
        message: 'Too many road intelligence scans. Please wait a moment.',
      });
      return;
    }

    const lat = Number(typeof req.query.lat === 'string' ? req.query.lat.trim() : '');
    const lng = Number(typeof req.query.lng === 'string' ? req.query.lng.trim() : '');
    const radiusRaw = Number(typeof req.query.radiusM === 'string' ? req.query.radiusM.trim() : '1200');
    if (
      !Number.isFinite(lat) ||
      !Number.isFinite(lng) ||
      lat < -90 ||
      lat > 90 ||
      lng < -180 ||
      lng > 180
    ) {
      res.status(400).json({
        available: false,
        status: 'invalid_coordinates',
        message: 'Valid latitude and longitude are required.',
      });
      return;
    }
    const radiusM = Number.isFinite(radiusRaw)
      ? Math.min(2200, Math.max(300, Math.round(radiusRaw)))
      : 1200;

    const cacheKey = `${lat.toFixed(3)}:${lng.toFixed(3)}:${radiusM}`;
    const cached = roadScanCache.get(cacheKey);
    if (cached && Date.now() < cached.expiresAt) {
      res.status(200).json({ ...cached.data, cached: true });
      return;
    }

    const query = `[out:json][timeout:8];(
      nwr(around:${radiusM},${lat.toFixed(5)},${lng.toFixed(5)})["amenity"~"^(school|college|kindergarten|university|hospital|clinic|nursing_home)$"];
      node(around:${radiusM},${lat.toFixed(5)},${lng.toFixed(5)})["highway"~"^(crossing|motorway_junction)$"];
      way(around:${Math.min(radiusM, 1400)},${lat.toFixed(5)},${lng.toFixed(5)})["highway"~"^(motorway|motorway_link|trunk|trunk_link|primary|primary_link|secondary|secondary_link|tertiary|residential|unclassified|service)$"];
    );out tags center geom 250;`;

    try {
      const osm = await queryOverpassJson(query);
      const elements = Array.isArray(osm.elements)
        ? (osm.elements as Array<Record<string, unknown>>)
        : [];

      const hazards: Array<Record<string, unknown>> = [];
      const roadSegments: Array<{
        id: string;
        name: string | null;
        highway: string;
        speedLimitKmh: number | null;
        lanes: number | null;
        widthM: number | null;
        surface: string | null;
        distanceM: number;
      }> = [];
      const seenKeys = new Set<string>();

      const pushHazard = (h: Record<string, unknown>, dedupKey: string) => {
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

        // Sensitive zones (schools, colleges, hospitals, crossings)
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
          const lanes = lanesNum !== null && Number.isFinite(lanesNum) && lanesNum > 0 && lanesNum <= 16 ? Math.round(lanesNum) : null;
          const surface = typeof tags.surface === 'string' ? tags.surface.trim().toLowerCase().slice(0, 40) : null;

          if (pts.length > 0) {
            let minD = Infinity;
            for (const p of pts) {
              const d = haversineMeters(lat, lng, p.lat, p.lng);
              if (d < minD) minD = d;
            }
            roadSegments.push({
              id: `way_${idNum}`,
              name,
              highway,
              speedLimitKmh,
              lanes,
              widthM,
              surface,
              distanceM: Math.round(minD),
            });

            // Highway entry/exit/merging ramps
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

            // Narrow road detection from verified width or lane count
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

            // Poorly lit / unlit road detection (only when explicitly tagged lit=no in OSM)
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

            // Unpaved / poor surface detection
            if (surface && ['unpaved', 'gravel', 'dirt', 'sand', 'mud', 'cobblestone', 'ground', 'earth'].includes(surface)) {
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

            // Mathematical road curvature analysis
            if (pts.length >= 3) {
              const detectedCurves = analyzePolylineCurves(pts, `osm_${idNum}`, name, speedLimitKmh, 90);
              for (const curve of detectedCurves) {
                pushHazard(
                  {
                    id: curve.id,
                    type: curve.kind,
                    title: curve.title,
                    lat: curve.lat,
                    lng: curve.lng,
                    severity: curve.severity,
                    source: 'OpenStreetMap Geometry (Live)',
                    isDemo: false,
                    isVerified: true,
                    turnAngleDeg: curve.turnAngleDeg,
                    estimatedRadiusM: curve.estimatedRadiusM,
                    detail: `${curve.turnAngleDeg}° turn (est. ${curve.estimatedRadiusM} m radius) computed from live road geometry.`,
                    speedLimitKmh: curve.speedLimitKmh,
                    advisorySpeedCapKmh: curve.estimatedRadiusM <= 25 ? 25 : curve.estimatedRadiusM <= 45 ? 35 : 45,
                  },
                  `curve_${curve.lat.toFixed(4)}_${curve.lng.toFixed(4)}`
                );
              }
            }
          }
        }
      }

      // Find nearest road segment & nearest verified speed limit
      roadSegments.sort((a, b) => a.distanceM - b.distanceM);
      const nearestRoad = roadSegments[0] ?? null;
      const nearestWithSpeed =
        roadSegments.find((s) => s.speedLimitKmh !== null && s.distanceM <= 180) ?? null;

      const payload: Record<string, unknown> = {
        available: true,
        status: 'ready',
        source: 'OpenStreetMap Overpass (Live)',
        scannedAt: new Date().toISOString(),
        center: { lat, lng },
        radiusM,
        nearestRoadName: nearestRoad?.name ?? null,
        nearestHighwayType: nearestRoad?.highway ?? null,
        verifiedSpeedLimitKmh: nearestWithSpeed?.speedLimitKmh ?? null,
        verifiedSpeedLimitRoad: nearestWithSpeed?.name ?? nearestWithSpeed?.highway ?? null,
        roadSegmentCount: roadSegments.length,
        hazards: hazards.slice(0, 80),
        cached: false,
      };

      setBoundedCache(roadScanCache, cacheKey, payload, ROAD_INTEL_CACHE_TTL_MS);
      res.status(200).json(payload);
    } catch {
      res.status(503).json({
        available: false,
        status: 'unavailable',
        source: 'OpenStreetMap Overpass',
        message: 'Live OpenStreetMap road geometry service is temporarily unavailable. Do not assume unverified roads are safe.',
        hazards: [],
      });
    }
  });

  function formatManeuverInstruction(
    type: string,
    modifier: string | undefined,
    roadName: string
  ): string {
    const mod = modifier ? modifier.replace(/_/g, ' ') : '';
    const onto = roadName ? ` onto ${roadName}` : '';
    if (type === 'depart') return `Head ${mod || 'forward'}${roadName ? ` on ${roadName}` : ''}`;
    if (type === 'arrive') return 'Arrive at destination';
    if (type === 'turn') return `Turn ${mod || 'ahead'}${onto}`;
    if (type === 'continue') return `Continue ${mod || 'straight'}${onto}`;
    if (type === 'merge') return `Merge ${mod ? `${mod} ` : ''}${onto}`.trim();
    if (type === 'on ramp') return `Take highway entry ramp ${mod ? `(${mod})` : ''}${onto}`.trim();
    if (type === 'off ramp') return `Take highway exit ramp ${mod ? `(${mod})` : ''}${onto}`.trim();
    if (type === 'fork') return `Keep ${mod || 'lane'} at fork${onto}`;
    if (type === 'roundabout' || type === 'rotary') return `Enter roundabout${onto}`;
    if (type === 'end of road') return `At end of road, turn ${mod || 'ahead'}${onto}`;
    if (type === 'new name') return `Continue${onto}`;
    return `${type.charAt(0).toUpperCase() + type.slice(1)}${mod ? ` ${mod}` : ''}${onto}`;
  }

  function nearestRouteDistanceKm(
    targetLat: number,
    targetLng: number,
    cumKm: number[],
    points: Array<{ lat: number; lng: number }>
  ): number {
    let bestIdx = 0;
    let bestD = Infinity;
    for (let i = 0; i < points.length; i += 1) {
      const d = haversineMeters(targetLat, targetLng, points[i].lat, points[i].lng);
      if (d < bestD) {
        bestD = d;
        bestIdx = i;
      }
    }
    return Number((cumKm[bestIdx] ?? 0).toFixed(2));
  }

  app.post('/api/road-intel/route', express.json({ limit: '16kb' }), async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    if (isRateLimited(getClientIp(req))) {
      res.status(429).json({
        available: false,
        status: 'rate_limited',
        message: 'Too many route analysis requests. Please wait a moment.',
      });
      return;
    }

    const body =
      req.body && typeof req.body === 'object' && !Array.isArray(req.body)
        ? (req.body as Record<string, unknown>)
        : null;
    const orig = body?.origin as Record<string, unknown> | undefined;
    const dest = body?.destination as Record<string, unknown> | undefined;
    const origLat = clampFinite(orig?.lat, -90, 90);
    const origLng = clampFinite(orig?.lng, -180, 180);
    const destLat = clampFinite(dest?.lat, -90, 90);
    const destLng = clampFinite(dest?.lng, -180, 180);
    if (origLat === null || origLng === null || destLat === null || destLng === null) {
      res.status(400).json({
        available: false,
        status: 'invalid_payload',
        message: 'Valid origin and destination coordinates are required.',
      });
      return;
    }

    const waypointsRaw = Array.isArray(body?.waypoints) ? body.waypoints.slice(0, 2) : [];
    const coordParts = [`${origLng.toFixed(6)},${origLat.toFixed(6)}`];
    for (const wp of waypointsRaw) {
      if (wp && typeof wp === 'object') {
        const wLat = clampFinite((wp as Record<string, unknown>).lat, -90, 90);
        const wLng = clampFinite((wp as Record<string, unknown>).lng, -180, 180);
        if (wLat !== null && wLng !== null) {
          coordParts.push(`${wLng.toFixed(6)},${wLat.toFixed(6)}`);
        }
      }
    }
    coordParts.push(`${destLng.toFixed(6)},${destLat.toFixed(6)}`);

    const url = new URL(`${OSRM_BASE_URL}/${coordParts.join(';')}`);
    url.searchParams.set('alternatives', 'true');
    url.searchParams.set('overview', 'full');
    url.searchParams.set('geometries', 'geojson');
    url.searchParams.set('steps', 'true');

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 9000);
    try {
      const osrmRes = await fetch(url, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'User-Agent': ROAD_INTEL_USER_AGENT,
        },
        signal: controller.signal,
      });
      if (!osrmRes.ok) {
        res.status(503).json({
          available: false,
          status: 'unavailable',
          message: 'Live road routing service returned an error.',
          routes: [],
        });
        return;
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
        res.status(503).json({
          available: false,
          status: 'no_route',
          message: 'No driving road route found between those locations.',
          routes: [],
        });
        return;
      }

      const analyzedRoutes = data.routes.slice(0, 3).map((route, idx) => {
        const rawCoords = Array.isArray(route.geometry?.coordinates)
          ? route.geometry!.coordinates!
          : [];
        const points = rawCoords
          .filter((c) => Array.isArray(c) && typeof c[0] === 'number' && typeof c[1] === 'number')
          .map((c) => ({ lat: c[1], lng: c[0] }));

        // Cumulative route distance per vertex (in km)
        const cumKm: number[] = [0];
        for (let i = 1; i < points.length; i += 1) {
          cumKm.push(
            cumKm[i - 1] +
              haversineMeters(points[i - 1].lat, points[i - 1].lng, points[i].lat, points[i].lng) /
                1000
          );
        }

        const curvesRaw = analyzePolylineCurves(points, `osrm_r${idx}`, null, null, 120);
        const curves = curvesRaw.map((c) => ({
          ...c,
          distanceAlongRouteKm: nearestRouteDistanceKm(c.lat, c.lng, cumKm, points),
        }));

        const mergeHazards: Array<Record<string, unknown>> = [];
        const roadNames: string[] = [];
        const seenRoads = new Set<string>();
        const turns: Array<Record<string, unknown>> = [];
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
            const stepDistM = typeof step.distance === 'number' && Number.isFinite(step.distance) ? Math.round(step.distance) : 0;
            const stepDurSec = typeof step.duration === 'number' && Number.isFinite(step.duration) ? Math.round(step.duration) : 0;

            if (loc && Array.isArray(loc) && loc.length >= 2) {
              const instruction = formatManeuverInstruction(mType, modifier, roadName);
              turns.push({
                instruction,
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
                    mType === 'off ramp'
                      ? 'highway_exit'
                      : mType === 'on ramp' || mType === 'merge' || mType === 'fork'
                      ? 'highway_merge'
                      : 'highway_exit',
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

        // Send a manageable geometry array for map polyline rendering
        const stepSize = Math.max(1, Math.ceil(points.length / 320));
        const sampledPath = points.filter((_, i) => i % stepSize === 0 || i === points.length - 1);

        return {
          routeIndex: idx,
          label: idx === 0 ? 'Primary Route' : `Alternative ${idx}`,
          distanceKm: Number((((route.distance ?? 0) / 1000)).toFixed(2)),
          durationSec: Math.round(route.duration ?? 0),
          path: sampledPath,
          roadNames,
          turns: turns.slice(0, 30),
          curves,
          mergeHazards: mergeHazards.slice(0, 20),
          source: 'OSRM (OpenStreetMap Live)',
        };
      });

      res.status(200).json({
        available: true,
        status: 'ready',
        source: 'OSRM (OpenStreetMap Live)',
        routes: analyzedRoutes,
      });
    } catch {
      res.status(503).json({
        available: false,
        status: 'unavailable',
        message: 'Could not reach live road routing service.',
        routes: [],
      });
    } finally {
      clearTimeout(timer);
    }
  });

  app.get('/api/road-intel/geocode', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    if (isRateLimited(getClientIp(req))) {
      res.status(429).json({ available: false, results: [], message: 'Too many search requests.' });
      return;
    }
    const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 120) : '';
    if (q.length < 2) {
      res.status(400).json({ available: false, results: [], message: 'Enter at least 2 characters.' });
      return;
    }

    const nearLatRaw = typeof req.query.nearLat === 'string' ? Number(req.query.nearLat) : NaN;
    const nearLngRaw = typeof req.query.nearLng === 'string' ? Number(req.query.nearLng) : NaN;
    const hasBias =
      Number.isFinite(nearLatRaw) &&
      Number.isFinite(nearLngRaw) &&
      nearLatRaw >= -90 &&
      nearLatRaw <= 90 &&
      nearLngRaw >= -180 &&
      nearLngRaw <= 180;

    const cacheKey = `${q.toLowerCase()}:${hasBias ? `${nearLatRaw.toFixed(1)},${nearLngRaw.toFixed(1)}` : 'global'}`;
    const cached = geocodeCache.get(cacheKey);
    if (cached && Date.now() < cached.expiresAt) {
      res.status(200).json({ available: true, results: cached.data, cached: true });
      return;
    }

    const photonUrl = new URL('https://photon.komoot.io/api/');
    photonUrl.searchParams.set('q', q);
    photonUrl.searchParams.set('limit', '6');
    photonUrl.searchParams.set('lang', 'en');
    if (hasBias) {
      photonUrl.searchParams.set('lat', nearLatRaw.toFixed(4));
      photonUrl.searchParams.set('lon', nearLngRaw.toFixed(4));
    }
    const photonCtrl = new AbortController();
    const photonTimer = setTimeout(() => photonCtrl.abort(), 5000);
    try {
      const pRes = await fetch(photonUrl, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'User-Agent': ROAD_INTEL_USER_AGENT,
        },
        signal: photonCtrl.signal,
      });
      if (pRes.ok) {
        const geo = (await pRes.json()) as {
          features?: Array<{
            properties?: Record<string, unknown>;
            geometry?: { coordinates?: [number, number] };
          }>;
        };
        const pResults = (Array.isArray(geo.features) ? geo.features : [])
          .map((f) => {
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
            const cat = (
              typeof props.osm_value === 'string'
                ? props.osm_value
                : typeof props.type === 'string'
                ? props.type
                : ''
            ).replace(/_/g, ' ');
            const distanceKm = hasBias
              ? Number((haversineMeters(nearLatRaw, nearLngRaw, latVal, lngVal) / 1000).toFixed(1))
              : null;
            return {
              name: (nameRaw || uniqueParts[0] || address).slice(0, 80),
              address,
              label: address,
              category: cat,
              lat: latVal,
              lng: lngVal,
              distanceKm,
            };
          })
          .filter((r): r is NonNullable<typeof r> => r !== null);
        if (pResults.length > 0) {
          setBoundedCache(geocodeCache, cacheKey, pResults, GEOCODE_CACHE_TTL_MS);
          res.status(200).json({ available: true, results: pResults, cached: false });
          return;
        }
      }
    } catch {
      // Fall through to Nominatim fallback
    } finally {
      clearTimeout(photonTimer);
    }

    const url = new URL(NOMINATIM_SEARCH_URL);
    url.searchParams.set('format', 'jsonv2');
    url.searchParams.set('limit', '6');
    url.searchParams.set('addressdetails', '1');
    url.searchParams.set('q', q);
    if (hasBias) {
      // Soft viewbox bias (~55 km around user) without restricting global searches
      const d = 0.5;
      url.searchParams.set(
        'viewbox',
        `${(nearLngRaw - d).toFixed(3)},${(nearLatRaw + d).toFixed(3)},${(nearLngRaw + d).toFixed(3)},${(nearLatRaw - d).toFixed(3)}`
      );
      url.searchParams.set('bounded', '0');
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 7000);
    try {
      const nRes = await fetch(url, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'User-Agent': ROAD_INTEL_USER_AGENT,
        },
        signal: controller.signal,
      });
      if (!nRes.ok) {
        res.status(503).json({ available: false, results: [], message: 'Place search temporarily unavailable.' });
        return;
      }
      const raw = (await nRes.json()) as Array<Record<string, unknown>>;
      const results = (Array.isArray(raw) ? raw : [])
        .map((item) => {
          const displayName = typeof item.display_name === 'string' ? item.display_name.trim() : '';
          const rawName = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : '';
          const firstSegment = displayName.split(',')[0]?.trim() || displayName;
          const placeName = (rawName || firstSegment).slice(0, 80);
          const address = displayName.slice(0, 180);
          const cat = typeof item.type === 'string' ? item.type.replace(/_/g, ' ') : '';
          const latVal = Number(item.lat);
          const lngVal = Number(item.lon);
          const distanceKm =
            hasBias && Number.isFinite(latVal) && Number.isFinite(lngVal)
              ? Number((haversineMeters(nearLatRaw, nearLngRaw, latVal, lngVal) / 1000).toFixed(1))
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
        .filter((r) => r.address && Number.isFinite(r.lat) && Number.isFinite(r.lng));

      setBoundedCache(geocodeCache, cacheKey, results, GEOCODE_CACHE_TTL_MS);
      res.status(200).json({ available: true, results, cached: false });
    } catch {
      res.status(503).json({ available: false, results: [], message: 'Could not reach place search service.' });
    } finally {
      clearTimeout(timer);
    }
  });

  if (!IS_PROD) {
    process.env.DISABLE_HMR = 'true';
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        ws: false,
        watch: null,
      },
      appType: 'spa',
    });
    // Vite 8 still calls transport.connect() inside /@vite/client even with hmr: false & ws: false,
    // which causes repeated WebSocket failures behind reverse proxies. Keep all exports intact.
    app.get('/@vite/client', async (_req: Request, res: Response, next) => {
      try {
        const result = await vite.transformRequest('/@vite/client');
        if (!result?.code) {
          next();
          return;
        }
        const patched = result.code
          .replace(
            'transport.connect(createHMRHandler(handleMessage));',
            '/* WebSocket HMR disabled in middleware mode */'
          )
          .replace(
            'else throw new SendBeforeConnectError("send was called before connect");',
            'else return;'
          )
          .replace(
            'else throw new SendBeforeConnectError("invoke was called before connect");',
            'else return;'
          );
        res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.status(200).send(patched);
      } catch (err) {
        next(err);
      }
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(
      express.static(distDir, {
        setHeaders: (res, filePath) => {
          const base = path.basename(filePath);
          if (base === 'sw.js' || base === 'registerSW.js') {
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
          } else if (base === 'manifest.webmanifest') {
            res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
            res.setHeader('Cache-Control', 'no-cache');
          }
        },
      })
    );
    app.get('*', (req: Request, res: Response) => {
      if (req.path.startsWith('/api/')) {
        res.status(404).json({ error: 'API route not found.' });
        return;
      }
      const indexPath = path.join(distDir, 'index.html');
      if (fs.existsSync(indexPath)) {
        res.sendFile(indexPath);
      } else {
        res.status(500).send('Production build not found.');
      }
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`LIFE LINK server listening on http://0.0.0.0:${PORT}`);
  });
}

void startServer();
