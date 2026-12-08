// PURE verdict rules (RULE_VERSION v4: weighted 7-model ensemble, probability-aware drizzle filter,
// quantitative Lagrangian radar nowcast fusion, and calibrated rain probability).
import type { Level, RadarNowcast, SourceId, Verdict, Vote } from './types';

export const RULE_VERSION = 'v4';
/** A source votes wet at this rate. 0.1 mm per 15 min (0.4 mm/h) is the smallest step the models report and they
 *  smear it over whole grid cells in the tropics, so it is only "light" (it can make a stretch Possible, not Rain). */
export const RAIN_MMH = 1;
export const LIGHT_MMH = 0.4;
export const HEAVY_MMH = 4;
export const RADAR_WINDOW_MIN = 90;
/** Clear radar may lower a stretch only this soon: showers can form or drift in after that. */
export const RADAR_CLEAR_WINDOW_MIN = 40;
/** No echo anywhere within ~30 km of the route: nothing can drift in quickly, so lowering reaches further ahead. */
export const RADAR_AREA_CLEAR_WINDOW_MIN = 90;
export const LEVEL_ORDER: readonly Level[] = ['nodata', 'dry', 'possible', 'rain', 'heavy'];

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const round2 = (v: number) => Math.round(v * 100) / 100;

export function levelOf(mmh: number | null): Level | null {
  if (mmh === null) return null;
  if (mmh >= HEAVY_MMH) return 'heavy';
  if (mmh >= RAIN_MMH) return 'rain';
  if (mmh >= LIGHT_MMH) return 'possible';
  return 'dry';
}

export function levelRank(level: Level): number {
  return LEVEL_ORDER.indexOf(level);
}

export function isWet(level: Level): boolean {
  return level === 'possible' || level === 'rain' || level === 'heavy';
}

export function bump(level: Level): Level {
  switch (level) {
    case 'nodata':
    case 'dry':
      return 'possible';
    case 'possible':
      return 'rain';
    default:
      return 'heavy';
  }
}

/** One level drier (the opposite of bump). */
export function lower(level: Level): Level {
  switch (level) {
    case 'heavy':
      return 'rain';
    case 'rain':
      return 'possible';
    case 'possible':
      return 'dry';
    default:
      return level;
  }
}

function maxLevel(a: Level, b: Level): Level {
  return levelRank(a) >= levelRank(b) ? a : b;
}

function weightedQuantile(pairs: { v: number; w: number }[], q: number): number {
  if (!pairs.length) return 0;
  const sorted = [...pairs].sort((a, b) => a.v - b.v);
  const totalW = sorted.reduce((acc, p) => acc + p.w, 0);
  if (totalW <= 0) return 0;
  const target = clamp(q, 0, 1) * totalW;
  let cum = 0;
  for (let i = 0; i < sorted.length; i++) {
    const p = sorted[i]!;
    const prev = cum;
    cum += p.w;
    if (cum >= target) {
      if (q === 0.5 && Math.abs(cum - target) < 1e-9 && i + 1 < sorted.length) {
        return (p.v + sorted[i + 1]!.v) / 2;
      }
      if (i > 0 && prev < target && target - prev < p.w * 0.15) {
        return (sorted[i - 1]!.v + p.v) / 2;
      }
      return p.v;
    }
  }
  return sorted[sorted.length - 1]!.v;
}

export interface RadarInput {
  /** Latest frame shows rain at the stretch. */
  wet: boolean | null;
  /** ETA within RADAR_WINDOW_MIN: radar may raise. */
  withinWindow: boolean;
  /** Latest frame shows no rain anywhere within ~4 km of the stretch. */
  clear?: boolean | null;
  /** Radar showed rain near the stretch in the hour before the latest frame. */
  recentWet?: boolean | null;
  /** ETA within RADAR_CLEAR_WINDOW_MIN: clear radar may lower. */
  withinClearWindow?: boolean;
  /** Latest frame shows no rain anywhere around the route (~30 km). */
  areaClear?: boolean | null;
  /** ETA within RADAR_AREA_CLEAR_WINDOW_MIN. */
  withinAreaClearWindow?: boolean;
  /** Quantitative optical-flow Lagrangian nowcast at the stretch ETA (Rule v4). */
  nowcast?: RadarNowcast | null;
}

