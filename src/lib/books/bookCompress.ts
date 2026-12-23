/**
 * R49 — Book Store: make admin uploads small (target 2–5 MB) without a visible quality change.
 *
 * Runs in the admin's browser before the upload, so B2 storage, the upload and every user's download
 * all get the small file. What it does, in order, stopping as soon as the book is ≤ the target:
 *   1. Lossless repack: EPUB / CBZ are re-zipped with maximum deflate (mimetype first, stored, as the
 *      EPUB spec requires); PDF is re-saved with object streams. Text, fonts, layout are not touched.
 *   2. Images only: pictures that are bigger than a phone / tablet screen are resized (EPUB 1600 px,
 *      comics 2000 px, PDF pages 2000 px on the long edge) and re-encoded at high quality (q 0.85) as
 *      WebP when the admin's browser can write it (same look, ~30% smaller), otherwise JPEG (transparent
 *      images then stay PNG). PDFs always use JPEG (the only photo codec PDF has). Every image is always re-encoded from the ORIGINAL bytes (never twice)
 *      and an image is only replaced when the new one is clearly smaller.
 *   3. Only if still above the target: two slightly stronger steps (1400/0.80, 1200/0.74). We never go
 *      below that, so if a book is still large (e.g. a 600-page scanned PDF) it keeps the smallest size
 *      that still looks the same, and the admin is told so.
 * MOBI / AZW3 / TXT are left unchanged (proprietary / already plain text).
 */
import type { BookFormat } from './bookStore.ts';
import type { PDFRef as PDFRefT, PDFRawStream as PDFRawStreamT, PDFNumber as PDFNumberT } from 'pdf-lib';

export const COMPRESS_TARGET_BYTES = 5 * 1024 * 1024;
const MIN_IMAGE_BYTES = 48 * 1024;

export interface CompressProgress {
  pct: number;
  label: string;
}

export interface CompressResult {
  file: File;
  before: number;
  after: number;
  images: number; // images re-encoded in the chosen result
  reachedTarget: boolean;
  note: string;
}

type Level = { edge: number; q: number };
const LEVELS: Record<'epub' | 'cbz' | 'pdf' | 'fb2', Level[]> = {
  epub: [{ edge: 1600, q: 0.85 }, { edge: 1300, q: 0.8 }, { edge: 1100, q: 0.75 }],
  fb2: [{ edge: 1600, q: 0.85 }, { edge: 1300, q: 0.8 }, { edge: 1100, q: 0.75 }],
  cbz: [{ edge: 2000, q: 0.86 }, { edge: 1800, q: 0.8 }, { edge: 1600, q: 0.75 }],
  pdf: [{ edge: 2000, q: 0.82 }, { edge: 1700, q: 0.77 }, { edge: 1500, q: 0.72 }],
};

/* --------------------------------------------------------------------------------------- images */

interface Recoded {
  bytes: Uint8Array;
  mime: 'image/jpeg' | 'image/png' | 'image/webp';
  width: number;
  height: number;
}

