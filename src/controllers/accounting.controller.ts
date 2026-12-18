import { asyncHandler, send } from '../utils/asyncHandler';
import { actor } from '../services/directory.service';
import * as svc from '../services/accounting.service';

export const listAccounts = asyncHandler(async (req, res) => send(res, await svc.listAccounts(req.db)));
export const createAccount = asyncHandler(async (req, res) => {
  const r = await svc.createAccount(req.db, req.body);
  res.locals.recordId = r.id;
  send(res, r, 201);
});
export const updateAccount = asyncHandler(async (req, res) => {
  res.locals.recordId = req.params.id;
  send(res, await svc.updateAccount(req.db, req.params.id, req.body));
});

export const createJournal = asyncHandler(async (req, res) => {
  const r = await svc.createJournal(req.db, req.body, await actor(req));
  res.locals.recordId = r.id;
  send(res, r, 201);
});
export const listJournals = asyncHandler(async (req, res) => send(res, await svc.listJournals(req.db, req.query)));
export const getJournal = asyncHandler(async (req, res) => send(res, await svc.getJournal(req.db, req.params.id)));
export const postJournal = asyncHandler(async (req, res) => {
  res.locals.recordId = req.params.id;
  send(res, await svc.postJournal(req.db, req.params.id));
});
export const reverseJournal = asyncHandler(async (req, res) => {
  res.locals.recordId = req.params.id;
  send(res, await svc.reverseJournal(req.db, req.params.id));
});
export const trialBalance = asyncHandler(async (req, res) => send(res, await svc.trialBalance(req.db)));
