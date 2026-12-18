import { BRANCHES } from '../config/branches';
import { getPool } from '../config/db';

export const listBranches = () => BRANCHES.map(({ code, name, prefix }) => ({ code, name, prefix }));

/** Pings every branch database (used by the Branches page / health checks). */
export async function branchStatus() {
  return Promise.all(
    BRANCHES.map(async (b) => {
      const t = Date.now();
      try {
        await getPool(b.code).query('SELECT 1');
        return { code: b.code, name: b.name, prefix: b.prefix, database: b.database, reachable: true, ms: Date.now() - t };
      } catch (e: any) {
        return { code: b.code, name: b.name, prefix: b.prefix, database: b.database, reachable: false, error: e.message };
      }
    }),
  );
}
