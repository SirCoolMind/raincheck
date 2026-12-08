import { describe, it, expect } from 'vitest';
import { globalPixelFor, kmPerZoomPx } from '../../src/core/geo';
import { advectPoint, advectStretchCorridor, estimateMotion } from '../../src/core/nowcast';
import type { RadarField } from '../../src/core/types';

const MIN = 60_000;
const T0 = Date.parse('2026-11-20T08:00:00+08:00');
const ZOOM = 7;
const ROUTE_PT = { lat: 3.05, lon: 101.68 };
const GP = globalPixelFor(ROUTE_PT, ZOOM);

function makeGrid(w: number, h: number, cx: number, cy: number, radius: number, peakMmh: number): Float32Array {
  const g = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const d = Math.hypot(x - cx, y - cy);
      if (d <= radius) {
        g[y * w + x] = peakMmh * Math.max(0.2, 1 - d / (radius + 1));
      }
    }
  }
  return g;
}

describe('optical-flow motion & Lagrangian advection', () => {
  const W = 96;
  const H = 96;
  const kmPerPx = kmPerZoomPx(ROUTE_PT.lat, ZOOM);

  it('tracks an eastward-moving storm cell across 3 frames', () => {
    const f0 = makeGrid(W, H, 28, 48, 8, 12);
    const f1 = makeGrid(W, H, 32, 48, 8, 12); // +4 px east / 10 min (~29 km/h)
    const f2 = makeGrid(W, H, 36, 48, 8, 12);
    const motion = estimateMotion(
      [
        { timeMs: T0 - 20 * MIN, grid: f0 },
        { timeMs: T0 - 10 * MIN, grid: f1 },
        { timeMs: T0, grid: f2 },
      ],
      W,
      H,
      kmPerPx,
    );
    expect(motion.tracked).toBe(true);
    expect(motion.vxPx).toBeCloseTo(4, 0);
    expect(motion.vyPx).toBeCloseTo(0, 0);
    expect(motion.bearingDeg).toBeGreaterThan(80);
    expect(motion.bearingDeg).toBeLessThan(100);
    expect(motion.speedKmh).toBeGreaterThan(20);
    expect(motion.speedKmh).toBeLessThan(40);
    expect(motion.correlation).toBeGreaterThan(0.8);
    expect(motion.trendLabel).toBe('steady');
  });

  it('detects intensifying and weakening storm trends', () => {
    const small = makeGrid(W, H, 40, 48, 6, 6);
    const mid = makeGrid(W, H, 42, 48, 8, 10);
    const big = makeGrid(W, H, 44, 48, 10, 16);
    const growing = estimateMotion(
      [
        { timeMs: T0 - 20 * MIN, grid: small },
        { timeMs: T0 - 10 * MIN, grid: mid },
        { timeMs: T0, grid: big },
      ],
      W,
      H,
      kmPerPx,
    );
    expect(growing.tracked).toBe(true);
    expect(growing.trendLabel).toBe('intensifying');

    const shrinking = estimateMotion(
      [
        { timeMs: T0 - 20 * MIN, grid: big },
        { timeMs: T0 - 10 * MIN, grid: mid },
        { timeMs: T0, grid: small },
      ],
      W,
      H,
      kmPerPx,
    );
    expect(shrinking.tracked).toBe(true);
    expect(shrinking.trendLabel).toBe('weakening');
  });

  it('returns untracked cleanly on empty or uniform grids without NaN', () => {
    const empty = new Float32Array(W * H);
    const mEmpty = estimateMotion(
      [
        { timeMs: T0 - 10 * MIN, grid: empty },
        { timeMs: T0, grid: empty },
      ],
      W,
      H,
      kmPerPx,
    );
    expect(mEmpty.tracked).toBe(false);
    expect(Number.isFinite(mEmpty.speedKmh)).toBe(true);

    const uniform = new Float32Array(W * H).fill(2);
    const mUni = estimateMotion(
      [
        { timeMs: T0 - 10 * MIN, grid: uniform },
        { timeMs: T0, grid: uniform },
      ],
      W,
      H,
      kmPerPx,
    );
    expect(mUni.tracked).toBe(false);
  });

  it('advects an approaching cell onto the highway at ETA +30 min, and clears after it passes', () => {
    const originX = Math.round(GP.x) - 48;
    const originY = Math.round(GP.y) - 48;
    // Storm is 12 px WEST of ROUTE_PT, moving EAST at +4 px / 10 min → hits ROUTE_PT in 30 min!
    const grid = makeGrid(W, H, 48 - 12, 48, 7, 15);
    const field: RadarField = {
      zoom: ZOOM,
      originX,
      originY,
      width: W,
      height: H,
      mmh: grid,
      frameMs: T0,
      kmPerPx,
      motion: {
        vxPx: 4,
        vyPx: 0,
        speedKmh: 29,
        bearingDeg: 90,
        correlation: 0.92,
        tracked: true,
        trend: 1,
        trendLabel: 'steady',
      },
      areaWetShare: 0.05,
      areaClear: false,
      history: [],
    };

    const atNow = advectPoint(field, ROUTE_PT, T0);
    expect(atNow!.observedMmh).toBe(0);
    expect(atNow!.upstreamClear).toBe(true);

    const at30 = advectPoint(field, ROUTE_PT, T0 + 30 * MIN);
    expect(at30!.advectedMmh).toBeGreaterThan(4);
    expect(at30!.hitCoverage).toBeGreaterThan(0.5);
    expect(at30!.upstreamClear).toBe(false);
    expect(at30!.confidence).toBeGreaterThan(0.4);

    // At +70 min the cell has passed well east of the point
    const at70 = advectPoint(field, ROUTE_PT, T0 + 70 * MIN);
    expect(at70!.advectedMmh).toBe(0);
    expect(at70!.upstreamClear).toBe(true);

    // Outside [-15, +90] returns null
    expect(advectPoint(field, ROUTE_PT, T0 + 95 * MIN)).toBeNull();
  });

  it('advectStretchCorridor catches rain hitting one end of a stretch polyline', () => {
    const originX = Math.round(GP.x) - 48;
    const originY = Math.round(GP.y) - 48;
    // Put storm 10 px south of midpoint, right on the 75% corridor point
    const southPt = { lat: ROUTE_PT.lat - 0.11, lon: ROUTE_PT.lon };
    const sgp = globalPixelFor(southPt, ZOOM);
    const grid = makeGrid(W, H, Math.round(sgp.x) - originX, Math.round(sgp.y) - originY, 4, 10);
    const field: RadarField = {
      zoom: ZOOM,
      originX,
      originY,
      width: W,
      height: H,
      mmh: grid,
      frameMs: T0,
      kmPerPx,
      motion: { vxPx: 0, vyPx: 0, speedKmh: 0, bearingDeg: 0, correlation: 0.8, tracked: true, trend: 1, trendLabel: 'steady' },
      areaWetShare: 0.02,
      areaClear: false,
      history: [],
    };
    const nc = advectStretchCorridor(
      field,
      {
        mid: ROUTE_PT,
        coords: [
          [ROUTE_PT.lon, ROUTE_PT.lat + 0.05],
          [ROUTE_PT.lon, ROUTE_PT.lat],
          [southPt.lon, southPt.lat],
          [southPt.lon, southPt.lat - 0.02],
        ],
      },
      T0 + 5 * MIN,
    );
    expect(nc!.advectedMmh).toBeGreaterThan(2);
  });
});
