import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  BookOpen,
  Check,
  Eye,
  EyeOff,
  ImagePlus,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Star,
  Trash2,
  UploadCloud,
  X,
} from 'lucide-react';
import { adminApiRequest, getAdminToken } from '../lib/api.ts';
import { formatFileSize } from '../lib/validation.ts';
import { useToast } from '../context/ToastContext.tsx';
import { ConfirmDialog } from './ConfirmDialog.tsx';
import type { CompressProgress, CompressResult } from '../lib/books/bookCompress.ts';
import { detectVolumeInText, orderVolumes, volumeMap, type VolumeSource } from '../lib/books/volumes.ts';

/**
 * Admin → Book Store. Books uploaded here appear in every user's P2P Books → Store tab.
 * The book file goes to Backblaze B2 (6 MB chunks, 4 in parallel, each retried), the details
 * and categories are saved on the server.
 */

interface ShopCategory {
  id: string;
  name: string;
  count?: number;
}

interface AdminShopBook {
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
  format: string;
  fileName: string;
  sizeBytes: number;
  coverUrl: string | null;
  tint: string;
  featured: boolean;
  hidden: boolean;
  storage: 'b2' | 'local';
  addedAt: number;
  updatedAt: number;
  updatedBy: string | null;
}

interface CatalogPayload {
  b2Configured: boolean;
  maxBytes: number;
  categories: ShopCategory[];
  books: AdminShopBook[];
}

interface FormState {
  id: string | null; // null = new book
  file: File | null;
  cover: Blob | null;
  coverPreview: string | null;
  removeCover: boolean;
  title: string;
  subtitle: string;
  author: string;
  description: string;
  categoryIds: string[];
  language: string;
  publisher: string;
  published: string;
  pages: string;
  series: string;
  seriesNo: string;
  featured: boolean;
  hidden: boolean;
  // R49: the file is made smaller in the browser before the upload (target 2–5 MB, no visible quality change)
  optimized: CompressResult | null;
  useOptimized: boolean;
  optimizing: CompressProgress | null;
  // R50: where the volume number came from (shown under the Volume field)
  volSource: VolumeSource | null;
}

const BOOK_ACCEPT = '.epub,.pdf,.mobi,.azw3,.azw,.prc,.fb2,.fbz,.cbz,.txt';
const SINGLE_MAX = 8 * 1024 * 1024;
const PARALLEL = 4;

function emptyForm(): FormState {
  return {
    id: null,
    file: null,
    cover: null,
    coverPreview: null,
    removeCover: false,
    title: '',
    subtitle: '',
    author: '',
    description: '',
    categoryIds: [],
    language: '',
    publisher: '',
    published: '',
    pages: '',
    series: '',
    seriesNo: '',
    featured: false,
    hidden: false,
    optimized: null,
    useOptimized: true,
    optimizing: null,
    volSource: null,
  };
}

// ---------------------------------------------------------------------------
// Upload helpers
// ---------------------------------------------------------------------------
function xhrSend(params: {
  method: string;
  url: string;
  body: Blob;
  headers: Record<string, string>;
  onProgress?: (loaded: number) => void;
}): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(params.method, params.url, true);
    xhr.withCredentials = true;
    xhr.setRequestHeader('X-Requested-With', 'XMLHttpRequest');
    const token = getAdminToken();
    if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    for (const [k, v] of Object.entries(params.headers)) xhr.setRequestHeader(k, v);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) params.onProgress?.(Math.min(params.body.size, e.loaded));
    };
    xhr.onload = () => {
      let parsed: Record<string, unknown> = {};
      try {
        parsed = JSON.parse(xhr.responseText || '{}') as Record<string, unknown>;
      } catch {
        // ignore
      }
      if (xhr.status >= 200 && xhr.status < 300 && parsed.ok) {
        params.onProgress?.(params.body.size);
        resolve(parsed);
      } else reject(new Error(String(parsed.error || `Upload failed (${xhr.status}).`)));
    };
    xhr.onerror = () => reject(new Error('Network error. Check the connection and try again.'));
    xhr.onabort = () => reject(new Error('Upload was cancelled.'));
    xhr.send(params.body);
  });
}

async function sha256Hex(file: File): Promise<string> {
  if (!globalThis.crypto?.subtle || file.size > 150 * 1024 * 1024) return '';
  try {
    const d = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
    return Array.from(new Uint8Array(d))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  } catch {
    return '';
  }
}

