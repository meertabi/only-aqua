/**
 * P2P Books — on-device storage (IndexedDB). Book files never leave the device.
 *
 * Stores
 *  - books : one record per user + book hash (metadata, cover, position, highlights, bookmarks)
 *  - files : the book file itself, same key
 *
 * Safari / iOS note: WebKit often refuses Blobs inside IndexedDB records ("Error preparing
 * Blob/File data to be stored in object store"), and it cannot re-write a record that holds a
 * Blob read back from IndexedDB. So covers are always stored as bytes (ArrayBuffer + type) and
 * book files are stored as bytes on Apple devices (or whenever a Blob write fails). Records saved
 * in the old Blob shape are still read. The rest of the app keeps seeing `cover: Blob | null`.
 */
export type BookFormat = 'epub' | 'mobi' | 'azw3' | 'fb2' | 'cbz' | 'pdf' | 'txt';
export type BookStatus = 'new' | 'reading' | 'finished';
export type HighlightColor = 'yellow' | 'green' | 'blue' | 'pink' | 'purple' | 'underline';

export interface BookHighlight {
  id: string;
  cfi: string;
  color: HighlightColor;
  text: string;
  note: string;
  u: number; // last edit (ms)
  d?: 1; // deleted (tombstone, so other devices learn about it)
}

export interface BookBookmark {
  id: string;
  cfi: string;
  label: string;
  u: number;
  d?: 1;
}

export interface LocalBook {
  key: string; // `${uid}:${hash}`
  uid: string;
  hash: string;
  title: string;
  author: string;
  format: BookFormat | '';
  fileName: string;
  sizeBytes: number;
  cover: Blob | null;
  hasFile: boolean;
  progress: number; // 0..1
  location: string | null; // CFI
  chapter: string;
  status: BookStatus;
  highlights: BookHighlight[];
  bookmarks: BookBookmark[];
  addedAt: number;
  openedAt: number;
  updatedAt: number;
  deletedAt: number | null;
  dirty: boolean; // has local changes the server has not seen yet
  source?: 'translate' | 'import' | 'store';
  /** detected language of the book (device only; picks the automatic reading font) */
  lang?: string;
  /** second languages of a bilingual book, e.g. ["ur"] for English + Urdu (device only; their fonts are saved for offline use too) */
  langs?: string[];
}

const DB_NAME = 'p2p-books';
const DB_VERSION = 1;
let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('books')) {
          const s = db.createObjectStore('books', { keyPath: 'key' });
          s.createIndex('uid', 'uid', { unique: false });
        }
        if (!db.objectStoreNames.contains('files')) db.createObjectStore('files', { keyPath: 'key' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => {
        dbPromise = null;
        reject(req.error);
      };
    });
  }
  return dbPromise;
}

function tx<T>(store: 'books' | 'files', mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const t = db.transaction(store, mode);
        const req = fn(t.objectStore(store));
        let result: T;
        req.onsuccess = () => {
          result = req.result;
        };
        t.oncomplete = () => resolve(result);
        t.onerror = () => reject(t.error || req.error);
        t.onabort = () => reject(t.error || new Error('IndexedDB transaction aborted'));
      })
  );
}

export const bookKey = (uid: string, hash: string): string => `${uid}:${hash}`;

/** Bytes form used inside IndexedDB instead of a Blob (see the Safari note at the top). */
interface StoredBytes {
  __bytes: ArrayBuffer;
  type: string;
}
type StoredBook = Omit<LocalBook, 'cover'> & { cover: Blob | StoredBytes | null };

const isStoredBytes = (v: unknown): v is StoredBytes =>
  !!v && typeof v === 'object' && (v as StoredBytes).__bytes instanceof ArrayBuffer;

/** iPhone / iPad / Mac Safari (and every iOS browser, they all use WebKit). */
export function isAppleWebKit(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  if (/iPad|iPhone|iPod/.test(ua)) return true;
  if (navigator.platform === 'MacIntel' && (navigator.maxTouchPoints || 0) > 1) return true; // iPadOS
  return /Safari\//.test(ua) && !/Chrome|Chromium|CriOS|FxiOS|Edg|OPR|Android/.test(ua);
}

async function blobToBytes(blob: Blob): Promise<StoredBytes> {
  let buf: ArrayBuffer;
  if (typeof blob.arrayBuffer === 'function') buf = await blob.arrayBuffer();
  else {
    buf = await new Promise<ArrayBuffer>((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result as ArrayBuffer);
      r.onerror = () => reject(r.error);
      r.readAsArrayBuffer(blob);
    });
  }
  return { __bytes: buf, type: blob.type || '' };
}

// Same stored cover → same Blob object, so cover object-URLs stay cached in the UI.
const coverBlobCache = new Map<string, { len: number; type: string; blob: Blob; bytes: StoredBytes }>();

