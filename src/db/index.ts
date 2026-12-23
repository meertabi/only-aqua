/**
 * P2P Books — Cloud SQL PostgreSQL connections (Drizzle ORM).
 *
 * Uses discrete SQL_* environment variables (Unix domain socket) via the pg.Pool
 * Object Method. When separate BOOKS_SQL_* credentials are not provided, books
 * tables (p2p_books + bookstore catalog in platform_settings) share the main
 * provisioned Cloud SQL instance automatically.
 */
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './schema.ts';

declare global {
  var _postgresPool: Pool | undefined;
  var _postgresBooksPool: Pool | undefined;
}

// --- Main Cloud SQL ---
export function isCloudSqlConfigured(): boolean {
  return Boolean(
    process.env['SQL_HOST'] &&
      process.env['SQL_DB_NAME'] &&
      process.env['SQL_USER'] &&
      process.env['SQL_PASSWORD']
  );
}

export const createPool = (): Pool => {
  if (!global._postgresPool) {
    global._postgresPool = new Pool({
      host: process.env['SQL_HOST'],
      user: process.env['SQL_USER'],
      password: process.env['SQL_PASSWORD'],
      database: process.env['SQL_DB_NAME'],
      max: 10,
      connectionTimeoutMillis: 15000,
    });
    global._postgresPool.on('error', (err) => {
      console.error('Unexpected error on idle main Cloud SQL pool client:', err);
    });
  }
  return global._postgresPool;
};

// --- Optional separate Cloud SQL for books data ---
export function isBooksCloudSqlConfigured(): boolean {
  return Boolean(
    process.env['BOOKS_SQL_HOST'] &&
      process.env['BOOKS_SQL_DB_NAME'] &&
      process.env['BOOKS_SQL_USER'] &&
      process.env['BOOKS_SQL_PASSWORD']
  );
}

export const createBooksPool = (): Pool => {
  if (!global._postgresBooksPool) {
    global._postgresBooksPool = new Pool({
      host: process.env['BOOKS_SQL_HOST'],
      user: process.env['BOOKS_SQL_USER'],
      password: process.env['BOOKS_SQL_PASSWORD'],
      database: process.env['BOOKS_SQL_DB_NAME'],
      max: 10,
      connectionTimeoutMillis: 15000,
    });
    global._postgresBooksPool.on('error', (err) => {
      console.error('Unexpected error on idle books Cloud SQL pool client:', err);
    });
  }
  return global._postgresBooksPool;
};

const pool = isCloudSqlConfigured() ? createPool() : null;
const booksPool = isBooksCloudSqlConfigured() ? createBooksPool() : null;

export const pgDb = pool ? drizzle(pool, { schema }) : null;
export const pgBooksDb = booksPool ? drizzle(booksPool, { schema }) : pgDb;