/** Uploads the book file; returns a sealed token that the create / update call uses. */
async function uploadBookFile(file: File, onProgress: (pct: number) => void): Promise<string> {
  if (file.size <= SINGLE_MAX) {
    const r = await xhrSend({
      method: 'POST',
      url: '/api/khuljasimsim/bookstore/upload/single',
      body: file,
      headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(file.name) },
      onProgress: (l) => onProgress(Math.round((l / file.size) * 100)),
    });
    return String(r.fileToken || '');
  }
  const init = await adminApiRequest<{ uploadId: string; uploadToken: string; chunkSizeBytes: number; totalChunks: number }>(
    '/khuljasimsim/bookstore/upload/init',
    { method: 'POST', body: JSON.stringify({ fileName: file.name, totalSize: file.size }) }
  );
  const shaPromise = sha256Hex(file);
  const loaded = new Array<number>(init.totalChunks).fill(0);
  const sha1s = new Array<string>(init.totalChunks).fill('');
  const report = () => onProgress(Math.min(99, Math.round((loaded.reduce((a, b) => a + b, 0) / file.size) * 100)));
  let next = 0;
  let failed: Error | null = null;
  const worker = async () => {
    while (!failed) {
      const i = next;
      next += 1;
      if (i >= init.totalChunks) return;
      const blob = file.slice(i * init.chunkSizeBytes, Math.min(file.size, (i + 1) * init.chunkSizeBytes));
      let lastErr: unknown = null;
      for (let attempt = 0; attempt < 3 && !failed; attempt += 1) {
        try {
          const r = await xhrSend({
            method: 'POST',
            url: `/api/khuljasimsim/bookstore/upload/${init.uploadId}/part/${i}`,
            body: blob,
            headers: { 'Content-Type': 'application/octet-stream', 'X-Upload-Token': init.uploadToken },
            onProgress: (l) => {
              loaded[i] = l;
              report();
            },
          });
          sha1s[i] = String(r.partSha1 || '');
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
          loaded[i] = 0;
          await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
        }
      }
      if (lastErr) failed = lastErr instanceof Error ? lastErr : new Error('Upload failed.');
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, init.totalChunks) }, worker));
  if (failed) {
    void adminApiRequest(`/khuljasimsim/bookstore/upload/${init.uploadId}`, {
      method: 'DELETE',
      headers: { 'X-Upload-Token': init.uploadToken },
    }).catch(() => undefined);
    throw failed;
  }
  const done = await adminApiRequest<{ fileToken: string }>(`/khuljasimsim/bookstore/upload/${init.uploadId}/complete`, {
    method: 'POST',
    body: JSON.stringify({ uploadToken: init.uploadToken, partSha1s: sha1s, sha256: await shaPromise }),
  });
  onProgress(100);
  return done.fileToken;
}

/** Cover → JPEG (max 720 px wide) + the average colour (used behind the cover in the Store). */
async function prepareCover(blob: Blob): Promise<{ jpeg: Blob; tint: string } | null> {
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.decoding = 'async';
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('Cover image could not be read.'));
      img.src = url;
    });
    const sw = img.naturalWidth;
    const sh = img.naturalHeight;
    if (!sw || !sh) return null;
    const w = Math.min(720, sw);
    const h = Math.round((sh / sw) * w);
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(img, 0, 0, w, h);
    let tint = '';
    try {
      const small = document.createElement('canvas');
      small.width = 8;
      small.height = 8;
      const sctx = small.getContext('2d')!;
      sctx.drawImage(img, 0, 0, 8, 8);
      const d = sctx.getImageData(0, 0, 8, 8).data;
      let r = 0;
      let g = 0;
      let b = 0;
      for (let i = 0; i < d.length; i += 4) {
        r += d[i];
        g += d[i + 1];
        b += d[i + 2];
      }
      const n = d.length / 4;
      tint = `#${[r, g, b].map((v) => Math.round(v / n).toString(16).padStart(2, '0')).join('')}`;
    } catch {
      tint = '';
    }
    const jpeg = await new Promise<Blob | null>((r) => canvas.toBlob((b) => r(b), 'image/jpeg', 0.86));
    return jpeg ? { jpeg, tint } : null;
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------
const inputCls =
  'w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B141A] px-3 py-2 text-sm text-slate-900 dark:text-slate-100 outline-none focus:border-[#00A884]';
const labelCls = 'block text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400 mb-1';

