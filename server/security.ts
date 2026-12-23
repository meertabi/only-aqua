import type { IncomingMessage } from 'node:http';
import type { Request, Response } from 'express';
import { verifyPersistentDeviceCookie, verifySessionToken } from './auth.ts';

export const DEFAULT_RATE_LIMIT_MESSAGE =
  'Too many requests. Please wait a moment and try again.';

export const MAX_OPEN_WS_CONNECTIONS = 4000;

const SWEEP_INTERVAL_MS = 60_000;
const IDLE_BUCKET_EVICT_MS = 10 * 60_000;
const STRIKE_WINDOW_MS = 5 * 60_000;
const STRIKE_THRESHOLD = 60;
const FIRST_BAN_SECONDS = 10 * 60;
const REPEAT_BAN_SECONDS = 60 * 60;
const REPEAT_OFFENCE_MEMORY_MS = 24 * 60 * 60_000;
const RECENT_STRIKE_WINDOW_MS = 10 * 60_000;
const MAX_SECURITY_MAP_KEYS = 50_000;

const LOGIN_FAIL_WINDOW_MS = 15 * 60_000;
const LOGIN_LOCK_THRESHOLD = 10;
const LOGIN_LOCK_SECONDS = 15 * 60;

const AI_PER_MINUTE_LIMIT = 30;
const AI_DAILY_CAP = 500;

export function isUnderAttack(): boolean {
  return process.env.P2P_UNDER_ATTACK === '1';
}

export function getTrustProxyHops(): number {
  const raw = Number.parseInt(process.env.TRUST_PROXY_HOPS || '1', 10);
  return Number.isFinite(raw) && raw >= 1 ? raw : 1;
}

export function normalizeClientIp(raw: string | undefined | null): string {
  if (!raw || typeof raw !== 'string') return 'unknown';
  const cleaned = raw.replace(/^::ffff:/i, '').trim();
  return cleaned || 'unknown';
}

export function extractClientIp(req: Request): string {
  return normalizeClientIp(req.ip || req.socket?.remoteAddress);
}

export function extractWsClientIp(req: IncomingMessage): string {
  const xff = req.headers['x-forwarded-for'];
  const headerStr = Array.isArray(xff) ? xff.join(',') : typeof xff === 'string' ? xff : '';
  if (headerStr) {
    const parts = headerStr
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length > 0) {
      const hops = getTrustProxyHops();
      const idx = Math.max(0, parts.length - hops);
      return normalizeClientIp(parts[idx]);
    }
  }
  return normalizeClientIp(req.socket?.remoteAddress);
}

export function sendRateLimit429(
  res: Response,
  retryAfterSec: number,
  message = DEFAULT_RATE_LIMIT_MESSAGE
): void {
  const safeRetry = Math.max(1, Math.ceil(retryAfterSec));
  res.setHeader('Retry-After', String(safeRetry));
  res.status(429).json({ error: message });
}

export function getSessionUserIdFast(req: Request): string | null {
  const header = req.headers.authorization;
  if (header && header.startsWith('Bearer ')) {
    const token = header.slice(7).trim();
    if (token) {
      const payload = verifySessionToken(token);
      if (payload?.sub) return payload.sub;
    }
  }
  const cookieSession = verifyPersistentDeviceCookie(req);
  return cookieSession?.userId || null;
}

// ============================================================================
// Bounded Token-Bucket Rate Limiter
// ============================================================================

export interface RateLimiterOptions {
  name: string;
  capacity: number;
  refillPerSec: number;
  maxKeys?: number;
}

export interface RateLimitResult {
  ok: boolean;
  retryAfterSec: number;
}

export interface RateLimiter {
  readonly name: string;
  take(key: string, cost?: number): RateLimitResult;
  size(): number;
}

interface TokenBucketEntry {
  tokens: number;
  last: number;
}

interface InternalLimiterEntry {
  name: string;
  capacity: number;
  refillPerSec: number;
  maxKeys: number;
  buckets: Map<string, TokenBucketEntry>;
}

