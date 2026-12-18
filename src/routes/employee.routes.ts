import { Router } from 'express';
import * as c from '../controllers/employee.controller';
import { auditTrail } from '../middleware/audit';
import { authenticate, authorize } from '../middleware/auth';
import { branchContext } from '../middleware/branch';
import { validate } from '../middleware/validate';
import { employeeAccountUpdate, employeeCreate, employeeDelete, employeeUpdate } from '../types/schemas';

const r = Router();
r.use(authenticate, branchContext, authorize('admin'), auditTrail('employee_profiles'));
r.get('/', c.list);
r.get('/archived', c.listArchived); // must stay above '/:id'
r.post('/delete', validate(employeeDelete), c.removeArchived); // permanent delete (archived only)
r.post('/', validate(employeeCreate), c.create);
r.get('/:id', c.get);
r.put('/:id', validate(employeeUpdate), c.update);
r.post('/:id/archive', c.archive); // terminate
r.post('/:id/restore', c.restore); // reactivate
r.patch('/:id/account', validate(employeeAccountUpdate), c.updateAccount);
export default r;
