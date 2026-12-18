import { searchMembers } from '../services/directory.service';
import { listAccounts, memberTransactions } from '../services/deposit.service';
import * as svc from '../services/member.service';
import { asyncHandler, send } from '../utils/asyncHandler';

const tag = (req: any, row: object) => ({ ...row, branch_code: req.branch.code, branch_name: req.branch.name });

export const create = asyncHandler(async (req, res) => {
  const m = await svc.createMember(req.db, req.branch, req.body);
  res.locals.recordId = m.id;
  send(res, tag(req, m), 201);
});

/** Lists / searches the branch the user is working in. Only an explicit ?scope=all searches every branch database. */
export const list = asyncHandler(async (req, res) => {
  if (req.query.scope === 'all') {
    const { data, warnings } = await searchMembers(req.query);
    return send(res, data, 200, warnings.length ? { warnings } : undefined);
  }
  const data = await svc.listBranchMembers(req.db, req.query);
  send(res, data.map((m) => tag(req, m)));
});

export const get = asyncHandler(async (req, res) => send(res, tag(req, await svc.getMemberFull(req.db, req.params.id))));
export const update = asyncHandler(async (req, res) => {
  res.locals.recordId = req.params.id;
  send(res, tag(req, await svc.updateMember(req.db, req.params.id, req.body)));
});
export const summary = asyncHandler(async (req, res) => send(res, await svc.memberSummary(req.db, req.params.id)));

/** Logged-in member: own profile, financial summary and deposit accounts (from their home branch). */
export const mine = asyncHandler(async (req, res) => {
  const profile = await svc.getMember(req.db, req.user!.id);
  send(res, { profile: tag(req, profile), additional: await svc.getAdditional(req.db, req.user!.id), summary: await svc.memberSummary(req.db, req.user!.id), deposit_accounts: await listAccounts(req.db, profile.financial_info_id) });
});

/** Logged-in member: their own deposit / withdrawal history (?type=deposit|withdrawal to filter). */
export const myTransactions = asyncHandler(async (req, res) => {
  const profile = await svc.getMember(req.db, req.user!.id);
  send(res, profile.financial_info_id ? await memberTransactions(req.db, profile.financial_info_id, req.query) : []);
});

/** Superadmin only: set a new password for a member. */
export const setPassword = asyncHandler(async (req, res) => {
  res.locals.recordId = req.params.id;
  send(res, await svc.setMemberPassword(req.db, req.params.id, req.body.password));
});
