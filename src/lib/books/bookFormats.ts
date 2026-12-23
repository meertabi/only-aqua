/**
 * P2P Books — file formats.
 *  - hashFile(): content fingerprint used as the book id on every device
 *  - detectFormat(): EPUB, MOBI/AZW3 (Kindle, DRM-free), FB2, CBZ comics, PDF, TXT
 *  - openBookObject(): returns a book object for the foliate-js renderer (the engine used by
 *    Readest and Foliate). TXT is converted to chapters here; PDF uses pdf.js (pdfBook.ts).
 *  - readBookInfo(): title, author and a small cover thumbnail for the library.
 */
import type { BookFormat } from './bookStore.ts';
import { bookOtherLanguages, detectBookLanguage } from './bookLang.ts';

export const SUPPORTED_EXT = ['epub', 'mobi', 'azw3', 'azw', 'prc', 'fb2', 'fbz', 'cbz', 'pdf', 'txt'];
export const MAX_BOOK_BYTES = 300 * 1024 * 1024;

const hex = (buf: ArrayBuffer) =>
  Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');

/** FNV-1a 64-bit-ish fallback for non-secure contexts (plain http) where crypto.subtle is missing. */
function fallbackHash(bytes: Uint8Array): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < bytes.length; i += 1) {
    h1 = Math.imul(h1 ^ bytes[i], 16777619) >>> 0;
    h2 = Math.imul(h2 ^ bytes[(i * 7) % bytes.length], 2246822519) >>> 0;
  }
  return (h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0')).repeat(2);
}

/**
 * Fingerprint of the file content: SHA-256 over the size + 1 KB samples at 256 B, 1 KB, 4 KB, 16 KB …
 * (the KOReader "partial" sampling idea) + the last 4 KB. Fast even for a 300 MB PDF, and the same
 * file gives the same id on any phone, PC or browser — no matter what the file is called.
 */
export async function hashFile(file: Blob): Promise<string> {
  const size = file.size;
  const parts: ArrayBuffer[] = [];
  const head = new ArrayBuffer(8);
  new DataView(head).setFloat64(0, size);
  parts.push(head);
  for (let i = -1; i <= 10; i += 1) {
    const off = i < 0 ? 256 : 1024 * 4 ** i;
    if (off >= size) break;
    parts.push(await file.slice(off, off + 1024).arrayBuffer());
  }
  if (size > 4096) parts.push(await file.slice(size - 4096).arrayBuffer());
  const data = new Uint8Array(await new Blob(parts).arrayBuffer());
  try {
    if (globalThis.crypto?.subtle) return hex(await crypto.subtle.digest('SHA-256', data)).slice(0, 40);
  } catch {
    // fall through
  }
  return fallbackHash(data).slice(0, 32);
}

const extOf = (name: string) => (name.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] || '').replace('fb2.zip', 'fbz');

export async function detectFormat(file: File): Promise<BookFormat | null> {
  const name = file.name.toLowerCase();
  const ext = name.endsWith('.fb2.zip') ? 'fbz' : extOf(name);
  const head = new Uint8Array(await file.slice(0, 80).arrayBuffer());
  const ascii = (a: number, b: number) => String.fromCharCode(...head.slice(a, b));
  const isZip = head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04;
  if (ascii(0, 4) === '%PDF') return 'pdf';
  if (isZip) {
    if (ext === 'cbz') return 'cbz';
    if (ext === 'fbz') return 'fb2';
    return 'epub';
  }
  if (ascii(60, 68) === 'BOOKMOBI' || ascii(60, 68) === 'TEXtREAd') return ext === 'azw3' ? 'azw3' : 'mobi';
  if (ext === 'fb2') return 'fb2';
  if (ext === 'txt' || file.type.startsWith('text/')) return 'txt';
  const sample = new TextDecoder().decode(await file.slice(0, 2048).arrayBuffer());
  if (/<FictionBook/i.test(sample)) return 'fb2';
  // Plain text without extension: mostly printable characters
  const printable = sample.replace(/[\x00-\x08\x0E-\x1F]/g, '');
  if (sample.length > 0 && printable.length / sample.length > 0.97) return 'txt';
  return null;
}

