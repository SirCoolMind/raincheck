// Built on its own (vite.sw.config.ts) into sw-reminder.js, which public/sw.js loads with importScripts.
// A push from cron/push-send.php carries no data: it only wakes this worker about 20 minutes before a
// Morning or Evening departure. The worker reads the trips the app keeps in IndexedDB, forecasts the drive
// and shows the summary, so a reminder arrives with RainCheck closed.
import { notificationOptions, REMINDER_DRIVES_KEY, REMINDER_TRIPS_KEY, runReminder } from '../reminder';
import { idbGet } from '../sources/http';
import type { TripsState } from '../core/trips';
import type { ReminderDrives } from '../core/rideReminder';

declare const self: ServiceWorkerGlobalScope;

async function onPush(): Promise<void> {
  const trips = await idbGet<TripsState>(REMINDER_TRIPS_KEY);
  const drives = await idbGet<ReminderDrives>(REMINDER_DRIVES_KEY);
  if (drives && !drives.morning && !drives.evening) return; // all switched off: the app unsubscribes too
  const show = (t: { title: string; body: string }, preset: 'morning' | 'evening') =>
    self.registration.showNotification(t.title, notificationOptions(preset, t.body));
  // The push is sent 20 min ahead; allow for it arriving late (a phone in deep sleep) or a little early.
  const r = trips ? await runReminder(trips, Date.now(), show, { latestMin: 2, earliestMin: 25 }, drives) : 'none';
  if (r === 'none') {
    // Browsers expect every push to show something.
    await self.registration.showNotification('RainCheck', { body: 'Your drive leaves soon. Open RainCheck for the forecast.', tag: 'rc-ride', icon: '/icon-192.png' });
  }
}

self.addEventListener('push', (e) => e.waitUntil(onPush()));
