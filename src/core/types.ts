// Shared PURE types for core/ and sources/. No DOM, no network.
import type { District, OpenMeteoModel } from '../config';

export type LonLat = [lon: number, lat: number];
export interface LatLon {
  lat: number;
  lon: number;
}

/** Voting weather sources (radar and MET Malaysia are NOT voters). */
export type SourceId = `om_${OpenMeteoModel}` | 'metno';
export type AnySourceId = SourceId | 'radar' | 'metmy' | 'route' | 'map';

// ───────────── Route (from OSRM, pure data) ─────────────
export interface RouteData {
  /** Full-resolution polyline, [lon, lat]. */
  coords: LonLat[];
  /** Seconds from start at each coord (monotonic non-decreasing; last = totalDurS). From OSRM step durations. */
  cumDurS: number[];
  /** Road name (OSRM step name) of the segment starting at each coord; '' when unnamed. */
  roadNames: string[];
  totalDurS: number;
  distanceM: number;
  legs: { durationS: number; distanceM: number; summary: string }[];
}

// ───────────── Stretches & timing ─────────────
export interface Stretch {
  index: number;
  /** Fractions of total trip TIME. */
  startFrac: number;
  endFrac: number;
  /** Minutes after departure, already scaled to the user's trip length. */
  startOffsetMin: number;
  endOffsetMin: number;
  midOffsetMin: number;
  /** Forecast point (time-midpoint of the stretch along the route). */
  mid: LatLon;
  /** Sub-polyline for drawing. */
  coords: LonLat[];
  /** Human place name: nearest waypoint (≤ 4 km) else road name else "near <nearest waypoint>". */
  place: string;
  district: District;
}

export interface Eta {
  startMs: number;
  endMs: number;
  midMs: number;
}

// ───────────── Source series ─────────────
/** One time series at one point. times[i] is the slot START (epoch ms). Values are mm/h (already converted). */
export interface PointSeries {
  times: number[];
  stepMin: 15 | 60;
  mmh: (number | null)[];
  /** Chance of rain 0–100 where the source provides it (hourly). Aligned to probTimes. */
  prob?: (number | null)[];
  probTimes?: number[];
}

export type HealthState = 'ok' | 'degraded' | 'failed';
export interface SourceHealth {
  id: AnySourceId;
  label: string;
  state: HealthState;
  /** Plain-language reason, e.g. "cached 12 min", "direct (no proxy)", "HTTP 500", "timeout". */
  reason: string;
  fetchedAt: number | null;
  via?: 'proxy' | 'direct' | 'cache';
}

export interface SourceResult {
  id: SourceId;
  label: string;
  /** Honest resolution label, e.g. "15-min (interpolated from hourly in MY)" or "hourly ÷ 4, shown as mm/h". */
  resolution: string;
  health: SourceHealth;
  /** Index-aligned with the requested points; null = no data for that point. */
  series: (PointSeries | null)[];
}

// ───────────── Radar ─────────────
export interface RadarFrame {
  time: number; // epoch ms
  path: string;
  kind: 'past' | 'nowcast';
}
export interface RadarIndex {
  host: string;
  frames: RadarFrame[];
  generatedMs: number;
}
/** Per stretch: was rain detected at the stretch midpoint in the latest radar frame? null = unknown. */
export type RadarSample = boolean | null;

/** Per stretch: no echo within ~4 km in the latest frame, and any echo there in the hour before it. */
export interface RadarDetail {
  clear: boolean | null;
  recentWet: boolean | null;
  /** No echo anywhere around the route (~30 km) in the latest frame; same for every stretch. */
  areaClear?: boolean | null;
}

export interface StormMotion {
  /** Displacement per 10 min in zoom-7 pixels (+x east, +y south). */
  vxPx: number;
  vyPx: number;
  /** Ground speed in km/h. */
  speedKmh: number;
  /** Direction storm is moving TOWARD in degrees (0=N, 90=E, 180=S, 270=W). */
  bearingDeg: number;
  /** Cross-correlation quality 0..1 (>= 0.35 = reliable track). */
  correlation: number;
  /** True when enough echo mass and correlation exist to trust motion vector. */
  tracked: boolean;
  /** Echo mass ratio over last ~20 min (> 1.20 intensifying, < 0.80 weakening). */
  trend: number;
  trendLabel: 'intensifying' | 'steady' | 'weakening';
}