/** The renderer picks the parser from the file name, so give it the right extension. */
function namedFile(file: Blob, format: BookFormat, original?: string): File {
  const ext = format === 'azw3' ? 'azw3' : format === 'fb2' && original?.toLowerCase().endsWith('.fbz') ? 'fbz' : format;
  return new File([file], `book.${ext}`, { type: file.type || '' });
}

// ---------------------------------------------------------------------------
// TXT → chapters
// ---------------------------------------------------------------------------
const escapeHtml = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

function decodeText(buf: ArrayBuffer): string {
  const utf8 = new TextDecoder('utf-8').decode(buf);
  const bad = (utf8.match(/\uFFFD/g) || []).length;
  if (bad > 20 && bad / Math.max(1, utf8.length) > 0.001) {
    try {
      return new TextDecoder('windows-1252').decode(buf);
    } catch {
      return utf8;
    }
  }
  return utf8.replace(/^\uFEFF/, '');
}

const CHAPTER_RE =
  /^\s{0,4}((chapter|part|book|prologue|epilogue|section)\b[^\n]{0,70}|(باب|حصہ|فصل)\s*[^\n]{0,60}|第[0-9零一二三四五六七八九十百千]+[章回节卷][^\n]{0,40}|[IVXLC]{1,7}\.?\s*$)\s*$/gim;

