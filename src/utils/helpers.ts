import crypto from 'crypto';
import { Request } from 'express';
import { AppError } from './AppError';

/** Reference numbers such as LA-20260101-A1B2C3 */
export const genRef = (prefix: string) =>
  `${prefix}-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

export const today = () => new Date().toISOString().slice(0, 10);

export function addMonths(iso: string, n: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1 + n, 1));
  const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
  t.setUTCDate(Math.min(d, last));
  return t.toISOString().slice(0, 10);
}

export function addDays(iso: string, n: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return t.toISOString().slice(0, 10);
}

export const cents = (v: unknown) => Math.round(Number(v) * 100);

/** Age today (or as of `asOf`, default today) from a 'YYYY-MM-DD' birthday - null if there is none on file. */
export function ageFromBirthday(birthday: string | null | undefined, asOf: string = today()): number | null {
  if (!birthday) return null;
  const [by, bm, bd] = birthday.slice(0, 10).split('-').map(Number);
  const [ay, am, ad] = asOf.split('-').map(Number);
  let age = ay - by;
  if (am < bm || (am === bm && ad < bd)) age--;
  return age;
}

export const round2 = (v: number) => Math.round(v * 100) / 100;

export function paging(query: Request['query']) {
  const limit = Math.min(Math.max(Number(query.limit) || 50, 1), 200);
  const page = Math.max(Number(query.page) || 1, 1);
  return { limit, page, offset: (page - 1) * limit };
}

/** Builds a safe UPDATE ... RETURNING * from a whitelist of column names. */
export function buildUpdate(table: string, id: string, data: Record<string, unknown>, allowed: string[], touch = true) {
  const keys = allowed.filter((k) => data[k] !== undefined);
  if (!keys.length) throw new AppError(400, 'No valid fields to update');
  const sets = keys.map((k, i) => `${k === 'position' ? '"position"' : k} = $${i + 1}`);
  if (touch) sets.push('updated_at = now()');
  return {
    text: `UPDATE public.${table} SET ${sets.join(', ')} WHERE id = $${keys.length + 1} RETURNING *`,
    values: [...keys.map((k) => data[k]), id],
  };
}
