// PURE trip evaluation: stretches x sources + radar nowcast + model calibration → verdicts.
import { SOURCE_PRIOR_WEIGHTS } from '../config';
import type { ModelSkill } from './calibration';
import { advectStretchCorridor } from './nowcast';
import { etaFor } from './timing';
import type { PointSeries, RadarDetail, RadarField, RadarSample, SourceId, SourceResult, Stretch, StretchEval, Vote } from './types';
import { RADAR_AREA_CLEAR_WINDOW_MIN, RADAR_CLEAR_WINDOW_MIN, RADAR_WINDOW_MIN, judge } from './verdict';

const MIN = 60_000;
const RADAR_STALE_MS = 30 * MIN;

export function valueAt(series: PointSeries | null | undefined, t: number): number | null {
  if (!series) return null;
  const w = series.stepMin * MIN;
  for (let k = 0; k < series.times.length; k++) {
    const s = series.times[k]!;
    if (s <= t && t < s + w) return series.mmh[k] ?? null;
  }
  return null;
}

export function probAt(series: PointSeries | null | undefined, t: number): number | null {
  if (!series?.prob || !series.probTimes) return null;
  for (let k = 0; k < series.probTimes.length; k++) {
    const s = series.probTimes[k]!;
    if (s <= t && t < s + 60 * MIN) return series.prob[k] ?? null;
  }
  return null;
}

function interpHourlyAt(series: PointSeries, t: number): number | null {
  const hourMs = 60 * MIN;
  for (let k = 0; k < series.times.length; k++) {
    const s = series.times[k]!;
    if (s <= t && t < s + hourMs) {
      const v0 = series.mmh[k] ?? null;
      if (v0 === null) return null;
      const c0 = s + 30 * MIN;
      if (t < c0 && k > 0 && series.times[k - 1] === s - hourMs) {
        const vp = series.mmh[k - 1] ?? null;
        if (vp !== null) {
          const alpha = (t - (c0 - hourMs)) / hourMs;
          return vp + (v0 - vp) * alpha;
        }
      } else if (t > c0 && k + 1 < series.times.length && series.times[k + 1] === s + hourMs) {
        const vn = series.mmh[k + 1] ?? null;
        if (vn !== null) {
          const alpha = (t - c0) / hourMs;
          return v0 + (vn - v0) * alpha;
        }
      }
      return v0;
    }
  }
  return null;
}

/**
 * Overlap-weighted / smoothly interpolated rain rate across [startMs, endMs].
 * Eliminates artificial slot-boundary cliffs when a stretch straddles :00 or :15.
 */
export function integratedValueAt(
  series: PointSeries | null | undefined,
  startMs: number,
  endMs: number,
): number | null {
  if (!series) return null;
  if (endMs <= startMs) return valueAt(series, startMs);

  if (series.stepMin === 15) {
    const slotMs = 15 * MIN;
    let wSum = 0;
    let vSum = 0;
    for (let k = 0; k < series.times.length; k++) {
      const s = series.times[k]!;
      const e = s + slotMs;
      if (e <= startMs) continue;
      if (s >= endMs) break;
      const v = series.mmh[k] ?? null;
      if (v === null) continue;
      const overlap = Math.min(e, endMs) - Math.max(s, startMs);
      if (overlap > 0) {
        wSum += overlap;
        vSum += v * overlap;
      }
    }
    return wSum > 0 ? Math.round((vSum / wSum) * 1000) / 1000 : null;
  }

  // Hourly: 3-point weighted interpolation across stretch [start, mid, end]
  const midMs = (startMs + endMs) / 2;
  const pts: [number, number][] = [
    [startMs, 0.25],
    [midMs, 0.5],
    [endMs - 1, 0.25],
  ];
  let wSum = 0;
  let vSum = 0;
  for (const [t, w] of pts) {
    const v = interpHourlyAt(series, t);
    if (v !== null) {
      wSum += w;
      vSum += v * w;
    }
  }
  return wSum > 0 ? Math.round((vSum / wSum) * 1000) / 1000 : null;
}

export function evaluateTrip(
  stretches: Stretch[],
  departMs: number,
  sources: SourceResult[],
  radar: RadarSample[] | null,
  nowMs: number,
  detail: RadarDetail[] | null = null,
  radarField: RadarField | null = null,
  skills: Map<SourceId, ModelSkill> | null = null,
): StretchEval[] {
  const fieldFresh = !!radarField && nowMs - radarField.frameMs <= RADAR_STALE_MS;
  return stretches.map((stretch, i) => {
    const eta = etaFor(stretch, departMs);
    const votes: Vote[] = sources.map((src) => {
      const series = src.series[i] ?? null;
      const sk = skills?.get(src.id);
      const prior = src.id in SOURCE_PRIOR_WEIGHTS ? SOURCE_PRIOR_WEIGHTS[src.id as keyof typeof SOURCE_PRIOR_WEIGHTS] : 1;
      const weight = sk ? sk.weight : prior;
      return {
        source: src.id,
        mmh: integratedValueAt(series, eta.startMs, eta.endMs),
        prob: probAt(series, eta.midMs),
        weight,
        ...(sk ? { skill: sk.skillFactor } : {}),
      };
    });
    const withinWindow = eta.midMs - nowMs <= RADAR_WINDOW_MIN * MIN && eta.midMs >= nowMs - 15 * MIN;
    const withinClearWindow = eta.midMs - nowMs <= RADAR_CLEAR_WINDOW_MIN * MIN && eta.midMs >= nowMs - 15 * MIN;
    const withinAreaClearWindow = eta.midMs - nowMs <= RADAR_AREA_CLEAR_WINDOW_MIN * MIN && eta.midMs >= nowMs - 15 * MIN;
    const d = detail?.[i] ?? null;
    const nowcast = fieldFresh ? advectStretchCorridor(radarField, stretch, eta.midMs, d?.recentWet === true) : null;
    const verdict = judge(votes, {
      wet: radar?.[i] ?? null,
      withinWindow,
      clear: d?.clear ?? null,
      recentWet: d?.recentWet ?? null,
      withinClearWindow,
      areaClear: d?.areaClear ?? null,
      withinAreaClearWindow,
      nowcast,
    });
    return { stretch, eta, verdict };
  });
}
