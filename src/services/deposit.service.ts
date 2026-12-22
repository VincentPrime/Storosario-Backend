import { Request } from 'express';
import { Pool, PoolClient } from 'pg';
import { Queryable, one, rows, withTransaction } from '../config/db';
import { AppError } from '../utils/AppError';
import { buildUpdate, genRef, paging } from '../utils/helpers';

const BAL = `COALESCE((SELECT SUM(dt.amount * dtt.balance_direction) FROM public.deposit_transactions dt
  JOIN public.deposit_transaction_types dtt ON dtt.id = dt.transaction_type_id
  WHERE dt.account_id = da.id AND dt.status = 'POSTED'), 0)`;

// ---- products & transaction types (per branch database)
export const listProducts = (db: Pool) => rows(db, `SELECT * FROM public.deposit_products ORDER BY sort_order, product_name`);

/** Account types the Deposit form may credit (with their limits). */
export const listDepositTypes = (db: Pool) =>
  rows(db, `SELECT id, product_code, product_name, min_deposit, max_deposit FROM public.deposit_products WHERE is_active AND deposit_enabled ORDER BY sort_order`);

const accountNumber = (acctNo?: string | null, suffix?: string | null) => (acctNo && suffix ? `${acctNo}-${suffix}` : genRef('DA'));
const fmt = (n: number) => n.toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const createProduct = (db: Pool, d: any) =>
  one(
    db,
    `INSERT INTO public.deposit_products (product_code,product_name,description,minimum_balance,interest_rate)
     VALUES ($1,$2,$3,COALESCE($4,0),COALESCE($5,0)) RETURNING *`,
    [d.product_code, d.product_name, d.description ?? null, d.minimum_balance ?? null, d.interest_rate ?? null],
  );
export async function updateProduct(db: Pool, id: string, data: any) {
  const u = buildUpdate('deposit_products', id, data, ['product_code', 'product_name', 'description', 'minimum_balance', 'interest_rate', 'is_active']);
  const r = await one(db, u.text, u.values);
  if (!r) throw new AppError(404, 'Product not found');
  return r;
}
export const listTypes = (db: Pool) => rows(db, `SELECT * FROM public.deposit_transaction_types ORDER BY transaction_name`);
export const createType = (db: Pool, d: any) =>
  one(
    db,
    `INSERT INTO public.deposit_transaction_types (transaction_code,transaction_name,description,balance_direction)
     VALUES ($1,$2,$3,$4) RETURNING *`,
    [d.transaction_code, d.transaction_name, d.description ?? null, d.balance_direction],
  );

// ---- accounts (live in the member's branch database)
export async function openAccount(db: Pool, d: { financial_info_id: string; product_id: string }) {
  const m = await one(
    db,
    `SELECT p.acct_no, dp.account_suffix,
            EXISTS (SELECT 1 FROM public.deposit_accounts da WHERE da.financial_info_id = fi.id AND da.product_id = dp.id AND da.status <> 'CLOSED') AS already
       FROM public.users_financial_info fi JOIN public.users_info_profile p ON p.id = fi.users_id, public.deposit_products dp
      WHERE fi.id = $1 AND dp.id = $2`,
    [d.financial_info_id, d.product_id],
  );
  if (!m) throw new AppError(404, 'Member or product not found');
  if (m.already) throw new AppError(409, 'This member already has an open account of that type');
  return one(db, `INSERT INTO public.deposit_accounts (financial_info_id,product_id,account_number) VALUES ($1,$2,$3) RETURNING *`, [
    d.financial_info_id,
    d.product_id,
    accountNumber(m.acct_no, m.account_suffix),
  ]);
}

export const listAccounts = (db: Pool, financialInfoId?: string) =>
  rows(
    db,
    `SELECT da.*, dp.product_code, dp.product_name, ${BAL} AS balance
       FROM public.deposit_accounts da JOIN public.deposit_products dp ON dp.id = da.product_id
      WHERE ($1::uuid IS NULL OR da.financial_info_id = $1) ORDER BY da.created_at DESC`,
    [financialInfoId ?? null],
  );

