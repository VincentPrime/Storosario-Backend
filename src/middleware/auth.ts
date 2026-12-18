import { RequestHandler } from 'express';
import { getPool, one } from '../config/db';
import { EmployeeRole } from '../types';
import { AppError } from '../utils/AppError';
import { verifyToken } from '../utils/jwt';

export const authenticate: RequestHandler = (req, _res, next) => {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) return next(new AppError(401, 'Missing bearer token'));
  try {
    req.user = verifyToken(header.slice(7));
    next();
  } catch {
    next(new AppError(401, 'Invalid or expired token'));
  }
};

/** Allow staff with one of the given roles (superadmin always passes). */
export const authorize =
  (...roles: EmployeeRole[]): RequestHandler =>
  (req, _res, next) => {
    const u = req.user;
    if (!u || u.type !== 'employee' || !u.role) return next(new AppError(403, 'Staff access only'));
    if (u.role === 'superadmin' || roles.includes(u.role)) return next();
    next(new AppError(403, 'Insufficient role'));
  };

export const memberOnly: RequestHandler = (req, _res, next) =>
  req.user?.type === 'member' ? next() : next(new AppError(403, 'Members only'));

/** Fine-grained check against roles/permissions tables (superadmin bypasses). */
export const requirePermission =
  (permission: string): RequestHandler =>
  async (req, _res, next) => {
    try {
      const u = req.user;
      if (!u || u.type !== 'employee') throw new AppError(403, 'Staff access only');
      if (u.role === 'superadmin') return next();
      const hit = await one(
        getPool(u.branch),
        `SELECT 1 FROM public.employee_roles er
           JOIN public.role_permissions rp ON rp.role_id = er.role_id
           JOIN public.permissions p ON p.id = rp.permission_id
          WHERE er.employee_id = $1 AND p.permission_name = $2`,
        [u.employeeId, permission],
      );
      if (!hit) throw new AppError(403, `Missing permission: ${permission}`);
      next();
    } catch (e) {
      next(e);
    }
  };

/** Superadmin only (admin is not enough). */
export const requireSuperadmin: RequestHandler = (req, _res, next) =>
  req.user?.type === 'employee' && req.user.role === 'superadmin' ? next() : next(new AppError(403, 'Superadmin only'));
