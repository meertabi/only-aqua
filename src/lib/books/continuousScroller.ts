/**
 * P2P Books — continuous ("infinite") scrolling renderer, like Apple Books' Scrolling View.
 *
 * foliate-js's own paginator shows ONE chapter at a time in scrolled mode (scrolling stops at the
 * end of every chapter). This renderer stacks the chapters one after another in a single
 * scrolling column, so the whole book scrolls from the first page to the last:
 *
 *   - every chapter gets a placeholder with an estimated height, so the scrollbar covers the whole
 *     book from the start; real heights replace the estimates as chapters load,
 *   - only the chapters near the screen are loaded (a few iframes at a time) — big books stay fast,
 *   - the reading position is kept steady while chapters above load or resize (no jumps),
 *   - it implements the same renderer interface as foliate's paginator (open, goTo, prev, next,
 *     getContents, setStyles, load / relocate / create-overlayer events), so highlights, notes,
 *     search, bookmarks, links, progress and synced positions all work unchanged.
 *
 * It is used for reflowable books when "Scrolling View" is on (see openWithRenderer()).
 * Parts of the layout logic are adapted from foliate-js paginator.js (MIT, John Factotum).
 */
/* eslint-disable @typescript-eslint/no-explicit-any */

const TAG = 'p2p-scroller';
const CHAPTER_GAP = 36; // px between two chapters
const MAX_LOADED = 7;

const setImportant = (el: HTMLElement, styles: Record<string, string>) => {
  for (const [k, v] of Object.entries(styles)) el.style.setProperty(k, v, 'important');
};

// collapsed ranges have no client rects: widen them a little (same as foliate)
const uncollapse = (range: any): any => {
  if (!range?.collapsed) return range;
  const { endOffset, endContainer } = range;
  if (endContainer.nodeType === 1) {
    const node = endContainer.childNodes[endOffset];
    if (node?.nodeType === 1) return node;
    return endContainer;
  }
  if (endOffset + 1 < endContainer.length) range.setEnd(endContainer, endOffset + 1);
  else if (endOffset > 1) range.setStart(endContainer, endOffset - 1);
  else return endContainer.parentNode;
  return range;
};

const makeRange = (doc: Document, node: Node, start: number, end = start) => {
  const range = doc.createRange();
  range.setStart(node, start);
  range.setEnd(node, end);
  return range;
};

const bisectNode = (doc: Document, node: any, cb: (a: Range, b: Range) => number, start = 0, end = node.nodeValue.length): number => {
  if (end - start === 1) {
    const result = cb(makeRange(doc, node, start), makeRange(doc, node, end));
    return result < 0 ? start : end;
  }
  const mid = Math.floor(start + (end - start) / 2);
  const result = cb(makeRange(doc, node, start, mid), makeRange(doc, node, mid, end));
  return result < 0 ? bisectNode(doc, node, cb, start, mid) : result > 0 ? bisectNode(doc, node, cb, mid, end) : mid;
};

const rectOf = (target: Range | Element) => {
  let top = Infinity;
  let bottom = -Infinity;
  for (const r of Array.from(target.getClientRects())) {
    top = Math.min(top, r.top);
    bottom = Math.max(bottom, r.bottom);
  }
  return { top, bottom };
};

