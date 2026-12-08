import { describe, it, expect } from 'vitest';
import { SOURCE_PRIOR_WEIGHTS } from '../../src/config';
import { calibrateModels } from '../../src/core/calibration';
import { globalPixelFor, kmPerZoomPx } from '../../src/core/geo';
import { advectPoint } from '../../src/core/nowcast';
import { rgbaToDbz } from '../../src/core/radarDbz';
import type { Level, PointSeries, RadarField, SourceId, SourceResult, Vote } from '../../src/core/types';
import { judge, LIGHT_MMH, RAIN_MMH, HEAVY_MMH } from '../../src/core/verdict';

const MIN = 60_000;
const T0 = Date.parse('2026-11-24T17:30:00+08:00');
const PT = { lat: 3.03, lon: 101.69 };
const GP = globalPixelFor(PT, 7);
const KM_PX = kmPerZoomPx(PT.lat, 7);

/** Faithful Rule v3 baseline (binary unweighted majority, alpha>0 radar, no advection, no drizzle filter). */
function judgeV3Baseline(
  votes: Vote[],
  radarAlphaWet: boolean | null,
  within90: boolean,
  radarClear4km: boolean,
  within40: boolean,
  areaClear: boolean,
): Level {
  const vals = votes.map((v) => v.mmh).filter((m): m is number => m !== null);
  const total = vals.length;
  const wet = vals.filter((m) => m >= RAIN_MMH).length;
  const light = vals.filter((m) => m >= LIGHT_MMH).length;
  const heavy = vals.filter((m) => m >= HEAVY_MMH).length;

  let base: Level = 'dry';
  if (!total) base = 'nodata';
  else if (heavy * 2 > total) base = 'heavy';
  else if (wet * 2 > total) base = 'rain';
  else if (wet >= 2 || light * 2 > total) base = 'possible';

  const bump1 = (l: Level): Level => (l === 'dry' || l === 'nodata' ? 'possible' : l === 'possible' ? 'rain' : 'heavy');
  const lower1 = (l: Level): Level => (l === 'heavy' ? 'rain' : l === 'rain' ? 'possible' : 'dry');

  if (within90 && radarAlphaWet === true) return bump1(base);
  if ((within40 && radarClear4km) || (within90 && areaClear && radarClear4km)) return lower1(base);
  return base;
}

function makeField(
  cells: { dxPx: number; dyPx: number; rPx: number; peakMmh: number }[],
  vxPx: number,
  vyPx: number,
  areaClear = false,
): RadarField {
  const w = 96;
  const h = 96;
  const originX = Math.round(GP.x) - 48;
  const originY = Math.round(GP.y) - 48;
  const grid = new Float32Array(w * h);
  for (const c of cells) {
    const cx = 48 + c.dxPx;
    const cy = 48 + c.dyPx;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const d = Math.hypot(x - cx, y - cy);
        if (d <= c.rPx) grid[y * w + x] = Math.max(grid[y * w + x]!, c.peakMmh * Math.max(0.25, 1 - d / (c.rPx + 1)));
      }
    }
  }
  const speedKmh = Math.hypot(vxPx, vyPx) * KM_PX * 6;
  const bearingDeg = speedKmh < 1 ? 0 : ((Math.atan2(vxPx, -vyPx) * 180) / Math.PI + 360) % 360;
  return {
    zoom: 7,
    originX,
    originY,
    width: w,
    height: h,
    mmh: grid,
    frameMs: T0,
    kmPerPx: KM_PX,
    motion: { vxPx, vyPx, speedKmh, bearingDeg, correlation: 0.9, tracked: true, trend: 1, trendLabel: 'steady' },
    areaWetShare: areaClear ? 0 : 0.05,
    areaClear,
    history: [],
  };
}

function votesFrom(rates: Partial<Record<SourceId, [number, number | null]>>): Vote[] {
  const ids: SourceId[] = [
    'om_ecmwf_ifs',
    'om_ukmo_seamless',
    'om_ecmwf_aifs025_single',
    'om_icon_seamless',
    'om_gfs_seamless',
    'om_jma_seamless',
    'metno',
  ];
  return ids.map((id) => ({
    source: id,
    mmh: rates[id]?.[0] ?? 0,
    prob: rates[id]?.[1] ?? null,
    weight: SOURCE_PRIOR_WEIGHTS[id],
  }));
}