function makeCanvas(w: number, h: number): OffscreenCanvas | HTMLCanvasElement {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

async function canvasToBytes(c: OffscreenCanvas | HTMLCanvasElement, mime: string, q: number): Promise<Uint8Array | null> {
  let blob: Blob | null = null;
  if ('convertToBlob' in c) blob = await c.convertToBlob({ type: mime, quality: q });
  else blob = await new Promise<Blob | null>((res) => (c as HTMLCanvasElement).toBlob(res, mime, q));
  return blob ? new Uint8Array(await blob.arrayBuffer()) : null;
}

function hasAlpha(ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D, w: number, h: number): boolean {
  const data = ctx.getImageData(0, 0, w, h).data;
  // every pixel for small images, a dense grid for big ones
  const step = w * h > 1_500_000 ? 4 * 3 : 4;
  for (let i = 3; i < data.length; i += step) if (data[i] < 250) return true;
  return false;
}

let webpSupport: Promise<boolean> | null = null;
/** Chrome / Edge / Firefox can write WebP from a canvas (Safari writes PNG instead) - checked once. */
function canEncodeWebp(): Promise<boolean> {
  if (!webpSupport) {
    webpSupport = (async () => {
      try {
        const c = makeCanvas(2, 2);
        const g = c.getContext('2d') as OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null;
        if (!g) return false;
        g.fillStyle = '#888';
        g.fillRect(0, 0, 2, 2);
        const b = await canvasToBytes(c, 'image/webp', 0.8);
        return !!b && b.length > 12 && String.fromCharCode(b[8], b[9], b[10], b[11]) === 'WEBP';
      } catch {
        return false;
      }
    })();
  }
  return webpSupport;
}

/**
 * Re-encode one image. Returns null when the original should be kept.
 * WebP (when the browser can write it) keeps the same look at ~30% fewer bytes than JPEG; the reader
 * (Chrome / Android WebView / Safari 14+ / WebView2) shows WebP everywhere. PDFs always get JPEG.
 */
async function recodeImage(src: Uint8Array, mime: string, level: Level, opts: { forceRgbJpeg?: boolean; webp?: boolean } = {}): Promise<Recoded | null> {
  if (/gif|svg/i.test(mime)) return null;
  let bmp: ImageBitmap;
  try {
    bmp = await createImageBitmap(new Blob([src as BlobPart], { type: mime }));
  } catch {
    return null;
  }
  try {
    const scale = Math.min(1, level.edge / Math.max(bmp.width, bmp.height));
    const w = Math.max(1, Math.round(bmp.width * scale));
    const h = Math.max(1, Math.round(bmp.height * scale));
    const c = makeCanvas(w, h);
    const ctx = c.getContext('2d', { willReadFrequently: true } as CanvasRenderingContext2DSettings) as
      | OffscreenCanvasRenderingContext2D
      | CanvasRenderingContext2D
      | null;
    if (!ctx) return null;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    const mayHaveAlpha = !opts.forceRgbJpeg && /png|webp/i.test(mime);
    if (!mayHaveAlpha) {
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, w, h);
    }
    ctx.drawImage(bmp, 0, 0, w, h);
    const alpha = mayHaveAlpha && hasAlpha(ctx, w, h);
    const outMime: Recoded['mime'] = opts.webp && !opts.forceRgbJpeg ? 'image/webp' : alpha ? 'image/png' : 'image/jpeg';
    // a transparent PNG that is already screen sized gains nothing from a PNG re-encode
    if (outMime === 'image/png' && scale === 1) return null;
    const out = await canvasToBytes(c, outMime, level.q);
    if (!out) return null;
    if (out.length > src.length * 0.9) return null; // not worth it
    return { bytes: out, mime: outMime, width: w, height: h };
  } finally {
    bmp.close?.();
  }
}

function mimeFromName(name: string): string {
  const n = name.toLowerCase();
  if (/\.jpe?g$/.test(n)) return 'image/jpeg';
  if (n.endsWith('.png')) return 'image/png';
  if (n.endsWith('.webp')) return 'image/webp';
  if (n.endsWith('.gif')) return 'image/gif';
  return '';
}

const yieldUi = () => new Promise<void>((r) => setTimeout(r, 0));

/* ----------------------------------------------------------------------------------- EPUB / CBZ */

