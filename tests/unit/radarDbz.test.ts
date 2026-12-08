import { describe, it, expect } from 'vitest';
import { CLUTTER_MAX_DBZ, dbzToMmh, isClutterPixel, rgbaToDbz, rgbaToMmh } from '../../src/core/radarDbz';

describe('radarDbz (Universal Blue scheme 2)', () => {
  it('rejects transparent pixels and -10..14 dBZ clear-air clutter', () => {
    expect(rgbaToDbz(0, 0, 0, 0)).toBeNull();
    expect(rgbaToDbz(0x88, 0xdd, 0xee, 15)).toBeNull();
    // Exact Universal Blue clutter samples: 0 dBZ (#827b6949) and 14 dBZ (#ded097be)
    expect(isClutterPixel(0x82, 0x7b, 0x69, 0x49)).toBe(true);
    expect(isClutterPixel(0xde, 0xd0, 0x97, 0xbe)).toBe(true);
    expect(rgbaToDbz(0x82, 0x7b, 0x69, 0x49)).toBeNull();
    expect(rgbaToDbz(0xde, 0xd0, 0x97, 0xbe)).toBeNull();
    expect(rgbaToMmh(0xde, 0xd0, 0x97, 0xbe)).toBe(0);
  });

  it('decodes Universal Blue rain bands accurately', () => {
    expect(rgbaToDbz(0x88, 0xdd, 0xee, 0xff)).toBe(CLUTTER_MAX_DBZ); // 15 dBZ
    expect(rgbaToDbz(0x00, 0xa3, 0xe0, 0xff)).toBe(20);
    expect(rgbaToDbz(0x00, 0x77, 0xaa, 0xff)).toBe(25);
    expect(rgbaToDbz(0xff, 0xee, 0x00, 0xff)).toBe(35);
    expect(rgbaToDbz(0xff, 0xaa, 0x00, 0xff)).toBe(40);
    expect(rgbaToDbz(0xc1, 0x00, 0x00, 0xff)).toBe(50);
    expect(rgbaToDbz(0xff, 0x77, 0xff, 0xff)).toBe(60);
    expect(rgbaToDbz(0xff, 0xff, 0xff, 0xff)).toBe(65);
  });

  it('handles synthetic alpha-only and E2E mock blue pixels', () => {
    // Black opaque test pixel → 26 dBZ (~1.5 mm/h)
    expect(rgbaToDbz(0, 0, 0, 200)).toBe(26);
    expect(rgbaToMmh(0, 0, 0, 255)).toBeGreaterThan(1);
    // E2E mock PNG_WET [40, 120, 255, 255] → blue rain band
    const dbz = rgbaToDbz(40, 120, 255, 255);
    expect(dbz).not.toBeNull();
    expect(dbz!).toBeGreaterThanOrEqual(18);
    expect(rgbaToMmh(40, 120, 255, 255)).toBeGreaterThanOrEqual(0.4);
  });

  it('converts dBZ to Marshall-Palmer mm/h monotonically', () => {
    expect(dbzToMmh(null)).toBe(0);
    expect(dbzToMmh(14)).toBe(0);
    expect(dbzToMmh(15)).toBeCloseTo(0.31, 1);
    expect(dbzToMmh(20)).toBeCloseTo(0.65, 1);
    expect(dbzToMmh(25)).toBeCloseTo(1.33, 1);
    expect(dbzToMmh(33)).toBeGreaterThan(4);
    expect(dbzToMmh(45)).toBeGreaterThan(20);
    expect(dbzToMmh(95)).toBe(150);
  });
});
