// PURE optical-flow storm tracking (2D normalized cross-correlation) and Lagrangian advection nowcast.
// No DOM, no network. Operates on stitched zoom-7 radar mm/h grids.
import { globalPixelFor } from './geo';
import type { LatLon, RadarField, RadarNowcast, StormMotion, Stretch } from './types';

const MIN_MS = 60_000;
const MAX_SHIFT_PX = 12;
const MIN_WET_PIXELS = 8;
const MIN_CORRELATION = 0.35;
const MAX_STORM_SPEED_KMH = 95;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

const UNTRACKED: StormMotion = {
  vxPx: 0,
  vyPx: 0,
  speedKmh: 0,
  bearingDeg: 0,
  correlation: 0,
  tracked: false,
  trend: 1,
  trendLabel: 'steady',
};

function toLogGrid(grid: Float32Array): { log: Float32Array; wetCount: number; wetSum: number } {
  const log = new Float32Array(grid.length);
  let wetCount = 0;
  let wetSum = 0;
  for (let i = 0; i < grid.length; i++) {
    const v = grid[i]!;
    if (v >= 0.4) {
      wetCount++;
      wetSum += v;
    }
    log[i] = Math.log1p(v);
  }
  return { log, wetCount, wetSum };
}

function nccAt(a: Float32Array, b: Float32Array, w: number, h: number, dx: number, dy: number, stride: number): number {
  const x0 = Math.max(0, dx);
  const x1 = Math.min(w, w + dx);
  const y0 = Math.max(0, dy);
  const y1 = Math.min(h, h + dy);
  if (x1 - x0 < 8 || y1 - y0 < 8) return -1;

  let n = 0;
  let sA = 0;
  let sB = 0;
  let sA2 = 0;
  let sB2 = 0;
  let sAB = 0;
  for (let y = y0; y < y1; y += stride) {
    const rowB = y * w;
    const rowA = (y - dy) * w - dx;
    for (let x = x0; x < x1; x += stride) {
      const va = a[rowA + x]!;
      const vb = b[rowB + x]!;
      n++;
      sA += va;
      sB += vb;
      sA2 += va * va;
      sB2 += vb * vb;
      sAB += va * vb;
    }
  }
  if (n < 16) return -1;
  const varA = sA2 - (sA * sA) / n;
  const varB = sB2 - (sB * sB) / n;
  const denom = Math.sqrt(Math.max(0, varA * varB));
  if (denom <= 1e-6) return -1;
  return (sAB - (sA * sB) / n) / denom;
}

function parabolicOffset(left: number, center: number, right: number): number {
  if (left < 0 || right < 0 || center < 0) return 0;
  const denom = left - 2 * center + right;
  if (Math.abs(denom) <= 1e-6) return 0;
  return clamp((0.5 * (left - right)) / denom, -0.5, 0.5);
}

interface PairTrack {
  vx10: number;
  vy10: number;
  corr: number;
}

function trackPair(
  prevLog: Float32Array,
  currLog: Float32Array,
  w: number,
  h: number,
  dtMin: number,
): PairTrack | null {
  if (dtMin <= 1 || dtMin > 40) return null;
  let bestDx = 0;
  let bestDy = 0;
  let bestCorr = -1;

  // Coarse search (step 2 px, pixel stride 2)
  for (let dy = -MAX_SHIFT_PX; dy <= MAX_SHIFT_PX; dy += 2) {
    for (let dx = -MAX_SHIFT_PX; dx <= MAX_SHIFT_PX; dx += 2) {
      const c = nccAt(prevLog, currLog, w, h, dx, dy, 2);
      if (c > bestCorr) {
        bestCorr = c;
        bestDx = dx;
        bestDy = dy;
      }
    }
  }

  // Fine search (±2 px around coarse peak, stride 1)
  const cx0 = bestDx;
  const cy0 = bestDy;
  bestCorr = -1;
  for (let dy = Math.max(-MAX_SHIFT_PX, cy0 - 2); dy <= Math.min(MAX_SHIFT_PX, cy0 + 2); dy++) {
    for (let dx = Math.max(-MAX_SHIFT_PX, cx0 - 2); dx <= Math.min(MAX_SHIFT_PX, cx0 + 2); dx++) {
      const c = nccAt(prevLog, currLog, w, h, dx, dy, 1);
      if (c > bestCorr) {
        bestCorr = c;
        bestDx = dx;
        bestDy = dy;
      }
    }
  }
  if (bestCorr < MIN_CORRELATION) return null;

  const subX = parabolicOffset(
    nccAt(prevLog, currLog, w, h, bestDx - 1, bestDy, 1),
    bestCorr,
    nccAt(prevLog, currLog, w, h, bestDx + 1, bestDy, 1),
  );
  const subY = parabolicOffset(
    nccAt(prevLog, currLog, w, h, bestDx, bestDy - 1, 1),
    bestCorr,
    nccAt(prevLog, currLog, w, h, bestDx, bestDy + 1, 1),
  );
  const scale = 10 / dtMin;
  return {
    vx10: (bestDx + subX) * scale,
    vy10: (bestDy + subY) * scale,
    corr: bestCorr,
  };
}

