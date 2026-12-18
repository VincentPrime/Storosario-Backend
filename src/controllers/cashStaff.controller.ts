import * as svc from '../services/cashStaff.service';
import { asyncHandler, send } from '../utils/asyncHandler';

/** Supervisors are scoped to the accounts they created; admin / superadmin see every regular cash account. */
const scope = (req: any): string | null => (req.user.role === 'teller' ? req.user.employeeId : null);

export const list = asyncHandler(async (req, res) => send(res, await svc.listCashStaff(req.db, scope(req), req.query)));
export const create = asyncHandler(async (req, res) => {
  const r = await svc.createCashStaff(req.db, req.user!.employeeId!, req.body);
  res.locals.recordId = r.id;
  send(res, r, 201);
});
export const update = asyncHandler(async (req, res) => {
  res.locals.recordId = req.params.id;
  send(res, await svc.updateCashStaff(req.db, req.params.id, scope(req), req.body));
});
export const remove = asyncHandler(async (req, res) => {
  res.locals.recordId = req.params.id;
  send(res, await svc.deactivateCashStaff(req.db, req.params.id, scope(req)));
});
