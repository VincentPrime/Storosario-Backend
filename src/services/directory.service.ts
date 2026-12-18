import { Request } from 'express';
import { Pool } from 'pg';
import { BRANCHES, BranchConfig, getBranch } from '../config/branches';
import { fanOut, getPool, one, Queryable, rows } from '../config/db';
import { AppError } from '../utils/AppError';
import { paging } from '../utils/helpers';

/** Tables whose rows can be located by id in any branch database (whitelist: used in SQL text). */
export const LOCATABLE = [
  'users_info_profile',
  'users_financial_info',
  'deposit_accounts',
  'deposit_transactions',
  'loan_applications',
  'loans',
] as const;
export type LocatableTable = (typeof LOCATABLE)[number];

/** Which branch database holds this id? Checks the preferred branch first, then asks all the others. */
export async function findBranchOf(table: LocatableTable, id: string, preferred: BranchConfig): Promise<BranchConfig | null> {
  if (!LOCATABLE.includes(table)) throw new Error('table not locatable');
  const sql = `SELECT 1 AS x FROM public.${table} WHERE id = $1`;
  if (await one(getPool(preferred.code), sql, [id]).catch(() => null)) return preferred;
  const others = BRANCHES.filter((b) => b.code !== preferred.code);
  const hits = await Promise.allSettled(others.map((b) => one(getPool(b.code), sql, [id])));
  const i = hits.findIndex((h) => h.status === 'fulfilled' && h.value);
  return i >= 0 ? others[i] : null;
}

// ------------------------------------------------------------------ central member search
const MEMBER_SELECT = `SELECT p.*, fi.id AS financial_info_id, a.username, a.email
  FROM public.users_info_profile p
  LEFT JOIN public.users_financial_info fi ON fi.users_id = p.id
  LEFT JOIN public.users_acct a ON a.user_id = p.id`;

/**
 * Searches acct_no / first name / last name (or "first last") in ALL branch databases at once.
 * Each result carries branch_code so callers know where the member lives.
 */
export async function searchMembers(q: Request['query']) {
  const { limit, page, offset } = paging(q);
  const term = typeof q.search === 'string' && q.search.trim() ? `%${q.search.trim()}%` : null;
  const perBranch = Math.min(limit * page, 400);
  const { data, warnings } = await fanOut((pool) =>
    rows(
      pool,
      `${MEMBER_SELECT}
        WHERE ($1::text IS NULL OR p.firstname ILIKE $1 OR p.lastname ILIKE $1 OR p.acct_no ILIKE $1
               OR (p.firstname || ' ' || p.lastname) ILIKE $1 OR (p.lastname || ' ' || p.firstname) ILIKE $1)
        ORDER BY p.lastname, p.firstname LIMIT $2`,
      [term, perBranch],
    ),
  );
  data.sort((a, b) => `${a.lastname} ${a.firstname}`.localeCompare(`${b.lastname} ${b.firstname}`) || a.branch_code.localeCompare(b.branch_code));
  return { data: data.slice(offset, offset + limit), warnings };
}

// ------------------------------------------------------------------ uniqueness across branches
async function assertNone(label: string, query: (pool: Pool) => Promise<unknown[]>) {
  const { data, warnings } = await fanOut(async (pool) => (await query(pool)) as object[]);
  if (warnings.length) throw new AppError(503, `Cannot verify ${label}: branch database unreachable (${warnings.map((w) => w.branch).join(', ')})`);
  if (data.length) throw new AppError(409, `${label} is already used (in the ${data[0].branch_name} branch)`);
}

export const assertMemberAvailable = async (username: string, email: string) => {
  await assertNone('Username', (p) =>
    rows(p, `SELECT 1 AS x FROM public.users_acct WHERE lower(username) = lower($1) UNION ALL SELECT 1 FROM public.emp_sys_acct WHERE lower(username) = lower($1)`, [username]),
  );
  await assertNone('Email', (p) => rows(p, `SELECT 1 AS x FROM public.users_acct WHERE lower(email) = lower($1)`, [email]));
};

export const assertStaffAvailable = async (username: string, employeeNo: string) => {
  await assertNone('Username', (p) =>
    rows(p, `SELECT 1 AS x FROM public.users_acct WHERE lower(username) = lower($1) UNION ALL SELECT 1 FROM public.emp_sys_acct WHERE lower(username) = lower($1)`, [username]),
  );
  await assertNone('Employee no.', (p) => rows(p, `SELECT 1 AS x FROM public.employee_profiles WHERE employee_no = $1`, [employeeNo]));
};

