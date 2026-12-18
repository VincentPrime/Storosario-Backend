import { Router } from 'express';
import * as c from '../controllers/branch.controller';
import { authenticate, authorize } from '../middleware/auth';

const r = Router();
r.use(authenticate);
r.get('/', c.list); // registry: used by the branch switcher (everyone signed in)
r.get('/status', authorize('admin'), c.status); // connectivity of every branch database
export default r;