export function AdminBookStoreTab() {
  const { showToast } = useToast();
  const [data, setData] = useState<CatalogPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [form, setForm] = useState<FormState | null>(null);
  const [reading, setReading] = useState(false);
  const [saving, setSaving] = useState<{ step: string; pct: number } | null>(null);
  const [newCat, setNewCat] = useState('');
  const [addingCat, setAddingCat] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<AdminShopBook | null>(null);
  const [confirmCatDelete, setConfirmCatDelete] = useState<ShopCategory | null>(null);
  const [catEdit, setCatEdit] = useState<{ id: string; name: string } | null>(null);
  const [filterCat, setFilterCat] = useState<string>('all');
  const [query, setQuery] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);
  const coverRef = useRef<HTMLInputElement>(null);
  const tintRef = useRef<string>('');

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setData(await adminApiRequest<CatalogPayload>('/khuljasimsim/bookstore'));
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not load the Book Store.', 'error');
    } finally {
      setLoading(false);
    }
  }, [showToast]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const url = form?.coverPreview;
    return () => {
      if (url && url.startsWith('blob:')) URL.revokeObjectURL(url);
    };
  }, [form?.coverPreview]);

  const cats = data?.categories || [];
  const catName = useMemo(() => new Map(cats.map((c) => [c.id, c.name])), [cats]);

  // R50: the volumes of one series are listed together in order 1, 2, 3 ... (same order as the Store)
  const vmap = useMemo(() => volumeMap(data?.books || []), [data]);
  const books = useMemo(() => {
    const q = query.trim().toLowerCase();
    return orderVolumes(
      (data?.books || []).filter(
        (b) =>
          (filterCat === 'all' || (filterCat === 'none' ? b.categoryIds.length === 0 : b.categoryIds.includes(filterCat))) &&
          (!q || `${b.title} ${b.author} ${b.series}`.toLowerCase().includes(q))
      ),
      vmap
    );
  }, [data, filterCat, query, vmap]);
  const seriesNames = useMemo(
    () => Array.from(new Set((data?.books || []).map((b) => b.series || vmap.get(b.id)?.series || '').filter(Boolean))).sort(),
    [data, vmap]
  );

  const compressJobRef = useRef(0);
  const formOpen = !!form;
  useEffect(() => {
    if (!formOpen) compressJobRef.current++; // closing the form cancels a running optimization
  }, [formOpen]);
  const patch = (p: Partial<FormState>) => setForm((f) => (f ? { ...f, ...p } : f));

  const pickFile = async (file: File | null) => {
    if (!file || !form) return;
    if (data && file.size > data.maxBytes) {
      showToast(`Book files can be up to ${formatFileSize(data.maxBytes)}.`, 'error');
      return;
    }
    const job = ++compressJobRef.current;
    const alive = () => compressJobRef.current === job;
    patch({ file, optimized: null, optimizing: null, useOptimized: true });
    setReading(true);
    let detectedFormat: string | null = null;
    try {
      const { readBookDetails } = await import('../lib/books/bookFormats.ts');
      const info = await readBookDetails(file);
      if (!info.format) {
        showToast('This file type is not supported. Use EPUB, PDF, MOBI, AZW3, FB2, CBZ or TXT.', 'error');
        patch({ file: null });
        return;
      }
      detectedFormat = info.format;
      let coverPatch: Partial<FormState> = {};
      if (info.cover) {
        const prepared = await prepareCover(info.cover).catch(() => null);
        if (prepared) {
          tintRef.current = prepared.tint;
          coverPatch = { cover: prepared.jpeg, coverPreview: URL.createObjectURL(prepared.jpeg), removeCover: false };
        }
      }
      setForm((f) => {
        if (!f) return f;
        // Only fill empty fields, so an edit never loses what the admin typed.
        const fill = (cur: string, v: string) => (cur.trim() ? cur : v);
        return {
          ...f,
          file,
          ...(f.cover || f.coverPreview ? {} : coverPatch),
          title: fill(f.title, info.title),
          subtitle: fill(f.subtitle, info.subtitle),
          author: fill(f.author, info.author),
          description: fill(f.description, info.description),
          publisher: fill(f.publisher, info.publisher),
          language: fill(f.language, info.language),
          published: fill(f.published, info.published),
          pages: fill(f.pages, info.pages ? String(info.pages) : ''),
          series: fill(f.series, info.series),
          seriesNo: fill(f.seriesNo, info.seriesNo ? String(info.seriesNo) : ''),
          volSource: f.seriesNo.trim() ? f.volSource : info.seriesNo ? 'file' : null,
        };
      });
      // R50: volume number from the book file (EPUB series data, FB2 sequence), the title or the file name
      try {
        const { detectVolumeForUpload } = await import('../lib/books/volumes.ts');
        const vol = await detectVolumeForUpload(file, info.format, info.title, data?.books || []);
        if (vol && alive()) {
          setForm((f) => {
            if (!f || f.file !== file || f.seriesNo.trim()) return f;
            return { ...f, series: f.series.trim() ? f.series : vol.series, seriesNo: String(vol.no), volSource: vol.source };
          });
        }
      } catch {
        // detection is only a help: the admin can always type the volume
      }
    } finally {
      setReading(false);
    }
    if (detectedFormat && ['epub', 'cbz', 'pdf', 'fb2'].includes(detectedFormat)) void optimizeFile(file, detectedFormat, job);
  };

  // R49: shrink the book (lossless repack first, then only oversized images) while the admin fills the form
  const optimizeFile = async (file: File, format: string, job: number) => {
    const alive = () => compressJobRef.current === job;
    setForm((f) => (f && f.file === file ? { ...f, optimizing: { pct: 0, label: 'Optimizing' } } : f));
    let last = 0;
    const { compressBook } = await import('../lib/books/bookCompress.ts');
    const result = await compressBook(
      file,
      format as Parameters<typeof compressBook>[1],
      (p) => {
        const now = Date.now();
        if (now - last < 120 || !alive()) return;
        last = now;
        setForm((f) => (f && f.file === file ? { ...f, optimizing: p } : f));
      },
      () => !alive()
    );
    if (!alive()) return;
    setForm((f) => (f && f.file === file ? { ...f, optimizing: null, optimized: result && result.after < result.before ? result : null } : f));
  };

  const pickCover = async (file: File | null) => {
    if (!file) return;
    const prepared = await prepareCover(file).catch(() => null);
    if (!prepared) {
      showToast('This image could not be used as a cover.', 'error');
      return;
    }
    tintRef.current = prepared.tint;
    patch({ cover: prepared.jpeg, coverPreview: URL.createObjectURL(prepared.jpeg), removeCover: false });
  };

  const addCategory = async () => {
    const name = newCat.trim();
    if (!name) return;
    setAddingCat(true);
    try {
      const r = await adminApiRequest<{ category: ShopCategory; categories: ShopCategory[] }>('/khuljasimsim/bookstore/categories', {
        method: 'POST',
        body: JSON.stringify({ name }),
      });
      setData((d) =>
        d ? { ...d, categories: r.categories.map((c) => ({ ...c, count: d.categories.find((x) => x.id === c.id)?.count || 0 })) } : d
      );
      setForm((f) => (f && !f.categoryIds.includes(r.category.id) ? { ...f, categoryIds: [...f.categoryIds, r.category.id] } : f));
      setNewCat('');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not add the category.', 'error');
    } finally {
      setAddingCat(false);
    }
  };

  const saveCategories = async (next: ShopCategory[]) => {
    try {
      await adminApiRequest('/khuljasimsim/bookstore/categories', {
        method: 'PUT',
        body: JSON.stringify({ categories: next.map(({ id, name }) => ({ id, name })) }),
      });
      await load();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not save categories.', 'error');
    }
  };

  const moveCat = (idx: number, dir: -1 | 1) => {
    const next = [...cats];
    const j = idx + dir;
    if (j < 0 || j >= next.length) return;
    [next[idx], next[j]] = [next[j], next[idx]];
    setData((d) => (d ? { ...d, categories: next } : d));
    void saveCategories(next);
  };

  const openEdit = (b: AdminShopBook) => {
    tintRef.current = '';
    setForm({
      ...emptyForm(),
      id: b.id,
      coverPreview: b.coverUrl,
      title: b.title,
      subtitle: b.subtitle,
      author: b.author,
      description: b.description,
      categoryIds: b.categoryIds,
      language: b.language,
      publisher: b.publisher,
      published: b.published,
      pages: b.pages ? String(b.pages) : '',
      series: b.series,
      seriesNo: b.seriesNo ? String(b.seriesNo) : '',
      featured: b.featured,
      hidden: b.hidden,
    });
  };

  const submit = async () => {
    if (!form || saving) return;
    if (!form.id && !form.file) {
      showToast('Choose the book file first.', 'error');
      return;
    }
    if (!form.title.trim()) {
      showToast('Enter the book title.', 'error');
      return;
    }
    let fileToken = '';
    let saved = false;
    try {
      if (form.file) {
        const uploadFile = form.useOptimized && form.optimized ? form.optimized.file : form.file;
        setSaving({ step: 'Uploading book', pct: 0 });
        fileToken = await uploadBookFile(uploadFile, (pct) => setSaving({ step: 'Uploading book', pct }));
      }
      setSaving({ step: 'Saving details', pct: 100 });
      const meta = {
        title: form.title,
        subtitle: form.subtitle,
        author: form.author,
        description: form.description,
        categoryIds: form.categoryIds,
        language: form.language,
        publisher: form.publisher,
        published: form.published,
        pages: Number(form.pages) || 0,
        series: form.series,
        seriesNo: Number(form.seriesNo) || null,
        featured: form.featured,
        hidden: form.hidden,
        ...(fileToken ? { fileToken } : {}),
        ...(form.removeCover ? { removeCover: true } : {}),
      };
      const r = form.id
        ? await adminApiRequest<{ book: AdminShopBook }>(`/khuljasimsim/bookstore/books/${form.id}`, {
            method: 'PATCH',
            body: JSON.stringify(meta),
          })
        : await adminApiRequest<{ book: AdminShopBook }>('/khuljasimsim/bookstore/books', {
            method: 'POST',
            body: JSON.stringify(meta),
          });
      saved = true;
      if (form.cover) {
        setSaving({ step: 'Saving cover', pct: 100 });
        try {
          await xhrSend({
            method: 'PUT',
            url: `/api/khuljasimsim/bookstore/books/${r.book.id}/cover`,
            body: form.cover,
            headers: { 'Content-Type': 'image/jpeg', 'X-Cover-Tint': tintRef.current || '' },
          });
        } catch (err) {
          showToast(`Book saved, but the cover failed: ${err instanceof Error ? err.message : 'error'}`, 'error');
        }
      }
      showToast(form.id ? 'Book updated.' : 'Book added to the Store.', 'success');
      setForm(null);
      await load();
    } catch (err) {
      if (fileToken && !saved) {
        void adminApiRequest('/khuljasimsim/bookstore/upload/discard', {
          method: 'POST',
          body: JSON.stringify({ fileToken }),
        }).catch(() => undefined);
      }
      showToast(err instanceof Error ? err.message : 'Could not save the book.', 'error');
    } finally {
      setSaving(null);
    }
  };

  const toggleHidden = async (b: AdminShopBook) => {
    try {
      await adminApiRequest(`/khuljasimsim/bookstore/books/${b.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ hidden: !b.hidden }),
      });
      await load();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not update the book.', 'error');
    }
  };

  const doDelete = async (b: AdminShopBook) => {
    setConfirmDelete(null);
    try {
      await adminApiRequest(`/khuljasimsim/bookstore/books/${b.id}`, { method: 'DELETE' });
      showToast('Book removed from the Store.', 'success');
      await load();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not delete the book.', 'error');
    }
  };

  // ------------------------------------------------------------------ UI
  const chip = (active: boolean) =>
    `px-3 py-1.5 rounded-full text-xs font-semibold border text-left whitespace-normal break-words max-w-full ${
      active
        ? 'bg-[#00A884] text-white border-[#00A884]'
        : 'bg-white dark:bg-[#111B21] text-slate-700 dark:text-slate-200 border-slate-200 dark:border-slate-700 hover:border-[#00A884]'
    }`;

  return (
    <div className="space-y-6" data-admin-bookstore>
      <div className="p-4 sm:p-5 rounded-2xl bg-white dark:bg-[#111B21] border border-slate-200 dark:border-slate-800 flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div className="space-y-1">
          <h2 className="text-base font-display font-bold text-slate-900 dark:text-white flex items-center gap-2">
            <BookOpen className="w-5 h-5 text-[#00A884]" />
            P2P Books · Store
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
            Books added here appear for every user in <strong>P2P Books → Store</strong>. Only add books you have the right to
            share (public domain / free licence). Files are stored in Backblaze B2.
          </p>
        </div>
        <div className="flex items-center gap-2.5 shrink-0">
          <span
            className={`px-3 py-1.5 rounded-lg text-[11px] font-mono font-semibold border ${
              data?.b2Configured
                ? 'bg-emerald-50 dark:bg-emerald-950/30 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800/60'
                : 'bg-amber-50 dark:bg-amber-950/30 text-amber-700 dark:text-amber-300 border-amber-200 dark:border-amber-800/60'
            }`}
          >
            {data?.b2Configured ? 'Backblaze B2' : 'Local disk (B2 not configured)'}
          </span>
          <button
            type="button"
            onClick={() => void load()}
            disabled={loading}
            className="px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-semibold hover:bg-slate-50 dark:hover:bg-[#202C33] inline-flex items-center gap-1.5"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} /> Refresh
          </button>
          <button
            type="button"
            data-bookstore-add
            onClick={() => {
              tintRef.current = '';
              setForm(emptyForm());
            }}
            className="px-3 py-2 rounded-xl bg-[#00A884] text-white text-xs font-semibold inline-flex items-center gap-1.5 hover:bg-[#029273]"
          >
            <Plus className="w-3.5 h-3.5" /> Add book
          </button>
        </div>
      </div>

      {/* Categories */}
      <div className="p-4 sm:p-5 rounded-2xl bg-white dark:bg-[#111B21] border border-slate-200 dark:border-slate-800 space-y-3">
        <div className="flex items-center justify-between gap-3">
          <h3 className="text-sm font-bold text-slate-900 dark:text-white">Categories</h3>
          <span className="text-[11px] text-slate-500">Shown in this order in the Store. Names of any length are shown in full.</span>
        </div>
        {cats.length === 0 ? (
          <p className="text-xs text-slate-500">No categories yet. Create them while adding a book.</p>
        ) : (
          <ul className="divide-y divide-slate-100 dark:divide-slate-800">
            {cats.map((c, idx) => (
              <li key={c.id} className="py-2 flex items-start gap-2">
                <div className="flex-1 min-w-0">
                  {catEdit?.id === c.id ? (
                    <div className="flex gap-2">
                      <input
                        className={inputCls}
                        value={catEdit.name}
                        maxLength={200}
                        autoFocus
                        onChange={(e) => setCatEdit({ id: c.id, name: e.target.value })}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && catEdit.name.trim()) {
                            const next = cats.map((x) => (x.id === c.id ? { ...x, name: catEdit.name.trim() } : x));
                            setCatEdit(null);
                            void saveCategories(next);
                          }
                        }}
                      />
                      <button
                        type="button"
                        className="px-2 rounded-lg bg-[#00A884] text-white"
                        aria-label="Save category name"
                        onClick={() => {
                          if (!catEdit.name.trim()) return;
                          const next = cats.map((x) => (x.id === c.id ? { ...x, name: catEdit.name.trim() } : x));
                          setCatEdit(null);
                          void saveCategories(next);
                        }}
                      >
                        <Check className="w-4 h-4" />
                      </button>
                    </div>
                  ) : (
                    <p className="text-sm text-slate-800 dark:text-slate-100 break-words whitespace-normal">
                      {c.name} <span className="text-[11px] text-slate-400">· {c.count || 0} books</span>
                    </p>
                  )}
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <button type="button" aria-label="Move up" onClick={() => moveCat(idx, -1)} disabled={idx === 0} className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-[#202C33] disabled:opacity-30">
                    <ArrowUp className="w-3.5 h-3.5" />
                  </button>
                  <button type="button" aria-label="Move down" onClick={() => moveCat(idx, 1)} disabled={idx === cats.length - 1} className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-[#202C33] disabled:opacity-30">
                    <ArrowDown className="w-3.5 h-3.5" />
                  </button>
                  <button type="button" aria-label="Rename" onClick={() => setCatEdit({ id: c.id, name: c.name })} className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-[#202C33]">
                    <Pencil className="w-3.5 h-3.5" />
                  </button>
                  <button type="button" aria-label="Delete category" onClick={() => setConfirmCatDelete(c)} className="p-1.5 rounded-lg hover:bg-red-50 dark:hover:bg-red-950/30 text-red-600">
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* Books */}
      <div className="p-4 sm:p-5 rounded-2xl bg-white dark:bg-[#111B21] border border-slate-200 dark:border-slate-800 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center gap-3 justify-between">
          <h3 className="text-sm font-bold text-slate-900 dark:text-white">Books ({data?.books.length || 0})</h3>
          <input className={`${inputCls} sm:max-w-xs`} placeholder="Search title or author" value={query} onChange={(e) => setQuery(e.target.value)} />
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="button" className={chip(filterCat === 'all')} onClick={() => setFilterCat('all')}>All</button>
          {cats.map((c) => (
            <button key={c.id} type="button" className={chip(filterCat === c.id)} onClick={() => setFilterCat(c.id)}>
              {c.name}
            </button>
          ))}
          <button type="button" className={chip(filterCat === 'none')} onClick={() => setFilterCat('none')}>No category</button>
        </div>
        {loading && !data ? (
          <div className="py-10 flex justify-center"><Loader2 className="w-5 h-5 animate-spin text-slate-400" /></div>
        ) : books.length === 0 ? (
          <p className="text-xs text-slate-500 py-6 text-center">No books here yet.</p>
        ) : (
          <ul className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {books.map((b) => (
              <li key={b.id} data-bookstore-row={b.id} className={`flex gap-3 p-3 rounded-xl border border-slate-200 dark:border-slate-800 ${b.hidden ? 'opacity-60' : ''}`}>
                <div className="w-14 h-20 rounded-md overflow-hidden bg-slate-100 dark:bg-slate-800 shrink-0 flex items-center justify-center" style={b.tint ? { background: b.tint } : undefined}>
                  {b.coverUrl ? <img src={b.coverUrl} alt="" className="w-full h-full object-cover" loading="lazy" /> : <BookOpen className="w-5 h-5 text-slate-400" />}
                </div>
                <div className="flex-1 min-w-0 space-y-1">
                  <p className="text-sm font-semibold text-slate-900 dark:text-white break-words">
                    {b.featured && <Star className="inline w-3.5 h-3.5 text-amber-500 mr-1 -mt-0.5" />}
                    {b.title}
                  </p>
                  {b.author && <p className="text-xs text-slate-500 break-words">{b.author}</p>}
                  {(() => {
                    const v = vmap.get(b.id);
                    if (!v || !Number.isFinite(v.no)) return null;
                    return (
                      <p className="text-[11px] font-semibold text-indigo-500 break-words" data-bookstore-row-volume={v.no}>
                        Volume {v.no} · {v.series}
                        {!b.seriesNo ? ' (from the title)' : ''}
                      </p>
                    );
                  })()}
                  <p className="text-[11px] text-slate-400">
                    {b.format.toUpperCase()} · {formatFileSize(b.sizeBytes)} · {b.storage === 'b2' ? 'B2' : 'local'}
                    {b.hidden ? ' · hidden' : ''}
                  </p>
                  {b.categoryIds.length > 0 && (
                    <p className="text-[11px] text-[#00A884] break-words">{b.categoryIds.map((id) => catName.get(id)).filter(Boolean).join(' · ')}</p>
                  )}
                  <div className="flex gap-1 pt-1">
                    <button type="button" onClick={() => openEdit(b)} className="px-2 py-1 rounded-lg border border-slate-200 dark:border-slate-700 text-[11px] font-semibold inline-flex items-center gap-1">
                      <Pencil className="w-3 h-3" /> Edit
                    </button>
                    <button type="button" onClick={() => void toggleHidden(b)} className="px-2 py-1 rounded-lg border border-slate-200 dark:border-slate-700 text-[11px] font-semibold inline-flex items-center gap-1">
                      {b.hidden ? <Eye className="w-3 h-3" /> : <EyeOff className="w-3 h-3" />} {b.hidden ? 'Show' : 'Hide'}
                    </button>
                    <button type="button" onClick={() => setConfirmDelete(b)} className="px-2 py-1 rounded-lg border border-red-200 dark:border-red-900 text-red-600 text-[11px] font-semibold inline-flex items-center gap-1">
                      <Trash2 className="w-3 h-3" /> Delete
                    </button>
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* Add / edit form */}
      {form && (
        <div className="fixed inset-0 z-[80] bg-black/50 flex items-end sm:items-center justify-center p-0 sm:p-4" data-bookstore-form>
          <div className="w-full sm:max-w-3xl max-h-[94vh] overflow-y-auto rounded-t-2xl sm:rounded-2xl bg-white dark:bg-[#111B21] border border-slate-200 dark:border-slate-800 shadow-2xl">
            <div className="sticky top-0 z-10 flex items-center justify-between px-5 py-3 border-b border-slate-100 dark:border-slate-800 bg-white/95 dark:bg-[#111B21]/95 backdrop-blur">
              <h3 className="text-sm font-bold text-slate-900 dark:text-white">{form.id ? 'Edit book' : 'Add a book to the Store'}</h3>
              <button type="button" aria-label="Close" disabled={!!saving} onClick={() => setForm(null)} className="p-1.5 rounded-full hover:bg-slate-100 dark:hover:bg-[#202C33]">
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 grid gap-5 sm:grid-cols-[160px_1fr]">
              <div className="space-y-2">
                <div className="aspect-[2/3] w-full rounded-lg overflow-hidden bg-slate-100 dark:bg-slate-800 flex items-center justify-center border border-slate-200 dark:border-slate-700">
                  {form.coverPreview && !form.removeCover ? (
                    <img src={form.coverPreview} alt="Cover" className="w-full h-full object-cover" />
                  ) : (
                    <BookOpen className="w-8 h-8 text-slate-400" />
                  )}
                </div>
                <input ref={coverRef} type="file" accept="image/jpeg,image/png,image/webp" className="hidden" onChange={(e) => { void pickCover(e.target.files?.[0] || null); e.target.value = ''; }} />
                <button type="button" onClick={() => coverRef.current?.click()} className="w-full px-2 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-[11px] font-semibold inline-flex items-center justify-center gap-1">
                  <ImagePlus className="w-3.5 h-3.5" /> {form.coverPreview ? 'Change cover' : 'Add cover'}
                </button>
                {form.coverPreview && !form.removeCover && form.id && !form.cover && (
                  <button type="button" onClick={() => patch({ removeCover: true })} className="w-full text-[11px] text-red-600">Remove cover</button>
                )}
              </div>

              <div className="space-y-3">
                <div>
                  <span className={labelCls}>Book file {form.id ? '(optional: replace)' : ''}</span>
                  <input ref={fileRef} type="file" accept={BOOK_ACCEPT} className="hidden" data-bookstore-file onChange={(e) => { void pickFile(e.target.files?.[0] || null); e.target.value = ''; }} />
                  <button type="button" onClick={() => fileRef.current?.click()} className="w-full px-3 py-3 rounded-xl border-2 border-dashed border-slate-300 dark:border-slate-700 text-xs text-slate-600 dark:text-slate-300 inline-flex items-center justify-center gap-2 hover:border-[#00A884]">
                    {reading ? <Loader2 className="w-4 h-4 animate-spin" /> : <UploadCloud className="w-4 h-4" />}
                    {form.file ? `${form.file.name} · ${formatFileSize(form.file.size)}` : 'Choose EPUB, PDF, MOBI, AZW3, FB2, CBZ or TXT (up to 300 MB)'}
                  </button>
                  <p className="text-[11px] text-slate-400 mt-1">Title, author, description and cover are filled in from the file when available.</p>
                  {form.file && form.optimizing && (
                    <div className="mt-2 rounded-xl bg-slate-50 dark:bg-[#202C33] px-3 py-2" data-bookstore-optimizing>
                      <div className="flex items-center justify-between text-[11px] text-slate-600 dark:text-slate-300">
                        <span className="inline-flex items-center gap-1.5"><Loader2 className="w-3 h-3 animate-spin" /> Making the file smaller · {form.optimizing.label}</span>
                        <span className="tabular-nums">{form.optimizing.pct}%</span>
                      </div>
                      <div className="mt-1.5 h-1 rounded-full bg-slate-200 dark:bg-slate-700 overflow-hidden">
                        <div className="h-full bg-[#00A884] transition-[width] duration-200" style={{ width: `${form.optimizing.pct}%` }} />
                      </div>
                    </div>
                  )}
                  {form.file && !form.optimizing && form.optimized && (
                    <label className="mt-2 flex items-start gap-2 rounded-xl bg-emerald-50 dark:bg-emerald-900/20 border border-emerald-200 dark:border-emerald-800 px-3 py-2 text-[11px] text-emerald-900 dark:text-emerald-200 cursor-pointer" data-bookstore-optimized>
                      <input type="checkbox" className="mt-0.5 accent-[#00A884]" checked={form.useOptimized} onChange={(e) => patch({ useOptimized: e.target.checked })} />
                      <span>
                        <b>Upload the smaller file: {formatFileSize(form.optimized.before)} → {formatFileSize(form.optimized.after)}</b>
                        <span className="block text-emerald-800/80 dark:text-emerald-300/80">{form.optimized.note}</span>
                      </span>
                    </label>
                  )}
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="sm:col-span-2"><span className={labelCls}>Title *</span><input className={inputCls} value={form.title} maxLength={300} onChange={(e) => patch({ title: e.target.value })} data-bookstore-title /></label>
                  <label className="sm:col-span-2"><span className={labelCls}>Subtitle</span><input className={inputCls} value={form.subtitle} maxLength={300} onChange={(e) => patch({ subtitle: e.target.value })} /></label>
                  <label><span className={labelCls}>Author</span><input className={inputCls} value={form.author} maxLength={200} onChange={(e) => patch({ author: e.target.value })} data-bookstore-author /></label>
                  <label><span className={labelCls}>Publisher</span><input className={inputCls} value={form.publisher} maxLength={160} onChange={(e) => patch({ publisher: e.target.value })} /></label>
                  <label><span className={labelCls}>Language</span><input className={inputCls} value={form.language} maxLength={40} placeholder="e.g. English" onChange={(e) => patch({ language: e.target.value })} /></label>
                  <label><span className={labelCls}>Released</span><input className={inputCls} value={form.published} maxLength={40} placeholder="e.g. 1895 or 2024-05-01" onChange={(e) => patch({ published: e.target.value })} /></label>
                  <label><span className={labelCls}>Pages</span><input className={inputCls} value={form.pages} inputMode="numeric" onChange={(e) => patch({ pages: e.target.value.replace(/[^\d]/g, '').slice(0, 6) })} /></label>
                  <div className="sm:col-span-2" data-bookstore-volume-box>
                    <div className="grid grid-cols-[1fr_96px] gap-2">
                      <label>
                        <span className={labelCls}>Series / book name</span>
                        <input className={inputCls} value={form.series} maxLength={200} list="bookstore-series-names" placeholder="e.g. One Piece" onChange={(e) => patch({ series: e.target.value })} data-bookstore-series />
                      </label>
                      <label>
                        <span className={labelCls}>Volume</span>
                        <input className={inputCls} value={form.seriesNo} inputMode="decimal" placeholder="1, 2, 3…" onChange={(e) => patch({ seriesNo: e.target.value.replace(/[^\d.]/g, '').slice(0, 5), volSource: 'admin' })} data-bookstore-volume />
                      </label>
                    </div>
                    <datalist id="bookstore-series-names">
                      {seriesNames.map((n) => (
                        <option key={n} value={n} />
                      ))}
                    </datalist>
                    {(() => {
                      if (form.seriesNo.trim()) {
                        const from = form.volSource === 'file' ? 'the book file' : form.volSource === 'title' ? 'the title' : form.volSource === 'filename' ? 'the file name' : '';
                        return (
                          <p className="mt-1 text-[11px] text-[#00A884]" data-bookstore-volume-hint={form.volSource || 'admin'}>
                            {from ? `Volume ${form.seriesNo} found in ${from}. Change it if it is wrong.` : `Volume ${form.seriesNo}.`} The Store shows the volumes of “{form.series.trim() || form.title.trim() || 'this series'}” in order 1, 2, 3…
                          </p>
                        );
                      }
                      const guess = detectVolumeInText(form.title) || (form.file ? detectVolumeInText(form.file.name) : null);
                      if (guess) {
                        return (
                          <p className="mt-1 text-[11px] text-slate-500 flex flex-wrap items-center gap-2" data-bookstore-volume-hint="suggest">
                            <span>Looks like volume {guess.no} of “{guess.series}”.</span>
                            <button type="button" className="px-2 py-0.5 rounded-md bg-[#00A884] text-white font-semibold" onClick={() => patch({ series: form.series.trim() ? form.series : guess.series, seriesNo: String(guess.no), volSource: 'title' })} data-bookstore-volume-use>
                              Use
                            </button>
                          </p>
                        );
                      }
                      return (
                        <p className="mt-1 text-[11px] text-slate-500" data-bookstore-volume-hint="none">
                          Part of a series with several volumes? Type the same series name for every volume and its number here — the Store shows them in order 1, 2, 3…, whatever order you upload them in.
                        </p>
                      );
                    })()}
                  </div>
                  <label className="sm:col-span-2"><span className={labelCls}>Description</span><textarea className={`${inputCls} min-h-[120px]`} value={form.description} maxLength={8000} onChange={(e) => patch({ description: e.target.value })} data-bookstore-desc /></label>
                </div>

                <div>
                  <span className={labelCls}>Categories (tap to select · create new ones below)</span>
                  <div className="flex flex-wrap gap-2 mb-2">
                    {cats.length === 0 && <span className="text-[11px] text-slate-400">No categories yet.</span>}
                    {cats.map((c) => {
                      const on = form.categoryIds.includes(c.id);
                      return (
                        <button
                          key={c.id}
                          type="button"
                          data-bookstore-cat={c.name}
                          className={chip(on)}
                          onClick={() => patch({ categoryIds: on ? form.categoryIds.filter((x) => x !== c.id) : [...form.categoryIds, c.id] })}
                        >
                          {on && <Check className="inline w-3 h-3 mr-1 -mt-0.5" />}
                          {c.name}
                        </button>
                      );
                    })}
                  </div>
                  <div className="flex gap-2">
                    <input
                      className={inputCls}
                      value={newCat}
                      maxLength={200}
                      placeholder="New category name (any length)"
                      data-bookstore-newcat
                      onChange={(e) => setNewCat(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          void addCategory();
                        }
                      }}
                    />
                    <button type="button" disabled={!newCat.trim() || addingCat} onClick={() => void addCategory()} className="px-3 rounded-xl bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 text-xs font-semibold inline-flex items-center gap-1 disabled:opacity-40" data-bookstore-addcat>
                      {addingCat ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Plus className="w-3.5 h-3.5" />} Add
                    </button>
                  </div>
                </div>

                <div className="flex flex-wrap gap-4 text-xs text-slate-700 dark:text-slate-200">
                  <label className="inline-flex items-center gap-2"><input type="checkbox" checked={form.featured} onChange={(e) => patch({ featured: e.target.checked })} /> Featured (shown at the top)</label>
                  <label className="inline-flex items-center gap-2"><input type="checkbox" checked={form.hidden} onChange={(e) => patch({ hidden: e.target.checked })} /> Hidden from users</label>
                </div>
              </div>
            </div>

            <div className="sticky bottom-0 px-5 py-3 border-t border-slate-100 dark:border-slate-800 bg-white/95 dark:bg-[#111B21]/95 backdrop-blur flex items-center gap-3">
              {saving ? (
                <div className="flex-1">
                  <div className="flex justify-between text-[11px] text-slate-500 mb-1">
                    <span>{saving.step}…</span>
                    <span>{saving.pct}%</span>
                  </div>
                  <div className="h-1.5 rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
                    <div className="h-full bg-[#00A884] transition-[width] duration-200" style={{ width: `${saving.pct}%` }} />
                  </div>
                </div>
              ) : (
                <div className="flex-1" />
              )}
              <button type="button" disabled={!!saving} onClick={() => setForm(null)} className="px-4 py-2 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-semibold">Cancel</button>
              <button type="button" disabled={!!saving || reading || !!form.optimizing} onClick={() => void submit()} data-bookstore-save className="px-4 py-2 rounded-xl bg-[#00A884] text-white text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-50">
                {saving || form.optimizing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <UploadCloud className="w-3.5 h-3.5" />}
                {form.optimizing ? 'Optimizing…' : form.id ? 'Save changes' : 'Publish to Store'}
              </button>
            </div>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={!!confirmDelete}
        title="Remove this book from the Store?"
        description={`"${confirmDelete?.title || ''}" will disappear from the Store and its file will be deleted from storage. Users who already downloaded it keep their copy.`}
        confirmLabel="Remove"
        destructive
        onConfirm={() => confirmDelete && void doDelete(confirmDelete)}
        onCancel={() => setConfirmDelete(null)}
      />
      <ConfirmDialog
        open={!!confirmCatDelete}
        title="Delete this category?"
        description={`"${confirmCatDelete?.name || ''}" will be removed. Its books stay in the Store.`}
        confirmLabel="Delete"
        destructive
        onConfirm={() => {
          const c = confirmCatDelete;
          setConfirmCatDelete(null);
          if (c) void saveCategories(cats.filter((x) => x.id !== c.id));
        }}
        onCancel={() => setConfirmCatDelete(null)}
      />
    </div>
  );
}
