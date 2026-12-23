/**
 * Atomic Firebase Auth → Cloud SQL PostgreSQL + local SQLite user sync.
 */
import crypto from 'node:crypto';
import { eq } from 'drizzle-orm';
import { pgDb } from './index.ts';
import { profiles, userDevices } from './schema.ts';
import { db as sqliteDb } from '../../server/db.ts';
import { generatePersistentSecret, hashSecretSha256 } from '../../server/auth.ts';

export interface SyncedUserRecord {
  id: string;
  username: string;
  displayName: string;
  userCode: string;
  bio: string;
  avatarUrl: string | null;
  accountStatus: 'active' | 'suspended' | 'banned';
  isPrivate: boolean;
  deviceId: string;
}

function stableUsernameFromEmail(email: string, uid: string): string {
  const local = (email.split('@')[0] || 'reader')
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '')
    .slice(0, 18);
  const suffix = uid.replace(/[^a-zA-Z0-9]/g, '').slice(-5).toLowerCase() || '00000';
  return `${local || 'reader'}_${suffix}`;
}

function stableUserCode(uid: string): string {
  return crypto.createHash('sha256').update(uid).digest('hex').slice(0, 6).toUpperCase();
}

export async function getOrCreateFirebaseUser(params: {
  uid: string;
  email: string;
  displayName?: string | null;
  avatarUrl?: string | null;
  userAgent?: string;
}): Promise<SyncedUserRecord> {
  const now = new Date().toISOString();
  const userId = `fb_${params.uid}`;
  const deviceId = `fb_dev_${params.uid}`;
  const username = stableUsernameFromEmail(params.email, params.uid);
  const displayName = (params.displayName || params.email.split('@')[0] || 'Reader').slice(0, 80);
  const userCode = stableUserCode(params.uid);
  const passwordHash = crypto.randomBytes(24).toString('hex');
  const expiresAt = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString();
  const userAgent = String(params.userAgent || 'browser').slice(0, 200);

  try {
    if (pgDb) {
      await pgDb
        .insert(profiles)
        .values({
          id: userId,
          username,
          usernameLower: username.toLowerCase(),
          displayName,
          userCode,
          bio: 'P2P Books reader',
          avatarUrl: params.avatarUrl || null,
          contactEmail: params.email || null,
          passwordHash,
          accountStatus: 'active',
          isPrivate: 0,
          firebaseUid: params.uid,
          lastSeenAt: now,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: profiles.id,
          set: {
            displayName,
            avatarUrl: params.avatarUrl || null,
            contactEmail: params.email || null,
            firebaseUid: params.uid,
            lastSeenAt: now,
            updatedAt: now,
          },
        });

      await pgDb
        .insert(userDevices)
        .values({
          id: deviceId,
          userId,
          deviceLabel: 'Web Browser',
          userAgent,
          sessionTokenHash: hashSecretSha256(generatePersistentSecret()),
          expiresAt,
          lastActiveAt: now,
          createdAt: now,
        })
        .onConflictDoUpdate({
          target: userDevices.id,
          set: {
            lastActiveAt: now,
          },
        });

      const rows = await pgDb
        .select({
          id: profiles.id,
          username: profiles.username,
          displayName: profiles.displayName,
          userCode: profiles.userCode,
          bio: profiles.bio,
          avatarUrl: profiles.avatarUrl,
          accountStatus: profiles.accountStatus,
          isPrivate: profiles.isPrivate,
        })
        .from(profiles)
        .where(eq(profiles.id, userId))
        .limit(1);

      const saved = rows[0];
      if (saved) {
        sqliteDb
          .prepare(
            `INSERT INTO profiles (
              id, username, username_lower, display_name, user_code, bio, avatar_url,
              contact_email, password_hash, account_status, is_private, last_seen_at, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              display_name = excluded.display_name,
              avatar_url = excluded.avatar_url,
              contact_email = excluded.contact_email,
              last_seen_at = excluded.last_seen_at,
              updated_at = excluded.updated_at`
          )
          .run(
            saved.id,
            saved.username,
            saved.username.toLowerCase(),
            saved.displayName,
            saved.userCode,
            saved.bio,
            saved.avatarUrl,
            params.email || null,
            passwordHash,
            saved.accountStatus,
            saved.isPrivate,
            now,
            now,
            now
          );

        sqliteDb
          .prepare(
            `INSERT INTO user_devices (
              id, user_id, device_label, user_agent, session_token_hash, expires_at, last_active_at, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET last_active_at = excluded.last_active_at`
          )
          .run(
            deviceId,
            saved.id,
            'Web Browser',
            userAgent,
            hashSecretSha256(generatePersistentSecret()),
            expiresAt,
            now,
            now
          );

        return {
          id: saved.id,
          username: saved.username,
          displayName: saved.displayName,
          userCode: saved.userCode,
          bio: saved.bio,
          avatarUrl: saved.avatarUrl,
          accountStatus: (saved.accountStatus as 'active' | 'suspended' | 'banned') || 'active',
          isPrivate: Boolean(saved.isPrivate),
          deviceId,
        };
      }
    }

    // Local SQLite fallback when pgDb isn't initialized
    sqliteDb
      .prepare(
        `INSERT INTO profiles (
          id, username, username_lower, display_name, user_code, bio, avatar_url,
          contact_email, password_hash, account_status, is_private, last_seen_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 0, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          display_name = excluded.display_name,
          avatar_url = excluded.avatar_url,
          contact_email = excluded.contact_email,
          last_seen_at = excluded.last_seen_at,
          updated_at = excluded.updated_at`
      )
      .run(
        userId,
        username,
        username.toLowerCase(),
        displayName,
        userCode,
        'P2P Books reader',
        params.avatarUrl || null,
        params.email || null,
        passwordHash,
        now,
        now,
        now
      );

    sqliteDb
      .prepare(
        `INSERT INTO user_devices (
          id, user_id, device_label, user_agent, session_token_hash, expires_at, last_active_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET last_active_at = excluded.last_active_at`
      )
      .run(
        deviceId,
        userId,
        'Web Browser',
        userAgent,
        hashSecretSha256(generatePersistentSecret()),
        expiresAt,
        now,
        now
      );

    return {
      id: userId,
      username,
      displayName,
      userCode,
      bio: 'P2P Books reader',
      avatarUrl: params.avatarUrl || null,
      accountStatus: 'active',
      isPrivate: false,
      deviceId,
    };
  } catch (error) {
    console.error('Database user upsert failed:', error);
    throw new Error('Database query failed. Please try again later.', { cause: error });
  }
}
