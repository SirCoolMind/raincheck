// PURE pre-drive reminder: when a Morning or Evening departure is 10–20 min away, and what the
// notification says. No DOM, no storage, no Notification API (main.ts owns those).
import { REMINDER_EARLIEST_MIN, REMINDER_LATEST_MIN } from '../config';
import { mytDateAt, mytSlotKey, formatHHMM } from './timing';
import { resolveSlot, type TripsState } from './trips';
import { levelLabel } from './summary';
import type { DepartureRow, Summary } from './types';

const MIN = 60_000;
const DAY = 24 * 60 * MIN;

export type ReminderPreset = 'morning' | 'evening';
/** Which drives get a reminder (Settings → Reminders). */
export type ReminderDrives = Record<ReminderPreset, boolean>;
export const ALL_DRIVES: ReminderDrives = { morning: true, evening: true };

export interface DueReminder {
  preset: ReminderPreset;
  /** The departure this reminder is for (epoch ms). */
  departMs: number;
  /** Once-per-departure key, e.g. 'morning:2026-12-11'. */
  key: string;
}

/** Reminders only make sense once both daily trips are set up (Evening may mirror Morning). */
export function remindersAvailable(t: TripsState): boolean {
  return resolveSlot(t, 'morning').stops.length >= 2 && resolveSlot(t, 'evening').stops.length >= 2;
}

/**
 * The reminder due at `nowMs`, if any: a Morning or Evening departure between REMINDER_LATEST_MIN and
 * REMINDER_EARLIEST_MIN minutes from now (or within `win`) whose key is not in `sent`. Checks yesterday/today/tomorrow so a
 * departure just after midnight is still caught the evening before.
 */
export function dueReminder(
  t: TripsState,
  nowMs: number,
  sent: readonly string[] = [],
  win: { latestMin: number; earliestMin: number } = { latestMin: REMINDER_LATEST_MIN, earliestMin: REMINDER_EARLIEST_MIN },
  drives: ReminderDrives = ALL_DRIVES,
): DueReminder | null {
  if (!remindersAvailable(t)) return null;
  for (const preset of ['morning', 'evening'] as const) {
    if (!drives[preset]) continue;
    const today = mytDateAt(t[preset].time, nowMs);
    for (const departMs of [today - DAY, today, today + DAY]) {
      const lead = departMs - nowMs;
      if (lead < win.latestMin * MIN || lead > win.earliestMin * MIN) continue;
      const key = `${preset}:${mytSlotKey(departMs, 60).slice(0, 10)}`;
      if (!sent.includes(key)) return { preset, departMs, key };
    }
  }
  return null;
}

/** Keep only the keys of the last two days so the sent list never grows. */
export function pruneSent(sent: readonly string[], nowMs: number): string[] {
  const keep = new Set([nowMs - DAY, nowMs, nowMs + DAY].map((ms) => mytSlotKey(ms, 60).slice(0, 10)));
  return sent.filter((k) => keep.has(k.split(':')[1] ?? ''));
}

export interface ReminderText {
  title: string;
  body: string;
}

/**
 * Notification text: the trip's headline verdict, its detail and radar note, how many sources agree,
 * and a better departure when the scan found one with clearly less rain.
 */
export function reminderText(
  preset: ReminderPreset,
  tripName: string,
  departMs: number,
  summary: Summary | null,
  rows: DepartureRow[] = [],
  best: DepartureRow | null = null,
): ReminderText {
  const label = preset === 'morning' ? 'Morning' : 'Evening';
  const head = `${label} drive ${formatHHMM(departMs)}`;
  if (!summary || summary.level === 'nodata') {
    return { title: head, body: [tripName, 'No forecast for this drive right now. Open RainCheck to check again.'].filter(Boolean).join('\n') };
  }
  const lines = [summary.sentence];
  if (summary.detail) lines.push(summary.detail);
  if (summary.note) lines.push(summary.note);
  if (summary.total > 0) lines.push(`${summary.agree} of ${summary.total} sources agree`);
  const planned = rows.find((r) => r.departMs === departMs);
  if (best && planned && best.departMs !== departMs && best.wetMin + 5 <= planned.wetMin) {
    const wet = Math.round(best.wetMin);
    lines.push(`Better: leave ${formatHHMM(best.departMs)} (${wet === 0 ? 'dry' : `${wet} wet min`})`);
  }
  return { title: `${head} · ${levelLabel(summary.level)}`, body: [tripName, ...lines].filter(Boolean).join('\n') };
}