export async function getAccount(db: Pool, id: string) {
  const a = await one(
    db,
    `SELECT da.*, dp.product_code, dp.product_name, dp.minimum_balance, ${BAL} AS balance
       FROM public.deposit_accounts da JOIN public.deposit_products dp ON dp.id = da.product_id WHERE da.id = $1`,
    [id],
  );
  if (!a) throw new AppError(404, 'Deposit account not found');
  return a;
}

export async function setAccountStatus(db: Pool, id: string, status: string) {
  const r = await one(db, `UPDATE public.deposit_accounts SET status=$1, updated_at=now() WHERE id=$2 RETURNING *`, [status, id]);
  if (!r) throw new AppError(404, 'Deposit account not found');
  return r;
}

async function balanceOf(db: Queryable, accountId: string): Promise<number> {
  const r = await one(
    db,
    `SELECT COALESCE(SUM(dt.amount * dtt.balance_direction),0) AS b FROM public.deposit_transactions dt
       JOIN public.deposit_transaction_types dtt ON dtt.id = dt.transaction_type_id
      WHERE dt.account_id = $1 AND dt.status = 'POSTED'`,
    [accountId],
  );
  return Number(r.b);
}

// ---- transactions
export const listTransactions = (db: Pool, accountId: string, q: Request['query']) => {
  const { limit, offset } = paging(q);
  return rows(
    db,
    `SELECT dt.*, dtt.transaction_name, dtt.balance_direction FROM public.deposit_transactions dt
       JOIN public.deposit_transaction_types dtt ON dtt.id = dt.transaction_type_id
      WHERE dt.account_id = $1 ORDER BY dt.transaction_date DESC, (dt.related_transaction_id IS NOT NULL) DESC, dt.reference_no LIMIT $2 OFFSET $3`,
    [accountId, limit, offset],
  );
};

/**
 * Automatic transfer rule (stored on the account type: sweep_to_product_code + sweep_threshold).
 * After a deposit, if the account's ACCUMULATED balance has reached the threshold, every full threshold is moved to the
 * target account, and the remainder stays. Special Deposit -> Share Capital, every 1,000:
 *   balance 0 + deposit 1,500 -> 1,000 moves, 500 stays   |   500 + 2,000 = 2,500 -> 2,000 moves, 500 stays   |   800 -> nothing moves
 * Recorded as two linked transactions (Transfer Out on the source, Transfer In on the target), so both histories show it.
 * Must run inside the deposit's database transaction, after the deposit row exists.
 */
