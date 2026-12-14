// Pre-drive reminder, shared by the page (while it is open) and the service worker (woken by a push).
// Works without a DOM: forecasts one tab's trip with the same sources and rules as main.ts's load(),
// builds the text and hands it to `show`. The sent list lives in IndexedDB so the page and the worker
// never send the same departure twice.
import { BEST_RANGE_MIN, BEST_STEP_MIN, SOURCE_PRIOR_WEIGHTS } from './config';
import { autoTripMin, displayName, resolveSlot, type TripsState } from './core/trips';
import { buildStretches, stretchPoints } from './core/timing';
import { evaluateTrip } from './core/evaluate';
import { calibrateModels } from './core/calibration';
import { summarize } from './core/summary';
import { pickBest, scanDepartures } from './core/bestTime';
import { ALL_DRIVES, dueReminder, pruneSent, reminderText, type ReminderDrives, type ReminderPreset, type ReminderText } from './core/rideReminder';
import type { DepartureRow, RadarDetail, RadarSample, SourceResult, Summary } from './core/types';
import { fetchRoute } from './sources/osrm';
import { fetchOpenMeteo } from './sources/openmeteo';
import { fetchMetNo } from './sources/metno';
import { fetchRadarIndex, sampleRadar, sampleRadarDetail, buildRadarField, browserImageLoader } from './sources/rainviewer';
import { idbGet, idbSet } from './sources/http';

const MIN = 60_000;
/** IndexedDB keys (the app's 'http' store): the trips the worker reads, and the departures already notified. */
export const REMINDER_TRIPS_KEY = 'reminder:trips';
export const REMINDER_SENT_KEY = 'reminder:sent';
/** Which drives are switched on (the worker cannot read localStorage). */
export const REMINDER_DRIVES_KEY = 'reminder:drives';

/** Forecast one tab's trip at one departure: headline summary plus the best-time scan around it. */
export async function forecastTrip(
  trips: TripsState,
  preset: ReminderPreset,
  departMs: number,
): Promise<{ summary: Summary; rows: DepartureRow[]; best: DepartureRow | null } | null> {
  const r = resolveSlot(trips, preset);
  if (r.stops.length < 2) return null;
  const { route } = await fetchRoute(r.stops);
  if (!route) return null;
  const stretches = buildStretches(route, r.stops, r.trip?.tripMin ?? autoTripMin(route.totalDurS));
  const points = stretchPoints(stretches);
  const signal = typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(20_000) : undefined;
  const wt = signal ? { signal } : {};
  const [om, mn, rv] = await Promise.all([
    fetchOpenMeteo(points, wt).catch(() => null),
    fetchMetNo(points, wt).catch(() => null),
    fetchRadarIndex(wt).catch(() => null),
  ]);
  const sources: SourceResult[] = [...(om ?? []), ...(mn ? [mn] : [])];
  if (!sources.some((x) => x.health.state !== 'failed' && x.series.some((p) => p !== null))) return null;
  let samples: RadarSample[] | null = null;
  let detail: RadarDetail[] | null = null;
  let field: Awaited<ReturnType<typeof buildRadarField>> | null = null;
  const latest = rv?.index?.frames.filter((fr) => fr.kind === 'past').at(-1);
  if (rv?.index && latest && Date.now() - latest.time <= 30 * MIN) {
    [samples, detail, field] = await Promise.all([
      sampleRadar(rv.index, points, browserImageLoader).catch(() => null),
      sampleRadarDetail(rv.index, points, browserImageLoader).catch(() => null),
      buildRadarField(rv.index, points, browserImageLoader).catch(() => null),
    ]);
  }
  const skills = field ? calibrateModels(sources, field.history, SOURCE_PRIOR_WEIGHTS) : null;
  const nowMs = Date.now();
  const run = (d: number) => evaluateTrip(stretches, d, sources, samples, nowMs, detail, field, skills);
  const rows = scanDepartures(departMs, run, BEST_RANGE_MIN, BEST_STEP_MIN);
  return { summary: summarize(run(departMs)), rows, best: pickBest(rows, nowMs - 5 * MIN) };
}

/** Same options from the page and the worker; the tag makes a second one replace the first instead of stacking. */
export function notificationOptions(preset: ReminderPreset, body: string): NotificationOptions {
  return { body, tag: `rc-ride-${preset}`, icon: '/icon-192.png', badge: '/icon-192.png', data: { preset } };
}

/**
 * Send the reminder that is due now, if any. 'sent' = shown; 'already' = this departure was notified before;
 * 'off' = due but that drive's reminder is switched off; 'none' = nothing due (or no trips). `win` widens the window for a push that arrives a little late.
 */
export async function runReminder(
  trips: TripsState,
  nowMs: number,
  show: (text: ReminderText, preset: ReminderPreset) => Promise<void>,
  win?: { latestMin: number; earliestMin: number },
  drives: ReminderDrives = ALL_DRIVES,
): Promise<'sent' | 'already' | 'none' | 'off'> {
  const sent = pruneSent((await idbGet<string[]>(REMINDER_SENT_KEY)) ?? [], nowMs);
  const due = dueReminder(trips, nowMs, sent, win, drives);
  if (!due) {
    if (dueReminder(trips, nowMs, [], win, drives)) return 'already';
    // A drive is due but its reminder is switched off (a push sent before the server heard of the change).
    return dueReminder(trips, nowMs, [], win) ? 'off' : 'none';
  }
  // Mark it first, so the other side (page or worker) or a slow forecast does not send it twice.
  await idbSet(REMINDER_SENT_KEY, [...sent, due.key]);
  const f = await forecastTrip(trips, due.preset, due.departMs).catch(() => null);
  await show(reminderText(due.preset, displayName(resolveSlot(trips, due.preset)), due.departMs, f?.summary ?? null, f?.rows, f?.best), due.preset);
  return 'sent';
}
