/**
 * P2P Books — Store tab (books the admin published) + the book page, styled after Apple Books:
 *   Store:     large serif title, category chips (full names, they wrap), cover rows per category
 *              with "See All", a featured card and the user's Want to Read row.
 *   Book page: a card that slides up — big cover on the book's colour, series line, serif title,
 *              author ›, a full-width GET / READ button, "⊕ Want to Read", Publisher Description,
 *              a sideways Information row (Genre, Released, Length, Language, Publisher, Size) and
 *              More in Series / More by the author / More in the category.
 * Only this tab is online. GET downloads the file into the library on this device; READ opens the
 * book and the app goes offline at once (reading mode).
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion, useDragControls } from 'motion/react';
import {
  BookOpen,
  Building2,
  Check,
  ChevronRight,
  CirclePlus,
  FileText,
  ListChecks,
  Loader2,
  MoreHorizontal,
  RefreshCw,
  Search,
  Tag,
  WifiOff,
  X,
} from 'lucide-react';
import type { LocalBook } from '../../lib/books/bookStore.ts';
import { BookImportError } from '../../lib/books/bookSync.ts';
import { isReadingPaused } from '../../lib/books/readingMode.ts';
import { orderVolumes, seriesKey, volumeMap } from '../../lib/books/volumes.ts';
import {
  type StoreBook,
  type StoreCatalog,
  StoreOfflineError,
  cachedCatalog,
  downloadStoreBook,
  fetchCatalog,
  fetchStoreCover,
  formatSize,
  markWantTipSeen,
  ownedMap,
  rememberOwned,
  setWant,
  wantList,
  wantTipSeen,
} from '../../lib/books/storeClient.ts';

type Toast = (msg: string, type?: 'success' | 'error' | 'info') => void;

export type StoreState =
  | { kind: 'get' }
  | { kind: 'downloading'; pct: number }
  | { kind: 'owned'; book: LocalBook }
  | { kind: 'cloud'; book: LocalBook };

// ---------------------------------------------------------------------------
// State hook (shared by the Store list and the book page)
// ---------------------------------------------------------------------------
export function useBookStore(params: {
  userId: string;
  active: boolean;
  books: LocalBook[];
  importFile: (file: File, overrides: { title?: string; author?: string; cover?: Blob | null }) => Promise<LocalBook | null>;
  showToast: Toast;
}) {
  const { userId, active, books, importFile, showToast } = params;
  const [catalog, setCatalog] = useState<StoreCatalog | null>(() => cachedCatalog());
  const [status, setStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [error, setError] = useState<{ msg: string; offline: boolean } | null>(null);
  const [owned, setOwned] = useState<Record<string, string>>(() => ownedMap(userId));
  const [want, setWantState] = useState<string[]>(() => wantList(userId));
  const [downloads, setDownloads] = useState<Record<string, number>>({});
  const aborts = useRef(new Map<string, AbortController>());
  const loadedOnce = useRef(false);

  useEffect(() => {
    setOwned(ownedMap(userId));
    setWantState(wantList(userId));
  }, [userId]);

  const refresh = useCallback(async () => {
    if (isReadingPaused()) return;
    setStatus('loading');
    try {
      const c = await fetchCatalog();
      setCatalog(c);
      setError(null);
      setStatus('ready');
    } catch (err) {
      setError({
        msg: err instanceof Error ? err.message : 'The Store is not available right now.',
        offline: err instanceof StoreOfflineError,
      });
      setStatus('error');
    }
  }, []);

  // Online only while the Store tab is open: load when it opens (and again when the connection
  // comes back while it is open).
  useEffect(() => {
    if (!active) return;
    if (!loadedOnce.current || !catalog || Date.now() - catalog.fetchedAt > 60_000) {
      loadedOnce.current = true;
      void refresh();
    }
    const onOnline = () => void refresh();
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, refresh]);

  const byHash = useMemo(() => new Map(books.map((b) => [b.hash, b])), [books]);

  const stateOf = useCallback(
    (sb: StoreBook): StoreState => {
      const pct = downloads[sb.id];
      if (pct !== undefined) return { kind: 'downloading', pct };
      const hash = owned[sb.id];
      const lb = hash ? byHash.get(hash) : undefined;
      if (lb && lb.hasFile) return { kind: 'owned', book: lb };
      if (lb) return { kind: 'cloud', book: lb };
      return { kind: 'get' };
    },
    [byHash, downloads, owned]
  );

  const get = useCallback(
    async (sb: StoreBook): Promise<LocalBook | null> => {
      if (aborts.current.has(sb.id)) return null;
      const ac = new AbortController();
      aborts.current.set(sb.id, ac);
      setDownloads((d) => ({ ...d, [sb.id]: 0 }));
      try {
        const [file, cover] = await Promise.all([
          downloadStoreBook(sb, (pct) => setDownloads((d) => (d[sb.id] === undefined ? d : { ...d, [sb.id]: pct })), ac.signal),
          fetchStoreCover(sb).catch(() => null),
        ]);
        let small: Blob | null = null;
        if (cover) {
          const { shrinkCover } = await import('../../lib/books/bookFormats.ts');
          small = await shrinkCover(cover).catch(() => null);
        }
        const rec = await importFile(file, { title: sb.title, author: sb.author, cover: small });
        if (rec) {
          setOwned(rememberOwned(userId, sb.id, rec.hash));
          showToast('Added to your library', 'success');
        }
        return rec;
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          if (!isReadingPaused()) showToast('Download cancelled', 'info');
        } else {
          showToast(
            err instanceof BookImportError || err instanceof Error ? err.message : 'The download failed. Please try again.',
            'error'
          );
        }
        return null;
      } finally {
        aborts.current.delete(sb.id);
        setDownloads((d) => {
          const n = { ...d };
          delete n[sb.id];
          return n;
        });
      }
    },
    [importFile, showToast, userId]
  );

  const cancel = useCallback((id: string) => {
    aborts.current.get(id)?.abort();
  }, []);

  const toggleWant = useCallback(
    (id: string): boolean => {
      const on = !want.includes(id);
      setWantState(setWant(userId, id, on));
      return on;
    },
    [userId, want]
  );

  return { catalog, status, error, refresh, stateOf, get, cancel, want, toggleWant };
}

export type BookStoreApi = ReturnType<typeof useBookStore>;

// ---------------------------------------------------------------------------
// Pieces
// ---------------------------------------------------------------------------
function hueOfId(id: string): number {
  let h = 0;
  for (let i = 0; i < id.length; i += 1) h = (h * 31 + id.charCodeAt(i)) % 360;
  return h;
}

export function StoreCover({ book, className = '' }: { book: StoreBook; className?: string }) {
  const [failed, setFailed] = useState(false);
  const h = hueOfId(book.id);
  return (
    <div className={`pb-cover ${className}`} style={book.tint ? { background: book.tint } : undefined}>
      {book.coverUrl && !failed ? (
        <img src={book.coverUrl} alt="" loading="lazy" draggable={false} onError={() => setFailed(true)} />
      ) : (
        <div className="pb-gen-cover" style={{ background: `linear-gradient(160deg, hsl(${h} 55% 46%), hsl(${(h + 40) % 360} 60% 28%))` }}>
          <b>{book.title}</b>
          <small>{book.author}</small>
        </div>
      )}
    </div>
  );
}

function StoreTile({ book, state, onOpen }: { book: StoreBook; state: StoreState; onOpen: (b: StoreBook) => void }) {
  return (
    <button type="button" className="pb-press block w-full text-left min-w-0" onClick={() => onOpen(book)} data-store-book={book.id}>
      <StoreCover book={book} />
      <p className="mt-2 text-[13px] font-semibold leading-snug line-clamp-2 break-words">{book.title}</p>
      <p className="text-[12px] truncate" style={{ color: 'var(--pb-fg-2)' }}>
        {state.kind === 'owned' ? (
          <span className="inline-flex items-center gap-1 font-semibold" style={{ color: 'var(--pb-accent)' }}>
            <Check className="w-3 h-3" /> In Library
          </span>
        ) : state.kind === 'downloading' ? (
          <span className="font-semibold tabular-nums" style={{ color: 'var(--pb-accent)' }}>
            Downloading {state.pct}%
          </span>
        ) : (
          book.author || '\u00a0'
        )}
      </p>
    </button>
  );
}

function SectionHead({ title, sub, onAll }: { title: string; sub?: string; onAll?: () => void }) {
  return (
    <div className="flex items-start justify-between gap-3 mb-3">
      <button type="button" className="text-left min-w-0 flex-1" onClick={onAll} disabled={!onAll}>
        <h2 className="text-[20px] font-bold leading-tight break-words whitespace-normal">
          {title}
          {onAll && <ChevronRight className="inline w-5 h-5 -mt-0.5 ml-0.5" style={{ color: 'var(--pb-fg-2)' }} />}
        </h2>
        {sub && (
          <p className="text-[13px] mt-0.5" style={{ color: 'var(--pb-fg-2)' }}>
            {sub}
          </p>
        )}
      </button>
      {onAll && (
        <button type="button" className="pb-press text-[15px] font-semibold shrink-0 pt-0.5" style={{ color: 'var(--pb-accent)' }} onClick={onAll}>
          See All
        </button>
      )}
    </div>
  );
}

function CoverRow({ list, store, onOpen }: { list: StoreBook[]; store: BookStoreApi; onOpen: (b: StoreBook) => void }) {
  return (
    <div className="pb-hscroll flex gap-4 -mx-5 px-5 pb-1">
      {list.map((b) => (
        <div key={b.id} className="w-[118px] sm:w-[140px] shrink-0">
          <StoreTile book={b} state={store.stateOf(b)} onOpen={onOpen} />
        </div>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Store home
// ---------------------------------------------------------------------------
export function StoreHome({ store, onOpen }: { store: BookStoreApi; onOpen: (b: StoreBook) => void }) {
  const [cat, setCat] = useState<string>('all');
  const [q, setQ] = useState('');
  const { catalog, status, error } = store;
  const books = catalog?.books || [];
  const cats = catalog?.categories || [];

  const term = q.trim().toLowerCase();
  // R50: volumes of one series always show in reading order (1, 2, 3 ...), whatever order they were uploaded in
  const vmap = useMemo(() => volumeMap(books), [books]);
  const searchHits = useMemo(
    () =>
      term
        ? orderVolumes(books.filter((b) => `${b.title} ${b.subtitle} ${b.author} ${b.series}`.toLowerCase().includes(term)), vmap)
        : [],
    [books, term, vmap]
  );
  const featured = useMemo(() => books.filter((b) => b.featured).slice(0, 6), [books]);
  const newestAll = useMemo(() => orderVolumes(books.slice().sort((a, b) => b.addedAt - a.addedAt), vmap), [books, vmap]);
  const newest = useMemo(() => newestAll.slice(0, 20), [newestAll]);
  const wantBooks = useMemo(() => store.want.map((id) => books.find((b) => b.id === id)).filter(Boolean) as StoreBook[], [books, store.want]);
  const inCat = useCallback((id: string) => orderVolumes(books.filter((b) => b.categoryIds.includes(id)), vmap), [books, vmap]);
  const catName = cat === 'want' ? 'Want to Read' : cat === '__new' ? 'New & Trending' : cats.find((c) => c.id === cat)?.name || '';
  useEffect(() => {
    if (cat !== 'all' && cat !== 'want' && cat !== '__new' && catalog && !cats.some((c) => c.id === cat)) setCat('all');
  }, [cat, catalog, cats]);

  const grid = (list: StoreBook[]) => (
    <div className="grid gap-x-4 gap-y-5" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(min(130px, 40vw), 1fr))' }}>
      {list.map((b) => (
        <StoreTile key={b.id} book={b} state={store.stateOf(b)} onOpen={onOpen} />
      ))}
    </div>
  );

  return (
    <div data-books-store>
      <div className="flex items-end justify-between gap-3 mb-3">
        <h1 className="pb-store-title">Store</h1>
        {status === 'loading' ? (
          <Loader2 className="w-5 h-5 pb-spin mb-2" style={{ color: 'var(--pb-fg-2)' }} />
        ) : (
          <button type="button" aria-label="Refresh the Store" className="pb-press mb-1.5 w-9 h-9 rounded-full flex items-center justify-center" onClick={() => void store.refresh()}>
            <RefreshCw className="w-[18px] h-[18px]" style={{ color: 'var(--pb-fg-2)' }} />
          </button>
        )}
      </div>

      {books.length > 0 && (
        <>
          <div className="relative mb-3">
            <Search className="w-4 h-4 absolute left-3 top-3" style={{ color: 'var(--pb-fg-2)' }} />
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search the Store" className="pb-input" />
          </div>
          {/* Single horizontal swipeable category row with left/right edge fade. */}
          {!term && (
            <div
              className="flex flex-nowrap gap-2 mb-5 -mx-5 px-5 py-0.5 overflow-x-auto scroll-smooth touch-pan-x [scrollbar-width:none] [&::-webkit-scrollbar]:hidden [-webkit-overflow-scrolling:touch]"
              style={{
                WebkitMaskImage:
                  'linear-gradient(to right, transparent 0px, #000 18px, #000 calc(100% - 18px), transparent 100%)',
                maskImage:
                  'linear-gradient(to right, transparent 0px, #000 18px, #000 calc(100% - 18px), transparent 100%)',
              }}
              data-store-cats
            >
              {[
                { id: 'all', name: 'All' },
                ...(wantBooks.length ? [{ id: 'want', name: 'Want to Read' }] : []),
                ...cats,
              ].map((c) => (
                <button
                  key={c.id}
                  type="button"
                  className={`pb-chip pb-press whitespace-nowrap shrink-0 min-w-fit ${cat === c.id ? 'is-on' : ''}`}
                  onClick={() => setCat(c.id)}
                >
                  {c.name}
                </button>
              ))}
            </div>
          )}
        </>
      )}

      {error && (
        <div className="pb-glass rounded-[22px] p-4 mb-5 flex items-start gap-3" role="status">
          <WifiOff className="w-5 h-5 shrink-0 mt-0.5" style={{ color: 'var(--pb-fg-2)' }} />
          <div className="flex-1 min-w-0">
            <p className="text-[15px] font-semibold">{error.offline ? 'You’re offline' : 'Store unavailable'}</p>
            <p className="text-[13px] mt-0.5" style={{ color: 'var(--pb-fg-2)' }}>
              {error.msg}
              {books.length ? ' Showing the books from your last visit.' : ''}
            </p>
          </div>
          <button type="button" className="pb-press pb-pill h-8 px-3 text-[13px] font-semibold shrink-0" style={{ background: 'rgba(118,118,128,.16)' }} onClick={() => void store.refresh()}>
            Retry
          </button>
        </div>
      )}

      {!catalog && status === 'loading' && (
        <div className="space-y-6" aria-hidden>
          {[0, 1].map((r) => (
            <div key={r}>
              <div className="h-6 w-40 rounded-md mb-3 pb-skel" />
              <div className="flex gap-4 overflow-hidden">
                {[0, 1, 2, 3].map((i) => (
                  <div key={i} className="w-[118px] shrink-0">
                    <div className="aspect-[2/3] rounded-md pb-skel" />
                    <div className="h-3 w-24 rounded mt-2 pb-skel" />
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}

      {catalog && books.length === 0 && !error && (
        <div className="pb-glass rounded-[28px] p-6 text-center">
          <div className="mx-auto mb-3 w-14 h-14 rounded-2xl flex items-center justify-center bg-gradient-to-br from-[#ff9f0a] to-[#ff375f] text-white shadow-lg">
            <BookOpen className="w-7 h-7" />
          </div>
          <p className="text-[19px] font-bold">New books are on the way</p>
          <p className="text-[14px] mt-1" style={{ color: 'var(--pb-fg-2)' }}>
            Books added to the P2P Books Store will appear here.
          </p>
        </div>
      )}

      {term ? (
        searchHits.length ? (
          grid(searchHits)
        ) : (
          <p className="text-center py-10 text-[15px]" style={{ color: 'var(--pb-fg-2)' }}>
            No books match “{q.trim()}”.
          </p>
        )
      ) : cat !== 'all' ? (
        <section>
          <h2 className="text-[22px] font-bold mb-4 break-words whitespace-normal">{catName}</h2>
          {grid(cat === 'want' ? wantBooks : cat === '__new' ? newestAll : inCat(cat))}
        </section>
      ) : (
        books.length > 0 && (
          <div className="space-y-8">
            {featured.length > 0 && (
              <section className="pb-hscroll flex gap-3 -mx-5 px-5">
                {featured.map((b) => (
                  <button
                    key={b.id}
                    type="button"
                    className="pb-press pb-store-feature shrink-0 text-left"
                    style={{ background: `linear-gradient(150deg, ${b.tint || '#3a3f4b'}, #111)` }}
                    onClick={() => onOpen(b)}
                  >
                    <StoreCover book={b} className="w-[92px] shrink-0" />
                    <div className="min-w-0 flex-1 text-white">
                      <p className="text-[11px] font-bold uppercase tracking-wider opacity-80">Featured</p>
                      <p className="pb-serif text-[19px] font-bold leading-tight mt-1 line-clamp-3 break-words">{b.title}</p>
                      {b.author && <p className="text-[13px] opacity-80 mt-1 truncate">{b.author}</p>}
                      {b.description && <p className="text-[12px] opacity-75 mt-2 line-clamp-2">{b.description}</p>}
                    </div>
                  </button>
                ))}
              </section>
            )}
            {wantBooks.length > 0 && (
              <section>
                <SectionHead title="Want to Read" sub="Books you saved for later" onAll={() => setCat('want')} />
                <CoverRow list={wantBooks.slice(0, 20)} store={store} onOpen={onOpen} />
              </section>
            )}
            <section>
              <SectionHead title="New & Trending" sub="Just added to the Store" onAll={books.length > 6 ? () => setCat('__new') : undefined} />
              <CoverRow list={newest} store={store} onOpen={onOpen} />
            </section>
            {cats.map((c) => {
              const list = inCat(c.id);
              if (!list.length) return null;
              return (
                <section key={c.id}>
                  <SectionHead title={c.name} sub={`${list.length} ${list.length === 1 ? 'book' : 'books'}`} onAll={() => setCat(c.id)} />
                  <CoverRow list={list.slice(0, 20)} store={store} onOpen={onOpen} />
                </section>
              );
            })}
          </div>
        )
      )}
      <p className="text-[11px] text-center mt-10" style={{ color: 'var(--pb-fg-2)' }}>
        Downloaded books stay on this device and open offline.
      </p>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Book page (Apple Books product page)
// ---------------------------------------------------------------------------
function yearOf(s: string): string {
  return /\b(1[0-9]{3}|20[0-9]{2})\b/.exec(s || '')?.[1] || '';
}

function monthOf(s: string): string {
  const m = /^(\d{4})-(\d{2})/.exec(s || '');
  if (!m) return '';
  try {
    return new Date(Number(m[1]), Number(m[2]) - 1, 1).toLocaleDateString(undefined, { month: 'long' });
  } catch {
    return '';
  }
}

const LANG_NAMES: Record<string, string> = {
  en: 'English', ur: 'Urdu', ar: 'Arabic', hi: 'Hindi', fa: 'Persian', fr: 'French', de: 'German', es: 'Spanish',
  it: 'Italian', pt: 'Portuguese', ru: 'Russian', ja: 'Japanese', zh: 'Chinese', ko: 'Korean', tr: 'Turkish',
  pa: 'Punjabi', bn: 'Bengali', id: 'Indonesian', nl: 'Dutch', pl: 'Polish', sv: 'Swedish',
};

function langParts(lang: string): { code: string; name: string } {
  const raw = (lang || '').trim();
  if (!raw) return { code: '', name: '' };
  const short = raw.toLowerCase().split(/[-_]/)[0];
  if (raw.length <= 5 && LANG_NAMES[short]) return { code: short.toUpperCase(), name: LANG_NAMES[short] };
  return { code: raw.slice(0, 2).toUpperCase(), name: raw };
}

export function StoreDetail({
  book,
  store,
  onClose,
  onOpenBook,
  onRead,
}: {
  book: StoreBook;
  store: BookStoreApi;
  onClose: () => void;
  onOpenBook: (b: StoreBook) => void;
  onRead: (b: LocalBook) => void;
}) {
  const drag = useDragControls();
  const [expanded, setExpanded] = useState(false);
  const [menu, setMenu] = useState(false);
  const [tip, setTip] = useState(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const state = store.stateOf(book);
  const wanted = store.want.includes(book.id);
  const all = store.catalog?.books || [];
  const cats = store.catalog?.categories || [];
  const genre = cats.find((c) => book.categoryIds.includes(c.id))?.name || '';

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: 0 });
    setExpanded(false);
    setMenu(false);
  }, [book.id]);

  // R50: series + volume typed by the admin, or found in the title ("Vol. 3", "جلد 3" ...)
  const vmap = useMemo(() => volumeMap(all), [all]);
  const vol = vmap.get(book.id) || null;
  const seriesName = book.series || (vol ? vol.series : '');
  const volNo = book.seriesNo || (vol && Number.isFinite(vol.no) ? vol.no : null);
  const moreSeries = useMemo(() => {
    const k = vol ? seriesKey(vol.series) : '';
    if (!k) return [];
    return orderVolumes(
      all.filter((b) => {
        const v = vmap.get(b.id);
        return !!v && seriesKey(v.series) === k;
      }),
      vmap
    ).filter((b) => b.id !== book.id);
  }, [all, book.id, vmap, vol]);
  const moreAuthor = useMemo(
    () =>
      book.author
        ? orderVolumes(all.filter((b) => b.id !== book.id && b.author.toLowerCase() === book.author.toLowerCase() && !moreSeries.includes(b)), vmap)
        : [],
    [all, book, moreSeries, vmap]
  );
  const firstCat = cats.find((c) => book.categoryIds.includes(c.id));
  const moreCat = useMemo(
    () =>
      firstCat
        ? orderVolumes(
            all.filter((b) => b.id !== book.id && b.categoryIds.includes(firstCat.id) && !moreSeries.includes(b) && !moreAuthor.includes(b)),
            vmap
          ).slice(0, 20)
        : [],
    [all, book, firstCat, moreAuthor, moreSeries, vmap]
  );

  const primary = async () => {
    if (state.kind === 'owned') {
      onRead(state.book);
      return;
    }
    if (state.kind === 'downloading') {
      store.cancel(book.id);
      return;
    }
    await store.get(book);
  };

  const toggleWant = () => {
    const on = store.toggleWant(book.id);
    setMenu(false);
    if (on && !wantTipSeen()) setTip(true);
  };

  const lang = langParts(book.language);
  const size = formatSize(book.sizeBytes);
  const info: { label: string; value: React.ReactNode; sub: string }[] = [];
  if (genre) info.push({ label: 'Genre', value: <Tag className="w-6 h-6" />, sub: genre });
  if (book.published) info.push({ label: 'Released', value: yearOf(book.published) || book.published.slice(0, 10), sub: monthOf(book.published) });
  if (book.pages) info.push({ label: 'Length', value: book.pages.toLocaleString(), sub: 'Pages' });
  if (lang.code) info.push({ label: 'Language', value: lang.code, sub: lang.name });
  if (book.publisher) info.push({ label: 'Publisher', value: <Building2 className="w-6 h-6" />, sub: book.publisher });
  info.push({ label: 'Size', value: size.value, sub: size.unit });
  info.push({ label: 'Format', value: <FileText className="w-6 h-6" />, sub: book.format.toUpperCase() });

  const primaryLabel =
    state.kind === 'owned' ? 'Read' : state.kind === 'cloud' ? 'Download' : state.kind === 'downloading' ? '' : 'Get';

  return (
    <>
      <motion.div
        className="absolute inset-0 z-[35]"
        style={{ background: 'rgba(0,0,0,.36)' }}
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        onClick={onClose}
      />
      <motion.div
        role="dialog"
        aria-label={book.title}
        data-store-detail={book.id}
        className="pb-store-sheet absolute left-0 right-0 bottom-0 z-[36] mx-auto w-full max-w-[640px]"
        style={{ top: 'calc(env(safe-area-inset-top) + 10px)' }}
        initial={{ y: '100%' }}
        animate={{ y: 0 }}
        exit={{ y: '100%' }}
        transition={{ type: 'spring', stiffness: 380, damping: 40 }}
        drag="y"
        dragListener={false}
        dragControls={drag}
        dragConstraints={{ top: 0, bottom: 0 }}
        dragElastic={{ top: 0, bottom: 0.6 }}
        onDragEnd={(_, i) => {
          if (i.offset.y > 120 || i.velocity.y > 700) onClose();
        }}
      >
        {/* grab area: swipe down to close (like Apple's card) */}
        <div
          className="absolute left-0 right-0 top-0 h-12 z-[2] flex justify-center pt-2 cursor-grab touch-none"
          onPointerDown={(e) => drag.start(e)}
        >
          <span className="pb-grabber" />
        </div>
        <div className="absolute right-3 top-3 z-[3] flex items-center gap-2">
          <button type="button" aria-label="Close" className="pb-store-round pb-press" onClick={onClose}>
            <X className="w-[18px] h-[18px]" strokeWidth={2.4} />
          </button>
        </div>

        <div ref={scrollRef} className="pb-scroll h-full overscroll-contain">
          {/* ---- hero ---- */}
          <div
            className="pb-store-hero px-6 pt-12 pb-5 text-center"
            style={{ ['--pb-tint' as string]: book.tint || '#8e8e93' } as React.CSSProperties}
          >
            <StoreCover book={book} className="pb-store-hero-cover mx-auto" />
            {seriesName && (moreSeries.length > 0 || book.series) && (
              <p className="pb-store-series mt-5" data-store-volume={volNo ?? ''}>
                {volNo ? `Book ${volNo}, ` : ''}
                {seriesName}
              </p>
            )}
            <h2 className="pb-serif text-[24px] font-bold leading-tight mt-2 break-words">{book.title}</h2>
            {book.subtitle && <p className="pb-serif text-[16px] mt-1 break-words" style={{ color: 'var(--pb-fg-2)' }}>{book.subtitle}</p>}
            {book.author && (
              <button
                type="button"
                className="pb-press mt-1.5 text-[16px] inline-flex items-center gap-0.5"
                style={{ color: 'var(--pb-fg-2)' }}
                onClick={() => {
                  if (moreAuthor.length) document.getElementById('pb-store-more-author')?.scrollIntoView({ behavior: 'smooth' });
                }}
              >
                {book.author}
                {moreAuthor.length > 0 && <ChevronRight className="w-4 h-4" />}
              </button>
            )}

            <div className="flex items-center justify-between mt-4 text-left">
              <p className="text-[13px] font-semibold" style={{ color: 'var(--pb-fg-2)' }}>
                {book.format.toUpperCase()} · {size.value} {size.unit}
                {book.pages ? ` · ${book.pages.toLocaleString()} pages` : ''}
              </p>
              <div className="relative">
                <button type="button" aria-label="More" className="pb-store-dots pb-press" onClick={() => setMenu((v) => !v)}>
                  <MoreHorizontal className="w-[18px] h-[18px]" />
                </button>
                <AnimatePresence>
                  {menu && (
                    <motion.div
                      className="pb-glass pb-glass-strong absolute right-0 top-11 z-[4] w-[230px] rounded-[18px] overflow-hidden py-1 text-left"
                      style={{ transformOrigin: 'top right' }}
                      initial={{ opacity: 0, scale: 0.7 }}
                      animate={{ opacity: 1, scale: 1 }}
                      exit={{ opacity: 0, scale: 0.8 }}
                      transition={{ type: 'spring', stiffness: 520, damping: 34 }}
                    >
                      <button type="button" className="pb-row pb-press justify-between" onClick={toggleWant}>
                        {wanted ? 'Remove from Want to Read' : 'Add to Want to Read'}
                        {wanted ? <X className="w-4 h-4" /> : <CirclePlus className="w-4 h-4" />}
                      </button>
                      {state.kind === 'owned' && (
                        <button type="button" className="pb-row pb-press justify-between" onClick={() => onRead(state.book)}>
                          Read Now <BookOpen className="w-4 h-4" />
                        </button>
                      )}
                    </motion.div>
                  )}
                </AnimatePresence>
              </div>
            </div>

            {/* ---- GET / READ ---- */}
            <button
              type="button"
              data-store-primary={state.kind}
              className="pb-store-primary pb-press mt-3"
              onClick={() => void primary()}
              aria-label={state.kind === 'downloading' ? `Downloading ${state.pct}%. Tap to cancel.` : primaryLabel}
            >
              {state.kind === 'downloading' ? (
                <span className="flex items-center justify-center gap-2.5 w-full">
                  <svg width="22" height="22" viewBox="0 0 22 22" className="-rotate-90">
                    <circle cx="11" cy="11" r="9" fill="none" stroke="currentColor" strokeOpacity=".28" strokeWidth="2.5" />
                    <circle
                      cx="11"
                      cy="11"
                      r="9"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2.5"
                      strokeLinecap="round"
                      strokeDasharray={`${(Math.max(3, state.pct) / 100) * 56.5} 56.5`}
                    />
                  </svg>
                  <span className="tabular-nums">{state.pct}%</span>
                  <span className="opacity-70 text-[13px] normal-case font-semibold tracking-normal">Tap to cancel</span>
                </span>
              ) : (
                primaryLabel
              )}
            </button>
            <div className="mt-2.5">
              <button type="button" data-store-want={wanted ? 'on' : 'off'} className={`pb-store-secondary pb-press ${wanted ? 'is-on' : ''}`} onClick={toggleWant}>
                {wanted ? <Check className="w-4 h-4" strokeWidth={2.6} /> : <CirclePlus className="w-4 h-4" strokeWidth={2.2} />}
                Want to Read
              </button>
            </div>
            {state.kind === 'get' && (
              <p className="text-[12px] mt-3" style={{ color: 'var(--pb-fg-2)' }}>
                Free · saved on this device · reads offline
              </p>
            )}
          </div>

          {/* ---- description ---- */}
          <div className="px-6 pb-10 space-y-7">
            {book.description && (
              <section>
                <h3 className="text-[20px] font-bold mb-2">Publisher Description</h3>
                <p className={`text-[15px] leading-relaxed whitespace-pre-line break-words ${expanded ? '' : 'line-clamp-5'}`}>{book.description}</p>
                {!expanded && book.description.length > 260 && (
                  <button type="button" className="pb-press text-[15px] font-semibold mt-1" style={{ color: 'var(--pb-accent)' }} onClick={() => setExpanded(true)}>
                    more
                  </button>
                )}
              </section>
            )}

            <section>
              <h3 className="text-[20px] font-bold mb-3">Information</h3>
              <div className="pb-hscroll flex">
                {info.map((cell, i) => (
                  <div key={cell.label} className={`pb-store-info ${i ? 'has-line' : ''}`}>
                    <p className="pb-store-info-label">{cell.label}</p>
                    <div className="pb-store-info-value">{cell.value}</div>
                    <p className="pb-store-info-sub">{cell.sub || '\u00a0'}</p>
                  </div>
                ))}
              </div>
            </section>

            {moreSeries.length > 0 && (
              <section data-store-more-series="true">
                <SectionHead title="More in This Series" sub={seriesName} />
                <CoverRow list={moreSeries} store={store} onOpen={onOpenBook} />
              </section>
            )}
            {moreAuthor.length > 0 && (
              <section id="pb-store-more-author">
                <SectionHead title={`More by ${book.author}`} />
                <CoverRow list={moreAuthor} store={store} onOpen={onOpenBook} />
              </section>
            )}
            {moreCat.length > 0 && firstCat && (
              <section>
                <SectionHead title={`More in ${firstCat.name}`} />
                <CoverRow list={moreCat} store={store} onOpen={onOpenBook} />
              </section>
            )}
          </div>
        </div>

        {/* ---- "Added to Want to Read" card (first time) ---- */}
        <AnimatePresence>
          {tip && (
            <motion.div className="absolute inset-0 z-[5] flex items-center justify-center p-6" style={{ background: 'rgba(0,0,0,.25)' }} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}>
              <motion.div
                className="pb-glass pb-glass-strong rounded-[26px] p-6 w-full max-w-[320px] text-center"
                initial={{ scale: 0.9, y: 10 }}
                animate={{ scale: 1, y: 0 }}
                exit={{ scale: 0.95, opacity: 0 }}
                transition={{ type: 'spring', stiffness: 420, damping: 30 }}
              >
                <div className="mx-auto w-14 h-14 rounded-2xl flex items-center justify-center bg-[#0a84ff] text-white mb-3">
                  <ListChecks className="w-7 h-7" />
                </div>
                <p className="text-[18px] font-bold">Added</p>
                <p className="text-[14px] mt-1" style={{ color: 'var(--pb-fg-2)' }}>
                  This book was added to your Want to Read list. Find it at the top of the Store.
                </p>
                <button
                  type="button"
                  className="pb-store-primary pb-press mt-4"
                  onClick={() => {
                    markWantTipSeen();
                    setTip(false);
                  }}
                >
                  Got It
                </button>
              </motion.div>
            </motion.div>
          )}
        </AnimatePresence>
      </motion.div>
    </>
  );
}