export function judge(
  votes: Vote[],
  radar: RadarInput,
  weights?: Map<SourceId, number> | Record<string, number>,
): Verdict {
  const getWeight = (v: Vote): number => {
    if (weights instanceof Map) {
      if (weights.has(v.source)) return weights.get(v.source)!;
    } else if (weights && typeof weights[v.source] === 'number') {
      return weights[v.source]!;
    }
    if (v.weight !== undefined && Number.isFinite(v.weight) && v.weight > 0) return v.weight;
    return 1;
  };

  const valid = votes
    .filter((v): v is Vote & { mmh: number } => v.mmh !== null)
    .map((v) => ({ v, mmh: v.mmh, w: getWeight(v) }));

  const total = valid.length;
  const wetCount = valid.filter((x) => x.mmh >= RAIN_MMH).length;
  const lightCount = valid.filter((x) => x.mmh >= LIGHT_MMH).length;
  const heavyCount = valid.filter((x) => x.mmh >= HEAVY_MMH).length;
  const dryCount = total - lightCount;

  let totalW = 0;
  let heavyW = 0;
  let wetW = 0;
  let lightW = 0;
  let probW = 0;
  let probSum = 0;

  for (const x of valid) {
    totalW += x.w;
    if (x.mmh >= HEAVY_MMH) heavyW += x.w;
    if (x.mmh >= RAIN_MMH) {
      wetW += x.w;
      lightW += x.w;
    } else if (x.mmh >= LIGHT_MMH) {
      // Probability-aware drizzle filter: NWP often smears 0.4–0.9 mm/h at <25% prob in the tropics.
      const p = x.v.prob;
      if (p !== null && p < 25) lightW += x.w * 0.45;
      else lightW += x.w;
    }
    if (x.v.prob !== null && Number.isFinite(x.v.prob)) {
      probW += x.w;
      probSum += x.w * x.v.prob;
    }
  }

  const heavyShare = totalW > 0 ? heavyW / totalW : 0;
  const wetShare = totalW > 0 ? wetW / totalW : 0;
  const lightShare = totalW > 0 ? lightW / totalW : 0;
  const nwpMedianMmh = weightedQuantile(
    valid.map((x) => ({ v: x.mmh, w: x.w })),
    0.5,
  );

  let base: Level;
  let agree: number;
  if (total === 0) {
    base = 'nodata';
    agree = 0;
  } else if (heavyShare > 0.5 || (wetShare > 0.5 && nwpMedianMmh >= HEAVY_MMH)) {
    base = 'heavy';
    agree = heavyCount;
  } else if (wetShare > 0.5) {
    base = 'rain';
    agree = wetCount;
  } else if ((wetCount >= 2 && wetShare >= 0.25) || (total === 1 && lightShare > 0.5) || lightShare > 0.5) {
    base = 'possible';
    agree = lightCount;
  } else {
    base = 'dry';
    agree = dryCount;
  }

  const ensemblePct = totalW > 0 ? 100 * clamp(wetShare + 0.45 * Math.max(0, lightShare - wetShare), 0, 1) : 0;
  const modelProbMean = probW > 0 ? probSum / probW : null;
  const nwpChance = modelProbMean !== null ? 0.6 * ensemblePct + 0.4 * modelProbMean : ensemblePct;

  let level = base;
  let bumped = false;
  let lowered = false;
  let overrode = false;
  let justEnded = false;
  let expectedMmh: number | null = total > 0 ? round2(nwpMedianMmh) : null;
  let rainChance: number | null = total > 0 ? Math.round(clamp(nwpChance, 0, 100)) : null;

  const nc = radar.nowcast ?? null;
  if (nc && nc.leadMin >= -15 && nc.leadMin <= RADAR_WINDOW_MIN) {
    const wRad = nc.confidence;
    const fusedRate = total > 0 ? (1 - wRad) * nwpMedianMmh + wRad * nc.advectedMmh : nc.advectedMmh;
    expectedMmh = round2(fusedRate);

    let radarProb = nc.upstreamClear ? 0 : Math.min(100, nc.hitCoverage * 130);
    if (!nc.upstreamClear && nc.advectedMmh >= 1.5 && radarProb < 75) radarProb = 75;
    const fusedProb = total > 0 ? (1 - wRad) * nwpChance + wRad * radarProb : radarProb;
    rainChance = Math.round(clamp(fusedProb, 0, 100));

    if (nc.leadMin <= 35) {
      if (nc.advectedMmh >= HEAVY_MMH && nc.hitCoverage >= 0.15) {
        level = maxLevel(base, 'heavy');
      } else if (
        (nc.advectedMmh >= 1.2 && nc.hitCoverage >= 0.15) ||
        (base === 'possible' && nc.advectedMmh >= 0.8 && nc.peakMmh >= 1.2 && nc.hitCoverage >= 0.25)
      ) {
        level = maxLevel(base, 'rain');
      } else if (nc.advectedMmh >= LIGHT_MMH && nc.hitCoverage >= 0.12 && (base === 'dry' || base === 'nodata')) {
        level = 'possible';
      }
    } else {
      if (nc.advectedMmh >= RAIN_MMH && nc.hitCoverage >= 0.15 && nc.confidence >= 0.25) {
        level = (nc.advectedMmh >= 8 || (nc.advectedMmh >= 3 && nc.motion?.tracked && nc.hitCoverage >= 0.2)) && base === 'dry' ? 'rain' : bump(base);
      } else if (nc.advectedMmh >= LIGHT_MMH && nc.hitCoverage >= 0.15 && (base === 'dry' || base === 'nodata') && nc.confidence >= 0.25) {
        level = 'possible';
      }
    }

    if (level === base && nc.upstreamClear) {
      if (nc.leadMin <= 20 && nc.areaClear && (base === 'rain' || base === 'possible')) {
        level = 'dry';
      } else if (nc.leadMin <= RADAR_CLEAR_WINDOW_MIN || (nc.areaClear && nc.leadMin <= RADAR_AREA_CLEAR_WINDOW_MIN)) {
        level = lower(base);
      }
      justEnded = nc.recentWet && nc.observedMmh < 0.2 && nc.leadMin <= RADAR_AREA_CLEAR_WINDOW_MIN;
    }

    bumped = levelRank(level) > levelRank(base);
    lowered = levelRank(level) < levelRank(base);
    overrode = Math.abs(levelRank(level) - levelRank(base)) >= 2;
  } else {
    // Legacy radar input fallback (when no quantitative RadarField is present).
    if (radar.withinWindow && radar.wet === true) {
      level = bump(base);
      bumped = level !== base;
    } else if (
      (radar.withinClearWindow && radar.clear === true) ||
      (radar.withinAreaClearWindow && radar.areaClear === true && radar.clear !== false)
    ) {
      level = lower(base);
      lowered = level !== base;
      justEnded = radar.recentWet === true && radar.clear === true;
    }
  }

  // After a radar change the claim may change side (e.g. dry → possible): count the sources backing the NEW claim.
  if (level !== base) {
    agree = level === 'heavy' ? heavyCount : level === 'dry' ? dryCount : level === 'rain' ? wetCount : lightCount;
  }

  return {
    level,
    baseLevel: base,
    radarBumped: bumped,
    radarLowered: lowered,
    radarOverrode: overrode,
    justEnded,
    agree,
    total,
    maxMmh: total ? Math.max(...valid.map((x) => x.mmh)) : null,
    expectedMmh,
    rainChance,
    nowcast: nc,
    votes,
  };
}