function fromStored(rec: StoredBook | undefined): LocalBook | undefined {
  if (!rec) return rec;
  const c = rec.cover;
  if (!isStoredBytes(c)) return rec as LocalBook;
  const hit = coverBlobCache.get(rec.key);
  if (hit && hit.len === c.__bytes.byteLength && hit.type === c.type) return { ...rec, cover: hit.blob };
  const blob = new Blob([c.__bytes], { type: c.type || 'image/jpeg' });
  coverBlobCache.set(rec.key, { len: c.__bytes.byteLength, type: c.type, blob, bytes: c });
  return { ...rec, cover: blob };
}

async function toStored(book: LocalBook): Promise<StoredBook> {
  const c = book.cover as Blob | StoredBytes | null;
  if (!c || isStoredBytes(c)) return book as StoredBook;
  if (typeof Blob !== 'undefined' && c instanceof Blob) {
    const hit = coverBlobCache.get(book.key);
    if (hit && hit.blob === c) return { ...book, cover: hit.bytes }; // unchanged cover: no re-read
    try {
      const bytes = await blobToBytes(c);
      coverBlobCache.set(book.key, { len: bytes.__bytes.byteLength, type: bytes.type, blob: c, bytes });
      return { ...book, cover: bytes };
    } catch {
      return { ...book, cover: null };
    }
  }
  return { ...book, cover: null };
}

export async function listBooks(uid: string): Promise<LocalBook[]> {
  return (await listAllBookRecords(uid)).filter((b) => !b.deletedAt);
}

export async function listAllBookRecords(uid: string): Promise<LocalBook[]> {
  const all = await tx<StoredBook[]>('books', 'readonly', (s) => s.index('uid').getAll(uid) as IDBRequest<StoredBook[]>);
  return (all || []).map((r) => fromStored(r) as LocalBook);
}

export async function getBook(uid: string, hash: string): Promise<LocalBook | undefined> {
  const rec = await tx<StoredBook | undefined>('books', 'readonly', (s) => s.get(bookKey(uid, hash)) as IDBRequest<StoredBook | undefined>);
  return fromStored(rec);
}

export async function putBook(book: LocalBook): Promise<void> {
  const rec = await toStored(book);
  try {
    await tx('books', 'readwrite', (s) => s.put(rec));
  } catch (err) {
    // Last resort (storage refuses even the cover bytes): keep the reading data without the cover.
    if (!rec.cover) throw err;
    await tx('books', 'readwrite', (s) => s.put({ ...rec, cover: null }));
  }
}

/** Read-modify-write; marks the record dirty and bumps updatedAt unless `sync` is false. */
export async function updateBook(
  uid: string,
  hash: string,
  patch: Partial<LocalBook> | ((b: LocalBook) => Partial<LocalBook>),
  opts: { sync?: boolean } = {}
): Promise<LocalBook | undefined> {
  const cur = await getBook(uid, hash);
  if (!cur) return undefined;
  const p = typeof patch === 'function' ? patch(cur) : patch;
  const sync = opts.sync !== false;
  const next: LocalBook = { ...cur, ...p, ...(sync ? { dirty: true, updatedAt: Date.now() } : {}) };
  await putBook(next);
  return next;
}

export async function putFile(uid: string, hash: string, blob: Blob, name: string): Promise<void> {
  const key = bookKey(uid, hash);
  const putBytes = async () => {
    const bytes = await blobToBytes(blob);
    await tx('files', 'readwrite', (s) => s.put({ key, bytes: bytes.__bytes, type: bytes.type, name }));
  };
  // Apple devices: bytes straight away (Blob writes fail there). Very large files try the Blob
  // first so a 300 MB book does not have to be copied into memory.
  if (isAppleWebKit() && blob.size <= 200 * 1024 * 1024) {
    await putBytes();
    return;
  }
  try {
    await tx('files', 'readwrite', (s) => s.put({ key, blob, name }));
  } catch {
    await putBytes();
  }
}

export async function getFile(uid: string, hash: string): Promise<File | null> {
  const rec = await tx<{ blob?: Blob; bytes?: ArrayBuffer; type?: string; name: string } | undefined>(
    'files',
    'readonly',
    (s) => s.get(bookKey(uid, hash)) as IDBRequest<{ blob?: Blob; bytes?: ArrayBuffer; type?: string; name: string } | undefined>
  );
  if (!rec) return null;
  if (rec.bytes instanceof ArrayBuffer) return new File([rec.bytes], rec.name || 'book', { type: rec.type || '' });
  if (!rec.blob) return null;
  return new File([rec.blob], rec.name || 'book', { type: rec.blob.type || '' });
}

export async function hasStoredFile(uid: string, hash: string): Promise<boolean> {
  try {
    const count = await tx<number>('files', 'readonly', (s) => s.count(bookKey(uid, hash)));
    return count > 0;
  } catch {
    return false;
  }
}

