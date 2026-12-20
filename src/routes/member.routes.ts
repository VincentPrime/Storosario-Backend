import { Router } from 'express';
import * as c from '../controllers/member.controller';
import { auditTrail } from '../middleware/audit';
import { authenticate, authorize, memberOnly, requireSuperadmin } from '../middleware/auth';
import { branchContext, locate } from '../middleware/branch';
import { validate } from '../middleware/validate';
import { memberCreate, memberPassword, memberUpdate } from '../types/schemas';

const r = Router();
r.use(authenticate, branchContext);
r.get('/me', memberOnly, c.mine);
r.get('/me/transactions', memberOnly, c.myTransactions);

// Marketing handles member registration/membership information only - it gets the same reach into this
// router as Teller already has (list, view, create, update), but no access anywhere else (deposits, loans,
// accounting, employees, ...) since it's never added to any authorize() call outside this file.
r.use(authorize('loans', 'accounting', 'teller', 'admin', 'marketing'), auditTrail('users_info_profile'));
r.get('/', c.list); // ?search= searches every branch database
r.post('/', authorize('teller', 'admin', 'marketing'), validate(memberCreate), c.create); // created in the ACTIVE branch
r.get('/:id', locate('params', 'id', 'users_info_profile'), c.get);
r.put('/:id', authorize('teller', 'admin', 'marketing'), validate(memberUpdate), locate('params', 'id', 'users_info_profile'), c.update);
r.patch('/:id/password', requireSuperadmin, validate(memberPassword), locate('params', 'id', 'users_info_profile'), c.setPassword);
r.get('/:id/summary', locate('params', 'id', 'users_info_profile'), c.summary);
export default r;
