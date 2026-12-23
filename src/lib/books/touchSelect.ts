/**
 * R50: P2P Books' own text selection for iPhone / iPad.
 *
 * iOS Safari shows its own menu (Copy · Look Up · Translate · Share) on every text selection and a web
 * page can't hide it (-webkit-touch-callout: none does not hide the selection menu on current iOS).
 * It covered the highlight menu. So on iOS the book pages are made unselectable for the system and
 * the reader selects text itself, the same way Apple Books / Kindle work:
 *   - long-press a word → it is selected (blue), with two round handles to make the selection longer
 *     or shorter, and our highlight menu (colours, note, copy, share) — never the system menu;
 *   - keep the finger down after the long-press and move it → the selection grows word by word;
 *   - long-press an illustration → it opens full screen to zoom (Moon+ Reader style).
 * Everything works offline; nothing here touches the network.
 */

export function isIOSDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  if (/iPad|iPhone|iPod/.test(ua)) return true;
  // iPadOS 13+ says "Macintosh" but has touch
  return /Macintosh/.test(ua) && (navigator.maxTouchPoints || 0) > 1;
}

/** Detects the P2P Android APK WebView shell where native ActionMode/touchcancel breaks iframe selection. */
export function isAndroidWebView(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
  try {
    const w = window as { P2PNative?: { isNativeApp?: () => string }; P2PBooksShell?: unknown };
    if (w.P2PNative?.isNativeApp?.() === 'true') return true;
    if (w.P2PNative || w.P2PBooksShell) return true;
  } catch {
    // bridge unavailable
  }
  const ua = navigator.userAgent || '';
  return /Android/i.test(ua) && /;\s*wv\)/i.test(ua);
}

/** iOS or Android APK WebView, or forced on/off with localStorage p2p_books_touchsel = "1" / "0" */
export function wantsOwnTextSelection(): boolean {
  try {
    const f = localStorage.getItem('p2p_books_touchsel');
    if (f === '1') return true;
    if (f === '0') return false;
  } catch {
    // private mode
  }
  return isIOSDevice() || isAndroidWebView();
}

const STYLE_ID = 'p2p-own-selection';

/** CSS for a book page: no system selection / callout on iOS, no callout on pictures everywhere. */
export function injectSelectionCss(doc: Document, own: boolean): void {
  try {
    if (doc.getElementById(STYLE_ID)) return;
    const st = doc.createElement('style');
    st.id = STYLE_ID;
    st.textContent =
      'img, svg, image, canvas { -webkit-touch-callout: none !important; touch-action: manipulation; }' +
      (own
        ? 'html, body, body * { -webkit-user-select: none !important; user-select: none !important; -webkit-touch-callout: none !important; }'
        : '');
    (doc.head || doc.documentElement).appendChild(st);
  } catch {
    // the page is gone
  }
}

/** The picture under a point of a book page (img, svg <image>, inline svg drawing or canvas). */
export function pictureAt(target: EventTarget | null): Element | null {
  const el = target as Element | null;
  if (!el || typeof el.closest !== 'function') return null;
  const img = el.closest('img, image, canvas');
  if (img) return img;
  const svg = el.closest('svg');
  if (svg && (svg.querySelector('image') || svg.getBoundingClientRect().width > 60)) return svg.querySelector('image') || svg;
  return null;
}

/** A URL the main page can show for a picture of a book page (blob / data URL). */
export async function pictureUrl(el: Element): Promise<{ url: string; revoke: boolean } | null> {
  try {
    const tag = el.tagName.toLowerCase();
    if (tag === 'img') {
      const img = el as HTMLImageElement;
      const u = img.currentSrc || img.src;
      return u ? { url: u, revoke: false } : null;
    }
    if (tag === 'image') {
      const raw =
        (el as SVGImageElement).href?.baseVal || el.getAttribute('href') || el.getAttributeNS('http://www.w3.org/1999/xlink', 'href') || '';
      if (!raw) return null;
      const resolved = new URL(raw, el.ownerDocument.baseURI);
      if (
        resolved.protocol !== 'http:' &&
        resolved.protocol !== 'https:' &&
        resolved.protocol !== 'blob:' &&
        !(resolved.protocol === 'data:' && resolved.href.toLowerCase().startsWith('data:image/'))
      ) {
        return null;
      }
      return { url: resolved.href, revoke: false };
    }
    if (tag === 'canvas') {
      const blob = await new Promise<Blob | null>((r) => (el as HTMLCanvasElement).toBlob(r));
      return blob ? { url: URL.createObjectURL(blob), revoke: true } : null;
    }
    if (tag === 'svg') {
      const clone = el.cloneNode(true) as SVGSVGElement;
      const r = el.getBoundingClientRect();
      if (!clone.getAttribute('width')) clone.setAttribute('width', String(Math.round(r.width)));
      if (!clone.getAttribute('height')) clone.setAttribute('height', String(Math.round(r.height)));
      clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
      const text = new XMLSerializer().serializeToString(clone);
      return { url: URL.createObjectURL(new Blob([text], { type: 'image/svg+xml' })), revoke: true };
    }
  } catch {
    // unreadable picture
  }
  return null;
}

