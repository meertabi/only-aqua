/**
 * P2P Books — reading mode ("fully offline while reading").
 *
 * enterReadingMode():
 *   1. tells the server "I'm reading" (no pushes: no message notifications, no call rings),
 *   2. closes the WebSocket / Metered realtime (AuthContext listens to this module),
 *   3. blocks every new request to /api/* (no traffic, no click logging) until the book closes.
 * exitReadingMode():
 *   opens the gate again, fires a synthetic `online` event — the app's existing resume path then
 *   reconnects the socket instantly, flushes the outbox and reloads the chats — and tells the
 *   server the user is back (pushes resume).
 *
 * If the app goes to the background while a book is open, pushes are re-enabled (the user is not
 * looking at the book); they are paused again when the app comes back to the book.
 */
import { getAuthToken } from '../api.ts';

type Listener = (paused: boolean) => void;

let paused = false;
let gateInstalled = false;
const listeners = new Set<Listener>();
let nativeFetch: typeof fetch | null = null;

function isApiRequest(input: RequestInfo | URL): boolean {
  try {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw, window.location.href);
    if (url.origin !== window.location.origin) return false;
    return url.pathname.startsWith('/api/');
  } catch {
    return false;
  }
}

function installGate(): void {
  if (gateInstalled || typeof window === 'undefined') return;
  gateInstalled = true;
  nativeFetch = window.fetch.bind(window);
  const gated: typeof fetch = (input, init) => {
    if (paused && isApiRequest(input)) {
      return Promise.reject(new TypeError('Offline while reading (P2P Books).'));
    }
    return nativeFetch!(input, init);
  };
  window.fetch = gated;
}

/** Direct request that bypasses the gate (only used for the reading on/off signal itself). */
function signalServer(on: boolean): Promise<void> {
  installGate();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-Requested-With': 'XMLHttpRequest',
  };
  const token = getAuthToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  const req = nativeFetch!('/api/books/reading', {
    method: 'POST',
    credentials: 'include',
    keepalive: true,
    headers,
    // lease: the server ends reading mode by itself if the heartbeat below stops (Books window sent
    // to Recents / killed and the "off" signal never arrived).
    body: JSON.stringify(on ? { on: true, lease: true } : { on: false }),
  })
    .then(() => undefined)
    .catch(() => undefined);
  // Never let a slow network delay opening/closing a book.
  return Promise.race([req, new Promise<void>((r) => window.setTimeout(r, 1200))]);
}

export function isReadingPaused(): boolean {
  return paused;
}

export function onReadingModeChange(fn: Listener): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

function emit(): void {
  for (const fn of Array.from(listeners)) {
    try {
      fn(paused);
    } catch {
      // ignore listener errors
    }
  }
}

let hiddenHandlerInstalled = false;
let leaseTimer: number | null = null;
const LEASE_RENEW_MS = 60_000;

function stopLease(): void {
  if (leaseTimer !== null) {
    window.clearInterval(leaseTimer);
    leaseTimer = null;
  }
}

function startLease(): void {
  stopLease();
  leaseTimer = window.setInterval(() => {
    if (!paused) {
      stopLease();
      return;
    }
    if (document.visibilityState === 'visible') void signalServer(true);
  }, LEASE_RENEW_MS);
}

function onVisibility(): void {
  if (!paused) return;
  const visible = document.visibilityState === 'visible';
  void signalServer(visible);
  if (visible) startLease();
  else stopLease();
}

export async function enterReadingMode(): Promise<void> {
  if (paused) return;
  installGate();
  await signalServer(true);
  paused = true;
  startLease();
  if (!hiddenHandlerInstalled) {
    hiddenHandlerInstalled = true;
    document.addEventListener('visibilitychange', onVisibility);
  }
  emit();
}

export function exitReadingMode(): void {
  if (!paused) return;
  paused = false;
  stopLease();
  emit();
  // Reuse the app's normal "back online" path: reconnect socket, flush outbox, reload chats.
  try {
    window.dispatchEvent(new Event('online'));
  } catch {
    // ignore
  }
  void signalServer(false);
}
