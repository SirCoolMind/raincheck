import { describe, it, expect } from 'vitest';
import { calibrateModels } from '../../src/core/calibration';
import type { PointSeries, SourceId, SourceResult } from '../../src/core/types';

const MIN = 60_000;
const T0 = Date.parse('2026-11-20T08:00:00+08:00');

function mkSrc(id: SourceId, vals: number[]): SourceResult {
  const s: PointSeries = {
    times: [T0 - 60 * MIN, T0],
    stepMin: 60,
    mmh: vals,
  };
  return {
    id,
    label: id,
    resolution: 'hourly',
    health: { id, label: id, state: 'ok', reason: '', fetchedAt: T0 },
    series: [s, s, s],
  };
}

describe('online radar calibration', () => {
  const priors: Record<string, number> = {
    om_ecmwf_ifs: 1.35,
    om_ukmo_seamless: 1.25,
    om_gfs_seamless: 1.0,
    om_jma_seamless: 0.75,
  };

  it('boosts models matching 2h radar and damps over-predicting/missing models', () => {
    const sources = [
      mkSrc('om_ecmwf_ifs', [5.0, 5.0]), // spot on
      mkSrc('om_ukmo_seamless', [5.2, 4.8]), // spot on
      mkSrc('om_gfs_seamless', [0.0, 0.0]), // missed the storm completely
      mkSrc('om_jma_seamless', [25.0, 25.0]), // wildly over-predicted
    ];
    const history = [
      { timeMs: T0 - 40 * MIN, stretchMmh: [5.0, 5.0, 5.0] },
      { timeMs: T0 - 20 * MIN, stretchMmh: [5.0, 5.0, 5.0] },
      { timeMs: T0, stretchMmh: [5.0, 5.0, 5.0] },
    ];
    const skills = calibrateModels(sources, history, priors);
    expect(skills.get('om_ecmwf_ifs')!.skillFactor).toBeGreaterThan(1.12);
    expect(skills.get('om_ecmwf_ifs')!.status).toBe('matched');
    expect(skills.get('om_ukmo_seamless')!.skillFactor).toBeGreaterThan(1.1);
    expect(skills.get('om_gfs_seamless')!.skillFactor).toBeLessThan(0.85);
    expect(skills.get('om_gfs_seamless')!.status).toBe('missed');
    expect(skills.get('om_jma_seamless')!.skillFactor).toBeLessThan(0.85);
    expect(skills.get('om_jma_seamless')!.status).toBe('over');
    // Bounds respected
    for (const sk of skills.values()) {
      expect(sk.skillFactor).toBeGreaterThanOrEqual(0.55);
      expect(sk.skillFactor).toBeLessThanOrEqual(1.45);
    }
  });

  it('stays strictly neutral (1.0) on an all-dry window or short history', () => {
    const sources = [mkSrc('om_ecmwf_ifs', [0, 0]), mkSrc('om_gfs_seamless', [0, 0])];
    const dryHistory = [
      { timeMs: T0 - 40 * MIN, stretchMmh: [0, 0, 0] },
      { timeMs: T0, stretchMmh: [0, 0, 0] },
    ];
    const drySkills = calibrateModels(sources, dryHistory, priors);
    expect(drySkills.get('om_ecmwf_ifs')!.skillFactor).toBe(1);
    expect(drySkills.get('om_ecmwf_ifs')!.status).toBe('neutral');

    const shortHistory = [{ timeMs: T0, stretchMmh: [5, 5, 5] }];
    const shortSkills = calibrateModels(sources, shortHistory, priors);
    expect(shortSkills.get('om_ecmwf_ifs')!.skillFactor).toBe(1);
  });
});
