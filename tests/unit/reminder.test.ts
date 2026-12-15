import 'fake-indexeddb/auto';
import { describe, it, expect, vi } from 'vitest';

// No network in unit tests: the route fails, so the reminder falls back to its "no forecast" text.
vi.mock('../../src/sources/osrm', () => ({ fetchRoute: async () => ({ route: null, health: {} }) }));

import { REMINDER_SENT_KEY, notificationOptions, runReminder } from '../../src/reminder';
import { idbGet } from '../../src/sources/http';
import { parseMytLocal } from '../../src/core/timing';
import { addTrip, assignSlot, emptyTrips } from '../../src/core/trips';

const stops = [
  { id: 'a', name: 'Home', lat: 3.07, lon: 101.51 },
  { id: 'b', name: 'Office', lat: 3.15, lon: 101.71 },
];
const r = addTrip(emptyTrips(), stops, 'Commute');
const trips = assignSlot(r.state, 'morning', r.trip!.id);

describe('runReminder (shared by the page and the service worker)', () => {
  it('shows the due reminder once, sharing the sent list through IndexedDB', async () => {
    const shown: { title: string; body: string; preset: string }[] = [];
    const show = async (t: { title: string; body: string }, preset: string) => void shown.push({ ...t, preset });
    const now = parseMytLocal('2026-12-11T07:12');
    expect(await runReminder(trips, parseMytLocal('2026-12-11T06:50'), show)).toBe('none');
    expect(await runReminder(trips, now, show)).toBe('sent');
    expect(shown).toEqual([{ title: 'Morning drive 07:30', body: expect.stringContaining('Commute'), preset: 'morning' }]);
    expect(await idbGet(REMINDER_SENT_KEY)).toEqual(['morning:2026-12-11']);
    // The other side (worker woken by the push) finds it already sent.
    expect(await runReminder(trips, now + 60_000, show, { latestMin: 2, earliestMin: 25 })).toBe('already');
    expect(shown).toHaveLength(1);
  });

  it('a late push still finds the departure inside the wider window', async () => {
    const shown: string[] = [];
    const now = parseMytLocal('2026-12-11T17:55'); // 5 min before 18:00: outside the page window
    expect(await runReminder(trips, now, async (t) => void shown.push(t.title))).toBe('none');
    expect(await runReminder(trips, now, async (t) => void shown.push(t.title), { latestMin: 2, earliestMin: 25 })).toBe('sent');
    expect(shown).toEqual(['Evening drive 18:00']);
  });

  it('says "off" when the due drive is switched off, and shows nothing', async () => {
    const shown: string[] = [];
    const now = parseMytLocal('2026-12-12T07:12');
    expect(await runReminder(trips, now, async (t) => void shown.push(t.title), undefined, { morning: false, evening: true })).toBe('off');
    expect(shown).toEqual([]);
  });

  it('tags notifications per tab so a second one replaces the first', () => {
    expect(notificationOptions('evening', 'x')).toMatchObject({ tag: 'rc-ride-evening', data: { preset: 'evening' } });
  });
});
