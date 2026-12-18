import { RequestHandler } from 'express';
import { ZodSchema } from 'zod';
import { AppError } from '../utils/AppError';

export const validate =
  (schema: ZodSchema): RequestHandler =>
  (req, _res, next) => {
    const r = schema.safeParse(req.body);
    if (!r.success) return next(new AppError(400, 'Validation failed', r.error.flatten().fieldErrors));
    req.body = r.data;
    next();
  };