async function sweep(c: PoolClient, a: { account: any; product: any; parentId: string; employeeId: string; processedAt: string }) {
  const { account, product } = a;
  if (!product.sweep_to_product_code || !product.sweep_threshold) return null;
  const unit = Math.round(Number(product.sweep_threshold) * 100);
  const units = Math.floor(Math.round((await balanceOf(c, account.id)) * 100) / unit);
  if (units < 1) return null;
  const amount = (units * unit) / 100;

  const target = await one(c, `SELECT id, product_name, account_suffix FROM public.deposit_products WHERE product_code = $1 AND is_active`, [product.sweep_to_product_code]);
  if (!target) return { skipped: 'The target account type is not available' };
  let dest = await one(c, `SELECT * FROM public.deposit_accounts WHERE financial_info_id = $1 AND product_id = $2 AND status <> 'CLOSED' ORDER BY created_at LIMIT 1 FOR UPDATE`, [account.financial_info_id, target.id]);
  if (!dest) {
    const m = await one(c, `SELECT p.acct_no FROM public.users_financial_info fi JOIN public.users_info_profile p ON p.id = fi.users_id WHERE fi.id = $1`, [account.financial_info_id]);
    dest = await one(c, `INSERT INTO public.deposit_accounts (financial_info_id,product_id,account_number) VALUES ($1,$2,$3) RETURNING *`, [account.financial_info_id, target.id, accountNumber(m?.acct_no, target.account_suffix)]);
  }
  if (dest.status !== 'ACTIVE') return { skipped: `${target.product_name} account is ${dest.status}, so the transfer will happen on a later deposit` };

  const types = await rows(c, `SELECT id, transaction_code FROM public.deposit_transaction_types WHERE transaction_code IN ('TRANSFER_OUT','TRANSFER_IN')`);
  const out = types.find((t) => t.transaction_code === 'TRANSFER_OUT');
  const inn = types.find((t) => t.transaction_code === 'TRANSFER_IN');
  if (!out || !inn) throw new AppError(500, 'Transfer transaction types are missing (run the database migrations)');

  const base = genRef('TRF');
  const insert = (accountId: string, typeId: string, ref: string, note: string) =>
    c.query(
      `INSERT INTO public.deposit_transactions (account_id,transaction_type_id,reference_no,amount,processed_by,processed_branch_code,status,description,related_transaction_id)
       VALUES ($1,$2,$3,$4,$5,$6,'POSTED',$7,$8)`,
      [accountId, typeId, ref, amount, a.employeeId, a.processedAt, note, a.parentId],
    );
  await insert(account.id, out.id, `${base}-OUT`, `Automatic transfer to ${target.product_name} (${product.product_name} reached ${fmt(unit / 100)})`);
  await insert(dest.id, inn.id, `${base}-IN`, `Automatic transfer from ${product.product_name} (reached ${fmt(unit / 100)})`);
  return { amount, to_account: { id: dest.id, account_number: dest.account_number, product_name: target.product_name } };
}

/** processedAt = code of the branch where the staff member physically processed it (may differ from the account's branch). */
export async function postTransaction(db: Pool, d: any, employeeId: string, processedAt: string) {
  return withTransaction(db, async (c) => {
    const acc = await one(
      c,
      `SELECT da.*, dp.minimum_balance, dp.product_code, dp.product_name, dp.sweep_to_product_code, dp.sweep_threshold
         FROM public.deposit_accounts da JOIN public.deposit_products dp ON dp.id = da.product_id
        WHERE da.id = $1 FOR UPDATE OF da`,
      [d.account_id],
    );
    if (!acc) throw new AppError(404, 'Deposit account not found');
    if (acc.status !== 'ACTIVE') throw new AppError(409, `Account is ${acc.status}`);
    const type = await one(c, `SELECT * FROM public.deposit_transaction_types WHERE id = $1`, [d.transaction_type_id]);
    if (!type || !type.is_active) throw new AppError(400, 'Invalid or inactive transaction type');
    if (type.balance_direction === -1) {
      const bal = await balanceOf(c, acc.id);
      if (bal - d.amount < Number(acc.minimum_balance)) throw new AppError(409, 'Insufficient balance (minimum balance rule)');
    }
    const tx = await one(
      c,
      `INSERT INTO public.deposit_transactions (account_id,transaction_type_id,reference_no,amount,processed_by,processed_branch_code,status,description)
       VALUES ($1,$2,$3,$4,$5,$6,'POSTED',$7) RETURNING *`,
      [acc.id, type.id, genRef('DT'), d.amount, employeeId, processedAt, d.description ?? null],
    );
    // a deposit into an account with an automatic-transfer rule (Special Deposit) triggers it here too
    const sw = type.balance_direction === 1 ? await sweep(c, { account: acc, product: acc, parentId: tx.id, employeeId, processedAt }) : null;
    return { ...tx, transfer: sw && 'amount' in sw ? sw : null, transfer_skipped: sw && 'skipped' in sw ? sw.skipped : undefined };
  });
}

