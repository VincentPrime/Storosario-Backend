import { Router } from 'express';
import { getPool, one } from '../config/db';
import { authenticate } from '../middleware/auth';
import { AppError } from '../utils/AppError';
import { asyncHandler } from '../utils/asyncHandler';
import { resolveImage } from '../utils/uploads';

/**
 * Member pictures. Not public: signed-in staff can view any picture; a member can only view their own.
 * GET /api/files/<profile|signature>/<file>
 */
const r = Router();
r.get(
  '/:kind/:name',
  authenticate,
  asyncHandler(async (req, res) => {
    const { kind, name } = req.params;
    const file = resolveImage(kind, name);
    if (!file) throw new AppError(404, 'File not found');
    const u = req.user!;
    if (u.type === 'member') {
      const own = await one(getPool(u.branch), `SELECT 1 AS x FROM public.users_info_profile WHERE id = $1 AND (profile_pict = $2 OR signature_pict = $2)`, [u.id, `${kind}/${name}`]);
      if (!own) throw new AppError(404, 'File not found');
    }
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.sendFile(file);
  }),
);
export default r;