// ------------------------------------------------------------------ staff working across branches
const shadowed = new Set<string>();

/**
 * Returns the logged-in employee's id after making sure that employee has a profile row in the
 * database this request writes to (a "shadow" copy with the same id), so processed_by foreign keys hold.
 */
export async function actor(req: Request): Promise<string> {
  const u = req.user;
  if (!u?.employeeId) throw new AppError(403, 'Your login is not linked to an employee profile');
  if (req.branch.code === u.branch) return u.employeeId;
  const key = `${req.branch.code}:${u.employeeId}`;
  if (shadowed.has(key)) return u.employeeId;
  if (!(await one(req.db, `SELECT 1 AS x FROM public.employee_profiles WHERE id = $1`, [u.employeeId]))) {
    const home = await one(getPool(u.branch), `SELECT * FROM public.employee_profiles WHERE id = $1`, [u.employeeId]);
    if (!home) throw new AppError(403, 'Employee profile not found');
    await req.db.query(
      `INSERT INTO public.employee_profiles (id, employee_no, firstname, lastname, middlename, "position", employment_status, is_shadow)
       VALUES ($1,$2,$3,$4,$5,$6,$7,true) ON CONFLICT DO NOTHING`,
      [home.id, home.employee_no, home.firstname, home.lastname, home.middlename, home.position, home.employment_status],
    );
  }
  shadowed.add(key);
  return u.employeeId;
}

// ------------------------------------------------------------------ same product in another branch
/**
 * Products / transaction types are per-database data. When staff in branch A work on a member of
 * branch B, an id picked from A's dropdown is translated to B's row with the same code.
 */
export async function translateRef(
  req: Request,
  table: 'loan_products' | 'deposit_products' | 'deposit_transaction_types',
  codeColumn: 'product_code' | 'transaction_code',
  id: string,
): Promise<string> {
  if (await one(req.db, `SELECT 1 AS x FROM public.${table} WHERE id = $1`, [id])) return id;
  if (req.branch.code === req.activeBranch.code) throw new AppError(400, 'Unknown reference');
  const src = await one(getPool(req.activeBranch.code), `SELECT ${codeColumn} AS code FROM public.${table} WHERE id = $1`, [id]);
  if (!src) throw new AppError(400, 'Unknown reference');
  const dst = await one(req.db, `SELECT id FROM public.${table} WHERE ${codeColumn} = $1`, [src.code]);
  if (!dst) throw new AppError(409, `"${src.code}" is not set up in the ${req.branch.name} branch yet`);
  return dst.id;
}

/**
 * Makes sure `employeeId` (whose home branch is `homeBranchCode`) has a profile row in `targetDb`,
 * the same "shadow" trick actor() uses for the logged-in user - but for an arbitrary employee, so a
 * loan application filed in one branch can reference the General Manager even if the GM's account
 * lives in a different branch's database.
 */
export async function ensureShadowProfile(targetDb: Queryable, homeBranchCode: string, employeeId: string): Promise<void> {
  if (await one(targetDb, `SELECT 1 AS x FROM public.employee_profiles WHERE id = $1`, [employeeId])) return;
  const home = await one(getPool(homeBranchCode), `SELECT * FROM public.employee_profiles WHERE id = $1`, [employeeId]);
  if (!home) throw new AppError(404, 'Employee profile not found');
  await targetDb.query(
    `INSERT INTO public.employee_profiles (id, employee_no, firstname, lastname, middlename, "position", employment_status, is_shadow)
     VALUES ($1,$2,$3,$4,$5,$6,$7,true) ON CONFLICT DO NOTHING`,
    [home.id, home.employee_no, home.firstname, home.lastname, home.middlename, home.position, home.employment_status],
  );
}

/** The one (active, non-shadow) General Manager account, wherever in the cooperative it lives. */
export async function findActiveGM(): Promise<{ id: string; name: string; branch_code: string } | null> {
  const { data } = await fanOut((pool) =>
    rows(
      pool,
      `SELECT e.id, e.firstname, e.lastname, e.middlename FROM public.employee_profiles e
         JOIN public.emp_sys_acct s ON s.employee_profile_id = e.id
        WHERE s.role = 'gm' AND e.is_shadow = false AND e.archived_at IS NULL AND e.employment_status = 'ACTIVE'
        ORDER BY e.created_at LIMIT 1`,
    ),
  );
  if (!data.length) return null;
  const g = data[0] as any;
  return { id: g.id, name: [g.firstname, g.middlename, g.lastname].filter(Boolean).join(' '), branch_code: g.branch_code };
}

export { getBranch };