const registeredLimiters: InternalLimiterEntry[] = [];

function trimMapToTarget<K, V>(map: Map<K, V>, maxKeys: number): void {
  if (map.size <= maxKeys) return;
  const target = Math.max(1, Math.floor(maxKeys * 0.8));
  for (const key of map.keys()) {
    if (map.size <= target) break;
    map.delete(key);
  }
}

export function createLimiter(options: RateLimiterOptions): RateLimiter {
  const capacity = Math.max(1, options.capacity);
  const refillPerSec = Math.max(0.00001, options.refillPerSec);
  const maxKeys = Math.max(100, options.maxKeys ?? MAX_SECURITY_MAP_KEYS);
  const buckets = new Map<string, TokenBucketEntry>();

  registeredLimiters.push({
    name: options.name,
    capacity,
    refillPerSec,
    maxKeys,
    buckets,
  });

  return {
    name: options.name,
    take(key: string, cost = 1): RateLimitResult {
      const now = Date.now();
      const safeCost = Math.max(1, cost);
      let entry = buckets.get(key);

      if (!entry) {
        entry = { tokens: capacity, last: now };
      } else {
        const elapsedSec = Math.max(0, (now - entry.last) / 1000);
        entry.tokens = Math.min(capacity, entry.tokens + elapsedSec * refillPerSec);
        entry.last = now;
        // Refresh insertion order for true LRU eviction
        buckets.delete(key);
      }

      if (entry.tokens >= safeCost) {
        entry.tokens -= safeCost;
        buckets.set(key, entry);
        trimMapToTarget(buckets, maxKeys);
        return { ok: true, retryAfterSec: 0 };
      }

      buckets.set(key, entry);
      trimMapToTarget(buckets, maxKeys);
      const deficit = safeCost - entry.tokens;
      const retryAfterSec = Math.max(1, Math.ceil(deficit / refillPerSec));
      return { ok: false, retryAfterSec };
    },
    size(): number {
      return buckets.size;
    },
  };
}

// ============================================================================
// Security Block Stats & 60-Second Summary Logger (Never logs secrets/PII)
// ============================================================================

export type SecurityBlockReason =
  | '429'
  | 'ban'
  | 'wsRejected'
  | 'malformed'
  | 'authFail'
  | 'aiLimit'
  | 'accountLock';

const statsCounters: Record<SecurityBlockReason, number> = {
  '429': 0,
  ban: 0,
  wsRejected: 0,
  malformed: 0,
  authFail: 0,
  aiLimit: 0,
  accountLock: 0,
};

const ipBlockCounts = new Map<string, number>();

export function recordSecurityBlock(reason: SecurityBlockReason, ip?: string): void {
  statsCounters[reason] = (statsCounters[reason] || 0) + 1;
  if (ip && ip !== 'unknown') {
    const prev = ipBlockCounts.get(ip) || 0;
    ipBlockCounts.set(ip, prev + 1);
    if (ipBlockCounts.size > 500) {
      trimMapToTarget(ipBlockCounts, 500);
    }
  }
}

function flushSecuritySummaryIfNeeded(): void {
  const total =
    statsCounters['429'] +
    statsCounters.ban +
    statsCounters.wsRejected +
    statsCounters.malformed +
    statsCounters.authFail +
    statsCounters.aiLimit +
    statsCounters.accountLock;

  if (total <= 0) return;

  const topIps = Array.from(ipBlockCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([ip, count]) => `${ip}(${count})`)
    .join(',');

  console.log(
    `[security] last 60s: 429=${statsCounters['429']} ban=${statsCounters.ban} wsRejected=${statsCounters.wsRejected} malformed=${statsCounters.malformed} authFail=${statsCounters.authFail} aiLimit=${statsCounters.aiLimit} accountLock=${statsCounters.accountLock} topIPs=${topIps || 'none'}`
  );

  statsCounters['429'] = 0;
  statsCounters.ban = 0;
  statsCounters.wsRejected = 0;
  statsCounters.malformed = 0;
  statsCounters.authFail = 0;
  statsCounters.aiLimit = 0;
  statsCounters.accountLock = 0;
  ipBlockCounts.clear();
}

