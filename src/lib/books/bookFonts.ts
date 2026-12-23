/**
 * P2P Books — loads the automatic per-language reading fonts into the book pages.
 *
 * Font files are fetched once and kept in Cache Storage ("p2p-books-fonts"), then handed to each
 * book page as FontFace objects built from the bytes. Nothing is fetched by the book pages
 * themselves, so the fonts keep working with no network at all (reading mode, offline, or when
 * the website is down) once they have been used one time.
 */
import { BOOK_FONTS, type BookFontFile, type BookFontId } from './bookFontFiles.ts';
import { fontPlanFor, tagBlockLanguages, type FontPlan } from './bookLang.ts';

const CACHE = 'p2p-books-fonts';
const bytes = new Map<string, Promise<ArrayBuffer | null>>();

function absolute(url: string): string {
  try {
    return new URL(url, window.location.href).href;
  } catch {
    return url;
  }
}

async function fetchBytes(url: string): Promise<ArrayBuffer | null> {
  const abs = absolute(url);
  let cache: Cache | null = null;
  try {
    cache = 'caches' in window ? await caches.open(CACHE) : null;
    const hit = await cache?.match(abs);
    if (hit) return await hit.arrayBuffer();
  } catch {
    cache = null;
  }
  try {
    const res = await fetch(abs, { credentials: 'same-origin' });
    if (!res.ok) return null;
    const type = res.headers.get('content-type') || '';
    if (type.includes('text/html')) return null; // SPA fallback page, not a font
    if (cache) await cache.put(abs, res.clone()).catch(() => undefined);
    return await res.arrayBuffer();
  } catch {
    return null;
  }
}

function fileBytes(url: string): Promise<ArrayBuffer | null> {
  let p = bytes.get(url);
  if (!p) {
    p = fetchBytes(url).then((b) => {
      if (!b) bytes.delete(url); // allow a retry later (e.g. when back online)
      return b;
    });
    bytes.set(url, p);
  }
  return p;
}

export function filesFor(plan: FontPlan): BookFontFile[] {
  if (!plan.font) return [];
  const def = BOOK_FONTS[plan.font];
  return def.files.filter((f) => !plan.subsets.length || plan.subsets.includes(f.subset));
}

/** Download (or read from the device cache) every file the plan needs. */
export async function preloadFontPlan(plan: FontPlan): Promise<boolean> {
  const files = filesFor(plan);
  if (!files.length) return true;
  const got = await Promise.all(files.map((f) => fileBytes(f.url)));
  return got.every(Boolean);
}

/** Keep the fonts of these books on the device (called in the background while online). */
export async function prefetchFonts(plans: FontPlan[]): Promise<void> {
  const seen = new Set<string>();
  for (const p of plans) {
    for (const f of filesFor(p)) {
      if (seen.has(f.url)) continue;
      seen.add(f.url);
      await fileBytes(f.url);
    }
  }
}

const docFonts = new WeakMap<Document, Set<string>>();

async function addFontFaces(doc: Document, plan: FontPlan): Promise<void> {
  if (!plan.font) return;
  const family = BOOK_FONTS[plan.font as BookFontId].family;
  const win = doc.defaultView as (Window & { FontFace?: typeof FontFace }) | null;
  const FF = win?.FontFace;
  if (!FF || !doc.fonts) return;
  let added = docFonts.get(doc);
  if (!added) {
    added = new Set();
    docFonts.set(doc, added);
  }
  await Promise.all(
    filesFor(plan).map(async (f) => {
      if (added!.has(f.url)) return;
      added!.add(f.url);
      const data = await fileBytes(f.url);
      if (!data) {
        added!.delete(f.url);
        return;
      }
      try {
        const face = new FF(family, data.slice(0), {
          weight: String(f.weight),
          style: 'normal',
          unicodeRange: f.range,
          display: 'swap',
        });
        doc.fonts.add(face);
        await face.load();
      } catch {
        added!.delete(f.url);
      }
    })
  );
}

const STYLE_ID = 'p2p-books-lang';
const TEXT_SEL = 'body, body *:not(pre):not(code):not(kbd):not(samp):not(tt):not(svg):not(svg *):not(math):not(math *)';

/** CSS for a plan. Uses variables set by the reader settings (see readerThemes.ts bookCss). */
export function planCss(plan: FontPlan): string {
  const rules: string[] = [];
  const family = plan.font ? `"${BOOK_FONTS[plan.font].family}"` : '';
  if (plan.kind === 'script') {
    const primary = family || plan.stack || '';
    if (primary) {
      // script font first (its unicode-range limits it to that script), then the Settings font
      // (or a book serif) for any Latin words, digits and punctuation in between.
      rules.push(`${TEXT_SEL} { font-family: ${primary}, var(--p2p-latin-font, ui-serif, Georgia, serif) !important; }`);
    }
  } else if (plan.kind === 'latin' && family) {
    // only while the Settings font is "Original": a chosen Settings font wins
    rules.push(`${TEXT_SEL} { font-family: var(--p2p-latin-font, ${family}, ui-serif, Georgia, serif) !important; }`);
  }
  if (plan.scale && plan.scale !== 1) rules.push(`body { font-size: ${plan.scale}rem !important; }`);
  if (plan.minLineHeight) {
    rules.push(
      `p, li, blockquote, dd, td, div, dt, figcaption { line-height: max(var(--p2p-lh, 1.5), ${plan.minLineHeight}) !important; }`
    );
  }
  return rules.join('\n');
}

