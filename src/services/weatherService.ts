import type { WeatherData } from '../types/models';

const OPEN_METEO_ENDPOINT = 'https://api.open-meteo.com/v1/forecast';
const DIRECT_CACHE_TTL_MS = 3 * 60 * 1000;
const DIRECT_CACHE_MAX = 20;

const directWeatherCache = new Map<string, { expiresAt: number; data: WeatherData }>();

export class WeatherApiError extends Error {
  code: string;
  constructor(message: string, code = 'weather_unavailable') {
    super(message);
    this.name = 'WeatherApiError';
    this.code = code;
  }
}

function isValidNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function nullableNumber(value: unknown): number | null {
  return isValidNumber(value) ? value : null;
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

async function fetchDirectOpenMeteo(
  lat: number,
  lng: number,
  signal?: AbortSignal
): Promise<WeatherData> {
  const cacheKey = `${lat.toFixed(2)}:${lng.toFixed(2)}`;
  const cached = directWeatherCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt) {
    return { ...cached.data, cached: true };
  }

  const url = new URL(OPEN_METEO_ENDPOINT);
  url.searchParams.set('latitude', lat.toFixed(4));
  url.searchParams.set('longitude', lng.toFixed(4));
  url.searchParams.set('current', 'temperature_2m,precipitation,rain,showers,weather_code,wind_speed_10m');
  url.searchParams.set('hourly', 'precipitation_probability,visibility');
  url.searchParams.set('wind_speed_unit', 'kmh');
  url.searchParams.set('timezone', 'GMT');
  url.searchParams.set('forecast_days', '1');

  const response = await fetch(url.toString(), {
    method: 'GET',
    headers: { Accept: 'application/json' },
    cache: 'no-store',
    signal,
  });
  if (!response.ok) {
    throw new WeatherApiError(
      'Real-time weather information is currently unavailable from the weather API.',
      'weather_unavailable'
    );
  }

  const raw = (await response.json()) as Record<string, unknown>;
  const current =
    raw.current && typeof raw.current === 'object'
      ? (raw.current as Record<string, unknown>)
      : null;
  if (!current) {
    throw new WeatherApiError(
      'Real-time weather information is currently unavailable from the weather API.',
      'weather_unavailable'
    );
  }

  const hourly =
    raw.hourly && typeof raw.hourly === 'object'
      ? (raw.hourly as Record<string, unknown>)
      : null;
  const observedAt = typeof current.time === 'string' ? `${current.time}Z` : null;
  const hourIndex = hourly
    ? findMatchingHourlyIndex(hourly.time, typeof current.time === 'string' ? current.time : null)
    : -1;

  const weatherCode = nullableNumber(current.weather_code);
  const wmo = describeWmoCode(weatherCode);

  const rainPart = nullableNumber(current.rain);
  const showersPart = nullableNumber(current.showers);
  const precipPart = nullableNumber(current.precipitation);
  const rainfallMm =
    precipPart !== null
      ? precipPart
      : rainPart !== null || showersPart !== null
      ? (rainPart ?? 0) + (showersPart ?? 0)
      : null;

  const windSpeedKmh = nullableNumber(current.wind_speed_10m);
  const temperatureC = nullableNumber(current.temperature_2m);

  let visibilityMeters: number | null = null;
  let rainProbabilityPct: number | null = null;
  if (hourly && hourIndex >= 0) {
    if (Array.isArray(hourly.visibility)) {
      visibilityMeters = nullableNumber(hourly.visibility[hourIndex]);
    }
    if (Array.isArray(hourly.precipitation_probability)) {
      rainProbabilityPct = nullableNumber(hourly.precipitation_probability[hourIndex]);
    }
  }

  const isHeavyRain = wmo.isHeavyRain || (rainfallMm !== null && rainfallMm >= 7.5);
  const isRaining = wmo.isRaining || isHeavyRain || (rainfallMm !== null && rainfallMm >= 0.2);
  const isFog = wmo.isFog || (visibilityMeters !== null && visibilityMeters < 1000);
  const isStrongWind = windSpeedKmh !== null && windSpeedKmh >= 40;

  const data: WeatherData = {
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
    cached: false,
  };

  if (directWeatherCache.size >= DIRECT_CACHE_MAX) {
    const oldestKey = directWeatherCache.keys().next().value;
    if (oldestKey) directWeatherCache.delete(oldestKey);
  }
  directWeatherCache.set(cacheKey, { expiresAt: Date.now() + DIRECT_CACHE_TTL_MS, data });

  return data;
}

