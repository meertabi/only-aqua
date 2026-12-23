/**
 * P2P Books — immersive reading mode (hides device navigation & browser bars while reading).
 *
 * Uses:
 *   1. Standard Fullscreen API with `navigationUI: 'hide'` (hides Android system navigation bar,
 *      status bar, and browser chrome; falls back to Safari `webkitRequestFullscreen`).
 *   2. Optional native wrapper hooks (`window.P2PNative` / `window.P2PBooksShell`) when running
 *      inside the Android or Windows app shells.
 *   3. `<meta name="theme-color">` sync to match the book page background seamlessly on mobile
 *      devices where fullscreen API isn't allowed (e.g., iPhone Safari).
 *
 * Always fails silently when a browser or iframe disallows fullscreen.
 */

type FullscreenDocument = Document & {
  webkitFullscreenElement?: Element | null;
  msFullscreenElement?: Element | null;
  webkitFullscreenEnabled?: boolean;
  webkitExitFullscreen?: () => Promise<void> | void;
  msExitFullscreen?: () => Promise<void> | void;
};

type FullscreenElement = HTMLElement & {
  webkitRequestFullscreen?: (options?: { navigationUI?: 'hide' | 'show' | 'auto' }) => Promise<void> | void;
  msRequestFullscreen?: () => Promise<void> | void;
};

interface NativeBridge {
  setFullscreen?: (on: boolean) => unknown;
  setImmersiveMode?: (on: boolean) => unknown;
  hideSystemBars?: () => unknown;
  showSystemBars?: () => unknown;
  enterFullscreen?: () => unknown;
  exitFullscreen?: () => unknown;
}

const IMMERSIVE_CLASS = 'pb-immersive-reading';
let savedThemeColor: string | null = null;
let nativeImmersive = false;
let requestingFullscreen = false;

function getNativeBridges(): NativeBridge[] {
  if (typeof window === 'undefined') return [];
  const w = window as unknown as { P2PNative?: NativeBridge; P2PBooksShell?: NativeBridge };
  const bridges: NativeBridge[] = [];
  if (w.P2PNative && typeof w.P2PNative === 'object') bridges.push(w.P2PNative);
  if (w.P2PBooksShell && typeof w.P2PBooksShell === 'object') bridges.push(w.P2PBooksShell);
  return bridges;
}

function callNativeFullscreen(on: boolean): boolean {
  let called = false;
  for (const bridge of getNativeBridges()) {
    try {
      if (typeof bridge.setFullscreen === 'function') {
        bridge.setFullscreen(on);
        called = true;
      } else if (typeof bridge.setImmersiveMode === 'function') {
        bridge.setImmersiveMode(on);
        called = true;
      } else if (on && typeof bridge.hideSystemBars === 'function') {
        bridge.hideSystemBars();
        called = true;
      } else if (!on && typeof bridge.showSystemBars === 'function') {
        bridge.showSystemBars();
        called = true;
      } else if (on && typeof bridge.enterFullscreen === 'function') {
        bridge.enterFullscreen();
        called = true;
      } else if (!on && typeof bridge.exitFullscreen === 'function') {
        bridge.exitFullscreen();
        called = true;
      }
    } catch {
      // Ignore unsupported native bridge errors.
    }
  }
  return called;
}

export function isFullscreenSupported(): boolean {
  if (typeof document === 'undefined') return false;
  const doc = document as FullscreenDocument;
  const el = document.documentElement as FullscreenElement | null;
  const hasNative = getNativeBridges().some(
    (b) =>
      typeof b.setFullscreen === 'function' ||
      typeof b.setImmersiveMode === 'function' ||
      typeof b.hideSystemBars === 'function' ||
      typeof b.enterFullscreen === 'function'
  );
  if (hasNative) return true;
  const enabled = doc.fullscreenEnabled ?? doc.webkitFullscreenEnabled;
  if (enabled === false) return false;
  return Boolean(el?.requestFullscreen || el?.webkitRequestFullscreen || el?.msRequestFullscreen);
}

export function isDeviceFullscreen(): boolean {
  if (typeof document === 'undefined') return false;
  const doc = document as FullscreenDocument;
  return Boolean(nativeImmersive || doc.fullscreenElement || doc.webkitFullscreenElement || doc.msFullscreenElement);
}

/**
 * Call synchronously inside a user tap/click handler when opening a book so browsers grant
 * fullscreen permission and hide device navigation bars immediately.
 */