// ============================================================================
// Strike Tracker & Temporary IP Bans (Bounded, Non-CGNAT Logged-In Safe)
// ============================================================================

interface StrikeRecord {
  windowStart: number;
  count: number;
  lastStrikeAt: number;
  bannedUntil: number;
  banCount: number;
  offenceExpiry: number;
}

const strikeRecords = new Map<string, StrikeRecord>();

export function strike(ip: string, weight = 1): void {
  if (!ip || ip === 'unknown') return;
  const now = Date.now();
  const safeWeight = Math.max(1, Math.floor(weight));

  let rec = strikeRecords.get(ip);
  if (!rec) {
    rec = {
      windowStart: now,
      count: 0,
      lastStrikeAt: now,
      bannedUntil: 0,
      banCount: 0,
      offenceExpiry: 0,
    };
  } else {
    strikeRecords.delete(ip);
  }

  rec.lastStrikeAt = now;
  if (rec.bannedUntil > now) {
    strikeRecords.set(ip, rec);
    trimMapToTarget(strikeRecords, MAX_SECURITY_MAP_KEYS);
    return;
  }

  if (now - rec.windowStart > STRIKE_WINDOW_MS) {
    rec.windowStart = now;
    rec.count = 0;
  }

  rec.count += safeWeight;
  if (rec.count >= STRIKE_THRESHOLD) {
    const isRepeat = rec.banCount >= 1 && rec.offenceExpiry > now;
    const banSeconds = isRepeat ? REPEAT_BAN_SECONDS : FIRST_BAN_SECONDS;
    rec.bannedUntil = now + banSeconds * 1000;
    rec.banCount = (isRepeat ? rec.banCount : 0) + 1;
    rec.offenceExpiry = now + REPEAT_OFFENCE_MEMORY_MS;
    rec.count = 0;
    rec.windowStart = now;
    recordSecurityBlock('ban', ip);
  }

  strikeRecords.set(ip, rec);
  trimMapToTarget(strikeRecords, MAX_SECURITY_MAP_KEYS);
}

export function isBanned(ip: string): number {
  if (!ip || ip === 'unknown') return 0;
  const rec = strikeRecords.get(ip);
  if (!rec) return 0;
  const now = Date.now();
  if (rec.bannedUntil <= now) return 0;
  return Math.max(1, Math.ceil((rec.bannedUntil - now) / 1000));
}

export function hasRecentStrikes(ip: string, withinMs = RECENT_STRIKE_WINDOW_MS): boolean {
  if (!ip || ip === 'unknown') return false;
  const rec = strikeRecords.get(ip);
  if (!rec) return false;
  const now = Date.now();
  return now - rec.lastStrikeAt <= withinMs && (rec.count > 0 || rec.banCount > 0 || rec.bannedUntil > now);
}

// ============================================================================
// Account Login Lockout (10 Failed Attempts -> 15 min lock)
// ============================================================================

interface FailedLoginRecord {
  count: number;
  windowStart: number;
  lockedUntil: number;
}

const failedLoginAttempts = new Map<string, FailedLoginRecord>();

export function isAccountLoginLocked(accountLower: string): number {
  if (!accountLower) return 0;
  const rec = failedLoginAttempts.get(accountLower);
  if (!rec) return 0;
  const now = Date.now();
  if (rec.lockedUntil <= now) return 0;
  return Math.max(1, Math.ceil((rec.lockedUntil - now) / 1000));
}

