/**
 * P2P Books — books sent from other apps with the system Share / "Open with" menu.
 *
 * Every platform hands the files over in its own way; this module turns them into File objects
 * that the library imports like any picked file (the files never leave the device):
 *
 *  - Installed web app (Android Chrome): the web app manifest has a `share_target`. The service
 *    worker (public/push-sw.js) receives the POST, keeps the files in the Cache Storage inbox
 *    "p2p-share-inbox-v1" and opens /books?shared=pwa.
 *  - Android app (2.1.7+): "P2P Books" (when its home-screen icon was added) or "p2p" appears in
 *    the share sheet. The app keeps the files and opens /books?shared=native&n=..&name=..; the
 *    library shows one "Add" button, and the file picker it opens returns the shared files
 *    straight away (Android only lets a page open the picker after a tap).
 *  - Windows app (2.0.4+): Explorer "Open with" / "Send to → P2P Books". The app serves the files
 *    on https://p2p-share.local/ (list / file / done) and calls window.__p2pBooksShared('windows').
 */

export const SHARE_INBOX_CACHE = 'p2p-share-inbox-v1';
export const SHARE_INBOX_PREFIX = '/__p2p-share-inbox/';
const WIN_INBOX = 'https://p2p-share.local';

export const BOOK_EXT_RE = /\.(epub|pdf|mobi|azw3?|kf8|prc|fb2|fbz|fb2\.zip|cbz|txt)$/i;

export interface SharedHint {
  source: string; // pwa | pwa-failed | native | windows
  count: number;
  name: string;
}

declare global {
  interface Window {
    __p2pBooksShared?: (source?: string, n?: number, name?: string) => string;
  }
}

/** ?shared=… on the current URL (set by the service worker or by the apps). */
export function readSharedHint(search = typeof location !== 'undefined' ? location.search : ''): SharedHint | null {
  try {
    const p = new URLSearchParams(search);
    const source = (p.get('shared') || '').trim();
    if (!source) return null;
    return {
      source,
      count: Math.max(1, Math.min(50, Number(p.get('n')) || 1)),
      name: (p.get('name') || '').slice(0, 160),
    };
  } catch {
    return null;
  }
}

const guessType = (name: string, type: string) => {
  if (type && type !== 'application/octet-stream') return type;
  const n = name.toLowerCase();
  if (n.endsWith('.epub')) return 'application/epub+zip';
  if (n.endsWith('.pdf')) return 'application/pdf';
  if (n.endsWith('.txt')) return 'text/plain';
  if (n.endsWith('.cbz')) return 'application/vnd.comicbook+zip';
  if (n.endsWith('.fb2')) return 'application/x-fictionbook+xml';
  return type || 'application/octet-stream';
};

const safeName = (raw: string | null | undefined, fallback: string) => {
  let n = '';
  try {
    n = decodeURIComponent(String(raw || ''));
  } catch {
    n = String(raw || '');
  }
  n = n.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').trim();
  return n.slice(0, 180) || fallback;
};

/** Installed web app: files the service worker received from the share sheet. */
export async function takePwaInbox(): Promise<File[]> {
  if (typeof caches === 'undefined') return [];
  try {
    if (!(await caches.has(SHARE_INBOX_CACHE))) return [];
    const cache = await caches.open(SHARE_INBOX_CACHE);
    const keys = await cache.keys();
    const files: File[] = [];
    for (const req of keys) {
      try {
        const res = await cache.match(req);
        if (res) {
          const blob = await res.blob();
          const name = safeName(res.headers.get('X-P2P-Name'), 'Shared book');
          files.push(new File([blob], name, { type: guessType(name, res.headers.get('Content-Type') || blob.type) }));
        }
      } catch {
        // skip a broken entry
      }
      await cache.delete(req).catch(() => false);
    }
    return files;
  } catch {
    return [];
  }
}

/** Windows app 2.0.4+: files opened with "Open with" / "Send to → P2P Books". */
export async function takeWindowsInbox(): Promise<File[]> {
  const w = window as unknown as { __P2P_DESKTOP__?: unknown; P2PBooksShell?: unknown; chrome?: { webview?: unknown } };
  if (!w.chrome?.webview || !(w.__P2P_DESKTOP__ || w.P2PBooksShell)) return [];
  try {
    const list = await fetch(`${WIN_INBOX}/list`, { cache: 'no-store' });
    if (!list.ok) return [];
    const items = (await list.json()) as { id: string; name: string; type?: string }[];
    const files: File[] = [];
    for (const it of Array.isArray(items) ? items : []) {
      try {
        const r = await fetch(`${WIN_INBOX}/file/${encodeURIComponent(it.id)}`, { cache: 'no-store' });
        if (!r.ok) continue;
        const blob = await r.blob();
        const name = safeName(it.name, 'Shared book');
        files.push(new File([blob], name, { type: guessType(name, it.type || blob.type) }));
      } catch {
        // skip
      }
    }
    if (items?.length) await fetch(`${WIN_INBOX}/done`, { method: 'POST', cache: 'no-store' }).catch(() => undefined);
    return files;
  } catch {
    return [];
  }
}

/** Every inbox that can be read without a tap. */
export async function takeSharedBooks(): Promise<File[]> {
  const all = await Promise.all([takePwaInbox(), takeWindowsInbox()]);
  return all.flat();
}

/** Android app: the shared files come back through the file picker after one tap. */
export function isAndroidAppShare(hint: SharedHint | null): boolean {
  if (!hint || hint.source !== 'native') return false;
  const w = window as unknown as { P2PNative?: unknown; P2PBooksShell?: unknown };
  return Boolean(w.P2PNative || w.P2PBooksShell);
}
