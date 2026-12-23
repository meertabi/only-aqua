/**
 * Username + password authentication routes backed by Cloud SQL (PostgreSQL)
 * with local SQLite cache sync for offline/cookie auth compatibility.
 */
import crypto from 'node:crypto';
import express from 'express';
import { eq } from 'drizzle-orm';
import { pgDb } from '../src/db/index.ts';
import { profiles, userDevices } from '../src/db/schema.ts';
import { db as sqliteDb } from './db.ts';
import {
  clearUserSessionCookie,
  generatePersistentSecret,
  generateUserCode,
  hashPassword,
  hashSecretSha256,
  setUserSessionCookie,
  signSessionToken,
  validateUsername,
  verifyPassword,
} from './auth.ts';
import { createLimiter, extractClientIp, sendRateLimit429 } from './security.ts';

interface ProfileRow {
  id: string;
  username: string;
  usernameLower: string;
  displayName: string;
  userCode: string;
  bio: string;
  avatarUrl: string | null;
  passwordHash: string;
  accountStatus: string;
  isPrivate: number;
}

function mirrorProfileAndDeviceToSqlite(
  profile: ProfileRow,
  deviceId: string,
  secretHash: string,
  expiresAt: string,
  userAgent: string,
  now: string
): void {
  sqliteDb
    .prepare(
      `INSERT INTO profiles (
        id, username, username_lower, display_name, user_code, bio, avatar_url,
        password_hash, account_status, is_private, last_seen_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        username = excluded.username,
        display_name = excluded.display_name,
        avatar_url = excluded.avatar_url,
        password_hash = excluded.password_hash,
        account_status = excluded.account_status,
        is_private = excluded.is_private,
        last_seen_at = excluded.last_seen_at,
        updated_at = excluded.updated_at`
    )
    .run(
      profile.id,
      profile.username,
      profile.usernameLower,
      profile.displayName,
      profile.userCode,
      profile.bio,
      profile.avatarUrl,
      profile.passwordHash,
      profile.accountStatus,
      profile.isPrivate,
      now,
      now,
      now
    );

  sqliteDb
    .prepare(
      `INSERT INTO user_devices (
        id, user_id, device_label, user_agent, session_token_hash, expires_at, last_active_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        session_token_hash = excluded.session_token_hash,
        expires_at = excluded.expires_at,
        last_active_at = excluded.last_active_at`
    )
    .run(deviceId, profile.id, 'Web Browser', userAgent, secretHash, expiresAt, now, now);
}

