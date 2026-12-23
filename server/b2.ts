import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';

interface B2AuthSession {
  accountId: string;
  authorizationToken: string;
  apiUrl: string;
  downloadUrl: string;
  allowedBucketId: string | null;
  allowedBucketName: string | null;
  authorizedAtMs: number;
}

export interface B2UploadedFile {
  fileId: string;
  fileName: string;
  bucketId: string;
  contentSha1: string;
  sizeBytes: number;
  downloadUrl: string;
}

const B2_AUTH_TTL_MS = 12 * 60 * 60 * 1000; // Refresh auth token every 12h (B2 tokens last 24h)
let cachedAuthSession: B2AuthSession | null = null;
let cachedBucketId: string | null = null;

export function isB2Configured(): boolean {
  const keyId = process.env.B2_APPLICATION_KEY_ID?.trim();
  const appKey = process.env.B2_APPLICATION_KEY?.trim();
  return Boolean(keyId && appKey);
}

function getB2Credentials(): { keyId: string; appKey: string } {
  const keyId = process.env.B2_APPLICATION_KEY_ID?.trim();
  const appKey = process.env.B2_APPLICATION_KEY?.trim();
  if (!keyId || !appKey) {
    throw new Error('Backblaze B2 credentials are not configured on the server.');
  }
  return { keyId, appKey };
}

export async function authorizeB2(forceRefresh = false): Promise<B2AuthSession> {
  if (!forceRefresh && cachedAuthSession && Date.now() - cachedAuthSession.authorizedAtMs < B2_AUTH_TTL_MS) {
    return cachedAuthSession;
  }

  const { keyId, appKey } = getB2Credentials();
  const basic = Buffer.from(`${keyId}:${appKey}`, 'utf8').toString('base64');

  const res = await fetch('https://api.backblazeb2.com/b2api/v2/b2_authorize_account', {
    method: 'GET',
    headers: {
      Authorization: `Basic ${basic}`,
    },
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`B2 authorization failed (${res.status})${errText ? `: ${errText.slice(0, 180)}` : ''}`);
  }

  const data = (await res.json()) as {
    accountId?: string;
    authorizationToken?: string;
    apiUrl?: string;
    downloadUrl?: string;
    allowed?: {
      bucketId?: string | null;
      bucketName?: string | null;
    };
  };

  if (!data.accountId || !data.authorizationToken || !data.apiUrl || !data.downloadUrl) {
    throw new Error('Incomplete authorization payload returned by Backblaze B2.');
  }

  cachedAuthSession = {
    accountId: data.accountId,
    authorizationToken: data.authorizationToken,
    apiUrl: data.apiUrl,
    downloadUrl: data.downloadUrl,
    allowedBucketId: data.allowed?.bucketId || null,
    allowedBucketName: data.allowed?.bucketName || null,
    authorizedAtMs: Date.now(),
  };
  return cachedAuthSession;
}

async function resolveBucketId(auth: B2AuthSession): Promise<string> {
  const envBucketId = process.env.B2_BUCKET_ID?.trim();
  if (envBucketId) return envBucketId;
  if (auth.allowedBucketId) return auth.allowedBucketId;
  if (cachedBucketId) return cachedBucketId;

  const envBucketName = process.env.B2_BUCKET_NAME?.trim() || auth.allowedBucketName || undefined;
  const res = await fetch(`${auth.apiUrl}/b2api/v2/b2_list_buckets`, {
    method: 'POST',
    headers: {
      Authorization: auth.authorizationToken,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      accountId: auth.accountId,
      ...(envBucketName ? { bucketName: envBucketName } : {}),
    }),
  });

  if (!res.ok) {
    throw new Error(`Unable to list Backblaze B2 buckets (${res.status}).`);
  }

  const data = (await res.json()) as {
    buckets?: Array<{ bucketId?: string; bucketName?: string; bucketType?: string }>;
  };
  const buckets = Array.isArray(data.buckets) ? data.buckets : [];
  if (buckets.length === 0) {
    throw new Error('No Backblaze B2 buckets found for these credentials.');
  }

  const chosen =
    (envBucketName ? buckets.find((b) => b.bucketName === envBucketName) : undefined) ||
    buckets.find((b) => b.bucketType === 'allPrivate') ||
    buckets[0];

  if (!chosen?.bucketId) {
    throw new Error('Unable to resolve a valid Backblaze B2 bucket ID.');
  }

  cachedBucketId = chosen.bucketId;
  return chosen.bucketId;
}

