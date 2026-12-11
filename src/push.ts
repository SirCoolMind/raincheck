// Page side of push reminders: subscribe this browser with the server (api/push.php) so the pre-drive
// reminder arrives with RainCheck closed. The server gets only the push address and the two departure
// times; trips stay in this browser. Returns whether push is active; false falls back to the in-page timer.
export interface PushTimes {
  morning: string | null;
  evening: string | null;
}

const API = '/api/push.php';
const headers = { 'Content-Type': 'application/json' };

function keyBytes(b64url: string): Uint8Array {
  const b64 = b64url.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (b64url.length % 4)) % 4);
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

function sameKey(a: ArrayBuffer | null | undefined, b: Uint8Array): boolean {
  if (!a) return false;
  const x = new Uint8Array(a);
  return x.length === b.length && x.every((v, i) => v === b[i]);
}

export function pushSupported(): boolean {
  return typeof navigator !== 'undefined' && 'serviceWorker' in navigator && typeof PushManager !== 'undefined';
}

export async function syncPush(on: boolean, times: PushTimes): Promise<boolean> {
  if (!pushSupported()) return false;
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    if (!reg) return false;
    const existing = await reg.pushManager.getSubscription();
    if (!on) {
      if (existing) {
        await fetch(API, { method: 'POST', headers, body: JSON.stringify({ endpoint: existing.endpoint, remove: true }) }).catch(() => undefined);
        await existing.unsubscribe().catch(() => undefined);
      }
      return false;
    }
    const res = await fetch(API);
    if (!res.ok) return false; // server not set up for push
    const { publicKey } = (await res.json()) as { publicKey?: string };
    if (!publicKey) return false;
    const key = keyBytes(publicKey);
    let sub = existing;
    if (sub && !sameKey(sub.options.applicationServerKey, key)) {
      await sub.unsubscribe().catch(() => undefined); // the server's key changed
      sub = null;
    }
    sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    const saved = await fetch(API, { method: 'POST', headers, body: JSON.stringify({ endpoint: sub.endpoint, ...times }) });
    return saved.ok;
  } catch {
    return false;
  }
}
