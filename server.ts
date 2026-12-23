/**
 * P2P Books — standalone server entry.
 *
 * Serves the P2P Books library with Vite middleware in development and static
 * dist/ assets in production. Uses Cloud SQL (PostgreSQL via Drizzle) and
 * verifies Firebase ID tokens cryptographically via firebase-admin.
 */
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { createBooksRouter } from './server/books.ts';
import { createBookShopRouter } from './server/bookShop.ts';
import { createUserAuthRouter } from './server/userAuth.ts';
import { createAdminAuthRouter } from './server/adminAuth.ts';
import { createGeminiToolsRouter } from './server/geminiTools.ts';
import { db } from './server/db.ts';
import { BOOKS_ICONS } from './src/lib/books/booksIconsData.ts';
import { adminAuth } from './src/lib/firebase-admin.ts';
import { getOrCreateFirebaseUser } from './src/db/users.ts';
import {
  signSessionToken,
  verifyPersistentDeviceCookie,
  verifySessionToken,
  type AuthedRequest,
} from './server/auth.ts';

function resolveRequestAuth(req: express.Request): { userId: string; deviceId: string } | null {
  const header = req.headers.authorization;
  if (header && header.startsWith('Bearer ')) {
    const payload = verifySessionToken(header.slice(7).trim());
    if (payload) return { userId: payload.sub, deviceId: payload.deviceId };
  }
  const cookieAuth = verifyPersistentDeviceCookie(req);
  if (cookieAuth) return cookieAuth;
  return null;
}

async function startServer() {
  const app = express();
  const port = Number(process.env['PORT']) || 3000;
  const distDir = path.resolve(process.cwd(), 'dist');
  const isProd = process.env['NODE_ENV'] === 'production';

  app.set('trust proxy', true);
  app.use(express.json({ limit: '4mb' }));
  app.use(express.urlencoded({ extended: true }));

  // Serve generated PWA icons in dev as well as production.
  for (const [fileName, data] of Object.entries(BOOKS_ICONS)) {
    const buf = Buffer.from(data, 'base64');
    app.get(`/${fileName}`, (_req, res) => {
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.send(buf);
    });
  }

  // ---- Auth endpoint: verifies Firebase ID tokens or existing P2P session tokens ----
  app.get('/api/books/me', (req: AuthedRequest, res) => {
    void (async () => {
      const authHeader = req.headers.authorization;
      if (authHeader && authHeader.startsWith('Bearer ')) {
        const bearerToken = authHeader.slice('Bearer '.length).trim();
        if (bearerToken) {
          // 1. Check if bearer is a Firebase ID token
          try {
            const decoded = await adminAuth.verifyIdToken(bearerToken);
            const synced = await getOrCreateFirebaseUser({
              uid: decoded.uid,
              email: decoded.email ?? '',
              displayName: typeof decoded.name === 'string' ? decoded.name : null,
              avatarUrl: typeof decoded.picture === 'string' ? decoded.picture : null,
              userAgent: String(req.headers['user-agent'] || 'browser'),
            });
            res.json({
              id: synced.id,
              username: synced.username,
              displayName: synced.displayName,
              userCode: synced.userCode,
              bio: synced.bio,
              avatarUrl: synced.avatarUrl,
              accountStatus: synced.accountStatus,
              isPrivate: synced.isPrivate,
              token: signSessionToken(synced.id, synced.deviceId),
            });
            return;
          } catch {
            // Fall through to check HMAC P2P session token
          }
        }
      }

      const auth = resolveRequestAuth(req);
      if (auth) {
        const user = db
          .prepare('SELECT id, username, display_name, user_code, bio, avatar_url, account_status, is_private FROM profiles WHERE id = ?')
          .get(auth.userId) as
          | {
              id: string;
              username: string;
              display_name: string;
              user_code: string;
              bio: string;
              avatar_url: string | null;
              account_status: string;
              is_private: number;
            }
          | undefined;
        if (user && user.account_status === 'active') {
          res.json({
            id: user.id,
            username: user.username,
            displayName: user.display_name,
            userCode: user.user_code,
            bio: user.bio,
            avatarUrl: user.avatar_url,
            accountStatus: 'active' as const,
            isPrivate: Boolean(user.is_private),
            token: signSessionToken(auth.userId, auth.deviceId),
          });
          return;
        }
      }

      res.status(401).json({ error: 'Authentication required.' });
    })().catch((error: unknown) => {
      console.error('Failed to resolve user session:', error);
      const message = error instanceof Error ? error.message : 'Authentication failed.';
      res.status(500).json({ error: message });
    });
  });

  // ---- User + Admin auth ----
  app.use('/api/auth', createUserAuthRouter());
  app.use('/api/khuljasimsim', createAdminAuthRouter());

  // ---- Books data + bookstore ----
  const booksRouter = createBooksRouter();
  app.use('/api/books', booksRouter);
  app.use('/books', booksRouter);
  app.use('/api', createBookShopRouter());
  app.use('/api', createGeminiToolsRouter());

  // ---- Frontend: Vite middleware in dev, static dist/ in production ----
  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else if (fs.existsSync(path.resolve(distDir, 'index.html'))) {
    app.use(
      express.static(distDir, {
        setHeaders(res, filePath) {
          const base = path.basename(filePath);
          if (
            base === 'index.html' ||
            base === 'sw.js' ||
            base === 'registerSW.js' ||
            base === 'manifest.webmanifest' ||
            base === 'books.webmanifest'
          ) {
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
            res.setHeader('Pragma', 'no-cache');
            res.setHeader('Expires', '0');
          } else if (filePath.includes(`${path.sep}assets${path.sep}`)) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
            res.setHeader('Vary', 'Accept-Encoding');
          } else {
            res.setHeader('Cache-Control', 'public, max-age=86400');
          }
        },
      })
    );
    app.get('*', (_req, res) => {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
      res.sendFile(path.resolve(distDir, 'index.html'));
    });
  } else {
    app.get('/', (_req, res) => {
      res
        .status(200)
        .type('text/plain')
        .send('P2P Books server running. Build the frontend with `npm run build`.');
    });
  }

  const server = app.listen(port, '0.0.0.0', () => {
    console.log(`[p2p-books] server listening on :${port}`);
  });

  const shutdown = () => {
    server.close(() => process.exit(0));
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

startServer();