export function enterDeviceFullscreen(): void {
  if (typeof document === 'undefined') return;
  document.documentElement.classList.add(IMMERSIVE_CLASS);
  document.body?.classList.add(IMMERSIVE_CLASS);

  if (callNativeFullscreen(true)) {
    nativeImmersive = true;
  }

  const doc = document as FullscreenDocument;
  if (requestingFullscreen || doc.fullscreenElement || doc.webkitFullscreenElement || doc.msFullscreenElement) return;

  // Avoid noisy browser console warnings when invoked outside a user gesture (e.g., async mount).
  const ua = typeof navigator !== 'undefined' ? (navigator as Navigator & { userActivation?: { isActive?: boolean } }).userActivation : undefined;
  if (ua && ua.isActive === false) return;

  const el = document.documentElement as FullscreenElement | null;
  if (!el) return;

  const finish = () => {
    requestingFullscreen = false;
  };

  try {
    if (typeof el.requestFullscreen === 'function') {
      requestingFullscreen = true;
      const p = el.requestFullscreen({ navigationUI: 'hide' });
      if (p && typeof p.then === 'function') {
        p.then(finish, () => {
          // Retry once without options for older engines that reject the options dictionary.
          try {
            const p2 = el.requestFullscreen();
            if (p2 && typeof p2.then === 'function') p2.then(finish, finish);
            else finish();
          } catch {
            finish();
          }
        });
      } else {
        finish();
      }
      return;
    }
    if (typeof el.webkitRequestFullscreen === 'function') {
      requestingFullscreen = true;
      const p = el.webkitRequestFullscreen({ navigationUI: 'hide' });
      if (p && typeof p.then === 'function') p.then(finish, finish);
      else finish();
      return;
    }
    if (typeof el.msRequestFullscreen === 'function') {
      requestingFullscreen = true;
      const p = el.msRequestFullscreen();
      if (p && typeof p.then === 'function') p.then(finish, finish);
      else finish();
    }
  } catch {
    finish();
    // Fullscreen blocked (e.g., iOS Safari or restricted iframe) — stay silently in edge-to-edge mode.
  }
}

export function exitDeviceFullscreen(): void {
  if (typeof document === 'undefined') return;
  document.documentElement.classList.remove(IMMERSIVE_CLASS);
  document.body?.classList.remove(IMMERSIVE_CLASS);

  if (nativeImmersive) {
    nativeImmersive = false;
  }
  callNativeFullscreen(false);

  const doc = document as FullscreenDocument;
  try {
    if (doc.fullscreenElement && typeof doc.exitFullscreen === 'function') {
      const p = doc.exitFullscreen();
      if (p && typeof p.catch === 'function') p.catch(() => undefined);
      return;
    }
    if (doc.webkitFullscreenElement && typeof doc.webkitExitFullscreen === 'function') {
      const p = doc.webkitExitFullscreen();
      if (p && typeof p.catch === 'function') p.catch(() => undefined);
      return;
    }
    if (doc.msFullscreenElement && typeof doc.msExitFullscreen === 'function') {
      const p = doc.msExitFullscreen();
      if (p && typeof p.catch === 'function') p.catch(() => undefined);
    }
  } catch {
    // ignore
  }
}

export function toggleDeviceFullscreen(): void {
  if (isDeviceFullscreen()) exitDeviceFullscreen();
  else enterDeviceFullscreen();
}

export function onDeviceFullscreenChange(listener: (fullscreen: boolean) => void): () => void {
  if (typeof document === 'undefined') return () => undefined;
  const notify = () => listener(isDeviceFullscreen());
  document.addEventListener('fullscreenchange', notify);
  document.addEventListener('webkitfullscreenchange', notify);
  return () => {
    document.removeEventListener('fullscreenchange', notify);
    document.removeEventListener('webkitfullscreenchange', notify);
  };
}

export function syncReaderThemeColor(color: string): void {
  if (typeof document === 'undefined' || !color) return;
  let meta = document.head.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (savedThemeColor === null) {
    savedThemeColor = meta?.getAttribute('content') ?? '';
  }
  if (!meta) {
    meta = document.createElement('meta');
    meta.name = 'theme-color';
    document.head.appendChild(meta);
  }
  meta.setAttribute('content', color);
}

export function restoreReaderThemeColor(): void {
  if (typeof document === 'undefined' || savedThemeColor === null) return;
  const meta = document.head.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (meta && savedThemeColor) {
    meta.setAttribute('content', savedThemeColor);
  }
  savedThemeColor = null;
}