export async function listStoredFileKeys(uid: string): Promise<Set<string>> {
  const prefix = `${uid}:`;
  const out = new Set<string>();
  try {
    const keys = await tx<IDBValidKey[]>('files', 'readonly', (s) => {
      if (typeof IDBKeyRange !== 'undefined') {
        return s.getAllKeys(IDBKeyRange.bound(prefix, `${prefix}\uffff`));
      }
      return s.getAllKeys();
    });
    for (const k of keys || []) {
      if (typeof k === 'string' && k.startsWith(prefix)) out.add(k);
    }
  } catch {
    // Fallback if getAllKeys/bound is unavailable on an older WebKit build
    try {
      const keys = await tx<IDBValidKey[]>('files', 'readonly', (s) => s.getAllKeys());
      for (const k of keys || []) {
        if (typeof k === 'string' && k.startsWith(prefix)) out.add(k);
      }
    } catch {
      // ignore
    }
  }
  return out;
}

export async function deleteFile(uid: string, hash: string): Promise<void> {
  await tx('files', 'readwrite', (s) => s.delete(bookKey(uid, hash)));
}

/** Ask the browser to keep the library even when the device is low on space. */
export function requestPersistentStorage(): void {
  try {
    void navigator.storage?.persist?.();
  } catch {
    // ignore
  }
}

// ---------------------------------------------------------------------------
// Reader settings (device copy; synced as one tiny "prefs" row)
// ---------------------------------------------------------------------------
export type ReaderTheme = 'original' | 'quiet' | 'paper' | 'bold' | 'calm' | 'focus' | 'night';
export type ReaderFont = 'publisher' | 'newyork' | 'georgia' | 'palatino' | 'charter' | 'sans' | 'dyslexic';

export interface ReaderPrefs {
  theme: ReaderTheme;
  font: ReaderFont;
  fontSize: number; // percent, 70..220
  lineHeight: number; // 1.2..2.2
  margin: number; // 0..3
  justify: boolean;
  bold: boolean;
  scroll: boolean; // vertical scrolling instead of pages
  animated: boolean; // slide page-turn animation
  twoPages: boolean; // two pages side by side on wide screens
  autoNight: boolean; // follow the app's dark mode
  updatedAt: number;
}

export const DEFAULT_PREFS: ReaderPrefs = {
  theme: 'original',
  font: 'publisher',
  fontSize: 100,
  lineHeight: 1.5,
  margin: 1,
  justify: true,
  bold: false,
  scroll: false,
  animated: true,
  twoPages: true,
  autoNight: true,
  updatedAt: 0,
};

const PREFS_KEY = 'p2p_books_prefs_v1';

export function loadPrefs(): ReaderPrefs {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (raw) return { ...DEFAULT_PREFS, ...(JSON.parse(raw) as Partial<ReaderPrefs>) };
  } catch {
    // ignore
  }
  return { ...DEFAULT_PREFS };
}

export function savePrefs(prefs: ReaderPrefs, opts: { dirty?: boolean } = {}): void {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
    if (opts.dirty !== false) localStorage.setItem(`${PREFS_KEY}_dirty`, '1');
  } catch {
    // ignore
  }
}

export function prefsDirty(): boolean {
  try {
    return localStorage.getItem(`${PREFS_KEY}_dirty`) === '1';
  } catch {
    return false;
  }
}

export function clearPrefsDirty(): void {
  try {
    localStorage.removeItem(`${PREFS_KEY}_dirty`);
  } catch {
    // ignore
  }
}

// ---------------------------------------------------------------------------
// Reading time (device only) for the "Today" ring on the Home tab
// ---------------------------------------------------------------------------
const TIME_KEY = 'p2p_books_time_v1';
const dayKey = (d = new Date()) => `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;

export function addReadingSeconds(sec: number): void {
  if (!(sec > 0)) return;
  try {
    const map = JSON.parse(localStorage.getItem(TIME_KEY) || '{}') as Record<string, number>;
    const k = dayKey();
    map[k] = Math.min(86400, (map[k] || 0) + Math.round(sec));
    const keys = Object.keys(map);
    if (keys.length > 60) for (const old of keys.slice(0, keys.length - 60)) delete map[old];
    localStorage.setItem(TIME_KEY, JSON.stringify(map));
  } catch {
    // ignore
  }
}

export function readingSecondsToday(): number {
  try {
    const map = JSON.parse(localStorage.getItem(TIME_KEY) || '{}') as Record<string, number>;
    return map[dayKey()] || 0;
  } catch {
    return 0;
  }
}

export function readingStreakDays(): number {
  try {
    const map = JSON.parse(localStorage.getItem(TIME_KEY) || '{}') as Record<string, number>;
    let n = 0;
    const d = new Date();
    if (!map[dayKey(d)]) d.setDate(d.getDate() - 1);
    while (map[dayKey(d)] && n < 60) {
      n += 1;
      d.setDate(d.getDate() - 1);
    }
    return n;
  } catch {
    return 0;
  }
}