/** First and last visible text positions between y=start and y=end (document coordinates). */
function visibleRange(doc: Document, start: number, end: number): Range {
  const NF = (doc.defaultView as any)?.NodeFilter || NodeFilter;
  const acceptNode = (node: any) => {
    const name = node.localName?.toLowerCase();
    if (name === 'script' || name === 'style') return NF.FILTER_REJECT;
    if (node.nodeType === 1) {
      const { top, bottom } = node.getBoundingClientRect();
      if (bottom < start || top > end) return NF.FILTER_REJECT;
      if (top >= start && bottom <= end) return NF.FILTER_ACCEPT;
    } else {
      if (!node.nodeValue?.trim()) return NF.FILTER_SKIP;
      const range = doc.createRange();
      range.selectNodeContents(node);
      const { top, bottom } = range.getBoundingClientRect();
      if (bottom >= start && top <= end) return NF.FILTER_ACCEPT;
    }
    return NF.FILTER_SKIP;
  };
  const walker = doc.createTreeWalker(doc.body, NF.SHOW_ELEMENT | NF.SHOW_TEXT | NF.SHOW_CDATA_SECTION, { acceptNode });
  const nodes: Node[] = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    nodes.push(n);
    if (nodes.length > 4000) break;
  }
  const from: any = nodes[0] ?? doc.body;
  const to: any = nodes[nodes.length - 1] ?? from;
  const startOffset =
    from.nodeType === 1
      ? 0
      : bisectNode(doc, from, (a, b) => {
          const p = rectOf(a);
          const q = rectOf(b);
          if (p.bottom < start && q.top > start) return 0;
          return q.top > start ? -1 : 1;
        });
  const endOffset =
    to.nodeType === 1
      ? 0
      : bisectNode(doc, to, (a, b) => {
          const p = rectOf(a);
          const q = rectOf(b);
          if (p.bottom < end && q.top > end) return 0;
          return q.top > end ? -1 : 1;
        });
  const range = doc.createRange();
  range.setStart(from, startOffset);
  range.setEnd(to, endOffset);
  return range;
}

interface Slot {
  index: number;
  pos: number;
  top: number;
  el: HTMLDivElement;
  frame: HTMLIFrameElement | null;
  doc: Document | null;
  overlayer: any;
  /** content height of the chapter in px (0 = not measured yet) */
  measured: number;
  /** current slot height in px (estimate or measured + gap) */
  height: number;
  state: 'empty' | 'loading' | 'ready';
  loading: Promise<void> | null;
  ro: ResizeObserver | null;
  token: number;
}

export class ContinuousScroller extends HTMLElement {
  static observedAttributes = ['margin', 'gap', 'max-inline-size'];

  #root: ShadowRoot;
  #container: HTMLDivElement;
  #content: HTMLDivElement;
  #slots: Slot[] = [];
  #byIndex = new Map<number, Slot>();
  #activeSlots = new Set<Slot>();
  #styles: any = null;
  #styleMap = new WeakMap<Document, [HTMLStyleElement, HTMLStyleElement]>();
  #pxPerByte = 0.42;
  #lastAppliedPxPerByte = 0.42;
  #learned = 0;
  #learnTimer = 0;
  #paddingTop = 48;
  #raf = 0;
  #relocateTimer = 0;
  #navigating = 0;
  #destroyed = false;
  #lastWidth = 0;
  #resizeObs: ResizeObserver;
  #pending: Promise<void> = Promise.resolve();
  sections: any[] = [];
  bookDir = 'ltr';

