/**
 * Applies the SQL files in /migrations to EVERY branch database (or one: --only=mojon).
 * Applied files are recorded in each database's schema_migrations table, so it is safe to re-run.
 *   npm run migrate              apply pending migrations everywhere
 *   npm run migrate -- --dry-run just list what is pending
 */
import fs from 'fs';
import path from 'path';
import { BRANCHES } from '../config/branches';
import { closeAllPools, getPool } from '../config/db';

const dir = path.join(__dirname, '..', '..', 'migrations');
const only = process.argv.find((a) => a.startsWith('--only='))?.split('=')[1];
const dry = process.argv.includes('--dry-run');

async function main() {
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  let failed = false;

  for (const b of BRANCHES.filter((x) => !only || x.code === only)) {
    const pool = getPool(b.code);
    try {
      await pool.query(`CREATE TABLE IF NOT EXISTS public.schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
      const done = new Set((await pool.query('SELECT name FROM public.schema_migrations')).rows.map((r) => r.name));
      const pending = files.filter((f) => !done.has(f));
      console.log(`\n[${b.code}] ${b.database}: ${pending.length ? pending.join(', ') : 'up to date'}`);
      if (dry) continue;
      for (const f of pending) {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          await client.query(fs.readFileSync(path.join(dir, f), 'utf8'));
          await client.query('INSERT INTO public.schema_migrations (name) VALUES ($1)', [f]);
          await client.query('COMMIT');
          console.log(`  applied ${f}`);
        } catch (e: any) {
          await client.query('ROLLBACK');
          console.error(`  FAILED ${f}: ${e.message} (rolled back, nothing changed in this database)`);
          failed = true;
          break;
        } finally {
          client.release();
        }
      }
    } catch (e: any) {
      console.error(`[${b.code}] cannot connect to ${b.database}: ${e.message}`);
      failed = true;
    }
  }
  await closeAllPools();
  process.exit(failed ? 1 : 0);
}
main();
