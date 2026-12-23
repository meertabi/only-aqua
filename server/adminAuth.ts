/**
 * Admin authentication routes for /khuljasimsim.
 * Verifies against ADMIN_EMAIL/ADMIN_PASSWORD env vars when configured,
 * otherwise against the scrypt-hashed admin_credentials row in Cloud SQL / SQLite.
 */
import express from 'express';
import { eq } from 'drizzle-orm';
import { pgDb } from '../src/db/index.ts';
import { adminCredentials } from '../src/db/schema.ts';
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
        res.status(401).json({ error: 'Invalid admin email or password.' });
        return;
      }

      const token = signAdminToken(authenticatedEmail, 'super_admin');
      setAdminSessionCookie(req, res, token);

      res.json({
        email: authenticatedEmail,
        role: 'super_admin',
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