export function createUserAuthRouter() {
  const router = express.Router();
  const loginLimiter = createLimiter({ name: 'user_login', capacity: 15, refillPerSec: 0.25 });
  const registerLimiter = createLimiter({ name: 'user_register', capacity: 10, refillPerSec: 0.1 });

  router.post('/register', (req, res) => {
    void (async () => {
      const ip = extractClientIp(req);
      const limit = registerLimiter.take(ip);
      if (!limit.ok) {
        sendRateLimit429(res, limit.retryAfterSec, 'Too many signup attempts. Please wait a moment.');
        return;
      }

      const usernameErr = validateUsername(req.body?.username);
      if (usernameErr) {
        res.status(400).json({ error: usernameErr });
        return;
      }
      const rawPassword = req.body?.password;
      if (typeof rawPassword !== 'string' || rawPassword.length < 6) {
        res.status(400).json({ error: 'Password must be at least 6 characters.' });
        return;
      }
      if (rawPassword.length > 128) {
        res.status(400).json({ error: 'Password must be 128 characters or fewer.' });
        return;
      }

      const username = String(req.body.username).trim();
      const usernameLower = username.toLowerCase();
      const displayNameRaw = typeof req.body?.displayName === 'string' ? req.body.displayName.trim() : '';
      const displayName = (displayNameRaw || username).slice(0, 80);
      const userId = `u_${crypto.randomUUID()}`;
      const userCode = generateUserCode();
      const passwordHash = await hashPassword(rawPassword);
      const now = new Date().toISOString();
      const deviceId = `d_${crypto.randomUUID()}`;
      const deviceSecret = generatePersistentSecret();
      const secretHash = hashSecretSha256(deviceSecret);
      const expiresAt = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString();
      const userAgent = String(req.headers['user-agent'] || 'browser').slice(0, 200);

      // Check existing username in Cloud SQL and SQLite
      if (pgDb) {
        const existingPg = await pgDb
          .select({ id: profiles.id })
          .from(profiles)
          .where(eq(profiles.usernameLower, usernameLower))
          .limit(1);
        if (existingPg[0]) {
          res.status(409).json({ error: 'That username is already taken.' });
          return;
        }
      }
      const existingLocal = sqliteDb
        .prepare('SELECT id FROM profiles WHERE username_lower = ?')
        .get(usernameLower) as { id: string } | undefined;
      if (existingLocal) {
        res.status(409).json({ error: 'That username is already taken.' });
        return;
      }

      const record: ProfileRow = {
        id: userId,
        username,
        usernameLower,
        displayName,
        userCode,
        bio: 'P2P Books reader',
        avatarUrl: null,
        passwordHash,
        accountStatus: 'active',
        isPrivate: 0,
      };

      if (pgDb) {
        await pgDb.insert(profiles).values({
          id: record.id,
          username: record.username,
          usernameLower: record.usernameLower,
          displayName: record.displayName,
          userCode: record.userCode,
          bio: record.bio,
          avatarUrl: null,
          passwordHash: record.passwordHash,
          accountStatus: 'active',
          isPrivate: 0,
          lastSeenAt: now,
          createdAt: now,
          updatedAt: now,
        });
        await pgDb.insert(userDevices).values({
          id: deviceId,
          userId: record.id,
          deviceLabel: 'Web Browser',
          userAgent,
          sessionTokenHash: secretHash,
          expiresAt,
          lastActiveAt: now,
          createdAt: now,
        });
      }

      mirrorProfileAndDeviceToSqlite(record, deviceId, secretHash, expiresAt, userAgent, now);
      setUserSessionCookie(req, res, deviceId, deviceSecret);

      res.status(201).json({
        id: record.id,
        username: record.username,
        displayName: record.displayName,
        userCode: record.userCode,
        bio: record.bio,
        avatarUrl: record.avatarUrl,
        accountStatus: 'active' as const,
        isPrivate: false,
        token: signSessionToken(record.id, deviceId),
      });
    })().catch((error: unknown) => {
      console.error('Register failed:', error);
      res.status(500).json({ error: 'Could not create account. Please try again.' });
    });
  });

  router.post('/login', (req, res) => {
    void (async () => {
      const ip = extractClientIp(req);
      const limit = loginLimiter.take(ip);
      if (!limit.ok) {
        sendRateLimit429(res, limit.retryAfterSec, 'Too many login attempts. Please wait a moment.');
        return;
      }

      const rawUsername = typeof req.body?.username === 'string' ? req.body.username.trim() : '';
      const rawPassword = typeof req.body?.password === 'string' ? req.body.password : '';
      if (!rawUsername || !rawPassword) {
        res.status(400).json({ error: 'Username and password are required.' });
        return;
      }
      if (rawUsername.length > 64 || rawPassword.length > 128) {
        res.status(401).json({ error: 'Invalid username or password.' });
        return;
      }

      const usernameLower = rawUsername.toLowerCase();
      let record: ProfileRow | null = null;

      if (pgDb) {
        const rows = await pgDb
          .select({
            id: profiles.id,
            username: profiles.username,
            usernameLower: profiles.usernameLower,
            displayName: profiles.displayName,
            userCode: profiles.userCode,
            bio: profiles.bio,
            avatarUrl: profiles.avatarUrl,
            passwordHash: profiles.passwordHash,
            accountStatus: profiles.accountStatus,
            isPrivate: profiles.isPrivate,
          })
          .from(profiles)
          .where(eq(profiles.usernameLower, usernameLower))
          .limit(1);
        if (rows[0]) {
          record = rows[0];
        }
      }

      if (!record) {
        const local = sqliteDb
          .prepare(
            `SELECT id, username, username_lower, display_name, user_code, bio, avatar_url,
                    password_hash, account_status, is_private
             FROM profiles WHERE username_lower = ?`
          )
          .get(usernameLower) as
          | {
              id: string;
              username: string;
              username_lower: string;
              display_name: string;
              user_code: string;
              bio: string;
              avatar_url: string | null;
              password_hash: string;
              account_status: string;
              is_private: number;
            }
          | undefined;
        if (local) {
          record = {
            id: local.id,
            username: local.username,
            usernameLower: local.username_lower,
            displayName: local.display_name,
            userCode: local.user_code,
            bio: local.bio,
            avatarUrl: local.avatar_url,
            passwordHash: local.password_hash,
            accountStatus: local.account_status,
            isPrivate: local.is_private,
          };
        }
      }

      if (!record) {
        res.status(401).json({ error: 'Invalid username or password.' });
        return;
      }

      const valid = await verifyPassword(rawPassword, record.passwordHash);
      if (!valid) {
        res.status(401).json({ error: 'Invalid username or password.' });
        return;
      }

      if (record.accountStatus !== 'active') {
        res.status(403).json({ error: 'This account is not active.' });
        return;
      }

      const now = new Date().toISOString();
      const deviceId = `d_${crypto.randomUUID()}`;
      const deviceSecret = generatePersistentSecret();
      const secretHash = hashSecretSha256(deviceSecret);
      const expiresAt = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString();
      const userAgent = String(req.headers['user-agent'] || 'browser').slice(0, 200);

      if (pgDb) {
        await pgDb
          .update(profiles)
          .set({ lastSeenAt: now, updatedAt: now })
          .where(eq(profiles.id, record.id));
        await pgDb.insert(userDevices).values({
          id: deviceId,
          userId: record.id,
          deviceLabel: 'Web Browser',
          userAgent,
          sessionTokenHash: secretHash,
          expiresAt,
          lastActiveAt: now,
          createdAt: now,
        });
      }

      mirrorProfileAndDeviceToSqlite(record, deviceId, secretHash, expiresAt, userAgent, now);
      setUserSessionCookie(req, res, deviceId, deviceSecret);

      res.json({
        id: record.id,
        username: record.username,
        displayName: record.displayName,
        userCode: record.userCode,
        bio: record.bio,
        avatarUrl: record.avatarUrl,
        accountStatus: 'active' as const,
        isPrivate: Boolean(record.isPrivate),
        token: signSessionToken(record.id, deviceId),
      });
    })().catch((error: unknown) => {
      console.error('Login failed:', error);
      res.status(500).json({ error: 'Could not sign in. Please try again.' });
    });
  });

  router.post('/logout', (req, res) => {
    clearUserSessionCookie(req, res);
    res.json({ ok: true });
  });

  return router;
}
