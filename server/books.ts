/**
 * P2P Books — server side.
 *
 * Book FILES never come to the server: they stay on the user's device (IndexedDB).
 * The server keeps only a tiny metadata row per user + book (about 1–2 KB):
 *   title, author, format, size, last position (CFI + percent), status, highlights, bookmarks,
 *   plus one "__prefs__" row with the reader settings (theme, font, size ...).
 *
 * A book is identified by a content fingerprint (`book_hash`, SHA-256 of sampled bytes of the
 * file, computed on the device). Adding the same file on a new phone gives the same hash, so the
 * reader resumes from the last position.
 *
 * Storage: local SQLite (fast) + Cloud SQL `p2p_books` (source of truth, survives republish —
 * the table is listed in src/db/schema.ts so publishing never drops it).
 *
 * Reading mode: while a book is open the app goes fully offline. `POST /books/reading {on:true}`
 * marks the user as "reading" so no push notifications (messages / calls) are sent; the flag is
 * cleared by `{on:false}`, by any new WebSocket connection of the user, by the chats app coming to
 * the front (`presence:active`), or when the reader's 3-minute lease is not renewed (4 hours for old
 * clients without the heartbeat).
 */
import express from 'express';
import { sql } from 'drizzle-orm';
import { db } from './db.ts';
import { pgBooksDb as pgDb } from '../src/db/index.ts';
import { requireAuth, type AuthedRequest } from './auth.ts';
import { createLimiter } from './security.ts';

const PREFS_HASH = '__prefs__';
const MAX_BOOKS_PER_USER = 3000;
const MAX_HIGHLIGHTS = 400;
const MAX_BOOKMARKS = 200;
const MAX_ITEMS_PER_PUT = 200;
const READING_TTL_MS = 4 * 60 * 60 * 1000; // old clients (no heartbeat)
// New readers send {on:true, lease:true} every ~60 s while the book is on screen. If the Books window
// goes to the background / Recents and the "off" signal is lost, the flag ends by itself quickly.
const READING_LEASE_MS = 3 * 60 * 1000;

db.exec(`
  CREATE TABLE IF NOT EXISTS p2p_books (
    user_id TEXT NOT NULL,
    book_hash TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    author TEXT NOT NULL DEFAULT '',
    format TEXT NOT NULL DEFAULT '',
    size_bytes INTEGER NOT NULL DEFAULT 0,
    progress REAL NOT NULL DEFAULT 0,
    location TEXT,
    chapter TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'new',
    highlights_json TEXT NOT NULL DEFAULT '[]',
    bookmarks_json TEXT NOT NULL DEFAULT '[]',
    settings_json TEXT,
    added_at INTEGER NOT NULL DEFAULT 0,
    opened_at INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0,
    deleted_at INTEGER,
    PRIMARY KEY (user_id, book_hash)
  );
`);

const PG_DDL = `CREATE TABLE IF NOT EXISTS p2p_books (
  user_id text NOT NULL, book_hash text NOT NULL, title text NOT NULL DEFAULT '', author text NOT NULL DEFAULT '',
  format text NOT NULL DEFAULT '', size_bytes bigint NOT NULL DEFAULT 0, progress real NOT NULL DEFAULT 0,
  location text, chapter text NOT NULL DEFAULT '', status text NOT NULL DEFAULT 'new',
  highlights_json text NOT NULL DEFAULT '[]', bookmarks_json text NOT NULL DEFAULT '[]', settings_json text,
  added_at bigint NOT NULL DEFAULT 0, opened_at bigint NOT NULL DEFAULT 0, updated_at bigint NOT NULL DEFAULT 0,
  deleted_at bigint,
  CONSTRAINT p2p_books_pkey PRIMARY KEY (user_id, book_hash)
);`;

// ---------------------------------------------------------------------------
// Reading mode (no pushes while a book is open)
// ---------------------------------------------------------------------------
const readingUntil = new Map<string, number>();

export function isUserReading(userId: string): boolean {
  const until = readingUntil.get(userId);
  if (!until) return false;
  if (until < Date.now()) {
    readingUntil.delete(userId);
    return false;
  }
  return true;
}

export function clearUserReading(userId: string): void {
  readingUntil.delete(userId);
}

