import { Request, RequestHandler } from 'express';
import { getPool, one } from '../config/db';
import { AppError } from '../utils/AppError';

/**
 * process     - file / review / cancel applications (the "Processing" permission)
 * release     - release (disburse) a loan that the Supervisor has already approved (the "Releasing" permission;
 *               stored on the same can_approve column as before, just re-purposed - see migrations/002)
 * supervisor  - the actual approve/reject decision on an application; only a loan_level='supervisor' account
 *               (or admin/superadmin) ever satisfies this, regardless of can_process/can_approve flags
 */
export type LoanAbility = 'process' | 'release' | 'supervisor';

/**
 * Loans-role permission check (admin / superadmin always pass).
 *  supervisor -> everything
 *  regular    -> only what can_process / can_approve allow (never 'supervisor' - that's supervisor-exclusive)
 * Read fresh from the database so a supervisor's change or a deactivation takes effect immediately.
 */
export const loanAbility =
  (ability: LoanAbility | ((req: Request) => LoanAbility)): RequestHandler =>
  async (req, _res, next) => {
    try {
      const u = req.user;
      if (!u || u.type !== 'employee') throw new AppError(403, 'Staff access only');
      if (u.role === 'admin' || u.role === 'superadmin') return next();
      if (u.role !== 'loans') throw new AppError(403, 'Loans access required');
      const need = typeof ability === 'function' ? ability(req) : ability;
      const s = await one(
        getPool(u.branch),
        `SELECT s.loan_level, s.can_process, s.can_approve, e.employment_status
           FROM public.emp_sys_acct s LEFT JOIN public.employee_profiles e ON e.id = s.employee_profile_id WHERE s.id = $1`,
        [u.id],
      );
      if (!s || (s.employment_status && s.employment_status !== 'ACTIVE')) throw new AppError(403, 'Your account is not active');
      if (s.loan_level === 'supervisor') return next();
      if ((need === 'process' && s.can_process) || (need === 'release' && s.can_approve)) return next();
      throw new AppError(403, need === 'supervisor' ? 'Loans supervisor access required' : `Your loans account is not allowed to ${need}`);
    } catch (e) {
      next(e);
    }
  };

/** REVIEWED / CANCELLED are "process" actions; APPROVED / REJECTED are now a "supervisor"-exclusive decision - a
 *  Processing account can submit an application for review, but only the Loans Supervisor can actually approve
 *  or reject it ("Sir Jerson must personally approve it"). */
export const applicationActionAbility = (req: Request): LoanAbility =>
  ['APPROVED', 'REJECTED'].includes(req.body?.action) ? 'supervisor' : 'process';

/** Only the General Manager (or superadmin) may act on an application once it needs GM approval. */
export const gmOnly: RequestHandler = (req, _res, next) => {
  const u = req.user;
  if (u?.type === 'employee' && (u.role === 'gm' || u.role === 'superadmin')) return next();
  next(new AppError(403, 'General Manager access required'));
};

/** Picks the right check for whichever action is in the request body: GM_APPROVE/GM_REJECT need the GM, everything else the usual loans ability. */
export const applicationAbility: RequestHandler = (req, res, next) =>
  ['GM_APPROVE', 'GM_REJECT'].includes(req.body?.action) ? gmOnly(req, res, next) : loanAbility(applicationActionAbility)(req, res, next);
