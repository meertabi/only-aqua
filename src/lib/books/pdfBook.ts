/**
 * P2P Books — PDF support for the foliate-js fixed-layout renderer, using pdf.js.
 * Adapted from foliate-js/pdf.js (MIT, John Factotum). Pages are rendered on demand at the
 * current zoom (canvas + selectable text layer), straight from the file on the device.
 */
// The pdf.js "legacy" build is used on purpose: the modern build needs very new browsers
// (Promise.try, Math.sumPrecise, Map.getOrInsert …) and fails on older iPhones / iPads.
// The worker is bundled by Vite (`?worker&url`), so it is transpiled for older Safari too.
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.mjs?worker&url';

pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl;

// Minimal text-layer CSS (from pdf.js web/pdf_viewer.css) so text can be selected & highlighted.
const TEXT_LAYER_CSS = `
.textLayer{position:absolute;text-align:initial;inset:0;overflow:clip;opacity:1;line-height:1;
  -webkit-text-size-adjust:none;text-size-adjust:none;forced-color-adjust:none;transform-origin:0 0;z-index:0;
  --min-font-size:1;--text-scale-factor:calc(var(--total-scale-factor) * var(--min-font-size));
  --min-font-size-inv:calc(1 / var(--min-font-size));}
.textLayer :is(span,br){color:transparent;position:absolute;white-space:pre;cursor:text;transform-origin:0% 0%;
  -webkit-user-select:text;user-select:text;}
.textLayer > :not(.markedContent), .textLayer .markedContent span:not(.markedContent){z-index:1;--font-height:0;
  font-size:calc(var(--text-scale-factor) * var(--font-height));--scale-x:1;--rotate:0deg;
  transform:rotate(var(--rotate)) scaleX(var(--scale-x)) scale(var(--min-font-size-inv));}
.textLayer .markedContent{display:contents;}
.textLayer ::selection{background:rgba(0,122,255,.28);color:transparent;}
.textLayer .endOfContent{display:block;position:absolute;inset:100% 0 0;z-index:0;cursor:default;user-select:none;}
.textLayer.selecting .endOfContent{top:0;}
`;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type PdfPage = any;

async function render(page: PdfPage, doc: Document, zoom: number) {
  if (!doc?.documentElement) return; // book was closed while this page was rendering
  const dpr = window.devicePixelRatio || 1;
  const scale = zoom * dpr;
  doc.documentElement.style.transform = `scale(${1 / dpr})`;
  doc.documentElement.style.transformOrigin = 'top left';
  doc.documentElement.style.setProperty('--scale-factor', String(scale));
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.height = viewport.height;
  canvas.width = viewport.width;
  await page.render({ canvas, canvasContext: canvas.getContext('2d'), viewport }).promise;
  doc.querySelector('#canvas')?.replaceChildren(doc.adoptNode(canvas));
  const container = doc.querySelector('.textLayer') as HTMLElement | null;
  if (!container) return;
  container.replaceChildren();
  const textLayer = new pdfjsLib.TextLayer({
    textContentSource: page.streamTextContent(),
    container,
    viewport,
  });
  await textLayer.render();
  const end = doc.createElement('div');
  end.className = 'endOfContent';
  container.append(end);
  container.onpointerdown = () => container.classList.add('selecting');
  container.onpointerup = () => container.classList.remove('selecting');
}

async function renderPage(page: PdfPage, asImage: true): Promise<Blob | null>;
async function renderPage(page: PdfPage, asImage?: false): Promise<{ src: string; onZoom: (o: { doc: Document; scale: number }) => Promise<void> }>;
async function renderPage(page: PdfPage, asImage = false) {
  const viewport = page.getViewport({ scale: 1 });
  if (asImage) {
    const canvas = document.createElement('canvas');
    const s = Math.min(1.5, 480 / viewport.width);
    const vp = page.getViewport({ scale: s });
    canvas.height = vp.height;
    canvas.width = vp.width;
    await page.render({ canvas, canvasContext: canvas.getContext('2d'), viewport: vp }).promise;
    return new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.85));
  }
  const src = URL.createObjectURL(
    new Blob(
      [
        `<!DOCTYPE html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=${viewport.width}, height=${viewport.height}">
<style>html,body{margin:0;padding:0;background:#fff}
:root{--user-unit:1;--total-scale-factor:calc(var(--scale-factor) * var(--user-unit));--scale-round-x:1px;--scale-round-y:1px}
${TEXT_LAYER_CSS}</style>
<div id="canvas"></div><div class="textLayer"></div>`,
      ],
      { type: 'text/html' }
    )
  );
  const onZoom = ({ doc, scale }: { doc: Document; scale: number }) => render(page, doc, scale);
  return { src, onZoom };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const makeTOCItem = (item: any): any => ({
  label: item.title,
  href: JSON.stringify(item.dest),
  subitems: item.items?.length ? item.items.map(makeTOCItem) : null,
});

export async function makePdfBook(file: Blob) {
  const transport = new pdfjsLib.PDFDataRangeTransport(file.size, new Uint8Array(0));
  transport.requestDataRange = (begin: number, end: number) => {
    void file
      .slice(begin, end)
      .arrayBuffer()
      .then((chunk) => transport.onDataRange(begin, new Uint8Array(chunk)));
  };
  const task = pdfjsLib.getDocument({ range: transport, useSystemFonts: true });
  const pdf = await task.promise;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const book: any = { rendition: { layout: 'pre-paginated' }, dir: 'ltr' };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const meta: any = (await pdf.getMetadata().catch(() => null)) || {};
  const info = meta.info || {};
  const md = meta.metadata;
  book.metadata = {
    title: md?.get?.('dc:title') ?? info.Title,
    author: md?.get?.('dc:creator') ?? info.Author,
    language: md?.get?.('dc:language'),
  };
  const outline = await pdf.getOutline().catch(() => null);
  book.toc = outline?.map(makeTOCItem) ?? [];
  const cache = new Map<number, unknown>();
  book.sections = Array.from({ length: pdf.numPages }).map((_, i) => ({
    id: i,
    size: 1000,
    load: async () => {
      const cached = cache.get(i);
      if (cached) return cached;
      const res = await renderPage(await pdf.getPage(i + 1));
      cache.set(i, res);
      return res;
    },
  }));
  book.isExternal = (uri: string) => /^\w+:/i.test(uri);
  const destIndex = async (href: string) => {
    const parsed = JSON.parse(href);
    const dest = typeof parsed === 'string' ? await pdf.getDestination(parsed) : parsed;
    return pdf.getPageIndex(dest[0]);
  };
  book.resolveHref = async (href: string) => ({ index: await destIndex(href) });
  book.splitTOCHref = async (href: string) => [await destIndex(href), null];
  book.getTOCFragment = (doc: Document) => doc.documentElement;
  book.getCover = async () => renderPage(await pdf.getPage(1), true);
  book.destroy = () => void task.destroy();
  return book;
}
