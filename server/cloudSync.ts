/**
 * P2P Books — minimal cloudSync (standalone books deploy).
 *
 * The full cloudSync.ts in the main repo is ~3100 lines of chats hydration
 * (profiles, conversations, messages, translate jobs, etc.). The books deploy
 * only needs the auth-related sync from the MAIN site's Cloud SQL (pgDb):
 * session secret, device/profile sync for the cookie fallback path, and
 * platform_settings sync (bookstore catalog + session secret).
 *
 * Bearer tokens are self-verifying (HMAC with SESSION_SECRET) — no DB lookup
 * needed on the hot auth path. This file handles the cookie fallback sync.
 */
import { eq, sql } from 'drizzle-orm';
import { pgDb } from '../src/db/index.ts';
import { db } from './db.ts';
import { platformSettings, profiles, userDevices } from '../src/db/schema.ts';

let hydrationDone = false;
let hydrationInFlight: Promise<void> | null = null;

/**
 * Ensure the main Cloud SQL has the auth-related tables (profiles, user_devices,
 * platform_settings). The books Cloud SQL (pgBooksDb) is handled separately by
 * books.ts (p2p_books DDL) and bookShop.ts (platform_settings).
 *
 * For the books deploy, we only hydrate what auth needs — no chats data.
 */
