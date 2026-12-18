import { one, rows, withTransaction } from '../config/db';
import { AppError } from '../utils/AppError';
import { buildUpdate, cents, genRef, paging } from '../utils/helpers';
import { Request } from 'express';
import { Pool } from 'pg';

export const listAccounts = (db: Pool) => rows(db, `SELECT * FROM public.chart_of_accounts ORDER BY account_code`);
export const createAccount = (db: Pool, d: any) =>
  one(db, `INSERT INTO public.chart_of_accounts (account_code,account_name,account_type,parent_account_id) VALUES ($1,$2,$3,$4) RETURNING *`, [d.account_code, d.account_name, d.account_type, d.parent_account_id ?? null]);
export async function updateAccount(db: Pool, id: string, data: any) {
  const u = buildUpdate('chart_of_accounts', id, data, ['account_code', 'account_name', 'account_type', 'parent_account_id', 'is_active'], false);
  const r = await one(db, u.text, u.values);
  if (!r) throw new AppError(404, 'Account not found');
  return r;
}

export async function createJournal(db: Pool, d: any, employeeId: string) {
  let debit = 0;
  let credit = 0;
  for (const l of d.lines) {
    // matches chk_journal_amounts: exactly one side > 0
    if ((l.debit > 0) === (l.credit > 0)) throw new AppError(400, 'Each line must have either a debit or a credit (not both, not neither)');
    debit += cents(l.debit);
    credit += cents(l.credit);
  }
  if (debit !== credit) throw new AppError(400, `Entry is not balanced (debit ${debit / 100} vs credit ${credit / 100})`);

  return withTransaction(db, async (c) => {
    const e = await one(
      c,
      `INSERT INTO public.journal_entries (reference_no,transaction_date,description,created_by)
       VALUES ($1,COALESCE($2::timestamptz, now()),$3,$4) RETURNING *`,
      [genRef('JE'), d.transaction_date ?? null, d.description ?? null, employeeId],
    );
    for (const l of d.lines) {
      await c.query(`INSERT INTO public.journal_entry_lines (journal_entry_id,account_id,debit,credit,description) VALUES ($1,$2,$3,$4,$5)`, [e.id, l.account_id, l.debit, l.credit, l.description ?? null]);
    }
    return e;
  });
}

export const listJournals = (db: Pool, q: Request['query']) => {
  const { limit, offset } = paging(q);
  return rows(db, `SELECT * FROM public.journal_entries WHERE ($1::text IS NULL OR status = $1) ORDER BY transaction_date DESC LIMIT $2 OFFSET $3`, [q.status ?? null, limit, offset]);
};

export async function getJournal(db: Pool, id: string) {
  const e = await one(db, `SELECT * FROM public.journal_entries WHERE id = $1`, [id]);
  if (!e) throw new AppError(404, 'Journal entry not found');
  const lines = await rows(
    db,
    `SELECT l.*, a.account_code, a.account_name FROM public.journal_entry_lines l JOIN public.chart_of_accounts a ON a.id = l.account_id WHERE l.journal_entry_id = $1`,
    [id],
  );
  return { ...e, lines };
}

async function transition(db: Pool, id: string, from: string, to: string) {
  const r = await one(db, `UPDATE public.journal_entries SET status=$1 WHERE id=$2 AND status=$3 RETURNING *`, [to, id, from]);
  if (!r) throw new AppError(409, `Entry must exist and be ${from}`);
  return r;
}
export const postJournal = (db: Pool, id: string) => transition(db, id, 'DRAFT', 'POSTED');
export const reverseJournal = (db: Pool, id: string) => transition(db, id, 'POSTED', 'REVERSED');

export const trialBalance = (db: Pool) =>
  rows(
    db,
    `SELECT a.account_code, a.account_name, a.account_type, COALESCE(SUM(l.debit),0) AS total_debit, COALESCE(SUM(l.credit),0) AS total_credit
       FROM public.chart_of_accounts a
       LEFT JOIN public.journal_entry_lines l ON l.account_id = a.id
       LEFT JOIN public.journal_entries e ON e.id = l.journal_entry_id AND e.status = 'POSTED'
      WHERE e.id IS NOT NULL OR l.id IS NULL
      GROUP BY a.id ORDER BY a.account_code`,
  );