function encodeB2FileName(fileName: string): string {
  return fileName
    .split('/')
    .filter(Boolean)
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

function buildB2DownloadUrl(authDownloadUrl: string, fileId: string): string {
  return `${authDownloadUrl}/b2api/v2/b2_download_file_by_id?fileId=${encodeURIComponent(fileId)}`;
}

async function computeFileSha1Hex(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha1');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

async function streamFileToUploadUrl(params: {
  uploadUrl: string;
  authorizationToken: string;
  encodedFileName: string;
  contentType: string;
  fileSizeBytes: number;
  sha1Hex: string;
  filePath: string;
}): Promise<{ status: number; bodyText: string }> {
  const target = new URL(params.uploadUrl);
  const transport = target.protocol === 'http:' ? http : https;

  return new Promise((resolve, reject) => {
    const req = transport.request(
      target,
      {
        method: 'POST',
        headers: {
          Authorization: params.authorizationToken,
          'X-Bz-File-Name': params.encodedFileName,
          'Content-Type': params.contentType || 'application/octet-stream',
          'Content-Length': String(params.fileSizeBytes),
          'X-Bz-Content-Sha1': params.sha1Hex,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('end', () => {
          resolve({
            status: res.statusCode || 500,
            bodyText: Buffer.concat(chunks).toString('utf8'),
          });
        });
        res.on('error', reject);
      }
    );

    req.on('error', reject);

    const readStream = fs.createReadStream(params.filePath);
    readStream.on('error', (err) => {
      req.destroy(err);
      reject(err);
    });
    readStream.pipe(req);
  });
}

export async function uploadBufferToB2(params: {
  fileName: string;
  buffer: Buffer;
  contentType?: string;
}): Promise<B2UploadedFile> {
  const sha1 = crypto.createHash('sha1').update(params.buffer).digest('hex');
  const encodedName = encodeB2FileName(params.fileName);

  let lastErr: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const auth = await authorizeB2(attempt > 0);
      const bucketId = await resolveBucketId(auth);

      const urlRes = await fetch(`${auth.apiUrl}/b2api/v2/b2_get_upload_url`, {
        method: 'POST',
        headers: {
          Authorization: auth.authorizationToken,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ bucketId }),
      });

      if (urlRes.status === 401 && attempt < 2) {
        cachedAuthSession = null;
        continue;
      }
      if (!urlRes.ok) {
        throw new Error(`b2_get_upload_url failed (${urlRes.status})`);
      }

      const uploadData = (await urlRes.json()) as {
        uploadUrl?: string;
        authorizationToken?: string;
      };
      if (!uploadData.uploadUrl || !uploadData.authorizationToken) {
        throw new Error('Missing uploadUrl from Backblaze B2.');
      }

      const upRes = await fetch(uploadData.uploadUrl, {
        method: 'POST',
        headers: {
          Authorization: uploadData.authorizationToken,
          'X-Bz-File-Name': encodedName,
          'Content-Type': params.contentType || 'application/epub+zip',
          'Content-Length': String(params.buffer.length),
          'X-Bz-Content-Sha1': sha1,
        },
        body: new Uint8Array(params.buffer),
      });

      if ((upRes.status === 401 || upRes.status === 503) && attempt < 2) {
        continue;
      }
      if (!upRes.ok) {
        const msg = await upRes.text().catch(() => '');
        throw new Error(`b2_upload_file failed (${upRes.status})${msg ? `: ${msg.slice(0, 180)}` : ''}`);
      }

      const uploaded = (await upRes.json()) as {
        fileId?: string;
        fileName?: string;
        bucketId?: string;
        contentSha1?: string;
        contentLength?: number;
      };

      if (!uploaded.fileId) {
        throw new Error('Backblaze B2 upload completed without returning a fileId.');
      }

      return {
        fileId: uploaded.fileId,
        fileName: uploaded.fileName || params.fileName,
        bucketId: uploaded.bucketId || bucketId,
        contentSha1: uploaded.contentSha1 || sha1,
        sizeBytes: typeof uploaded.contentLength === 'number' ? uploaded.contentLength : params.buffer.length,
        downloadUrl: buildB2DownloadUrl(auth.downloadUrl, uploaded.fileId),
      };
    } catch (err) {
      lastErr = err;
      if (attempt < 2) {
        await new Promise((r) => setTimeout(r, 700 * (attempt + 1)));
      }
    }
  }

  throw lastErr instanceof Error ? lastErr : new Error('Failed to upload file to Backblaze B2.');
}