async function compressZipBook(
  file: File,
  kind: 'epub' | 'cbz',
  target: number,
  onProgress: (p: CompressProgress) => void,
  isCancelled: () => boolean
): Promise<CompressResult | null> {
  const { default: JSZip } = await import('jszip');
  const src = await JSZip.loadAsync(file);
  const names = Object.keys(src.files).filter((n) => !src.files[n].dir);
  const data = new Map<string, Uint8Array>();
  for (const n of names) data.set(n, await src.files[n].async('uint8array'));
  if (isCancelled()) return null;

  // EPUB: find the OPF so converted PNG -> JPEG get the right media-type in the manifest
  let opfPath = '';
  if (kind === 'epub') {
    const container = data.get('META-INF/container.xml');
    const m = container && new TextDecoder().decode(container).match(/full-path\s*=\s*"([^"]+)"/i);
    opfPath = m ? m[1] : names.find((n) => n.toLowerCase().endsWith('.opf')) || '';
  }

  const images = names.filter((n) => {
    const mime = mimeFromName(n);
    return mime && !/gif/.test(mime) && (data.get(n)?.length || 0) >= MIN_IMAGE_BYTES;
  });

  const build = async (replace: Map<string, Recoded>, step: string): Promise<Blob> => {
    const out = new JSZip();
    const renamed = new Map<string, string>();
    if (kind === 'epub') out.file('mimetype', 'application/epub+zip', { compression: 'STORE' });
    let opfXml: string | null = null;
    if (kind === 'epub' && opfPath && data.get(opfPath)) {
      opfXml = new TextDecoder().decode(data.get(opfPath)!);
      const opfDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : '';
      for (const [path, r] of replace) {
        if (r.mime === mimeFromName(path)) continue;
        // manifest href is relative to the OPF folder
        const rel = path.startsWith(opfDir) ? path.slice(opfDir.length) : path;
        const esc = rel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        opfXml = opfXml.replace(new RegExp(`(<item\\b[^>]*href\\s*=\\s*"(?:${esc}|${encodeURI(rel).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})"[^>]*>)`, 'i'), (tag) =>
          tag.replace(/media-type\s*=\s*"[^"]*"/i, `media-type="${r.mime}"`)
        );
      }
    }
    for (const n of names) {
      if (kind === 'epub' && n === 'mimetype') continue;
      const r = replace.get(n);
      let name = n;
      if (r && kind === 'cbz' && r.mime !== mimeFromName(n)) {
        // comics have no manifest: give the page the right extension (same base name keeps the order)
        name = n.replace(/\.[^./]+$/, r.mime === 'image/jpeg' ? '.jpg' : r.mime === 'image/webp' ? '.webp' : '.png');
        if (data.has(name)) name = n; // never collide with an existing page
        renamed.set(n, name);
      }
      const bytes = n === opfPath && opfXml != null ? new TextEncoder().encode(opfXml) : r ? r.bytes : data.get(n)!;
      // already-compressed images gain nothing from deflate - store them (faster to open, same size)
      const isImg = !!mimeFromName(name) && !/svg/.test(name);
      out.file(name, bytes, { compression: isImg ? 'STORE' : 'DEFLATE' });
    }
    return out.generateAsync(
      {
        type: 'blob',
        compression: 'DEFLATE',
        compressionOptions: { level: 9 },
        mimeType: kind === 'epub' ? 'application/epub+zip' : 'application/vnd.comicbook+zip',
      },
      (m) => onProgress({ pct: Math.min(99, Math.round(m.percent)), label: step })
    );
  };

  const before = file.size;
  let best: { blob: Blob; images: number } = { blob: await build(new Map(), 'Repacking'), images: 0 };
  if (best.blob.size <= target || images.length === 0 || isCancelled()) return finish(file, before, best, target, kind);

  const webp = await canEncodeWebp();
  for (const [li, level] of LEVELS[kind].entries()) {
    const replace = new Map<string, Recoded>();
    for (const [i, n] of images.entries()) {
      if (isCancelled()) return null;
      onProgress({ pct: Math.round((i / images.length) * 100), label: `Optimizing images (step ${li + 1}/3)` });
      const r = await recodeImage(data.get(n)!, mimeFromName(n), level, { webp });
      if (r) replace.set(n, r);
      if (i % 4 === 3) await yieldUi();
    }
    const blob = await build(replace, `Packing (step ${li + 1}/3)`);
    if (blob.size < best.blob.size) best = { blob, images: replace.size };
    if (best.blob.size <= target) break;
  }
  return finish(file, before, best, target, kind);
}

/* --------------------------------------------------------------------------------------- FB2 */

