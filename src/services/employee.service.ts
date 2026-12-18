import bcrypt from 'bcryptjs';
import { Request } from 'express';
import { Pool } from 'pg';
import { one, rows, withTransaction } from '../config/db';
import { CashAccess, EmployeeRole, LoanAccess } from '../types';
import { AppError } from '../utils/AppError';
import { buildUpdate, paging } from '../utils/helpers';
import { assertStaffAvailable } from './directory.service';

/** Turns the access choices shown in the UI into the columns stored on emp_sys_acct. */
export function staffFlags(role: string, loan?: LoanAccess, cash?: CashAccess) {
  const f = { loan_level: null as string | null, can_process: false, can_approve: false, cash_level: null as string | null, can_deposit: false, can_withdraw: false };
  if (role === 'loans' && loan) {
    f.loan_level = loan === 'supervisor' ? 'supervisor' : 'regular';
    f.can_process = loan !== 'release';
    f.can_approve = loan !== 'process'; // can_approve now gates the Releasing permission, not application approval
  }
  if (role === 'teller' && cash) {
    f.cash_level = cash === 'supervisor' ? 'supervisor' : 'regular';
    f.can_deposit = cash !== 'withdraw';
    f.can_withdraw = cash !== 'deposit';
  }
  return f;
}

const loanOf = (c: any): LoanAccess | undefined =>
  c.loan_level === 'supervisor' ? 'supervisor' : c.loan_level === 'regular' ? (c.can_process && c.can_approve ? 'both' : c.can_process ? 'process' : 'release') : undefined;
const cashOf = (c: any): CashAccess | undefined =>
  c.cash_level === 'supervisor' ? 'supervisor' : c.cash_level === 'regular' ? (c.can_deposit && c.can_withdraw ? 'both' : c.can_deposit ? 'deposit' : 'withdraw') : undefined;

const COLS = `SELECT e.*, s.id AS account_id, s.username, s.role, s.loan_level, s.can_process, s.can_approve,
  s.cash_level, s.can_deposit, s.can_withdraw, s.created_by
  FROM public.employee_profiles e LEFT JOIN public.emp_sys_acct s ON s.employee_profile_id = e.id`;

export async function createEmployee(db: Pool, d: any, createdBy: string | null) {
  await assertStaffAvailable(d.username, d.employee_no);
  const hash = await bcrypt.hash(d.password, 10);
  const f = staffFlags(d.role, d.loan_access, d.cash_access);
  return withTransaction(db, async (c) => {
    const e = (
      await c.query(
        `INSERT INTO public.employee_profiles (employee_no,firstname,lastname,middlename,"position") VALUES ($1,$2,$3,$4,$5) RETURNING *`,
        [d.employee_no, d.firstname, d.lastname, d.middlename ?? null, d.position ?? null],
      )
    ).rows[0];
    await c.query(
      `INSERT INTO public.emp_sys_acct (username,password_hash,role,employee_profile_id,loan_level,can_process,can_approve,cash_level,can_deposit,can_withdraw,created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [d.username, hash, d.role, e.id, f.loan_level, f.can_process, f.can_approve, f.cash_level, f.can_deposit, f.can_withdraw, createdBy],
    );
    return { ...e, username: d.username, role: d.role, ...f };
  });
}

/** Active employees only: archived (terminated) ones are on the Archived page. */
export const listEmployees = (db: Pool, q: Request['query']) => {
  const { limit, offset } = paging(q);
  return rows(db, `${COLS} WHERE e.is_shadow = false AND e.archived_at IS NULL ORDER BY e.created_at DESC LIMIT $1 OFFSET $2`, [limit, offset]);
};

export const listArchivedEmployees = (db: Pool, q: Request['query']) => {
  const { limit, offset } = paging(q);
  return rows(db, `${COLS} WHERE e.is_shadow = false AND e.archived_at IS NOT NULL ORDER BY e.archived_at DESC LIMIT $1 OFFSET $2`, [limit, offset]);
};

export async function getEmployee(db: Pool, id: string) {
  const e = await one(db, `${COLS} WHERE e.is_shadow = false AND e.id = $1`, [id]);
  if (!e) throw new AppError(404, 'Employee not found');
  return e;
}

export async function updateEmployee(db: Pool, id: string, data: any) {
  const u = buildUpdate('employee_profiles', id, data, ['firstname', 'lastname', 'middlename', 'position', 'employment_status']);
  const r = await one(db, u.text, u.values);
  if (!r) throw new AppError(404, 'Employee not found');
  return r;
}

/** Change role / loans or cash access level / password of an employee's login. */
export async function updateEmployeeAccount(db: Pool, profileId: string, d: { role?: EmployeeRole; password?: string; loan_access?: LoanAccess; cash_access?: CashAccess }) {
  if (!d.role && !d.password && !d.loan_access && !d.cash_access) throw new AppError(400, 'Provide role, an access level and/or password');
  const cur = await one(db, `SELECT * FROM public.emp_sys_acct WHERE employee_profile_id = $1`, [profileId]);
  if (!cur) throw new AppError(404, 'Employee account not found');
  const role = d.role ?? cur.role;
  if (role === 'loans' && cur.role !== 'loans' && !d.loan_access) throw new AppError(400, 'Choose a loans access level');
  if (role === 'teller' && cur.role !== 'teller' && !d.cash_access) throw new AppError(400, 'Choose a cash access level');
  const f = staffFlags(role, d.loan_access ?? (cur.role === 'loans' ? loanOf(cur) : undefined), d.cash_access ?? (cur.role === 'teller' ? cashOf(cur) : undefined));
  const hash = d.password ? await bcrypt.hash(d.password, 10) : null;
  return one(
    db,
    `UPDATE public.emp_sys_acct SET role=$1, loan_level=$2, can_process=$3, can_approve=$4, cash_level=$5, can_deposit=$6, can_withdraw=$7,
            password_hash=COALESCE($8, password_hash)
      WHERE employee_profile_id=$9
      RETURNING id, username, role, loan_level, can_process, can_approve, cash_level, can_deposit, can_withdraw, employee_profile_id`,
    [role, f.loan_level, f.can_process, f.can_approve, f.cash_level, f.can_deposit, f.can_withdraw, hash, profileId],
  );
}

// ------------------------------------------------------------------ terminate -> archive -> reactivate
/** Terminate = move to the archive. The login stops working immediately for new sign-ins. */
export async function archiveEmployee(db: Pool, id: string, by: { employeeId?: string | null; role?: string }) {
  if (id === by.employeeId) throw new AppError(409, 'You cannot terminate your own account');
  const t = await getEmployee(db, id);
  if (t.archived_at) throw new AppError(409, 'This employee is already archived');
  if (t.role === 'superadmin' && by.role !== 'superadmin') throw new AppError(403, 'Only a superadmin can terminate a superadmin');
  return one(db, `UPDATE public.employee_profiles SET employment_status = 'TERMINATED', archived_at = now() WHERE id = $1 RETURNING *`, [id]);
}

/** Reactivate = back to the Employees page, active again. */
export async function restoreEmployee(db: Pool, id: string) {
  const r = await one(
    db,
    `UPDATE public.employee_profiles SET employment_status = 'ACTIVE', archived_at = NULL WHERE id = $1 AND archived_at IS NOT NULL AND is_shadow = false RETURNING *`,
    [id],
  );
  if (!r) throw new AppError(404, 'Archived employee not found');
  return r;
}
