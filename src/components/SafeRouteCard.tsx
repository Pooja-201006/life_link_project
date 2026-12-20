import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Clock,
  CornerUpRight,
  ExternalLink,
  Loader2,
  MapPin,
  Navigation,
  Play,
  Route,
  Search,
  ShieldAlert,
  ShieldCheck,
  Square,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import type { GpsPosition, RiskZone, WeatherData } from '../types/models';
import {
  fetchLiveRoadRoutes,
  searchPlaces,
  type GeocodeResult,
  type RoadScanResponse,
} from '../services/roadIntelService';
import { distanceKm, formatDistance } from '../utils/geo';
import {
  buildRouteHazardBreakdown,
  HAZARD_TYPE_META,
  PREDICTED_SEVERITY_META,
  scoreLiveRoadRoutes,
  type ScoredLiveRoute,
} from '../utils/roadRiskEngine';
import { parseDestinationCoords, type RoutePoint } from '../utils/safeRoute';

export interface SelectedPlace {
  name: string;
  address: string;
  lat: number;
  lng: number;
  isCurrentGps?: boolean;
}

export interface ActivePlannedRoute {
  origin: SelectedPlace;
  destination: SelectedPlace;
  scoredRoutes: ScoredLiveRoute[];
  selectedIndex: number;
  source: string;
}

interface SafeRouteCardProps {
  position: GpsPosition | null;
  zones: RiskZone[];
  liveScan: RoadScanResponse | null;
  weather: WeatherData | null;
  voiceAlertsEnabled: boolean;
  journeyActive: boolean;
  journeyBusy: boolean;
  onToggleVoiceAlerts: () => void;
  onStartSafeJourney: () => void;
  onEndJourney: () => void;
  onRouteChange: (route: ActivePlannedRoute | null) => void;
  onEnableGps: () => void;
  onFocusHazard?: (lat: number, lng: number) => void;
}

function formatDuration(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '—';
  const mins = Math.round(sec / 60);
  if (mins < 60) return `${mins} min`;
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem > 0 ? `${hrs}h ${rem}m` : `${hrs}h`;
}

