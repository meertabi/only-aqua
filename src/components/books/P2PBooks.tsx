/**
 * P2P Books — library (Home + Library), Apple Books-like, liquid water glass.
 *
 * Books are the user's own files and stay on this device (IndexedDB). Only tiny metadata
 * (title, author, position, highlights, reader settings) is synced, so the same book added on
 * another phone/PC continues at the same place.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion } from 'motion/react';
import {
  ArrowDownUp,
  BookOpen,
  Check,
  CheckCircle2,
  CloudDownload,
  FileUp,
  House,
  Info,
  LayoutGrid,
  Library,
  List as ListIcon,
  Loader2,
  MoreHorizontal,
  Plus,
  RotateCcw,
  Search,
  ShoppingBag,
  SquarePlus,
  Trash2,
  X,
} from 'lucide-react';
import {
  type LocalBook,
  deleteFile,
  getBook,
  hasStoredFile,
  listBooks,
  listStoredFileKeys,
  readingSecondsToday,
  readingStreakDays,
  updateBook,
} from '../../lib/books/bookStore.ts';
import { naturalCompare, orderVolumes } from '../../lib/books/volumes.ts';
import { enterDeviceFullscreen, exitDeviceFullscreen } from '../../lib/books/deviceFullscreen.ts';
import {
  BookImportError,
  LIBRARY_CHANGED,
  OPEN_BOOKS_EVENT,
  type PendingOpen,
  importBookFile,
  lookupOpenedKey,
  pushDirty,
  rememberOpenedKey,
  syncLibrary,
  takePendingImport,
} from '../../lib/books/bookSync.ts';
import { useBackHandler } from '../../hooks/useBackHandler.ts';
import { navigateTo } from '../../lib/navigation.ts';
import {
  addNativeBooksShortcut,
  isBooksAppLaunch,
  isRunningAsInstalledApp,
  nativeBooksShortcut,
  nativeBooksShortcutMessage,
  rememberBooksUser,
} from '../../lib/books/booksStandalone.ts';
import { fontPlanFor } from '../../lib/books/bookLang.ts';
import { type SharedHint, isAndroidAppShare, readSharedHint, takeSharedBooks } from '../../lib/books/sharedInbox.ts';
import { prefetchFonts } from '../../lib/books/bookFonts.ts';
import BookReader from './BookReader.tsx';
import AddToHomeSheet from './AddToHomeSheet.tsx';
import { StoreDetail, StoreHome, useBookStore } from './BookStoreView.tsx';
import { ThemeSwitcherButton } from './ThemeSwitcherButton.tsx';
import { ShieldCheck } from 'lucide-react';
import type { StoreBook } from '../../lib/books/storeClient.ts';
import './books.css';

interface Props {
  userId: string;
  onClose: () => void;
  /** smoothly open the /khuljasimsim Admin Panel */
  onOpenAdmin?: () => void;
  /** opened as its own page (/books, e.g. from the home-screen icon) instead of over the chats */
  standalone?: boolean;
  /** open the "Add to Home Screen" sheet right away */
  startWithAddToHome?: boolean;
  /** open a specific Store book directly (e.g. from Miko's /book link) */
  initialStoreBookId?: string | null;
}

type Tab = 'home' | 'library' | 'store';
type Filter = 'all' | 'reading' | 'finished' | 'cloud';
type Sort = 'recent' | 'title' | 'author';
type ToastT = { msg: string; type: 'success' | 'error' | 'info' } | null;

const DAILY_GOAL_MIN = 10;
const VIEW_KEY = 'p2p_books_view_v1';

function hueOf(hash: string): number {
  return parseInt(hash.slice(0, 6), 16) % 360;
}

