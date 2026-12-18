import { RequestHandler } from 'express';
import { getPool, one } from '../config/db';
import { AuthUser } from '../types';
import { AppError } from '../utils/AppError';

/** Fresh cash flags from the account's HOME database (so a supervisor's change or a deactivation applies at once). */
async function loadCash(u: AuthUser) {
  const s = await one(
    getPool(u.branch),
    `SELECT s.cash_level, s.can_deposit, s.can_withdraw, e.employment_status
       FROM public.emp_sys_acct s LEFT JOIN public.employee_profiles e ON e.id = s.employee_profile_id WHERE s.id = $1`,
    [u.id],
  );
  if (!s || (s.employment_status && s.employment_status !== 'ACTIVE')) throw new AppError(403, 'Your account is not active');
  return s;
}

/** Cash supervisor (admin / superadmin always pass). Used for managing regular cash accounts. */
export const cashSupervisor: RequestHandler = async (req, _res, next) => {
  try {
    const u = req.user;
    if (!u || u.type !== 'employee') throw new AppError(403, 'Staff access only');
    if (u.role === 'admin' || u.role === 'superadmin') return next();
    if (u.role !== 'teller') throw new AppError(403, 'Cash access required');
    if ((await loadCash(u)).cash_level !== 'supervisor') throw new AppError(403, 'Cash supervisor access required');
    next();
  } catch (e) {
    next(e);
  }
};

/**
 * Called before posting a deposit transaction.
 * direction +1 = deposit, -1 = withdrawal, 0 = adjustment (needs both).
 */
export async function assertCashPosting(u: AuthUser | undefined, direction: number) {
  if (!u || u.type !== 'employee') throw new AppError(403, 'Staff access only');
  if (u.role === 'admin' || u.role === 'superadmin') return;
  if (u.role !== 'teller') throw new AppError(403, 'Cash access required');
  const s = await loadCash(u);
  if (s.cash_level === 'supervisor') return;
  const ok = direction === 1 ? s.can_deposit : direction === -1 ? s.can_withdraw : s.can_deposit && s.can_withdraw;
  if (!ok) throw new AppError(403, direction === 1 ? 'Your cash account is not allowed to post deposits' : direction === -1 ? 'Your cash account is not allowed to post withdrawals' : 'Your cash account is not allowed to post this transaction type');
}
