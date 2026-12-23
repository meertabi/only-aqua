/**
 * P2P Books as its own home-screen app (/books).
 *
 * - The library opens at /books without going through the chats, and keeps working when the
 *   website cannot be reached (the app shell comes from the service worker cache, the books and
 *   their positions from this device).
 * - While /books is open, the page points to its own manifest (/books.webmanifest: "P2P Books",
 *   orange icon, start_url /books), so "Install" / "Add to Home screen" creates a P2P Books icon.
 */
import { readShellCache } from '../shellCache.ts';

const UID_KEY = 'p2p_books_uid';

/** Remember which account's library is on this device (used by /books when signed out offline). */
export function rememberBooksUser(uid: string): void {
  try {
    localStorage.setItem(UID_KEY, uid);
  } catch {
    // ignore
  }
}

/** Library owner for /books: the signed-in user, else the last account that used Books here. */
export function booksUserId(authUid?: string | null): string | null {
  if (authUid) return authUid;
  try {
    if (localStorage.getItem('p2p_explicit_logout') === '1') return null;
  } catch {
    // ignore
  }
  const cached = readShellCache()?.user?.id;
  if (cached) return cached;
  try {
    return localStorage.getItem(UID_KEY);
  } catch {
    return null;
  }
}

export function isBooksPath(path = window.location.pathname): boolean {
  return path === '/books' || path.startsWith('/books/');
}

// ---------------------------------------------------------------------------
// Opened from the P2P Books home-screen icon, or from inside p2p chats?
//
// From the home-screen icon, P2P Books is its own app: no close (X) button and Back leaves the app.
// Otherwise the X would open p2p chats inside the Books app window, so two copies of the app would be
// open at once. Opened from p2p chats (the Books button, "Add to Home Screen", the long-press shortcut
// on the p2p icon), the X stays and goes back to the chats.
//
// The decision is made once per window, at the first page load (main.tsx), and kept in
// sessionStorage, so a reload keeps it. Every home-screen app window has its own sessionStorage.
// ---------------------------------------------------------------------------
const LAUNCH_KEY = 'p2p_books_launch_v1';
let booksAppLaunch: boolean | null = null;

function decideBooksAppLaunch(): boolean {
  if (!isBooksPath()) return false; // this window started on the chats
  // P2P Books icon added from the Android app / Windows app (its own Books window): no X.
  if (window.P2PBooksShell) return true;
  const w = window as unknown as { P2PNative?: unknown; __P2P_DESKTOP__?: unknown };
  if (w.P2PNative || w.__P2P_DESKTOP__) return false; // Android / Windows p2p app: always has the X
  if (!isRunningAsInstalledApp()) return false; // normal browser tab
  const params = new URLSearchParams(window.location.search);
  if (params.get('source') === 'p2p') return false; // long-press shortcut on the p2p chats icon
  // P2P Books icon: start_url /books?source=books-app, /books on older icons, or on iPhone the address
  // that was open when the icon was added (/books or /books?add=1). Opening Books from the chats never
  // gets here: that window started on the chats, so it was already decided "from chats" at its first load.
  return true;
}

/** Call once, as early as possible (main.tsx), before the app changes the URL. */
export function captureBooksLaunchMode(): boolean {
  if (booksAppLaunch !== null) return booksAppLaunch;
  let stored: string | null = null;
  try {
    stored = sessionStorage.getItem(LAUNCH_KEY);
  } catch {
    // ignore
  }
  if (stored === '1' || stored === '0') {
    booksAppLaunch = stored === '1';
  } else {
    booksAppLaunch = decideBooksAppLaunch();
    try {
      sessionStorage.setItem(LAUNCH_KEY, booksAppLaunch ? '1' : '0');
    } catch {
      // ignore
    }
  }
  return booksAppLaunch;
}

/** True when this window is the P2P Books home-screen app (no X, Back leaves the app). */
export function isBooksAppLaunch(): boolean {
  return booksAppLaunch ?? captureBooksLaunchMode();
}

