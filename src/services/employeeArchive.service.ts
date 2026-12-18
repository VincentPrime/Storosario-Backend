import { Pool, PoolClient } from 'pg';
import { BRANCHES } from '../config/branches';
import { getPool, one, rows } from '../config/db';

export interface DeleteResult {
  id: string;
  name: string;
  deleted: boolean;
  reason?: string;
}

class Blocked extends Error {}

/**
 * Permanently deletes ARCHIVED employees (selected ones, or all archived in the active branch).
 *
 * An employee is removed from every branch database they exist in (home profile + any shadow copies),
 * all-or-nothing per employee. Their login, role assignments and audit-log attribution are removed.
 * An employee who is recorded on financial or approval records (loan approvals, payments, deposit
 * transactions, journal entries) is NOT deleted: those records must keep who processed them. They stay
 * archived and the result says why.
 */
export async function deleteArchived(db: Pool, input: { ids?: string[]; all?: boolean }) {
  const targets = await rows(
    db,
    `SELECT id, firstname, lastname FROM public.employee_profiles
      WHERE archived_at IS NOT NULL AND is_shadow = false AND ($1::boolean OR id = ANY($2::uuid[]))`,
    [!!input.all, input.ids ?? []],
  );
  const results: DeleteResult[] = [];
  for (const t of targets) results.push(await deleteEverywhere(t.id, `${t.firstname} ${t.lastname}`));
  return { deleted: results.filter((r) => r.deleted).length, blocked: results.filter((r) => !r.deleted).length, results };
}

async function deleteEverywhere(id: string, name: string): Promise<DeleteResult> {
  const open: { name: string; client: PoolClient }[] = [];
  const end = async (sql: 'COMMIT' | 'ROLLBACK') => {
    for (const x of open) await x.client.query(sql).catch(() => undefined);
  };
  try {
    for (const b of BRANCHES) {
      let client: PoolClient;
      try {
        client = await getPool(b.code).connect();
      } catch {
        throw new Blocked(`The ${b.name} database is unreachable, so nothing was deleted. Try again.`);
      }
      await client.query('BEGIN');
      if (!(await one(client, `SELECT 1 AS x FROM public.employee_profiles WHERE id = $1`, [id]))) {
        await client.query('ROLLBACK');
        client.release();
        continue;
      }
      open.push({ name: b.name, client });
      const c = await one(
        client,
        `SELECT (SELECT count(*) FROM public.approval_history WHERE employee_id = $1)::int AS approvals,
                (SELECT count(*) FROM public.deposit_transactions WHERE processed_by = $1)::int AS deposits,
                (SELECT count(*) FROM public.loan_payments WHERE processed_by = $1)::int AS payments,
                (SELECT count(*) FROM public.loan_applications WHERE processed_by = $1)::int AS applications,
                (SELECT count(*) FROM public.journal_entries WHERE created_by = $1)::int AS journals`,
        [id],
      );
      const parts = [
        [c.approvals, 'loan approval step(s)'],
        [c.applications, 'loan application(s)'],
        [c.payments, 'loan payment(s)'],
        [c.deposits, 'deposit transaction(s)'],
        [c.journals, 'journal entr(ies)'],
      ].filter(([n]) => (n as number) > 0);
      if (parts.length) throw new Blocked(`Kept in the archive: recorded on ${parts.map(([n, l]) => `${n} ${l}`).join(', ')} in ${b.name}. Those records must keep who processed them.`);
    }
    for (const { client } of open) {
      await client.query(`UPDATE public.audit_logs SET employee_id = NULL WHERE employee_id = $1`, [id]);
      await client.query(`DELETE FROM public.employee_roles WHERE employee_id = $1`, [id]);
      await client.query(`UPDATE public.emp_sys_acct SET created_by = NULL WHERE created_by = $1`, [id]);
      await client.query(`DELETE FROM public.emp_sys_acct WHERE employee_profile_id = $1`, [id]);
      await client.query(`DELETE FROM public.employee_profiles WHERE id = $1`, [id]);
    }
    await end('COMMIT');
    return { id, name, deleted: true };
  } catch (e: any) {
    await end('ROLLBACK');
    return { id, name, deleted: false, reason: e instanceof Blocked ? e.message : `Could not delete: ${e.message}` };
  } finally {
    open.forEach((x) => x.client.release());
  }
}
