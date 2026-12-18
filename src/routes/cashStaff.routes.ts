import { Router } from 'express';
import * as c from '../controllers/cashStaff.controller';
import { auditTrail } from '../middleware/audit';
import { authenticate, authorize } from '../middleware/auth';
import { branchContext, homeBranchUnlessSuperadmin } from '../middleware/branch';
import { cashSupervisor } from '../middleware/cashAccess';
import { validate } from '../middleware/validate';
import { cashStaffCreate, cashStaffUpdate } from '../types/schemas';

/** Cash supervisors manage the regular cash accounts they created (admin / superadmin can manage all). */
const r = Router();
r.use(authenticate, branchContext, homeBranchUnlessSuperadmin, authorize('teller', 'admin'), cashSupervisor, auditTrail('emp_sys_acct'));
r.get('/', c.list);
r.post('/', validate(cashStaffCreate), c.create);
r.put('/:id', validate(cashStaffUpdate), c.update);
r.delete('/:id', c.remove);
export default r;
