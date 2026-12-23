import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { db } from './db.ts';

import {
  ensureCloudSqlHydrated,
  persistSessionSecretToCloud,
  syncDeviceAndUserFromCloudByDeviceId,
  syncProfileFromCloudById,
} from './cloudSync.ts';
import {
  createLimiter,
  extractClientIp,
  getSessionUserIdFast,
  isUnderAttack,
  recordSecurityBlock,
  sendRateLimit429,
  strike,
} from './security.ts';

let cachedSessionSecret: string | null = null;

export const SESSION_COOKIE_NAME = 'p2p_session';
export const ADMIN_COOKIE_NAME = 'p2p_admin_session';
export const SESSION_TTL_SECONDS = 60 * 60 * 24 * 365; // 365 days persistent login until explicit logout
export const ADMIN_TTL_SECONDS = 60 * 60 * 8; // 8 hours

function getSessionSecret(): string {
  if (process.env.SESSION_SECRET && process.env.SESSION_SECRET.trim().length >= 16) {
    return process.env.SESSION_SECRET.trim();
  }
  const existing = db
    .prepare("SELECT value FROM platform_settings WHERE key = 'internal_session_secret'")
    .get() as { value: string } | undefined;
  if (existing?.value && existing.value.length >= 16) {
    cachedSessionSecret = existing.value;
    return existing.value;
  }
  if (!cachedSessionSecret) {
    cachedSessionSecret = crypto.randomBytes(32).toString('hex');
  }
  const now = new Date().toISOString();
  db.prepare(
    `INSERT OR IGNORE INTO platform_settings (key, value, updated_at)
     VALUES ('internal_session_secret', ?, ?)`
  ).run(cachedSessionSecret, now);
  void persistSessionSecretToCloud(cachedSessionSecret).catch(() => {});
  return cachedSessionSecret;
}

export function generatePersistentSecret(): string {
  return crypto.randomBytes(32).toString('base64url');
}

export function hashSecretSha256(secret: string): string {
  return crypto.createHash('sha256').update(secret).digest('hex');
}

function deriveEnvelopeKey(): Buffer {
  return crypto.createHash('sha256').update(`p2p-recovery-v1:${getSessionSecret()}`).digest();
}

