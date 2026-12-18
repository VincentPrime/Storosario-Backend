import { getPool } from '../config/db';
import * as auth from '../services/auth.service';
import { getEmployee } from '../services/employee.service';
import * as members from '../services/member.service';
import { asyncHandler, send } from '../utils/asyncHandler';

export const memberLogin = asyncHandler(async (req, res) => send(res, await auth.loginMember(req.body.username, req.body.password)));
export const employeeLogin = asyncHandler(async (req, res) => send(res, await auth.loginEmployee(req.body.username, req.body.password)));

/** Always read from the account's HOME branch database, even if a superadmin is viewing another branch. */
export const me = asyncHandler(async (req, res) => {
  const u = req.user!;
  const home = getPool(u.branch);
  if (u.type === 'member') return send(res, { ...u, profile: await members.getMember(home, u.id) });
  send(res, { ...u, profile: u.employeeId ? await getEmployee(home, u.employeeId) : null });
});
