import { Router } from 'express';
import * as c from '../controllers/deposit.controller';
import { auditTrail } from '../middleware/audit';
import { authenticate, authorize } from '../middleware/auth';
import { branchContext, locate } from '../middleware/branch';
import { validate } from '../middleware/validate';
import { depositAccountOpen, depositAccountStatus, depositProductCreate, depositProductUpdate, depositTxnCreate, memberDeposit, memberWithdraw, txnTypeCreate } from '../types/schemas';

const r = Router();
r.use(authenticate, branchContext, authorize('loans', 'accounting', 'teller', 'admin'), auditTrail('deposits'));
r.get('/products', c.listProducts);
r.post('/products', authorize('admin'), validate(depositProductCreate), c.createProduct);
r.put('/products/:id', authorize('admin'), validate(depositProductUpdate), c.updateProduct);
r.get('/deposit-types', c.listDepositTypes); // account types the Deposit form offers (with limits)
r.post('/deposit', authorize('teller', 'admin'), validate(memberDeposit), locate('body', 'financial_info_id', 'users_financial_info'), c.depositToMember);
r.post('/withdraw', authorize('teller', 'admin'), validate(memberWithdraw), locate('body', 'financial_info_id', 'users_financial_info'), c.withdrawFromMember);
r.get('/members/:finId/overview', locate('params', 'finId', 'users_financial_info'), c.memberOverview);
r.get('/transaction-types', c.listTypes);
r.post('/transaction-types', authorize('admin'), validate(txnTypeCreate), c.createType);

// Accounts live in the member's branch database: these routes find it automatically.
r.get('/accounts', locate('query', 'financial_info_id', 'users_financial_info'), c.listAccounts);
r.post('/accounts', authorize('teller', 'admin'), validate(depositAccountOpen), locate('body', 'financial_info_id', 'users_financial_info'), c.openAccount);
r.get('/accounts/:id', locate('params', 'id', 'deposit_accounts'), c.getAccount);
r.patch('/accounts/:id/status', authorize('admin'), validate(depositAccountStatus), locate('params', 'id', 'deposit_accounts'), c.setStatus);
r.get('/accounts/:id/transactions', locate('params', 'id', 'deposit_accounts'), c.listTransactions);

r.post('/transactions', authorize('teller', 'admin'), validate(depositTxnCreate), locate('body', 'account_id', 'deposit_accounts'), c.postTransaction);
r.post('/transactions/:id/reverse', authorize('admin'), locate('params', 'id', 'deposit_transactions'), c.reverseTransaction);
export default r;