/** Reverses a transaction. A deposit that caused an automatic transfer is reversed together with its transfer legs. */
export async function reverseTransaction(db: Pool, id: string) {
  return withTransaction(db, async (c) => {
    const t = await one(c, `SELECT * FROM public.deposit_transactions WHERE id = $1 FOR UPDATE`, [id]);
    if (!t) throw new AppError(404, 'Transaction not found');
    if (t.related_transaction_id) throw new AppError(409, 'This is an automatic transfer. Reverse the original deposit instead; its transfer is reversed with it.');
    if (t.status !== 'POSTED') throw new AppError(409, 'Only POSTED transactions can be reversed');
    const reversed = await rows(c, `UPDATE public.deposit_transactions SET status = 'REVERSED' WHERE (id = $1 OR related_transaction_id = $1) AND status = 'POSTED' RETURNING account_id`, [id]);
    for (const accountId of new Set(reversed.map((r) => r.account_id as string))) {
      if ((await balanceOf(c, accountId)) < 0) throw new AppError(409, 'Reversal would make an account balance negative');
    }
    return one(c, `SELECT * FROM public.deposit_transactions WHERE id = $1`, [id]);
  });
}

/**
 * Cash deposit into a member's account of the chosen type (e.g. Savings).
 * The amount must be inside the type's min/max (default PHP 20 to 100,000). The member's account of that
 * type is used (and created if it is somehow missing). processedAt = branch where the staff member is working.
 */
export async function depositToMember(db: Pool, d: { financial_info_id: string; deposit_type: string; amount: number; reference_no: string }, employeeId: string, processedAt: string) {
  const amount = Math.round(d.amount * 100) / 100;
  if (Math.abs(amount - d.amount) > 1e-9) throw new AppError(400, 'Amount can have at most 2 decimal places');

  return withTransaction(db, async (c) => {
    const m = await one(
      c,
      `SELECT fi.id, p.firstname, p.lastname, p.acct_no FROM public.users_financial_info fi
         JOIN public.users_info_profile p ON p.id = fi.users_id WHERE fi.id = $1 FOR UPDATE OF fi`,
      [d.financial_info_id],
    );
    if (!m) throw new AppError(404, 'Member not found');

    // The reference no. is typed by the cashier (e.g. from the deposit slip) and must be unique.
    const ref = d.reference_no.trim();
    if (await one(c, `SELECT 1 AS x FROM public.deposit_transactions WHERE lower(reference_no) = lower($1)`, [ref])) throw new AppError(409, `Reference no. "${ref}" has already been used`);

    const product = await one(c, `SELECT * FROM public.deposit_products WHERE product_code = $1 AND is_active AND deposit_enabled`, [d.deposit_type]);
    if (!product) throw new AppError(400, 'That deposit type is not available');
    const min = Number(product.min_deposit ?? 20);
    const max = Number(product.max_deposit ?? 100000);
    if (amount < min || amount > max) throw new AppError(400, `Amount must be between ₱${fmt(min)} and ₱${fmt(max)}`);

    let acc = await one(c, `SELECT * FROM public.deposit_accounts WHERE financial_info_id = $1 AND product_id = $2 AND status <> 'CLOSED' ORDER BY created_at LIMIT 1 FOR UPDATE`, [m.id, product.id]);
    if (!acc) {
      acc = await one(c, `INSERT INTO public.deposit_accounts (financial_info_id,product_id,account_number) VALUES ($1,$2,$3) RETURNING *`, [m.id, product.id, accountNumber(m.acct_no, product.account_suffix)]);
    }
    if (acc.status !== 'ACTIVE') throw new AppError(409, `This ${product.product_name} account is ${acc.status}`);

    const type = await one(c, `SELECT id FROM public.deposit_transaction_types WHERE is_active AND balance_direction = 1 ORDER BY (transaction_code = 'DEPOSIT') DESC, transaction_code LIMIT 1`);
    if (!type) throw new AppError(500, 'No deposit transaction type is set up (run the database migrations)');

    const t = await one(
      c,
      `INSERT INTO public.deposit_transactions (account_id,transaction_type_id,reference_no,amount,processed_by,processed_branch_code,status,description)
       VALUES ($1,$2,$3,$4,$5,$6,'POSTED',$7) RETURNING *`,
      [acc.id, type.id, ref, amount, employeeId, processedAt, `Cash deposit to ${product.product_name}`],
    );
    const sw = await sweep(c, { account: acc, product, parentId: t.id, employeeId, processedAt });
    return {
      transaction: t,
      account: { id: acc.id, account_number: acc.account_number, product_code: product.product_code, product_name: product.product_name },
      balance: await balanceOf(c, acc.id), // after any automatic transfer
      transfer: sw && 'amount' in sw ? sw : null,
      transfer_skipped: sw && 'skipped' in sw ? sw.skipped : undefined,
      member: { firstname: m.firstname, lastname: m.lastname, acct_no: m.acct_no },
    };
  });
}

