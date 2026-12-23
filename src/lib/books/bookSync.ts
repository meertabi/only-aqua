/**
 * P2P Books — library actions + tiny metadata sync with the server.
 * Only book name/author/format/size, last position, status, highlights, bookmarks and the reader
 * settings are sent (about 1–2 KB per book). Never the book file.
 */
import { apiRequest } from '../api.ts';
import { isReadingPaused } from './readingMode.ts';
import {
  type BookBookmark,
  type BookFormat,
  type BookHighlight,
  type LocalBook,
  type ReaderPrefs,
  bookKey,
  clearPrefsDirty,
  getBook,
  listAllBookRecords,
  listStoredFileKeys,
  loadPrefs,
  prefsDirty,
  putBook,
  putFile,
  requestPersistentStorage,
  savePrefs,
} from './bookStore.ts';
import { MAX_BOOK_BYTES, detectFormat, hashFile, readBookInfo } from './bookFormats.ts';

interface ServerBook {
  hash: string;
  title: string;
  author: string;
  format: string;
  sizeBytes: number;
  progress: number;
  location: string | null;
  chapter: string;
  status: 'new' | 'reading' | 'finished';
  highlights: BookHighlight[];
  bookmarks: BookBookmark[];
  addedAt: number;
  openedAt: number;
  updatedAt: number;
  deletedAt: number | null;
}
interface SyncResponse {
  books: ServerBook[];
  prefs: { settings: Partial<ReaderPrefs>; updatedAt: number } | null;
}

export const LIBRARY_CHANGED = 'p2p:books-library-changed';
const notifyChanged = () => window.dispatchEvent(new Event(LIBRARY_CHANGED));
/** A sync could not reach the server (offline / site down). bookAutoSync.ts retries later. */
export const SYNC_FAILED = 'p2p:books-sync-failed';
/** Everything this device changed is saved on the server. */
export const SYNC_DONE = 'p2p:books-sync-done';
const notifyFailed = () => window.dispatchEvent(new Event(SYNC_FAILED));

function mergeById<T extends { id: string; u: number; d?: 1 }>(a: T[], b: T[]): T[] {
  const map = new Map<string, T>();
  for (const x of [...a, ...b]) {
    const prev = map.get(x.id);
    if (!prev || x.u > prev.u || (x.u === prev.u && x.d && !prev.d)) map.set(x.id, x);
  }
  return Array.from(map.values()).sort((p, q) => p.u - q.u);
}

function toServer(b: LocalBook): ServerBook {
  return {
    hash: b.hash,
    title: b.title,
    author: b.author,
    format: b.format,
    sizeBytes: b.sizeBytes,
    progress: b.progress,
    location: b.location,
    chapter: b.chapter,
    status: b.status,
    highlights: b.highlights,
    bookmarks: b.bookmarks,
    addedAt: b.addedAt,
    openedAt: b.openedAt,
    updatedAt: b.updatedAt,
    deletedAt: b.deletedAt,
  };
}

/** Merge a server row into the device record (newest position wins; notes are unioned). */
function mergeIntoLocal(
  uid: string,
  local: LocalBook | undefined,
  s: ServerBook,
  storedFileExists: boolean
): LocalBook {
  const base: LocalBook = local ?? {
    key: bookKey(uid, s.hash),
    uid,
    hash: s.hash,
    title: s.title,
    author: s.author,
    format: (s.format as BookFormat) || '',
    fileName: '',
    sizeBytes: s.sizeBytes,
    cover: null,
    hasFile: storedFileExists,
    progress: 0,
    location: null,
    chapter: '',
    status: 'new',
    highlights: [],
    bookmarks: [],
    addedAt: s.addedAt || Date.now(),
    openedAt: 0,
    updatedAt: 0,
    deletedAt: null,
    dirty: false,
  };
  const hasFile = Boolean(base.hasFile || storedFileExists);
  const serverNewer = s.updatedAt > base.updatedAt;
  const highlights = mergeById(base.highlights, s.highlights || []);
  const bookmarks = mergeById(base.bookmarks, s.bookmarks || []);
  // The server lacks something this device has → push it back.
  const serverMissing =
    highlights.length > (s.highlights || []).length || bookmarks.length > (s.bookmarks || []).length;
  return {
    ...base,
    hasFile,
    ...(serverNewer
      ? {
          title: hasFile && base.title ? base.title : s.title || base.title,
          author: base.author || s.author,
          progress: s.progress,
          location: s.location,
          chapter: s.chapter,
          status: s.status,
          openedAt: Math.max(base.openedAt, s.openedAt),
          updatedAt: s.updatedAt,
          deletedAt: s.deletedAt,
        }
      : {}),
    highlights,
    bookmarks,
    dirty: base.dirty || base.updatedAt > s.updatedAt || serverMissing,
  };
}

let syncing: Promise<boolean> | null = null;