function formatEtaClock(durationSec: number): string {
  const arrival = new Date(Date.now() + durationSec * 1000);
  return arrival.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

interface PlaceSearchInputProps {
  placeholder: string;
  ariaLabel: string;
  near: { lat: number; lng: number } | null;
  value: string;
  onValueChange: (val: string) => void;
  onSelect: (place: SelectedPlace) => void;
  onClear?: () => void;
  accentClass?: string;
}

const PlaceSearchInput: React.FC<PlaceSearchInputProps> = ({
  placeholder,
  ariaLabel,
  near,
  value,
  onValueChange,
  onSelect,
  onClear,
  accentClass = 'focus:border-[#0B192C]',
}) => {
  const [results, setResults] = useState<GeocodeResult[]>([]);
  const [loading, setLoading] = useState(false);
  const [searched, setSearched] = useState(false);
  const [open, setOpen] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    const onDocClick = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, []);

  useEffect(() => {
    const trimmed = value.trim();
    if (!open || trimmed.length < 2) {
      setResults([]);
      setLoading(false);
      setSearched(false);
      setSearchError(null);
      return;
    }

    // Support pasted coordinates directly without hitting geocoding
    const coords = parseDestinationCoords(trimmed);
    if (coords) {
      setResults([
        {
          name: 'Selected Coordinates',
          address: `${coords.lat.toFixed(5)}, ${coords.lng.toFixed(5)}`,
          label: `${coords.lat.toFixed(5)}, ${coords.lng.toFixed(5)}`,
          category: 'coordinates',
          lat: coords.lat,
          lng: coords.lng,
          distanceKm: near ? Number(distanceKm(near.lat, near.lng, coords.lat, coords.lng).toFixed(1)) : null,
        },
      ]);
      setSearched(true);
      setLoading(false);
      setSearchError(null);
      return;
    }

    const timer = window.setTimeout(() => {
      abortRef.current?.abort();
      const ctrl = new AbortController();
      abortRef.current = ctrl;
      setLoading(true);
      setSearchError(null);

      searchPlaces(trimmed, near, ctrl.signal)
        .then((res) => {
          if (ctrl.signal.aborted) return;
          if (!res.available) {
            setResults([]);
            setSearchError(res.message || 'Location search unavailable right now.');
          } else {
            setResults(res.results);
          }
          setSearched(true);
        })
        .catch((err) => {
          if (err instanceof DOMException && err.name === 'AbortError') return;
          setResults([]);
          setSearchError('Network error searching locations. Please try again.');
          setSearched(true);
        })
        .finally(() => {
          if (!ctrl.signal.aborted) setLoading(false);
        });
    }, 350);

    return () => {
      window.clearTimeout(timer);
      abortRef.current?.abort();
    };
  }, [value, open, near]);

  return (
    <div ref={containerRef} className="relative flex-1 min-w-0">
      <div className="relative flex items-center">
        <Search className="pointer-events-none absolute left-3 h-4 w-4 text-slate-400" />
        <input
          type="text"
          value={value}
          aria-label={ariaLabel}
          placeholder={placeholder}
          onFocus={() => setOpen(true)}
          onChange={(e) => {
            onValueChange(e.target.value);
            setOpen(true);
          }}
          className={`min-h-[44px] w-full rounded-xl border border-slate-300 bg-white pl-9 pr-9 py-2 text-sm text-[#0B192C] placeholder:text-slate-400 focus:outline-none ${accentClass}`}
        />
        {(value || onClear) && (
          <button
            type="button"
            aria-label="Clear search"
            onClick={() => {
              onValueChange('');
              setResults([]);
              setSearched(false);
              setSearchError(null);
              setOpen(false);
              onClear?.();
            }}
            className="absolute right-2 flex h-7 w-7 items-center justify-center rounded-lg text-slate-400 hover:bg-slate-100 hover:text-slate-700"
          >
            <X className="h-4 w-4" />
          </button>
        )}
      </div>

      {open && value.trim().length >= 2 && (
        <div className="absolute left-0 right-0 top-[calc(100%+4px)] z-30 max-h-72 overflow-y-auto rounded-xl border border-slate-200 bg-white shadow-xl">
          {loading && (
            <div className="flex items-center gap-2 px-3.5 py-3 text-xs text-slate-600">
              <Loader2 className="h-4 w-4 animate-spin text-[#0B192C]" />
              Searching places...
            </div>
          )}
          {!loading && searchError && (
            <div className="flex items-start gap-2 px-3.5 py-3 text-xs text-[#DC2626]">
              <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
              <span>{searchError}</span>
            </div>
          )}
          {!loading && !searchError && searched && results.length === 0 && (
            <div className="px-3.5 py-3 text-xs text-slate-600">
              No matching places found. Try a street, town, landmark, hospital, or railway station name.
            </div>
          )}
          {!loading && !searchError && results.length > 0 && (
            <ul className="divide-y divide-slate-100" role="listbox">
              {results.map((item, idx) => (
                <li key={`${item.lat}-${item.lng}-${idx}`}>
                  <button
                    type="button"
                    role="option"
                    aria-selected={false}
                    onClick={() => {
                      onSelect({
                        name: item.name,
                        address: item.address,
                        lat: item.lat,
                        lng: item.lng,
                      });
                      setOpen(false);
                    }}
                    className="flex w-full items-start gap-2.5 px-3.5 py-2.5 text-left hover:bg-slate-50 transition"
                  >
                    <MapPin className="h-4 w-4 text-[#DC2626] shrink-0 mt-0.5" />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate text-sm font-semibold text-[#0B192C]">
                          {item.name}
                        </span>
                        {typeof item.distanceKm === 'number' && (
                          <span className="shrink-0 font-mono text-[11px] font-medium text-slate-500 tabular-nums">
                            {item.distanceKm} km
                          </span>
                        )}
                      </div>
                      <p className="line-clamp-2 text-[11px] text-slate-500 leading-snug">
                        {item.address}
                      </p>
                      {item.category && (
                        <span className="mt-0.5 inline-block text-[10px] font-medium uppercase tracking-wide text-slate-400">
                          {item.category}
                        </span>
                      )}
                    </div>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
};

export const SafeRouteCard: React.FC<SafeRouteCardProps> = ({
  position,
  zones,
  liveScan,
  weather,
  voiceAlertsEnabled,
  journeyActive,
  journeyBusy,
  onToggleVoiceAlerts,
  onStartSafeJourney,
  onEndJourney,
  onRouteChange,
  onEnableGps,
  onFocusHazard,
}) => {
  const [destQuery, setDestQuery] = useState('');
  const [destination, setDestination] = useState<SelectedPlace | null>(null);

  const [editingStart, setEditingStart] = useState(false);
  const [startQuery, setStartQuery] = useState('');
  const [customStart, setCustomStart] = useState<SelectedPlace | null>(null);

  const [routeLoading, setRouteLoading] = useState(false);
  const [routeError, setRouteError] = useState<string | null>(null);
  const [scoredRoutes, setScoredRoutes] = useState<ScoredLiveRoute[]>([]);
  const [selectedRouteIdx, setSelectedRouteIdx] = useState(0);
  const [showTurns, setShowTurns] = useState(false);
  const [showAllHazards, setShowAllHazards] = useState(false);

  const routeAbortRef = useRef<AbortController | null>(null);

  const effectiveOrigin = useMemo<SelectedPlace | null>(() => {
    if (customStart) return customStart;
    if (position) {
      return {
        name: 'Current GPS Location',
        address: `${position.lat.toFixed(5)}, ${position.lng.toFixed(5)}`,
        lat: position.lat,
        lng: position.lng,
        isCurrentGps: true,
      };
    }
    return null;
  }, [customStart, position]);

  const nearBias = useMemo(
    () => (position ? { lat: position.lat, lng: position.lng } : null),
    [position]
  );

  const calculateRoutes = useCallback(
    async (origin: SelectedPlace, dest: SelectedPlace) => {
      routeAbortRef.current?.abort();
      const ctrl = new AbortController();
      routeAbortRef.current = ctrl;
      setRouteLoading(true);
      setRouteError(null);
      try {
        const originPt: RoutePoint = { lat: origin.lat, lng: origin.lng };
        const destPt: RoutePoint = { lat: dest.lat, lng: dest.lng };
        const res = await fetchLiveRoadRoutes(originPt, destPt, undefined, ctrl.signal);
        if (ctrl.signal.aborted) return;

        if (!res.available || res.routes.length === 0) {
          setScoredRoutes([]);
          setRouteError(
            res.message ||
              'Unable to calculate a driving route between these locations right now. No fabricated route is shown.'
          );
          onRouteChange(null);
          return;
        }

        const scored = scoreLiveRoadRoutes(res.routes, zones, weather, originPt, destPt);
        const recIdx = Math.max(
          0,
          scored.findIndex((r) => r.isRecommended)
        );
        setScoredRoutes(scored);
        setSelectedRouteIdx(recIdx);
        onRouteChange({
          origin,
          destination: dest,
          scoredRoutes: scored,
          selectedIndex: recIdx,
          source: res.source || 'OSRM (OpenStreetMap Live)',
        });
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        setScoredRoutes([]);
        setRouteError('Network error while calculating route. Please check your connection and try again.');
        onRouteChange(null);
      } finally {
        if (!ctrl.signal.aborted) setRouteLoading(false);
      }
    },
    [zones, weather, onRouteChange]
  );

  // Re-calculate route automatically when origin or destination changes
  useEffect(() => {
    if (!effectiveOrigin || !destination) {
      return;
    }
    void calculateRoutes(effectiveOrigin, destination);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    effectiveOrigin?.lat,
    effectiveOrigin?.lng,
    destination?.lat,
    destination?.lng,
  ]);

  // Keep map overlay synced when user picks an alternative route or when zones/weather update
  const selectedRoute = scoredRoutes[selectedRouteIdx] ?? null;

  const breakdown = useMemo(() => {
    if (!selectedRoute) return null;
    return buildRouteHazardBreakdown(selectedRoute, liveScan, weather);
  }, [selectedRoute, liveScan, weather]);

  const handlePickRoute = (idx: number) => {
    setSelectedRouteIdx(idx);
    if (effectiveOrigin && destination && scoredRoutes.length > 0) {
      onRouteChange({
        origin: effectiveOrigin,
        destination,
        scoredRoutes,
        selectedIndex: idx,
        source: scoredRoutes[idx]?.route.source || 'OSRM (OpenStreetMap Live)',
      });
    }
  };

  const handleClearDestination = () => {
    routeAbortRef.current?.abort();
    setDestination(null);
    setDestQuery('');
    setScoredRoutes([]);
    setSelectedRouteIdx(0);
    setRouteError(null);
    setShowTurns(false);
    setShowAllHazards(false);
    onRouteChange(null);
  };

  const handleResetStartToGps = () => {
    setCustomStart(null);
    setStartQuery('');
    setEditingStart(false);
  };

  return (
    <section className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-5 space-y-4 shadow-xs">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-start gap-2.5">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-[#0B192C] text-white shrink-0">
            <Route className="h-5 w-5" />
          </div>
          <div>
            <h3 className="text-base font-bold text-[#0B192C]">
              Intelligent Safe Route Advisor
            </h3>
            <p className="text-xs text-slate-600">
              Search any place to plan a real road route analyzed for curves, schools, hospitals, merges, lighting, and weather.
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={onToggleVoiceAlerts}
          className={`inline-flex min-h-[40px] items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-semibold transition whitespace-nowrap shrink-0 ${
            voiceAlertsEnabled
              ? 'bg-[#16A34A] text-white hover:bg-green-700'
              : 'border border-slate-300 bg-white text-[#0B192C] hover:bg-slate-50'
          }`}
        >
          {voiceAlertsEnabled ? (
            <Volume2 className="h-4 w-4" />
          ) : (
            <VolumeX className="h-4 w-4" />
          )}
          Voice Alerts: {voiceAlertsEnabled ? 'On' : 'Off'}
        </button>
      </div>

      {/* Starting Point Display & Optional Override */}
      <div className="space-y-2.5">
        <div className="rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-start gap-2 min-w-0">
              <Navigation className="h-4 w-4 text-[#16A34A] shrink-0 mt-0.5" />
              <div className="min-w-0">
                <div className="text-[10px] font-bold uppercase tracking-wide text-slate-500">
                  Starting Point
                </div>
                {effectiveOrigin ? (
                  <div className="text-xs font-semibold text-[#0B192C] truncate">
                    {effectiveOrigin.name}{' '}
                    <span className="font-mono font-normal text-slate-500">
                      ({effectiveOrigin.lat.toFixed(4)}, {effectiveOrigin.lng.toFixed(4)})
                    </span>
                  </div>
                ) : (
                  <div className="text-xs text-slate-600">
                    Waiting for GPS — enable location or pick a starting point
                  </div>
                )}
              </div>
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              {!position && !customStart && (
                <button
                  type="button"
                  onClick={onEnableGps}
                  className="inline-flex min-h-[34px] items-center gap-1 rounded-lg bg-[#0B192C] px-3 text-[11px] font-semibold text-white hover:bg-[#132744]"
                >
                  Enable GPS
                </button>
              )}
              {customStart && (
                <button
                  type="button"
                  onClick={handleResetStartToGps}
                  className="inline-flex min-h-[34px] items-center rounded-lg border border-slate-300 bg-white px-2.5 text-[11px] font-semibold text-[#0B192C] hover:bg-slate-100"
                >
                  Use My GPS
                </button>
              )}
              <button
                type="button"
                onClick={() => setEditingStart((v) => !v)}
                className="inline-flex min-h-[34px] items-center rounded-lg border border-slate-300 bg-white px-2.5 text-[11px] font-semibold text-slate-700 hover:bg-slate-100"
              >
                {editingStart ? 'Done' : 'Change Start'}
              </button>
            </div>
          </div>

          {editingStart && (
            <div className="mt-2.5">
              <PlaceSearchInput
                placeholder="Search starting street, town, or landmark..."
                ariaLabel="Search starting point"
                near={nearBias}
                value={startQuery}
                onValueChange={setStartQuery}
                onSelect={(place) => {
                  setCustomStart(place);
                  setStartQuery(place.name);
                  setEditingStart(false);
                }}
              />
            </div>
          )}
        </div>

        {/* Destination Search Box (replaces manual lat/lng input) */}
        <div className="space-y-1.5">
          <label className="block text-[11px] font-bold uppercase tracking-wide text-slate-500">
            Destination
          </label>
          <div className="flex flex-col gap-2 sm:flex-row">
            <PlaceSearchInput
              placeholder="Where do you want to go?"
              ariaLabel="Destination search"
              near={nearBias}
              value={destQuery}
              onValueChange={setDestQuery}
              onSelect={(place) => {
                setDestination(place);
                setDestQuery(place.name);
                setRouteError(null);
              }}
              onClear={destination ? handleClearDestination : undefined}
              accentClass="focus:border-[#DC2626]"
            />
            {destination && effectiveOrigin && (
              <button
                type="button"
                disabled={routeLoading}
                onClick={() => void calculateRoutes(effectiveOrigin, destination)}
                className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-xl bg-[#0B192C] px-4 py-2 text-xs font-bold text-white hover:bg-[#132744] disabled:opacity-60 whitespace-nowrap"
              >
                {routeLoading ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Route className="h-4 w-4" />
                )}
                Recalculate
              </button>
            )}
          </div>
          <p className="text-[11px] text-slate-500">
            Search by village, town, city, street, landmark, railway station, bus stand, or hospital. Powered by OpenStreetMap Nominatim.
          </p>
        </div>

        {/* Selected Destination Card */}
        {destination && (
          <div className="flex items-start justify-between gap-3 rounded-xl border border-red-200 bg-red-50/50 px-3.5 py-2.5">
            <div className="flex items-start gap-2 min-w-0">
              <MapPin className="h-4 w-4 text-[#DC2626] shrink-0 mt-0.5" />
              <div className="min-w-0">
                <div className="text-xs font-bold text-[#0B192C] truncate">
                  {destination.name}
                </div>
                <div className="text-[11px] text-slate-600 line-clamp-2">
                  {destination.address}
                </div>
                <div className="mt-0.5 font-mono text-[10px] text-slate-500 tabular-nums">
                  Verified: {destination.lat.toFixed(5)}, {destination.lng.toFixed(5)}
                </div>
              </div>
            </div>
            <button
              type="button"
              onClick={handleClearDestination}
              className="inline-flex min-h-[34px] items-center gap-1 rounded-lg border border-red-200 bg-white px-2.5 text-[11px] font-semibold text-[#DC2626] hover:bg-red-50 shrink-0"
            >
              <X className="h-3.5 w-3.5" />
              Clear
            </button>
          </div>
        )}
      </div>

      {/* Waiting for origin notice */}
      {destination && !effectiveOrigin && (
        <div className="rounded-xl border border-amber-300 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-950 flex items-start gap-2">
          <AlertTriangle className="h-4 w-4 text-[#A16207] shrink-0 mt-0.5" />
          <span>
            Enable GPS or tap <strong>Change Start</strong> above to choose a starting point and calculate your route.
          </span>
        </div>
      )}

      {/* Route Loading */}
      {routeLoading && (
        <div className="flex items-center gap-2 rounded-xl border border-slate-200 bg-slate-50 px-4 py-3 text-xs text-slate-700">
          <Loader2 className="h-4 w-4 animate-spin text-[#0B192C]" />
          Calculating live road routes and analyzing curves, merges, schools, hospitals, and risk zones...
        </div>
      )}

      {/* Route Error */}
      {routeError && (
        <div
          className="flex items-start gap-2 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-xs text-red-900"
          role="alert"
        >
          <AlertTriangle className="h-4 w-4 text-[#DC2626] shrink-0 mt-0.5" />
          <span>{routeError}</span>
        </div>
      )}

      {/* Alternative Routes Selector */}
      {!routeLoading && scoredRoutes.length > 0 && selectedRoute && breakdown && (
        <div className="space-y-4">
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs font-bold text-[#0B192C]">
                Route Options ({scoredRoutes.length}) · Live OSRM
              </div>
              <span className="text-[11px] text-slate-500">
                Ranked by predicted road risk & weather
              </span>
            </div>

            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {scoredRoutes.map((sr, idx) => {
                const meta = PREDICTED_SEVERITY_META[sr.riskTier];
                const active = idx === selectedRouteIdx;
                return (
                  <button
                    key={sr.route.routeIndex}
                    type="button"
                    onClick={() => handlePickRoute(idx)}
                    className={`rounded-xl border p-3 text-left transition ${
                      active
                        ? 'border-[#0B192C] bg-[#0B192C]/5 ring-1 ring-[#0B192C]'
                        : 'border-slate-200 bg-white hover:bg-slate-50'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-bold text-[#0B192C]">
                        {sr.route.label}
                        {sr.isRecommended && (
                          <span className="ml-1.5 text-[10px] font-bold text-[#16A34A]">
                            Safest
                          </span>
                        )}
                      </span>
                      <span className={`text-[10px] font-bold ${meta.textClass}`}>
                        {meta.shortLabel}
                      </span>
                    </div>
                    <div className="mt-1 flex items-baseline gap-2 font-mono text-sm font-extrabold text-[#0B192C] tabular-nums">
                      <span>{formatDistance(sr.route.distanceKm)}</span>
                      <span className="text-xs font-semibold text-slate-600">
                        · {formatDuration(sr.route.durationSec)}
                      </span>
                    </div>
                    <div className="mt-1 text-[11px] text-slate-600">
                      {sr.totalHazardCount} hazard(s) ({sr.curveCount} curves, {sr.mergeCount} merges)
                      {sr.avoidedHighRiskCount > 0 && (
                        <span className="block font-semibold text-[#16A34A]">
                          Avoids {sr.avoidedHighRiskCount} high/critical risk(s)
                        </span>
                      )}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Selected Route Summary & Safe Journey CTA */}
          <div
            className={`rounded-xl border p-4 space-y-3 ${
              PREDICTED_SEVERITY_META[selectedRoute.riskTier].bgClass
            }`}
          >
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="flex items-start gap-2.5">
                {selectedRoute.riskTier === 'low' ? (
                  <ShieldCheck className="h-5 w-5 text-[#16A34A] shrink-0 mt-0.5" />
                ) : (
                  <ShieldAlert
                    className={`h-5 w-5 shrink-0 mt-0.5 ${
                      PREDICTED_SEVERITY_META[selectedRoute.riskTier].textClass
                    }`}
                  />
                )}
                <div className="text-xs space-y-0.5">
                  <div className="font-bold text-[#0B192C]">
                    {selectedRoute.route.label} —{' '}
                    <span className={PREDICTED_SEVERITY_META[selectedRoute.riskTier].textClass}>
                      {PREDICTED_SEVERITY_META[selectedRoute.riskTier].label}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-slate-700 font-medium tabular-nums">
                    <span>Distance: {formatDistance(selectedRoute.route.distanceKm)}</span>
                    <span className="inline-flex items-center gap-1">
                      <Clock className="h-3.5 w-3.5" />
                      {formatDuration(selectedRoute.route.durationSec)} (ETA{' '}
                      {formatEtaClock(selectedRoute.route.durationSec)})
                    </span>
                  </div>
                  {selectedRoute.route.roadNames && selectedRoute.route.roadNames.length > 0 && (
                    <div className="text-[11px] text-slate-600">
                      <strong>Via:</strong> {selectedRoute.route.roadNames.slice(0, 4).join(' → ')}
                    </div>
                  )}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {!journeyActive ? (
                  <button
                    type="button"
                    disabled={journeyBusy}
                    onClick={onStartSafeJourney}
                    className="inline-flex min-h-[42px] items-center gap-2 rounded-xl bg-[#16A34A] px-4 py-2 text-xs font-bold text-white hover:bg-green-700 disabled:opacity-60"
                  >
                    <Play className="h-3.5 w-3.5 fill-current" />
                    Start Safe Journey
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={journeyBusy}
                    onClick={onEndJourney}
                    className="inline-flex min-h-[42px] items-center gap-2 rounded-xl bg-[#DC2626] px-4 py-2 text-xs font-bold text-white hover:bg-red-700 disabled:opacity-60"
                  >
                    <Square className="h-3.5 w-3.5 fill-current" />
                    End Journey
                  </button>
                )}
              </div>
            </div>

            {/* Safe Route Analysis Breakdown Grid */}
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6 text-[11px]">
              <div className="rounded-lg bg-white/90 border border-slate-200 p-2">
                <div className="text-slate-500 font-medium">Accident-Prone</div>
                <div className="mt-0.5 font-mono text-sm font-bold text-[#0B192C] tabular-nums">
                  {breakdown.accidentProneCount}
                </div>
              </div>
              <div className="rounded-lg bg-white/90 border border-slate-200 p-2">
                <div className="text-slate-500 font-medium">Curves / Bends</div>
                <div className="mt-0.5 font-mono text-sm font-bold text-[#0B192C] tabular-nums">
                  {breakdown.curveCount}
                </div>
              </div>
              <div className="rounded-lg bg-white/90 border border-slate-200 p-2">
                <div className="text-slate-500 font-medium">School / Hospital</div>
                <div className="mt-0.5 font-mono text-sm font-bold text-[#0B192C] tabular-nums">
                  {breakdown.sensitiveZoneCount}
                </div>
              </div>
              <div className="rounded-lg bg-white/90 border border-slate-200 p-2">
                <div className="text-slate-500 font-medium">Narrow / Rough</div>
                <div className="mt-0.5 font-mono text-sm font-bold text-[#0B192C] tabular-nums">
                  {breakdown.narrowRoadCount}
                </div>
              </div>
              <div className="rounded-lg bg-white/90 border border-slate-200 p-2">
                <div className="text-slate-500 font-medium">Unlit (lit=no)</div>
                <div className="mt-0.5 font-mono text-sm font-bold text-[#0B192C] tabular-nums">
                  {breakdown.poorlyLitCount}
                </div>
              </div>
              <div className="rounded-lg bg-white/90 border border-slate-200 p-2">
                <div className="text-slate-500 font-medium">Highway Merge/Exit</div>
                <div className="mt-0.5 font-mono text-sm font-bold text-[#0B192C] tabular-nums">
                  {breakdown.mergeExitCount}
                </div>
              </div>
            </div>

            {breakdown.weatherHazardLabel && (
              <div className="rounded-lg bg-white/90 border border-orange-200 px-3 py-2 text-xs text-orange-950 font-semibold">
                Weather risk active on route: {breakdown.weatherHazardLabel}
              </div>
            )}

            <p className="text-[11px] text-slate-600">{breakdown.lightingDataNote}</p>

            {/* Hazards Along Selected Route */}
            {breakdown.hazardsAlongRoute.length > 0 && (
              <div className="rounded-lg bg-white border border-slate-200 p-3 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-bold text-[#0B192C]">
                    Hazards Along Route ({breakdown.hazardsAlongRoute.length})
                  </span>
                  {breakdown.hazardsAlongRoute.length > 5 && (
                    <button
                      type="button"
                      onClick={() => setShowAllHazards((v) => !v)}
                      className="text-[11px] font-semibold text-[#1E3A5F] hover:underline"
                    >
                      {showAllHazards
                        ? 'Show top 5'
                        : `Show all ${breakdown.hazardsAlongRoute.length}`}
                    </button>
                  )}
                </div>
                <ul className="divide-y divide-slate-100 text-xs">
                  {(showAllHazards
                    ? breakdown.hazardsAlongRoute
                    : breakdown.hazardsAlongRoute.slice(0, 5)
                  ).map((h) => {
                    const sev = PREDICTED_SEVERITY_META[h.severity];
                    return (
                      <li
                        key={h.id}
                        className="py-2 flex items-start justify-between gap-3"
                      >
                        <button
                          type="button"
                          onClick={() => onFocusHazard?.(h.lat, h.lng)}
                          className="text-left min-w-0 flex-1"
                        >
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                            <span className={`font-bold ${sev.textClass}`}>
                              {sev.shortLabel}
                            </span>
                            <span className="font-semibold text-[#0B192C] truncate">
                              {h.title}
                            </span>
                            {h.isDemo && (
                              <span className="text-[10px] font-bold text-[#A16207]">
                                DEMO
                              </span>
                            )}
                          </div>
                          <div className="text-[11px] text-slate-500">
                            {HAZARD_TYPE_META[h.type].label} · {h.source}
                          </div>
                        </button>
                        <span className="font-mono text-[11px] font-semibold text-slate-700 tabular-nums shrink-0">
                          {formatDistance(h.distanceAlongRouteKm)}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}

            {/* Collapsible Important Turns */}
            {selectedRoute.route.turns && selectedRoute.route.turns.length > 0 && (
              <div className="rounded-lg bg-white border border-slate-200 overflow-hidden">
                <button
                  type="button"
                  onClick={() => setShowTurns((v) => !v)}
                  className="flex w-full items-center justify-between px-3 py-2.5 text-xs font-bold text-[#0B192C] hover:bg-slate-50"
                >
                  <span className="inline-flex items-center gap-1.5">
                    <CornerUpRight className="h-4 w-4 text-[#1E3A5F]" />
                    Important Turns & Road Names ({selectedRoute.route.turns.length})
                  </span>
                  {showTurns ? (
                    <ChevronUp className="h-4 w-4 text-slate-500" />
                  ) : (
                    <ChevronDown className="h-4 w-4 text-slate-500" />
                  )}
                </button>
                {showTurns && (
                  <ol className="divide-y divide-slate-100 border-t border-slate-100 max-h-60 overflow-y-auto px-3 text-xs">
                    {selectedRoute.route.turns.map((t, idx) => (
                      <li key={idx} className="py-2 flex items-start justify-between gap-3">
                        <span className="text-[#0B192C]">{t.instruction}</span>
                        <span className="font-mono text-[11px] text-slate-500 tabular-nums shrink-0">
                          {t.distanceM >= 1000
                            ? `${(t.distanceM / 1000).toFixed(1)} km`
                            : `${t.distanceM} m`}
                        </span>
                      </li>
                    ))}
                  </ol>
                )}
              </div>
            )}

            <a
              href={selectedRoute.googleMapsUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex min-h-[42px] w-full items-center justify-center gap-2 rounded-xl bg-[#0B192C] px-4 py-2 text-xs font-bold text-white hover:bg-[#132744] transition"
            >
              <ExternalLink className="h-4 w-4" />
              Open Turn-by-Turn in Google Maps
            </a>
          </div>
        </div>
      )}
    </section>
  );
};