/**
 * Estimate storm displacement vector and intensity trend from 2–4 recent stitched radar grids (oldest → newest).
 */
export function estimateMotion(
  frames: { timeMs: number; grid: Float32Array }[],
  width: number,
  height: number,
  kmPerPx: number,
): StormMotion {
  if (frames.length < 2 || width < 16 || height < 16) return UNTRACKED;

  const prepared = frames.map((f) => ({ timeMs: f.timeMs, ...toLogGrid(f.grid) }));
  const latest = prepared[prepared.length - 1]!;
  const prev = prepared[prepared.length - 2]!;
  if (latest.wetCount < MIN_WET_PIXELS || prev.wetCount < MIN_WET_PIXELS) return UNTRACKED;

  const t1 = trackPair(prev.log, latest.log, width, height, (latest.timeMs - prev.timeMs) / MIN_MS);
  let t0: PairTrack | null = null;
  if (prepared.length >= 3) {
    const older = prepared[prepared.length - 3]!;
    if (older.wetCount >= MIN_WET_PIXELS) {
      t0 = trackPair(older.log, prev.log, width, height, (prev.timeMs - older.timeMs) / MIN_MS);
    }
  }

  let vxPx = 0;
  let vyPx = 0;
  let correlation = 0;
  let tracked = false;

  if (t1 && t0) {
    const diff = Math.hypot(t1.vx10 - t0.vx10, t1.vy10 - t0.vy10);
    if (diff <= 5) {
      vxPx = 0.65 * t1.vx10 + 0.35 * t0.vx10;
      vyPx = 0.65 * t1.vy10 + 0.35 * t0.vy10;
      correlation = 0.65 * t1.corr + 0.35 * t0.corr;
      tracked = true;
    } else if (t1.corr >= 0.5) {
      vxPx = t1.vx10;
      vyPx = t1.vy10;
      correlation = t1.corr * 0.85;
      tracked = true;
    }
  } else if (t1) {
    vxPx = t1.vx10;
    vyPx = t1.vy10;
    correlation = t1.corr;
    tracked = true;
  }

  const speedKmh = Math.hypot(vxPx, vyPx) * kmPerPx * 6;
  if (!tracked || !Number.isFinite(speedKmh) || speedKmh > MAX_STORM_SPEED_KMH) {
    return UNTRACKED;
  }

  const bearingDeg = speedKmh < 1 ? 0 : ((Math.atan2(vxPx, -vyPx) * 180) / Math.PI + 360) % 360;
  const ref = prepared[Math.max(0, prepared.length - 3)]!;
  let trend = 1;
  if (ref.wetSum >= 10 && latest.wetSum >= 5) {
    trend = clamp(latest.wetSum / ref.wetSum, 0.5, 2.0);
  }
  const trendLabel: StormMotion['trendLabel'] =
    trend > 1.2 ? 'intensifying' : trend < 0.8 ? 'weakening' : 'steady';

  return {
    vxPx: Math.round(vxPx * 100) / 100,
    vyPx: Math.round(vyPx * 100) / 100,
    speedKmh: Math.round(speedKmh * 10) / 10,
    bearingDeg: Math.round(bearingDeg),
    correlation: Math.round(correlation * 100) / 100,
    tracked: true,
    trend: Math.round(trend * 100) / 100,
    trendLabel,
  };
}

function sampleBox(field: RadarField, gx: number, gy: number, radiusPx: number): number {
  const cx = Math.round(gx) - field.originX;
  const cy = Math.round(gy) - field.originY;
  const x0 = Math.max(0, cx - radiusPx);
  const x1 = Math.min(field.width - 1, cx + radiusPx);
  const y0 = Math.max(0, cy - radiusPx);
  const y1 = Math.min(field.height - 1, cy + radiusPx);
  if (x0 > x1 || y0 > y1) return 0;

  const wet: number[] = [];
  for (let y = y0; y <= y1; y++) {
    const row = y * field.width;
    for (let x = x0; x <= x1; x++) {
      const v = field.mmh[row + x]!;
      if (v >= 0.3) wet.push(v);
    }
  }
  if (wet.length === 0) return 0;
  if (wet.length === 1 && radiusPx >= 2) return 0; // ignore isolated 1-pixel radar noise
  wet.sort((a, b) => a - b);
  return wet[Math.floor(wet.length * 0.75)]!;
}

/**
 * Advect the latest radar reflectivity field to predict rain rate at `pt` at `etaMidMs`.
 * Returns null outside [-15 min, +90 min] from the latest radar frame.
 */
