import bcrypt from 'bcryptjs';
import { Request } from 'express';
import { Pool } from 'pg';
import { BranchConfig } from '../config/branches';
import { Queryable, one, rows, withTransaction } from '../config/db';
import { AppError } from '../utils/AppError';
import { buildUpdate, paging } from '../utils/helpers';
import { deleteImage, saveImage } from '../utils/uploads';
import { assertMemberAvailable } from './directory.service';

const BASE = `SELECT p.*, fi.id AS financial_info_id, a.username, a.email
  FROM public.users_info_profile p
  LEFT JOIN public.users_financial_info fi ON fi.users_id = p.id
  LEFT JOIN public.users_acct a ON a.user_id = p.id`;

/** Columns of users_addi_info the app may write (whitelist: used in SQL text). */
const ADDITIONAL = ['occupation', 'occu_position', 'serv_years', 'income', 'comp_name', 'emergency_contact', 'valid_id_1', 'id_no_1', 'valid_id_2', 'id_no_2'] as const;

const present = (o: Record<string, any> | undefined) => Object.fromEntries(Object.entries(o ?? {}).filter(([, v]) => v !== '' && v !== undefined && v !== null));

/** Inserts / updates the member's additional info. Only the keys that are present are written; '' clears a value. */
async function upsertAdditional(c: Queryable, usersId: string, data: Record<string, any> | undefined) {
  const keys = ADDITIONAL.filter((k) => data?.[k] !== undefined);
  if (!keys.length) return;
  const vals = keys.map((k) => (data![k] === '' ? null : data![k]));
  await c.query(
    `INSERT INTO public.users_addi_info (users_id, ${keys.join(', ')}) VALUES ($1, ${keys.map((_, i) => `$${i + 2}`).join(', ')})
     ON CONFLICT (users_id) DO UPDATE SET ${keys.map((k) => `${k} = EXCLUDED.${k}`).join(', ')}`,
    [usersId, ...vals],
  );
}

export const getAdditional = (db: Queryable, usersId: string) => one(db, `SELECT * FROM public.users_addi_info WHERE users_id = $1`, [usersId]);

/**
 * Creates the member in THIS branch's database. Account no. = branch prefix + per-database sequence.
 * Pictures arrive as data URLs, are saved to the uploads folder, and only their file names go in the database.
 */