/**
 * Cash withdrawal from a member's account. Only types flagged withdraw_enabled (Savings Deposit) are allowed.
 * Refused if the balance (minus the product's minimum balance) cannot cover the amount.
 */
export async function withdrawFromMember(db: Pool, d: { financial_info_id: string; amount: number; reference_no: string; withdraw_type?: string }, employeeId: string, processedAt: string) {
  const amount = Math.round(d.amount * 100) / 100;
  if (Math.abs(amount - d.amount) > 1e-9) throw new AppError(400, 'Amount can have at most 2 decimal places');

  return withTransaction(db, async (c) => {
    const m = await one(
      c,
      `SELECT fi.id, p.firstname, p.lastname, p.acct_no FROM public.users_financial_info fi
         JOIN public.users_info_profile p ON p.id = fi.users_id WHERE fi.id = $1 FOR UPDATE OF fi`,
      [d.financial_info_id],
    );
    if (!m) throw new AppError(404, 'Member not found');

    const ref = d.reference_no.trim();
    if (await one(c, `SELECT 1 AS x FROM public.deposit_transactions WHERE lower(reference_no) = lower($1)`, [ref])) throw new AppError(409, `Reference no. "${ref}" has already been used`);

    const product = await one(c, `SELECT * FROM public.deposit_products WHERE product_code = $1 AND is_active AND withdraw_enabled`, [d.withdraw_type ?? 'REG-SAV']);
    if (!product) throw new AppError(400, 'Only Savings Deposit can be withdrawn');

    const acc = await one(c, `SELECT * FROM public.deposit_accounts WHERE financial_info_id = $1 AND product_id = $2 AND status <> 'CLOSED' ORDER BY created_at LIMIT 1 FOR UPDATE`, [m.id, product.id]);
    if (!acc) throw new AppError(404, `This member has no ${product.product_name} account`);
    if (acc.status !== 'ACTIVE') throw new AppError(409, `This ${product.product_name} account is ${acc.status}`);

    const type = await one(c, `SELECT id FROM public.deposit_transaction_types WHERE is_active AND balance_direction = -1 ORDER BY (transaction_code = 'WITHDRAWAL') DESC, transaction_code LIMIT 1`);
    if (!type) throw new AppError(500, 'No withdrawal transaction type is set up (run the database migrations)');

    const available = (await balanceOf(c, acc.id)) - Number(product.minimum_balance);
    if (amount > available) throw new AppError(409, `Insufficient balance. Available to withdraw: ₱${fmt(Math.max(0, available))}`);

    const t = await one(
      c,
      `INSERT INTO public.deposit_transactions (account_id,transaction_type_id,reference_no,amount,processed_by,processed_branch_code,status,description)
       VALUES ($1,$2,$3,$4,$5,$6,'POSTED',$7) RETURNING *`,
      [acc.id, type.id, ref, amount, employeeId, processedAt, `Cash withdrawal from ${product.product_name}`],
    );
    return {
      transaction: t,
      account: { id: acc.id, account_number: acc.account_number, product_code: product.product_code, product_name: product.product_name },
      balance: await balanceOf(c, acc.id),
      member: { firstname: m.firstname, lastname: m.lastname, acct_no: m.acct_no },
    };
  });
}