export interface RadarField {
  zoom: number;
  /** Top-left global pixel coordinate of grid[0,0]. */
  originX: number;
  originY: number;
  width: number;
  height: number;
  /** Latest frame rain rates in mm/h (row-major, length = width * height). */
  mmh: Float32Array;
  /** Latest frame timestamp (epoch ms). */
  frameMs: number;
  /** Kilometres per zoom-7 pixel at route latitude. */
  kmPerPx: number;
  motion: StormMotion;
  /** Share of pixels within ~28 km of route with real rain (>= 0.4 mm/h). */
  areaWetShare: number;
  areaClear: boolean;
  /** Past 2h per-stretch observed radar mm/h snapshots for online model calibration. */
  history: { timeMs: number; stretchMmh: number[] }[];
}

export interface RadarNowcast {
  /** Lead time in minutes: etaMidMs - frameMs. */
  leadMin: number;
  /** Observed mm/h at the stretch right now (latest frame). */
  observedMmh: number;
  /** Advected rain rate (mm/h) expected at etaMidMs from upstream uncertainty cone. */
  advectedMmh: number;
  /** Peak core mm/h inside the upstream uncertainty cone. */
  peakMmh: number;
  /** Fraction of cone pixels with real rain (>= 0.4 mm/h), 0..1. */
  hitCoverage: number;
  /** Blending confidence 0..1 (decays with leadMin and depends on tracking quality). */
  confidence: number;
  /** True if upstream cone is completely clear. */
  upstreamClear: boolean;
  /** True if route area (~28 km) is completely clear. */
  areaClear: boolean;
  /** True if stretch had rain in the past hour and is clear now. */
  recentWet: boolean;
  /** Motion summary when tracked. */
  motion: StormMotion | null;
}

// ───────────── MET Malaysia ─────────────
export interface MetMyForecast {
  district: District;
  date: string; // YYYY-MM-DD (MYT)
  morning: string;
  afternoon: string;
  night: string;
  summary: string;
  summaryWhen: string;
}
export interface MetMyWarning {
  issued: string;
  title: string;
  heading: string;
  text: string;
  validFrom: string;
  validTo: string;
}

// ───────────── Verdict ─────────────
export type Level = 'nodata' | 'dry' | 'possible' | 'rain' | 'heavy';

export interface Vote {
  source: SourceId;
  mmh: number | null;
  prob: number | null;
  weight?: number;
  skill?: number;
}

export interface Verdict {
  level: Level;
  /** Level before any radar bump or lowering. */
  baseLevel: Level;
  radarBumped: boolean;
  /** Lowered one or more levels because the radar / upstream cone is clear. */
  radarLowered?: boolean;
  /** Radar overrode the base NWP level by >= 2 steps (e.g. Dry→Rain or Rain→Dry). */
  radarOverrode?: boolean;
  /** Radar is clear now but showed rain there in the last hour: roads may still be wet. */
  justEnded?: boolean;
  /** Sources supporting the verdict's claim (dry→dry count; possible/rain→wet count; heavy→heavy count). */
  agree: number;
  /** Sources that returned a value. */
  total: number;
  maxMmh: number | null;
  /** Fused expected rain rate (mm/h) from weighted NWP + advected radar. */
  expectedMmh?: number | null;
  /** Calibrated probability of rain (0–100%). */
  rainChance?: number | null;
  nowcast?: RadarNowcast | null;
  votes: Vote[];
}

export interface StretchEval {
  stretch: Stretch;
  eta: Eta;
  verdict: Verdict;
}

export interface Window {
  level: Level;
  fromIdx: number;
  toIdx: number;
  startMs: number;
  endMs: number;
  place: string;
}

export interface Summary {
  level: Level;
  /** e.g. "Rain 08:20–08:35 near MEX – Putrajaya" (no icon; UI adds the icon). */
  sentence: string;
  /** Secondary line, e.g. "Also possible 08:50 near Kuchai Lama" or ''. */
  detail: string;
  /** Radar note, e.g. "Rain just ended near Putrajaya – roads may be wet" or ''. */
  note?: string;
  windows: Window[];
  /** Agreement for the headline window (or whole trip when dry). */
  agree: number;
  total: number;
  /** Calibrated probability of rain (0–100%) for the headline stretch (or trip peak when dry). */
  rainChance?: number | null;
}

export interface DepartureRow {
  departMs: number;
  /** Wet minutes: rain/heavy stretch minutes + 0.5 × possible minutes. */
  wetMin: number;
  /** Heavy-rain minutes (for breaking ties among equal wetMin departures). */
  heavyMin?: number;
  /** Rain-intensity-weighted exposure (mm/h * min) for fine tie-breaking. */
  riskScore?: number;
  hasData: boolean;
  levels: Level[];
}