export async function uploadFileToB2(params: {
  filePath: string;
  fileName: string;
  contentType?: string;
}): Promise<B2UploadedFile> {
  const stat = fs.statSync(params.filePath);
  const sha1 = await computeFileSha1Hex(params.filePath);
  const encodedName = encodeB2FileName(params.fileName);

  let lastErr: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const auth = await authorizeB2(attempt > 0);
      const bucketId = await resolveBucketId(auth);

      const urlRes = await fetch(`${auth.apiUrl}/b2api/v2/b2_get_upload_url`, {
        method: 'POST',
        headers: {
          Authorization: auth.authorizationToken,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ bucketId }),
      });

      if (urlRes.status === 401 && attempt < 2) {
        cachedAuthSession = null;
        continue;
      }
      if (!urlRes.ok) {
        throw new Error(`b2_get_upload_url failed (${urlRes.status})`);
      }

      const uploadData = (await urlRes.json()) as {
        uploadUrl?: string;
        authorizationToken?: string;
      };
      if (!uploadData.uploadUrl || !uploadData.authorizationToken) {
        throw new Error('Missing uploadUrl from Backblaze B2.');
      }

      const streamed = await streamFileToUploadUrl({
        uploadUrl: uploadData.uploadUrl,
        authorizationToken: uploadData.authorizationToken,
        encodedFileName: encodedName,
        contentType: params.contentType || 'application/octet-stream',
        fileSizeBytes: stat.size,
        sha1Hex: sha1,
        filePath: params.filePath,
      });

      if ((streamed.status === 401 || streamed.status === 503) && attempt < 2) {
        continue;
      }
      if (streamed.status < 200 || streamed.status >= 300) {
        throw new Error(
          `b2_upload_file failed (${streamed.status})${streamed.bodyText ? `: ${streamed.bodyText.slice(0, 180)}` : ''}`
        );
      }

      const uploaded = JSON.parse(streamed.bodyText) as {
        fileId?: string;
        fileName?: string;
        bucketId?: string;
        contentSha1?: string;
        contentLength?: number;
      };

      if (!uploaded.fileId) {
        throw new Error('Backblaze B2 upload completed without returning a fileId.');
      }

      return {
        fileId: uploaded.fileId,
        fileName: uploaded.fileName || params.fileName,
        bucketId: uploaded.bucketId || bucketId,
        contentSha1: uploaded.contentSha1 || sha1,
        sizeBytes: typeof uploaded.contentLength === 'number' ? uploaded.contentLength : stat.size,
        downloadUrl: buildB2DownloadUrl(auth.downloadUrl, uploaded.fileId),
      };
    } catch (err) {
      lastErr = err;
      if (attempt < 2) {
        await new Promise((r) => setTimeout(r, 700 * (attempt + 1)));
      }
    }
  }

  throw lastErr instanceof Error ? lastErr : new Error('Failed to upload file to Backblaze B2.');
}

export async function downloadFileFromB2ById(
  fileId: string,
  rangeHeader?: string
): Promise<globalThis.Response> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const auth = await authorizeB2(attempt > 0);
    const url = buildB2DownloadUrl(auth.downloadUrl, fileId);
    const headers: Record<string, string> = {
      Authorization: auth.authorizationToken,
    };
    if (rangeHeader) {
      headers.Range = rangeHeader;
    }
    const res = await fetch(url, {
      method: 'GET',
      headers,
    });
    if (res.status === 401 && attempt === 0) {
      cachedAuthSession = null;
      continue;
    }
    return res;
  }
  throw new Error('Failed to download file from Backblaze B2.');
}

export async function deleteFileVersionFromB2(fileId: string, fileName: string): Promise<void> {
  if (!isB2Configured() || !fileId || !fileName) return;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const auth = await authorizeB2(attempt > 0);
    const res = await fetch(`${auth.apiUrl}/b2api/v2/b2_delete_file_version`, {
      method: 'POST',
      headers: {
        Authorization: auth.authorizationToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ fileId, fileName }),
    });
    if (res.status === 401 && attempt === 0) {
      cachedAuthSession = null;
      continue;
    }
    if (res.ok || res.status === 404) return;
    const text = await res.text().catch(() => '');
    if (/file_not_present|no such file|already hidden|not_found/i.test(text)) {
      return;
    }
    throw new Error(`b2_delete_file_version failed (${res.status}): ${text.slice(0, 160)}`);
  }
}

