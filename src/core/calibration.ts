// PURE online model calibration: scores each voting model against the last 2 hours of RainViewer radar
// along the route so models currently tracking today's convection carry more weight.
import type { PointSeries, SourceId, SourceResult } from './types';

const MIN_MS = 60_000;
const MIN_SAMPLES = 6;
const MIN_SPAN_MS = 20 * MIN_MS;

export interface ModelSkill {
  source: SourceId;
  priorWeight: number;
  /** Calibration multiplier in [0.55, 1.45]; 1.0 when insufficient data or all dry. */
  skillFactor: number;
  /** Final weight = priorWeight * skillFactor. */
  weight: number;
  /** Number of radar-vs-model comparison samples used. */
  samples: number;
  /** Plain-language summary of recent performance against radar. */
  status: 'matched' | 'over' | 'missed' | 'neutral';
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

function seriesAt(series: PointSeries | null | undefined, t: number): number | null {
  if (!series) return null;
  const w = series.stepMin * MIN_MS;
  for (let k = 0; k < series.times.length; k++) {
    const s = series.times[k]!;
    if (s <= t && t < s + w) return series.mmh[k] ?? null;
  }
  return null;
}

function quantile(vals: number[], q: number): number {
  if (!vals.length) return 0;
  const s = [...vals].sort((a, b) => a - b);
  const idx = clamp(q, 0, 1) * (s.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return lo === hi ? s[lo]! : s[lo]! + (s[hi]! - s[lo]!) * (idx - lo);
}

/**
 * Score each voting model against recent observed radar frames along the route.
 * Never penalizes on an all-dry window or when fewer than MIN_SAMPLES comparisons exist.
 */
export function calibrateModels(
  sources: SourceResult[],
  history: { timeMs: number; stretchMmh: number[] }[],
  priorWeights: Record<string, number> = {},
): Map<SourceId, ModelSkill> {
  const out = new Map<SourceId, ModelSkill>();
  const neutralAll = () => {
    for (const src of sources) {
      const priorWeight = priorWeights[src.id] ?? 1;
      out.set(src.id, {
        source: src.id,
        priorWeight,
        skillFactor: 1,
        weight: priorWeight,
        samples: 0,
        status: 'neutral',
      });
    }
    return out;
  };

  if (history.length < 2) return neutralAll();
  const times = history.map((h) => h.timeMs);
  if (Math.max(...times) - Math.min(...times) < MIN_SPAN_MS) return neutralAll();

  let anySignal = false;
  const stats = sources.map((src) => {
    let sumErr = 0;
    let sumBias = 0;
    let samples = 0;
    for (const frame of history) {
      for (let i = 0; i < frame.stretchMmh.length; i++) {
        const pred = seriesAt(src.series[i], frame.timeMs);
        if (pred === null) continue;
        const obs = frame.stretchMmh[i] ?? 0;
        if (obs >= 0.6 || pred >= 0.6) anySignal = true;
        const pPred = clamp(pred / 1.5, 0, 1);
        const pObs = clamp(obs / 1.5, 0, 1);
        const brier = (pPred - pObs) ** 2;
        const logErr = Math.abs(Math.log1p(pred) - Math.log1p(obs));
        sumErr += 0.65 * brier + 0.35 * Math.min(2, logErr);
        sumBias += pred - obs;
        samples++;
      }
    }
    return { src, sumErr, sumBias, samples };
  });

  if (!anySignal) return neutralAll();

  const eligibleErrs = stats.filter((s) => s.samples >= MIN_SAMPLES).map((s) => s.sumErr / s.samples);
  if (eligibleErrs.length < 2) return neutralAll();
  // Anchor against the better-performing half + an absolute baseline so a bad majority never pulls the reference down.
  const q25Err = quantile(eligibleErrs, 0.25);
  const medErr = quantile(eligibleErrs, 0.5);
  const refErr = Math.min(Math.max(0.18, q25Err * 1.15), medErr);

  for (const st of stats) {
    const priorWeight = priorWeights[st.src.id] ?? 1;
    if (st.samples < MIN_SAMPLES) {
      out.set(st.src.id, {
        source: st.src.id,
        priorWeight,
        skillFactor: 1,
        weight: priorWeight,
        samples: st.samples,
        status: 'neutral',
      });
      continue;
    }
    const meanErr = st.sumErr / st.samples;
    const meanBias = st.sumBias / st.samples;
    const raw = (refErr + 0.08) / (meanErr + 0.08);
    const skillFactor = Math.round(clamp(raw, 0.55, 1.45) * 100) / 100;
    let status: ModelSkill['status'] = 'neutral';
    if (skillFactor >= 1.12) status = 'matched';
    else if (skillFactor <= 0.85 && meanBias > 0.4) status = 'over';
    else if (skillFactor <= 0.85 && meanBias < -0.4) status = 'missed';

    out.set(st.src.id, {
      source: st.src.id,
      priorWeight,
      skillFactor,
      weight: Math.round(priorWeight * skillFactor * 100) / 100,
      samples: st.samples,
      status,
    });
  }

  return out;
}
