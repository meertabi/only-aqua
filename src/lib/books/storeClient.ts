/**
 * P2P Books — Store client.
 *
 * P2P Books works offline. The Store is the only part that goes online, and only while the Store
 * tab is open: it loads the catalog (books the admin published), covers and — when the user taps
 * GET — the book file. The downloaded book is saved on the device like any other book, so reading
 * it needs no network. Opening a book turns reading mode on (readingMode.ts), which aborts every
 * Store request still running: the app is offline at once.
 */
import { getAuthToken } from '../api.ts';
import { isReadingPaused, onReadingModeChange } from './readingMode.ts';

export interface StoreCategory {
  id: string;
  name: string;
}

export interface StoreBook {
  id: string;
  title: string;
  subtitle: string;
  author: string;
  description: string;
  categoryIds: string[];
  language: string;
  publisher: string;
  published: string;
  pages: number;
  series: string;
  seriesNo: number | null;
  format: string;
  fileName: string;
  sizeBytes: number;
  coverUrl: string | null;
  tint: string;
  featured: boolean;
  addedAt: number;
  updatedAt: number;
  fileVersion: string;
}

export interface StoreCatalog {
  categories: StoreCategory[];
  books: StoreBook[];
  fetchedAt: number;
}

export class StoreOfflineError extends Error {}

const CATALOG_KEY = 'p2p_books_store_catalog_v1';
const OWNED_KEY = 'p2p_books_store_owned_v1';
const WANT_KEY = 'p2p_books_store_want_v1';
const WANT_TIP_KEY = 'p2p_books_store_want_tip_v1';

// Every Store request uses one of these controllers, so reading mode can stop them all at once.
const live = new Set<AbortController>();
let readingHooked = false;

function hookReadingMode(): void {
  if (readingHooked) return;
  readingHooked = true;
  onReadingModeChange((paused) => {
    if (!paused) return;
    for (const c of Array.from(live)) c.abort();
    live.clear();
  });
}

function track(signal?: AbortSignal): AbortController {
  hookReadingMode();
  const c = new AbortController();
  if (signal) {
    if (signal.aborted) c.abort();
    else signal.addEventListener('abort', () => c.abort(), { once: true });
  }
  live.add(c);
  return c;
}

function authHeaders(): Record<string, string> {
  const h: Record<string, string> = { 'X-Requested-With': 'XMLHttpRequest' };
  const t = getAuthToken();
  if (t) h.Authorization = `Bearer ${t}`;
  return h;
}

async function errorText(res: Response, fallback: string): Promise<string> {
  try {
    const j = (await res.json()) as { error?: string };
    if (j?.error) return j.error;
  } catch {
    // ignore
  }
  return fallback;
}

// ---------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------
export function cachedCatalog(): StoreCatalog | null {
  try {
    const raw = localStorage.getItem(CATALOG_KEY);
    if (!raw) return null;
    const c = JSON.parse(raw) as StoreCatalog & { etag?: string };
    return Array.isArray(c?.books) && Array.isArray(c?.categories) ? c : null;
  } catch {
    return null;
  }
}

function saveCatalog(c: StoreCatalog, etag: string): void {
  try {
    localStorage.setItem(CATALOG_KEY, JSON.stringify({ ...c, etag }));
  } catch {
    // storage full: the Store still works, it just loads from the network next time
  }
}

export async function fetchCatalog(): Promise<StoreCatalog> {
  if (isReadingPaused()) throw new StoreOfflineError('Offline while reading.');
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    throw new StoreOfflineError('You’re offline. Connect to the internet to browse the Store.');
  }
  const c = track();
  const timer = window.setTimeout(() => c.abort(), 20_000);
  try {
    const prev = cachedCatalog() as (StoreCatalog & { etag?: string }) | null;
    const headers = authHeaders();
    if (prev?.etag) headers['If-None-Match'] = prev.etag;
    let res: Response;
    try {
      res = await fetch('/api/bookstore/catalog', { headers, credentials: 'include', cache: 'no-cache', signal: c.signal });
    } catch {
      throw new StoreOfflineError('The Store could not be reached. Check your connection and try again.');
    }
    if (res.status === 304 && prev) {
      const next = { categories: prev.categories, books: prev.books, fetchedAt: Date.now() };
      saveCatalog(next, prev.etag || '');
      return next;
    }
    if (!res.ok) throw new Error(await errorText(res, 'The Store is not available right now.'));
    const body = (await res.json()) as { categories: StoreCategory[]; books: StoreBook[] };
    const next: StoreCatalog = {
      categories: Array.isArray(body.categories) ? body.categories : [],
      books: Array.isArray(body.books) ? body.books : [],
      fetchedAt: Date.now(),
    };
    saveCatalog(next, res.headers.get('ETag') || '');
    return next;
  } finally {
    window.clearTimeout(timer);
    live.delete(c);
  }
}

