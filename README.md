# P2P Books — Standalone Deployment

The P2P Books e-book library, extracted from the Nighiy repo and deployable as its own app.

## What it is

A standalone web app serving the P2P Books library (library browsing, reader, bookstore).
No chats — just books. Works offline (service worker caches the shell; books sync from
IndexedDB). Installable as a home-screen app.

## Architecture

| Component | Detail |
|-----------|--------|
| **Frontend** | React 19 + Vite 8 + Tailwind v4. Built into `dist/`. |
| **Server** | Express + tsx (Node 22 type stripping). Single `server.ts` entry. |
| **Shared auth** | Same `p2p_session` cookie + `SESSION_SECRET` as the main site. Bearer tokens are HMAC self-verifying (no DB lookup on the hot path). |
| **Auth DB** | **Main site's Cloud SQL** — `profiles`, `user_devices`, `platform_settings` (session secret). Configured via `SQL_*` env vars. |
| **Books DB** | **New Cloud SQL** — `p2p_books` table + bookstore catalog (`platform_settings`). Configured via `BOOKS_SQL_*` env vars. |
| **File storage** | **New Backblaze B2 bucket** for bookstore downloads. Configured via `B2_*` env vars. |

## Quick start

```bash
# 1. Install deps
npm install --no-package-lock

# 2. Configure env
cp .env.example .env
#   Fill in SQL_* (main Cloud SQL for auth), BOOKS_SQL_* (new Cloud SQL for books),
#   SESSION_SECRET (SAME value as main site), and B2_* (new Backblaze bucket)

# 3. Build frontend
npm run build

# 4. Run server
npm start
#   Or dev mode (with HMR):
npm run dev
```

The app serves at `http://localhost:3000` (or `PORT`).

## Routes

| Route | Auth | Purpose |
|-------|------|---------|
| `/` | — | Books library UI |
| `/api/books/me` | Bearer/cookie | Current user profile (minimal) |
| `/books/sync` (GET) | Bearer/cookie | List user's books + prefs |
| `/books/sync` (PUT) | Bearer/cookie | Save/sync books + prefs |
| `/books/reading` (POST) | Bearer/cookie | Reading lease |
| `/api/bookstore/catalog` | Bearer/cookie | Bookstore catalog |
| `/api/bookstore/file/:id` | Bearer/cookie | Bookstore file download |
| `/api/bookstore/cover/:id` | — | Bookstore cover image |

## Environment variables

See `.env.example` for the full list. Key ones:

- `SESSION_SECRET` — **must match the main site's** for shared auth. ≥16 chars.
- `SQL_HOST`, `SQL_DB_NAME`, `SQL_USER`, `SQL_PASSWORD` — main Cloud SQL (auth).
- `BOOKS_SQL_HOST`, `BOOKS_SQL_DB_NAME`, `BOOKS_SQL_USER`, `BOOKS_SQL_PASSWORD` — new Cloud SQL (books).
- `B2_APPLICATION_KEY_ID`, `B2_APPLICATION_KEY`, `B2_BUCKET_ID`, `B2_BUCKET_NAME` — Backblaze B2.
- `PORT` — server port (default 3000).

## Deployment

1. Set up a **new Cloud SQL instance** for books. The `p2p_books` table is auto-created
   on first sync (`CREATE TABLE IF NOT EXISTS`).
2. Set up a **new Backblaze B2 bucket** for bookstore files.
3. Set `SESSION_SECRET` to the **same value** as the main site (shared auth).
4. Build: `npm run build` → serves `dist/`.
5. Run: `npm start` (or deploy to Google Cloud / AI Studio / any Node host).

## Directory structure

```
p2p-books/
├── src/
│   ├── components/books/       # P2PBooks, BookReader, BookStoreView, books.css, etc.
│   ├── lib/books/              # bookSync, bookStore, bookCompress, booksStandalone, etc.
│   ├── pages/BooksPage.tsx     # /books page entry
│   ├── components/AdminBookStoreTab.tsx
│   ├── context/AuthContext.tsx # Minimal books-only auth (fetches /api/books/me)
│   ├── context/ToastContext.tsx
│   ├── lib/api.ts, navigation.ts, validation.ts, shellCache.ts
│   ├── hooks/useBackHandler.ts
│   ├── db/index.ts, schema.ts   # Dual Cloud SQL (main + books)
│   └── main.tsx, App.tsx        # Books-only entry points
├── server/
│   ├── books.ts                 # createBooksRouter (/books/sync, /books/reading)
│   ├── bookShop.ts              # createBookShopRouter (/api/bookstore/*)
│   ├── auth.ts                  # Shared auth (HMAC tokens, p2p_session cookie)
│   ├── security.ts              # Rate limiting, CSRF, security middleware
│   ├── db.ts                    # Local SQLite cache (node:sqlite)
│   ├── b2.ts                    # Backblaze B2 file storage
│   └── cloudSync.ts             # Minimal: auth sync from main Cloud SQL
├── server.ts                    # Standalone server entry
├── public/books.webmanifest     # PWA manifest
├── vite.config.ts               # Books icons plugin + build config
├── index.html
└── package.json
```