async function compressFb2(file: File, target: number, onProgress: (p: CompressProgress) => void, isCancelled: () => boolean): Promise<CompressResult | null> {
  const raw = new Uint8Array(await file.arrayBuffer());
  if (raw[0] === 0x50 && raw[1] === 0x4b) return null; // .fbz (zipped) - leave as is
  const head = new TextDecoder('ascii').decode(raw.slice(0, 200));
  const enc = (head.match(/encoding\s*=\s*["']([^"']+)["']/i)?.[1] || 'utf-8').toLowerCase();
  let xml: string;
  try {
    xml = new TextDecoder(enc).decode(raw);
  } catch {
    xml = new TextDecoder().decode(raw);
  }
  const re = /<binary\b([^>]*)>([\s\S]*?)<\/binary>/gi;
  const bins = [...xml.matchAll(re)];
  const before = file.size;
  const asUtf8 = (s: string) => new Blob([s.replace(/(<\?xml[^>]*encoding\s*=\s*["'])[^"']+(["'])/i, '$1utf-8$2')], { type: 'application/x-fictionbook+xml' });
  let best = { blob: asUtf8(xml), images: 0 };
  if (best.blob.size > before) best = { blob: file, images: 0 };
  if (best.blob.size <= target || !bins.length) return finish(file, before, best, target, 'fb2');
  const webp = await canEncodeWebp();
  for (const [li, level] of LEVELS.fb2.entries()) {
    let count = 0;
    let out = '';
    let last = 0;
    for (const [i, m] of bins.entries()) {
      if (isCancelled()) return null;
      onProgress({ pct: Math.round((i / bins.length) * 100), label: `Optimizing images (step ${li + 1}/3)` });
      const attrs = m[1];
      const mime = attrs.match(/content-type\s*=\s*["']([^"']+)["']/i)?.[1] || 'image/jpeg';
      const b64 = m[2].replace(/\s+/g, '');
      let replacement = m[0];
      if (b64.length * 0.75 >= MIN_IMAGE_BYTES) {
        try {
          const bytes = Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
          const r = await recodeImage(bytes, mime, level, { webp });
          if (r) {
            let s = '';
            for (let k = 0; k < r.bytes.length; k += 0x8000) s += String.fromCharCode(...r.bytes.subarray(k, k + 0x8000));
            const newAttrs = attrs.replace(/content-type\s*=\s*["'][^"']+["']/i, `content-type="${r.mime}"`);
            replacement = `<binary${newAttrs}>${btoa(s)}</binary>`;
            count++;
          }
        } catch {
          /* keep original */
        }
      }
      out += xml.slice(last, m.index) + replacement;
      last = (m.index || 0) + m[0].length;
      if (i % 4 === 3) await yieldUi();
    }
    out += xml.slice(last);
    const blob = asUtf8(out);
    if (blob.size < best.blob.size) best = { blob, images: count };
    if (best.blob.size <= target) break;
  }
  return finish(file, before, best, target, 'fb2');
}

/* --------------------------------------------------------------------------------------- PDF */

async function inflate(bytes: Uint8Array): Promise<Uint8Array> {
  const ds = new DecompressionStream('deflate');
  const buf = await new Response(new Blob([bytes as BlobPart]).stream().pipeThrough(ds)).arrayBuffer();
  return new Uint8Array(buf);
}