async function makeTxtBook(file: Blob, title: string) {
  const text = decodeText(await file.arrayBuffer());
  const starts: { at: number; label: string }[] = [];
  CHAPTER_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = CHAPTER_RE.exec(text)) && starts.length < 2000) {
    starts.push({ at: m.index, label: m[0].trim().slice(0, 80) });
  }
  const chunks: { label: string; body: string }[] = [];
  if (starts.length >= 2) {
    if (starts[0].at > 200) chunks.push({ label: title, body: text.slice(0, starts[0].at) });
    starts.forEach((s, i) => chunks.push({ label: s.label, body: text.slice(s.at, starts[i + 1]?.at ?? text.length) }));
  } else {
    // No headings: split every ~40k characters at a paragraph break.
    let pos = 0;
    let n = 1;
    while (pos < text.length) {
      let end = Math.min(text.length, pos + 40000);
      if (end < text.length) {
        const brk = text.indexOf('\n\n', end);
        end = brk > 0 && brk - end < 8000 ? brk : end;
      }
      chunks.push({ label: `Part ${n}`, body: text.slice(pos, end) });
      pos = end;
      n += 1;
    }
  }
  if (!chunks.length) chunks.push({ label: title, body: text });
  const htmlOf = (c: { label: string; body: string }, i: number) => {
    const paras = c.body
      .split(/\n\s*\n|\r\n\s*\r\n/)
      .map((p) => p.trim())
      .filter(Boolean)
      .map((p, j) =>
        j === 0 && starts.length >= 2 && i > 0
          ? `<h2>${escapeHtml(p.split('\n')[0])}</h2>${p.includes('\n') ? `<p>${escapeHtml(p.split('\n').slice(1).join(' '))}</p>` : ''}`
          : `<p>${escapeHtml(p).replace(/\n/g, '<br/>')}</p>`
      )
      .join('\n');
    return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${escapeHtml(c.label)}</title></head><body>${paras}</body></html>`;
  };
  const urls = new Map<number, string>();
  const sections = chunks.map((c, i) => {
    const html = htmlOf(c, i);
    return {
      id: i,
      size: html.length,
      linear: 'yes',
      load: () => {
        let u = urls.get(i);
        if (!u) {
          u = URL.createObjectURL(new Blob([html], { type: 'text/html' }));
          urls.set(i, u);
        }
        return u;
      },
      unload: () => {
        const u = urls.get(i);
        if (u) URL.revokeObjectURL(u);
        urls.delete(i);
      },
      createDocument: () => new DOMParser().parseFromString(html, 'text/html'),
    };
  });
  return {
    sections,
    dir: 'ltr',
    toc: chunks.map((c, i) => ({ label: c.label, href: `#${i}` })),
    metadata: { title },
    rendition: {},
    resolveHref: (href: string) => {
      const index = Number(String(href).replace(/^#/, '')) || 0;
      return { index, anchor: (doc: Document) => doc.body };
    },
    splitTOCHref: (href: string) => [Number(String(href).replace(/^#/, '')) || 0, null],
    getTOCFragment: (doc: Document) => doc.body,
    isExternal: (href: string) => /^(https?:|mailto:)/i.test(href),
  };
}

// ---------------------------------------------------------------------------
// Open + info
// ---------------------------------------------------------------------------
export function stripExt(name: string): string {
  return name.replace(/\.(fb2\.zip|[a-z0-9]{2,5})$/i, '').replace(/[_]+/g, ' ').trim() || 'Untitled';
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function openBookObject(file: Blob, format: BookFormat, fileName = 'book'): Promise<any> {
  if (format === 'txt') return makeTxtBook(file, stripExt(fileName));
  if (format === 'pdf') {
    const { makePdfBook } = await import('./pdfBook.ts');
    return makePdfBook(file);
  }
  const { makeBook } = await import('foliate-js/view.js');
  const book = await makeBook(namedFile(file, format, fileName));
  indexBookResources(book);
  await repairNavigation(book);
  return sanitizeSections(book);
}

// Fallback O(1) manifest/spine indexes in case foliate-js runs outside the Vite transform plugin.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function indexBookResources(book: any): void {
  const res = book?.resources;
  if (!res || !Array.isArray(res.manifest) || !Array.isArray(res.spine)) return;
  if (!res._byId) {
    const byId = new Map<string, unknown>();
    const byHref = new Map<string, unknown>();
    const byProp = new Map<string, unknown>();
    for (const item of res.manifest) {
      if (item?.id && !byId.has(item.id)) byId.set(item.id, item);
      if (item?.href && !byHref.has(item.href)) byHref.set(item.href, item);
      if (Array.isArray(item?.properties)) {
        for (const prop of item.properties) {
          if (prop && !byProp.has(prop)) byProp.set(prop, item);
        }
      }
    }
    res._byId = byId;
    res._byHref = byHref;
    res._byProp = byProp;
    res.getItemByID = (id: string) => byId.get(id);
    res.getItemByHref = (href: string) => byHref.get(href);
    res.getItemByProperty = (prop: string) => byProp.get(prop);
  }
  if (!res._spineIdx) {
    const spineIdx = new Map<string, number>();
    for (let i = 0; i < res.spine.length; i += 1) {
      const idref = res.spine[i]?.idref;
      if (idref && !spineIdx.has(idref)) spineIdx.set(idref, i);
    }
    res._spineIdx = spineIdx;
    res.getSpineIndex = (idref: string) => spineIdx.get(idref) ?? -1;
  }
}

// ---------------------------------------------------------------------------
// Navigation repair. Some EPUBs (for example books translated by older P2P Translator builds,
// or hand-edited files) have table-of-contents / landmark entries without a link:
// <li>Chapter 1</li> instead of <li><a href="...">Chapter 1</a></li>. foliate-js then returns
// landmark entries with `type: undefined` and the reader crashed on open with
// "Cannot read properties of undefined (reading 'includes')". Here every entry is made safe,
// and missing TOC links are recovered from the EPUB 2 NCX file when it lists the same entries.
// ---------------------------------------------------------------------------
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type NavEntry = { label?: unknown; href?: unknown; type?: unknown; subitems?: NavEntry[] | null; [k: string]: any };

const flatNav = (items: NavEntry[] | null | undefined, out: NavEntry[] = []): NavEntry[] => {
  for (const it of items || []) {
    if (!it || typeof it !== 'object') continue;
    out.push(it);
    if (Array.isArray(it.subitems)) flatNav(it.subitems, out);
  }
  return out;
};

const hasHref = (it: NavEntry) => typeof it.href === 'string' && it.href.trim() !== '';

/** Drop entries that have no link, keeping their children; make labels plain strings. */
function pruneNav(items: NavEntry[] | null | undefined): NavEntry[] {
  const out: NavEntry[] = [];
  for (const it of items || []) {
    if (!it || typeof it !== 'object') continue;
    const kids = Array.isArray(it.subitems) ? pruneNav(it.subitems) : [];
    if (hasHref(it)) {
      out.push({ ...it, label: typeof it.label === 'string' ? it.label : String(it.label ?? ''), subitems: kids.length ? kids : null });
    } else {
      out.push(...kids);
    }
  }
  return out;
}

function resolveBookPath(src: string, base: string): string | null {
  try {
    const root = 'https://invalid.invalid/';
    const u = new URL(src.replace(/%2c/gi, ','), root + base);
    u.search = '';
    let out = u.href.replace(root, '');
    for (let i = 0; i < 2; i++) {
      try {
        out = decodeURI(out);
      } catch {
        break;
      }
    }
    return out;
  } catch {
    return null;
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function loadNcxToc(book: any): Promise<NavEntry[] | null> {
  const ncxPath: unknown = book?.resources?.ncxPath;
  if (typeof ncxPath !== 'string' || !ncxPath || typeof book.loadText !== 'function') return null;
  try {
    const text = await book.loadText(ncxPath);
    if (typeof text !== 'string' || !text) return null;
    const doc = new DOMParser().parseFromString(text, 'application/xml');
    if (doc.getElementsByTagName('parsererror').length) return null;
    const navMap = Array.from(doc.getElementsByTagName('*')).find((el) => el.localName === 'navMap');
    if (!navMap) return null;
    const parse = (parent: Element): NavEntry[] =>
      Array.from(parent.children)
        .filter((el) => el.localName === 'navPoint')
        .map((el) => {
          const labelEl = Array.from(el.children).find((c) => c.localName === 'navLabel');
          const contentEl = Array.from(el.children).find((c) => c.localName === 'content');
          const src = contentEl?.getAttribute('src') || '';
          const kids = parse(el);
          return {
            label: (labelEl?.textContent || '').replace(/\s+/g, ' ').trim(),
            href: src ? resolveBookPath(src, ncxPath) : null,
            subitems: kids.length ? kids : null,
          };
        });
    const toc = parse(navMap);
    return toc.length ? toc : null;
  } catch {
    return null;
  }
}

/** Labels of the EPUB 3 nav TOC, in the same (pre-order) order foliate flattens it. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function loadNavTocLabels(book: any): Promise<string[] | null> {
  const navPath: unknown = book?.resources?.navPath;
  if (typeof navPath !== 'string' || !navPath || typeof book.loadText !== 'function') return null;
  try {
    const text = await book.loadText(navPath);
    if (typeof text !== 'string' || !text) return null;
    let doc = new DOMParser().parseFromString(text, 'application/xhtml+xml');
    if (doc.getElementsByTagName('parsererror').length) doc = new DOMParser().parseFromString(text, 'text/html');
    const navs = Array.from(doc.getElementsByTagName('*')).filter((el) => el.localName === 'nav');
    const nav =
      navs.find((n) =>
        (n.getAttributeNS('http://www.idpf.org/2007/ops', 'type') || n.getAttribute('epub:type') || '').split(/\s+/).includes('toc'),
      ) || null;
    if (!nav) return null;
    const out: string[] = [];
    const walk = (ol: Element) => {
      for (const li of Array.from(ol.children).filter((c) => c.localName === 'li')) {
        const clone = li.cloneNode(true) as Element;
        Array.from(clone.children)
          .filter((c) => c.localName === 'ol' || c.localName === 'ul')
          .forEach((c) => c.remove());
        out.push((clone.textContent || '').replace(/\s+/g, ' ').trim());
        const sub = Array.from(li.children).find((c) => c.localName === 'ol');
        if (sub) walk(sub);
      }
    };
    const top = Array.from(nav.children).find((c) => c.localName === 'ol');
    if (top) walk(top);
    return out.length ? out : null;
  } catch {
    return null;
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function repairNavigation(book: any): Promise<any> {
  if (!book || typeof book !== 'object') return book;
  try {
    // Landmarks: foliate calls landmark.type.includes(...) when a book opens.
    if (Array.isArray(book.landmarks)) {
      book.landmarks = book.landmarks
        .filter((m: NavEntry) => m && typeof m === 'object' && hasHref(m))
        .map((m: NavEntry) => ({
          ...m,
          type: Array.isArray(m.type)
            ? m.type.filter((t: unknown) => typeof t === 'string')
            : typeof m.type === 'string'
              ? m.type.split(/\s+/).filter(Boolean)
              : [],
        }));
    } else if (book.landmarks != null) {
      book.landmarks = [];
    }

    // Table of contents
    if (Array.isArray(book.toc)) {
      const flat = flatNav(book.toc);
      const missing = flat.filter((it) => !hasHref(it)).length;
      if (missing) {
        // foliate reads the label from the <a>, so a link-less entry also lost its text
        const navLabels = await loadNavTocLabels(book);
        if (navLabels && navLabels.length === flat.length) {
          flat.forEach((it, i) => {
            if (!(typeof it.label === 'string' && it.label.trim()) && navLabels[i]) it.label = navLabels[i];
          });
        }
        const ncx = await loadNcxToc(book);
        const ncxFlat = flatNav(ncx);
        if (ncx && ncxFlat.length === flat.length) {
          // same entries in the same order (translated labels, original links)
          flat.forEach((it, i) => {
            if (!hasHref(it) && hasHref(ncxFlat[i])) it.href = ncxFlat[i].href;
            if (!(typeof it.label === 'string' && it.label.trim())) it.label = ncxFlat[i].label;
          });
        } else if (ncx && missing === flat.length) {
          book.toc = ncx;
        }
      }
      book.toc = pruneNav(book.toc);
    } else if (book.toc != null) {
      book.toc = [];
    }

    if (Array.isArray(book.pageList)) book.pageList = pruneNav(book.pageList);
  } catch (err) {
    console.warn('[books] navigation repair skipped', err);
  }
  return book;
}

// ---------------------------------------------------------------------------
// Book pages are same-origin blob: iframes. A book must never run code inside P2P, so every
// chapter is cleaned before it is shown: <script>, on* handlers, javascript: links and nested
// frames/objects are removed. Pure HTML + CSS + images keep working exactly as before.
// ---------------------------------------------------------------------------
const HTML_TYPES = /^(application\/xhtml\+xml|text\/html|image\/svg\+xml)/i;

const UNSAFE_ATTR_RE = /\bon[a-z]+\s*=|(?:javascript|vbscript)\s*:/i;

function cleanMarkup(text: string, type: string): string {
  const mime = (type.split(';')[0] || 'text/html') as DOMParserSupportedType;
  let doc = new DOMParser().parseFromString(text, mime);
  if (doc.querySelector('parsererror')) doc = new DOMParser().parseFromString(text, 'text/html');
  // Elements are neutralised in place (never removed) so CFI positions stay identical to the
  // original chapter — search results, highlights and synced positions keep pointing right.
  doc.querySelectorAll('script').forEach((el) => {
    el.setAttribute('type', 'application/x-p2p-blocked');
    el.removeAttribute('src');
    el.textContent = '';
  });
  doc.querySelectorAll('iframe, frame, frameset, object, embed, applet, base, meta[http-equiv]').forEach((el) => {
    const span = doc.createElementNS(el.namespaceURI || 'http://www.w3.org/1999/xhtml', 'span');
    el.replaceWith(span);
  });
  if (UNSAFE_ATTR_RE.test(text)) {
    doc.querySelectorAll('*').forEach((el) => {
      for (const attr of Array.from(el.attributes)) {
        const name = attr.name.toLowerCase();
        if (name.startsWith('on')) el.removeAttribute(attr.name);
        else if (/(^|:)(href|src|action|formaction|xlink:href)$/.test(name) && /^\s*(javascript|vbscript):/i.test(attr.value)) {
          el.removeAttribute(attr.name);
        }
      }
    });
  }
  doc.querySelectorAll('form, input, button, textarea, select').forEach((el) => el.setAttribute('disabled', ''));
  if (doc.documentElement && mime === 'text/html' && doc.doctype) {
    return `<!DOCTYPE html>${doc.documentElement.outerHTML}`;
  }
  return new XMLSerializer().serializeToString(doc);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function sanitizeSections(book: any): any {
  if (!book || !Array.isArray(book.sections)) return book;
  for (const section of book.sections) {
    if (typeof section?.load !== 'function') continue;
    const origLoad = section.load.bind(section);
    const origUnload = typeof section.unload === 'function' ? section.unload.bind(section) : null;
    let cached: Promise<unknown> | null = null;
    let cleanUrl: string | null = null;
    section.load = () => {
      if (cached) return cached;
      cached = (async () => {
        const src = await origLoad();
        if (typeof src !== 'string' || !src.startsWith('blob:')) return src;
        try {
          const blob = await (await fetch(src)).blob();
          if (!HTML_TYPES.test(blob.type)) return src;
          const cleaned = cleanMarkup(await blob.text(), blob.type);
          cleanUrl = URL.createObjectURL(new Blob([cleaned], { type: blob.type }));
          return cleanUrl;
        } catch {
          return src;
        }
      })();
      return cached;
    };
    section.unload = () => {
      if (cleanUrl) URL.revokeObjectURL(cleanUrl);
      cleanUrl = null;
      cached = null;
      return origUnload?.();
    };
  }
  return book;
}

const langText = (x: unknown): string => {
  if (!x) return '';
  if (typeof x === 'string') return x;
  if (Array.isArray(x)) return x.map(langText).filter(Boolean).join(', ');
  if (typeof x === 'object') {
    const o = x as Record<string, unknown>;
    if ('name' in o) return langText(o.name);
    const first = Object.values(o)[0];
    return typeof first === 'string' ? first : '';
  }
  return '';
};

/** Full details for the admin Store form (title, author, description, publisher, cover ...). */
export async function readBookDetails(file: File): Promise<{
  format: BookFormat | null;
  title: string;
  subtitle: string;
  author: string;
  description: string;
  publisher: string;
  language: string;
  published: string;
  subjects: string[];
  series: string;
  seriesNo: number | null;
  pages: number;
  cover: Blob | null;
}> {
  const empty = {
    format: null as BookFormat | null,
    title: stripExt(file.name),
    subtitle: '',
    author: '',
    description: '',
    publisher: '',
    language: '',
    published: '',
    subjects: [] as string[],
    series: '',
    seriesNo: null as number | null,
    pages: 0,
    cover: null as Blob | null,
  };
  const format = await detectFormat(file).catch(() => null);
  if (!format) return empty;
  empty.format = format;
  try {
    const book = await openBookObject(file, format, file.name);
    const m = (book?.metadata || {}) as Record<string, unknown>;
    const htmlToText = (html: string) => {
      try {
        const doc = new DOMParser().parseFromString(`<div>${html}</div>`, 'text/html');
        doc.querySelectorAll('br').forEach((b) => b.replaceWith('\n'));
        doc.querySelectorAll('p,div,li').forEach((b) => b.append('\n'));
        return (doc.body.textContent || '').replace(/[ \t]+/g, ' ').replace(/\n\s*\n\s*/g, '\n\n').trim();
      } catch {
        return html.replace(/<[^>]+>/g, ' ').trim();
      }
    };
    const lang = Array.isArray(m.language) ? langText(m.language[0]) : langText(m.language);
    const subjects = (Array.isArray(m.subject) ? m.subject : m.subject ? [m.subject] : [])
      .map((x) => langText(x).trim())
      .filter((x) => x && x.length <= 60)
      .slice(0, 8);
    const coll = (m.belongsTo as Record<string, unknown> | undefined)?.series ?? (m.belongsTo as Record<string, unknown> | undefined)?.collection;
    const series0 = (Array.isArray(coll) ? coll[0] : coll) as Record<string, unknown> | string | undefined;
    const seriesName = typeof series0 === 'string' ? series0 : langText(series0?.name);
    const seriesPos = typeof series0 === 'object' && series0 ? Number(series0.position) : NaN;
    let pages = 0;
    if (format === 'pdf') pages = Number(book?.sections?.length) || 0;
    let cover: Blob | null = null;
    try {
      const raw = (await book?.getCover?.()) as Blob | null;
      cover = raw && raw.size ? raw : null;
    } catch {
      cover = null;
    }
    try {
      book?.destroy?.();
    } catch {
      // ignore
    }
    const published = langText(m.published).slice(0, 10);
    return {
      format,
      title: (langText(m.title).trim() || empty.title).slice(0, 300),
      subtitle: langText(m.subtitle).trim().slice(0, 300),
      author: langText(m.author).trim().slice(0, 200),
      description: htmlToText(langText(m.description)).slice(0, 8000),
      publisher: langText(m.publisher).trim().slice(0, 160),
      language: lang.trim().slice(0, 40),
      published,
      subjects,
      series: seriesName.trim().slice(0, 200),
      seriesNo: Number.isFinite(seriesPos) && seriesPos > 0 ? seriesPos : null,
      pages,
      cover,
    };
  } catch {
    return empty;
  }
}

export async function shrinkCover(blob: Blob | null | undefined): Promise<Blob | null> {
  if (!blob || !blob.size) return null;
  try {
    // createImageBitmap is missing or picky on older iPhones → fall back to an <img>.
    let src: ImageBitmap | HTMLImageElement;
    let sw: number;
    let sh: number;
    let bmp: ImageBitmap | null = null;
    try {
      if (typeof createImageBitmap !== 'function') throw new Error('no createImageBitmap');
      bmp = await createImageBitmap(blob);
      src = bmp;
      sw = bmp.width;
      sh = bmp.height;
    } catch {
      const url = URL.createObjectURL(blob);
      try {
        const img = new Image();
        img.decoding = 'async';
        await new Promise<void>((resolve, reject) => {
          img.onload = () => resolve();
          img.onerror = () => reject(new Error('cover image failed'));
          img.src = url;
        });
        src = img;
        sw = img.naturalWidth;
        sh = img.naturalHeight;
      } finally {
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
    }
    if (!sw || !sh) return null;
    const w = Math.min(360, sw);
    const h = Math.round((sh / sw) * w);
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    canvas.getContext('2d')!.drawImage(src, 0, 0, w, h);
    bmp?.close?.();
    return await new Promise<Blob | null>((r) => canvas.toBlob((b) => r(b), 'image/jpeg', 0.82));
  } catch {
    return null;
  }
}

export async function readBookInfo(
  file: Blob,
  format: BookFormat,
  fileName: string
): Promise<{ title: string; author: string; cover: Blob | null; lang?: string; langs?: string[] }> {
  const fallback = stripExt(fileName);
  try {
    const book = await openBookObject(file, format, fileName);
    const title = langText(book?.metadata?.title).trim() || fallback;
    const author = langText(book?.metadata?.author).trim();
    let cover: Blob | null = null;
    try {
      cover = await shrinkCover(await book?.getCover?.());
    } catch {
      cover = null;
    }
    // language → automatic reading font (so the font can be saved for offline use right away)
    let lang = '';
    let langs: string[] = [];
    if (book?.rendition?.layout !== 'pre-paginated') {
      try {
        lang = await Promise.race([
          detectBookLanguage(book),
          new Promise<string>((r) => setTimeout(() => r(''), 3000)),
        ]);
        langs = bookOtherLanguages(book);
      } catch {
        lang = '';
      }
    }
    try {
      book?.destroy?.();
    } catch {
      // ignore
    }
    return { title: title.slice(0, 200), author: author.slice(0, 160), cover, lang, langs };
  } catch {
    return { title: fallback, author: '', cover: null };
  }
}