// ---------------------------------------------------------------------------
// Types + sanitizing
// ---------------------------------------------------------------------------
interface Highlight {
  id: string;
  cfi: string;
  color: string;
  text: string;
  note: string;
  u: number;
  d?: 1;
}
interface Bookmark {
  id: string;
  cfi: string;
  label: string;
  u: number;
  d?: 1;
}
export interface BookMeta {
  hash: string;
  title: string;
  author: string;
  format: string;
  sizeBytes: number;
  progress: number;
  location: string | null;
  chapter: string;
  status: 'new' | 'reading' | 'finished';
  highlights: Highlight[];
  bookmarks: Bookmark[];
  addedAt: number;
  openedAt: number;
  updatedAt: number;
  deletedAt: number | null;
}
interface BookRow {
  user_id: string;
  book_hash: string;
  title: string;
  author: string;
  format: string;
  size_bytes: number;
  progress: number;
  location: string | null;
  chapter: string;
  status: string;
  highlights_json: string;
  bookmarks_json: string;
  settings_json: string | null;
  added_at: number;
  opened_at: number;
  updated_at: number;
  deleted_at: number | null;
}

const str = (v: unknown, max: number): string => (typeof v === 'string' ? v : '').slice(0, max);
const num = (v: unknown, min: number, max: number, dflt = 0): number => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : dflt;
};
const isHash = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{16,64}$/.test(v);
const COLORS = new Set(['yellow', 'green', 'blue', 'pink', 'purple', 'underline']);

function cleanHighlights(raw: unknown): Highlight[] {
  if (!Array.isArray(raw)) return [];
  const out: Highlight[] = [];
  for (const h of raw.slice(0, MAX_HIGHLIGHTS * 2)) {
    if (!h || typeof h !== 'object') continue;
    const o = h as Record<string, unknown>;
    const id = str(o.id, 40);
    const cfi = str(o.cfi, 700);
    if (!id || !cfi) continue;
    const color = COLORS.has(String(o.color)) ? String(o.color) : 'yellow';
    const item: Highlight = { id, cfi, color, text: str(o.text, 240), note: str(o.note, 600), u: num(o.u, 0, 9e15) };
    if (o.d) item.d = 1;
    out.push(item);
  }
  return out;
}

function cleanBookmarks(raw: unknown): Bookmark[] {
  if (!Array.isArray(raw)) return [];
  const out: Bookmark[] = [];
  for (const b of raw.slice(0, MAX_BOOKMARKS * 2)) {
    if (!b || typeof b !== 'object') continue;
    const o = b as Record<string, unknown>;
    const id = str(o.id, 40);
    const cfi = str(o.cfi, 700);
    if (!id || !cfi) continue;
    const item: Bookmark = { id, cfi, label: str(o.label, 160), u: num(o.u, 0, 9e15) };
    if (o.d) item.d = 1;
    out.push(item);
  }
  return out;
}