/**
 * Credits a disbursed loan's principal into the member's Savings Deposit account, so they can withdraw
 * it from there - the member never "has" the money anywhere else. Takes the transaction CLIENT of an
 * already-open transaction (loan.service.ts's disburseLoan), so a failure here rolls back the whole
 * disbursement instead of leaving a loan marked DISBURSED with nothing ever credited.
 */
export async function creditLoanDisbursement(c: PoolClient, d: { financial_info_id: string; amount: number; loan_reference: string }, employeeId: string, processedAt: string) {
  return creditDepositByProductCode(c, { financial_info_id: d.financial_info_id, product_code: 'REG-SAV', amount: d.amount, ref_prefix: 'LNDISB', description: `Loan proceeds - ${d.loan_reference}` }, employeeId, processedAt);
}

/**
 * Automatically credits a member's deposit account for some product (Savings, Share Capital, Special
 * Deposit, or any other deposit-enabled product), opening the account if the member doesn't have one
 * yet - the same pattern loan disbursement already used, just generalized to any product and reference
 * prefix/description, for system-generated credits that have no cashier-typed deposit slip reference
 * (so, unlike depositToMember(), there is no reference-no uniqueness check or min/max deposit amount
 * check here - those only make sense for a teller keying in a real deposit slip).
 */
export async function creditDepositByProductCode(
  c: PoolClient,
  d: { financial_info_id: string; product_code: string; amount: number; ref_prefix: string; description: string },
  employeeId: string,
  processedAt: string,
) {
  const m = await one(
    c,
    `SELECT fi.id, p.acct_no FROM public.users_financial_info fi JOIN public.users_info_profile p ON p.id = fi.users_id WHERE fi.id = $1 FOR UPDATE OF fi`,
    [d.financial_info_id],
  );
  if (!m) throw new AppError(404, 'Member not found');

  const product = await one(c, `SELECT * FROM public.deposit_products WHERE product_code = $1 AND is_active AND deposit_enabled`, [d.product_code]);
  if (!product) throw new AppError(400, 'That deposit type is not available');

  let acc = await one(c, `SELECT * FROM public.deposit_accounts WHERE financial_info_id = $1 AND product_id = $2 AND status <> 'CLOSED' ORDER BY created_at LIMIT 1 FOR UPDATE`, [m.id, product.id]);
  if (!acc) acc = await one(c, `INSERT INTO public.deposit_accounts (financial_info_id,product_id,account_number) VALUES ($1,$2,$3) RETURNING *`, [m.id, product.id, accountNumber(m.acct_no, product.account_suffix)]);
  if (acc.status !== 'ACTIVE') throw new AppError(409, `The member's ${product.product_name} account is ${acc.status}; this cannot be credited until it is active again.`);

  const type = await one(c, `SELECT id FROM public.deposit_transaction_types WHERE is_active AND balance_direction = 1 ORDER BY (transaction_code = 'DEPOSIT') DESC, transaction_code LIMIT 1`);
  if (!type) throw new AppError(500, 'No deposit transaction type is set up (run the database migrations)');

  const t = await one(
    c,
    `INSERT INTO public.deposit_transactions (account_id,transaction_type_id,reference_no,amount,processed_by,processed_branch_code,status,description)
     VALUES ($1,$2,$3,$4,$5,$6,'POSTED',$7) RETURNING *`,
    [acc.id, type.id, genRef(d.ref_prefix), d.amount, employeeId, processedAt, d.description],
  );
  return { transaction: t, account: { id: acc.id, account_number: acc.account_number, product_code: product.product_code, product_name: product.product_name }, balance: await balanceOf(c, acc.id) };
}

