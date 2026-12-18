import * as svc from '../services/loanStaff.service';
import { asyncHandler, send } from '../utils/asyncHandler';

/** Supervisors are scoped to the accounts they created; admin / superadmin see every regular loans account. */
const scope = (req: any): string | null => (req.user.role === 'loans' ? req.user.employeeId : null);

export const list = asyncHandler(async (req, res) => send(res, await svc.listLoanStaff(req.db, scope(req), req.query)));
export const create = asyncHandler(async (req, res) => {
  const r = await svc.createLoanStaff(req.db, req.user!.employeeId!, req.body);
  res.locals.recordId = r.id;
  send(res, r, 201);
});
export const update = asyncHandler(async (req, res) => {
  res.locals.recordId = req.params.id;
  send(res, await svc.updateLoanStaff(req.db, req.params.id, scope(req), req.body));
});
export const remove = asyncHandler(async (req, res) => {
  res.locals.recordId = req.params.id;
  send(res, await svc.deactivateLoanStaff(req.db, req.params.id, scope(req)));
});
