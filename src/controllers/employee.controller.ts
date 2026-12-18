import { actor } from '../services/directory.service';
import * as svc from '../services/employee.service';
import { deleteArchived } from '../services/employeeArchive.service';
import { asyncHandler, send } from '../utils/asyncHandler';

/** New staff are created in the ACTIVE branch (superadmin: the branch picked in the switcher) — that becomes their home. */
export const create = asyncHandler(async (req, res) => {
  const createdBy = req.user?.employeeId ? await actor(req) : null; // makes sure the creator has a profile in this branch's database
  const e = await svc.createEmployee(req.db, req.body, createdBy);
  res.locals.recordId = e.id;
  send(res, { ...e, branch_code: req.branch.code }, 201);
});
export const list = asyncHandler(async (req, res) => send(res, await svc.listEmployees(req.db, req.query)));
export const get = asyncHandler(async (req, res) => send(res, await svc.getEmployee(req.db, req.params.id)));
export const update = asyncHandler(async (req, res) => {
  res.locals.recordId = req.params.id;
  send(res, await svc.updateEmployee(req.db, req.params.id, req.body));
});
export const updateAccount = asyncHandler(async (req, res) => {
  res.locals.recordId = req.params.id;
  send(res, await svc.updateEmployeeAccount(req.db, req.params.id, req.body));
});

// ---- terminate -> archive -> reactivate / delete permanently
export const listArchived = asyncHandler(async (req, res) => send(res, await svc.listArchivedEmployees(req.db, req.query)));
export const archive = asyncHandler(async (req, res) => {
  res.locals.recordId = req.params.id;
  send(res, await svc.archiveEmployee(req.db, req.params.id, { employeeId: req.user?.employeeId, role: req.user?.role }));
});
export const restore = asyncHandler(async (req, res) => {
  res.locals.recordId = req.params.id;
  send(res, await svc.restoreEmployee(req.db, req.params.id));
});
export const removeArchived = asyncHandler(async (req, res) => send(res, await deleteArchived(req.db, req.body)));