// ---------------------------------------------------------------------------
// Words under a point
// ---------------------------------------------------------------------------
type Seg = { node: Text; start: number; end: number };

const segCache = new WeakMap<Text, { text: string; segs: Array<[number, number]> }>();

function wordsOf(node: Text): Array<[number, number]> {
  const text = node.data;
  const c = segCache.get(node);
  if (c && c.text === text) return c.segs;
  const segs: Array<[number, number]> = [];
  const Seg = (Intl as unknown as { Segmenter?: new (l?: string, o?: { granularity: string }) => { segment(s: string): Iterable<{ index: number; segment: string; isWordLike?: boolean }> } }).Segmenter;
  if (Seg) {
    const lang = (node.parentElement?.closest('[lang]') as HTMLElement | null)?.lang || node.ownerDocument.documentElement.lang || undefined;
    let it: Iterable<{ index: number; segment: string; isWordLike?: boolean }>;
    try {
      it = new Seg(lang, { granularity: 'word' }).segment(text);
    } catch {
      it = new Seg(undefined, { granularity: 'word' }).segment(text);
    }
    for (const s of it) if (s.segment.trim()) segs.push([s.index, s.index + s.segment.length]);
  } else {
    const re = /\S+/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) segs.push([m.index, m.index + m[0].length]);
  }
  segCache.set(node, { text, segs });
  return segs;
}

function textNodesIn(root: Node): Text[] {
  const out: Text[] = [];
  const doc = root.ownerDocument || (root as Document);
  const w = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (n.nodeValue && n.nodeValue.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT),
  });
  for (let n = w.nextNode(); n && out.length < 4000; n = w.nextNode()) out.push(n as Text);
  return out;
}

const BLOCK = 'p, li, h1, h2, h3, h4, h5, h6, blockquote, dd, dt, td, th, figcaption, pre, div, section, article, aside, body';

/** Word nearest to (x, y) in iframe coordinates, or null. `near`: only within this distance. */
export function wordAt(doc: Document, x: number, y: number, near = 28): Seg | null {
  const probe = [0, -8, 8, -16, 16, -24, 24];
  let el: Element | null = null;
  for (const dy of probe) {
    const e = doc.elementFromPoint(x, y + dy);
    if (e && e !== doc.documentElement && e !== doc.body && (e.textContent || '').trim()) {
      el = e;
      break;
    }
  }
  if (!el) return null;
  const block = (el.closest(BLOCK) as Element | null) || el;
  let best: Seg | null = null;
  let bestD = Infinity;
  const range = doc.createRange();
  for (const node of textNodesIn(block)) {
    // skip text far away from the finger (big chapters keep this fast)
    range.selectNodeContents(node);
    const nb = range.getBoundingClientRect();
    if (x < nb.left - near - 40 || x > nb.right + near + 40 || y < nb.top - near - 40 || y > nb.bottom + near + 40) continue;
    for (const [s, e] of wordsOf(node)) {
      range.setStart(node, s);
      range.setEnd(node, e);
      for (const r of Array.from(range.getClientRects())) {
        if (!r.width && !r.height) continue;
        const dx = x < r.left ? r.left - x : x > r.right ? x - r.right : 0;
        const dyy = y < r.top ? r.top - y : y > r.bottom ? y - r.bottom : 0;
        const d = dx + dyy * 2.2; // the line under the finger beats a nearer word on another line
        if (d < bestD) {
          bestD = d;
          best = { node, start: s, end: e };
          if (d === 0) return best;
        }
      }
    }
  }
  return best && bestD <= near ? best : null;
}

export function segRange(doc: Document, a: Seg, b: Seg): Range {
  const r = doc.createRange();
  r.setStart(a.node, a.start);
  r.setEnd(b.node, b.end);
  if (r.collapsed) {
    // b is before a: swap
    r.setStart(b.node, b.start);
    r.setEnd(a.node, a.end);
  }
  return r;
}