export function encryptServerEnvelope(plaintext: string): string {
  const key = deriveEnvelopeKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1.${iv.toString('base64')}.${tag.toString('base64')}.${enc.toString('base64')}`;
}

export function decryptServerEnvelope(token: string | null | undefined): string | null {
  if (!token || typeof token !== 'string' || !token.startsWith('v1.')) return null;
  try {
    const parts = token.split('.');
    if (parts.length !== 4) return null;
    const iv = Buffer.from(parts[1], 'base64');
    const tag = Buffer.from(parts[2], 'base64');
    const enc = Buffer.from(parts[3], 'base64');
    const key = deriveEnvelopeKey();
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const out = Buffer.concat([decipher.update(enc), decipher.final()]);
    return out.toString('utf8');
  } catch {
    return null;
  }
}

let cachedAuthorityPair: { privateJwk: crypto.JsonWebKey; publicJwk: crypto.JsonWebKey } | null = null;

function ensureAuthorityKeyPair(): { privateJwk: crypto.JsonWebKey; publicJwk: crypto.JsonWebKey } {
  if (cachedAuthorityPair) return cachedAuthorityPair;

  const privRow = db
    .prepare("SELECT value FROM platform_settings WHERE key = 'offline_authority_private_jwk'")
    .get() as { value: string } | undefined;
  const pubRow = db
    .prepare("SELECT value FROM platform_settings WHERE key = 'offline_authority_public_jwk'")
    .get() as { value: string } | undefined;

  if (privRow?.value && pubRow?.value) {
    const decryptedPriv = decryptServerEnvelope(privRow.value);
    try {
      if (decryptedPriv) {
        cachedAuthorityPair = {
          privateJwk: JSON.parse(decryptedPriv) as crypto.JsonWebKey,
          publicJwk: JSON.parse(pubRow.value) as crypto.JsonWebKey,
        };
        return cachedAuthorityPair;
      }
    } catch {
      // Regenerate cleanly below if stored JSON was malformed
    }
  }

  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const privateJwk = privateKey.export({ format: 'jwk' });
  const publicJwk = publicKey.export({ format: 'jwk' });
  const now = new Date().toISOString();
  const sealedPriv = encryptServerEnvelope(JSON.stringify(privateJwk));

  db.prepare(
    `INSERT INTO platform_settings (key, value, updated_at)
     VALUES ('offline_authority_private_jwk', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  ).run(sealedPriv, now);
  db.prepare(
    `INSERT INTO platform_settings (key, value, updated_at)
     VALUES ('offline_authority_public_jwk', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  ).run(JSON.stringify(publicJwk), now);

  void persistPlatformSettingsToCloudForAuth().catch(() => {});
  cachedAuthorityPair = { privateJwk, publicJwk };
  return cachedAuthorityPair;
}

async function persistPlatformSettingsToCloudForAuth(): Promise<void> {
  const { persistPlatformSettingsToCloud } = await import('./cloudSync.ts');
  await persistPlatformSettingsToCloud();
}

export function getOfflineAuthorityPublicKeyJwk(): crypto.JsonWebKey {
  return ensureAuthorityKeyPair().publicJwk;
}

export function signOfflineAuthorityPayload(canonicalPayload: string): string {
  const { privateJwk } = ensureAuthorityKeyPair();
  const keyObj = crypto.createPrivateKey({ key: privateJwk, format: 'jwk' });
  // P1363 IEEE format matches WebCrypto subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }) natively!
  const sig = crypto.sign('sha256', Buffer.from(canonicalPayload, 'utf8'), {
    key: keyObj,
    dsaEncoding: 'ieee-p1363',
  });
  return sig.toString('base64');
}

export function timingSafeEqualStr(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function parseCookies(req: Request): Record<string, string> {
  const header = req.headers.cookie;
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        out[key] = decodeURIComponent(val);
      } catch {
        out[key] = val;
      }
    }
  }
  return out;
}

function isHttpsRequest(req: Request): boolean {
  const xfProto = String(req.headers['x-forwarded-proto'] || '').toLowerCase();
  return req.secure || xfProto.includes('https');
}

function buildCookieHeader(
  req: Request,
  name: string,
  value: string,
  maxAgeSeconds: number,
  cookiePath = '/'
): string {
  const expiresStr =
    maxAgeSeconds <= 0
      ? 'Thu, 01 Jan 1970 00:00:00 GMT'
      : new Date(Date.now() + maxAgeSeconds * 1000).toUTCString();
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    `Path=${cookiePath}`,
    `Max-Age=${maxAgeSeconds}`,
    `Expires=${expiresStr}`,
    'HttpOnly',
  ];
  if (isHttpsRequest(req)) {
    parts.push('SameSite=None', 'Secure', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  return parts.join('; ');
}

export function appendSetCookie(res: Response, cookieStr: string): void {
  const prev = res.getHeader('Set-Cookie');
  if (!prev) {
    res.setHeader('Set-Cookie', cookieStr);
  } else if (Array.isArray(prev)) {
    res.setHeader('Set-Cookie', [...prev, cookieStr]);
  } else {
    res.setHeader('Set-Cookie', [String(prev), cookieStr]);
  }
}

export function setUserSessionCookie(
  req: Request,
  res: Response,
  deviceId: string,
  secret: string
): void {
  appendSetCookie(
    res,
    buildCookieHeader(req, SESSION_COOKIE_NAME, `${deviceId}.${secret}`, SESSION_TTL_SECONDS, '/')
  );
}

export function clearUserSessionCookie(req: Request, res: Response): void {
  appendSetCookie(res, buildCookieHeader(req, SESSION_COOKIE_NAME, '', 0, '/'));
}

export function setAdminSessionCookie(req: Request, res: Response, token: string): void {
  appendSetCookie(
    res,
    buildCookieHeader(req, ADMIN_COOKIE_NAME, token, ADMIN_TTL_SECONDS, '/api/khuljasimsim')
  );
}

export function clearAdminSessionCookie(req: Request, res: Response): void {
  appendSetCookie(res, buildCookieHeader(req, ADMIN_COOKIE_NAME, '', 0, '/api/khuljasimsim'));
}

export function verifyCookieCsrf(req: Request): boolean {
  if (req.headers['x-requested-with'] === 'XMLHttpRequest') return true;
  const origin = req.headers.origin;
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  if (origin && host) {
    try {
      const originHost = new URL(String(origin)).host;
      return originHost === String(host).split(',')[0].trim();
    } catch {
      return false;
    }
  }
  return false;
}

export function hashPassword(password: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const salt = crypto.randomBytes(16).toString('hex');
    crypto.scrypt(password, salt, 64, (err, derivedKey) => {
      if (err) return reject(err);
      resolve(`${salt}:${derivedKey.toString('hex')}`);
    });
  });
}

export function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  return new Promise((resolve) => {
    const parts = storedHash.split(':');
    if (parts.length !== 2) return resolve(false);
    const [salt, keyHex] = parts;
    if (!salt || !keyHex) return resolve(false);
    crypto.scrypt(password, salt, 64, (err, derivedKey) => {
      if (err) return resolve(false);
      const expected = Buffer.from(keyHex, 'hex');
      if (expected.length !== derivedKey.length) return resolve(false);
      resolve(crypto.timingSafeEqual(expected, derivedKey));
    });
  });
}

export interface SessionPayload {
  sub: string;
  deviceId: string;
  iat: number;
  exp: number;
}

export function signSessionToken(userId: string, deviceId: string): string {
  const iat = Math.floor(Date.now() / 1000);
  const exp = iat + SESSION_TTL_SECONDS;
  const payload: SessionPayload = { sub: userId, deviceId, iat, exp };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', getSessionSecret())
    .update(encoded)
    .digest('base64url');
  return `${encoded}.${sig}`;
}

export function verifySessionToken(token: string): SessionPayload | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const [encoded, sig] = parts;
    if (!encoded || !sig) return null;
    const expectedSig = crypto
      .createHmac('sha256', getSessionSecret())
      .update(encoded)
      .digest('base64url');
    const a = Buffer.from(sig);
    const b = Buffer.from(expectedSig);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as SessionPayload;
    if (!payload.sub || !payload.exp || payload.exp < Math.floor(Date.now() / 1000)) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

export function verifyPersistentDeviceCookie(req: Request): { userId: string; deviceId: string } | null {
  const cookies = parseCookies(req);
  const raw = cookies[SESSION_COOKIE_NAME];
  if (!raw) return null;
  const dotIdx = raw.indexOf('.');
  if (dotIdx <= 0) return null;
  const deviceId = raw.slice(0, dotIdx);
  const secret = raw.slice(dotIdx + 1);
  if (!deviceId || !secret) return null;

  const device = db
    .prepare(
      `SELECT id, user_id, session_token_hash, expires_at
       FROM user_devices WHERE id = ?`
    )
    .get(deviceId) as
    | { id: string; user_id: string; session_token_hash: string | null; expires_at: string | null }
    | undefined;

  if (!device || !device.session_token_hash) return null;
  if (device.expires_at && new Date(device.expires_at).getTime() < Date.now()) {
    return null;
  }

  const incomingHash = hashSecretSha256(secret);
  if (!timingSafeEqualStr(incomingHash, device.session_token_hash)) {
    return null;
  }

  return { userId: device.user_id, deviceId: device.id };
}

export async function verifyPersistentDeviceCookieAsync(
  req: Request
): Promise<{ userId: string; deviceId: string } | null> {
  const local = verifyPersistentDeviceCookie(req);
  if (local) return local;

  const cookies = parseCookies(req);
  const raw = cookies[SESSION_COOKIE_NAME];
  if (!raw) return null;
  const dotIdx = raw.indexOf('.');
  if (dotIdx <= 0) return null;
  const deviceId = raw.slice(0, dotIdx);
  if (!deviceId) return null;

  await ensureCloudSqlHydrated().catch(() => {});
  const afterHydrate = verifyPersistentDeviceCookie(req);
  if (afterHydrate) return afterHydrate;

  const synced = await syncDeviceAndUserFromCloudByDeviceId(deviceId).catch(() => false);
  if (!synced) return null;
  return verifyPersistentDeviceCookie(req);
}

export function validateUsername(username: unknown): string | null {
  if (typeof username !== 'string') return 'Username is required.';
  const trimmed = username.trim();
  if (trimmed.length < 4) return 'Username must be at least 4 characters.';
  if (trimmed.length > 32) return 'Username must be 32 characters or fewer.';
  if (!/^[a-zA-Z0-9_]+$/.test(trimmed)) {
    return 'Username can only contain letters, numbers, and underscores.';
  }
  return null;
}

export function validateStrongPassword(password: unknown): string | null {
  if (typeof password !== 'string') return 'Password is required.';
  if (password.length < 8) return 'Password must be at least 8 characters long.';
  if (password.length > 128) return 'Password must be 128 characters or fewer.';
  if (!/[A-Z]/.test(password)) return 'Password must include at least one uppercase letter.';
  if (!/[a-z]/.test(password)) return 'Password must include at least one lowercase letter.';
  if (!/[0-9]/.test(password)) return 'Password must include at least one number.';
  if (!/[^A-Za-z0-9]/.test(password)) {
    return 'Password must include at least one special character.';
  }
  return null;
}

export function generateUserCode(): string {
  const num = crypto.randomInt(100000, 999999);
  const suffix = crypto.randomBytes(2).toString('hex').toUpperCase();
  return `P2P-${num}-${suffix}`;
}

export interface AuthedRequest extends Request {
  userId?: string;
  deviceId?: string;
  adminEmail?: string;
  adminRole?: string;
}

export interface AdminTokenPayload {
  email: string;
  role: string;
  scope: 'khuljasimsim_admin';
  iat: number;
  exp: number;
}

export function signAdminToken(email: string, role = 'super_admin'): string {
  const iat = Math.floor(Date.now() / 1000);
  const exp = iat + ADMIN_TTL_SECONDS;
  const payload: AdminTokenPayload = {
    email,
    role,
    scope: 'khuljasimsim_admin',
    iat,
    exp,
  };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', getSessionSecret())
    .update(`admin:${encoded}`)
    .digest('base64url');
  return `${encoded}.${sig}`;
}

export function verifyAdminToken(token: string): AdminTokenPayload | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const [encoded, sig] = parts;
    if (!encoded || !sig) return null;
    const expectedSig = crypto
      .createHmac('sha256', getSessionSecret())
      .update(`admin:${encoded}`)
      .digest('base64url');
    const a = Buffer.from(sig);
    const b = Buffer.from(expectedSig);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as AdminTokenPayload;
    if (
      payload.scope !== 'khuljasimsim_admin' ||
      !payload.email ||
      !payload.exp ||
      payload.exp < Math.floor(Date.now() / 1000)
    ) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

export function requireAuth(req: AuthedRequest, res: Response, next: NextFunction): void {
  void (async () => {
    let userId: string | undefined;
    let deviceId: string | undefined;
    let hadInvalidBearer = false;

    const header = req.headers.authorization;
    if (header && header.startsWith('Bearer ')) {
      const token = header.slice(7).trim();
      const payload = verifySessionToken(token);
      if (payload) {
        userId = payload.sub;
        deviceId = payload.deviceId;
      } else if (token.length > 0) {
        hadInvalidBearer = true;
      }
    }

    // Fallback to persistent HttpOnly device cookie if Bearer JWT is absent or stale (e.g. server restart)
    if (!userId || !deviceId) {
      const cookieAuth = await verifyPersistentDeviceCookieAsync(req);
      if (cookieAuth) {
        if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && !verifyCookieCsrf(req)) {
          res.status(403).json({ error: 'CSRF verification failed.' });
          return;
        }
        userId = cookieAuth.userId;
        deviceId = cookieAuth.deviceId;
      }
    }

    if (!userId || !deviceId) {
      if (hadInvalidBearer) {
        const ip = extractClientIp(req);
        strike(ip, 2);
        recordSecurityBlock('authFail', ip);
      }
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }

    let device = db
      .prepare('SELECT id FROM user_devices WHERE id = ? AND user_id = ?')
      .get(deviceId, userId) as { id: string } | undefined;

    if (!device) {
      await syncDeviceAndUserFromCloudByDeviceId(deviceId).catch(() => false);
      device = db
        .prepare('SELECT id FROM user_devices WHERE id = ? AND user_id = ?')
        .get(deviceId, userId) as { id: string } | undefined;
    }

    if (!device) {
      res.status(401).json({ error: 'Session expired or revoked. Please sign in again.' });
      return;
    }

    let user = db
      .prepare('SELECT id, account_status FROM profiles WHERE id = ?')
      .get(userId) as { id: string; account_status: string } | undefined;

    if (!user) {
      await syncProfileFromCloudById(userId).catch(() => false);
      user = db
        .prepare('SELECT id, account_status FROM profiles WHERE id = ?')
        .get(userId) as { id: string; account_status: string } | undefined;
    }

    if (!user) {
      res.status(401).json({ error: 'Account not found.' });
      return;
    }
    if (user.account_status === 'banned') {
      res.status(403).json({ error: 'This account has been banned by an administrator.' });
      return;
    }
    if (user.account_status === 'suspended') {
      res.status(403).json({ error: 'This account is currently suspended.' });
      return;
    }

    req.userId = userId;
    req.deviceId = deviceId;
    const now = new Date().toISOString();
    const nextExpiry = new Date(Date.now() + SESSION_TTL_SECONDS * 1000).toISOString();
    db.prepare('UPDATE user_devices SET last_active_at = ?, expires_at = ? WHERE id = ?').run(
      now,
      nextExpiry,
      deviceId
    );
    next();
  })().catch(next);
}

export function requireAdmin(req: AuthedRequest, res: Response, next: NextFunction): void {
  let payload: AdminTokenPayload | null = null;
  const header = req.headers.authorization;
  if (header && header.startsWith('Bearer ')) {
    payload = verifyAdminToken(header.slice(7).trim());
  } else {
    const cookies = parseCookies(req);
    const cookieToken = cookies[ADMIN_COOKIE_NAME];
    if (cookieToken) {
      if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && !verifyCookieCsrf(req)) {
        res.status(403).json({ error: 'CSRF verification failed.' });
        return;
      }
      payload = verifyAdminToken(cookieToken);
    }
  }

  if (!payload) {
    const hasAuth = Boolean(header || parseCookies(req)[ADMIN_COOKIE_NAME]);
    res.status(hasAuth ? 403 : 401).json({
      error: hasAuth ? 'Invalid or expired administrator session.' : 'Administrator authentication required.',
    });
    return;
  }

  req.adminEmail = payload.email;
  req.adminRole = payload.role;
  next();
}

// Bounded token-bucket rate limiter (CGNAT-safe: keys by userId when authenticated, IP when anonymous)
export function rateLimit(bucketKey: string, maxRequests: number, windowMs: number) {
  const refillPerSec = maxRequests / Math.max(1, windowMs / 1000);
  const limiter = createLimiter({
    name: `route:${bucketKey}`,
    capacity: maxRequests,
    refillPerSec,
  });

  return (req: Request, res: Response, next: NextFunction): void => {
    const ip = extractClientIp(req);
    const userId = (req as AuthedRequest).userId || getSessionUserIdFast(req);
    const key = userId ? `u:${userId}` : `ip:${ip}`;
    const cost = !userId && isUnderAttack() ? 2 : 1;

    const hit = limiter.take(key, cost);
    if (!hit.ok) {
      if (!userId) {
        strike(ip, 1);
      }
      recordSecurityBlock('429', ip);
      sendRateLimit429(res, hit.retryAfterSec);
      return;
    }
    next();
  };
}

export function isBlockedBetween(userA: string, userB: string): boolean {
  const row = db
    .prepare(
      `SELECT 1 FROM blocked_users
       WHERE (blocker_id = ? AND blocked_id = ?)
          OR (blocker_id = ? AND blocked_id = ?)
       LIMIT 1`
    )
    .get(userA, userB, userB, userA);
  return Boolean(row);
}

export type VerificationBadge = 'none' | 'green' | 'gold';

const ONE_WEEK_MS = 7 * 24 * 60 * 60 * 1000;

export function normalizeVerificationBadge(val: unknown): VerificationBadge {
  return val === 'green' || val === 'gold' ? val : 'none';
}

export function computeIsTrustedWeekUser(createdAt: string): boolean {
  const ts = Date.parse(createdAt);
  if (!Number.isFinite(ts)) return false;
  return Date.now() - ts >= ONE_WEEK_MS;
}

export interface ProfileRow {
  id: string;
  username: string;
  display_name: string;
  user_code: string;
  bio: string;
  avatar_url: string | null;
  account_status: string;
  is_private: number;
  is_premium?: number;
  verification_badge?: string;
  firebase_uid?: string | null;
  last_seen_at: string;
  created_at: string;
}

export interface SettingsRow {
  photo_visibility: 'everyone' | 'nobody';
  show_last_seen: number;
  show_online_status: number;
  show_read_receipts: number;
  private_account: number;
}

export function sanitizePeerProfile(
  profile: ProfileRow,
  settings: SettingsRow | undefined,
  viewerId: string,
  onlineSet: Set<string>,
  platformOverrides?: { onlineStatusEnabled?: boolean; lastSeenEnabled?: boolean }
) {
  const isSelf = profile.id === viewerId;
  const photoVisible = isSelf || !settings || settings.photo_visibility === 'everyone';
  const platformOnline = platformOverrides?.onlineStatusEnabled !== false;
  const platformLastSeen = platformOverrides?.lastSeenEnabled !== false;
  const showLastSeen = platformLastSeen && (isSelf || !settings || settings.show_last_seen === 1);
  const showOnline = platformOnline && (isSelf || !settings || settings.show_online_status === 1);
  const isPrivate = !isSelf && Boolean(settings?.private_account || profile.is_private);

  return {
    id: profile.id,
    username: profile.username,
    displayName: profile.display_name,
    userCode: profile.user_code,
    bio: isPrivate ? 'Private account' : profile.bio,
    avatarUrl: photoVisible ? profile.avatar_url : null,
    accountStatus: profile.account_status,
    isPrivate,
    isPremium: Boolean(profile.is_premium),
    verificationBadge: normalizeVerificationBadge(profile.verification_badge),
    firebaseUid: profile.firebase_uid || null,
    isTrustedWeekUser: computeIsTrustedWeekUser(profile.created_at),
    isOnline: showOnline ? onlineSet.has(profile.id) : false,
    lastSeenAt: showLastSeen ? profile.last_seen_at : null,
    createdAt: profile.created_at,
  };
}