export async function startB2LargeFile(params: {
  fileName: string;
  contentType?: string;
}): Promise<{ fileId: string; fileName: string; bucketId: string }> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const auth = await authorizeB2(attempt > 0);
      const bucketId = await resolveBucketId(auth);

      const res = await fetch(`${auth.apiUrl}/b2api/v2/b2_start_large_file`, {
        method: 'POST',
        headers: {
          Authorization: auth.authorizationToken,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          bucketId,
          fileName: params.fileName,
          contentType: params.contentType || 'application/octet-stream',
        }),
      });

      if (res.status === 401 && attempt < 2) {
        cachedAuthSession = null;
        continue;
      }
      if (!res.ok) {
        const msg = await res.text().catch(() => '');
        throw new Error(
          `b2_start_large_file failed (${res.status})${msg ? `: ${msg.slice(0, 180)}` : ''}`
        );
      }

      const data = (await res.json()) as {
        fileId?: string;
        fileName?: string;
        bucketId?: string;
      };
      if (!data.fileId) {
        throw new Error('Backblaze B2 did not return a large fileId.');
      }
      return {
        fileId: data.fileId,
        fileName: data.fileName || params.fileName,
        bucketId: data.bucketId || bucketId,
      };
    } catch (err) {
      lastErr = err;
      if (attempt < 2) {
        await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
      }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('Failed to start Backblaze B2 large file.');
}

export async function uploadB2LargeFilePart(params: {
  fileId: string;
  partNumber: number; // 1-indexed
  buffer: Buffer;
}): Promise<{ fileId: string; partNumber: number; contentSha1: string; contentLength: number }> {
  const sha1 = crypto.createHash('sha1').update(params.buffer).digest('hex');

  let lastErr: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const auth = await authorizeB2(attempt > 0);

      const urlRes = await fetch(`${auth.apiUrl}/b2api/v2/b2_get_upload_part_url`, {
        method: 'POST',
        headers: {
          Authorization: auth.authorizationToken,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ fileId: params.fileId }),
      });

      if (urlRes.status === 401 && attempt < 2) {
        cachedAuthSession = null;
        continue;
      }
      if (!urlRes.ok) {
        const msg = await urlRes.text().catch(() => '');
        throw new Error(
          `b2_get_upload_part_url failed (${urlRes.status})${msg ? `: ${msg.slice(0, 180)}` : ''}`
        );
      }

      const partTarget = (await urlRes.json()) as {
        uploadUrl?: string;
        authorizationToken?: string;
      };
      if (!partTarget.uploadUrl || !partTarget.authorizationToken) {
        throw new Error('Missing uploadUrl from b2_get_upload_part_url.');
      }

      const upRes = await fetch(partTarget.uploadUrl, {
        method: 'POST',
        headers: {
          Authorization: partTarget.authorizationToken,
          'X-Bz-Part-Number': String(params.partNumber),
          'Content-Length': String(params.buffer.length),
          'X-Bz-Content-Sha1': sha1,
        },
        body: new Uint8Array(params.buffer),
      });

      if ((upRes.status === 401 || upRes.status === 503) && attempt < 2) {
        continue;
      }
      if (!upRes.ok) {
        const msg = await upRes.text().catch(() => '');
        throw new Error(
          `b2_upload_part failed (${upRes.status})${msg ? `: ${msg.slice(0, 180)}` : ''}`
        );
      }

      const uploaded = (await upRes.json()) as {
        fileId?: string;
        partNumber?: number;
        contentSha1?: string;
        contentLength?: number;
      };

      return {
        fileId: uploaded.fileId || params.fileId,
        partNumber: uploaded.partNumber ?? params.partNumber,
        contentSha1: uploaded.contentSha1 || sha1,
        contentLength:
          typeof uploaded.contentLength === 'number'
            ? uploaded.contentLength
            : params.buffer.length,
      };
    } catch (err) {
      lastErr = err;
      if (attempt < 2) {
        await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
      }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('Failed to upload part to Backblaze B2.');
}