/** Raw 8-bit RGB / Gray pixels (FlateDecode, no predictor) -> a PNG blob the browser can decode. */
async function rawToBitmapBytes(px: Uint8Array, w: number, h: number, comps: 1 | 3): Promise<Uint8Array | null> {
  if (px.length < w * h * comps) return null;
  const c = makeCanvas(w, h);
  const ctx = c.getContext('2d') as OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null;
  if (!ctx) return null;
  const img = ctx.createImageData(w, h);
  const d = img.data;
  for (let i = 0, j = 0; i < w * h; i++, j += comps) {
    const o = i * 4;
    if (comps === 3) {
      d[o] = px[j];
      d[o + 1] = px[j + 1];
      d[o + 2] = px[j + 2];
    } else {
      d[o] = d[o + 1] = d[o + 2] = px[j];
    }
    d[o + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  // lossless intermediate; recodeImage decides the final JPEG
  return canvasToBytes(c, 'image/png', 1);
}

async function compressPdf(file: File, target: number, onProgress: (p: CompressProgress) => void, isCancelled: () => boolean): Promise<CompressResult | null> {
  if (file.size > 220 * 1024 * 1024) return null; // too big to rewrite safely inside a browser tab
  const lib = await import('pdf-lib');
  const { PDFDocument, PDFName, PDFRawStream, PDFNumber, PDFArray, PDFDict, PDFRef } = lib;
  onProgress({ pct: 2, label: 'Reading PDF' });
  const doc = await PDFDocument.load(await file.arrayBuffer(), { ignoreEncryption: false, updateMetadata: false, throwOnInvalidObject: false });
  const ctx = doc.context;
  const N = (s: string) => PDFName.of(s);

  // images used as masks must stay exactly as they are
  const maskRefs = new Set<string>();
  const all = ctx.enumerateIndirectObjects();
  for (const [, obj] of all) {
    const dict = obj instanceof PDFRawStream ? obj.dict : obj instanceof PDFDict ? obj : null;
    if (!dict) continue;
    for (const key of ['SMask', 'Mask']) {
      const v = dict.get(N(key));
      if (v instanceof PDFRef) maskRefs.add(v.toString());
    }
  }

  type Img = { ref: PDFRefT; stream: PDFRawStreamT; kind: 'dct' | 'flate'; comps: 1 | 3 };
  const imgs: Img[] = [];
  for (const [ref, obj] of all) {
    if (!(obj instanceof PDFRawStream)) continue;
    const d = obj.dict;
    if (d.get(N('Subtype')) !== N('Image') || maskRefs.has(ref.toString())) continue;
    if (d.get(N('ImageMask')) || d.get(N('Decode'))) continue;
    if (obj.contents.length < MIN_IMAGE_BYTES) continue;
    let filter = d.get(N('Filter'));
    if (filter instanceof PDFArray) filter = filter.size() === 1 ? filter.get(0) : undefined;
    const csRaw = d.get(N('ColorSpace'));
    const cs = csRaw instanceof PDFRef ? ctx.lookup(csRaw) : csRaw;
    let comps: 0 | 1 | 3 = 0;
    if (cs === N('DeviceRGB')) comps = 3;
    else if (cs === N('DeviceGray')) comps = 1;
    else if (cs instanceof PDFArray && cs.get(0) === N('ICCBased')) {
      const icc = ctx.lookup(cs.get(1));
      const n = icc instanceof PDFRawStream ? icc.dict.get(N('N')) : undefined;
      const nv = n instanceof PDFNumber ? n.asNumber() : 0;
      comps = nv === 3 ? 3 : nv === 1 ? 1 : 0;
    }
    if (!comps) continue; // CMYK / Indexed / Lab etc: keep
    const bpc = d.get(N('BitsPerComponent'));
    if (filter === N('DCTDecode')) imgs.push({ ref, stream: obj, kind: 'dct', comps });
    else if (filter === N('FlateDecode') && !d.get(N('DecodeParms')) && bpc instanceof PDFNumber && bpc.asNumber() === 8)
      imgs.push({ ref, stream: obj, kind: 'flate', comps });
  }

  const save = async (label: string) => {
    onProgress({ pct: 99, label });
    const bytes = await doc.save({ useObjectStreams: true, addDefaultPage: false, updateFieldAppearances: false, objectsPerTick: 300 });
    return new Blob([bytes as BlobPart], { type: 'application/pdf' });
  };

  const before = file.size;
  let best: { blob: Blob; images: number } = { blob: await save('Repacking PDF'), images: 0 };
  if (best.blob.size <= target || !imgs.length || isCancelled()) return finish(file, before, best, target, 'pdf');

  // decoded once, re-encoded per level from the original
  const sourceCache = new Map<string, { bytes: Uint8Array; mime: string } | null>();
  const sourceOf = async (im: Img) => {
    const key = im.ref.toString();
    if (sourceCache.has(key)) return sourceCache.get(key)!;
    let v: { bytes: Uint8Array; mime: string } | null = null;
    try {
      if (im.kind === 'dct') v = { bytes: im.stream.contents, mime: 'image/jpeg' };
      else {
        const w = (im.stream.dict.get(N('Width')) as PDFNumberT | undefined)?.asNumber?.() || 0;
        const h = (im.stream.dict.get(N('Height')) as PDFNumberT | undefined)?.asNumber?.() || 0;
        if (w && h && w * h <= 40_000_000) {
          const png = await rawToBitmapBytes(await inflate(im.stream.contents), w, h, im.comps);
          v = png ? { bytes: png, mime: 'image/png' } : null;
        }
      }
    } catch {
      v = null;
    }
    // only keep the small DCT originals around; the PNG intermediates are rebuilt on demand
    if (im.kind === 'dct') sourceCache.set(key, v);
    return v;
  };

  for (const [li, level] of LEVELS.pdf.entries()) {
    let count = 0;
    for (const [i, im] of imgs.entries()) {
      if (isCancelled()) return null;
      onProgress({ pct: Math.round((i / imgs.length) * 100), label: `Optimizing page images (step ${li + 1}/3)` });
      const srcImg = await sourceOf(im);
      const r = srcImg ? await recodeImage(srcImg.bytes, srcImg.mime, level, { forceRgbJpeg: true }) : null;
      const origLen = im.stream.contents.length;
      if (r && r.mime === 'image/jpeg' && r.bytes.length < origLen * 0.9) {
        const nd = im.stream.dict.clone(ctx);
        nd.set(N('Width'), PDFNumber.of(r.width));
        nd.set(N('Height'), PDFNumber.of(r.height));
        nd.set(N('ColorSpace'), N('DeviceRGB'));
        nd.set(N('BitsPerComponent'), PDFNumber.of(8));
        nd.set(N('Filter'), N('DCTDecode'));
        nd.delete(N('DecodeParms'));
        ctx.assign(im.ref, PDFRawStream.of(nd, r.bytes));
        count++;
      } else {
        ctx.assign(im.ref, im.stream); // keep the original for this level
      }
      if (i % 3 === 2) await yieldUi();
    }
    const blob = await save(`Saving PDF (step ${li + 1}/3)`);
    if (blob.size < best.blob.size) best = { blob, images: count };
    if (best.blob.size <= target) break;
  }
  return finish(file, before, best, target, 'pdf');
}

/* ------------------------------------------------------------------------------------ common */

function finish(original: File, before: number, best: { blob: Blob; images: number }, target: number, kind: string): CompressResult {
  // less than 3% saved: not worth changing the admin's file
  if (best.blob.size >= before * 0.97) {
    return {
      file: original,
      before,
      after: before,
      images: 0,
      reachedTarget: before <= target,
      note: before <= target ? 'Already small - uploaded as it is.' : 'This file is already as small as it can get without losing quality.',
    };
  }
  const file = new File([best.blob], original.name, { type: original.type || best.blob.type, lastModified: Date.now() });
  const reached = file.size <= target;
  const what = best.images ? `${best.images} image${best.images === 1 ? '' : 's'} resized for phone and tablet screens, text untouched` : 'repacked without any change to the content';
  return {
    file,
    before,
    after: file.size,
    images: best.images,
    reachedTarget: reached,
    note: reached
      ? `${what}.`
      : `${what}. This is the smallest size that still looks the same${kind === 'pdf' ? ' (scanned PDFs are mostly pictures)' : ''}.`,
  };
}

/**
 * Make a book smaller for the Store. Returns null when the format is not handled (MOBI, AZW3, TXT, .fbz),
 * when it was cancelled, or when something went wrong (the caller then simply uploads the original).
 */
export async function compressBook(
  file: File,
  format: BookFormat,
  onProgress: (p: CompressProgress) => void = () => {},
  isCancelled: () => boolean = () => false,
  target = COMPRESS_TARGET_BYTES
): Promise<CompressResult | null> {
  try {
    if (format === 'epub' || format === 'cbz') return await compressZipBook(file, format, target, onProgress, isCancelled);
    if (format === 'pdf') return await compressPdf(file, target, onProgress, isCancelled);
    if (format === 'fb2') return await compressFb2(file, target, onProgress, isCancelled);
    return null;
  } catch (err) {
    console.warn('[bookstore] compress failed, uploading the original', err);
    return null;
  }
}