export function compareSeg(a: Seg, b: Seg): number {
  if (a.node === b.node) return a.start - b.start;
  const pos = a.node.compareDocumentPosition(b.node);
  if (pos & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
  if (pos & Node.DOCUMENT_POSITION_PRECEDING) return 1;
  return 0;
}

export type { Seg };

// ---------------------------------------------------------------------------
// Long-press on a book page
// ---------------------------------------------------------------------------
export interface TouchSelectHooks {
  /** long-press on a word (final = finger lifted) */
  onSelect: (doc: Document, range: Range, anchor: Seg, focus: Seg, final: boolean) => void;
  /** long-press on a picture */
  onPicture: (doc: Document, el: Element) => void;
  /** a plain tap while our selection is showing (clears it instead of turning the page) */
  hasSelection: () => boolean;
  onClear: () => void;
}

const HOLD_MS = 450;
const SLOP = 10;

export function attachTouchSelect(doc: Document, hooks: TouchSelectHooks): () => void {
  const androidWv = isAndroidWebView();
  const holdMs = androidWv ? 380 : HOLD_MS;
  let timer = 0;
  let startTime = 0;
  let startX = 0;
  let startY = 0;
  let target: EventTarget | null = null;
  let active = false;
  let anchor: Seg | null = null;
  let focus: Seg | null = null;
  let swallowUntil = 0;
  // a tap that starts while our selection shows only clears it (never turns the page), even if the
  // selection is gone by the time the click arrives
  let clearOnClickUntil = 0;

  const cancel = () => {
    if (timer) window.clearTimeout(timer);
    timer = 0;
  };

  const reset = () => {
    cancel();
    active = false;
    anchor = null;
    focus = null;
  };

  const triggerHold = (finalizeNow: boolean) => {
    timer = 0;
    const pic = pictureAt(target);
    if (pic) {
      swallowUntil = Date.now() + 700;
      hooks.onPicture(doc, pic);
      return;
    }
    const w = wordAt(doc, startX, startY, androidWv ? 10 : 6);
    if (!w) return;
    anchor = w;
    focus = w;
    swallowUntil = Date.now() + 700;
    try {
      navigator.vibrate?.(10);
    } catch {
      // no vibration
    }
    if (finalizeNow) {
      active = false;
      hooks.onSelect(doc, segRange(doc, w, w), w, w, true);
    } else {
      active = true;
      hooks.onSelect(doc, segRange(doc, w, w), w, w, false);
    }
  };

  const onStart = (e: TouchEvent) => {
    cancel();
    active = false;
    swallowUntil = 0; // a new touch: the long-press's own click (if any) has already come
    if (hooks.hasSelection()) clearOnClickUntil = Date.now() + 900;
    if (e.touches.length !== 1) return;
    const t = e.touches[0];
    startTime = Date.now();
    startX = t.clientX;
    startY = t.clientY;
    target = e.target;
    timer = window.setTimeout(() => triggerHold(false), holdMs);
  };

  const onMove = (e: TouchEvent) => {
    const t = e.touches[0];
    if (!t) return;
    if (!active) {
      if (timer && (Math.abs(t.clientX - startX) > SLOP || Math.abs(t.clientY - startY) > SLOP)) cancel();
      return;
    }
    // finger still down after the long-press: grow the selection, and don't turn / scroll the page
    e.preventDefault();
    e.stopPropagation();
    const w = wordAt(doc, t.clientX, t.clientY);
    if (w && anchor && (w.node !== focus?.node || w.start !== focus?.start)) {
      focus = w;
      const first = compareSeg(anchor, w) <= 0 ? anchor : w;
      const last = first === anchor ? w : anchor;
      hooks.onSelect(doc, segRange(doc, first, last), first, last, false);
    }
  };

  const onEnd = (e: TouchEvent) => {
    cancel();
    if (!active) return;
    active = false;
    // (touchend still reaches foliate so the page snaps back if the finger drifted during the hold)
    void e;
    swallowUntil = Date.now() + 600;
    if (anchor && focus) {
      const first = compareSeg(anchor, focus) <= 0 ? anchor : focus;
      const last = first === anchor ? focus : anchor;
      hooks.onSelect(doc, segRange(doc, first, last), first, last, true);
    }
  };

  const onClick = (e: MouseEvent) => {
    if (Date.now() < swallowUntil) {
      e.preventDefault();
      e.stopImmediatePropagation();
      return;
    }
    if (hooks.hasSelection() || Date.now() < clearOnClickUntil) {
      clearOnClickUntil = 0;
      e.preventDefault();
      e.stopImmediatePropagation();
      hooks.onClear();
    }
  };

  const onCancel = () => {
    // Android WebView often intercepts a long-press with touchcancel right around 300–450ms.
    if (androidWv) {
      if (active && anchor && focus) {
        active = false;
        cancel();
        swallowUntil = Date.now() + 600;
        const first = compareSeg(anchor, focus) <= 0 ? anchor : focus;
        const last = first === anchor ? focus : anchor;
        hooks.onSelect(doc, segRange(doc, first, last), first, last, true);
        return;
      }
      if (timer && !active && Date.now() - startTime >= 300) {
        triggerHold(true);
        return;
      }
    }
    reset();
  };

  const onMenu = (e: Event) => e.preventDefault();

  doc.addEventListener('touchstart', onStart, { capture: true, passive: true });
  doc.addEventListener('touchmove', onMove, { capture: true, passive: false });
  doc.addEventListener('touchend', onEnd, { capture: true });
  doc.addEventListener('touchcancel', onCancel, { capture: true });
  doc.addEventListener('click', onClick, { capture: true });
  doc.addEventListener('contextmenu', onMenu, { capture: true });
  return () => {
    reset();
    doc.removeEventListener('touchstart', onStart, { capture: true });
    doc.removeEventListener('touchmove', onMove, { capture: true });
    doc.removeEventListener('touchend', onEnd, { capture: true });
    doc.removeEventListener('touchcancel', onCancel, { capture: true });
    doc.removeEventListener('click', onClick, { capture: true });
    doc.removeEventListener('contextmenu', onMenu, { capture: true });
  };
}