interface ScenarioCase {
  name: string;
  /** 0 = dry, 1 = rain (≥1 mm/h), 2 = heavy (≥4 mm/h) */
  truth: 0 | 1 | 2;
  etaMin: number;
  votes: Vote[];
  /** Simulated raw alpha>0 at point in v3 vs clutter-filtered field in v4 */
  v3AlphaWet: boolean;
  v3Clear4km: boolean;
  areaClear: boolean;
  field: RadarField;
  recentWet?: boolean;
  weights?: Map<SourceId, number>;
}

describe('Malaysian meteorological accuracy benchmark (v4 vs v3)', () => {
  const mkSrc = (id: SourceId, v: number): SourceResult => ({
    id,
    label: id,
    resolution: 'hourly',
    health: { id, label: id, state: 'ok', reason: '', fetchedAt: T0 },
    series: [{ times: [T0 - 60 * MIN, T0], stepMin: 60, mmh: [v, v] } satisfies PointSeries],
  });
  const calibHistory = [
    { timeMs: T0 - 40 * MIN, stretchMmh: [0] },
    { timeMs: T0 - 20 * MIN, stretchMmh: [0] },
    { timeMs: T0, stretchMmh: [0] },
  ];
  // Scenario 7: ECMWF & UKMO got the dry 2h history right; GFS/ICON/JMA/METNO false-alarmed 4 mm/h.
  const calibSkills = calibrateModels(
    [
      mkSrc('om_ecmwf_ifs', 0),
      mkSrc('om_ukmo_seamless', 0),
      mkSrc('om_ecmwf_aifs025_single', 0.2),
      mkSrc('om_icon_seamless', 4.5),
      mkSrc('om_gfs_seamless', 5.0),
      mkSrc('om_jma_seamless', 6.0),
      mkSrc('metno', 4.0),
    ],
    [
      { timeMs: T0 - 40 * MIN, stretchMmh: [0, 0, 0] },
      { timeMs: T0 - 20 * MIN, stretchMmh: [0, 0, 0] },
      { timeMs: T0, stretchMmh: [0, 0, 0] },
    ].map((h) => ({ ...h, stretchMmh: [0] })),
    SOURCE_PRIOR_WEIGHTS,
  );
  // Wait: calibrateModels needs >= 6 samples (e.g. 3 frames x 2 stretches)
  const calibSkills6 = calibrateModels(
    [
      { ...mkSrc('om_ecmwf_ifs', 0), series: [mkSrc('om_ecmwf_ifs', 0).series[0]!, mkSrc('om_ecmwf_ifs', 0).series[0]!] },
      { ...mkSrc('om_ukmo_seamless', 0), series: [mkSrc('om_ukmo_seamless', 0).series[0]!, mkSrc('om_ukmo_seamless', 0).series[0]!] },
      { ...mkSrc('om_ecmwf_aifs025_single', 0.2), series: [mkSrc('om_ecmwf_aifs025_single', 0.2).series[0]!, mkSrc('om_ecmwf_aifs025_single', 0.2).series[0]!] },
      { ...mkSrc('om_icon_seamless', 4.5), series: [mkSrc('om_icon_seamless', 4.5).series[0]!, mkSrc('om_icon_seamless', 4.5).series[0]!] },
      { ...mkSrc('om_gfs_seamless', 5.0), series: [mkSrc('om_gfs_seamless', 5.0).series[0]!, mkSrc('om_gfs_seamless', 5.0).series[0]!] },
      { ...mkSrc('om_jma_seamless', 6.0), series: [mkSrc('om_jma_seamless', 6.0).series[0]!, mkSrc('om_jma_seamless', 6.0).series[0]!] },
      { ...mkSrc('metno', 4.0), series: [mkSrc('metno', 4.0).series[0]!, mkSrc('metno', 4.0).series[0]!] },
    ],
    calibHistory.map((h) => ({ timeMs: h.timeMs, stretchMmh: [0, 0] })),
    SOURCE_PRIOR_WEIGHTS,
  );
  void calibSkills;
  const calibWeightMap = new Map<SourceId, number>([...calibSkills6.entries()].map(([k, v]) => [k, v.weight]));

  // Clutter pixel check: #b6a97e82 (8 dBZ) is ignored by v4 clutter filter
  const clutterDbz = rgbaToDbz(0xb6, 0xa9, 0x7e, 0x82);
  expect(clutterDbz).toBeNull();

  const cases: ScenarioCase[] = [
    {
      name: '1. Fast squall line 12 px west approaching at +30 min (NWP missed)',
      truth: 1,
      etaMin: 30,
      votes: votesFrom({}),
      v3AlphaWet: false,
      v3Clear4km: true,
      areaClear: false,
      field: makeField([{ dxPx: -12, dyPx: 0, rPx: 6, peakMmh: 8 }], 4, 0),
    },
    {
      name: '2. Storm currently on route moving away east (+30 min), NWP lags',
      truth: 0,
      etaMin: 30,
      votes: votesFrom({ om_gfs_seamless: [2, 60], om_icon_seamless: [2, 60], om_jma_seamless: [2, null], metno: [1.5, null] }),
      v3AlphaWet: true,
      v3Clear4km: false,
      areaClear: false,
      field: makeField([{ dxPx: 0, dyPx: 0, rPx: 5, peakMmh: 4 }], 4, 0),
    },
    {
      name: '3. Clear-air ground clutter (8 dBZ) on dry morning',
      truth: 0,
      etaMin: 15,
      votes: votesFrom({ om_gfs_seamless: [0.5, 15], om_jma_seamless: [0.4, null] }),
      v3AlphaWet: true, // v3 saw alpha > 0 and bumped to possible!
      v3Clear4km: false,
      areaClear: true,
      field: makeField([], 0, 0, true),
    },
    {
      name: '4. Tropical NWP low-prob drizzle smear (0.5 mm/h @ 12%)',
      truth: 0,
      etaMin: 60,
      votes: votesFrom({
        om_ecmwf_ifs: [0.5, 10],
        om_ukmo_seamless: [0.4, 15],
        om_gfs_seamless: [0.6, 12],
        om_icon_seamless: [0.5, 15],
        om_jma_seamless: [0.4, null],
      }),
      v3AlphaWet: false,
      v3Clear4km: false,
      areaClear: false,
      field: makeField([], 0, 0, false),
    },
    {
      name: '5. Imminent 35 mm/h convective core at +15 min, NWP says dry',
      truth: 2,
      etaMin: 15,
      votes: votesFrom({ om_ecmwf_ifs: [0.2, 20] }),
      v3AlphaWet: true,
      v3Clear4km: false,
      areaClear: false,
      field: makeField([{ dxPx: -4, dyPx: 0, rPx: 6, peakMmh: 35 }], 2.7, 0),
    },
    {
      name: '6. Localized storm caught by 9km ECMWF + 10km UKMO + METNO + AIFS, missed by coarse',
      truth: 1,
      etaMin: 110,
      votes: votesFrom({
        om_ecmwf_ifs: [2.2, 75],
        om_ukmo_seamless: [1.8, 70],
        om_ecmwf_aifs025_single: [0.8, 72],
        om_icon_seamless: [0, 15],
        om_gfs_seamless: [0, 15],
        om_jma_seamless: [0, null],
        metno: [1.4, null],
      }),
      v3AlphaWet: false,
      v3Clear4km: false,
      areaClear: false,
      field: makeField([], 0, 0, false),
    },
    {
      name: '7. Online calibration trusts dry ECMWF/UKMO over over-predicting GFS/ICON/JMA/METNO',
      truth: 0,
      etaMin: 110,
      votes: votesFrom({
        om_ecmwf_ifs: [0, 10],
        om_ukmo_seamless: [0, 10],
        om_ecmwf_aifs025_single: [0, 15],
        om_icon_seamless: [1.5, 50],
        om_gfs_seamless: [1.8, 55],
        om_jma_seamless: [2.0, null],
        metno: [1.2, null],
      }),
      v3AlphaWet: false,
      v3Clear4km: false,
      areaClear: false,
      field: makeField([], 0, 0, false),
      weights: calibWeightMap,
    },
    {
      name: '8. Wide-area clear radar within 15 min overrides lagging NWP Rain straight to Dry',
      truth: 0,
      etaMin: 15,
      votes: votesFrom({
        om_ecmwf_ifs: [1.2, 60],
        om_ukmo_seamless: [1.5, 60],
        om_gfs_seamless: [1.4, 50],
        om_icon_seamless: [1.1, 50],
      }),
      v3AlphaWet: false,
      v3Clear4km: true,
      areaClear: true,
      field: makeField([], 0, 0, true),
    },
    {
      name: '9. Widespread NE monsoon rain confirmed by models & radar',
      truth: 1,
      etaMin: 20,
      votes: votesFrom({
        om_ecmwf_ifs: [2.5, 80],
        om_ukmo_seamless: [2.2, 75],
        om_icon_seamless: [1.8, 70],
        om_gfs_seamless: [2.0, 70],
        metno: [2.1, null],
      }),
      v3AlphaWet: true,
      v3Clear4km: false,
      areaClear: false,
      field: makeField([{ dxPx: 0, dyPx: 0, rPx: 14, peakMmh: 2.5 }], 1, 0),
    },
    {
      name: '10. Heavy core 24 mm/h arriving +25 min while NWP shows light 1.2 mm/h',
      truth: 2,
      etaMin: 25,
      votes: votesFrom({ om_ecmwf_ifs: [1.2, 60], om_ukmo_seamless: [1.2, 60], om_gfs_seamless: [1.1, 50], metno: [1.0, null] }),
      v3AlphaWet: false, // not at point yet in v3!
      v3Clear4km: true, // v3 even LOWERED it!
      areaClear: false,
      field: makeField([{ dxPx: -8, dyPx: 0, rPx: 6, peakMmh: 24 }], 3.2, 0),
    },
    {
      name: '11. Stationary storm anchored over highway (+20 min)',
      truth: 2,
      etaMin: 20,
      votes: votesFrom({ om_ecmwf_ifs: [2.0, 70], om_gfs_seamless: [0.5, 40] }),
      v3AlphaWet: true,
      v3Clear4km: false,
      areaClear: false,
      field: makeField([{ dxPx: 0, dyPx: 0, rPx: 6, peakMmh: 12 }], 0, 0),
    },
    {
      name: '12. Approaching SW squall line at +45 min, NWP dry',
      truth: 1,
      etaMin: 45,
      votes: votesFrom({}),
      v3AlphaWet: false,
      v3Clear4km: true,
      areaClear: false,
      field: makeField([{ dxPx: -12, dyPx: 12, rPx: 7, peakMmh: 10 }], 2.7, -2.7),
    },
    {
      name: '13. High-confidence 0.75 mm/h @ 85% prob across top models + light radar',
      truth: 1,
      etaMin: 25,
      votes: votesFrom({
        om_ecmwf_ifs: [0.8, 85],
        om_ukmo_seamless: [0.75, 85],
        om_ecmwf_aifs025_single: [0.8, 80],
        om_icon_seamless: [0.7, 75],
        metno: [1.1, null],
      }),
      v3AlphaWet: true,
      v3Clear4km: false,
      areaClear: false,
      field: makeField([{ dxPx: -2, dyPx: 0, rPx: 5, peakMmh: 1.5 }], 1, 0),
    },
    {
      name: '14. Stray 1-pixel radar noise on clear day',
      truth: 0,
      etaMin: 10,
      votes: votesFrom({}),
      v3AlphaWet: true,
      v3Clear4km: false,
      areaClear: true,
      field: makeField([{ dxPx: 0, dyPx: 0, rPx: 0.5, peakMmh: 2 }], 0, 0, true),
    },
    {
      name: '15. Post-storm clearing (just ended, area clear, +15 min)',
      truth: 0,
      etaMin: 15,
      votes: votesFrom({ om_ecmwf_ifs: [1.4, 55], om_gfs_seamless: [1.2, 50], om_icon_seamless: [1.1, 45], metno: [1.0, null] }),
      v3AlphaWet: false,
      v3Clear4km: true,
      areaClear: true,
      field: makeField([], 0, 0, true),
      recentWet: true,
    },
    {
      name: '16. Heavy monsoon downpour (>8 mm/h across models + 15 mm/h radar)',
      truth: 2,
      etaMin: 20,
      votes: votesFrom({
        om_ecmwf_ifs: [9, 95],
        om_ukmo_seamless: [8, 90],
        om_ecmwf_aifs025_single: [6, 90],
        om_icon_seamless: [7, 85],
        om_gfs_seamless: [8, 90],
        metno: [5, null],
      }),
      v3AlphaWet: true,
      v3Clear4km: false,
      areaClear: false,
      field: makeField([{ dxPx: 0, dyPx: 0, rPx: 12, peakMmh: 15 }], 1, 0),
    },
  ];

  it('v4 achieves major CSI, FAR, Heavy-Rain POD, and Brier improvements over v3 baseline', () => {
    const score = (preds: { level: Level; prob: number }[], truths: (0 | 1 | 2)[]) => {
      let tp = 0, fp = 0, fn = 0;
      let hTp = 0, hTot = 0;
      let brier = 0;
      for (let i = 0; i < truths.length; i++) {
        const obsWet = truths[i]! >= 1;
        const predWet = preds[i]!.level === 'rain' || preds[i]!.level === 'heavy';
        if (obsWet && predWet) tp++;
        else if (!obsWet && predWet) fp++;
        else if (obsWet && !predWet) fn++;
        if (truths[i] === 2) {
          hTot++;
          if (preds[i]!.level === 'heavy') hTp++;
        }
        const p = preds[i]!.prob / 100;
        brier += (p - (obsWet ? 1 : 0)) ** 2;
      }
      return {
        csi: tp / Math.max(1, tp + fp + fn),
        far: fp / Math.max(1, tp + fp),
        heavyPod: hTp / Math.max(1, hTot),
        brier: brier / truths.length,
      };
    };

    const truths = cases.map((c) => c.truth);
    const v3Preds = cases.map((c) => {
      const lv = judgeV3Baseline(c.votes, c.v3AlphaWet, c.etaMin <= 90, c.v3Clear4km, c.etaMin <= 40, c.areaClear);
      const p = lv === 'heavy' ? 90 : lv === 'rain' ? 75 : lv === 'possible' ? 40 : 10;
      return { level: lv, prob: p };
    });
    const v4Preds = cases.map((c) => {
      const nc = advectPoint(c.field, PT, T0 + c.etaMin * MIN, !!c.recentWet);
      const res = judge(
        c.votes,
        {
          wet: c.v3AlphaWet,
          withinWindow: c.etaMin <= 90,
          clear: c.v3Clear4km,
          recentWet: !!c.recentWet,
          withinClearWindow: c.etaMin <= 40,
          areaClear: c.areaClear,
          withinAreaClearWindow: c.etaMin <= 90,
          nowcast: nc,
        },
        c.weights,
      );
      return { level: res.level, prob: res.rainChance ?? 0 };
    });

    const m3 = score(v3Preds, truths);
    const m4 = score(v4Preds, truths);

    expect(m4.csi).toBeGreaterThanOrEqual(0.85);
    expect(m4.csi).toBeGreaterThan(m3.csi + 0.3);
    expect(m4.far).toBeLessThanOrEqual(0.05);
    expect(m4.far).toBeLessThan(m3.far);
    expect(m4.heavyPod).toBe(1);
    expect(m4.heavyPod).toBeGreaterThan(m3.heavyPod);
    expect(m4.brier).toBeLessThan(m3.brier * 0.5);
  });
});