function sizeLabel(bytes: number): string {
  if (bytes > 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function Cover({ book, url, className = '' }: { book: LocalBook; url: string | null; className?: string }) {
  const h = hueOf(book.hash);
  return (
    <div className={`pb-cover ${book.hasFile ? '' : 'is-missing'} ${className}`}>
      {url ? (
        <img src={url} alt="" loading="lazy" draggable={false} />
      ) : (
        <div
          className="pb-gen-cover"
          style={{ background: `linear-gradient(160deg, hsl(${h} 55% 46%), hsl(${(h + 40) % 360} 60% 28%))` }}
        >
          <b>{book.title}</b>
          <small>{book.author}</small>
        </div>
      )}
    </div>
  );
}

export default function P2PBooks({
  userId,
  onClose,
  onOpenAdmin,
  standalone = false,
  startWithAddToHome = false,
  initialStoreBookId = null,
}: Props) {
  const [books, setBooks] = useState<LocalBook[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [tab, setTab] = useState<Tab>(() => (initialStoreBookId ? 'store' : 'home'));
  const [filter, setFilter] = useState<Filter>('all');
  const [sort, setSort] = useState<Sort>('recent');
  const [grid, setGrid] = useState<boolean>(() => {
    try {
      return localStorage.getItem(VIEW_KEY) !== 'list';
    } catch {
      return true;
    }
  });
  const [q, setQ] = useState('');
  const [importing, setImporting] = useState<string | null>(null);
  /** Download progress of a book that is still coming ("Open in P2P Books" from AI Translate). */
  const [dlPct, setDlPct] = useState<number | null | undefined>(undefined);
  const [reading, setReading] = useState<{ book: LocalBook; rect: DOMRect | null } | null>(null);
  const [actionFor, setActionFor] = useState<LocalBook | null>(null);
  const [infoFor, setInfoFor] = useState<LocalBook | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [toast, setToast] = useState<ToastT>(null);
  const [dragOver, setDragOver] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [addHome, setAddHome] = useState(startWithAddToHome);
  // Android app: a book was sent here with Share; one tap hands it over (see sharedInbox.ts)
  const [sharedAsk, setSharedAsk] = useState<SharedHint | null>(null);
  /** R48: book page of a Store book */
  const [storeBook, setStoreBook] = useState<StoreBook | null>(null);
  const openNextPickRef = useRef(false);
  // Inside the installed P2P Books app there is nothing to add.
  // Opened from the P2P Books home-screen icon: it is its own app, so no X (it would open the chats
  // inside the Books app) and Back at the library leaves the app instead of going to the chats.
  const booksApp = standalone && isBooksAppLaunch();
  // Android app 2.1.6+ / Windows app 2.0.3+ add the P2P Books icon themselves (one tap).
  const nativeShortcut = nativeBooksShortcut();
  const showAddHome = booksApp ? false : nativeShortcut ? true : !(standalone && isRunningAsInstalledApp());
  const fileRef = useRef<HTMLInputElement | null>(null);
  const attachForRef = useRef<LocalBook | null>(null);
  const toastTimer = useRef<number | null>(null);
  const coverUrls = useRef(new Map<string, { blob: Blob; url: string }>());
  const glassOn = typeof document !== 'undefined' && document.documentElement.classList.contains('lg-on');

  const showToast = useCallback((msg: string, type: 'success' | 'error' | 'info' = 'info') => {
    setToast({ msg, type });
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 2800);
  }, []);

  const reload = useCallback(async () => {
    try {
      const [list, storedKeys] = await Promise.all([listBooks(userId), listStoredFileKeys(userId)]);
      const reconciled = list.map((b) => {
        if (!b.hasFile && storedKeys.has(b.key)) {
          void updateBook(userId, b.hash, { hasFile: true }, { sync: false }).catch(() => undefined);
          return { ...b, hasFile: true };
        }
        return b;
      });
      setBooks(reconciled);
    } catch {
      showToast('Your library could not be loaded on this browser.', 'error');
    } finally {
      setLoaded(true);
    }
  }, [showToast, userId]);

  const coverUrl = useCallback((b: LocalBook): string | null => {
    if (!b.cover) return null;
    const cached = coverUrls.current.get(b.hash);
    if (cached && cached.blob === b.cover) return cached.url;
    if (cached) URL.revokeObjectURL(cached.url);
    const url = URL.createObjectURL(b.cover);
    coverUrls.current.set(b.hash, { blob: b.cover, url });
    return url;
  }, []);

  useEffect(() => {
    const urls = coverUrls.current;
    return () => {
      for (const { url } of urls.values()) URL.revokeObjectURL(url);
      urls.clear();
    };
  }, []);

  const openReader = useCallback(
    (b: LocalBook, el?: HTMLElement | null) => {
      enterDeviceFullscreen();
      const rect = el?.querySelector('.pb-cover')?.getBoundingClientRect() || el?.getBoundingClientRect() || null;
      if (!b.hasFile) {
        void hasStoredFile(userId, b.hash).then((exists) => {
          if (exists) {
            const healed = { ...b, hasFile: true };
            void updateBook(userId, b.hash, { hasFile: true }, { sync: false }).catch(() => undefined);
            void reload();
            setReading({ book: healed, rect });
            return;
          }
          exitDeviceFullscreen();
          attachForRef.current = b;
          showToast('Add this book’s file from this device to continue where you left off.', 'info');
          fileRef.current?.click();
        });
        return;
      }
      setReading({ book: b, rect });
    },
    [reload, showToast, userId]
  );

  const importFiles = useCallback(
    async (files: File[], source: 'translate' | 'import' | 'store' = 'import', openFirst = false) => {
      let firstBook: LocalBook | null = null;
      let ok = 0;
      for (const f of files) {
        setImporting(f.name);
        try {
          const rec = await importBookFile(userId, f, source);
          const expected = attachForRef.current;
          if (expected && expected.hash !== rec.hash) {
            showToast(`“${f.name}” is a different file, so it was added as a new book.`, 'info');
          }
          firstBook = firstBook || rec;
          ok += 1;
        } catch (err) {
          showToast(err instanceof BookImportError ? err.message : `Could not add “${f.name}”.`, 'error');
        }
      }
      attachForRef.current = null;
      setImporting(null);
      await reload();
      if (ok > 0 && !openFirst) showToast(ok === 1 ? 'Added to your library' : `${ok} books added`, 'success');
      if (openFirst && firstBook) setReading({ book: firstBook, rect: null });
      return firstBook;
    },
    [reload, showToast, userId]
  );

  // First load + sync + "Open in P2P Books" requests
  useEffect(() => {
    rememberBooksUser(userId);
    void reload();
    setSyncing(true);
    void syncLibrary(userId).finally(() => {
      setSyncing(false);
      void reload();
    });
    const onChanged = () => void reload();
    const openRemote = async (p: PendingOpen) => {
      // Added before (same translation): open the saved copy instantly, no download.
      if (p.key) {
        const hash = lookupOpenedKey(userId, p.key);
        const saved = hash ? await getBook(userId, hash).catch(() => undefined) : undefined;
        if (saved && saved.hasFile && !saved.deletedAt) {
          setReading({ book: saved, rect: null });
          return;
        }
      }
      if (!p.fetchFile) return;
      setImporting(p.name || 'book');
      setDlPct(null);
      try {
        const file = await p.fetchFile((pct) => setDlPct(pct));
        setDlPct(undefined);
        const rec = await importFiles([file], p.source, true);
        if (rec && p.key) rememberOpenedKey(userId, p.key, rec.hash);
      } catch (err) {
        setDlPct(undefined);
        setImporting(null);
        showToast(err instanceof Error ? `Could not open the book: ${err.message}` : 'Could not open the book.', 'error');
      }
    };
    const onOpenReq = () => {
      const p = takePendingImport();
      if (!p) return;
      if (p.file) void importFiles([p.file], p.source, true);
      else void openRemote(p);
    };
    onOpenReq();
    window.addEventListener(LIBRARY_CHANGED, onChanged);
    window.addEventListener(OPEN_BOOKS_EVENT, onOpenReq);
    return () => {
      window.removeEventListener(LIBRARY_CHANGED, onChanged);
      window.removeEventListener(OPEN_BOOKS_EVENT, onOpenReq);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId]);

  // Books sent from other apps with Share / "Open with" (Android app, Windows app, installed web app)
  useEffect(() => {
    let alive = true;
    const handle = async (source?: string, n?: number, name?: string) => {
      const urlHint = readSharedHint();
      const hint: SharedHint | null = source
        ? { source, count: Math.max(1, Number(n) || 1), name: String(name || '').slice(0, 160) }
        : urlHint;
      if (hint && isAndroidAppShare(hint)) {
        setSharedAsk(hint);
        return;
      }
      if (hint?.source === 'pwa-failed') {
        showToast('The shared book did not arrive. Tap + to add it from this device.', 'error');
      }
      const files = await takeSharedBooks();
      if (alive && files.length) await importFiles(files, 'import', files.length === 1);
    };
    window.__p2pBooksShared = (source?: string, n?: number, name?: string) => {
      void handle(source, n, name);
      return 'ok';
    };
    void handle();
    return () => {
      alive = false;
      delete window.__p2pBooksShared;
    };
  }, [importFiles, showToast]);

  useBackHandler('books-library', !booksApp, onClose);
  useBackHandler('books-shared', Boolean(sharedAsk), () => setSharedAsk(null));
  useBackHandler('books-action', Boolean(actionFor || infoFor || menuOpen), () => {
    setActionFor(null);
    setInfoFor(null);
    setMenuOpen(false);
  });
  useBackHandler('books-add-home', addHome, () => setAddHome(false));
  useBackHandler('books-store-book', Boolean(storeBook), () => setStoreBook(null));

  // ---------------------------------------------------------------------------
  // Store (R48): the only online part of P2P Books, and only while the Store tab is open.
  // ---------------------------------------------------------------------------
  const importStoreFile = useCallback(
    async (file: File, overrides: { title?: string; author?: string; cover?: Blob | null }) => {
      setImporting(overrides.title || file.name);
      try {
        return await importBookFile(userId, file, 'store', overrides);
      } finally {
        setImporting(null);
        await reload();
      }
    },
    [reload, userId]
  );
  const store = useBookStore({ userId, active: tab === 'store' && !reading, books, importFile: importStoreFile, showToast });
  const openedStoreIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (!initialStoreBookId) {
      openedStoreIdRef.current = null;
      return;
    }
    if (openedStoreIdRef.current === initialStoreBookId) return;
    if (tab !== 'store') setTab('store');
    const list = store.catalog?.books;
    if (list && list.length > 0) {
      const match = list.find((b) => b.id === initialStoreBookId);
      if (match) {
        openedStoreIdRef.current = initialStoreBookId;
        setStoreBook(match);
        return;
      }
    }
    if (store.status === 'ready') {
      openedStoreIdRef.current = initialStoreBookId;
      showToast('That book is not currently available in the Store.', 'info');
    }
  }, [initialStoreBookId, showToast, store.catalog, store.status, tab]);
  const readStoreBook = useCallback((b: LocalBook) => {
    enterDeviceFullscreen();
    setStoreBook(null);
    setReading({ book: b, rect: null });
  }, []);

  const openAddHome = () => {
    if (nativeShortcut) {
      // Inside the Android / Windows app: the app adds the icon itself, no browser needed.
      void addNativeBooksShortcut().then((r) => {
        const msg = nativeBooksShortcutMessage(r);
        if (msg) showToast(msg, r === 'error' ? 'error' : r === 'exists' ? 'info' : 'success');
        else setAddHome(true); // launcher can't pin icons: show the manual steps
      });
      return;
    }
    // The home-screen icon must point at /books, so open the library as its own page first.
    if (!standalone) navigateTo('/books?add=1');
    else setAddHome(true);
  };

  const closeReader = useCallback(() => {
    exitDeviceFullscreen();
    setReading(null);
    void reload();
    // The socket reconnects instantly on close; push the new position right after.
    window.setTimeout(() => void pushDirty(userId).catch(() => undefined), 900);
  }, [reload, userId]);

  // ---------------------------------------------------------------------------
  // Derived lists
  // ---------------------------------------------------------------------------
  const continueBook = useMemo(
    () =>
      books
        .filter((b) => b.status !== 'finished' && b.openedAt > 0)
        .sort((a, b) => b.openedAt - a.openedAt)[0] || null,
    [books]
  );
  // R50: volumes of one book stay together in reading order (1, 2, 3 ...)
  const recentAdded = useMemo(() => orderVolumes(books.slice().sort((a, b) => b.addedAt - a.addedAt)).slice(0, 12), [books]);
  const finishedThisYear = useMemo(() => {
    const y = new Date().getFullYear();
    return books.filter((b) => b.status === 'finished' && new Date(b.updatedAt).getFullYear() === y).length;
  }, [books]);
  const hasCloudOnly = books.some((b) => !b.hasFile);

  // Keep the reading fonts of the books on this device saved for offline use (each font once).
  const langKey = Array.from(
    new Set(books.filter((b) => b.hasFile).flatMap((b) => [b.lang || '', ...(b.langs || [])]).filter(Boolean))
  )
    .sort()
    .join(',');
  useEffect(() => {
    if (!langKey || !navigator.onLine) return;
    const t = window.setTimeout(() => void prefetchFonts(langKey.split(',').map((l) => fontPlanFor(l))).catch(() => undefined), 2500);
    return () => window.clearTimeout(t);
  }, [langKey]);

  const libraryList = useMemo(() => {
    const term = q.trim().toLowerCase();
    let list = books.filter((b) => {
      if (filter === 'reading' && b.status !== 'reading') return false;
      if (filter === 'finished' && b.status !== 'finished') return false;
      if (filter === 'cloud' && b.hasFile) return false;
      if (term && !`${b.title} ${b.author}`.toLowerCase().includes(term)) return false;
      return true;
    });
    list = list.sort((a, b) =>
      sort === 'title'
        ? naturalCompare(a.title, b.title)
        : sort === 'author'
          ? (a.author || '~').localeCompare(b.author || '~')
          : Math.max(b.openedAt, b.addedAt) - Math.max(a.openedAt, a.addedAt)
    );
    return orderVolumes(list);
  }, [books, filter, q, sort]);

  const minutesToday = Math.floor(readingSecondsToday() / 60);
  const streak = readingStreakDays();

  // ---------------------------------------------------------------------------
  // Book actions
  // ---------------------------------------------------------------------------
  const markStatus = async (b: LocalBook, status: 'finished' | 'reading' | 'new') => {
    await updateBook(userId, b.hash, status === 'new' ? { status, progress: 0, location: null } : { status });
    setActionFor(null);
    await reload();
    void pushDirty(userId).catch(() => undefined);
  };
  const removeDownload = async (b: LocalBook) => {
    await deleteFile(userId, b.hash);
    await updateBook(userId, b.hash, { hasFile: false }, { sync: false });
    setActionFor(null);
    await reload();
    showToast('Removed from this device. Your place and highlights are kept.', 'success');
  };
  const deleteEverywhere = async (b: LocalBook) => {
    await deleteFile(userId, b.hash);
    await updateBook(userId, b.hash, { deletedAt: Date.now(), hasFile: false });
    setActionFor(null);
    await reload();
    void pushDirty(userId).catch(() => undefined);
    showToast('Book deleted', 'success');
  };

  const onPick = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    const openFirst = openNextPickRef.current && files.length === 1;
    openNextPickRef.current = false;
    if (files.length) void importFiles(files, 'import', openFirst);
    else attachForRef.current = null;
  };

  // ---------------------------------------------------------------------------
  // Render helpers
  // ---------------------------------------------------------------------------
  const progressText = (b: LocalBook) =>
    b.status === 'finished' ? 'Finished' : b.status === 'new' || b.progress <= 0 ? '' : `${Math.max(1, Math.round(b.progress * 100))}%`;

  const renderTile = (b: LocalBook) => (
    <div className="min-w-0">
      <button type="button" className="pb-press block w-full text-left" onClick={(e) => openReader(b, e.currentTarget)}>
        <Cover book={b} url={coverUrl(b)} />
      </button>
      <div className="flex items-center justify-between gap-1 mt-2 h-6">
        <div className="flex items-center gap-1.5 min-w-0 text-[12px] font-semibold" style={{ color: 'var(--pb-fg-2)' }}>
          {b.status === 'new' && b.progress <= 0 ? <span className="pb-badge-new">NEW</span> : null}
          {b.status === 'finished' ? <CheckCircle2 className="w-3.5 h-3.5 text-[#21c063]" /> : null}
          {!b.hasFile ? <CloudDownload className="w-3.5 h-3.5" /> : null}
          <span className="truncate tabular-nums">{progressText(b)}</span>
        </div>
        <button
          type="button"
          aria-label={`More for ${b.title}`}
          className="pb-press w-7 h-7 -mr-1 rounded-full flex items-center justify-center"
          onClick={() => setActionFor(b)}
        >
          <MoreHorizontal className="w-[18px] h-[18px]" style={{ color: 'var(--pb-fg-2)' }} />
        </button>
      </div>
    </div>
  );

  const renderRow = (b: LocalBook) => (
    <div className="flex items-center gap-3 py-2.5">
      <button type="button" className="pb-press w-[52px] shrink-0" onClick={(e) => openReader(b, e.currentTarget)}>
        <Cover book={b} url={coverUrl(b)} />
      </button>
      <button type="button" className="flex-1 min-w-0 text-left" onClick={(e) => openReader(b, e.currentTarget.previousElementSibling as HTMLElement)}>
        <p className="text-[15px] font-semibold truncate">{b.title}</p>
        <p className="text-[13px] truncate" style={{ color: 'var(--pb-fg-2)' }}>
          {b.author || b.format.toUpperCase()}
        </p>
        <p className="text-[12px] mt-0.5 flex items-center gap-1.5 font-semibold" style={{ color: 'var(--pb-fg-2)' }}>
          {b.status === 'new' && b.progress <= 0 ? <span className="pb-badge-new">NEW</span> : null}
          {!b.hasFile ? <CloudDownload className="w-3.5 h-3.5" /> : null}
          {progressText(b)}
        </p>
      </button>
      <button type="button" aria-label={`More for ${b.title}`} className="pb-press w-9 h-9 rounded-full flex items-center justify-center" onClick={() => setActionFor(b)}>
        <MoreHorizontal className="w-5 h-5" style={{ color: 'var(--pb-fg-2)' }} />
      </button>
    </div>
  );

  const emptyState = (
    <div className="pb-glass rounded-[28px] p-6 text-center">
      <div className="mx-auto mb-3 w-14 h-14 rounded-2xl flex items-center justify-center bg-gradient-to-br from-[#0a84ff] to-[#21c063] text-white shadow-lg">
        <BookOpen className="w-7 h-7" />
      </div>
      <p className="text-[19px] font-bold">Your books, beautifully</p>
      <p className="text-[14px] mt-1 mb-4" style={{ color: 'var(--pb-fg-2)' }}>
        Add EPUB, PDF, MOBI, AZW3, FB2, CBZ or TXT files from this device.
      </p>
      <button type="button" onClick={() => fileRef.current?.click()} className="pb-press pb-pill h-11 px-6 bg-[#0a84ff] text-white font-semibold inline-flex items-center gap-2">
        <Plus className="w-5 h-5" /> Add Books
      </button>
      <p className="text-[12px] mt-4" style={{ color: 'var(--pb-fg-2)' }}>
        Books stay on this device. Only the title, your place and highlights sync, so you can continue on any device by adding the same file.
      </p>
    </div>
  );

  const content = (
    <div
      className={`pb-root ${glassOn ? '' : 'pb-solid'} ${reading ? 'pb-reading' : ''} ${
        actionFor || infoFor || menuOpen || addHome || sharedAsk || storeBook ? 'pb-calm' : ''
      }`}
      onTouchStart={(e) => e.stopPropagation()}
      onTouchMove={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      onDragOver={(e) => {
        if (e.dataTransfer?.types?.includes('Files')) {
          e.preventDefault();
          setDragOver(true);
        }
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragOver(false);
        const files = Array.from(e.dataTransfer?.files || []);
        if (files.length) void importFiles(files);
      }}
    >
      <div className="pb-water" aria-hidden>
        <i />
        <i />
        <i />
      </div>

      <input ref={fileRef} type="file" multiple className="hidden" onChange={onPick} />

      {/* ---------- top bar ---------- */}
      <div className="absolute left-0 right-0 z-10 flex items-center justify-between px-4" style={{ top: 'calc(env(safe-area-inset-top) + 10px)' }}>
        {booksApp ? (
          <span aria-hidden />
        ) : (
          <button type="button" onClick={onClose} aria-label="Close P2P Books" className="pb-glass pb-icon-btn pb-press">
            <X className="w-5 h-5" strokeWidth={2.2} />
          </button>
        )}
        <div className="flex items-center gap-2">
          <ThemeSwitcherButton />
          {onOpenAdmin && (
            <button
              type="button"
              onClick={onOpenAdmin}
              aria-label="Admin Panel"
              title="Admin Panel"
              className="pb-glass pb-pill pb-press h-[44px] px-3 sm:px-3.5 inline-flex items-center gap-1.5 text-[13px] font-semibold cursor-pointer shrink-0"
              style={{ color: 'var(--pb-fg)' }}
            >
              <ShieldCheck className="w-[18px] h-[18px]" />
              <span className="hidden sm:inline">Admin</span>
            </button>
          )}
          {showAddHome && !syncing && !importing && (
            <button
              type="button"
              onClick={openAddHome}
              aria-label="Add P2P Books to Home Screen"
              title="Add to Home Screen"
              className="pb-glass pb-icon-btn pb-press"
            >
              <SquarePlus className="w-[18px] h-[18px]" />
            </button>
          )}
          {(syncing || importing) && (
            <span className="pb-glass pb-pill h-9 px-3 flex items-center gap-1.5 text-[12px] font-semibold max-w-[46vw]">
              <Loader2 className="w-3.5 h-3.5 pb-spin shrink-0" />
              <span className="truncate">
                {importing
                  ? dlPct !== undefined
                    ? dlPct === null
                      ? 'Downloading…'
                      : `Downloading ${dlPct}%`
                    : `Adding ${importing}`
                  : 'Syncing'}
              </span>
            </span>
          )}
          {tab === 'library' && (
            <button type="button" onClick={() => setMenuOpen((v) => !v)} aria-label="Sort and view" className="pb-glass pb-icon-btn pb-press">
              <ArrowDownUp className="w-[18px] h-[18px]" />
            </button>
          )}
        </div>
      </div>

      {/* ---------- pages ---------- */}
      <div className="absolute inset-0 pb-scroll" style={{ paddingTop: 'calc(env(safe-area-inset-top) + 66px)', paddingBottom: 'calc(env(safe-area-inset-bottom) + 110px)' }}>
        <div className="mx-auto w-full max-w-[1100px] px-5">
          <AnimatePresence mode="wait" initial={false}>
            {tab === 'home' ? (
              <motion.div key="home" initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -8 }} transition={{ duration: 0.22 }}>
                <h1 className="text-[34px] font-extrabold tracking-tight mb-4">Home</h1>
                {!loaded ? null : books.length === 0 ? (
                  emptyState
                ) : (
                  <div className="space-y-6">
                    {continueBook && (
                      <section>
                        <h2 className="text-[20px] font-bold mb-3">Continue</h2>
                        <button
                          type="button"
                          className="pb-glass pb-press w-full rounded-[28px] p-4 flex gap-4 text-left"
                          onClick={(e) => openReader(continueBook, e.currentTarget)}
                        >
                          <Cover book={continueBook} url={coverUrl(continueBook)} className="w-[96px] sm:w-[120px] shrink-0" />
                          <div className="flex-1 min-w-0 flex flex-col">
                            <p className="text-[12px] font-bold uppercase tracking-wide" style={{ color: 'var(--pb-accent)' }}>
                              {continueBook.hasFile ? 'Reading' : 'On another device'}
                            </p>
                            <p className="text-[19px] font-bold leading-tight mt-1 line-clamp-2">{continueBook.title}</p>
                            <p className="text-[14px] truncate mt-0.5" style={{ color: 'var(--pb-fg-2)' }}>
                              {continueBook.author}
                            </p>
                            {continueBook.chapter && (
                              <p className="text-[13px] truncate mt-1" style={{ color: 'var(--pb-fg-2)' }}>
                                {continueBook.chapter}
                              </p>
                            )}
                            <div className="mt-auto pt-3">
                              <div className="h-1.5 rounded-full overflow-hidden" style={{ background: 'rgba(127,127,127,.22)' }}>
                                <div className="h-full rounded-full bg-[#0a84ff]" style={{ width: `${Math.max(2, continueBook.progress * 100)}%` }} />
                              </div>
                              <div className="flex items-center justify-between mt-2">
                                <span className="text-[12px] font-semibold tabular-nums" style={{ color: 'var(--pb-fg-2)' }}>
                                  {Math.round(continueBook.progress * 100)}%
                                </span>
                                <span className="pb-pill h-8 px-4 bg-[#0a84ff] text-white text-[13px] font-semibold flex items-center">
                                  {continueBook.hasFile ? 'Resume' : 'Add file'}
                                </span>
                              </div>
                            </div>
                          </div>
                        </button>
                      </section>
                    )}

                    <section className="grid grid-cols-2 gap-3">
                      <div className="pb-glass rounded-[24px] p-4 flex items-center gap-3">
                        <svg width="54" height="54" viewBox="0 0 54 54" className="shrink-0 -rotate-90">
                          <circle cx="27" cy="27" r="22" fill="none" stroke="rgba(127,127,127,.22)" strokeWidth="7" />
                          <circle
                            cx="27"
                            cy="27"
                            r="22"
                            fill="none"
                            stroke="#0a84ff"
                            strokeWidth="7"
                            strokeLinecap="round"
                            strokeDasharray={`${Math.min(1, minutesToday / DAILY_GOAL_MIN) * 138.2} 138.2`}
                          />
                        </svg>
                        <div className="min-w-0">
                          <p className="text-[12px] font-bold uppercase tracking-wide" style={{ color: 'var(--pb-fg-2)' }}>
                            Today
                          </p>
                          <p className="text-[17px] font-bold tabular-nums">
                            {minutesToday} <span className="text-[13px] font-semibold">/ {DAILY_GOAL_MIN} min</span>
                          </p>
                        </div>
                      </div>
                      <div className="pb-glass rounded-[24px] p-4">
                        <p className="text-[12px] font-bold uppercase tracking-wide" style={{ color: 'var(--pb-fg-2)' }}>
                          This year
                        </p>
                        <p className="text-[17px] font-bold">
                          {finishedThisYear} {finishedThisYear === 1 ? 'book' : 'books'} read
                        </p>
                        <p className="text-[12px] font-semibold" style={{ color: 'var(--pb-fg-2)' }}>
                          {streak > 0 ? `${streak}-day streak` : 'Read today to start a streak'}
                        </p>
                      </div>
                    </section>

                    <section>
                      <div className="flex items-center justify-between mb-3">
                        <h2 className="text-[20px] font-bold">Recently Added</h2>
                        <button type="button" className="pb-press text-[15px] font-semibold" style={{ color: 'var(--pb-accent)' }} onClick={() => setTab('library')}>
                          See All
                        </button>
                      </div>
                      <div className="pb-hscroll flex gap-4 -mx-5 px-5 pb-2">
                        {recentAdded.map((b) => (
                          <div key={b.hash} className="w-[118px] sm:w-[140px] shrink-0">
                            {renderTile(b)}
                          </div>
                        ))}
                      </div>
                    </section>
                  </div>
                )}
              </motion.div>
            ) : tab === 'store' ? (
              <motion.div key="store" initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -8 }} transition={{ duration: 0.22 }}>
                <StoreHome store={store} onOpen={setStoreBook} />
              </motion.div>
            ) : (
              <motion.div key="library" initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -8 }} transition={{ duration: 0.22 }}>
                <h1 className="text-[34px] font-extrabold tracking-tight mb-3">Library</h1>
                <div className="relative mb-3">
                  <Search className="w-4 h-4 absolute left-3 top-3" style={{ color: 'var(--pb-fg-2)' }} />
                  <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search your library" className="pb-input" />
                </div>
                <div className="pb-hscroll flex gap-2 mb-4 -mx-5 px-5">
                  {(
                    [
                      ['all', 'All'],
                      ['reading', 'Reading'],
                      ['finished', 'Finished'],
                      ...(hasCloudOnly ? [['cloud', 'Not on this device']] : []),
                    ] as [Filter, string][]
                  ).map(([id, label]) => (
                    <button key={id} type="button" className={`pb-chip pb-press ${filter === id ? 'is-on' : ''}`} onClick={() => setFilter(id)}>
                      {label}
                    </button>
                  ))}
                </div>
                {!loaded ? null : books.length === 0 ? (
                  emptyState
                ) : libraryList.length === 0 ? (
                  <p className="text-center py-10 text-[15px]" style={{ color: 'var(--pb-fg-2)' }}>
                    No books here.
                  </p>
                ) : grid ? (
                  <div className="grid gap-x-4 gap-y-5" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(min(140px, 42vw), 1fr))' }}>
                    {libraryList.map((b) => (
                      <React.Fragment key={b.hash}>{renderTile(b)}</React.Fragment>
                    ))}
                  </div>
                ) : (
                  <div className="pb-glass rounded-[24px] px-4 divide-y divide-[rgba(127,127,127,0.18)]">
                    {libraryList.map((b) => (
                      <React.Fragment key={b.hash}>{renderRow(b)}</React.Fragment>
                    ))}
                  </div>
                )}
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      </div>

      {/* ---------- floating tab bar ---------- */}
      <div className="absolute left-0 right-0 z-10 flex items-center justify-center gap-3 px-4" style={{ bottom: 'calc(env(safe-area-inset-bottom) + 14px)' }}>
        <div className="pb-glass pb-tabbar">
          {(
            [
              ['home', 'Home', <House key="h" className="w-[22px] h-[22px]" />],
              ['library', 'Library', <Library key="l" className="w-[22px] h-[22px]" />],
              ['store', 'Store', <ShoppingBag key="s" className="w-[22px] h-[22px]" />],
            ] as [Tab, string, React.ReactNode][]
          ).map(([id, label, icon]) => (
            <button key={id} type="button" className={`pb-tab pb-press ${tab === id ? 'is-on' : ''}`} onClick={() => setTab(id)}>
              {tab === id && <motion.span layoutId="pb-tab-bubble" className="pb-tab-bubble" transition={{ type: 'spring', stiffness: 480, damping: 34 }} />}
              {icon}
              {label}
            </button>
          ))}
        </div>
        <button type="button" onClick={() => fileRef.current?.click()} aria-label="Add books" className="pb-glass pb-press w-[60px] h-[60px] rounded-full flex items-center justify-center" style={{ color: 'var(--pb-accent)' }}>
          <Plus className="w-7 h-7" strokeWidth={2.4} />
        </button>
      </div>

      {/* ---------- sort / view menu ---------- */}
      <AnimatePresence>
        {menuOpen && (
          <>
            <div className="absolute inset-0 z-20" onClick={() => setMenuOpen(false)} />
            <motion.div
              className="pb-glass pb-glass-strong absolute right-4 z-30 w-[240px] rounded-[22px] overflow-hidden py-1"
              style={{ top: 'calc(env(safe-area-inset-top) + 62px)', transformOrigin: 'top right' }}
              initial={{ opacity: 0, scale: 0.6 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.7 }}
              transition={{ type: 'spring', stiffness: 520, damping: 34 }}
            >
              {(
                [
                  ['grid', 'Grid', <LayoutGrid key="g" className="w-4 h-4" />],
                  ['list', 'List', <ListIcon key="l" className="w-4 h-4" />],
                ] as const
              ).map(([id, label, icon]) => (
                <button
                  key={id}
                  type="button"
                  className="pb-row pb-press justify-between"
                  onClick={() => {
                    setGrid(id === 'grid');
                    try {
                      localStorage.setItem(VIEW_KEY, id);
                    } catch {
                      // ignore
                    }
                  }}
                >
                  <span className="flex items-center gap-2.5">
                    {icon}
                    {label}
                  </span>
                  {(id === 'grid') === grid && <Check className="w-4 h-4" style={{ color: 'var(--pb-accent)' }} />}
                </button>
              ))}
              <div className="h-1.5" style={{ background: 'rgba(127,127,127,.12)' }} />
              {(
                [
                  ['recent', 'Recent'],
                  ['title', 'Title'],
                  ['author', 'Author'],
                ] as [Sort, string][]
              ).map(([id, label]) => (
                <button key={id} type="button" className="pb-row pb-press justify-between" onClick={() => setSort(id)}>
                  {label}
                  {sort === id && <Check className="w-4 h-4" style={{ color: 'var(--pb-accent)' }} />}
                </button>
              ))}
            </motion.div>
          </>
        )}
      </AnimatePresence>

      {/* ---------- a book shared from another app (Android app) ---------- */}
      <AnimatePresence>
        {sharedAsk && (
          <>
            <motion.div
              className="absolute inset-0 z-20"
              style={{ background: 'rgba(0,0,0,.28)' }}
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setSharedAsk(null)}
            />
            <motion.div
              role="dialog"
              aria-label="Add shared book"
              className="pb-glass pb-glass-strong pb-sheet absolute left-1/2 z-30 w-[calc(100%-16px)] max-w-[480px]"
              style={{ bottom: 'calc(env(safe-area-inset-bottom) + 8px)', x: '-50%' }}
              initial={{ y: 60, opacity: 0 }}
              animate={{ y: 0, opacity: 1 }}
              exit={{ y: 60, opacity: 0 }}
              transition={{ type: 'spring', stiffness: 420, damping: 36 }}
            >
              <div className="p-5 text-center">
                <p className="text-[17px] font-bold">Add to P2P Books</p>
                <p className="mt-1 text-[14px] truncate" style={{ color: 'var(--pb-fg-2)' }}>
                  {sharedAsk.count > 1 ? `${sharedAsk.count} books shared with P2P Books` : sharedAsk.name || 'A book was shared with P2P Books'}
                </p>
                <button
                  type="button"
                  className="pb-press pb-pill mt-4 h-11 w-full bg-[#0a84ff] font-semibold text-white"
                  onClick={() => {
                    openNextPickRef.current = true;
                    setSharedAsk(null);
                    fileRef.current?.click();
                  }}
                >
                  {sharedAsk.count > 1 ? `Add ${sharedAsk.count} Books` : 'Add Book'}
                </button>
                <button type="button" className="pb-press mt-2 h-10 w-full text-[15px] font-medium" style={{ color: 'var(--pb-accent)' }} onClick={() => setSharedAsk(null)}>
                  Not now
                </button>
              </div>
            </motion.div>
          </>
        )}
      </AnimatePresence>

      {/* ---------- Store book page ---------- */}
      <AnimatePresence>
        {storeBook && (
          <StoreDetail
            key="store-detail"
            book={storeBook}
            store={store}
            onClose={() => setStoreBook(null)}
            onOpenBook={setStoreBook}
            onRead={readStoreBook}
          />
        )}
      </AnimatePresence>

      {/* ---------- add to home screen ---------- */}
      <AnimatePresence>{addHome && <AddToHomeSheet onClose={() => setAddHome(false)} showToast={showToast} />}</AnimatePresence>

      {/* ---------- book action sheet ---------- */}
      <AnimatePresence>
        {(actionFor || infoFor) && (
          <>
            <motion.div
              className="absolute inset-0 z-20"
              style={{ background: 'rgba(0,0,0,.28)' }}
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => {
                setActionFor(null);
                setInfoFor(null);
              }}
            />
            <motion.div
              className="pb-glass pb-glass-strong pb-sheet absolute left-1/2 z-30 w-[calc(100%-16px)] max-w-[480px]"
              style={{ bottom: 'calc(env(safe-area-inset-bottom) + 8px)', x: '-50%' }}
              initial={{ y: 60, opacity: 0 }}
              animate={{ y: 0, opacity: 1 }}
              exit={{ y: 60, opacity: 0 }}
              transition={{ type: 'spring', stiffness: 420, damping: 36 }}
            >
              {(() => {
                const b = (actionFor || infoFor)!;
                return (
                  <>
                    <div className="flex items-center gap-3 p-4">
                      <Cover book={b} url={coverUrl(b)} className="w-[54px] shrink-0" />
                      <div className="min-w-0 flex-1">
                        <p className="font-bold truncate">{b.title}</p>
                        <p className="text-[13px] truncate" style={{ color: 'var(--pb-fg-2)' }}>
                          {b.author || 'Unknown author'}
                        </p>
                      </div>
                    </div>
                    {infoFor ? (
                      <div className="px-4 pb-4 text-[14px] space-y-1.5">
                        {[
                          ['Format', (b.format || '').toUpperCase()],
                          ['Size', b.sizeBytes ? sizeLabel(b.sizeBytes) : '—'],
                          ['Progress', `${Math.round(b.progress * 100)}%`],
                          ['Highlights', String(b.highlights.filter((h) => !h.d).length)],
                          ['Added', new Date(b.addedAt).toLocaleDateString()],
                          ['On this device', b.hasFile ? 'Yes' : 'No'],
                        ].map(([k, v]) => (
                          <div key={k} className="flex justify-between">
                            <span style={{ color: 'var(--pb-fg-2)' }}>{k}</span>
                            <span className="font-semibold">{v}</span>
                          </div>
                        ))}
                        <p className="text-[12px] pt-2" style={{ color: 'var(--pb-fg-2)' }}>
                          The file is stored only on this device. P2P keeps just the title, your place and highlights.
                        </p>
                      </div>
                    ) : (
                      <div className="pb-3">
                        {!b.hasFile && (
                          <button
                            type="button"
                            className="pb-row pb-press"
                            onClick={() => {
                              attachForRef.current = b;
                              setActionFor(null);
                              fileRef.current?.click();
                            }}
                          >
                            <FileUp className="w-[18px] h-[18px]" /> Add file from this device
                          </button>
                        )}
                        {b.status !== 'finished' ? (
                          <button type="button" className="pb-row pb-press" onClick={() => void markStatus(b, 'finished')}>
                            <CheckCircle2 className="w-[18px] h-[18px]" /> Mark as Finished
                          </button>
                        ) : (
                          <button type="button" className="pb-row pb-press" onClick={() => void markStatus(b, 'reading')}>
                            <BookOpen className="w-[18px] h-[18px]" /> Mark as Still Reading
                          </button>
                        )}
                        {b.progress > 0 && (
                          <button type="button" className="pb-row pb-press" onClick={() => void markStatus(b, 'new')}>
                            <RotateCcw className="w-[18px] h-[18px]" /> Start Over
                          </button>
                        )}
                        <button
                          type="button"
                          className="pb-row pb-press"
                          onClick={() => {
                            setInfoFor(b);
                            setActionFor(null);
                          }}
                        >
                          <Info className="w-[18px] h-[18px]" /> Book Info
                        </button>
                        {b.hasFile && (
                          <button type="button" className="pb-row pb-press" onClick={() => void removeDownload(b)}>
                            <CloudDownload className="w-[18px] h-[18px]" /> Remove from this device
                          </button>
                        )}
                        <button type="button" className="pb-row pb-press text-[#FF3B30]" onClick={() => void deleteEverywhere(b)}>
                          <Trash2 className="w-[18px] h-[18px]" /> Delete from Library
                        </button>
                      </div>
                    )}
                  </>
                );
              })()}
            </motion.div>
          </>
        )}
      </AnimatePresence>

      {dragOver && (
        <div className="absolute inset-3 z-40 rounded-[32px] border-2 border-dashed border-[#0a84ff] flex items-center justify-center pointer-events-none" style={{ background: 'rgba(10,132,255,.08)' }}>
          <p className="pb-glass pb-pill px-5 py-3 font-semibold">Drop books to add them</p>
        </div>
      )}

      {/* ---------- reader ---------- */}
      {reading && (
        <BookReader
          key={reading.book.hash}
          uid={userId}
          book={reading.book}
          coverUrl={coverUrl(reading.book)}
          originRect={reading.rect}
          onClose={closeReader}
          showToast={showToast}
        />
      )}

      {/* ---------- toast ---------- */}
      <AnimatePresence>
        {toast && (
          <motion.div
            className="absolute left-1/2 z-[400] pb-glass pb-glass-strong pb-pill px-4 py-2.5 text-[14px] font-semibold max-w-[92vw] text-center"
            style={{ top: 'calc(env(safe-area-inset-top) + 64px)', x: '-50%', color: toast.type === 'error' ? '#FF3B30' : undefined }}
            initial={{ opacity: 0, y: -12, scale: 0.95 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -10 }}
          >
            {toast.msg}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );

  return createPortal(content, document.body);
}
