let authToken: string | null = null;
let adminToken: string | null = null;

export function setAuthToken(token: string | null): void {
  authToken = token;
}

export function getAuthToken(): string | null {
  return authToken;
}

export function setAdminToken(token: string | null): void {
  adminToken = token;
}

export function getAdminToken(): string | null {
  return adminToken;
}

export class ApiError extends Error {
  status: number;
  retryAfterSec: number | null;
  constructor(message: string, status: number, retryAfterSec: number | null = null) {
    super(message);
    this.status = status;
    this.retryAfterSec = retryAfterSec;
  }
}

export function parseRetryAfterHeader(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const secs = Number(trimmed);
  if (Number.isFinite(secs) && secs >= 0) {
    return Math.max(1, Math.ceil(secs));
  }
  const ts = Date.parse(trimmed);
  if (Number.isFinite(ts)) {
    return Math.max(1, Math.ceil((ts - Date.now()) / 1000));
  }
  return null;
}

export function notifyRateLimited(retryAfterSec: number | null, message?: string): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent('p2p:rate-limited', {
      detail: { retryAfterSec, message },
    })
  );
}

export async function apiRequest<T>(
  path: string,
  options: RequestInit = {}
): Promise<T> {
  const headers = new Headers(options.headers || {});
  if (!(options.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  headers.set('X-Requested-With', 'XMLHttpRequest');
  if (authToken) {
    headers.set('Authorization', `Bearer ${authToken}`);
  }

  const method = String(options.method || 'GET').toUpperCase();
  const res = await fetch(`/api${path}`, {
    // R45: API answers are live data - never served from an HTTP cache (the Android WebView switches to a
    // cache-first mode while offline). Sends (POST/PUT/...) go ahead of images and stickers that are
    // still downloading, so a message is never stuck behind them on a slow connection.
    cache: 'no-store',
    ...(method !== 'GET' ? ({ priority: 'high' } as RequestInit) : {}),
    ...options,
    headers,
    credentials: 'include',
  });

  if (!res.ok) {
    const retryAfterSec =
      res.status === 429 ? parseRetryAfterHeader(res.headers.get('Retry-After')) : null;
    let errMsg =
      res.status === 429
        ? 'Too many requests. Please wait a moment and try again.'
        : `Request failed (${res.status})`;
    try {
      const json = (await res.json()) as { error?: string };
      if (json.error) errMsg = json.error;
    } catch {
      // Ignore parse failure
    }
    if (res.status === 429) {
      notifyRateLimited(retryAfterSec, errMsg);
    }
    if (
      res.status === 401 &&
      typeof window !== 'undefined' &&
      !path.startsWith('/auth/login') &&
      !path.startsWith('/auth/register')
    ) {
      window.dispatchEvent(new CustomEvent('p2p:unauthorized', { detail: { path } }));
    }
    throw new ApiError(errMsg, res.status, retryAfterSec);
  }

  return (await res.json()) as T;
}

export async function adminApiRequest<T>(
  path: string,
  options: RequestInit = {}
): Promise<T> {
  const headers = new Headers(options.headers || {});
  if (!(options.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  headers.set('X-Requested-With', 'XMLHttpRequest');
  if (adminToken) {
    headers.set('Authorization', `Bearer ${adminToken}`);
  }

  const res = await fetch(`/api${path}`, {
    ...options,
    headers,
    credentials: 'include',
  });

  if (!res.ok) {
    const retryAfterSec =
      res.status === 429 ? parseRetryAfterHeader(res.headers.get('Retry-After')) : null;
    let errMsg =
      res.status === 429
        ? 'Too many requests. Please wait a moment and try again.'
        : `Admin request failed (${res.status})`;
    try {
      const json = (await res.json()) as { error?: string };
      if (json.error) errMsg = json.error;
    } catch {
      // Ignore parse failure
    }
    if (res.status === 429) {
      notifyRateLimited(retryAfterSec, errMsg);
    }
    throw new ApiError(errMsg, res.status, retryAfterSec);
  }

  return (await res.json()) as T;
}

export interface DownloadProgressInfo {
  loaded: number;
  total: number | null;
  percent: number | null;
}

export async function apiDownloadBufferWithProgress(
  path: string,
  onProgress?: (info: DownloadProgressInfo) => void
): Promise<ArrayBuffer> {
  const headers = new Headers();
  headers.set('X-Requested-With', 'XMLHttpRequest');
  if (authToken) {
    headers.set('Authorization', `Bearer ${authToken}`);
  }
  const res = await fetch(`/api${path}`, { headers, credentials: 'include' });
  if (!res.ok) {
    const retryAfterSec =
      res.status === 429 ? parseRetryAfterHeader(res.headers.get('Retry-After')) : null;
    let errMsg =
      res.status === 429
        ? 'Too many requests. Please wait a moment and try again.'
        : `Failed to download encrypted attachment (${res.status}).`;
    try {
      const parsed = (await res.json()) as { error?: string };
      if (parsed.error) errMsg = parsed.error;
    } catch {
      // Ignore non-JSON error body
    }
    if (res.status === 429) {
      notifyRateLimited(retryAfterSec, errMsg);
    }
    throw new ApiError(errMsg, res.status, retryAfterSec);
  }

  const contentLenHeader = res.headers.get('Content-Length') || res.headers.get('X-File-Size');
  const parsedTotal = contentLenHeader ? Number.parseInt(contentLenHeader, 10) : NaN;
  const total = Number.isFinite(parsedTotal) && parsedTotal > 0 ? parsedTotal : null;

  if (!res.body || typeof res.body.getReader !== 'function') {
    const buf = await res.arrayBuffer();
    onProgress?.({ loaded: buf.byteLength, total: buf.byteLength, percent: 100 });
    return buf;
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let loaded = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value && value.byteLength > 0) {
      chunks.push(value);
      loaded += value.byteLength;
      const percent = total ? Math.min(100, Math.round((loaded / total) * 100)) : null;
      onProgress?.({ loaded, total, percent });
    }
  }

  onProgress?.({ loaded, total: total || loaded, percent: 100 });

  const combined = new Uint8Array(loaded);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined.buffer;
}

export async function apiDownloadBuffer(path: string): Promise<ArrayBuffer> {
  return apiDownloadBufferWithProgress(path);
}

export function apiUploadWithProgress<T>(
  path: string,
  formData: FormData,
  onProgress?: (percent: number) => void
): Promise<T> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api${path}`);
    xhr.withCredentials = true;
    xhr.setRequestHeader('X-Requested-With', 'XMLHttpRequest');
    if (authToken) {
      xhr.setRequestHeader('Authorization', `Bearer ${authToken}`);
    }

    xhr.upload.onprogress = (evt) => {
      if (evt.lengthComputable && onProgress) {
        onProgress(Math.round((evt.loaded / evt.total) * 100));
      }
    };

    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          resolve(JSON.parse(xhr.responseText) as T);
        } catch {
          reject(new ApiError('Invalid server response.', xhr.status));
        }
      } else {
        const retryAfterSec =
          xhr.status === 429
            ? parseRetryAfterHeader(xhr.getResponseHeader('Retry-After'))
            : null;
        let errMsg =
          xhr.status === 429
            ? 'Too many requests. Please wait a moment and try again.'
            : `Upload failed (${xhr.status})`;
        try {
          const parsed = JSON.parse(xhr.responseText) as { error?: string };
          if (parsed.error) errMsg = parsed.error;
        } catch {
          // Ignore
        }
        if (xhr.status === 429) {
          notifyRateLimited(retryAfterSec, errMsg);
        }
        reject(new ApiError(errMsg, xhr.status, retryAfterSec));
      }
    };

    xhr.onerror = () => reject(new ApiError('Network error during encrypted upload.', 0));
    xhr.send(formData);
  });
}
