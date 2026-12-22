import { Router } from 'express';
import * as c from '../controllers/loan.controller';
import { auditTrail } from '../middleware/audit';
import { authenticate, authorize } from '../middleware/auth';
import { branchContext, locate } from '../middleware/branch';
import { applicationAbility, gmOnly, loanAbility } from '../middleware/loanAccess';
import { validate } from '../middleware/validate';
import {
  applicationAction,
  applicationCreate,
  coMakerCreate,
  interestMethodCreate,
  loanBalanceTransfer,
  loanDeductionsUpdate,
  loanPaymentCreate,
  loanPreview,
  loanProductCreate,
  loanProductUpdate,
} from '../types/schemas';

const r = Router();
r.use(authenticate, branchContext, authorize('loans', 'accounting', 'teller', 'gm', 'admin'), auditTrail('loans'));

// Loan products (kinds of loans): loans supervisors and admins. "Delete" = deactivate.
r.get('/products', c.listProducts);
r.post('/products', loanAbility('supervisor'), validate(loanProductCreate), c.createProduct);
r.put('/products/:id', loanAbility('supervisor'), validate(loanProductUpdate), c.updateProduct);
r.delete('/products/:id', loanAbility('supervisor'), c.deactivateProduct);
r.get('/interest-methods', c.listMethods);
r.post('/interest-methods', loanAbility('supervisor'), validate(interestMethodCreate), c.createMethod);

// Applications: "process" (file / review / cancel) vs "approve" (approve / reject) vs GM (GM_APPROVE / GM_REJECT)
r.post('/preview', validate(loanPreview), c.preview); // payment preview, nothing is saved
r.get('/applications/approval-context', loanAbility('process'), c.approvalContext); // who would approve this, before the application is even filed
r.get('/applications/gm/pending', gmOnly, c.listGmPending); // every branch's applications waiting on the GM
r.get('/applications', locate('query', 'financial_info_id', 'users_financial_info'), c.listApplications);
r.post('/applications', loanAbility('process'), validate(applicationCreate), locate('body', 'financial_info_id', 'users_financial_info'), c.createApplication);
r.get('/applications/:id', locate('params', 'id', 'loan_applications'), c.getApplication);
r.post('/applications/:id/action', validate(applicationAction), applicationAbility, locate('params', 'id', 'loan_applications'), c.actOnApplication);

// Co-Makers: purely informational (see migration 019) - anyone who can file/review an application can
// add or remove one, same as the rest of the application itself.
r.post('/applications/:id/co-makers', loanAbility('process'), validate(coMakerCreate), locate('params', 'id', 'loan_applications'), c.addCoMaker);
r.delete('/applications/:id/co-makers/:coMakerId', loanAbility('process'), locate('params', 'id', 'loan_applications'), c.removeCoMaker);

// Once a loan is released, only Cash/Teller can record a payment on it - the Loans module itself
// (processing, releasing, even the Supervisor) only handles applications, approval and disbursement.
r.post('/payments', authorize('teller', 'admin'), validate(loanPaymentCreate), locate('body', 'loan_id', 'loans'), c.recordPayment);
r.post('/schedules/mark-overdue', authorize('admin'), c.markOverdue);

// Service Fee / CISP / PARAMOUNT accumulated collections - Accounting only, on top of this router's own
// broader authorize() above (so loans/teller/gm/admin never reach this even though they reach everything
// else in this router). Declared before the generic '/:id' below, the same way '/applications/gm/pending'
// is declared before '/applications/:id'.
r.get('/collections', authorize('accounting'), c.collections);

r.get('/', locate('query', 'financial_info_id', 'users_financial_info'), c.listLoans);
r.get('/:id', locate('params', 'id', 'loans'), c.getLoan);
// CDA Truth-in-Lending disclosure (total loan amount, finance charge, net proceeds, finance-charge %)
r.get('/:id/disclosure', locate('params', 'id', 'loans'), c.loanDisclosure);
// Loan Releaser review/correction, right up until release: the full deduction breakdown, and the
// ability to correct any of the computed peso amounts if there's an error - gated the same way
// disbursing itself already is (loanAbility('release'), admin/superadmin always pass).
r.get('/:id/release-review', loanAbility('release'), locate('params', 'id', 'loans'), c.releaseReview);
r.patch('/:id/deductions', loanAbility('release'), validate(loanDeductionsUpdate), locate('params', 'id', 'loans'), c.updateDeductions);
r.post('/:id/disburse', loanAbility('release'), locate('params', 'id', 'loans'), c.disburse);
r.get('/:id/payments', locate('params', 'id', 'loans'), c.listPayments);
r.get('/:id/passbook', locate('params', 'id', 'loans'), c.passbook);

// Loan Payoff Using Another Loan - same Cash/Teller gate as recording a payment.
r.post('/:id/transfer-balance', authorize('teller', 'admin'), validate(loanBalanceTransfer), locate('params', 'id', 'loans'), c.transferBalance);
export default r;
