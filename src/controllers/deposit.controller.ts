import { one } from '../config/db';
import { assertCashPosting } from '../middleware/cashAccess';
import { asyncHandler, send } from '../utils/asyncHandler';
import { actor, translateRef } from '../services/directory.service';
import * as svc from '../services/deposit.service';

export const listProducts = asyncHandler(async (req, res) => send(res, await svc.listProducts(req.db)));
export const createProduct = asyncHandler(async (req, res) => {
  const r = await svc.createProduct(req.db, req.body);
  res.locals.recordId = r.id;
  send(res, r, 201);
});
export const updateProduct = asyncHandler(async (req, res) => {
  res.locals.recordId = req.params.id;
  send(res, await svc.updateProduct(req.db, req.params.id, req.body));
});
export const listDepositTypes = asyncHandler(async (req, res) => send(res, await svc.listDepositTypes(req.db)));

/** Cash deposit. Needs deposit permission (a withdrawal-only cash account is refused). Goes to the member's own branch database. */
export const depositToMember = asyncHandler(async (req, res) => {
  await assertCashPosting(req.user, 1);
  const r = await svc.depositToMember(req.db, req.body, await actor(req), req.activeBranch.code);
  res.locals.recordId = r.transaction.id;
  send(res, r, 201);
});

/** Cash withdrawal (Savings only). Needs withdrawal permission; goes to the member's own branch database. */
export const withdrawFromMember = asyncHandler(async (req, res) => {
  await assertCashPosting(req.user, -1);
  const r = await svc.withdrawFromMember(req.db, req.body, await actor(req), req.activeBranch.code);
  res.locals.recordId = r.transaction.id;
  send(res, r, 201);
});

export const memberOverview = asyncHandler(async (req, res) => {
  const r = await svc.memberOverview(req.db, req.params.finId, req.query);
  send(res, { ...r, member: { ...r.member, branch_code: req.branch.code, branch_name: req.branch.name } });
});

export const listTypes = asyncHandler(async (req, res) => send(res, await svc.listTypes(req.db)));
export const createType = asyncHandler(async (req, res) => {
  const r = await svc.createType(req.db, req.body);
  res.locals.recordId = r.id;
  send(res, r, 201);
});

export const openAccount = asyncHandler(async (req, res) => {
  const product_id = await translateRef(req, 'deposit_products', 'product_code', req.body.product_id);
  const r = await svc.openAccount(req.db, { ...req.body, product_id });
  res.locals.recordId = r.id;
  send(res, r, 201);
});
export const listAccounts = asyncHandler(async (req, res) => send(res, await svc.listAccounts(req.db, req.query.financial_info_id as string | undefined)));
export const getAccount = asyncHandler(async (req, res) => send(res, await svc.getAccount(req.db, req.params.id)));
export const setStatus = asyncHandler(async (req, res) => {
  res.locals.recordId = req.params.id;
  send(res, await svc.setAccountStatus(req.db, req.params.id, req.body.status));
});
export const listTransactions = asyncHandler(async (req, res) => send(res, await svc.listTransactions(req.db, req.params.id, req.query)));

export const postTransaction = asyncHandler(async (req, res) => {
  const transaction_type_id = await translateRef(req, 'deposit_transaction_types', 'transaction_code', req.body.transaction_type_id);
  const type = await one(req.db, `SELECT balance_direction FROM public.deposit_transaction_types WHERE id = $1`, [transaction_type_id]);
  await assertCashPosting(req.user, type?.balance_direction ?? 0); // deposit-only / withdrawal-only cash accounts
  const r = await svc.postTransaction(req.db, { ...req.body, transaction_type_id }, await actor(req), req.activeBranch.code);
  res.locals.recordId = r.id;
  send(res, r, 201);
});
export const reverseTransaction = asyncHandler(async (req, res) => {
  res.locals.recordId = req.params.id;
  send(res, await svc.reverseTransaction(req.db, req.params.id));
});