/** Union by id, the newer edit (`u`) wins; deleted entries are kept as small tombstones. */
function mergeById<T extends { id: string; u: number; d?: 1 }>(a: T[], b: T[], max: number): T[] {
  const map = new Map<string, T>();
  for (const x of [...a, ...b]) {
    const prev = map.get(x.id);
    if (!prev || x.u > prev.u || (x.u === prev.u && x.d && !prev.d)) map.set(x.id, x);
  }
  const all = Array.from(map.values()).sort((p, q) => p.u - q.u);
  // Drop the oldest tombstones first, then the oldest live items, to respect the cap.
  while (all.length > max) {
    const i = all.findIndex((x) => x.d);
    all.splice(i >= 0 ? i : 0, 1);
  }
  return all;
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  try {
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function rowToMeta(r: BookRow): BookMeta {
  const status = r.status === 'finished' || r.status === 'reading' ? r.status : 'new';
  return {
    hash: r.book_hash,
    title: r.title,
    author: r.author,
    format: r.format,
    sizeBytes: Number(r.size_bytes || 0),
    progress: Number(r.progress || 0),
    location: r.location || null,
    chapter: r.chapter || '',
    status,
    highlights: parseJson<Highlight[]>(r.highlights_json, []),
    bookmarks: parseJson<Bookmark[]>(r.bookmarks_json, []),
    addedAt: Number(r.added_at || 0),
    openedAt: Number(r.opened_at || 0),
    updatedAt: Number(r.updated_at || 0),
    deletedAt: r.deleted_at == null ? null : Number(r.deleted_at),
  };
}

function cleanIncoming(raw: unknown): BookMeta | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  if (!isHash(o.hash)) return null;
  const status = o.status === 'finished' || o.status === 'reading' ? o.status : 'new';
  return {
    hash: o.hash,
    title: str(o.title, 200),
    author: str(o.author, 160),
    format: str(o.format, 12),
    sizeBytes: num(o.sizeBytes, 0, 5e9),
    progress: num(o.progress, 0, 1),
    location: o.location ? str(o.location, 1200) : null,
    chapter: str(o.chapter, 160),
    status,
    highlights: cleanHighlights(o.highlights),
    bookmarks: cleanBookmarks(o.bookmarks),
    addedAt: num(o.addedAt, 0, 9e15),
    openedAt: num(o.openedAt, 0, 9e15),
    updatedAt: num(o.updatedAt, 0, Date.now() + 60_000),
    deletedAt: o.deletedAt ? num(o.deletedAt, 0, 9e15) : null,
  };
}

// ---------------------------------------------------------------------------
// Cloud SQL (lazy: table check once, per-user hydration on first use)
// ---------------------------------------------------------------------------
let pgReady: Promise<boolean> | null = null;
const hydratedUsers = new Set<string>();

function pgErr(err: unknown): string {
  const cause = err instanceof Error ? (err as Error & { cause?: unknown }).cause : undefined;
  return cause instanceof Error ? cause.message : err instanceof Error ? err.message : String(err);
}

function ensurePg(): Promise<boolean> {
  if (!pgDb) return Promise.resolve(false);
  if (!pgReady) {
    pgReady = (async () => {
      try {
        const res = await pgDb!.execute(
          sql`SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'p2p_books'`
        );
        const rows = (res as unknown as { rows?: unknown[] }).rows || [];
        if (rows.length === 0) await pgDb!.execute(sql.raw(PG_DDL));
        return true;
      } catch (err) {
        console.warn('[p2p-books] Cloud SQL not ready:', pgErr(err));
        pgReady = null; // retry on the next request
        return false;
      }
    })();
  }
  return pgReady;
}

const upsertLocal = db.prepare(`
  INSERT INTO p2p_books (user_id, book_hash, title, author, format, size_bytes, progress, location, chapter, status,
    highlights_json, bookmarks_json, settings_json, added_at, opened_at, updated_at, deleted_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(user_id, book_hash) DO UPDATE SET title = excluded.title, author = excluded.author,
    format = excluded.format, size_bytes = excluded.size_bytes, progress = excluded.progress,
    location = excluded.location, chapter = excluded.chapter, status = excluded.status,
    highlights_json = excluded.highlights_json, bookmarks_json = excluded.bookmarks_json,
    settings_json = excluded.settings_json, added_at = excluded.added_at, opened_at = excluded.opened_at,
    updated_at = excluded.updated_at, deleted_at = excluded.deleted_at
`);

function writeLocal(r: BookRow): void {
  upsertLocal.run(
    r.user_id, r.book_hash, r.title, r.author, r.format, r.size_bytes, r.progress, r.location, r.chapter,
    r.status, r.highlights_json, r.bookmarks_json, r.settings_json, r.added_at, r.opened_at, r.updated_at,
    r.deleted_at
  );
}

async function writePg(r: BookRow): Promise<void> {
  if (!(await ensurePg())) return;
  await pgDb!.execute(sql`INSERT INTO p2p_books (user_id, book_hash, title, author, format, size_bytes, progress,
      location, chapter, status, highlights_json, bookmarks_json, settings_json, added_at, opened_at, updated_at, deleted_at)
    VALUES (${r.user_id}, ${r.book_hash}, ${r.title}, ${r.author}, ${r.format}, ${r.size_bytes}, ${r.progress},
      ${r.location}, ${r.chapter}, ${r.status}, ${r.highlights_json}, ${r.bookmarks_json}, ${r.settings_json},
      ${r.added_at}, ${r.opened_at}, ${r.updated_at}, ${r.deleted_at})
    ON CONFLICT (user_id, book_hash) DO UPDATE SET title = EXCLUDED.title, author = EXCLUDED.author,
      format = EXCLUDED.format, size_bytes = EXCLUDED.size_bytes, progress = EXCLUDED.progress,
      location = EXCLUDED.location, chapter = EXCLUDED.chapter, status = EXCLUDED.status,
      highlights_json = EXCLUDED.highlights_json, bookmarks_json = EXCLUDED.bookmarks_json,
      settings_json = EXCLUDED.settings_json, added_at = EXCLUDED.added_at, opened_at = EXCLUDED.opened_at,
      updated_at = EXCLUDED.updated_at, deleted_at = EXCLUDED.deleted_at`);
}

async function hydrateUser(userId: string): Promise<void> {
  if (hydratedUsers.has(userId) || !(await ensurePg())) return;
  try {
    const res = await pgDb!.execute(sql`SELECT * FROM p2p_books WHERE user_id = ${userId}`);
    const rows = ((res as unknown as { rows?: BookRow[] }).rows || []) as BookRow[];
    for (const r of rows) {
      const local = db
        .prepare('SELECT updated_at FROM p2p_books WHERE user_id = ? AND book_hash = ?')
        .get(userId, r.book_hash) as { updated_at?: number } | undefined;
      if (local && Number(local.updated_at || 0) >= Number(r.updated_at || 0)) continue;
      writeLocal({
        ...r,
        size_bytes: Number(r.size_bytes || 0),
        progress: Number(r.progress || 0),
        added_at: Number(r.added_at || 0),
        opened_at: Number(r.opened_at || 0),
        updated_at: Number(r.updated_at || 0),
        deleted_at: r.deleted_at == null ? null : Number(r.deleted_at),
      });
    }
    hydratedUsers.add(userId);
  } catch (err) {
    console.warn('[p2p-books] hydrate failed:', pgErr(err));
  }
}

function readRow(userId: string, hash: string): BookRow | undefined {
  return db.prepare('SELECT * FROM p2p_books WHERE user_id = ? AND book_hash = ?').get(userId, hash) as
    | BookRow
    | undefined;
}

function listBooks(userId: string): BookMeta[] {
  const rows = db
    .prepare('SELECT * FROM p2p_books WHERE user_id = ? AND book_hash <> ? ORDER BY updated_at DESC LIMIT ?')
    .all(userId, PREFS_HASH, MAX_BOOKS_PER_USER) as unknown as BookRow[];
  return rows.map(rowToMeta);
}

function readPrefs(userId: string): { settings: Record<string, unknown>; updatedAt: number } | null {
  const r = readRow(userId, PREFS_HASH);
  if (!r) return null;
  return { settings: parseJson<Record<string, unknown>>(r.settings_json, {}), updatedAt: Number(r.updated_at || 0) };
}

async function saveBook(userId: string, incoming: BookMeta): Promise<BookMeta> {
  const existing = readRow(userId, incoming.hash);
  const prev = existing ? rowToMeta(existing) : null;
  const newer = !prev || incoming.updatedAt >= prev.updatedAt;
  const base = newer ? incoming : prev!;
  const merged: BookMeta = {
    ...base,
    title: base.title || prev?.title || incoming.title,
    author: base.author || prev?.author || incoming.author,
    highlights: mergeById(prev?.highlights || [], incoming.highlights, MAX_HIGHLIGHTS),
    bookmarks: mergeById(prev?.bookmarks || [], incoming.bookmarks, MAX_BOOKMARKS),
    addedAt: Math.min(prev?.addedAt || incoming.addedAt || Date.now(), incoming.addedAt || Date.now()),
    openedAt: Math.max(prev?.openedAt || 0, incoming.openedAt || 0),
    updatedAt: Math.max(prev?.updatedAt || 0, incoming.updatedAt || 0),
  };
  const row: BookRow = {
    user_id: userId,
    book_hash: merged.hash,
    title: merged.title,
    author: merged.author,
    format: merged.format,
    size_bytes: merged.sizeBytes,
    progress: merged.progress,
    location: merged.location,
    chapter: merged.chapter,
    status: merged.status,
    highlights_json: JSON.stringify(merged.highlights),
    bookmarks_json: JSON.stringify(merged.bookmarks),
    settings_json: null,
    added_at: merged.addedAt,
    opened_at: merged.openedAt,
    updated_at: merged.updatedAt,
    deleted_at: merged.deletedAt,
  };
  writeLocal(row);
  await writePg(row).catch((err) => console.warn('[p2p-books] Cloud SQL write failed:', pgErr(err)));
  return merged;
}

async function savePrefs(userId: string, settings: Record<string, unknown>, updatedAt: number) {
  const current = readPrefs(userId);
  if (current && current.updatedAt > updatedAt) return current;
  const json = JSON.stringify(settings).slice(0, 4000);
  const row: BookRow = {
    user_id: userId, book_hash: PREFS_HASH, title: '', author: '', format: '', size_bytes: 0, progress: 0,
    location: null, chapter: '', status: 'new', highlights_json: '[]', bookmarks_json: '[]', settings_json: json,
    added_at: 0, opened_at: 0, updated_at: updatedAt, deleted_at: null,
  };
  writeLocal(row);
  await writePg(row).catch((err) => console.warn('[p2p-books] Cloud SQL prefs write failed:', pgErr(err)));
  return { settings: parseJson<Record<string, unknown>>(json, {}), updatedAt };
}

function cleanSettings(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object') return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>).slice(0, 30)) {
    if (!/^[a-zA-Z]{1,24}$/.test(k)) continue;
    if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
    else if (typeof v === 'boolean') out[k] = v;
    else if (typeof v === 'string') out[k] = v.slice(0, 60);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Routes (mounted at /api/books)
// ---------------------------------------------------------------------------
export function createBooksRouter(): express.Router {
  const router = express.Router();
  const limiter = createLimiter({ name: 'p2p_books', capacity: 40, refillPerSec: 0.5 });

  router.use(requireAuth, (req: AuthedRequest, res, next) => {
    const hit = limiter.take(`u:${req.userId}`, 1);
    if (!hit.ok) {
      res.setHeader('Retry-After', String(hit.retryAfterSec));
      res.status(429).json({ error: 'Too many requests. Please wait a moment.' });
      return;
    }
    next();
  });

  router.get('/sync', async (req: AuthedRequest, res) => {
    const userId = req.userId!;
    await hydrateUser(userId);
    res.json({ books: listBooks(userId), prefs: readPrefs(userId), serverTime: Date.now() });
  });

  router.put('/sync', async (req: AuthedRequest, res) => {
    const userId = req.userId!;
    await hydrateUser(userId);
    const body = (req.body || {}) as { books?: unknown; prefs?: { settings?: unknown; updatedAt?: unknown } };
    const items = Array.isArray(body.books) ? body.books.slice(0, MAX_ITEMS_PER_PUT) : [];
    const count = (db
      .prepare('SELECT COUNT(*) AS n FROM p2p_books WHERE user_id = ?')
      .get(userId) as { n: number }).n;
    const saved: BookMeta[] = [];
    let room = MAX_BOOKS_PER_USER + 1 - Number(count || 0);
    for (const raw of items) {
      const meta = cleanIncoming(raw);
      if (!meta) continue;
      const exists = Boolean(readRow(userId, meta.hash));
      if (!exists) {
        if (room <= 0) continue;
        room -= 1;
      }
      saved.push(await saveBook(userId, meta));
    }
    let prefs = readPrefs(userId);
    if (body.prefs && typeof body.prefs === 'object') {
      const updatedAt = num(body.prefs.updatedAt, 0, Date.now() + 60_000);
      prefs = await savePrefs(userId, cleanSettings(body.prefs.settings), updatedAt);
    }
    res.json({ books: saved, prefs, serverTime: Date.now() });
  });

  router.post('/reading', (req: AuthedRequest, res) => {
    const userId = req.userId!;
    const body = req.body as { on?: unknown; lease?: unknown } | undefined;
    if (body?.on === true) {
      readingUntil.set(userId, Date.now() + (body.lease === true ? READING_LEASE_MS : READING_TTL_MS));
    } else {
      readingUntil.delete(userId);
    }
    res.json({ ok: true });
  });

  return router;
}