  constructor() {
    super();
    this.#root = this.attachShadow({ mode: 'open' });
    this.#root.innerHTML = `<style>
      :host { display: block; position: relative; width: 100%; height: 100%; overflow: hidden; }
      #container {
        position: absolute; inset: 0; overflow-x: hidden; overflow-y: auto;
        overscroll-behavior: contain; -webkit-overflow-scrolling: touch; overflow-anchor: none;
        -ms-overflow-style: none;
        scrollbar-width: none;
      }
      #container::-webkit-scrollbar {
        display: none;
        width: 0;
        height: 0;
        background: transparent;
      }
      #content { position: relative; width: 100%; box-sizing: border-box; }
      .slot { position: relative; width: 100%; overflow: hidden; contain: layout paint; }
      .slot > iframe { display: block; width: 100%; border: 0; }
      .slot.is-loading::after {
        content: ''; position: absolute; left: 50%; top: 48px; width: 22px; height: 22px; margin-left: -11px;
        border-radius: 50%; border: 2px solid currentColor; border-right-color: transparent; opacity: .25;
        animation: p2p-spin .9s linear infinite;
      }
      @keyframes p2p-spin { to { transform: rotate(360deg); } }
    </style><div id="container" part="container"><div id="content"></div></div>`;
    this.#container = this.#root.getElementById('container') as HTMLDivElement;
    this.#content = this.#root.getElementById('content') as HTMLDivElement;
    this.#container.addEventListener('scroll', this.#onScroll, { passive: true });
    this.#resizeObs = new ResizeObserver(() => {
      const w = Math.round(this.#container.clientWidth);
      if (w && w !== this.#lastWidth) {
        this.#lastWidth = w;
        this.#relayoutAll();
      }
    });
    this.#resizeObs.observe(this.#container);
  }

  // ---------------------------------------------------------------------------
  // Paginator-compatible properties
  // ---------------------------------------------------------------------------
  get scrolled(): boolean {
    return true;
  }
  get page(): number {
    return 0;
  }
  get pages(): number {
    return 0;
  }
  get size(): number {
    return this.#container.clientHeight;
  }
  get start(): number {
    return this.#container.scrollTop;
  }
  get end(): number {
    return this.#container.scrollTop + this.#container.clientHeight;
  }
  get atStart(): boolean {
    return this.#container.scrollTop <= 1;
  }
  get atEnd(): boolean {
    const c = this.#container;
    return c.scrollTop + c.clientHeight >= c.scrollHeight - 2;
  }

  attributeChangedCallback(): void {
    if (!this.#slots.length) return;
    this.#relayoutAll();
  }

  // ---------------------------------------------------------------------------
  // Layout numbers (same meaning as the paginator attributes)
  // ---------------------------------------------------------------------------
  #layout() {
    const width = this.#container.clientWidth || this.clientWidth || window.innerWidth;
    const margin = parseFloat(this.getAttribute('margin') || '48') || 48;
    const g = (parseFloat(this.getAttribute('gap') || '6%') || 6) / 100;
    const gap = (-g / (g - 1)) * width;
    const columnWidth = parseFloat(this.getAttribute('max-inline-size') || '720') || 720;
    return { width, margin, gap, columnWidth, height: this.#container.clientHeight || window.innerHeight };
  }

  open(book: any): void {
    this.bookDir = book.dir;
    this.sections = book.sections || [];
    book.transformTarget?.addEventListener('data', ({ detail }: any) => {
      if (detail.type !== 'text/css') return;
      const w = innerWidth;
      const h = innerHeight;
      detail.data = Promise.resolve(detail.data).then((data: string) =>
        data
          .replace(/([{\s;])-epub-/gi, '$1')
          .replace(/(\d*\.?\d+)vw/gi, (_: string, d: string) => (parseFloat(d) * w) / 100 + 'px')
          .replace(/(\d*\.?\d+)vh/gi, (_: string, d: string) => (parseFloat(d) * h) / 100 + 'px')
      );
    });
    const linear = this.sections
      .map((s: any, index: number) => ({ s, index }))
      .filter(({ s }: any) => s && s.linear !== 'no');
    const list = linear.length ? linear : this.sections.map((s: any, index: number) => ({ s, index }));
    const { margin } = this.#layout();
    this.#paddingTop = margin;
    this.#content.style.paddingTop = `${margin}px`;
    this.#content.style.paddingBottom = `${margin * 2}px`;
    const frag = document.createDocumentFragment();
    let y = margin;
    for (let pos = 0; pos < list.length; pos += 1) {
      const { index } = list[pos];
      const el = document.createElement('div');
      el.className = 'slot is-empty';
      const slot: Slot = {
        index,
        pos,
        top: y,
        el,
        frame: null,
        doc: null,
        overlayer: null,
        measured: 0,
        height: 0,
        state: 'empty',
        loading: null,
        ro: null,
        token: 0,
      };
      slot.height = this.#estimate(slot);
      el.style.height = `${slot.height}px`;
      y += slot.height;
      frag.append(el);
      this.#slots.push(slot);
      this.#byIndex.set(index, slot);
    }
    this.#content.append(frag);
    this.#lastWidth = Math.round(this.#container.clientWidth);
  }

  #estimate(slot: Slot): number {
    const size = Number(this.sections[slot.index]?.size) || 6000;
    return Math.max(160, Math.round(size * this.#pxPerByte));
  }

  #recomputeTops(fromPos = 0): void {
    const slots = this.#slots;
    if (!slots.length) return;
    const start = Math.max(0, fromPos);
    let y = start === 0 ? this.#paddingTop : slots[start - 1].top + slots[start - 1].height;
    for (let i = start; i < slots.length; i += 1) {
      slots[i].top = y;
      y += slots[i].height;
    }
  }

  // ---------------------------------------------------------------------------
  // Position keeping
  // ---------------------------------------------------------------------------
  #slotAt(y: number): Slot | null {
    // binary search over cached slot tops (no forced layout reads)
    const slots = this.#slots;
    if (!slots.length) return null;
    let lo = 0;
    let hi = slots.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (slots[mid].top <= y) lo = mid;
      else hi = mid - 1;
    }
    return slots[lo];
  }

  #readingLine(): number {
    const { margin } = this.#layout();
    return this.#container.scrollTop + Math.min(margin, this.#container.clientHeight * 0.12);
  }

  /** Run a layout change while keeping the text at the top of the screen where it is. */
  #preserve(fn: () => void): void {
    const c = this.#container;
    const anchor = this.#slotAt(this.#readingLine());
    if (!anchor) {
      fn();
      return;
    }
    const before = anchor.top;
    const beforeH = anchor.height;
    const offset = c.scrollTop - before;
    fn();
    const after = anchor.top;
    let nextTop = after + offset;
    if (anchor.height !== beforeH && beforeH > 0 && offset > 0) nextTop = after + offset * (anchor.height / beforeH);
    if (Math.abs(nextTop - c.scrollTop) >= 1) c.scrollTop = nextTop;
  }

  #setSlotHeight(slot: Slot, h: number): boolean {
    const height = Math.max(40, Math.round(h));
    if (height === slot.height) return false;
    slot.height = height;
    slot.el.style.height = `${height}px`;
    return true;
  }

  // ---------------------------------------------------------------------------
  // Loading / unloading chapters
  // ---------------------------------------------------------------------------
  #onScroll = (): void => {
    if (!this.#raf) {
      this.#raf = requestAnimationFrame(() => {
        this.#raf = 0;
        this.#ensureWindow();
      });
    }
    if (this.#navigating) return;
    window.clearTimeout(this.#relocateTimer);
    this.#relocateTimer = window.setTimeout(() => this.#emitRelocate('scroll'), 160);
  };

  #ensureWindow(): void {
    if (this.#destroyed || !this.#slots.length) return;
    const c = this.#container;
    const vh = c.clientHeight || window.innerHeight;
    const top = c.scrollTop;
    const wantFrom = top - vh * 1.2;
    const wantTo = top + vh * 2.4;
    const first = this.#slotAt(Math.max(0, wantFrom));
    const startIdx = first ? first.pos : 0;
    for (let i = startIdx; i < this.#slots.length; i += 1) {
      const s = this.#slots[i];
      if (s.top > wantTo) break;
      if (s.state === 'empty') void this.#load(s);
    }
    // unload far away chapters (keep their measured height so nothing moves)
    if (this.#activeSlots.size > MAX_LOADED) {
      const far: { s: Slot; dist: number }[] = [];
      for (const s of this.#activeSlots) {
        if (s.state !== 'ready') continue;
        const dist = s.top > top ? s.top - (top + vh) : top - (s.top + s.height);
        if (dist > vh * 3) far.push({ s, dist });
      }
      far.sort((a, b) => b.dist - a.dist);
      for (const { s } of far.slice(0, this.#activeSlots.size - MAX_LOADED)) this.#unload(s);
    }
  }

  #unload(slot: Slot): void {
    slot.token += 1;
    slot.ro?.disconnect();
    slot.ro = null;
    slot.overlayer?.element?.remove?.();
    slot.overlayer = null;
    slot.frame?.remove();
    slot.frame = null;
    slot.doc = null;
    slot.state = 'empty';
    slot.loading = null;
    this.#activeSlots.delete(slot);
    slot.el.classList.remove('is-loading');
    slot.el.classList.add('is-empty');
    try {
      this.sections[slot.index]?.unload?.();
    } catch {
      // ignore
    }
  }

  #applyLayout(slot: Slot): void {
    const doc = slot.doc;
    if (!doc?.documentElement || !doc.body) return;
    const { gap, columnWidth, height, margin } = this.#layout();
    setImportant(doc.documentElement, {
      'box-sizing': 'border-box',
      padding: `0 ${gap}px`,
      'column-width': 'auto',
      height: 'auto',
      width: 'auto',
      overflow: 'hidden',
      'overflow-wrap': 'break-word',
    });
    setImportant(doc.body, {
      'max-width': `${columnWidth}px`,
      margin: 'auto',
      height: 'auto',
      'min-height': '0',
    });
    for (const el of Array.from(doc.body.querySelectorAll('img, svg, video')) as HTMLElement[]) {
      const cs = doc.defaultView?.getComputedStyle(el);
      setImportant(el, {
        'max-height': `${Math.max(200, height - margin * 2)}px`,
        'max-width': cs && cs.maxWidth !== 'none' && cs.maxWidth !== '0px' ? cs.maxWidth : '100%',
        'object-fit': 'contain',
        'box-sizing': 'border-box',
      });
    }
  }

  #measure(slot: Slot): void {
    const doc = slot.doc;
    if (!doc?.documentElement || !slot.frame) return;
    const h = Math.ceil(doc.documentElement.getBoundingClientRect().height);
    if (!h) return;
    const first = !slot.measured;
    slot.measured = h;
    this.#preserve(() => {
      slot.frame!.style.height = `${h}px`;
      if (slot.overlayer) slot.overlayer.element.style.height = `${h}px`;
      if (this.#setSlotHeight(slot, h + CHAPTER_GAP)) this.#recomputeTops(slot.pos + 1);
      if (first) this.#learn(slot, h);
    });
    slot.overlayer?.redraw?.();
  }

  /** Learn px-per-byte from real chapters and refresh estimates outside the current frame. */
  #learn(slot: Slot, h: number): void {
    if (this.#learned >= 6) return;
    const size = Number(this.sections[slot.index]?.size) || 0;
    if (size < 1500) return;
    const ratio = h / size;
    this.#learned += 1;
    const w = 1 / Math.min(this.#learned, 6);
    this.#pxPerByte = this.#learned === 1 ? ratio : this.#pxPerByte * (1 - w) + ratio * w;
    const drift = Math.abs(this.#pxPerByte - this.#lastAppliedPxPerByte) / Math.max(0.05, this.#lastAppliedPxPerByte);
    if (this.#learned > 1 && drift < 0.08) return;
    window.clearTimeout(this.#learnTimer);
    const applyLearned = () => {
      if (this.#destroyed) return;
      if (this.#navigating > 0 || this.#hasActiveSelection()) {
        this.#learnTimer = window.setTimeout(applyLearned, 250);
        return;
      }
      this.#lastAppliedPxPerByte = this.#pxPerByte;
      this.#preserve(() => {
        let changed = false;
        let firstPos = this.#slots.length;
        for (const s of this.#slots) {
          if (!s.measured && this.#setSlotHeight(s, this.#estimate(s))) {
            changed = true;
            if (s.pos < firstPos) firstPos = s.pos;
          }
        }
        if (changed) this.#recomputeTops(firstPos + 1);
      });
    };
    this.#learnTimer = window.setTimeout(applyLearned, 120);
  }

  #hasActiveSelection(): boolean {
    for (const s of this.#activeSlots) {
      try {
        const sel = s.doc?.getSelection();
        if (sel && !sel.isCollapsed && sel.rangeCount > 0) return true;
      } catch {
        // ignore detached iframe document
      }
    }
    return false;
  }

  #isNearViewport(slot: Slot, marginScreens = 4): boolean {
    const c = this.#container;
    const vh = c.clientHeight || window.innerHeight;
    const top = c.scrollTop;
    const dist = slot.top > top ? slot.top - (top + vh) : top - (slot.top + slot.height);
    return dist <= vh * marginScreens;
  }

  #load(slot: Slot): Promise<void> {
    if (slot.state === 'ready') return Promise.resolve();
    if (slot.loading) return slot.loading;
    slot.state = 'loading';
    this.#activeSlots.add(slot);
    slot.el.classList.add('is-loading');
    const token = ++slot.token;
    slot.loading = (async () => {
      let src: string;
      try {
        src = await this.sections[slot.index].load();
      } catch (e) {
        console.warn(e);
        slot.state = 'empty';
        slot.loading = null;
        this.#activeSlots.delete(slot);
        slot.el.classList.remove('is-loading');
        return;
      }
      if (token !== slot.token || this.#destroyed) return;
      if (!this.#navigating && !this.#isNearViewport(slot)) {
        this.#unload(slot);
        return;
      }
      const frame = document.createElement('iframe');
      frame.setAttribute('sandbox', 'allow-same-origin allow-scripts');
      frame.setAttribute('scrolling', 'no');
      frame.setAttribute('part', 'filter');
      frame.style.height = `${Math.max(120, slot.measured || slot.height - CHAPTER_GAP)}px`;
      frame.style.visibility = 'hidden';
      slot.el.prepend(frame);
      slot.frame = frame;
      await new Promise<void>((resolve) => {
        frame.addEventListener('load', () => resolve(), { once: true });
        frame.src = src;
      });
      if (token !== slot.token || this.#destroyed) return;
      const doc = frame.contentDocument;
      if (!doc) {
        this.#unload(slot);
        return;
      }
      slot.doc = doc;
      if (doc.head) {
        const before = doc.createElement('style');
        doc.head.prepend(before);
        const after = doc.createElement('style');
        doc.head.append(after);
        this.#styleMap.set(doc, [before, after]);
      }
      this.#writeStyles(doc);
      // foliate's View sets lang/dir + link handling; the reader adds tap/selection + fonts
      this.dispatchEvent(new CustomEvent('load', { detail: { doc, index: slot.index } }));
      try {
        if (doc.body) doc.body.style.background = 'none';
      } catch {
        // ignore
      }
      this.#applyLayout(slot);
      this.dispatchEvent(
        new CustomEvent('create-overlayer', {
          detail: {
            doc,
            index: slot.index,
            attach: (overlayer: any) => {
              slot.overlayer = overlayer;
              slot.el.append(overlayer.element);
            },
          },
        })
      );
      slot.state = 'ready';
      slot.el.classList.remove('is-empty', 'is-loading');
      frame.style.visibility = '';
      this.#measure(slot);
      const ro = new ResizeObserver(() => {
        if (token === slot.token) this.#measure(slot);
      });
      ro.observe(doc.body || doc.documentElement);
      slot.ro = ro;
      doc.fonts?.ready?.then(() => {
        if (token === slot.token) this.#measure(slot);
      });
      for (const img of Array.from(doc.images || [])) {
        if (!img.complete) img.addEventListener('load', () => token === slot.token && this.#measure(slot), { once: true });
      }
    })();
    return slot.loading;
  }

  #relayoutAll(): void {
    const { margin } = this.#layout();
    const paddingChanged = margin !== this.#paddingTop;
    this.#paddingTop = margin;
    this.#content.style.paddingTop = `${margin}px`;
    this.#content.style.paddingBottom = `${margin * 2}px`;
    this.#preserve(() => {
      let changed = false;
      for (const s of this.#slots) {
        if (s.state !== 'ready') {
          if (!s.measured && this.#setSlotHeight(s, this.#estimate(s))) changed = true;
          continue;
        }
        this.#applyLayout(s);
      }
      if (changed || paddingChanged) this.#recomputeTops(0);
    });
    for (const s of this.#activeSlots) if (s.state === 'ready') this.#measure(s);
  }

  // ---------------------------------------------------------------------------
  // Styles (reader settings)
  // ---------------------------------------------------------------------------
  #writeStyles(doc: Document): void {
    const pair = this.#styleMap.get(doc);
    if (!pair) return;
    const styles = this.#styles;
    if (Array.isArray(styles)) {
      pair[0].textContent = styles[0] ?? '';
      pair[1].textContent = styles[1] ?? '';
    } else pair[1].textContent = styles ?? '';
  }

  setStyles(styles: any): void {
    this.#styles = styles;
    for (const s of this.#activeSlots) if (s.doc) this.#writeStyles(s.doc);
    requestAnimationFrame(() => {
      for (const s of this.#activeSlots) if (s.state === 'ready') this.#measure(s);
    });
  }

  // ---------------------------------------------------------------------------
  // Relocation events
  // ---------------------------------------------------------------------------
  #emitRelocate(reason: string): void {
    if (this.#destroyed) return;
    const slot = this.#slotAt(this.#readingLine());
    if (!slot) return;
    if (slot.state !== 'ready' || !slot.doc) {
      void this.#load(slot).then(() => this.#emitRelocate(reason));
      return;
    }
    const c = this.#container;
    const slotTop = slot.top;
    const start = Math.max(0, this.#readingLine() - slotTop);
    const end = Math.max(start + 1, c.scrollTop + c.clientHeight - slotTop);
    let range: Range | null = null;
    try {
      range = visibleRange(slot.doc, start, end);
    } catch {
      range = null;
    }
    const fraction = slot.measured ? Math.min(1, Math.max(0, start / slot.measured)) : 0;
    this.dispatchEvent(new CustomEvent('relocate', { detail: { reason, range, index: slot.index, fraction } }));
  }

  // ---------------------------------------------------------------------------
  // Navigation
  // ---------------------------------------------------------------------------
  #slotFor(index: number): Slot | null {
    const exact = this.#byIndex.get(index);
    if (exact) return exact;
    // a non-linear section (e.g. a note page): go to the closest chapter after it
    return this.#slots.find((s) => s.index > index) || this.#slots[this.#slots.length - 1] || null;
  }

  async #goTo({ index, anchor, select }: { index: number; anchor?: any; select?: boolean }): Promise<void> {
    const slot = this.#slotFor(index);
    if (!slot) return;
    this.#navigating += 1;
    try {
      await this.#load(slot);
      if (!slot.doc) return;
      await Promise.race([slot.doc.fonts?.ready, new Promise((r) => setTimeout(r, 350))]);
      this.#measure(slot);
      const target = typeof anchor === 'function' ? anchor(slot.doc) : anchor;
      this.#scrollToTarget(slot, target);
      this.#ensureWindow();
      // chapters above may load and resize now; #preserve keeps this spot steady
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      this.#scrollToTarget(slot, target);
    } finally {
      this.#navigating -= 1;
    }
    this.#emitRelocate(select ? 'selection' : 'navigation');
  }

  #scrollToTarget(slot: Slot, target: any): void {
    const c = this.#container;
    const { margin } = this.#layout();
    const slotTop = slot.top;
    let y = slotTop;
    if (target && typeof target === 'object' && (target.getClientRects || target.startContainer)) {
      try {
        const rects = Array.from(uncollapse(target)?.getClientRects?.() || []) as DOMRect[];
        const rect = rects.find((r) => r.width > 0 && r.height > 0) || rects[0];
        if (rect) y = slotTop + rect.top - Math.min(margin, c.clientHeight * 0.12);
      } catch {
        // keep chapter start
      }
    } else if (typeof target === 'number' && slot.measured) {
      y = target >= 1 ? slotTop + slot.measured - c.clientHeight + margin : slotTop + target * slot.measured;
    }
    c.scrollTop = Math.max(0, y);
  }

  async goTo(target: any): Promise<void> {
    const resolved = await target;
    if (!resolved || typeof resolved.index !== 'number') return;
    if (resolved.index < 0 || resolved.index > this.sections.length - 1) return;
    this.#pending = this.#pending.then(() => this.#goTo(resolved)).catch(() => undefined);
    return this.#pending;
  }

  async scrollToAnchor(anchor: any, select?: boolean): Promise<void> {
    const doc = anchor?.startContainer?.ownerDocument || anchor?.ownerDocument;
    let slot: Slot | undefined;
    for (const s of this.#activeSlots) {
      if (s.doc && s.doc === doc) {
        slot = s;
        break;
      }
    }
    if (!slot) return;
    this.#scrollToTarget(slot, anchor);
    this.#emitRelocate(select ? 'selection' : 'anchor');
  }

  #scrollBy(dy: number): Promise<void> {
    return new Promise((resolve) => {
      this.#container.scrollBy({ top: dy, behavior: 'smooth' });
      window.setTimeout(resolve, 320);
    });
  }

  async prev(distance?: number): Promise<void> {
    await this.#scrollBy(-(distance ?? this.#container.clientHeight * 0.88));
  }

  async next(distance?: number): Promise<void> {
    await this.#scrollBy(distance ?? this.#container.clientHeight * 0.88);
  }

  #currentIndexPos(): number {
    const slot = this.#slotAt(this.#readingLine());
    return slot ? slot.pos : 0;
  }

  prevSection(): Promise<void> {
    const i = this.#currentIndexPos();
    const s = this.#slots[Math.max(0, i - 1)];
    return s ? this.goTo({ index: s.index }) : Promise.resolve();
  }

  nextSection(): Promise<void> {
    const i = this.#currentIndexPos();
    const s = this.#slots[Math.min(this.#slots.length - 1, i + 1)];
    return s ? this.goTo({ index: s.index }) : Promise.resolve();
  }

  firstSection(): Promise<void> {
    return this.#slots[0] ? this.goTo({ index: this.#slots[0].index }) : Promise.resolve();
  }

  lastSection(): Promise<void> {
    const s = this.#slots[this.#slots.length - 1];
    return s ? this.goTo({ index: s.index }) : Promise.resolve();
  }

  getContents(): { index: number; overlayer: any; doc: Document }[] {
    const out: { index: number; overlayer: any; doc: Document }[] = [];
    for (const s of this.#activeSlots) {
      if (s.state === 'ready' && s.doc) out.push({ index: s.index, overlayer: s.overlayer, doc: s.doc });
    }
    return out;
  }

  focusView(): void {
    const slot = this.#slotAt(this.#readingLine());
    slot?.doc?.defaultView?.focus();
  }

  destroy(): void {
    this.#destroyed = true;
    window.clearTimeout(this.#relocateTimer);
    window.clearTimeout(this.#learnTimer);
    if (this.#raf) cancelAnimationFrame(this.#raf);
    this.#resizeObs.disconnect();
    this.#container.removeEventListener('scroll', this.#onScroll);
    for (const s of Array.from(this.#activeSlots)) this.#unload(s);
  }
}

export function defineContinuousScroller(): void {
  if (!customElements.get(TAG)) customElements.define(TAG, ContinuousScroller);
}

/**
 * Open a book in a <foliate-view>, using the continuous scroller instead of foliate's paginator
 * for reflowable books when `continuous` is true. (foliate-view creates its renderer with
 * document.createElement('foliate-paginator'); that one call is redirected while the book opens.)
 */
export async function openWithRenderer(view: any, book: any, continuous: boolean): Promise<void> {
  if (!continuous) {
    await view.open(book);
    return;
  }
  defineContinuousScroller();
  const doc = document as Document & { createElement: Document['createElement'] };
  const original = Document.prototype.createElement;
  const patched = function (this: Document, tagName: string, options?: ElementCreationOptions) {
    if (typeof tagName === 'string' && tagName.toLowerCase() === 'foliate-paginator') {
      return original.call(this, TAG, options);
    }
    return original.call(this, tagName, options);
  };
  Object.defineProperty(doc, 'createElement', { value: patched, configurable: true, writable: true });
  try {
    await view.open(book);
  } finally {
    delete (doc as unknown as Record<string, unknown>).createElement;
  }
}