export async function createMember(db: Pool, branch: BranchConfig, d: any) {
  await assertMemberAvailable(d.username, d.email);
  const hash = await bcrypt.hash(d.password, 10);
  const saved: string[] = [];
  try {
    const profilePict = d.profile_pict ? await saveImage('profile', d.profile_pict) : null;
    if (profilePict) saved.push(profilePict);
    const signaturePict = d.signature_pict ? await saveImage('signature', d.signature_pict) : null;
    if (signaturePict) saved.push(signaturePict);

    return await withTransaction(db, async (c) => {
      const n = (await c.query(`SELECT nextval('public.member_acct_seq') AS n`)).rows[0].n;
      const acctNo = `${branch.prefix}-${String(n).padStart(6, '0')}`;
      const p = (
        await c.query(
          `INSERT INTO public.users_info_profile
             (firstname,lastname,middlename,birthday,phone_number,address,acct_no,sex,religion,civil_status,birth_place,profile_pict,signature_pict)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
          [d.firstname, d.lastname, d.middlename ?? null, d.birthday ?? null, d.phone_number ?? null, d.address ?? null, acctNo,
           d.sex ?? null, d.religion ?? null, d.civil_status ?? null, d.birth_place ?? null, profilePict, signaturePict],
        )
      ).rows[0];
      await c.query(`INSERT INTO public.users_acct (user_id,username,email,password_hash) VALUES ($1,$2,$3,$4)`, [p.id, d.username, d.email, hash]);
      const fi = (await c.query(`INSERT INTO public.users_financial_info (users_id) VALUES ($1) RETURNING id`, [p.id])).rows[0];
      await upsertAdditional(c, p.id, present(d.additional));
      // Savings, Special, Share Capital, Damayan ... (every deposit type flagged auto_open)
      await c.query(
        `INSERT INTO public.deposit_accounts (financial_info_id, product_id, account_number)
         SELECT $1, dp.id, $2 || '-' || dp.account_suffix FROM public.deposit_products dp
          WHERE dp.is_active AND dp.auto_open AND dp.account_suffix IS NOT NULL`,
        [fi.id, acctNo],
      );
      return { ...p, financial_info_id: fi.id, username: d.username, email: d.email };
    });
  } catch (e) {
    await Promise.all(saved.map(deleteImage)); // do not leave orphan pictures behind
    throw e;
  }
}

/**
 * Lists / searches the members of ONE branch database (the branch the user is working in).
 * Search matches first name, last name, "first last" or account no. Nothing from other branches is returned.
 */
export function listBranchMembers(db: Pool, q: Request['query']) {
  const { limit, offset } = paging(q);
  const term = typeof q.search === 'string' && q.search.trim() ? `%${q.search.trim()}%` : null;
  return rows(
    db,
    `${BASE}
      WHERE ($1::text IS NULL OR p.firstname ILIKE $1 OR p.lastname ILIKE $1 OR p.acct_no ILIKE $1
             OR (p.firstname || ' ' || p.lastname) ILIKE $1 OR (p.lastname || ' ' || p.firstname) ILIKE $1)
      ORDER BY ${term ? 'p.lastname, p.firstname' : 'p.created_at DESC'} LIMIT $2 OFFSET $3`,
    [term, limit, offset],
  );
}

export async function getMember(db: Pool, id: string) {
  const m = await one(db, `${BASE} WHERE p.id = $1`, [id]);
  if (!m) throw new AppError(404, 'Member not found');
  return m;
}

/** Profile + additional information (what the member page and the member portal show). */
export async function getMemberFull(db: Pool, id: string) {
  const m = await getMember(db, id);
  return { ...m, additional: await getAdditional(db, id) };
}

const PROFILE_COLUMNS = ['firstname', 'lastname', 'middlename', 'birthday', 'phone_number', 'address', 'sex', 'religion', 'civil_status', 'birth_place', 'profile_pict', 'signature_pict'];

export async function updateMember(db: Pool, id: string, data: any) {
  const { additional, profile_pict, signature_pict, ...fields } = data;
  const saved: string[] = [];
  const replaced: (string | null)[] = [];
  try {
    const newProfile = profile_pict ? await saveImage('profile', profile_pict) : undefined;
    if (newProfile) saved.push(newProfile);
    const newSignature = signature_pict ? await saveImage('signature', signature_pict) : undefined;
    if (newSignature) saved.push(newSignature);

    await withTransaction(db, async (c) => {
      const cur = await one(c, `SELECT profile_pict, signature_pict FROM public.users_info_profile WHERE id = $1 FOR UPDATE`, [id]);
      if (!cur) throw new AppError(404, 'Member not found');
      const cols = { ...fields, ...(newProfile ? { profile_pict: newProfile } : {}), ...(newSignature ? { signature_pict: newSignature } : {}) };
      if (Object.keys(cols).some((k) => PROFILE_COLUMNS.includes(k))) {
        const u = buildUpdate('users_info_profile', id, cols, PROFILE_COLUMNS);
        await c.query(u.text, u.values);
      }
      await upsertAdditional(c, id, additional);
      if (newProfile) replaced.push(cur.profile_pict);
      if (newSignature) replaced.push(cur.signature_pict);
    });
    await Promise.all(replaced.map(deleteImage)); // old pictures are removed only after the change is saved
  } catch (e) {
    await Promise.all(saved.map(deleteImage));
    throw e;
  }
  return getMemberFull(db, id);
}

/** Uses the users_financial_summary view (savings, special deposit, share capital, outstanding loans). */
export async function memberSummary(db: Pool, usersId: string) {
  const s = await one(db, `SELECT * FROM public.users_financial_summary WHERE users_id = $1`, [usersId]);
  if (!s) throw new AppError(404, 'Member not found');
  return s;
}

/** Superadmin sets a new password for a member's login. */
export async function setMemberPassword(db: Pool, usersId: string, password: string) {
  const hash = await bcrypt.hash(password, 10);
  const r = await one(db, `UPDATE public.users_acct SET password_hash = $1 WHERE user_id = $2 RETURNING user_id`, [hash, usersId]);
  if (!r) throw new AppError(404, 'Member login not found');
  return { id: usersId, password_changed: true };
}
