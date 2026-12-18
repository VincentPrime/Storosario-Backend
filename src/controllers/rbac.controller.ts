import { asyncHandler, send } from '../utils/asyncHandler';
import * as svc from '../services/rbac.service';
import { listAuditLogs } from '../services/audit.service';

export const listRoles = asyncHandler(async (req, res) => send(res, await svc.listRoles(req.db)));
export const createRole = asyncHandler(async (req, res) => {
  const r = await svc.createRole(req.db, req.body);
  res.locals.recordId = r.id;
  send(res, r, 201);
});
export const listPermissions = asyncHandler(async (req, res) => send(res, await svc.listPermissions(req.db)));
export const createPermission = asyncHandler(async (req, res) => {
  const r = await svc.createPermission(req.db, req.body);
  res.locals.recordId = r.id;
  send(res, r, 201);
});
export const assignPermission = asyncHandler(async (req, res) => send(res, await svc.assignPermission(req.db, req.params.roleId, req.body.permission_id), 201));
export const removePermission = asyncHandler(async (req, res) => send(res, await svc.removePermission(req.db, req.params.roleId, req.params.permissionId)));
export const assignRole = asyncHandler(async (req, res) => send(res, await svc.assignRole(req.db, req.params.employeeId, req.body.role_id), 201));
export const removeRole = asyncHandler(async (req, res) => send(res, await svc.removeRole(req.db, req.params.employeeId, req.params.roleId)));
export const employeePermissions = asyncHandler(async (req, res) => send(res, await svc.employeePermissions(req.db, req.params.employeeId)));
export const auditLogs = asyncHandler(async (req, res) => send(res, await listAuditLogs(req.db, req.query)));