// ---------------------------------------------------------------------------
// P2P Books icon from inside the Android app (APK) / Windows app (.exe)
//
// The apps add the icon themselves with one tap: no Chrome, no copying the link.
//  - Android app 2.1.6+: P2PNative.addBooksShortcut() asks the launcher to pin a "P2P Books" icon
//    (Android shows its own "Add to Home screen" confirmation).
//  - Windows app 2.0.3+: window.p2pDesktopAddBooksShortcut() puts "P2P Books" on the desktop and
//    in the Start menu.
// The icon opens P2P Books in its own app window (window.P2PBooksShell is set there): no X, no
// chats, no realtime socket / call ringing (the chats app keeps doing that), works offline.
// ---------------------------------------------------------------------------
export type NativeBooksShortcut = 'android' | 'windows';
export type NativeBooksShortcutResult = 'added' | 'requested' | 'exists' | 'unsupported' | 'error';

declare global {
  interface Window {
    /** Set by the Android / Windows app in its own P2P Books window. */
    P2PBooksShell?: { platform?: string; exit?: () => void };
    /** Android app 2.1.6+: pins P2P Books shortcut to home screen. */
    P2PNative?: { addBooksShortcut?: () => string | null | undefined };
    /** Windows app 2.0.3+: adds P2P Books to the desktop and Start menu. */
    p2pDesktopAddBooksShortcut?: () => Promise<string>;
  }
}

let nativeShortcutUnsupported = false;

/** Which app can add the P2P Books icon by itself (null: browser, an older app version, or a launcher
 *  that cannot pin icons). */
export function nativeBooksShortcut(): NativeBooksShortcut | null {
  if (typeof window === 'undefined' || window.P2PBooksShell || nativeShortcutUnsupported) return null;
  try {
    if (typeof window.P2PNative?.addBooksShortcut === 'function') return 'android';
    if (typeof window.p2pDesktopAddBooksShortcut === 'function') return 'windows';
  } catch {
    // ignore
  }
  return null;
}

export async function addNativeBooksShortcut(): Promise<NativeBooksShortcutResult> {
  const known: NativeBooksShortcutResult[] = ['added', 'requested', 'exists', 'unsupported', 'error'];
  try {
    let r: string | null | undefined;
    const kind = nativeBooksShortcut();
    if (kind === 'android') r = window.P2PNative?.addBooksShortcut?.();
    else if (kind === 'windows') r = await window.p2pDesktopAddBooksShortcut?.();
    else return 'unsupported';
    const res = known.includes(r as NativeBooksShortcutResult) ? (r as NativeBooksShortcutResult) : 'error';
    if (res === 'unsupported') nativeShortcutUnsupported = true; // show the manual steps from now on
    return res;
  } catch {
    return 'error';
  }
}

/** Toast text for a native result; null when the caller should show the manual steps instead. */
export function nativeBooksShortcutMessage(r: NativeBooksShortcutResult): string | null {
  const win = typeof window !== 'undefined' && typeof window.p2pDesktopAddBooksShortcut === 'function';
  if (r === 'added') return win ? 'P2P Books was added to your desktop and Start menu' : 'P2P Books was added to your home screen';
  if (r === 'requested') return 'Tap Add to put P2P Books on your home screen';
  if (r === 'exists') return win ? 'P2P Books is already on your desktop' : 'P2P Books is already on your home screen';
  if (r === 'error') return 'Could not add P2P Books. Please try again.';
  return null;
}

/** This window is the P2P Books window of the Android / Windows app (icon added from the app). */
export function isNativeBooksWindow(): boolean {
  return typeof window !== 'undefined' && Boolean(window.P2PBooksShell) && isBooksAppLaunch();
}

// ---------------------------------------------------------------------------
// Own manifest / icon while /books is open
// ---------------------------------------------------------------------------
interface Saved {
  manifest: string | null;
  appleIcon: string | null;
  appleTitle: string | null;
  theme: string | null;
  title: string;
}
let saved: Saved | null = null;

