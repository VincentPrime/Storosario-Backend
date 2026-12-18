import { Router } from 'express';
import * as c from '../controllers/loanStaff.controller';
import { auditTrail } from '../middleware/audit';
import { authenticate, authorize } from '../middleware/auth';
import { branchContext, homeBranchUnlessSuperadmin } from '../middleware/branch';
import { loanAbility } from '../middleware/loanAccess';
import { validate } from '../middleware/validate';
import { loanStaffCreate, loanStaffUpdate } from '../types/schemas';

/** Loans supervisors manage the regular loans accounts they created (admin / superadmin can manage all). */
const r = Router();
r.use(authenticate, branchContext, homeBranchUnlessSuperadmin, authorize('loans', 'admin'), loanAbility('supervisor'), auditTrail('emp_sys_acct'));
r.get('/', c.list);
r.post('/', validate(loanStaffCreate), c.create);
r.put('/:id', validate(loanStaffUpdate), c.update);
r.delete('/:id', c.remove);
export default r;

