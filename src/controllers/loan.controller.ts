import { asyncHandler, send } from '../utils/asyncHandler';
import { actor, translateRef } from '../services/directory.service';
import * as svc from '../services/loan.service';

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
export const deactivateProduct = asyncHandler(async (req, res) => {
  res.locals.recordId = req.params.id;
  send(res, await svc.deactivateProduct(req.db, req.params.id));
});
export const listMethods = asyncHandler(async (req, res) => send(res, await svc.listMethods(req.db)));
export const createMethod = asyncHandler(async (req, res) => {
  const r = await svc.createMethod(req.db, req.body);
  res.locals.recordId = r.id;
  send(res, r, 201);
});

export const createApplication = asyncHandler(async (req, res) => {
  const loan_product_id = await translateRef(req, 'loan_products', 'product_code', req.body.loan_product_id);
  const r = await svc.createApplication(req.db, { ...req.body, loan_product_id }, await actor(req));
  res.locals.recordId = r.id;
  send(res, r, 201);
});
export const preview = asyncHandler(async (req, res) => send(res, await svc.previewLoan(req.db, req.body)));
export const approvalContext = asyncHandler(async (req, res) => {
  const amount = Number(req.query.amount ?? 0);
  send(res, await svc.approvalContext(req.db, await actor(req), amount));
});
export const listGmPending = asyncHandler(async (req, res) => {
  const { data, warnings } = await svc.listGmPendingApplications();
  send(res, data, 200, warnings.length ? { warnings } : undefined);
});
export const listApplications = asyncHandler(async (req, res) => send(res, await svc.listApplications(req.db, req.query)));
export const getApplication = asyncHandler(async (req, res) => send(res, await svc.getApplication(req.db, req.params.id)));
export const actOnApplication = asyncHandler(async (req, res) => {
  res.locals.recordId = req.params.id;
  send(res, await svc.actOnApplication(req.db, req.params.id, req.body.action, req.body.remarks, await actor(req)));
});

export const listLoans = asyncHandler(async (req, res) => send(res, await svc.listLoans(req.db, req.query)));
export const getLoan = asyncHandler(async (req, res) => send(res, await svc.getLoan(req.db, req.params.id)));
export const loanDisclosure = asyncHandler(async (req, res) => send(res, await svc.loanDisclosure(req.db, req.params.id)));
export const disburse = asyncHandler(async (req, res) => {
  res.locals.recordId = req.params.id;
  send(res, await svc.disburseLoan(req.db, req.params.id, await actor(req), req.activeBranch.code));
});
export const releaseReview = asyncHandler(async (req, res) => send(res, await svc.releaseReview(req.db, req.params.id)));
export const updateDeductions = asyncHandler(async (req, res) => {
  res.locals.recordId = req.params.id;
  send(res, await svc.updateLoanDeductions(req.db, req.params.id, req.body));
});
export const transferBalance = asyncHandler(async (req, res) => {
  res.locals.recordId = req.params.id;
  send(res, await svc.transferLoanBalance(req.db, req.params.id, req.body.to_loan_id, await actor(req), req.activeBranch.code));
});

export const addCoMaker = asyncHandler(async (req, res) => {
  const r = await svc.addCoMaker(req.db, req.params.id, req.body, await actor(req));
  res.locals.recordId = r.id;
  send(res, r, 201);
});
export const removeCoMaker = asyncHandler(async (req, res) => {
  res.locals.recordId = req.params.coMakerId;
  send(res, await svc.removeCoMaker(req.db, req.params.id, req.params.coMakerId));
});

export const recordPayment = asyncHandler(async (req, res) => {
  const r = await svc.recordPayment(req.db, req.body, await actor(req), req.activeBranch.code);
  res.locals.recordId = r.payment.id;
  send(res, r, 201);
});
export const listPayments = asyncHandler(async (req, res) => send(res, await svc.listPayments(req.db, req.params.id)));
export const passbook = asyncHandler(async (req, res) => send(res, await svc.loanPassbook(req.db, req.params.id)));
export const collections = asyncHandler(async (req, res) => send(res, await svc.loanCollections(req.db, req.query.type as string | undefined)));
export const markOverdue = asyncHandler(async (req, res) => send(res, await svc.markOverdue(req.db)));
