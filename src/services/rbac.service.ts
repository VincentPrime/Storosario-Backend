import { Pool } from 'pg';
import { one, rows } from '../config/db';

export const listRoles = (db: Pool) =>
  rows(db, `SELECT * FROM public.roles ORDER BY role_name`);
export const createRole = (db: Pool, d: any) =>
  one(db, `INSERT INTO public.roles (role_name,description) VALUES ($1,$2) RETURNING *`, [d.role_name, d.description ?? null]);
export const listPermissions = (db: Pool) =>
  rows(db, `SELECT * FROM public.permissions ORDER BY permission_name`);
export const createPermission = (db: Pool, d: any) =>
  one(db, `INSERT INTO public.permissions (permission_name,description) VALUES ($1,$2) RETURNING *`, [d.permission_name, d.description ?? null]);

export const assignPermission = (db: Pool, roleId: string, permissionId: string) =>
  one(db, `INSERT INTO public.role_permissions (role_id,permission_id) VALUES ($1,$2) ON CONFLICT (role_id,permission_id) DO UPDATE SET role_id = EXCLUDED.role_id RETURNING *`, [roleId, permissionId]);
export const removePermission = (db: Pool, roleId: string, permissionId: string) =>
  rows(db, `DELETE FROM public.role_permissions WHERE role_id=$1 AND permission_id=$2 RETURNING id`, [roleId, permissionId]);

export const assignRole = (db: Pool, employeeId: string, roleId: string) =>
  one(db, `INSERT INTO public.employee_roles (employee_id,role_id) VALUES ($1,$2) ON CONFLICT (employee_id,role_id) DO UPDATE SET employee_id = EXCLUDED.employee_id RETURNING *`, [employeeId, roleId]);
export const removeRole = (db: Pool, employeeId: string, roleId: string) =>
  rows(db, `DELETE FROM public.employee_roles WHERE employee_id=$1 AND role_id=$2 RETURNING id`, [employeeId, roleId]);

export const employeePermissions = (db: Pool, employeeId: string) =>
  rows(db, 
    `SELECT DISTINCT r.role_name, p.permission_name FROM public.employee_roles er
       JOIN public.roles r ON r.id = er.role_id
       LEFT JOIN public.role_permissions rp ON rp.role_id = r.id
       LEFT JOIN public.permissions p ON p.id = rp.permission_id
      WHERE er.employee_id = $1 ORDER BY r.role_name, p.permission_name`,
    [employeeId],
  );