export function recordFailedLoginAttempt(accountLower: string): number {
  if (!accountLower) return 0;
  const now = Date.now();
  let rec = failedLoginAttempts.get(accountLower);
  if (!rec) {
    rec = { count: 0, windowStart: now, lockedUntil: 0 };
  } else {
    failedLoginAttempts.delete(accountLower);
  }

  if (rec.lockedUntil > now) {
    failedLoginAttempts.set(accountLower, rec);
    return Math.max(1, Math.ceil((rec.lockedUntil - now) / 1000));
  }

  if (now - rec.windowStart > LOGIN_FAIL_WINDOW_MS) {
    rec.windowStart = now;
    rec.count = 0;
  }

  rec.count += 1;
  let lockedSeconds = 0;
  if (rec.count >= LOGIN_LOCK_THRESHOLD) {
    rec.lockedUntil = now + LOGIN_LOCK_SECONDS * 1000;
    lockedSeconds = LOGIN_LOCK_SECONDS;
    rec.count = 0;
    rec.windowStart = now;
  }

  failedLoginAttempts.set(accountLower, rec);
  trimMapToTarget(failedLoginAttempts, MAX_SECURITY_MAP_KEYS);
  return lockedSeconds;
}

export function clearFailedLoginAttempts(accountLower: string): void {
  if (!accountLower) return;
  failedLoginAttempts.delete(accountLower);
}

// ============================================================================
// AI Endpoints Rate + Daily UTC Cap (30/min and 500/UTC-day)
// ============================================================================

const aiMinuteLimiter = createLimiter({
  name: 'ai_per_minute',
  capacity: AI_PER_MINUTE_LIMIT,
  refillPerSec: AI_PER_MINUTE_LIMIT / 60,
});

const translateStartHourlyLimiter = createLimiter({
  name: 'translate_start_hourly',
  capacity: 20,
  refillPerSec: 20 / 3600,
});

let aiDailyUtcDay = new Date().toISOString().slice(0, 10);
const aiDailyCounts = new Map<string, number>();

function getSecondsUntilNextUtcMidnight(now = new Date()): number {
  const nextMidnight = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate() + 1,
    0,
    0,
    0,
    0
  );
  return Math.max(1, Math.ceil((nextMidnight - now.getTime()) / 1000));
}

function resetAiDailyIfUtcRolledOver(): void {
  const todayUtc = new Date().toISOString().slice(0, 10);
  if (todayUtc !== aiDailyUtcDay) {
    aiDailyUtcDay = todayUtc;
    aiDailyCounts.clear();
  }
}

export function checkAiLimitByKey(
  key: string,
  options?: { isAnonymous?: boolean }
): { ok: boolean; retryAfterSec: number; reason?: 'rate' | 'daily' } {
  const isAnon = Boolean(options?.isAnonymous);
  const cost = isAnon && isUnderAttack() ? 2 : 1;
  const minHit = aiMinuteLimiter.take(key, cost);
  if (!minHit.ok) {
    return { ok: false, retryAfterSec: minHit.retryAfterSec, reason: 'rate' };
  }

  resetAiDailyIfUtcRolledOver();
  const dailyCap = isAnon && isUnderAttack() ? Math.floor(AI_DAILY_CAP / 2) : AI_DAILY_CAP;
  const prevCount = aiDailyCounts.get(key) || 0;
  if (prevCount >= dailyCap) {
    return {
      ok: false,
      retryAfterSec: getSecondsUntilNextUtcMidnight(),
      reason: 'daily',
    };
  }

  aiDailyCounts.delete(key);
  aiDailyCounts.set(key, prevCount + 1);
  trimMapToTarget(aiDailyCounts, MAX_SECURITY_MAP_KEYS);
  return { ok: true, retryAfterSec: 0 };
}

export function checkUserAiLimit(userId: string) {
  return checkAiLimitByKey(`u:${userId}`, { isAnonymous: false });
}

export function checkTranslateStartLimit(key: string, isAnonymous: boolean): RateLimitResult {
  const cost = isAnonymous && isUnderAttack() ? 2 : 1;
  return translateStartHourlyLimiter.take(key, cost);
}

// ============================================================================
// Shared WebSocket Upgrade Rate Limiter & Open Socket Counter
// ============================================================================

