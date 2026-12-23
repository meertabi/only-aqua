/**
 * Admin authentication routes for /khuljasimsim.
 * Verifies against ADMIN_EMAIL/ADMIN_PASSWORD env vars when configured,
 * otherwise against the scrypt-hashed admin_credentials row in Cloud SQL / SQLite.
 */
import express from 'express';
import { eq, or, sql } from 'drizzle-orm';
import { pgDb } from '../src/db/index.ts';
import { adminCredentials, adminRoles, profiles } from '../src/db/schema.ts';
import { db as sqliteDb } from './db.ts';
import {
  clearAdminSessionCookie,
  requireAdmin,
  setAdminSessionCookie,
  signAdminToken,
  timingSafeEqualStr,
  verifyPassword,
  type AuthedRequest,
} from './auth.ts';
import { authorizeB2, isB2Configured } from './b2.ts';
import { createLimiter, extractClientIp, sendRateLimit429 } from './security.ts';

async function loadStoredAdminCredentials(): Promise<{
  adminEmail: string;
  passwordHash: string;
} | null> {
  if (pgDb) {
    try {
      const rows = await pgDb
        .select({
          adminEmail: adminCredentials.adminEmail,
          passwordHash: adminCredentials.passwordHash,
        })
        .from(adminCredentials)
        .where(eq(adminCredentials.id, 1))
        .limit(1);
      if (rows[0]) {
        return rows[0];
      }
    } catch (err) {
      console.warn('Cloud SQL admin_credentials lookup failed, checking local cache:', err);
    }
  }

  const local = sqliteDb
    .prepare('SELECT admin_email, password_hash FROM admin_credentials WHERE id = 1')
    .get() as { admin_email: string; password_hash: string } | undefined;

  if (!local) return null;
  return {
    adminEmail: local.admin_email,
    passwordHash: local.password_hash,
  };
}

async function loadDelegatedAdminByEmail(emailLower: string): Promise<{
  email: string;
  role: string;
  passwordHash: string;
} | null> {
  if (pgDb) {
    try {
      const rows = await pgDb
        .select({
          contactEmail: profiles.contactEmail,
          username: profiles.username,
          passwordHash: profiles.passwordHash,
          accountStatus: profiles.accountStatus,
          role: adminRoles.role,
        })
        .from(adminRoles)
        .innerJoin(profiles, eq(adminRoles.userId, profiles.id))
        .where(
          or(
            sql`LOWER(COALESCE(${profiles.contactEmail}, '')) = ${emailLower}`,
            eq(profiles.usernameLower, emailLower)
          )
        )
        .limit(1);
      const row = rows[0];
      if (row && row.accountStatus === 'active' && row.passwordHash) {
        return {
          email: row.contactEmail || row.username,
          role: row.role || 'admin',
          passwordHash: row.passwordHash,
        };
      }
    } catch (err) {
      console.warn('Cloud SQL admin_roles lookup failed, checking local cache:', err);
    }
  }

  try {
    const local = sqliteDb
      .prepare(
        `SELECT p.contact_email, p.username, p.password_hash, p.account_status, r.role
         FROM admin_roles r
         INNER JOIN profiles p ON r.user_id = p.id
         WHERE LOWER(COALESCE(p.contact_email, '')) = ? OR p.username_lower = ?
         LIMIT 1`
      )
      .get(emailLower, emailLower) as
      | {
          contact_email: string | null;
          username: string;
          password_hash: string;
          account_status: string;
          role: string;
        }
      | undefined;
    if (local && local.account_status === 'active' && local.password_hash) {
      return {
        email: local.contact_email || local.username,
        role: local.role || 'admin',
        passwordHash: local.password_hash,
      };
    }
  } catch {
    // admin_roles table may not exist in older local sqlite snapshot
  }
  return null;
}

export function createAdminAuthRouter() {
  const router = express.Router();
  const loginLimiter = createLimiter({ name: 'admin_login', capacity: 8, refillPerSec: 0.1 });

  router.post('/login', (req, res) => {
    void (async () => {
      const ip = extractClientIp(req);
      const limit = loginLimiter.take(ip);
      if (!limit.ok) {
        sendRateLimit429(res, limit.retryAfterSec, 'Too many admin login attempts. Please wait.');
        return;
      }

      const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
      const password = typeof req.body?.password === 'string' ? req.body.password : '';
      if (!email || !password || email.length > 254 || password.length > 128) {
        res.status(400).json({ error: 'Email and password are required.' });
        return;
      }

      const envEmail = process.env['ADMIN_EMAIL']?.trim().toLowerCase();
      const envPassword = process.env['ADMIN_PASSWORD'];

      let authenticatedEmail: string | null = null;
      let authenticatedRole = 'super_admin';

      if (envEmail && envPassword) {
        if (timingSafeEqualStr(email, envEmail) && timingSafeEqualStr(password, envPassword)) {
          authenticatedEmail = envEmail;
        }
      } else {
        const stored = await loadStoredAdminCredentials();
        if (stored && timingSafeEqualStr(email, stored.adminEmail.toLowerCase())) {
          const ok = await verifyPassword(password, stored.passwordHash);
          if (ok) {
            authenticatedEmail = stored.adminEmail;
          }
        }
      }

      if (!authenticatedEmail) {
        const delegated = await loadDelegatedAdminByEmail(email);
        if (delegated) {
          const ok = await verifyPassword(password, delegated.passwordHash);
          if (ok) {
            authenticatedEmail = delegated.email;
            authenticatedRole = delegated.role;
          }
        }
      }

      if (!authenticatedEmail) {
        res.status(401).json({ error: 'Invalid admin email or password.' });
        return;
      }

      const token = signAdminToken(authenticatedEmail, authenticatedRole);
      setAdminSessionCookie(req, res, token);

      res.json({
        email: authenticatedEmail,
        role: authenticatedRole,
        token,
        b2Configured: isB2Configured(),
      });
    })().catch((error: unknown) => {
      console.error('Admin login failed:', error);
      res.status(500).json({ error: 'Admin sign-in failed. Please try again.' });
    });
  });

  router.get('/me', requireAdmin, (req: AuthedRequest, res) => {
    res.json({
      email: req.adminEmail || '',
      role: req.adminRole || 'super_admin',
      b2Configured: isB2Configured(),
    });
  });

  router.get('/b2-check', requireAdmin, (_req: AuthedRequest, res) => {
    void (async () => {
      if (!isB2Configured()) {
        res.json({ configured: false, ok: false, message: 'Backblaze B2 credentials are not set.' });
        return;
      }
      try {
        const session = await authorizeB2(true);
        res.json({
          configured: true,
          ok: true,
          bucketName: session.allowedBucketName || process.env['B2_BUCKET_NAME'] || null,
          hasBucketId: Boolean(process.env['B2_BUCKET_ID'] || session.allowedBucketId),
        });
      } catch (err) {
        res.status(502).json({
          configured: true,
          ok: false,
          message: err instanceof Error ? err.message : 'B2 authorization failed.',
        });
      }
    })();
  });

  router.post('/logout', (req, res) => {
    clearAdminSessionCookie(req, res);
    res.json({ ok: true });
  });

  return router;
}
