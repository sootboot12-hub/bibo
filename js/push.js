// bibo.run — Opt-In Web Push Notifications Client
// Works on Android Chrome, desktop browsers, and iOS Safari 16.4+ (installed Home Screen PWA).

const SUPABASE_URL = 'https://pqrrgnvjocofeazswerw.supabase.co';
const PUSH_ENDPOINT = `${SUPABASE_URL}/functions/v1/push-notify`;

// Public VAPID key (safe to expose to browsers; matching private key lives ONLY in Supabase Edge Function secrets).
export const VAPID_PUBLIC_KEY =
  'BGuXXqfRO0dVB0d7C7yB8i1AcxktNi7LbeHNGIb9xrfQoNOtQMavvGkj7jHo8iyot_Luw03xlVQ6ISzY1PSA6FI';

export const DEFAULT_TOPICS = ['daily', 'beacons', 'drops', 'comics'];

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

function isIosNonStandalone() {
  const ua = navigator.userAgent || '';
  const isIos = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone = window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone === true;
  return isIos && !standalone;
}

export function isPushSupported() {
  return (
    typeof window !== 'undefined' &&
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    'Notification' in window
  );
}

export async function getPushState() {
  if (isIosNonStandalone()) return 'ios-install';
  if (!isPushSupported()) return 'unsupported';
  if (Notification.permission === 'denied') return 'denied';
  if (Notification.permission === 'default') return 'default';
  try {
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    return sub ? 'subscribed' : 'unsubscribed';
  } catch {
    return 'unsubscribed';
  }
}

export async function subscribePush({ topics = DEFAULT_TOPICS } = {}) {
  if (isIosNonStandalone()) {
    return { ok: false, error: 'On iPhone/iPad, tap Share → Add to Home Screen first to enable alerts.' };
  }
  if (!isPushSupported()) {
    return { ok: false, error: 'Push notifications are not supported in this browser.' };
  }
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') {
    return { ok: false, error: perm === 'denied' ? 'Notifications are blocked in browser settings.' : 'Permission dismissed.' };
  }

  const reg = await navigator.serviceWorker.register('./sw.js', { scope: './' });
  await navigator.serviceWorker.ready;

  let sub = await reg.pushManager.getSubscription();
  if (!sub) {
    sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(VAPID_PUBLIC_KEY),
    });
  }

  const json = sub.toJSON();
  const res = await fetch(PUSH_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: 'subscribe',
      subscription: json,
      topics,
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) {
    return { ok: false, error: data.error || `Could not save alert subscription (HTTP ${res.status}).` };
  }
  return { ok: true, subscription: json };
}

export async function unsubscribePush() {
  if (!isPushSupported()) return { ok: true };
  try {
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    if (!sub) return { ok: true };
    const endpoint = sub.endpoint;
    await sub.unsubscribe();
    await fetch(PUSH_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'unsubscribe', endpoint }),
    }).catch(() => {});
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err?.message || 'Failed to unsubscribe.' };
  }
}

export async function showTestNotification() {
  if (!isPushSupported() || Notification.permission !== 'granted') {
    return { ok: false, error: 'Enable notifications first.' };
  }
  const reg = await navigator.serviceWorker.ready;
  await reg.showNotification('Bibo is ready to walk!', {
    body: 'Notifications are live. Watch for Golden Beacons, new manga & SOL skin drops.',
    icon: './assets/art/bibo-app-icon.jpg',
    badge: './assets/art/bibo-app-icon.jpg',
    tag: 'bibo-test',
    data: { url: './index.html' },
  });
  return { ok: true };
}