export const wsUpgradeLimiter = createLimiter({
  name: 'ws_upgrade',
  capacity: 60,
  refillPerSec: 1,
});

let openWsCount = 0;

export function getOpenWsCount(): number {
  return openWsCount;
}

export function incrementOpenWsCount(): number {
  openWsCount += 1;
  return openWsCount;
}

export function decrementOpenWsCount(): number {
  openWsCount = Math.max(0, openWsCount - 1);
  return openWsCount;
}

// ============================================================================
// Optional Cloudflare Turnstile Verification
// ============================================================================

export function getTurnstileSiteKey(): string | null {
  const siteKey = (process.env.TURNSTILE_SITE_KEY || '').trim();
  const secretKey = (process.env.TURNSTILE_SECRET_KEY || '').trim();
  if (!siteKey || !secretKey) return null;
  return siteKey;
}

export function isTurnstileConfigured(): boolean {
  return getTurnstileSiteKey() !== null;
}

export async function verifyTurnstileToken(token: unknown, remoteIp?: string): Promise<boolean> {
  const secretKey = (process.env.TURNSTILE_SECRET_KEY || '').trim();
  const siteKey = (process.env.TURNSTILE_SITE_KEY || '').trim();
  if (!siteKey || !secretKey) {
    return true;
  }
  if (typeof token !== 'string' || !token.trim()) {
    return false;
  }
  try {
    const form = new URLSearchParams();
    form.set('secret', secretKey);
    form.set('response', token.trim());
    if (remoteIp && remoteIp !== 'unknown' && remoteIp !== '127.0.0.1' && remoteIp !== '::1') {
      form.set('remoteip', remoteIp);
    }
    const resp = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
      signal: AbortSignal.timeout(8000),
    });
    if (!resp.ok) return false;
    const data = (await resp.json()) as { success?: boolean };
    return Boolean(data?.success);
  } catch {
    return false;
  }
}

// ============================================================================
// Periodic Bounded Memory Sweep & Summary Logger (every 60s)
// ============================================================================

function sweepSecurityMaps(): void {
  const now = Date.now();
  resetAiDailyIfUtcRolledOver();

  for (const limiter of registeredLimiters) {
    for (const [key, entry] of limiter.buckets.entries()) {
      const elapsedSec = Math.max(0, (now - entry.last) / 1000);
      const refilled = Math.min(limiter.capacity, entry.tokens + elapsedSec * limiter.refillPerSec);
      if (refilled >= limiter.capacity && now - entry.last > IDLE_BUCKET_EVICT_MS) {
        limiter.buckets.delete(key);
      }
    }
    trimMapToTarget(limiter.buckets, limiter.maxKeys);
  }

  for (const [ip, rec] of strikeRecords.entries()) {
    if (
      rec.bannedUntil <= now &&
      rec.offenceExpiry <= now &&
      now - rec.lastStrikeAt > 30 * 60_000
    ) {
      strikeRecords.delete(ip);
    }
  }
  trimMapToTarget(strikeRecords, MAX_SECURITY_MAP_KEYS);

  for (const [account, rec] of failedLoginAttempts.entries()) {
    if (rec.lockedUntil <= now && now - rec.windowStart > LOGIN_FAIL_WINDOW_MS * 2) {
      failedLoginAttempts.delete(account);
    }
  }
  trimMapToTarget(failedLoginAttempts, MAX_SECURITY_MAP_KEYS);

  flushSecuritySummaryIfNeeded();
}

setInterval(sweepSecurityMaps, SWEEP_INTERVAL_MS).unref();

export function getSecurityDiagnostics() {
  return {
    openWsCount,
    banListSize: strikeRecords.size,
    loginLockMapSize: failedLoginAttempts.size,
    aiDailyMapSize: aiDailyCounts.size,
    limiters: registeredLimiters.map((l) => ({
      name: l.name,
      size: l.buckets.size,
      maxKeys: l.maxKeys,
    })),
  };
}
