// PURE best-departure scan.
import { formatHHMM } from './timing';
import type { DepartureRow, StretchEval } from './types';

const MIN = 60_000;

export function scanDepartures(
  baseMs: number,
  evaluate: (departMs: number) => StretchEval[],
  rangeMin = 60,
  stepMin = 10,
): DepartureRow[] {
  const rows: DepartureRow[] = [];
  for (let off = -rangeMin; off <= rangeMin; off += stepMin) {
    const departMs = baseMs + off * MIN;
    const evals = evaluate(departMs);
    let wetMin = 0;
    let heavyMin = 0;
    let riskScore = 0;
    for (const e of evals) {
      const dur = e.stretch.endOffsetMin - e.stretch.startOffsetMin;
      const l = e.verdict.level;
      if (l === 'heavy') {
        wetMin += dur;
        heavyMin += dur;
      } else if (l === 'rain') {
        wetMin += dur;
      } else if (l === 'possible' || l === 'nodata') {
        wetMin += 0.5 * dur; // unknown is not "dry"
      }
      const rate = e.verdict.expectedMmh ?? e.verdict.maxMmh ?? (l === 'heavy' ? 6 : l === 'rain' ? 2 : l === 'possible' ? 0.5 : 0);
      riskScore += dur * rate;
    }
    rows.push({
      departMs,
      wetMin,
      heavyMin,
      riskScore: Math.round(riskScore * 100) / 100,
      hasData: evals.some((e) => e.verdict.level !== 'nodata'),
      levels: evals.map((e) => e.verdict.level),
    });
  }
  return rows;
}

/** Earliest driest departure; breaks ties by lowest heavy-rain exposure, then lowest intensity risk, never before `notBeforeMs`. */
export function pickBest(rows: DepartureRow[], notBeforeMs = -Infinity): DepartureRow | null {
  let best: DepartureRow | null = null;
  for (const r of rows) {
    if (!r.hasData || r.departMs < notBeforeMs) continue;
    if (!best) {
      best = r;
      continue;
    }
    if (r.wetMin < best.wetMin - 0.05) {
      best = r;
    } else if (Math.abs(r.wetMin - best.wetMin) <= 0.05) {
      const rh = r.heavyMin ?? 0;
      const bh = best.heavyMin ?? 0;
      const rr = r.riskScore ?? 0;
      const br = best.riskScore ?? 0;
      if (rh < bh - 0.05 || (Math.abs(rh - bh) <= 0.05 && (rr < br - 0.05 || (Math.abs(rr - br) <= 0.05 && r.departMs < best.departMs)))) {
        best = r;
      }
    }
  }
  return best;
}

export function describeBest(best: DepartureRow | null, _baseMs?: number): string {
  if (!best) return 'Not enough data';
  return `Leave ${formatHHMM(best.departMs)} · ${Math.round(best.wetMin)} wet min`;
}