const q = <T extends Element>(sel: string) => document.head.querySelector<T>(sel);

export function applyBooksAppIdentity(): () => void {
  if (saved) return restoreIdentity;
  const manifest = q<HTMLLinkElement>('link[rel="manifest"]');
  const apple = q<HTMLLinkElement>('link[rel="apple-touch-icon"]');
  const appleTitle = q<HTMLMetaElement>('meta[name="apple-mobile-web-app-title"]');
  const theme = q<HTMLMetaElement>('meta[name="theme-color"]');
  saved = {
    manifest: manifest?.getAttribute('href') ?? null,
    appleIcon: apple?.getAttribute('href') ?? null,
    appleTitle: appleTitle?.getAttribute('content') ?? null,
    theme: theme?.getAttribute('content') ?? null,
    title: document.title,
  };
  let link = manifest;
  if (!link) {
    link = document.createElement('link');
    link.rel = 'manifest';
    document.head.append(link);
  }
  link.setAttribute('href', '/books.webmanifest');
  apple?.setAttribute('href', '/books-apple-touch-icon.png');
  appleTitle?.setAttribute('content', 'P2P Books');
  document.title = 'P2P Books';
  return restoreIdentity;
}

function restoreIdentity(): void {
  if (!saved) return;
  const s = saved;
  saved = null;
  const manifest = q<HTMLLinkElement>('link[rel="manifest"]');
  if (manifest) {
    if (s.manifest) manifest.setAttribute('href', s.manifest);
    else manifest.remove();
  }
  if (s.appleIcon) q<HTMLLinkElement>('link[rel="apple-touch-icon"]')?.setAttribute('href', s.appleIcon);
  if (s.appleTitle) q<HTMLMetaElement>('meta[name="apple-mobile-web-app-title"]')?.setAttribute('content', s.appleTitle);
  if (s.theme) q<HTMLMetaElement>('meta[name="theme-color"]')?.setAttribute('content', s.theme);
  document.title = s.title;
}

// ---------------------------------------------------------------------------
// Install prompt (Chrome / Edge / Android). Captured as early as possible.
// ---------------------------------------------------------------------------
interface InstallEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}
let deferred: InstallEvent | null = null;
export const BOOKS_INSTALL_READY = 'p2p:books-install-ready';
let listening = false;

export function listenForBooksInstall(): void {
  if (listening || typeof window === 'undefined') return;
  listening = true;
  window.addEventListener('beforeinstallprompt', (e) => {
    if (!isBooksPath()) return;
    e.preventDefault();
    deferred = e as InstallEvent;
    window.dispatchEvent(new Event(BOOKS_INSTALL_READY));
  });
  window.addEventListener('appinstalled', () => {
    if (isBooksPath()) deferred = null;
  });
}

export function canInstallBooks(): boolean {
  return Boolean(deferred);
}

export async function installBooks(): Promise<'accepted' | 'dismissed' | 'unavailable'> {
  const ev = deferred;
  if (!ev) return 'unavailable';
  try {
    await ev.prompt();
    const r = await ev.userChoice;
    if (r.outcome === 'accepted') deferred = null;
    return r.outcome;
  } catch {
    return 'unavailable';
  }
}

export function isRunningAsInstalledApp(): boolean {
  try {
    return (
      window.matchMedia('(display-mode: standalone)').matches ||
      window.matchMedia('(display-mode: minimal-ui)').matches ||
      (navigator as { standalone?: boolean }).standalone === true
    );
  } catch {
    return false;
  }
}

export type DeviceKind = 'ios' | 'android' | 'android-app' | 'desktop';

export function deviceKind(): DeviceKind {
  const ua = navigator.userAgent || '';
  const ios = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (ios) return 'ios';
  if (/Android/i.test(ua)) {
    return /; wv\)/.test(ua) || window.P2PNative ? 'android-app' : 'android';
  }
  return 'desktop';
}
