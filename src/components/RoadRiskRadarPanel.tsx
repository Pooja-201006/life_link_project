import React from 'react';
import {
  AlertTriangle,
  Compass,
  Gauge,
  Loader2,
  Navigation,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Square,
  Timer,
} from 'lucide-react';
import type { SpeedSource } from '../types/models';
import type { RoadScanResponse } from '../services/roadIntelService';
import { formatDistance } from '../utils/geo';
import {
  formatEta,
  HAZARD_TYPE_META,
  PREDICTED_SEVERITY_META,
  type RoadPredictionReport,
} from '../utils/roadRiskEngine';

interface RoadRiskRadarPanelProps {
  report: RoadPredictionReport;
  estimatedSpeedKmh: number | null;
  speedSource: SpeedSource;
  hasGpsFix: boolean;
  scanLoading: boolean;
  liveScan: RoadScanResponse | null;
  onRescan: () => void;
  onFocusHazard?: (lat: number, lng: number) => void;
  activeJourneyInfo?: {
    remainingDistanceKm: number | null;
    remainingEtaSec: number | null;
    destinationName: string | null;
    onEndJourney: () => void;
    busy: boolean;
  } | null;
}

function formatRemainingEta(sec: number | null): string {
  if (sec === null || !Number.isFinite(sec) || sec <= 0) return '—';
  const mins = Math.round(sec / 60);
  if (mins < 60) return `${mins} min`;
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem > 0 ? `${hrs}h ${rem}m` : `${hrs}h`;
}

