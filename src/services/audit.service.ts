import { Request } from 'express';
import { Pool } from 'pg';
import { rows } from '../config/db';
import { paging } from '../utils/helpers';

export const listAuditLogs = (db: Pool, q: Request['query']) => {
  const { limit, offset } = paging(q);
  return rows(
    db,
    `SELECT * FROM public.audit_logs WHERE ($1::text IS NULL OR table_name = $1) AND ($2::uuid IS NULL OR employee_id = $2)
      ORDER BY created_at DESC LIMIT $3 OFFSET $4`,
    [q.table_name ?? null, q.employee_id ?? null, limit, offset],
  );
};
