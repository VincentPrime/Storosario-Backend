import { Request } from 'express';
import { Pool } from 'pg';
import { one, rows } from '../config/db';
import { AppError } from '../utils/AppError';
import { paging } from '../utils/helpers';
import { createEmployee, updateEmployee, updateEmployeeAccount } from './employee.service';

/**
 * Regular cash accounts, managed by cash supervisors (same rules as loans staff).
 * scope = the supervisor's employee id (only accounts they created); null for admin / superadmin.
 */
const BASE = `SELECT e.*, s.id AS account_id, s.username, s.role, s.cash_level, s.can_deposit, s.can_withdraw, s.created_by
  FROM public.employee_profiles e JOIN public.emp_sys_acct s ON s.employee_profile_id = e.id
  WHERE s.role = 'teller' AND s.cash_level = 'regular' AND e.is_shadow = false AND e.archived_at IS NULL AND ($1::uuid IS NULL OR s.created_by = $1)`;

export const listCashStaff = (db: Pool, scope: string | null, q: Request['query']) => {
  const { limit, offset } = paging(q);
  return rows(db, `${BASE} ORDER BY e.created_at DESC LIMIT $2 OFFSET $3`, [scope, limit, offset]);
};

async function assertManaged(db: Pool, id: string, scope: string | null) {
  const r = await one(db, `${BASE} AND e.id = $2`, [scope, id]);
  if (!r) throw new AppError(404, 'Cash account not found (you can only manage regular accounts you created)');
  return r;
}

export const createCashStaff = (db: Pool, supervisorId: string, d: any) => createEmployee(db, { ...d, role: 'teller' }, supervisorId);

export async function updateCashStaff(db: Pool, id: string, scope: string | null, d: any) {
  await assertManaged(db, id, scope);
  const { password, cash_access, ...profile } = d;
  if (Object.keys(profile).length) await updateEmployee(db, id, profile);
  if (password || cash_access) await updateEmployeeAccount(db, id, { password, cash_access });
  return assertManaged(db, id, scope);
}

/** "Delete" = deactivate; history stays intact. */
export async function deactivateCashStaff(db: Pool, id: string, scope: string | null) {
  await assertManaged(db, id, scope);
  await updateEmployee(db, id, { employment_status: 'INACTIVE' });
  return { id, employment_status: 'INACTIVE' };
}
