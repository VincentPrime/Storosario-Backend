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

r.use(authorize('loans', 'accounting', 'teller', 'admin'), auditTrail('users_info_profile'));
r.get('/', c.list); // ?search= searches every branch database
r.post('/', authorize('teller', 'admin'), validate(memberCreate), c.create); // created in the ACTIVE branch
r.get('/:id', locate('params', 'id', 'users_info_profile'), c.get);
r.put('/:id', authorize('teller', 'admin'), validate(memberUpdate), locate('params', 'id', 'users_info_profile'), c.update);
r.patch('/:id/password', requireSuperadmin, validate(memberPassword), locate('params', 'id', 'users_info_profile'), c.setPassword);
r.get('/:id/summary', locate('params', 'id', 'users_info_profile'), c.summary);
export default r;