export function advectPoint(
  field: RadarField,
  pt: LatLon,
  etaMidMs: number,
  recentWet = false,
): RadarNowcast | null {
  const leadMin = (etaMidMs - field.frameMs) / MIN_MS;
  if (leadMin < -15 || leadMin > 90) return null;

  const gp = globalPixelFor(pt, field.zoom);
  const observedMmh = sampleBox(field, gp.x, gp.y, 2);
  const leadPos = Math.max(0, leadMin);
  const steps = leadPos / 10;

  const ux = field.motion.tracked ? gp.x - field.motion.vxPx * steps : gp.x;
  const uy = field.motion.tracked ? gp.y - field.motion.vyPx * steps : gp.y;
  const cx = Math.round(ux) - field.originX;
  const cy = Math.round(uy) - field.originY;

  const radius = Math.min(8, Math.round(2 + (leadPos / 60) * 4.5));
  const sigma2 = Math.max(1.5, radius * 0.65) ** 2;

  let wSum = 0;
  let wVal = 0;
  let totalPx = 0;
  let wetPx = 0;
  let peakMmh = 0;
  const wetVals: number[] = [];

  for (let dy = -radius; dy <= radius; dy++) {
    const y = cy + dy;
    if (y < 0 || y >= field.height) continue;
    const row = y * field.width;
    for (let dx = -radius; dx <= radius; dx++) {
      const x = cx + dx;
      if (x < 0 || x >= field.width) continue;
      const d2 = dx * dx + dy * dy;
      if (d2 > radius * radius) continue;
      const v = field.mmh[row + x]!;
      const wt = Math.exp(-d2 / (2 * sigma2));
      totalPx++;
      wSum += wt;
      wVal += wt * v;
      if (v >= 0.4) {
        wetPx++;
        wetVals.push(v);
        if (v > peakMmh) peakMmh = v;
      }
    }
  }

  const hitCoverage = totalPx > 0 ? wetPx / totalPx : 0;
  let advectedMmh = 0;
  if (wetPx >= (radius >= 4 ? 2 : 1) && hitCoverage >= 0.06 && wSum > 0) {
    const weightedMmh = wVal / wSum;
    wetVals.sort((a, b) => a - b);
    const p80Mmh = wetVals[Math.floor(wetVals.length * 0.8)] ?? weightedMmh;
    const trendFactor = clamp(1 + (field.motion.trend - 1) * Math.min(1, leadPos / 45) * 0.35, 0.75, 1.35);
    advectedMmh = Math.round((0.5 * weightedMmh + 0.5 * p80Mmh) * trendFactor * 100) / 100;
  }

  const tau = field.motion.tracked ? 48 : 26;
  const quality = field.motion.tracked ? 0.65 + 0.35 * Math.min(1, field.motion.correlation) : 0.72;
  let confidence = quality * Math.exp(-leadPos / tau);
  if (leadPos > 50 && !field.motion.tracked && !field.areaClear) {
    confidence *= clamp(1 - (leadPos - 50) / 30, 0, 1);
  }
  confidence = Math.round(clamp(confidence, 0, 0.92) * 100) / 100;

  return {
    leadMin: Math.round(leadMin * 10) / 10,
    observedMmh: Math.round(observedMmh * 100) / 100,
    advectedMmh,
    peakMmh: Math.round(peakMmh * 100) / 100,
    hitCoverage: Math.round(hitCoverage * 100) / 100,
    confidence,
    upstreamClear: advectedMmh < 0.2 && hitCoverage < 0.05,
    areaClear: field.areaClear,
    recentWet,
    motion: field.motion.tracked ? field.motion : null,
  };
}

/**
 * Sample 3 points along a stretch (25%, 50%, 75% of its polyline) and pick the worst-case nowcast
 * so a rain cell intersecting either end of a 5 km highway stretch is never missed.
 */
export function advectStretchCorridor(
  field: RadarField,
  stretch: Pick<Stretch, 'mid' | 'coords'>,
  etaMidMs: number,
  recentWet = false,
): RadarNowcast | null {
  const coords = stretch.coords;
  if (!coords || coords.length < 3) return advectPoint(field, stretch.mid, etaMidMs, recentWet);

  const p25 = coords[Math.floor(coords.length * 0.25)]!;
  const p75 = coords[Math.floor(coords.length * 0.75)]!;
  const pts: LatLon[] = [
    { lat: p25[1], lon: p25[0] },
    stretch.mid,
    { lat: p75[1], lon: p75[0] },
  ];

  let best: RadarNowcast | null = null;
  for (const pt of pts) {
    const nc = advectPoint(field, pt, etaMidMs, recentWet);
    if (!nc) continue;
    if (
      !best ||
      nc.advectedMmh > best.advectedMmh ||
      (nc.advectedMmh === best.advectedMmh && nc.observedMmh > best.observedMmh)
    ) {
      best = nc;
    }
  }
  return best;
}
