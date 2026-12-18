import { ErrorRequestHandler, RequestHandler } from 'express';
import { env } from '../config/env';
import { AppError } from '../utils/AppError';

export const notFound: RequestHandler = (req, _res, next) =>
  next(new AppError(404, `Route not found: ${req.method} ${req.originalUrl}`));

const PG: Record<string, [number, string]> = {
  '23505': [409, 'Duplicate value violates a unique constraint'],
  '23503': [409, 'Referenced record does not exist or is still in use'],
  '23514': [400, 'Value violates a check constraint'],
  '23502': [400, 'A required field is missing'],
  '22P02': [400, 'Invalid input format'],
};

export const errorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
  if (err instanceof AppError) {
    return res.status(err.status).json({ success: false, message: err.message, details: err.details });
  }
  if (err?.type === 'entity.too.large') return res.status(413).json({ success: false, message: 'The request is too large (pictures must be under 2 MB each)' });
  if (err?.type === 'entity.parse.failed') return res.status(400).json({ success: false, message: 'The request body is not valid JSON' });
  const pg = PG[err?.code];
  if (pg) return res.status(pg[0]).json({ success: false, message: pg[1], details: err.detail ?? err.constraint });
  console.error(err);
  res.status(500).json({ success: false, message: env.nodeEnv === 'production' ? 'Internal server error' : String(err?.message) });
};
