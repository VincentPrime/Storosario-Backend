import { RequestHandler } from 'express';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Audit copy of the request body: no passwords, and long values (e.g. uploaded pictures) are replaced. */
const scrub = (o: unknown): Record<string, unknown> | null =>
  o && typeof o === 'object'
    ? Object.fromEntries(
        Object.entries(o)
          .filter(([k]) => !/password/i.test(k))
          .map(([k, v]) => [k, typeof v === 'string' && v.length > 500 ? '[omitted]' : v && typeof v === 'object' && !Array.isArray(v) ? scrub(v) : v]),
      )
    : null;

/**
 * Writes an audit_logs row after every successful POST/PUT/PATCH/DELETE, in the branch database
 * the request actually changed. Controllers may set res.locals.recordId.
 */
export const auditTrail =
  (tableName: string): RequestHandler =>
  (req, res, next) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
    res.on('finish', () => {
      if (res.statusCode >= 400 || !req.db) return;
      const rid = res.locals.recordId;
      req.db
        .query(
          `INSERT INTO public.audit_logs (employee_id, action, table_name, record_id, new_values, ip_address)
           VALUES ((SELECT id FROM public.employee_profiles WHERE id = $1), $2, $3, $4, $5, $6)`,
          [
            req.user?.employeeId ?? null,
            `${req.method} ${req.baseUrl}${req.path}`.slice(0, 100),
            tableName,
            typeof rid === 'string' && UUID.test(rid) ? rid : null,
            JSON.stringify(scrub(req.body)),
            req.ip && /^[\d.:a-f]+$/i.test(req.ip) ? req.ip : null,
          ],
        )
        .catch((e) => console.error('audit log failed', e.message));
    });
    next();
  };
