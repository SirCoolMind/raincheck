import { describe, it, expect } from 'vitest';
import { dueReminder, pruneSent, reminderText, remindersAvailable } from '../../src/core/rideReminder';
import { parseMytLocal } from '../../src/core/timing';
import { addTrip, assignSlot, emptyTrips, setEveningMirror, setSlotTime, type TripsState } from '../../src/core/trips';
import type { DepartureRow, Summary } from '../../src/core/types';

const MIN = 60_000;
const at = (s: string) => parseMytLocal(s);
const stops = [
  { id: 'a', name: 'Home', lat: 3.07, lon: 101.51 },
  { id: 'b', name: 'Office', lat: 3.15, lon: 101.71 },
];

function withMorning(): TripsState {
  const r = addTrip(emptyTrips(), stops, 'Commute');
  return assignSlot(r.state, 'morning', r.trip!.id); // Evening mirrors Morning by default
}

describe('remindersAvailable', () => {
  it('needs both a Morning and an Evening trip', () => {
    expect(remindersAvailable(emptyTrips())).toBe(false);
    expect(remindersAvailable(withMorning())).toBe(true);
    // Evening no longer mirrors and has no trip of its own.
    expect(remindersAvailable(setEveningMirror(withMorning(), false))).toBe(false);
  });
});

describe('dueReminder', () => {
  const t = withMorning(); // 07:30 and 18:00

  it('fires 20 to 10 minutes before each departure', () => {
    expect(dueReminder(t, at('2026-12-11T07:05'))).toBeNull();
    expect(dueReminder(t, at('2026-12-11T07:10'))).toEqual({ preset: 'morning', departMs: at('2026-12-11T07:30'), key: 'morning:2026-12-11' });
    expect(dueReminder(t, at('2026-12-11T07:20'))?.preset).toBe('morning');
    expect(dueReminder(t, at('2026-12-11T07:21'))).toBeNull();
    expect(dueReminder(t, at('2026-12-11T17:45'))).toEqual({ preset: 'evening', departMs: at('2026-12-11T18:00'), key: 'evening:2026-12-11' });
  });

  it('fires once per departure', () => {
    expect(dueReminder(t, at('2026-12-11T07:15'), ['morning:2026-12-11'])).toBeNull();
    expect(dueReminder(t, at('2026-12-12T07:15'), ['morning:2026-12-11'])?.key).toBe('morning:2026-12-12');
  });

  it('catches a departure just after midnight the evening before', () => {
    const late = setSlotTime(t, 'evening', '00:05');
    expect(dueReminder(late, at('2026-12-11T23:50'))).toEqual({ preset: 'evening', departMs: at('2026-12-12T00:05'), key: 'evening:2026-12-12' });
  });

  it('skips a drive whose reminder is switched off', () => {
    const win = { latestMin: 10, earliestMin: 20 };
    expect(dueReminder(t, at('2026-12-11T07:15'), [], win, { morning: false, evening: true })).toBeNull();
    expect(dueReminder(t, at('2026-12-11T17:45'), [], win, { morning: false, evening: true })?.preset).toBe('evening');
    expect(dueReminder(t, at('2026-12-11T17:45'), [], win, { morning: true, evening: false })).toBeNull();
  });

  it('stays quiet without both trips', () => {
    expect(dueReminder(emptyTrips(), at('2026-12-11T07:15'))).toBeNull();
  });
});

describe('pruneSent', () => {
  it('keeps only recent keys', () => {
    expect(pruneSent(['morning:2026-12-01', 'morning:2026-12-11', 'evening:2026-12-10', 'junk'], at('2026-12-11T12:00'))).toEqual([
      'morning:2026-12-11',
      'evening:2026-12-10',
    ]);
  });
});

describe('reminderText', () => {
  const depart = at('2026-12-11T07:30');
  const summary: Summary = { level: 'rain', sentence: 'Rain 07:45–07:55 near Subang', detail: '', note: 'Storm moving east at 20 km/h', windows: [], agree: 5, total: 7 };
  const row = (offMin: number, wetMin: number): DepartureRow => ({ departMs: depart + offMin * MIN, wetMin, hasData: true, levels: [] });

  it('sums up the drive and suggests a drier departure', () => {
    const rows = [row(-20, 0), row(0, 15)];
    const t = reminderText('morning', 'Commute', depart, summary, rows, rows[0]!);
    expect(t.title).toBe('Morning drive 07:30 · Rain');
    expect(t.body.split('\n')).toEqual(['Commute', 'Rain 07:45–07:55 near Subang', 'Storm moving east at 20 km/h', '5 of 7 sources agree', 'Better: leave 07:10 (dry)']);
  });

  it('skips the suggestion when it is barely better', () => {
    const rows = [row(-10, 12), row(0, 15)];
    expect(reminderText('evening', 'Commute', depart, summary, rows, rows[0]!).body).not.toContain('Better');
  });

  it('says so when there is no forecast', () => {
    const t = reminderText('evening', 'Commute', depart, null);
    expect(t.title).toBe('Evening drive 07:30');
    expect(t.body).toContain('No forecast');
  });
});
