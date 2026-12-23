/**
 * P2P Books — Store (books the admin publishes for every user).
 *
 * - The admin uploads a book file in the admin panel. The FILE goes to Backblaze B2 (local disk
 *   only when B2 is not configured, e.g. a dev machine). Big files arrive in 6 MB chunks that go
 *   straight into a B2 large file, so any server instance can take any chunk.
 * - The catalog (title, author, description, categories, cover reference ...) lives in the existing
 *   `platform_settings` key/value table — no new table:
 *       bookstore:cats      → ordered category list  [{ id, name }]
 *       bookstore:b:<id>    → one row per book
 *   Every write goes to SQLite and straight to Cloud SQL, and every instance re-reads Cloud SQL at
 *   most every 15 s, so all instances show the same catalog.
 * - Users (signed in) read the catalog, see covers (public, immutable URLs) and download the file
 *   through this server (Range supported). The downloaded book is stored on the device like any
 *   other book; reading it is fully offline.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web';
import express from 'express';
import { eq, like } from 'drizzle-orm';
import { DATA_DIR, db } from './db.ts';
import { pgBooksDb as pgDb } from '../src/db/index.ts';
import { platformSettings } from '../src/db/schema.ts';
import { decryptServerEnvelope, encryptServerEnvelope, requireAdmin, requireAuth, type AuthedRequest } from './auth.ts';
import { createLimiter } from './security.ts';
import {
  cancelB2LargeFile,
  deleteFileVersionFromB2,
  downloadFileFromB2ById,
  finishB2LargeFile,
  isB2Configured,
  startB2LargeFile,
  uploadB2LargeFilePart,
  uploadBufferToB2,
} from './b2.ts';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
export type ShopFormat = 'epub' | 'pdf' | 'mobi' | 'azw3' | 'fb2' | 'cbz' | 'txt';

interface StoredObject {
  storage: 'b2' | 'local';
  b2FileId: string | null;
  b2FileName: string | null;
  localName: string | null;
}

interface ShopCover extends StoredObject {
  v: string; // version (changes when the cover changes → new immutable URL)
  type: string;
  size: number;
}

export interface ShopCategory {
  id: string;
  name: string;
}

export interface ShopBook {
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
  format: ShopFormat;
  fileName: string;
  sizeBytes: number;
  sha256: string;
  contentType: string;
  file: StoredObject;
  cover: ShopCover | null;
  tint: string;
  featured: boolean;
  hidden: boolean;
  addedAt: number;
  updatedAt: number;
  updatedBy: string | null;
}

/** What users get (no storage details). */
export interface PublicShopBook {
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
  format: ShopFormat;
  fileName: string;
  sizeBytes: number;
  coverUrl: string | null;
  tint: string;
  featured: boolean;
  addedAt: number;
  updatedAt: number;
  /** changes when the FILE changes (a device that has an older copy can offer an update) */
  fileVersion: string;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------
const KEY_CATS = 'bookstore:cats';
const KEY_BOOK_PREFIX = 'bookstore:b:';
const CACHE_TTL_MS = 15_000;
export const SHOP_CHUNK_BYTES = 6 * 1024 * 1024; // B2 large-file parts must be ≥ 5 MB (except the last)
const SINGLE_UPLOAD_MAX = 8 * 1024 * 1024; // ≤ 8 MB: one request (well under Cloud Run's 32 MB)
export const SHOP_MAX_BOOK_BYTES = 300 * 1024 * 1024;
const MAX_COVER_BYTES = 3 * 1024 * 1024;
const MAX_BOOKS = 5000;
const MAX_CATEGORIES = 300;
const SESSION_TTL_MS = 3 * 60 * 60 * 1000;

const SHOP_DIR = path.resolve(DATA_DIR, 'bookstore');
const SHOP_FILES = path.resolve(SHOP_DIR, 'files');
const SHOP_COVERS = path.resolve(SHOP_DIR, 'covers');
const SHOP_TMP = path.resolve(SHOP_DIR, 'tmp');
for (const d of [SHOP_FILES, SHOP_COVERS, SHOP_TMP]) fs.mkdirSync(d, { recursive: true });

const EXT_FORMAT: Record<string, ShopFormat> = {
  epub: 'epub',
  pdf: 'pdf',
  mobi: 'mobi',
  prc: 'mobi',
  azw: 'mobi',
  azw3: 'azw3',
  fb2: 'fb2',
  fbz: 'fb2',
  cbz: 'cbz',
  txt: 'txt',
};

const FORMAT_TYPE: Record<ShopFormat, string> = {
  epub: 'application/epub+zip',
  pdf: 'application/pdf',
  mobi: 'application/x-mobipocket-ebook',
  azw3: 'application/vnd.amazon.ebook',
  fb2: 'application/x-fictionbook+xml',
  cbz: 'application/vnd.comicbook+zip',
  txt: 'text/plain; charset=utf-8',
};

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------
function newId(prefix: string): string {
  return `${prefix}${crypto.randomBytes(6).toString('hex')}`;
}

function cleanText(v: unknown, max: number): string {
  return String(typeof v === 'string' || typeof v === 'number' ? v : '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim()
    .slice(0, max);
}

/** Multi-line text (description): keep line breaks, collapse runs of blank lines. */
function cleanLongText(v: unknown, max: number): string {
  return cleanText(v, max * 2)
    .replace(/\r\n?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .slice(0, max);
}

function cleanTint(v: unknown): string {
  const s = String(v || '').trim();
  return /^#[0-9a-f]{6}$/i.test(s) ? s.toLowerCase() : '';
}

function extOf(name: string): string {
  const m = /\.([a-z0-9]{2,5})$/i.exec(name || '');
  return m ? m[1].toLowerCase() : '';
}

function safeDownloadName(title: string, format: ShopFormat, originalName = ''): string {
  const base =
    title
      .normalize('NFKD')
      .replace(/[^\w\s.-]+/g, '')
      .trim()
      .replace(/\s+/g, ' ')
      .slice(0, 90) || 'book';
  // keep the uploaded extension (e.g. .fbz / .prc) so the device detects the same format
  const orig = extOf(originalName);
  const ext = orig && EXT_FORMAT[orig] === format ? orig : format;
  return `${base}.${ext}`;
}

/** Check the first bytes so a renamed file of another kind is refused early. */
function sniffOk(format: ShopFormat, head: Buffer): boolean {
  if (head.length < 4) return false;
  const isZip = head[0] === 0x50 && head[1] === 0x4b && (head[2] === 0x03 || head[2] === 0x05);
  switch (format) {
    case 'epub':
    case 'cbz':
      return isZip;
    case 'pdf':
      return head.subarray(0, 1024).includes(Buffer.from('%PDF'));
    case 'mobi':
    case 'azw3':
      return head.length >= 68 ? ['BOOKMOBI', 'TEXtREAd'].includes(head.subarray(60, 68).toString('latin1')) : false;
    case 'fb2':
      return isZip || /<\?xml|<FictionBook/i.test(head.subarray(0, 512).toString('utf8'));
    case 'txt':
      return true;
    default:
      return false;
  }
}

function localPath(dir: string, name: string | null): string | null {
  if (!name) return null;
  const p = path.resolve(dir, path.basename(name));
  return p.startsWith(dir + path.sep) ? p : null;
}

async function deleteStored(obj: StoredObject | null | undefined, dir: string): Promise<void> {
  if (!obj) return;
  try {
    if (obj.storage === 'b2' && obj.b2FileId && obj.b2FileName && isB2Configured()) {
      await deleteFileVersionFromB2(obj.b2FileId, obj.b2FileName);
    }
    const p = localPath(dir, obj.localName);
    if (p && fs.existsSync(p)) fs.rmSync(p, { force: true });
  } catch (err) {
    console.warn('[bookstore] cleanup warning:', err instanceof Error ? err.message : err);
  }
}

// ---------------------------------------------------------------------------
// Catalog storage (platform_settings rows) + cache
// ---------------------------------------------------------------------------
let cache: { at: number; books: Map<string, ShopBook>; cats: ShopCategory[] } | null = null;
let loading: Promise<void> | null = null;

function parseBook(raw: string): ShopBook | null {
  try {
    const b = JSON.parse(raw) as ShopBook;
    if (!b || typeof b.id !== 'string' || typeof b.title !== 'string' || !b.file) return null;
    b.categoryIds = Array.isArray(b.categoryIds) ? b.categoryIds.filter((x) => typeof x === 'string') : [];
    return b;
  } catch {
    return null;
  }
}

function parseCats(raw: string | undefined | null): ShopCategory[] {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw) as ShopCategory[];
    return Array.isArray(arr)
      ? arr.filter((c) => c && typeof c.id === 'string' && typeof c.name === 'string').slice(0, MAX_CATEGORIES)
      : [];
  } catch {
    return [];
  }
}

function readLocalRows(): { key: string; value: string }[] {
  return db
    .prepare(`SELECT key, value FROM platform_settings WHERE key = ? OR key LIKE ?`)
    .all(KEY_CATS, `${KEY_BOOK_PREFIX}%`) as { key: string; value: string }[];
}

async function readRows(): Promise<{ key: string; value: string }[]> {
  if (pgDb) {
    try {
      const rows = await pgDb
        .select({ key: platformSettings.key, value: platformSettings.value })
        .from(platformSettings)
        .where(like(platformSettings.key, 'bookstore:%'));
      // keep SQLite in step (fast boot / Cloud SQL hiccups)
      const now = new Date().toISOString();
      const up = db.prepare(
        `INSERT INTO platform_settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      );
      const keys = new Set(rows.map((r) => r.key));
      for (const r of rows) up.run(r.key, r.value, now);
      for (const r of readLocalRows()) {
        if (!keys.has(r.key)) db.prepare('DELETE FROM platform_settings WHERE key = ?').run(r.key);
      }
      return rows;
    } catch (err) {
      console.warn('[bookstore] Cloud SQL read failed, using local copy:', err instanceof Error ? err.message : err);
    }
  }
  return readLocalRows();
}

async function loadCatalog(force = false): Promise<{ books: Map<string, ShopBook>; cats: ShopCategory[] }> {
  if (!force && cache && Date.now() - cache.at < CACHE_TTL_MS) return cache;
  if (!loading) {
    loading = (async () => {
      const rows = await readRows();
      const books = new Map<string, ShopBook>();
      let cats: ShopCategory[] = [];
      for (const r of rows) {
        if (r.key === KEY_CATS) cats = parseCats(r.value);
        else if (r.key.startsWith(KEY_BOOK_PREFIX)) {
          const b = parseBook(r.value);
          if (b) books.set(b.id, b);
        }
      }
      cache = { at: Date.now(), books, cats };
    })().finally(() => {
      loading = null;
    });
  }
  await loading;
  return cache!;
}

async function writeRow(key: string, value: string | null): Promise<void> {
  const now = new Date().toISOString();
  if (value === null) {
    db.prepare('DELETE FROM platform_settings WHERE key = ?').run(key);
  } else {
    db.prepare(
      `INSERT INTO platform_settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    ).run(key, value, now);
  }
  if (pgDb) {
    try {
      if (value === null) await pgDb.delete(platformSettings).where(eq(platformSettings.key, key));
      else
        await pgDb
          .insert(platformSettings)
          .values({ key, value, updatedAt: now })
          .onConflictDoUpdate({ target: platformSettings.key, set: { value, updatedAt: now } });
    } catch (err) {
      // The local copy is saved; the next write (or a republish) brings Cloud SQL in step.
      console.warn('[bookstore] Cloud SQL write failed:', err instanceof Error ? err.message : err);
    }
  }
}

async function saveBook(b: ShopBook): Promise<void> {
  await writeRow(KEY_BOOK_PREFIX + b.id, JSON.stringify(b));
  if (cache) cache.books.set(b.id, b);
  catalogEtag = '';
}

async function removeBookRow(id: string): Promise<void> {
  await writeRow(KEY_BOOK_PREFIX + id, null);
  if (cache) cache.books.delete(id);
  catalogEtag = '';
}

async function saveCats(cats: ShopCategory[]): Promise<void> {
  await writeRow(KEY_CATS, JSON.stringify(cats));
  if (cache) cache.cats = cats;
  catalogEtag = '';
}

// ---------------------------------------------------------------------------
// Public view
// ---------------------------------------------------------------------------
let catalogEtag = '';
let catalogBody = '';

function toPublic(b: ShopBook): PublicShopBook {
  return {
    id: b.id,
    title: b.title,
    subtitle: b.subtitle,
    author: b.author,
    description: b.description,
    categoryIds: b.categoryIds,
    language: b.language,
    publisher: b.publisher,
    published: b.published,
    pages: b.pages,
    series: b.series,
    seriesNo: b.seriesNo,
    format: b.format,
    fileName: b.fileName,
    sizeBytes: b.sizeBytes,
    coverUrl: b.cover ? `/api/bookstore/cover/${b.id}?v=${b.cover.v}` : null,
    tint: b.tint,
    featured: b.featured,
    addedAt: b.addedAt,
    updatedAt: b.updatedAt,
    fileVersion: (b.sha256 || b.file.b2FileId || b.file.localName || '').slice(0, 16),
  };
}

let catalogBuiltFor: object | null = null;

async function publicCatalog(): Promise<{ etag: string; body: string }> {
  const snapshot = await loadCatalog();
  // Rebuilt when the catalog was re-read (another instance may have changed it) or after a write.
  if (catalogEtag && catalogBody && catalogBuiltFor === snapshot) {
    return { etag: catalogEtag, body: catalogBody };
  }
  const { books, cats } = snapshot;
  const list = Array.from(books.values())
    .filter((b) => !b.hidden)
    .sort((a, b) => b.addedAt - a.addedAt)
    .map(toPublic);
  const used = new Set(list.flatMap((b) => b.categoryIds));
  const body = JSON.stringify({
    categories: cats.filter((c) => used.has(c.id)),
    books: list,
  });
  catalogBody = body;
  catalogBuiltFor = snapshot;
  catalogEtag = `"${crypto.createHash('sha1').update(body).digest('hex').slice(0, 20)}"`;
  return { etag: catalogEtag, body };
}

/** Read-only public catalog listing for Miko's independent /book bot command. */
export async function listPublicBooksForBot(): Promise<PublicShopBook[]> {
  const { books } = await loadCatalog();
  return Array.from(books.values())
    .filter((b) => !b.hidden)
    .sort((a, b) => b.addedAt - a.addedAt)
    .map(toPublic);
}

function adminView(b: ShopBook) {
  return {
    ...toPublic(b),
    hidden: b.hidden,
    storage: b.file.storage,
    updatedBy: b.updatedBy,
    coverSize: b.cover?.size || 0,
  };
}

// ---------------------------------------------------------------------------
// Upload sessions (encrypted token → works on any instance)
// ---------------------------------------------------------------------------
interface UploadSession {
  uploadId: string;
  mode: 'b2-large' | 'local-chunks';
  fileName: string;
  format: ShopFormat;
  totalSize: number;
  totalChunks: number;
  b2FileId: string | null;
  b2FileName: string | null;
  exp: number;
}

/** A finished upload, handed to create/update. Encrypted, so the client cannot forge storage refs. */
interface FileTicket {
  t: 'bookfile';
  file: StoredObject;
  fileName: string;
  format: ShopFormat;
  sizeBytes: number;
  sha256: string;
  exp: number;
}

function sealTicket(t: Omit<FileTicket, 't' | 'exp'>): string {
  return encryptServerEnvelope(JSON.stringify({ ...t, t: 'bookfile', exp: Date.now() + SESSION_TTL_MS }));
}

function openTicket(token: unknown): FileTicket {
  const plain = decryptServerEnvelope(typeof token === 'string' ? token : '');
  if (!plain) throw new Error('The uploaded file has expired. Please upload it again.');
  const t = JSON.parse(plain) as FileTicket;
  if (!t || t.t !== 'bookfile' || !t.file || t.exp < Date.now()) {
    throw new Error('The uploaded file has expired. Please upload it again.');
  }
  return t;
}

function openSession(token: unknown, uploadId: string): UploadSession {
  const plain = decryptServerEnvelope(typeof token === 'string' ? token : '');
  if (!plain) throw new Error('Upload session expired. Please try again.');
  const s = JSON.parse(plain) as UploadSession;
  if (!s || s.uploadId !== uploadId || s.exp < Date.now()) throw new Error('Upload session expired. Please try again.');
  return s;
}

function chunkDir(uploadId: string): string {
  if (!/^[a-f0-9-]{36}$/i.test(uploadId)) throw new Error('Invalid upload.');
  return path.resolve(SHOP_TMP, `chunk_${uploadId}`);
}

function pruneTmp(): void {
  try {
    const cutoff = Date.now() - SESSION_TTL_MS;
    for (const e of fs.readdirSync(SHOP_TMP)) {
      const p = path.resolve(SHOP_TMP, e);
      try {
        if (fs.statSync(p).mtimeMs < cutoff) fs.rmSync(p, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
}

function formatFromName(fileName: string): ShopFormat {
  const fmt = EXT_FORMAT[extOf(fileName)];
  if (!fmt) throw new Error('Unsupported file. Use EPUB, PDF, MOBI, AZW3, FB2, CBZ or TXT.');
  return fmt;
}

function objectName(kind: 'files' | 'covers', id: string, ext: string): string {
  return `bookstore/${kind}/${Date.now()}-${id}.${ext}`;
}

async function storeSmallFile(buf: Buffer, fileName: string): Promise<FileTicket> {
  const format = formatFromName(fileName);
  if (!buf.length) throw new Error('This file is empty.');
  if (!sniffOk(format, buf.subarray(0, 4096))) throw new Error(`This file is not a valid ${format.toUpperCase()} book.`);
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  const id = crypto.randomBytes(5).toString('hex');
  let file: StoredObject;
  if (isB2Configured()) {
    const up = await uploadBufferToB2({ fileName: objectName('files', id, format), buffer: buf, contentType: FORMAT_TYPE[format] });
    file = { storage: 'b2', b2FileId: up.fileId, b2FileName: up.fileName, localName: null };
  } else {
    const localName = `${Date.now()}-${id}.${format}`;
    fs.writeFileSync(path.resolve(SHOP_FILES, localName), buf);
    file = { storage: 'local', b2FileId: null, b2FileName: null, localName };
  }
  return { t: 'bookfile', file, fileName, format, sizeBytes: buf.length, sha256, exp: 0 };
}

// ---------------------------------------------------------------------------
// Cover cache (covers are small and read a lot)
// ---------------------------------------------------------------------------
const coverMem = new Map<string, { buf: Buffer; type: string }>();
let coverMemBytes = 0;
const COVER_MEM_MAX = 48 * 1024 * 1024;

function rememberCover(key: string, buf: Buffer, type: string): void {
  if (coverMem.has(key)) return;
  coverMem.set(key, { buf, type });
  coverMemBytes += buf.length;
  while (coverMemBytes > COVER_MEM_MAX && coverMem.size > 1) {
    const first = coverMem.keys().next().value as string;
    coverMemBytes -= coverMem.get(first)!.buf.length;
    coverMem.delete(first);
  }
}

async function readCover(b: ShopBook): Promise<{ buf: Buffer; type: string } | null> {
  if (!b.cover) return null;
  const key = `${b.id}:${b.cover.v}`;
  const hit = coverMem.get(key);
  if (hit) {
    coverMem.delete(key); // LRU: move to the end
    coverMem.set(key, hit);
    return hit;
  }
  let buf: Buffer | null = null;
  if (b.cover.storage === 'b2' && b.cover.b2FileId && isB2Configured()) {
    const r = await downloadFileFromB2ById(b.cover.b2FileId);
    if (r.ok) buf = Buffer.from(await r.arrayBuffer());
  } else {
    const p = localPath(SHOP_COVERS, b.cover.localName);
    if (p && fs.existsSync(p)) buf = fs.readFileSync(p);
  }
  if (!buf) return null;
  rememberCover(key, buf, b.cover.type || 'image/jpeg');
  return { buf, type: b.cover.type || 'image/jpeg' };
}

// ---------------------------------------------------------------------------
// Validation of admin input
// ---------------------------------------------------------------------------
function readMeta(body: Record<string, unknown>, cats: ShopCategory[]) {
  const catIds = new Set(cats.map((c) => c.id));
  const categoryIds = Array.isArray(body.categoryIds)
    ? Array.from(new Set(body.categoryIds.filter((x): x is string => typeof x === 'string' && catIds.has(x)))).slice(0, 20)
    : [];
  const pagesNum = Math.floor(Number(body.pages));
  const seriesNoNum = Number(body.seriesNo);
  return {
    title: cleanText(body.title, 300),
    subtitle: cleanText(body.subtitle, 300),
    author: cleanText(body.author, 200),
    description: cleanLongText(body.description, 8000),
    categoryIds,
    language: cleanText(body.language, 40),
    publisher: cleanText(body.publisher, 160),
    published: cleanText(body.published, 40),
    pages: Number.isFinite(pagesNum) && pagesNum > 0 ? Math.min(pagesNum, 100000) : 0,
    series: cleanText(body.series, 200),
    seriesNo: Number.isFinite(seriesNoNum) && seriesNoNum > 0 ? Math.round(seriesNoNum * 10) / 10 : null,
    tint: cleanTint(body.tint),
    featured: body.featured === true,
    hidden: body.hidden === true,
  };
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------
export function createBookShopRouter(): express.Router {
  const router = express.Router();
  const downloadLimiter = createLimiter({ name: 'bookstore_download', capacity: 40, refillPerSec: 40 / 600 });
  const catalogLimiter = createLimiter({ name: 'bookstore_catalog', capacity: 60, refillPerSec: 1 });

  // ----------------------------- users -----------------------------------
  router.get('/bookstore/catalog', requireAuth, async (req: AuthedRequest, res) => {
    if (!catalogLimiter.take(req.userId || req.ip || 'x').ok) {
      res.status(429).json({ error: 'Too many requests. Try again in a moment.' });
      return;
    }
    try {
      const { etag, body } = await publicCatalog();
      res.setHeader('Cache-Control', 'private, no-cache');
      res.setHeader('ETag', etag);
      if (req.headers['if-none-match'] === etag) {
        res.status(304).end();
        return;
      }
      res.type('application/json').send(body);
    } catch (err) {
      console.warn('[bookstore] catalog failed:', err instanceof Error ? err.message : err);
      res.status(503).json({ error: 'The Store is not available right now.' });
    }
  });

  // Covers are public (they are only pictures) and immutable per version, so <img> works everywhere
  // (no auth header) and the browser / service worker keeps them.
  router.get('/bookstore/cover/:id', async (req, res) => {
    try {
      const { books } = await loadCatalog();
      let b = books.get(String(req.params.id || ''));
      if (!b) b = (await loadCatalog(true)).books.get(String(req.params.id || ''));
      if (!b || !b.cover) {
        res.status(404).end();
        return;
      }
      const etag = `"c-${b.cover.v}"`;
      if (req.headers['if-none-match'] === etag) {
        res.status(304).end();
        return;
      }
      const c = await readCover(b);
      if (!c) {
        res.status(404).end();
        return;
      }
      res.setHeader('Content-Type', c.type);
      res.setHeader('ETag', etag);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader(
        'Cache-Control',
        req.query.v === b.cover.v ? 'public, max-age=31536000, immutable' : 'public, max-age=300'
      );
      res.send(c.buf);
    } catch {
      res.status(404).end();
    }
  });

  router.get('/bookstore/file/:id', requireAuth, async (req: AuthedRequest, res) => {
    if (!downloadLimiter.take(req.userId || 'x').ok) {
      res.status(429).json({ error: 'Too many downloads. Please wait a few minutes.' });
      return;
    }
    const { books } = await loadCatalog();
    let b = books.get(String(req.params.id || ''));
    if (!b) b = (await loadCatalog(true)).books.get(String(req.params.id || ''));
    if (!b || b.hidden) {
      res.status(404).json({ error: 'This book is no longer in the Store.' });
      return;
    }
    const range =
      typeof req.headers.range === 'string' && /^bytes=\d*-\d*$/.test(req.headers.range) ? req.headers.range : undefined;
    const name = safeDownloadName(b.title, b.format, b.fileName);
    res.setHeader('Content-Type', b.contentType || FORMAT_TYPE[b.format]);
    res.setHeader('Content-Disposition', `attachment; filename="${name.replace(/"/g, '')}"; filename*=UTF-8''${encodeURIComponent(name)}`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('X-Book-Size', String(b.sizeBytes));
    try {
      if (b.file.storage === 'b2' && b.file.b2FileId && isB2Configured()) {
        const up = await downloadFileFromB2ById(b.file.b2FileId, range);
        if (!up.ok || !up.body) {
          res.status(up.status === 404 ? 404 : 502).json({ error: 'The book file is not available right now.' });
          return;
        }
        res.status(up.status === 206 ? 206 : 200);
        const len = up.headers.get('content-length');
        if (len) res.setHeader('Content-Length', len);
        const cr = up.headers.get('content-range');
        if (cr) res.setHeader('Content-Range', cr);
        const stream = Readable.fromWeb(up.body as unknown as NodeWebReadableStream);
        req.on('close', () => stream.destroy());
        stream.on('error', () => res.destroy());
        stream.pipe(res);
        return;
      }
      const p = localPath(SHOP_FILES, b.file.localName);
      if (!p || !fs.existsSync(p)) {
        res.status(404).json({ error: 'The book file is not available right now.' });
        return;
      }
      const size = fs.statSync(p).size;
      let start = 0;
      let end = size - 1;
      if (range) {
        const [s, e] = range.replace('bytes=', '').split('-');
        start = s ? Number(s) : Math.max(0, size - Number(e));
        end = s && e ? Math.min(size - 1, Number(e)) : size - 1;
        if (!(start >= 0 && start <= end)) {
          res.status(416).setHeader('Content-Range', `bytes */${size}`).end();
          return;
        }
        res.status(206).setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
      }
      res.setHeader('Content-Length', String(end - start + 1));
      fs.createReadStream(p, { start, end }).pipe(res);
    } catch (err) {
      console.warn('[bookstore] download failed:', err instanceof Error ? err.message : err);
      if (!res.headersSent) res.status(502).json({ error: 'The download failed. Please try again.' });
      else res.destroy();
    }
  });

  // ----------------------------- admin -----------------------------------
  router.get('/khuljasimsim/bookstore', requireAdmin, async (_req: AuthedRequest, res) => {
    try {
      const { books, cats } = await loadCatalog(true);
      const list = Array.from(books.values()).sort((a, b) => b.addedAt - a.addedAt);
      const counts: Record<string, number> = {};
      for (const b of list) for (const c of b.categoryIds) counts[c] = (counts[c] || 0) + 1;
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        b2Configured: isB2Configured(),
        maxBytes: SHOP_MAX_BOOK_BYTES,
        categories: cats.map((c) => ({ ...c, count: counts[c.id] || 0 })),
        books: list.map(adminView),
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Could not load the Store.' });
    }
  });

  // Small book (≤ 8 MB): one request with the raw file.
  router.post(
    '/khuljasimsim/bookstore/upload/single',
    requireAdmin,
    express.raw({ type: 'application/octet-stream', limit: '9mb' }),
    async (req: AuthedRequest, res) => {
      try {
        if (!Buffer.isBuffer(req.body)) throw new Error('No file received.');
        const fileName = cleanText(decodeURIComponent(String(req.headers['x-file-name'] || '')), 200);
        if (req.body.length > SINGLE_UPLOAD_MAX) throw new Error('File too large for a single upload.');
        const t = await storeSmallFile(req.body, fileName);
        res.json({ ok: true, fileToken: sealTicket(t), sizeBytes: t.sizeBytes, format: t.format });
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : 'Upload failed.' });
      }
    }
  );

  router.post('/khuljasimsim/bookstore/upload/init', requireAdmin, async (req: AuthedRequest, res) => {
    try {
      pruneTmp();
      const body = (req.body || {}) as Record<string, unknown>;
      const fileName = cleanText(body.fileName, 200);
      const format = formatFromName(fileName);
      const totalSize = Math.floor(Number(body.totalSize));
      if (!Number.isFinite(totalSize) || totalSize <= SINGLE_UPLOAD_MAX || totalSize > SHOP_MAX_BOOK_BYTES) {
        throw new Error('Book files can be up to 300 MB.');
      }
      const totalChunks = Math.ceil(totalSize / SHOP_CHUNK_BYTES);
      const uploadId = crypto.randomUUID();
      let mode: UploadSession['mode'] = 'local-chunks';
      let b2FileId: string | null = null;
      let b2FileName: string | null = null;
      if (isB2Configured()) {
        const started = await startB2LargeFile({
          fileName: objectName('files', uploadId.slice(0, 10), format),
          contentType: FORMAT_TYPE[format],
        });
        mode = 'b2-large';
        b2FileId = started.fileId;
        b2FileName = started.fileName;
      } else {
        fs.mkdirSync(chunkDir(uploadId), { recursive: true });
      }
      const session: UploadSession = {
        uploadId,
        mode,
        fileName,
        format,
        totalSize,
        totalChunks,
        b2FileId,
        b2FileName,
        exp: Date.now() + SESSION_TTL_MS,
      };
      res.json({
        ok: true,
        uploadId,
        uploadToken: encryptServerEnvelope(JSON.stringify(session)),
        chunkSizeBytes: SHOP_CHUNK_BYTES,
        totalChunks,
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Could not start the upload.' });
    }
  });

  router.post(
    '/khuljasimsim/bookstore/upload/:uploadId/part/:idx',
    requireAdmin,
    express.raw({ type: 'application/octet-stream', limit: '7mb' }),
    async (req: AuthedRequest, res) => {
      try {
        const s = openSession(req.headers['x-upload-token'], String(req.params.uploadId || ''));
        const idx = Number.parseInt(String(req.params.idx || ''), 10);
        if (!Number.isInteger(idx) || idx < 0 || idx >= s.totalChunks) throw new Error('Invalid part.');
        if (!Buffer.isBuffer(req.body) || !req.body.length) throw new Error('Empty part.');
        const expected = idx < s.totalChunks - 1 ? SHOP_CHUNK_BYTES : s.totalSize - SHOP_CHUNK_BYTES * (s.totalChunks - 1);
        if (req.body.length !== expected) throw new Error('Part size mismatch. Please retry.');
        if (idx === 0 && !sniffOk(s.format, req.body.subarray(0, 4096))) {
          throw new Error(`This file is not a valid ${s.format.toUpperCase()} book.`);
        }
        if (s.mode === 'b2-large' && s.b2FileId) {
          const up = await uploadB2LargeFilePart({ fileId: s.b2FileId, partNumber: idx + 1, buffer: req.body });
          res.json({ ok: true, partSha1: up.contentSha1 });
          return;
        }
        const dir = chunkDir(s.uploadId);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.resolve(dir, `p_${String(idx).padStart(5, '0')}`), req.body);
        res.json({ ok: true, partSha1: crypto.createHash('sha1').update(req.body).digest('hex') });
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : 'Part upload failed.' });
      }
    }
  );

  router.post('/khuljasimsim/bookstore/upload/:uploadId/complete', requireAdmin, async (req: AuthedRequest, res) => {
    try {
      const body = (req.body || {}) as Record<string, unknown>;
      const s = openSession(body.uploadToken, String(req.params.uploadId || ''));
      const sha256 = typeof body.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(body.sha256) ? body.sha256.toLowerCase() : '';
      let file: StoredObject;
      if (s.mode === 'b2-large' && s.b2FileId) {
        const parts = Array.isArray(body.partSha1s) ? body.partSha1s.filter((x): x is string => typeof x === 'string') : [];
        if (parts.length !== s.totalChunks || parts.some((p) => !/^[a-f0-9]{40}$/i.test(p))) {
          throw new Error('Some parts are missing. Please retry.');
        }
        const done = await finishB2LargeFile({ fileId: s.b2FileId, partSha1Array: parts });
        file = { storage: 'b2', b2FileId: done.fileId, b2FileName: done.fileName || s.b2FileName, localName: null };
      } else {
        const dir = chunkDir(s.uploadId);
        const localName = `${Date.now()}-${s.uploadId.slice(0, 10)}.${s.format}`;
        const dest = path.resolve(SHOP_FILES, localName);
        const out = fs.openSync(dest, 'w');
        try {
          for (let i = 0; i < s.totalChunks; i += 1) {
            const p = path.resolve(dir, `p_${String(i).padStart(5, '0')}`);
            if (!fs.existsSync(p)) throw new Error(`Part ${i + 1} is missing. Please retry.`);
            fs.writeSync(out, fs.readFileSync(p));
          }
        } finally {
          fs.closeSync(out);
        }
        if (fs.statSync(dest).size !== s.totalSize) {
          fs.rmSync(dest, { force: true });
          throw new Error('File size mismatch. Please retry.');
        }
        fs.rmSync(dir, { recursive: true, force: true });
        file = { storage: 'local', b2FileId: null, b2FileName: null, localName };
      }
      const t = { file, fileName: s.fileName, format: s.format, sizeBytes: s.totalSize, sha256 };
      res.json({ ok: true, fileToken: sealTicket(t), sizeBytes: s.totalSize, format: s.format });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Could not finish the upload.' });
    }
  });

  router.delete('/khuljasimsim/bookstore/upload/:uploadId', requireAdmin, async (req: AuthedRequest, res) => {
    try {
      const s = openSession(req.headers['x-upload-token'], String(req.params.uploadId || ''));
      if (s.mode === 'b2-large' && s.b2FileId) await cancelB2LargeFile(s.b2FileId).catch(() => undefined);
      else fs.rmSync(chunkDir(s.uploadId), { recursive: true, force: true });
    } catch {
      // ignore
    }
    res.json({ ok: true });
  });

  /** A finished upload that never became a book (admin closed the form): delete the stored file. */
  router.post('/khuljasimsim/bookstore/upload/discard', requireAdmin, async (req: AuthedRequest, res) => {
    try {
      const t = openTicket((req.body as Record<string, unknown>)?.fileToken);
      const { books } = await loadCatalog(true);
      const inUse = Array.from(books.values()).some(
        (b) => (t.file.b2FileId && b.file.b2FileId === t.file.b2FileId) || (t.file.localName && b.file.localName === t.file.localName)
      );
      if (!inUse) await deleteStored(t.file, SHOP_FILES);
    } catch {
      // ignore
    }
    res.json({ ok: true });
  });

  // Categories: create (by name), rename / reorder / delete (whole list).
  router.post('/khuljasimsim/bookstore/categories', requireAdmin, async (req: AuthedRequest, res) => {
    try {
      const name = cleanText((req.body as Record<string, unknown>)?.name, 200).replace(/\s+/g, ' ');
      if (!name) throw new Error('Enter a category name.');
      const { cats } = await loadCatalog(true);
      const existing = cats.find((c) => c.name.toLowerCase() === name.toLowerCase());
      if (existing) {
        res.json({ ok: true, category: existing, categories: cats });
        return;
      }
      if (cats.length >= MAX_CATEGORIES) throw new Error('Too many categories.');
      const category = { id: newId('c_'), name };
      const next = [...cats, category];
      await saveCats(next);
      res.json({ ok: true, category, categories: next });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Could not add the category.' });
    }
  });

  router.put('/khuljasimsim/bookstore/categories', requireAdmin, async (req: AuthedRequest, res) => {
    try {
      const incoming = (req.body as Record<string, unknown>)?.categories;
      if (!Array.isArray(incoming)) throw new Error('Invalid categories.');
      const { cats, books } = await loadCatalog(true);
      const known = new Map(cats.map((c) => [c.id, c]));
      const next: ShopCategory[] = [];
      const seen = new Set<string>();
      for (const raw of incoming.slice(0, MAX_CATEGORIES)) {
        const r = raw as Record<string, unknown>;
        const id = typeof r?.id === 'string' ? r.id : '';
        const name = cleanText(r?.name, 200).replace(/\s+/g, ' ');
        if (!known.has(id) || !name || seen.has(id)) continue;
        seen.add(id);
        next.push({ id, name });
      }
      await saveCats(next);
      // books lose categories that were deleted
      const keep = new Set(next.map((c) => c.id));
      for (const b of books.values()) {
        if (b.categoryIds.some((c) => !keep.has(c))) {
          await saveBook({ ...b, categoryIds: b.categoryIds.filter((c) => keep.has(c)), updatedAt: Date.now() });
        }
      }
      res.json({ ok: true, categories: next });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Could not save categories.' });
    }
  });

  router.post('/khuljasimsim/bookstore/books', requireAdmin, async (req: AuthedRequest, res) => {
    try {
      const body = (req.body || {}) as Record<string, unknown>;
      const t = openTicket(body.fileToken);
      const { books, cats } = await loadCatalog(true);
      if (books.size >= MAX_BOOKS) throw new Error('The Store is full.');
      const meta = readMeta(body, cats);
      if (!meta.title) throw new Error('Enter the book title.');
      const now = Date.now();
      const book: ShopBook = {
        id: newId('b_'),
        ...meta,
        format: t.format,
        fileName: t.fileName,
        sizeBytes: t.sizeBytes,
        sha256: t.sha256,
        contentType: FORMAT_TYPE[t.format],
        file: t.file,
        cover: null,
        addedAt: now,
        updatedAt: now,
        updatedBy: req.adminEmail || null,
      };
      await saveBook(book);
      res.json({ ok: true, book: adminView(book) });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Could not add the book.' });
    }
  });

  router.patch('/khuljasimsim/bookstore/books/:id', requireAdmin, async (req: AuthedRequest, res) => {
    try {
      const body = (req.body || {}) as Record<string, unknown>;
      const { books, cats } = await loadCatalog(true);
      const prev = books.get(String(req.params.id || ''));
      if (!prev) throw new Error('Book not found.');
      const meta = readMeta({ ...prev, ...body }, cats);
      if (!meta.title) throw new Error('Enter the book title.');
      let next: ShopBook = { ...prev, ...meta, updatedAt: Date.now(), updatedBy: req.adminEmail || null };
      let oldFile: StoredObject | null = null;
      if (body.fileToken) {
        const t = openTicket(body.fileToken);
        oldFile = prev.file;
        next = {
          ...next,
          format: t.format,
          fileName: t.fileName,
          sizeBytes: t.sizeBytes,
          sha256: t.sha256,
          contentType: FORMAT_TYPE[t.format],
          file: t.file,
        };
      }
      if (body.removeCover === true && prev.cover) {
        void deleteStored(prev.cover, SHOP_COVERS);
        next.cover = null;
      }
      await saveBook(next);
      if (oldFile) void deleteStored(oldFile, SHOP_FILES);
      res.json({ ok: true, book: adminView(next) });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Could not save the book.' });
    }
  });

  router.put(
    '/khuljasimsim/bookstore/books/:id/cover',
    requireAdmin,
    express.raw({ type: ['image/jpeg', 'image/png', 'image/webp'], limit: '3mb' }),
    async (req: AuthedRequest, res) => {
      try {
        const { books } = await loadCatalog(true);
        const prev = books.get(String(req.params.id || ''));
        if (!prev) throw new Error('Book not found.');
        if (!Buffer.isBuffer(req.body) || !req.body.length || req.body.length > MAX_COVER_BYTES) {
          throw new Error('Cover image must be a JPEG, PNG or WebP under 3 MB.');
        }
        const type = String(req.headers['content-type'] || 'image/jpeg').split(';')[0];
        const b = req.body;
        const okMagic =
          (b[0] === 0xff && b[1] === 0xd8) ||
          (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) ||
          (b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP');
        if (!okMagic) throw new Error('Cover image must be a JPEG, PNG or WebP.');
        const ext = type === 'image/png' ? 'png' : type === 'image/webp' ? 'webp' : 'jpg';
        const v = crypto.randomBytes(5).toString('hex');
        let cover: ShopCover;
        if (isB2Configured()) {
          const up = await uploadBufferToB2({ fileName: objectName('covers', prev.id, ext), buffer: b, contentType: type });
          cover = { storage: 'b2', b2FileId: up.fileId, b2FileName: up.fileName, localName: null, v, type, size: b.length };
        } else {
          const localName = `${prev.id}-${v}.${ext}`;
          fs.writeFileSync(path.resolve(SHOP_COVERS, localName), b);
          cover = { storage: 'local', b2FileId: null, b2FileName: null, localName, v, type, size: b.length };
        }
        rememberCover(`${prev.id}:${v}`, b, type);
        const tint = cleanTint(req.headers['x-cover-tint']) || prev.tint;
        const next: ShopBook = { ...prev, cover, tint, updatedAt: Date.now(), updatedBy: req.adminEmail || null };
        await saveBook(next);
        if (prev.cover) void deleteStored(prev.cover, SHOP_COVERS);
        res.json({ ok: true, book: adminView(next) });
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : 'Could not save the cover.' });
      }
    }
  );

  router.delete('/khuljasimsim/bookstore/books/:id', requireAdmin, async (req: AuthedRequest, res) => {
    try {
      const { books } = await loadCatalog(true);
      const prev = books.get(String(req.params.id || ''));
      if (!prev) throw new Error('Book not found.');
      await removeBookRow(prev.id);
      void deleteStored(prev.file, SHOP_FILES);
      void deleteStored(prev.cover, SHOP_COVERS);
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Could not delete the book.' });
    }
  });

  return router;
}
