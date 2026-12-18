import { Pool, PoolClient, QueryResult, types } from 'pg';
import { AppError } from '../utils/AppError';
import { BRANCHES, BranchConfig, getBranch } from './branches';
import { env } from './env';

// Return DATE columns as plain 'YYYY-MM-DD' strings (avoids timezone shifts).
types.setTypeParser(1082, (v) => v);

const pools = new Map<string, Pool>();

/** One connection pool per branch database, created the first time it is needed. */
export function getPool(code: string): Pool {
  const b = getBranch(code);
  if (!b) throw new AppError(400, `Unknown branch "${code}"`);
  let pool = pools.get(b.code);
  if (!pool) {
    pool = new Pool({ ...env.db, database: b.database, max: env.poolSize, connectionTimeoutMillis: 5000 });
    pool.on('error', (e) => console.error(`[db:${b.code}]`, e.message));
    pools.set(b.code, pool);
  }
  return pool;
}

export interface Queryable {
  query(text: string, params?: unknown[]): Promise<QueryResult<any>>;
}

export async function rows<T = any>(db: Queryable, text: string, params?: unknown[]): Promise<T[]> {
  return (await db.query(text, params)).rows as T[];
}

export async function one<T = any>(db: Queryable, text: string, params?: unknown[]): Promise<T | null> {
  return (await rows<T>(db, text, params))[0] ?? null;
}

/** Runs fn inside BEGIN/COMMIT on ONE branch database. */
export async function withTransaction<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export interface Warning {
  branch: string;
  message: string;
}
export type Tagged<T> = T & { branch_code: string; branch_name: string };

/**
 * Runs the same query function against EVERY branch database in parallel and merges the rows.
 * Each row is tagged with branch_code / branch_name. A database that is down does not break the
 * request: it is reported in `warnings` and the other branches still answer.
 */
export async function fanOut<T extends object>(
  fn: (pool: Pool, branch: BranchConfig) => Promise<T[]>,
): Promise<{ data: Tagged<T>[]; warnings: Warning[] }> {
  const settled = await Promise.allSettled(BRANCHES.map((b) => fn(getPool(b.code), b)));
  const data: Tagged<T>[] = [];
  const warnings: Warning[] = [];
  settled.forEach((r, i) => {
    const b = BRANCHES[i];
    if (r.status === 'fulfilled') r.value.forEach((row) => data.push({ ...row, branch_code: b.code, branch_name: b.name }));
    else warnings.push({ branch: b.code, message: r.reason?.message ?? 'unreachable' });
  });
  return { data, warnings };
}

export async function closeAllPools() {
  await Promise.allSettled([...pools.values()].map((p) => p.end()));
}