export const RoadRiskRadarPanel: React.FC<RoadRiskRadarPanelProps> = ({
  report,
  estimatedSpeedKmh,
  speedSource,
  hasGpsFix,
  scanLoading,
  liveScan,
  onRescan,
  onFocusHazard,
  activeJourneyInfo,
}) => {
  const tierMeta = PREDICTED_SEVERITY_META[report.overallTier];
  const speedRec = report.speedRecommendation;

  return (
    <section
      className={`rounded-2xl border bg-white p-4 sm:p-5 space-y-4 shadow-xs ${tierMeta.borderClass}`}
    >
      {/* Active Safe Journey HUD */}
      {activeJourneyInfo && (
        <div className="rounded-xl bg-[#0B192C] text-white p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-bold text-[#38BDF8]">
              <Navigation className="h-4 w-4" />
              SAFE JOURNEY ACTIVE
              {activeJourneyInfo.destinationName && (
                <span className="text-white/80 font-normal truncate max-w-[200px]">
                  → {activeJourneyInfo.destinationName}
                </span>
              )}
            </div>
            <button
              type="button"
              disabled={activeJourneyInfo.busy}
              onClick={activeJourneyInfo.onEndJourney}
              className="inline-flex min-h-[34px] items-center gap-1.5 rounded-lg bg-[#DC2626] px-3 text-xs font-bold text-white hover:bg-red-700 disabled:opacity-60"
            >
              <Square className="h-3 w-3 fill-current" />
              End Journey
            </button>
          </div>
          <div className="grid grid-cols-3 gap-3 text-xs tabular-nums">
            <div>
              <div className="text-white/60 text-[10px] font-semibold">Live GPS Speed</div>
              <div className="font-mono text-lg font-extrabold">
                {hasGpsFix && estimatedSpeedKmh !== null
                  ? `${estimatedSpeedKmh} km/h`
                  : '—'}
              </div>
              <div className="text-[10px] text-white/70">
                {speedSource === 'gps_sensor'
                  ? 'GPS sensor'
                  : speedSource === 'gps_delta'
                  ? 'GPS delta'
                  : 'Waiting'}
              </div>
            </div>
            <div>
              <div className="text-white/60 text-[10px] font-semibold">Remaining Distance</div>
              <div className="font-mono text-lg font-extrabold">
                {activeJourneyInfo.remainingDistanceKm !== null
                  ? formatDistance(activeJourneyInfo.remainingDistanceKm)
                  : '—'}
              </div>
            </div>
            <div>
              <div className="text-white/60 text-[10px] font-semibold">Est. Arrival</div>
              <div className="font-mono text-lg font-extrabold">
                {formatRemainingEta(activeJourneyInfo.remainingEtaSec)}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Header & Overall 4-Tier Risk Status */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-start gap-2.5 min-w-0">
          <div
            className={`flex h-10 w-10 items-center justify-center rounded-xl shrink-0 ${tierMeta.bgClass} ${tierMeta.textClass}`}
          >
            {report.overallTier === 'unverified' ? (
              <AlertTriangle className="h-5 w-5" />
            ) : report.overallTier === 'low' ? (
              <ShieldCheck className="h-5 w-5" />
            ) : (
              <ShieldAlert className="h-5 w-5" />
            )}
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-base font-bold text-[#0B192C]">
                Road Risk Prediction Radar
              </h3>
              <span
                className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-bold ${tierMeta.bgClass} ${tierMeta.textClass}`}
              >
                <span className={`h-2 w-2 rounded-full ${tierMeta.dotClass}`} />
                {tierMeta.label}
              </span>
            </div>
            <p className="mt-0.5 text-xs text-slate-600">{report.verificationSummary}</p>
          </div>
        </div>

        {hasGpsFix && (
          <button
            type="button"
            disabled={scanLoading}
            onClick={onRescan}
            className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-60 shrink-0"
          >
            {scanLoading ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <RefreshCw className="h-3.5 w-3.5" />
            )}
            {scanLoading ? 'Scanning...' : 'Scan Live Road'}
          </button>
        )}
      </div>

      {/* 4-Tier Hazard Counts */}
      <div className="grid grid-cols-4 gap-2 text-center text-xs tabular-nums">
        {(['critical', 'high', 'medium', 'low'] as const).map((tier) => {
          const meta = PREDICTED_SEVERITY_META[tier];
          return (
            <div key={tier} className={`rounded-xl border p-2 ${meta.bgClass}`}>
              <div className={`text-[10px] font-bold uppercase ${meta.textClass}`}>
                {meta.shortLabel}
              </div>
              <div className="mt-0.5 font-mono text-lg font-extrabold text-[#0B192C]">
                {report.countsByTier[tier]}
              </div>
            </div>
          );
        })}
      </div>

      {/* Dynamic Recommended Speed Strip */}
      <div className="rounded-xl border border-slate-200 bg-slate-50 p-3.5 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-start gap-2.5">
          <Gauge
            className={`h-5 w-5 shrink-0 mt-0.5 ${
              speedRec.isExceeding ? 'text-[#DC2626]' : 'text-[#0B192C]'
            }`}
          />
          <div className="text-xs space-y-0.5">
            <div className="font-bold text-[#0B192C]">
              Dynamic Recommended Speed:{' '}
              <span
                className={`font-mono text-sm ${
                  speedRec.isExceeding ? 'text-[#DC2626]' : 'text-[#0B192C]'
                }`}
              >
                {speedRec.recommendedKmh !== null ? `${speedRec.recommendedKmh} km/h` : 'Unverified'}
              </span>
              {speedRec.isExceeding && (
                <span className="ml-2 text-[#DC2626]">
                  (+{speedRec.overspeedDeltaKmh} km/h over)
                </span>
              )}
            </div>
            <div className="text-[11px] text-slate-600">
              {speedRec.baseLimitKmh !== null
                ? `Base: ${speedRec.baseLimitKmh} km/h · ${speedRec.baseLimitSource}`
                : speedRec.baseLimitSource}
            </div>
            {speedRec.adjustments.length > 0 && (
              <div className="text-[11px] font-medium text-[#EA580C]">
                Adjusted for: {speedRec.adjustments.join(' · ')}
              </div>
            )}
          </div>
        </div>
        {!speedRec.isBaseVerified && (
          <span className="text-[10px] font-bold uppercase tracking-wide text-slate-500">
            Follow posted signs
          </span>
        )}
      </div>

      {/* Next / Primary Hazard Warning Card */}
      {report.primaryHazard ? (
        <div
          className={`rounded-xl border p-3.5 space-y-1.5 ${
            PREDICTED_SEVERITY_META[report.primaryHazard.severity].bgClass
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="font-bold text-[#0B192C] inline-flex items-center gap-1.5">
              <AlertTriangle
                className={`h-4 w-4 ${
                  PREDICTED_SEVERITY_META[report.primaryHazard.severity].textClass
                }`}
              />
              Next Hazard: {report.primaryHazard.title}
            </span>
            <span
              className={`font-bold ${
                PREDICTED_SEVERITY_META[report.primaryHazard.severity].textClass
              }`}
            >
              {PREDICTED_SEVERITY_META[report.primaryHazard.severity].label}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-700 font-medium tabular-nums">
            <span className="inline-flex items-center gap-1">
              <Navigation className="h-3.5 w-3.5" />
              {formatDistance(report.primaryHazard.distanceKm)}
            </span>
            <span className="inline-flex items-center gap-1">
              <Compass className="h-3.5 w-3.5" />
              {report.primaryHazard.relativeDir} ({report.primaryHazard.compass}{' '}
              {report.primaryHazard.bearingDeg}°)
            </span>
            <span className="inline-flex items-center gap-1">
              <Timer className="h-3.5 w-3.5" />
              {formatEta(report.primaryHazard.etaSeconds)}
            </span>
            {report.primaryHazard.isDemo && (
              <span className="font-bold text-[#A16207]">DEMO DATA</span>
            )}
          </div>
          <p className="text-[11px] text-slate-600">{report.primaryHazard.detail}</p>
        </div>
      ) : hasGpsFix && report.isRoadVerified ? (
        <div className="rounded-xl border border-green-200 bg-green-50 px-3.5 py-2.5 text-xs text-[#16A34A] font-medium flex items-center gap-2">
          <ShieldCheck className="h-4 w-4 shrink-0" />
          <span>No mapped hazards within 1.2 km on the scanned OpenStreetMap segments.</span>
        </div>
      ) : hasGpsFix ? (
        <div className="rounded-xl border border-slate-300 bg-slate-100 px-3.5 py-2.5 text-xs text-slate-700 flex items-start gap-2">
          <AlertTriangle className="h-4 w-4 text-slate-600 shrink-0 mt-0.5" />
          <span>
            {liveScan?.status === 'unavailable'
              ? liveScan.message
              : 'Tap Scan Live Road to verify nearby curves, schools, hospitals, narrow roads, and highway merges. Never assume an unverified road is safe.'}
          </span>
        </div>
      ) : null}

      {/* Upcoming Hazards List (top 6) */}
      {report.activeHazards.length > 1 && (
        <div className="space-y-1.5">
          <div className="text-[11px] font-bold uppercase tracking-wide text-slate-500">
            Nearby Predicted Hazards ({report.activeHazards.length})
          </div>
          <ul className="divide-y divide-slate-100 text-xs">
            {report.activeHazards.slice(0, 6).map((h) => {
              const sev = PREDICTED_SEVERITY_META[h.severity];
              return (
                <li key={h.id} className="py-2 flex items-start justify-between gap-3">
                  <button
                    type="button"
                    onClick={() => onFocusHazard?.(h.lat, h.lng)}
                    className="text-left min-w-0 flex-1"
                  >
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                      <span className={`font-bold ${sev.textClass}`}>{sev.shortLabel}</span>
                      <span className="font-semibold text-[#0B192C] truncate">{h.title}</span>
                      {h.isDemo && (
                        <span className="text-[10px] font-bold text-[#A16207]">DEMO</span>
                      )}
                    </div>
                    <div className="text-[11px] text-slate-500">
                      {HAZARD_TYPE_META[h.type].label} · {h.source}
                    </div>
                  </button>
                  <div className="text-right font-mono text-[11px] text-slate-700 tabular-nums shrink-0">
                    <div className="font-bold">{formatDistance(h.distanceKm)}</div>
                    <div className="text-[10px] text-slate-500">
                      {h.relativeDir} · {formatEta(h.etaSeconds)}
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </section>
  );
};