/**
 * System-initiated debit of a member's deposit account for some product - the counterpart to
 * creditDepositByProductCode(), used the same way (no reference-no uniqueness check, no min/max rule,
 * since there's no teller-typed deposit slip here). Unlike a normal withdrawal, this bypasses
 * withdraw_enabled entirely - it's not something a teller initiated, so that flag (which only governs the
 * teller-facing withdrawal screen) doesn't apply. Returns null if the member has no such account yet, or
 * it has nothing in it - there's simply nothing to debit, which is a normal, silent no-op here.
 */
export async function debitDepositByProductCode(
  c: PoolClient,
  d: { financial_info_id: string; product_code: string; amount: number; ref_prefix: string; description: string },
  employeeId: string,
  processedAt: string,
) {
  const product = await one(c, `SELECT * FROM public.deposit_products WHERE product_code = $1 AND is_active`, [d.product_code]);
  if (!product) return null;
  const acc = await one(c, `SELECT * FROM public.deposit_accounts WHERE financial_info_id = $1 AND product_id = $2 AND status = 'ACTIVE' ORDER BY created_at LIMIT 1 FOR UPDATE`, [d.financial_info_id, product.id]);
  if (!acc) return null;
  const bal = await balanceOf(c, acc.id);
  if (bal <= 0 || d.amount <= 0) return null;

  const type = await one(c, `SELECT id FROM public.deposit_transaction_types WHERE is_active AND balance_direction = -1 ORDER BY (transaction_code = 'WITHDRAWAL') DESC, transaction_code LIMIT 1`);
  if (!type) throw new AppError(500, 'No withdrawal transaction type is set up (run the database migrations)');

  const amount = Math.min(bal, d.amount);
  const t = await one(
    c,
    `INSERT INTO public.deposit_transactions (account_id,transaction_type_id,reference_no,amount,processed_by,processed_branch_code,status,description)
     VALUES ($1,$2,$3,$4,$5,$6,'POSTED',$7) RETURNING *`,
    [acc.id, type.id, genRef(d.ref_prefix), amount, employeeId, processedAt, d.description],
  );
  return { transaction: t, account: { id: acc.id, account_number: acc.account_number, product_code: product.product_code, product_name: product.product_name }, balance: await balanceOf(c, acc.id) };
}

/** One call for the cash member page: profile, balances, and the deposit + withdrawal history of ALL the member's accounts. */
export async function memberOverview(db: Pool, financialInfoId: string, q: Request['query']) {
  const { limit, offset } = paging(q);
  const member = await one(
    db,
    `SELECT p.*, fi.id AS financial_info_id, a.username, a.email
       FROM public.users_financial_info fi JOIN public.users_info_profile p ON p.id = fi.users_id
       LEFT JOIN public.users_acct a ON a.user_id = p.id WHERE fi.id = $1`,
    [financialInfoId],
  );
  if (!member) throw new AppError(404, 'Member not found');
  const summary = await one(db, `SELECT * FROM public.users_financial_summary WHERE financial_info_id = $1`, [financialInfoId]);
  const transactions = await memberTransactions(db, financialInfoId, q);
  // so the cash desk can offer "Print passbook" per loan without switching over to the Loans module
  const loans = await rows(
    db,
    `SELECT l.id, l.loan_reference, l.term_months, l.status, l.outstanding_principal, lp.product_name
       FROM public.loans l JOIN public.loan_products lp ON lp.id = l.loan_product_id
      WHERE l.financial_info_id = $1 ORDER BY l.created_at DESC`,
    [financialInfoId],
  );
  return { member, summary, transactions, loans };
}