/**
 * Pull from the server, merge, then push whatever this device changed. Never runs while reading.
 * Resolves true when the server was reached and everything was saved, false otherwise (changes
 * stay on the device, marked as not yet saved, and are sent on a later try).
 */
export function syncLibrary(uid: string): Promise<boolean> {
  if (isReadingPaused()) return Promise.resolve(false);
  if (!navigator.onLine) {
    notifyFailed();
    return Promise.resolve(false);
  }
  if (syncing) return syncing;
  syncing = (async () => {
    try {
      const res = await apiRequest<SyncResponse>('/books/sync');
      const [localAll, storedKeys] = await Promise.all([
        listAllBookRecords(uid),
        listStoredFileKeys(uid),
      ]);
      const byHash = new Map(localAll.map((b) => [b.hash, b]));
      for (const s of res.books || []) {
        // Re-read the latest local record right before merging so a concurrent importBookFile()
        // finishing while /books/sync was in flight is never overwritten back to hasFile: false.
        const latest = (await getBook(uid, s.hash)) ?? byHash.get(s.hash);
        const storedExists = storedKeys.has(bookKey(uid, s.hash));
        const merged = mergeIntoLocal(uid, latest, s, storedExists);
        byHash.set(s.hash, merged);
        await putBook(merged);
      }
      // Reconcile any local-only records falsely flagged hasFile: false while bytes exist in IDB.
      for (const b of byHash.values()) {
        if (!b.deletedAt && !b.hasFile && storedKeys.has(b.key)) {
          const healed = { ...b, hasFile: true };
          byHash.set(b.hash, healed);
          await putBook(healed);
        }
      }
      // Reader settings
      const localPrefs = loadPrefs();
      if (res.prefs && res.prefs.updatedAt > localPrefs.updatedAt) {
        savePrefs({ ...localPrefs, ...res.prefs.settings, updatedAt: res.prefs.updatedAt } as ReaderPrefs, { dirty: false });
        clearPrefsDirty();
        window.dispatchEvent(new Event('p2p:books-prefs-changed'));
      }
      notifyChanged();
      await pushDirty(uid, Array.from(byHash.values()));
      return true;
    } catch {
      // offline / site down / server busy — bookAutoSync.ts tries again later
      notifyFailed();
      return false;
    } finally {
      syncing = null;
    }
  })();
  return syncing;
}

/** Unsaved changes on this device (positions, highlights, notes, bookmarks, settings)? */
export async function hasUnsyncedChanges(uid: string): Promise<boolean> {
  if (prefsDirty()) return true;
  try {
    return (await listAllBookRecords(uid)).some((b) => b.dirty);
  } catch {
    return false;
  }
}

export async function pushDirty(uid: string, records?: LocalBook[]): Promise<void> {
  if (isReadingPaused()) return;
  const all = records ?? (await listAllBookRecords(uid));
  const dirty = all.filter((b) => b.dirty);
  const sendPrefs = prefsDirty();
  if (!dirty.length && !sendPrefs) {
    window.dispatchEvent(new Event(SYNC_DONE));
    return;
  }
  if (!navigator.onLine) {
    notifyFailed();
    return;
  }
  try {
    await pushBatches(uid, dirty, sendPrefs);
  } catch (err) {
    notifyFailed();
    throw err;
  }
  window.dispatchEvent(new Event(SYNC_DONE));
}

async function pushBatches(uid: string, dirty: LocalBook[], sendPrefs: boolean): Promise<void> {
  const prefs = loadPrefs();
  for (let i = 0; i < Math.max(1, dirty.length); i += 100) {
    const batch = dirty.slice(i, i + 100);
    const { updatedAt, ...settings } = prefs;
    const res = await apiRequest<SyncResponse>('/books/sync', {
      method: 'PUT',
      body: JSON.stringify({
        books: batch.map(toServer),
        ...(sendPrefs && i === 0 ? { prefs: { settings, updatedAt: updatedAt || Date.now() } } : {}),
      }),
    });
    for (const s of res.books || []) {
      const cur = await getBook(uid, s.hash);
      if (!cur) continue;
      // Keep local edits made while the request was in flight.
      const stillDirty = cur.updatedAt > s.updatedAt;
      await putBook({
        ...cur,
        highlights: mergeById(cur.highlights, s.highlights || []),
        bookmarks: mergeById(cur.bookmarks, s.bookmarks || []),
        dirty: stillDirty,
      });
    }
    if (sendPrefs && i === 0) clearPrefsDirty();
  }
}

export class BookImportError extends Error {}

/**
 * Add a file from the user's device to the library (or re-attach the file of a book that was
 * read on another device: same content → same id → resumes at the saved position).
 */