// ---------------------------------------------------------------------------
// Download
// ---------------------------------------------------------------------------
function fileNameFor(b: StoreBook): string {
  const ext = (/\.([a-z0-9]{2,5})$/i.exec(b.fileName || '')?.[1] || b.format || 'epub').toLowerCase();
  const base =
    b.title
      .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 90) || 'book';
  return `${base}.${ext}`;
}

/** Downloads the book file (progress 0-100). Throws AbortError when cancelled. */
export async function downloadStoreBook(
  b: StoreBook,
  onProgress: (pct: number) => void,
  signal?: AbortSignal
): Promise<File> {
  if (isReadingPaused()) throw new StoreOfflineError('Offline while reading.');
  const c = track(signal);
  try {
    let res: Response;
    try {
      res = await fetch(`/api/bookstore/file/${encodeURIComponent(b.id)}`, {
        headers: authHeaders(),
        credentials: 'include',
        cache: 'no-store',
        signal: c.signal,
      });
    } catch (err) {
      if (c.signal.aborted) throw new DOMException('Cancelled', 'AbortError');
      throw new StoreOfflineError(err instanceof Error && /offline/i.test(err.message) ? err.message : 'No connection. Try again when you’re online.');
    }
    if (!res.ok) throw new Error(await errorText(res, 'The download failed. Please try again.'));
    const total = Number(res.headers.get('Content-Length')) || Number(res.headers.get('X-Book-Size')) || b.sizeBytes || 0;
    const type = res.headers.get('Content-Type') || 'application/octet-stream';
    if (!res.body) {
      const blob = await res.blob();
      onProgress(100);
      return new File([blob], fileNameFor(b), { type });
    }
    const reader = res.body.getReader();
    const parts: Uint8Array[] = [];
    let got = 0;
    let lastPct = -1;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        parts.push(value);
        got += value.byteLength;
        const pct = total ? Math.min(99, Math.floor((got / total) * 100)) : 0;
        if (pct !== lastPct) {
          lastPct = pct;
          onProgress(pct);
        }
      }
    }
    if (total && got < total) throw new Error('The download was interrupted. Please try again.');
    onProgress(100);
    return new File(parts as BlobPart[], fileNameFor(b), { type });
  } catch (err) {
    if (c.signal.aborted) throw new DOMException('Cancelled', 'AbortError');
    throw err;
  } finally {
    live.delete(c);
  }
}

/** The Store cover as a Blob (for the library tile). Usually comes straight from the cache. */
export async function fetchStoreCover(b: StoreBook): Promise<Blob | null> {
  if (!b.coverUrl || isReadingPaused()) return null;
  const c = track();
  try {
    const res = await fetch(b.coverUrl, { signal: c.signal });
    return res.ok ? await res.blob() : null;
  } catch {
    return null;
  } finally {
    live.delete(c);
  }
}

// ---------------------------------------------------------------------------
// Owned (Store book → library hash) and Want to Read — kept on this device
// ---------------------------------------------------------------------------
function readMap<T>(key: string, uid: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(`${key}:${uid}`);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function writeMap(key: string, uid: string, value: unknown): void {
  try {
    localStorage.setItem(`${key}:${uid}`, JSON.stringify(value));
  } catch {
    // ignore
  }
}

export function ownedMap(uid: string): Record<string, string> {
  return readMap<Record<string, string>>(OWNED_KEY, uid, {});
}

export function rememberOwned(uid: string, storeId: string, hash: string): Record<string, string> {
  const m = { ...ownedMap(uid), [storeId]: hash };
  writeMap(OWNED_KEY, uid, m);
  return m;
}

export function wantList(uid: string): string[] {
  const v = readMap<unknown>(WANT_KEY, uid, []);
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

export function setWant(uid: string, storeId: string, on: boolean): string[] {
  const cur = wantList(uid).filter((x) => x !== storeId);
  const next = on ? [storeId, ...cur] : cur;
  writeMap(WANT_KEY, uid, next.slice(0, 500));
  return next;
}

export function wantTipSeen(): boolean {
  try {
    return localStorage.getItem(WANT_TIP_KEY) === '1';
  } catch {
    return true;
  }
}

export function markWantTipSeen(): void {
  try {
    localStorage.setItem(WANT_TIP_KEY, '1');
  } catch {
    // ignore
  }
}

export function formatSize(bytes: number): { value: string; unit: string } {
  if (bytes >= 1024 * 1024) return { value: (bytes / 1024 / 1024).toFixed(bytes >= 100 * 1024 * 1024 ? 0 : 1), unit: 'MB' };
  return { value: String(Math.max(1, Math.round(bytes / 1024))), unit: 'KB' };
}
