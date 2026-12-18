import { RequestHandler } from 'express';
import { DEFAULT_BRANCH, getBranch } from '../config/branches';
import { getPool } from '../config/db';
import { AuthUser } from '../types';
import { AppError } from '../utils/AppError';
import { findBranchOf, LocatableTable } from '../services/directory.service';

/** Staff who get the branch switcher for interbranch work: superadmin, every loans account and every cash (teller) account. */
export const canSwitchBranch = (u?: AuthUser) => u?.type === 'employee' && (u.role === 'superadmin' || u.role === 'loans' || u.role === 'teller');

/**
 * Decides which branch the user is "working in".
 *  - superadmin, loans and cash accounts: whatever the X-Branch header says (the branch switcher in the UI)
 *  - everyone else: their home branch (the header is ignored)
 */
export const branchContext: RequestHandler = (req, _res, next) => {
  const u = req.user;
  const home = u?.branch ?? DEFAULT_BRANCH;
  const asked = (req.headers['x-branch'] as string | undefined)?.toLowerCase();
  const code = canSwitchBranch(u) && asked ? asked : home;
  const b = getBranch(code);
  if (!b) return next(new AppError(400, `Unknown branch "${code}"`));
  req.activeBranch = b;
  req.branch = b;
  req.db = getPool(b.code);
  next();
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Routes the request to the database that actually holds a record, whichever branch that is.
 * e.g. locate('body', 'loan_id', 'loans') -> finds the branch database containing that loan.
 * The frontend never needs to know where a record lives.
 */
export const locate =
  (source: 'params' | 'body' | 'query', key: string, table: LocatableTable): RequestHandler =>
  async (req, _res, next) => {
    try {
      const id = source === 'params' ? req.params[key] : source === 'body' ? req.body?.[key] : req.query[key];
      if (typeof id !== 'string' || !id) return next(); // nothing to route by: stay in the active branch
      if (!UUID.test(id)) throw new AppError(400, `Invalid ${key}`);
      const found = await findBranchOf(table, id, req.activeBranch);
      if (!found) throw new AppError(404, 'Record not found in any branch');
      req.branch = found;
      req.db = getPool(found.code);
      next();
    } catch (e) {
      next(e);
    }
  };

/**
 * Pins the request to the user's HOME branch (superadmin excepted). Used for managing loans accounts:
 * a supervisor's accounts always live in the supervisor's home branch, even while they are viewing another branch.
 */
export const homeBranchUnlessSuperadmin: RequestHandler = (req, _res, next) => {
  if (req.user?.role === 'superadmin') return next();
  const b = getBranch(req.user?.branch ?? DEFAULT_BRANCH);
  if (!b) return next(new AppError(400, 'Unknown home branch'));
  req.activeBranch = b;
  req.branch = b;
  req.db = getPool(b.code);
  next();
};