export async function importBookFile(
  uid: string,
  file: File,
  source: 'translate' | 'import' | 'store' = 'import',
  /** R48: a book from the Store keeps the title / author / cover the admin gave it */
  overrides?: { title?: string; author?: string; cover?: Blob | null }
): Promise<LocalBook> {
  if (file.size > MAX_BOOK_BYTES) throw new BookImportError('This file is larger than 300 MB.');
  if (!file.size) throw new BookImportError('This file is empty.');
  const format = await detectFormat(file);
  if (!format) throw new BookImportError('Unsupported file. Use EPUB, PDF, MOBI, AZW3, FB2, CBZ or TXT.');
  const hash = await hashFile(file);
  const existing = await getBook(uid, hash);
  requestPersistentStorage();
  await putFile(uid, hash, file, file.name || `book.${format}`);
  const needInfo = !existing || !existing.cover || !existing.hasFile;
  const read = needInfo ? await readBookInfo(file, format, file.name || 'book') : null;
  const info = read
    ? {
        ...read,
        title: overrides?.title || read.title,
        author: overrides?.author || read.author,
        cover: overrides?.cover || read.cover,
      }
    : null;
  const now = Date.now();
  const rec: LocalBook = existing
    ? {
        ...existing,
        title: info?.title || existing.title,
        author: info?.author || existing.author,
        cover: existing.cover || info?.cover || null,
        format,
        fileName: file.name,
        sizeBytes: file.size,
        hasFile: true,
        lang: info?.lang || existing.lang,
        langs: info?.langs?.length ? info.langs : existing.langs,
        deletedAt: null,
        dirty: existing.deletedAt ? true : existing.dirty,
        updatedAt: existing.deletedAt ? now : existing.updatedAt,
        source: existing.source || source,
      }
    : {
        key: bookKey(uid, hash),
        uid,
        hash,
        title: info?.title || file.name,
        author: info?.author || '',
        format,
        fileName: file.name,
        sizeBytes: file.size,
        cover: info?.cover || null,
        hasFile: true,
        progress: 0,
        location: null,
        chapter: '',
        status: 'new',
        highlights: [],
        bookmarks: [],
        addedAt: now,
        openedAt: 0,
        updatedAt: now,
        deletedAt: null,
        dirty: true,
        source,
        lang: info?.lang || '',
        langs: info?.langs || [],
      };
  await putBook(rec);
  notifyChanged();
  void pushDirty(uid).catch(() => undefined);
  return rec;
}

// ---------------------------------------------------------------------------
// "Open in P2P Books" (e.g. from AI Translate Studio)
// ---------------------------------------------------------------------------
export const OPEN_BOOKS_EVENT = 'p2p:books-open';

export interface PendingOpen {
  source: 'translate' | 'import' | 'store';
  /** A file that is already on the device. */
  file?: File;
  /** Or: a file that still has to be downloaded (P2P Books opens first and shows the progress). */
  fetchFile?: (onProgress: (pct: number | null) => void) => Promise<File>;
  /** Stable id of the download (e.g. a translation job): opening it again needs no download at all. */
  key?: string;
  name?: string;
}
let pendingImport: PendingOpen | null = null;

export function requestOpenInBooks(file?: File, source: 'translate' | 'import' = 'translate'): void {
  if (file) pendingImport = { file, source };
  window.dispatchEvent(new Event(OPEN_BOOKS_EVENT));
}

/** Open P2P Books right away; the book downloads inside it (or opens instantly if it was added before). */
export function requestOpenRemoteInBooks(req: Omit<PendingOpen, 'file'>): void {
  pendingImport = req;
  window.dispatchEvent(new Event(OPEN_BOOKS_EVENT));
}

export function takePendingImport(): PendingOpen | null {
  const p = pendingImport;
  pendingImport = null;
  return p;
}

// Which library book a download (translation job) became — so "Open in P2P Books" a second time
// opens the saved copy instantly instead of downloading the whole EPUB again.
const OPENED_KEY_STORE = 'p2p_books_opened_from_v1';

function readOpenedMap(): Record<string, string> {
  try {
    const raw = JSON.parse(localStorage.getItem(OPENED_KEY_STORE) || '{}');
    return raw && typeof raw === 'object' ? (raw as Record<string, string>) : {};
  } catch {
    return {};
  }
}

export function lookupOpenedKey(uid: string, key: string): string | null {
  const v = readOpenedMap()[`${uid}|${key}`];
  return typeof v === 'string' && v ? v : null;
}

export function rememberOpenedKey(uid: string, key: string, hash: string): void {
  try {
    const map = readOpenedMap();
    delete map[`${uid}|${key}`];
    map[`${uid}|${key}`] = hash;
    const keys = Object.keys(map);
    for (const k of keys.slice(0, Math.max(0, keys.length - 200))) delete map[k];
    localStorage.setItem(OPENED_KEY_STORE, JSON.stringify(map));
  } catch {
    // storage full / private mode: it just downloads again next time
  }
}