/**
 * The member's full ledger: every deposit, withdrawal, loan payment, AND loan collection (Service Fee /
 * CISP / PARAMOUNT, taken out at release) across all of their accounts and loans, newest first - one
 * combined history instead of having to check deposits and loans separately. A loan collection is shown
 * here for a full transaction history, but it is NOT a deposit/withdrawal: it never touched (and isn't
 * counted in) any deposit product's balance. type = deposit | withdrawal | loan_payment | loan_collection |
 * (all, when omitted).
 */
export function memberTransactions(db: Pool, financialInfoId: string, q: Request['query']) {
  const { limit, offset } = paging(q);
  const kind = ['deposit', 'withdrawal', 'loan_payment', 'loan_collection', 'loan_transfer'].includes(String(q.type)) ? String(q.type) : null;
  return rows(
    db,
    `SELECT * FROM (
       SELECT dt.id, dt.reference_no, dt.amount, dt.status, dt.transaction_date, dt.processed_branch_code, dt.description,
              dtt.transaction_name, dtt.balance_direction, dp.product_name, da.account_number,
              CASE WHEN dtt.balance_direction = 1 THEN 'deposit' ELSE 'withdrawal' END AS kind
         FROM public.deposit_transactions dt
         JOIN public.deposit_accounts da ON da.id = dt.account_id
         JOIN public.deposit_products dp ON dp.id = da.product_id
         JOIN public.deposit_transaction_types dtt ON dtt.id = dt.transaction_type_id
        WHERE da.financial_info_id = $1

        UNION ALL

       SELECT lp.id, lp.payment_reference AS reference_no, lp.amount_paid AS amount, lp.status, lp.payment_date AS transaction_date, lp.processed_branch_code,
              NULL AS description, 'Loan Payment' AS transaction_name, -1 AS balance_direction,
              ('Loan ' || l.loan_reference) AS product_name, NULL AS account_number,
              'loan_payment' AS kind
         FROM public.loan_payments lp
         JOIN public.loans l ON l.id = lp.loan_id
        WHERE l.financial_info_id = $1

        UNION ALL

       SELECT ce.id, ('Loan ' || l.loan_reference) AS reference_no, ce.amount, 'POSTED' AS status, ce.collected_at AS transaction_date, NULL AS processed_branch_code,
              NULL AS description,
              (CASE ce.collection_type WHEN 'SERVICE_FEE' THEN 'Service Fee' WHEN 'CISP' THEN 'Loan Insurance (CISP)' ELSE 'Loan Insurance (PARAMOUNT)' END) AS transaction_name,
              -1 AS balance_direction,
              ('Loan ' || l.loan_reference) AS product_name, NULL AS account_number,
              'loan_collection' AS kind
         FROM public.loan_collection_entries ce
         JOIN public.loans l ON l.id = ce.loan_id
        WHERE ce.financial_info_id = $1

        UNION ALL

       -- Loan Payoff Using Another Loan: one neutral ledger line per transfer - no deposit/withdrawal of
       -- the member's own money, just a balance moved from one of their loans to the other.
       SELECT bt.id, (fl.loan_reference || ' -> ' || tl.loan_reference) AS reference_no, bt.amount, 'POSTED' AS status,
              bt.created_at AS transaction_date, bt.processed_branch_code, NULL AS description,
              'Loan Balance Transfer' AS transaction_name, 0 AS balance_direction,
              ('From ' || fl.loan_reference || ' to ' || tl.loan_reference) AS product_name, NULL AS account_number,
              'loan_transfer' AS kind
         FROM public.loan_balance_transfers bt
         JOIN public.loans fl ON fl.id = bt.from_loan_id
         JOIN public.loans tl ON tl.id = bt.to_loan_id
        WHERE bt.financial_info_id = $1
     ) t
     WHERE ($4::text IS NULL OR t.kind = $4)
     ORDER BY t.transaction_date DESC, t.reference_no DESC LIMIT $2 OFFSET $3`,
    [financialInfoId, limit, offset, kind],
  );
}
