import { Router } from 'express';
import * as c from '../controllers/auth.controller';
import { authenticate } from '../middleware/auth';
import { validate } from '../middleware/validate';
import { loginSchema } from '../types/schemas';

const r = Router();
r.post('/member/login', validate(loginSchema), c.memberLogin);
r.post('/employee/login', validate(loginSchema), c.employeeLogin);
r.get('/me', authenticate, c.me);
export default r;