export async function ensureCloudSqlHydrated(forceMerge = false): Promise<void> {
  if (!pgDb) return;
  if (hydrationDone && !forceMerge) return;
  if (hydrationInFlight) return hydrationInFlight;

  hydrationInFlight = (async () => {
    try {
      // Ensure the auth tables exist on the main Cloud SQL.
      await pgDb.execute(
        sql.raw(`CREATE TABLE IF NOT EXISTS platform_settings (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          updated_at TEXT NOT NULL
        )`)
      );
      await pgDb.execute(
        sql.raw(`CREATE TABLE IF NOT EXISTS user_devices (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
          device_label TEXT NOT NULL,
          user_agent TEXT NOT NULL,
          session_token_hash TEXT,
          expires_at TEXT,
          last_active_at TEXT NOT NULL,
          created_at TEXT NOT NULL
        )`)
      );
      await pgDb.execute(
        sql.raw(`CREATE TABLE IF NOT EXISTS profiles (
          id TEXT PRIMARY KEY,
          username TEXT NOT NULL,
          username_lower TEXT NOT NULL UNIQUE,
          display_name TEXT NOT NULL,
          user_code TEXT NOT NULL UNIQUE,
          bio TEXT NOT NULL DEFAULT 'Hey there! I am using p2p chats.',
          avatar_url TEXT,
          contact_email TEXT,
          password_hash TEXT NOT NULL,
          account_status TEXT NOT NULL DEFAULT 'active',
          is_private INTEGER NOT NULL DEFAULT 0,
          is_premium INTEGER NOT NULL DEFAULT 0,
          premium_updated_at TEXT,
          verification_badge TEXT NOT NULL DEFAULT 'none',
          badge_updated_at TEXT,
          firebase_uid TEXT,
          last_seen_at TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        )`)
      );

      // Sync platform_settings from Cloud SQL → local SQLite (session secret + bookstore keys)
      const rows = await pgDb
        .select({ key: platformSettings.key, value: platformSettings.value })
        .from(platformSettings);
      const up = db.prepare(
        `INSERT INTO platform_settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      );
      const now = new Date().toISOString();
      for (const r of rows) up.run(r.key, r.value, now);

      hydrationDone = true;
    } catch (err) {
      console.warn(
        '[books-cloudsync] Cloud SQL hydration warning:',
        err instanceof Error ? err.message : err
      );
    } finally {
      hydrationInFlight = null;
    }
  })();

  return hydrationInFlight;
}

/** Persist the session secret to the main Cloud SQL platform_settings. */
export async function persistSessionSecretToCloud(secret: string): Promise<void> {
  if (!pgDb) return;
  const now = new Date().toISOString();
  await pgDb
    .insert(platformSettings)
    .values({ key: 'internal_session_secret', value: secret, updatedAt: now })
    .onConflictDoUpdate({
      target: platformSettings.key,
      set: { value: secret, updatedAt: now },
    });
}

/** Sync a device + user from the main Cloud SQL for the cookie fallback path. */
export async function syncDeviceAndUserFromCloudByDeviceId(
  deviceId: string
): Promise<boolean> {
  if (!pgDb) return false;
  try {
    const devs = await pgDb
      .select()
      .from(userDevices)
      .where(eq(userDevices.id, deviceId))
      .limit(1);
    if (!devs[0]) return false;
    const d = devs[0];
    const ok = await syncProfileFromCloudById(d.userId);
    db.prepare(
      `INSERT INTO user_devices (
        id, user_id, device_label, user_agent, session_token_hash, expires_at, last_active_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        session_token_hash = COALESCE(excluded.session_token_hash, user_devices.session_token_hash),
        expires_at = COALESCE(excluded.expires_at, user_devices.expires_at),
        last_active_at = CASE WHEN excluded.last_active_at > user_devices.last_active_at THEN excluded.last_active_at ELSE user_devices.last_active_at END`
    ).run(
      d.id,
      d.userId,
      d.deviceLabel,
      d.userAgent,
      d.sessionTokenHash ?? null,
      d.expiresAt ?? null,
      d.lastActiveAt,
      d.createdAt
    );
    return ok;
  } catch (err) {
    console.warn(
      '[books-cloudsync] device lookup fallback warning:',
      err instanceof Error ? err.message : err
    );
    return false;
  }
}

/** Sync a profile from the main Cloud SQL for the cookie fallback path. */
export async function syncProfileFromCloudById(userId: string): Promise<boolean> {
  if (!pgDb) return false;
  try {
    const rows = await pgDb
      .select()
      .from(profiles)
      .where(eq(profiles.id, userId))
      .limit(1);
    if (!rows[0]) return false;
    const p = rows[0];
    db.prepare(
      `INSERT INTO profiles (
        id, username, username_lower, display_name, user_code, bio, avatar_url,
        contact_email, password_hash, account_status, is_private, is_premium,
        premium_updated_at, verification_badge, badge_updated_at, firebase_uid,
        last_seen_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        username = excluded.username,
        username_lower = excluded.username_lower,
        display_name = excluded.display_name,
        user_code = excluded.user_code,
        bio = excluded.bio,
        avatar_url = excluded.avatar_url,
        contact_email = excluded.contact_email,
        password_hash = excluded.password_hash,
        account_status = excluded.account_status,
        is_private = excluded.is_private,
        is_premium = excluded.is_premium,
        premium_updated_at = excluded.premium_updated_at,
        verification_badge = excluded.verification_badge,
        badge_updated_at = excluded.badge_updated_at,
        firebase_uid = excluded.firebase_uid,
        last_seen_at = excluded.last_seen_at,
        updated_at = excluded.updated_at`
    ).run(
      p.id,
      p.username,
      p.usernameLower,
      p.displayName,
      p.userCode,
      p.bio,
      p.avatarUrl,
      p.contactEmail,
      p.passwordHash,
      p.accountStatus,
      p.isPrivate,
      p.isPremium,
      p.premiumUpdatedAt,
      p.verificationBadge,
      p.badgeUpdatedAt,
      p.firebaseUid,
      p.lastSeenAt,
      p.createdAt,
      p.updatedAt
    );
    return true;
  } catch (err) {
    console.warn(
      '[books-cloudsync] userId lookup fallback warning:',
      err instanceof Error ? err.message : err
    );
    return false;
  }
}

/** Sync local platform_settings → main Cloud SQL (bookstore catalog + session secret). */
export async function persistPlatformSettingsToCloud(): Promise<void> {
  if (!pgDb) return;
  const rows = db
    .prepare(`SELECT key, value, updated_at FROM platform_settings`)
    .all() as { key: string; value: string; updated_at: string }[];
  for (const r of rows) {
    try {
      await pgDb
        .insert(platformSettings)
        .values({ key: r.key, value: r.value, updatedAt: r.updated_at })
        .onConflictDoUpdate({
          target: platformSettings.key,
          set: { value: r.value, updatedAt: r.updated_at },
        });
    } catch {
      // Best-effort per-row
    }
  }
}