export async function fetchWeatherByCoords(
  lat: number,
  lng: number,
  signal?: AbortSignal
): Promise<WeatherData> {
  if (!isValidNumber(lat) || !isValidNumber(lng)) {
    throw new WeatherApiError('Valid GPS coordinates are required to retrieve weather.', 'invalid_coordinates');
  }

  const params = new URLSearchParams({
    lat: lat.toFixed(4),
    lng: lng.toFixed(4),
  });

  let shouldFallbackToOpenMeteo = false;
  let serverErrorMessage = 'Real-time weather information is currently unavailable from the weather API.';
  let serverErrorCode = 'weather_unavailable';

  try {
    const response = await fetch(`/api/weather?${params.toString()}`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      cache: 'no-store',
      signal,
    });

    let body: Record<string, unknown> | null = null;
    try {
      const parsed: unknown = await response.json();
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        body = parsed as Record<string, unknown>;
      }
    } catch {
      body = null;
    }

    if (response.ok && body && typeof body.condition === 'string') {
      const source = body.source === 'OpenWeatherMap' ? 'OpenWeatherMap' : 'Open-Meteo';
      return {
        lat: nullableNumber(body.lat) ?? lat,
        lng: nullableNumber(body.lng) ?? lng,
        source,
        condition: body.condition.trim() ? body.condition : 'Unknown',
        weatherCode: nullableNumber(body.weatherCode),
        temperatureC: nullableNumber(body.temperatureC),
        rainfallMm: nullableNumber(body.rainfallMm),
        windSpeedKmh: nullableNumber(body.windSpeedKmh),
        visibilityMeters: nullableNumber(body.visibilityMeters),
        rainProbabilityPct: nullableNumber(body.rainProbabilityPct),
        isHeavyRain: Boolean(body.isHeavyRain),
        isRaining: Boolean(body.isRaining),
        isFog: Boolean(body.isFog),
        isThunderstorm: Boolean(body.isThunderstorm),
        isStrongWind: Boolean(body.isStrongWind),
        observedAt: typeof body.observedAt === 'string' ? body.observedAt : null,
        updatedAt: typeof body.updatedAt === 'string' ? body.updatedAt : new Date().toISOString(),
        cached: Boolean(body.cached),
      };
    }

    if (body && typeof body.error === 'string' && body.error.length > 0) {
      serverErrorMessage = body.error;
    }
    if (body && typeof body.code === 'string') {
      serverErrorCode = body.code;
    }

    // Fall back directly to live Open-Meteo when /api/weather is absent/static-HTML (e.g. static Vercel hosting)
    // or when the backend reports upstream weather_unavailable.
    shouldFallbackToOpenMeteo =
      !body ||
      response.status === 404 ||
      response.status === 405 ||
      serverErrorCode === 'weather_unavailable';
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw err;
    }
    shouldFallbackToOpenMeteo = true;
    serverErrorMessage =
      'Unable to reach the weather service. Real-time weather information is currently unavailable.';
    serverErrorCode = 'network_error';
  }

  if (shouldFallbackToOpenMeteo) {
    try {
      return await fetchDirectOpenMeteo(lat, lng, signal);
    } catch (fallbackErr) {
      if (fallbackErr instanceof DOMException && fallbackErr.name === 'AbortError') {
        throw fallbackErr;
      }
      if (fallbackErr instanceof WeatherApiError) {
        throw fallbackErr;
      }
    }
  }

  throw new WeatherApiError(serverErrorMessage, serverErrorCode);
}