export async function finishB2LargeFile(params: {
  fileId: string;
  partSha1Array: string[];
}): Promise<B2UploadedFile> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const auth = await authorizeB2(attempt > 0);
      const res = await fetch(`${auth.apiUrl}/b2api/v2/b2_finish_large_file`, {
        method: 'POST',
        headers: {
          Authorization: auth.authorizationToken,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          fileId: params.fileId,
          partSha1Array: params.partSha1Array,
        }),
      });

      if (res.status === 401 && attempt < 2) {
        cachedAuthSession = null;
        continue;
      }
      if (!res.ok) {
        const msg = await res.text().catch(() => '');
        throw new Error(
          `b2_finish_large_file failed (${res.status})${msg ? `: ${msg.slice(0, 180)}` : ''}`
        );
      }

      const finished = (await res.json()) as {
        fileId?: string;
        fileName?: string;
        bucketId?: string;
        contentSha1?: string;
        contentLength?: number;
      };
      if (!finished.fileId) {
        throw new Error('Backblaze B2 finished large file without returning fileId.');
      }

      return {
        fileId: finished.fileId,
        fileName: finished.fileName || '',
        bucketId: finished.bucketId || '',
        contentSha1: finished.contentSha1 || '',
        sizeBytes: typeof finished.contentLength === 'number' ? finished.contentLength : 0,
        downloadUrl: buildB2DownloadUrl(auth.downloadUrl, finished.fileId),
      };
    } catch (err) {
      lastErr = err;
      if (attempt < 2) {
        await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
      }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('Failed to finalize Backblaze B2 large file.');
}

export async function cancelB2LargeFile(fileId: string): Promise<void> {
  if (!isB2Configured() || !fileId) return;
  try {
    const auth = await authorizeB2();
    await fetch(`${auth.apiUrl}/b2api/v2/b2_cancel_large_file`, {
      method: 'POST',
      headers: {
        Authorization: auth.authorizationToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ fileId }),
    });
  } catch {
    // Best-effort cleanup
  }
}

/** Exact-name lookup of the latest version of a finished file (b2_list_file_names). Null when absent. */
export async function findB2FileByName(
  fileName: string
): Promise<{ fileId: string; fileName: string; sizeBytes: number } | null> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const auth = await authorizeB2(attempt > 0);
    const bucketId = await resolveBucketId(auth);
    const res = await fetch(`${auth.apiUrl}/b2api/v2/b2_list_file_names`, {
      method: 'POST',
      headers: {
        Authorization: auth.authorizationToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ bucketId, startFileName: fileName, prefix: fileName, maxFileCount: 1 }),
    });
    if (res.status === 401 && attempt === 0) {
      cachedAuthSession = null;
      continue;
    }
    if (!res.ok) {
      const msg = await res.text().catch(() => '');
      throw new Error(`b2_list_file_names failed (${res.status})${msg ? `: ${msg.slice(0, 160)}` : ''}`);
    }
    const data = (await res.json()) as {
      files?: Array<{ fileId?: string; fileName?: string; contentLength?: number; action?: string }>;
    };
    const hit = (data.files || []).find((f) => f.fileName === fileName && f.fileId && (f.action || 'upload') === 'upload');
    return hit ? { fileId: hit.fileId as string, fileName, sizeBytes: Number(hit.contentLength) || 0 } : null;
  }
  return null;
}

/** Unfinished large files under a name prefix (to cancel uploads of deleted jobs). Best effort. */
export async function listB2UnfinishedLargeFiles(namePrefix: string): Promise<Array<{ fileId: string; fileName: string }>> {
  if (!isB2Configured() || !namePrefix) return [];
  try {
    const auth = await authorizeB2();
    const bucketId = await resolveBucketId(auth);
    const res = await fetch(`${auth.apiUrl}/b2api/v2/b2_list_unfinished_large_files`, {
      method: 'POST',
      headers: {
        Authorization: auth.authorizationToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ bucketId, namePrefix, maxFileCount: 100 }),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as { files?: Array<{ fileId?: string; fileName?: string }> };
    return (data.files || [])
      .filter((f) => f.fileId && f.fileName && f.fileName.startsWith(namePrefix))
      .map((f) => ({ fileId: f.fileId as string, fileName: f.fileName as string }));
  } catch {
    return [];
  }
}