/** Font family of a plan, as used first in a font-family list ("" = none). */
function primaryFamily(plan: FontPlan): string {
  if (plan.font) return `"${BOOK_FONTS[plan.font].family}"`;
  return plan.stack || '';
}

/**
 * Bilingual pages: CSS for the paragraphs tagged with another language (bookLang.ts
 * tagBlockLanguages → data-p2p-lang). Each one gets the font of its own language, so an
 * English + Urdu page shows English in the English font and Urdu in Nastaliq at the same time.
 * The downloaded script fonts only cover their own letters (unicode-range), so they are also
 * listed after the paragraph's font: an Urdu word inside an English paragraph is still Nastaliq.
 */
export function mixedCss(page: FontPlan, others: FontPlan[]): string {
  if (!others.length) return '';
  const scriptFaces = [page, ...others].filter((p) => p.kind === 'script' && p.font).map(primaryFamily);
  const rules: string[] = [];
  for (const p of others) {
    const sel = `[data-p2p-lang="${p.lang}"]`;
    const textSel = `${sel}, ${sel} *:not(pre):not(code):not(kbd):not(samp):not(tt):not(svg):not(svg *):not(math):not(math *)`;
    const own = primaryFamily(p);
    const extra = scriptFaces.filter((f) => f !== own);
    let latin = 'var(--p2p-latin-font, ui-serif, Georgia, serif)';
    if (p.kind === 'latin' && p.font) latin = `var(--p2p-latin-font, ${own}, ui-serif, Georgia, serif)`;
    const list = p.kind === 'script' && own ? [own, ...extra, latin] : [...extra, latin];
    rules.push(`${textSel} { font-family: ${list.join(', ')} !important; }`);
    // size and line height of its own script, not of the page's script
    const pageScale = page.scale && page.scale !== 1 ? page.scale : 1;
    const scale = (p.scale || 1) / pageScale;
    const decl: string[] = [];
    if (Math.abs(scale - 1) > 0.001) decl.push(`font-size: ${scale.toFixed(4)}em !important;`);
    if (p.minLineHeight) decl.push(`line-height: max(var(--p2p-lh, 1.5), ${p.minLineHeight}) !important;`);
    else if (page.minLineHeight) decl.push('line-height: var(--p2p-lh, 1.5) !important;');
    if (decl.length) rules.push(`${sel} { ${decl.join(' ')} }`);
  }
  return rules.join('\n');
}

/**
 * Apply a plan to one book page: language/direction attributes, FontFace objects and CSS.
 * Safe to call again (replaces the previous plan of that page).
 */
export function applyFontPlan(doc: Document, plan: FontPlan): Promise<void> {
  try {
    const root = doc.documentElement;
    // The book's metadata is often wrong (e.g. "en" on an Urdu book): the detected language wins.
    const declared = (root.getAttribute('lang') || '').toLowerCase().split('-')[0];
    if (plan.lang && declared !== plan.lang.split('-')[0]) root.setAttribute('lang', plan.lang);
    if (plan.rtl && root.getAttribute('dir') !== 'rtl' && !doc.body?.getAttribute('dir')) root.setAttribute('dir', 'rtl');
    // A left-to-right page must not be laid out right-to-left because the BOOK is marked with a
    // right-to-left language (the reader engine copies the book language onto every page). This is
    // the case of bilingual books (English original + Urdu translation): the page follows the
    // original, and the translation paragraphs get their own direction below (tagBlockLanguages).
    // Runs before the page is laid out, so page turning follows it too.
    else if (plan.lang && !plan.rtl && root.getAttribute('dir') === 'rtl') {
      const bodyDir = (doc.body?.getAttribute('dir') || '').toLowerCase();
      const bilingual = Boolean(doc.body?.querySelector('.p2p-bilingual-tr'));
      if (!bodyDir || bilingual) {
        root.setAttribute('dir', 'ltr');
        if (bilingual && bodyDir === 'rtl') doc.body!.setAttribute('dir', 'ltr');
      }
    }
    // bilingual page: paragraphs in another language get that language's font too
    let others: FontPlan[] = [];
    try {
      others = tagBlockLanguages(doc, plan.lang).map((l) => fontPlanFor(l));
    } catch {
      others = [];
    }
    extraPlans.set(doc, others);
    let style = doc.getElementById(STYLE_ID) as HTMLStyleElement | null;
    const css = [planCss(plan), mixedCss(plan, others)].filter(Boolean).join('\n');
    if (!css) {
      style?.remove();
    } else {
      if (!style) {
        style = doc.createElement('style');
        style.id = STYLE_ID;
      }
      style.textContent = css;
      // always last in <head>, after the reader settings styles
      (doc.head || root).append(style);
    }
  } catch {
    // never block a page because of fonts
  }
  const extra = extraPlans.get(doc) || [];
  return Promise.all([plan, ...extra].map((p) => addFontFaces(doc, p).catch(() => undefined))).then(() => undefined);
}

const extraPlans = new WeakMap<Document, FontPlan[]>();
