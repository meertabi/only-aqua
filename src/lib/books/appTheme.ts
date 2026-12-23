/**
 * Global appearance mode for P2P Books:
 * - 'light': crisp bright liquid glass
 * - 'night': soft deep slate night mode (.dark)
 * - 'oled': true #000000 pure black OLED dark mode (.dark + .oled)
 */
export type AppThemeMode = 'light' | 'night' | 'oled';

export const APP_THEME_KEY = 'p2p_books_app_theme';
export const APP_THEME_EVENT = 'p2p:app-theme-changed';

export const APP_THEME_MODES: readonly AppThemeMode[] = ['light', 'night', 'oled'];

export function normalizeAppTheme(value: unknown): AppThemeMode {
  if (value === 'night' || value === 'oled' || value === 'light') {
    return value;
  }
  return 'light';
}

export function nextAppTheme(current: AppThemeMode): AppThemeMode {
  const idx = APP_THEME_MODES.indexOf(current);
  return APP_THEME_MODES[(idx + 1) % APP_THEME_MODES.length];
}

export function readStoredAppTheme(): AppThemeMode {
  if (typeof window === 'undefined') return 'light';
  try {
    const raw = window.localStorage.getItem(APP_THEME_KEY);
    if (raw === 'light' || raw === 'night' || raw === 'oled') return raw;
    if (window.matchMedia?.('(prefers-color-scheme: dark)').matches) return 'night';
  } catch {
    // ignore storage errors
  }
  return 'light';
}

export function applyAppThemeClasses(
  classList: { add: (...tokens: string[]) => void; remove: (...tokens: string[]) => void },
  mode: AppThemeMode
): void {
  if (mode === 'light') {
    classList.remove('dark', 'oled');
  } else if (mode === 'night') {
    classList.add('dark');
    classList.remove('oled');
  } else {
    classList.add('dark', 'oled');
  }
}

export function setAppTheme(mode: AppThemeMode): void {
  const normalized = normalizeAppTheme(mode);
  if (typeof document !== 'undefined') {
    applyAppThemeClasses(document.documentElement.classList, normalized);
    document.documentElement.setAttribute('data-theme-mode', normalized);
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) {
      meta.setAttribute(
        'content',
        normalized === 'oled' ? '#000000' : normalized === 'night' ? '#081019' : '#00A884'
      );
    }
  }
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(APP_THEME_KEY, normalized);
    } catch {
      // ignore storage errors
    }
    window.dispatchEvent(new CustomEvent(APP_THEME_EVENT, { detail: normalized }));
  }
}

export function initAppTheme(): AppThemeMode {
  const mode = readStoredAppTheme();
  setAppTheme(mode);
  return mode;
}
