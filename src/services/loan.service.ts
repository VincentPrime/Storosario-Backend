import { Request } from 'express';
import { Pool, PoolClient } from 'pg';
import { fanOut, one, rows, withTransaction } from '../config/db';
import { AppError } from '../utils/AppError';
import { ageFromBirthday, buildUpdate, cents, genRef, paging, round2, today } from '../utils/helpers';
import { buildSchedule, diminishingMonthlyCents } from '../utils/loanCalc';
import { previewPayments } from '../utils/loanPreview';
import { creditDepositByProductCode, creditLoanDisbursement, debitDepositByProductCode } from './deposit.service';
import { ensureShadowProfile, findActiveGM } from './directory.service';

const GM_THRESHOLD = 50000;

const DEFAULT_TERMS = [6, 12, 18, 24, 36, 48];

/** Amount / term rules of a loan product (shared by the preview and the application). */
function assertApplicable(p: any, amount: number, term: number) {
  if (!p || !p.is_active) throw new AppError(400, 'Loan product not found or inactive');
  const terms: number[] = p.allowed_terms?.length ? p.allowed_terms : DEFAULT_TERMS;
  if (!terms.includes(term)) throw new AppError(400, `Term must be one of ${terms.join(', ')} months`);
  if (amount < Number(p.minimum_amount)) throw new AppError(400, `Minimum amount is ${p.minimum_amount}`);
  if (p.maximum_amount !== null && amount > Number(p.maximum_amount)) throw new AppError(400, `Maximum amount is ${p.maximum_amount}`);
  if (p.maximum_term_months !== null && term > p.maximum_term_months) throw new AppError(400, `Maximum term is ${p.maximum_term_months} months`);
}

/**
 * A member can hold more than one active loan at a time, but never two of the SAME loan product
 * (type) at once - e.g. a second Regular Loan can't be filed while an existing one is still unresolved
 * or unfinished, but a Character Loan can be filed alongside it. "Unfinished" covers an application
 * still being decided on (UNDER_REVIEW/PENDING_GM_APPROVAL - no need to let two of the same type race
 * through review at once) and a loan that hasn't been paid off yet (anything other than COMPLETED or
 * CANCELLED - DEFAULTED still counts as outstanding, not "fully paid").
 */
async function assertNoSameTypeLoan(c: PoolClient, financialInfoId: string, loanProductId: string, productName: string) {
  const existingApp = await one(
    c,
    `SELECT id FROM public.loan_applications WHERE financial_info_id = $1 AND loan_product_id = $2 AND status IN ('UNDER_REVIEW','PENDING_GM_APPROVAL') LIMIT 1`,
    [financialInfoId, loanProductId],
  );
  if (existingApp) throw new AppError(409, `This member already has a ${productName} application awaiting a decision`);
  const existingLoan = await one(
    c,
    `SELECT id FROM public.loans WHERE financial_info_id = $1 AND loan_product_id = $2 AND status NOT IN ('COMPLETED','CANCELLED') LIMIT 1`,
    [financialInfoId, loanProductId],
  );
  if (existingLoan) throw new AppError(409, `This member already has an active ${productName} - it must be fully paid before another ${productName} can be applied for`);
}

export interface Deductions {
  age: number | null;
  retention_rate_pct: number;
  retention_amount: number;
  insurance_provider: 'CISP' | 'PARAMOUNT' | null;
  insurance_rate_pct: number | null;
  insurance_amount: number;
  service_fee_rate_pct: number | null;
  service_fee_amount: number;
  savings_deposit_rate_pct: number;
  savings_deposit_amount: number;
  life_insurance_amount: number;
  /** requested/principal amount minus every deduction above - what actually lands in the member's
   *  Savings at release (Retention is credited separately to Special Deposit; Savings Deposit is credited
   *  separately to the member's own Savings Deposit account; Insurance, Service Fee and Life Insurance are
   *  simply collected/recorded, never deposited anywhere). */
  net_proceeds: number;
}

/**
 * Fixed Retention (always 2% of the amount - only the resulting peso amount can be overridden, never the
 * rate), Loan Insurance (CISP for a member 64 or under, PARAMOUNT for 65-69, none at all from 70 on -
 * looked up from the member's birthday on file), Service Fee (by term alone), Savings Deposit (always 1%
 * of the amount, never editable), and Savings3/Life Insurance (a flat ₱1,000 by default, but the Loan
 * Releaser may override it, including down to ₱0, before release) - every deduction a loan carries,
 * computed the same way whether this is just a preview or a real application.
 */
async function computeDeductions(
  c: Pool | PoolClient,
  financialInfoId: string,
  amount: number,
  term: number,
  retentionOverride?: number | null,
  lifeInsuranceOverride?: number | null,
): Promise<Deductions> {
  const member = await one(
    c,
    `SELECT p.birthday FROM public.users_financial_info fi JOIN public.users_info_profile p ON p.id = fi.users_id WHERE fi.id = $1`,
    [financialInfoId],
  );
  const age = ageFromBirthday(member?.birthday);

  const retention_rate_pct = 2;
  const retention_amount = retentionOverride != null ? round2(Number(retentionOverride)) : round2((amount * retention_rate_pct) / 100);

  const insurance_provider: 'CISP' | 'PARAMOUNT' | null = age == null ? null : age <= 64 ? 'CISP' : age <= 69 ? 'PARAMOUNT' : null;
  let insurance_rate_pct: number | null = null;
  let insurance_amount = 0;
  if (insurance_provider) {
    const rate = await one(c, `SELECT rate_pct FROM public.loan_deduction_rates WHERE deduction_type = $1 AND term_months = $2`, [insurance_provider, term]);
    if (rate) {
      insurance_rate_pct = Number(rate.rate_pct);
      insurance_amount = round2((amount * insurance_rate_pct) / 100);
    }
  }

  const feeRate = await one(c, `SELECT rate_pct FROM public.loan_deduction_rates WHERE deduction_type = 'SERVICE_FEE' AND term_months = $1`, [term]);
  const service_fee_rate_pct = feeRate ? Number(feeRate.rate_pct) : null;
  const service_fee_amount = feeRate ? round2((amount * service_fee_rate_pct!) / 100) : 0;

  const savings_deposit_rate_pct = 1;
  const savings_deposit_amount = round2((amount * savings_deposit_rate_pct) / 100);

  const life_insurance_amount = lifeInsuranceOverride != null ? round2(Number(lifeInsuranceOverride)) : 1000;

  const net_proceeds = round2(amount - retention_amount - insurance_amount - service_fee_amount - savings_deposit_amount - life_insurance_amount);
  return {
    age,
    retention_rate_pct,
    retention_amount,
    insurance_provider,
    insurance_rate_pct,
    insurance_amount,
    service_fee_rate_pct,
    service_fee_amount,
    savings_deposit_rate_pct,
    savings_deposit_amount,
    life_insurance_amount,
    net_proceeds,
  };
}

/** What the member would pay, for monthly, semi-monthly and weekly payments, plus the Retention/Insurance/
 *  Service Fee deductions and net proceeds they'd actually receive. Nothing is saved. */
export async function previewLoan(db: Pool, d: { loan_product_id: string; amount: number; term: number; financial_info_id: string }) {
  const p = await one(db, `SELECT * FROM public.loan_products WHERE id = $1`, [d.loan_product_id]);
  assertApplicable(p, d.amount, d.term);
  const deductions = await computeDeductions(db, d.financial_info_id, d.amount, d.term);
  const netDeductions = deductions.retention_amount + deductions.insurance_amount + deductions.service_fee_amount + deductions.savings_deposit_amount + deductions.life_insurance_amount;
  return {
    product: { id: p.id, product_name: p.product_name, interest_rate: Number(p.interest_rate) },
    amount: d.amount,
    term: d.term,
    deductions,
    rows: previewPayments(d.amount, Number(p.interest_rate), d.term, today(), netDeductions),
  };
}

// ---- products & interest methods
export const listProducts = (db: Pool) =>
  rows(db, `SELECT lp.*, m.method_code, m.method_name FROM public.loan_products lp
          JOIN public.loan_interest_methods m ON m.id = lp.interest_method_id ORDER BY lp.product_name`);
export const createProduct = (db: Pool, d: any) =>
  one(
    db,
    `INSERT INTO public.loan_products (product_code,product_name,interest_method_id,interest_rate,minimum_amount,maximum_amount,maximum_term_months,allowed_terms)
     VALUES ($1,$2,$3,$4,COALESCE($5,0),$6,$7,COALESCE($8::int[], ARRAY[6,12,18,24,36,48])) RETURNING *`,
    [d.product_code, d.product_name, d.interest_method_id, d.interest_rate, d.minimum_amount ?? null, d.maximum_amount ?? null, d.maximum_term_months ?? null, d.allowed_terms ?? null],
  );
export async function updateProduct(db: Pool, id: string, data: any) {
  const u = buildUpdate('loan_products', id, data, ['product_code', 'product_name', 'interest_method_id', 'interest_rate', 'minimum_amount', 'maximum_amount', 'maximum_term_months', 'allowed_terms', 'is_active']);
  const r = await one(db, u.text, u.values);
  if (!r) throw new AppError(404, 'Loan product not found');
  return r;
}

/** "Delete" a loan product = deactivate it (existing loans keep pointing at it). */
export const deactivateProduct = (db: Pool, id: string) => updateProduct(db, id, { is_active: false });
export const listMethods = (db: Pool) => rows(db, `SELECT * FROM public.loan_interest_methods ORDER BY method_name`);
export const createMethod = (db: Pool, d: any) =>
  one(db, `INSERT INTO public.loan_interest_methods (method_code,method_name,description) VALUES ($1,$2,$3) RETURNING *`, [d.method_code, d.method_name, d.description ?? null]);

/**
 * Who the "Approved By" fields resolve to for whoever is filing right now (and, separately, whether
 * this amount even needs the 3rd one). Shared by the application form (so it can show them before the
 * application exists) and createApplication (so the application stores the same thing).
 *  - Approved By 1: the filer, UNLESS the filer is a loans supervisor, in which case they may name
 *    someone else here instead (another active Loans account).
 *  - Approved By 2: the Loans Account Supervisor who will personally review and decide on the
 *    application. There is no automatic assignment any more - whichever Supervisor actually clicks
 *    Approve/Reject is who gets recorded, at that moment (see actOnApplication). Before that happens
 *    this is unknown, so it is left null/pending here.
 *  - Approved By 3: the General Manager, only when the amount is >= PHP 50,000.
 */
async function resolveApprovers(c: Pool | PoolClient, employeeId: string, amount: number, chosenApprovedBy1?: string) {
  const filer = await one(c, `SELECT s.loan_level FROM public.emp_sys_acct s WHERE s.employee_profile_id = $1`, [employeeId]);
  const isSupervisor = filer?.loan_level === 'supervisor';

  let approvedBy1Id = employeeId;
  if (isSupervisor && chosenApprovedBy1 && chosenApprovedBy1 !== employeeId) {
    const other = await one(
      c,
      `SELECT 1 AS x FROM public.emp_sys_acct s JOIN public.employee_profiles e ON e.id = s.employee_profile_id
        WHERE s.employee_profile_id = $1 AND s.role = 'loans' AND e.archived_at IS NULL`,
      [chosenApprovedBy1],
    );
    if (!other) throw new AppError(400, 'Approved By (1) must be an active Loans account');
    approvedBy1Id = chosenApprovedBy1;
  }

  const gmRequired = amount >= GM_THRESHOLD;
  let gm: { id: string; name: string; branch_code: string } | null = null;
  if (gmRequired) gm = await findActiveGM();

  return { approvedBy1Id, gmRequired, gm };
}

/** What the "Approved By" section of the application form should show, before the application is even filed. */
export async function approvalContext(db: Pool, employeeId: string, amount: number) {
  const { approvedBy1Id, gmRequired, gm } = await resolveApprovers(db, employeeId, amount);
  const names = await rows(db, `SELECT id, firstname, lastname, middlename FROM public.employee_profiles WHERE id = $1`, [approvedBy1Id]);
  const nameOf = (id: string) => {
    const n = names.find((x) => x.id === id);
    return n ? [n.firstname, n.middlename, n.lastname].filter(Boolean).join(' ') : null;
  };
  const isSupervisor = (await one(db, `SELECT s.loan_level FROM public.emp_sys_acct s WHERE s.employee_profile_id = $1`, [employeeId]))?.loan_level === 'supervisor';

  let approvedBy1Options: { id: string; name: string }[] | undefined;
  if (isSupervisor) {
    approvedBy1Options = await rows(
      db,
      `SELECT e.id, e.firstname, e.lastname, e.middlename FROM public.employee_profiles e JOIN public.emp_sys_acct s ON s.employee_profile_id = e.id
        WHERE s.role = 'loans' AND e.archived_at IS NULL ORDER BY e.lastname, e.firstname`,
    ).then((r) => r.map((x: any) => ({ id: x.id, name: [x.firstname, x.middlename, x.lastname].filter(Boolean).join(' ') })));
  }

  return {
    approved_by_1: { id: approvedBy1Id, name: nameOf(approvedBy1Id), editable: isSupervisor, options: approvedBy1Options },
    approved_by_2: { id: null, name: 'Pending Supervisor approval' },
    gm_required: gmRequired,
    approved_by_3: gmRequired ? { id: gm?.id ?? null, name: gm?.name ?? null } : null,
  };
}

// ---- applications
export async function createApplication(db: Pool, d: any, employeeId: string) {
  return withTransaction(db, async (c) => {
    const p = await one(c, `SELECT * FROM public.loan_products WHERE id = $1`, [d.loan_product_id]);
    assertApplicable(p, d.requested_amount, d.requested_term);
    await assertNoSameTypeLoan(c, d.financial_info_id, d.loan_product_id, p.product_name);

    const { approvedBy1Id, gmRequired, gm } = await resolveApprovers(c, employeeId, d.requested_amount, d.approved_by_1_id);
    let approvedBy3Id: string | null = null;
    if (gm) {
      await ensureShadowProfile(c, gm.branch_code, gm.id);
      approvedBy3Id = gm.id;
    }

    // Fixed Retention is always 2% - d.fixed_retention is never read any more, so a client can no longer
    // change the rate. The resulting peso AMOUNT is still the one thing a loan officer can override, same
    // as the Savings3/Life Insurance amount (defaults to ₱1,000 here, may be edited again by the Loan
    // Releaser right up to release). Savings Deposit is always a flat 1% - never editable, at either stage.
    const deductions = await computeDeductions(c, d.financial_info_id, d.requested_amount, d.requested_term, d.retention_amount, d.life_insurance_amount);

    // filing an application submits it for review right away - there is no separate "Start Review" step
    // any more, so it starts life already in UNDER_REVIEW, ready and waiting in the Supervisor's queue.
    const app = await one(
      c,
      `INSERT INTO public.loan_applications
         (financial_info_id,loan_product_id,application_no,requested_amount,requested_term,payment_frequency,fixed_retention,
          retention_amount,insurance_provider,insurance_rate_pct,insurance_amount,service_fee_rate_pct,service_fee_amount,
          savings_deposit_rate_pct,savings_deposit_amount,life_insurance_amount,
          processed_by,remarks,approved_by_1_id,approved_by_2_id,approved_by_3_id,gm_required,status)
       VALUES ($1,$2,$3,$4,$5,$6,2,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,NULL,$19,$20,'UNDER_REVIEW') RETURNING *`,
      [
        d.financial_info_id,
        d.loan_product_id,
        genRef('LA'),
        d.requested_amount,
        d.requested_term,
        d.payment_frequency ?? 'MONTHLY',
        deductions.retention_amount,
        deductions.insurance_provider,
        deductions.insurance_rate_pct,
        deductions.insurance_amount,
        deductions.service_fee_rate_pct,
        deductions.service_fee_amount,
        deductions.savings_deposit_rate_pct,
        deductions.savings_deposit_amount,
        deductions.life_insurance_amount,
        employeeId,
        d.remarks ?? null,
        approvedBy1Id,
        approvedBy3Id,
        gmRequired,
      ],
    );
    await c.query(
      `INSERT INTO public.approval_history (employee_id,reference_type,reference_id,action,remarks) VALUES ($1,'LOAN_APPLICATION',$2,'SUBMITTED',$3)`,
      [employeeId, app.id, d.remarks ?? null],
    );
    return app;
  });
}

export const listApplications = (db: Pool, q: Request['query']) => {
  const { limit, offset } = paging(q);
  return rows(
    db,
    // la.status itself only ever reaches APPROVED/REJECTED/CANCELLED (the application's own terminal
    // outcome - "the Supervisor approved this request"). Once that creates a loan, the loan then has its
    // own separate life (Approved for Releasing -> Disbursed -> Active -> Completed/Defaulted, or
    // Cancelled before release). l.id/l.status let the UI show that live stage instead of a frozen
    // "Approved" once a loan exists, without changing what la.status itself means.
    `SELECT la.*, lp.product_name, l.id AS loan_id, l.status AS loan_status
       FROM public.loan_applications la
       JOIN public.loan_products lp ON lp.id = la.loan_product_id
       LEFT JOIN public.loans l ON l.application_id = la.id
      WHERE ($1::text IS NULL OR la.status = $1) AND ($2::uuid IS NULL OR la.financial_info_id = $2)
      ORDER BY la.created_at DESC LIMIT $3 OFFSET $4`,
    [q.status ?? null, q.financial_info_id ?? null, limit, offset],
  );
};

export async function getApplication(db: Pool, id: string) {
  const a = await one(
    db,
    `SELECT la.*, l.id AS loan_id, l.status AS loan_status,
            (a1.firstname || ' ' || a1.lastname) AS approved_by_1_name,
            (a2.firstname || ' ' || a2.lastname) AS approved_by_2_name,
            (a3.firstname || ' ' || a3.lastname) AS approved_by_3_name
       FROM public.loan_applications la
       LEFT JOIN public.loans l ON l.application_id = la.id
       LEFT JOIN public.employee_profiles a1 ON a1.id = la.approved_by_1_id
       LEFT JOIN public.employee_profiles a2 ON a2.id = la.approved_by_2_id
       LEFT JOIN public.employee_profiles a3 ON a3.id = la.approved_by_3_id
      WHERE la.id = $1`,
    [id],
  );
  if (!a) throw new AppError(404, 'Application not found');
  const history = await rows(db, `SELECT * FROM public.approval_history WHERE reference_type='LOAN_APPLICATION' AND reference_id=$1 ORDER BY created_at`, [id]);
  const co_makers = await listCoMakers(db, { loan_application_id: id });
  return { ...a, history, co_makers };
}

// ---- co-makers (record-keeping only - see migration 019: no hold, reserve, or deduction ever touches
// the co-maker's own deposit accounts; their balances are only ever a snapshot taken at add-time)
export async function listCoMakers(db: Pool, by: { loan_application_id?: string; loan_id?: string }) {
  return rows(
    db,
    `SELECT * FROM public.loan_co_makers WHERE ($1::uuid IS NULL OR loan_application_id = $1) AND ($2::uuid IS NULL OR loan_id = $2) ORDER BY created_at`,
    [by.loan_application_id ?? null, by.loan_id ?? null],
  );
}

export async function addCoMaker(db: Pool, applicationId: string, d: any, employeeId: string) {
  const app = await one(db, `SELECT financial_info_id FROM public.loan_applications WHERE id = $1`, [applicationId]);
  if (!app) throw new AppError(404, 'Application not found');
  if (d.co_maker_financial_info_id === app.financial_info_id) throw new AppError(400, 'The borrower cannot be their own co-maker');
  const existing = await one(db, `SELECT id FROM public.loan_co_makers WHERE loan_application_id = $1 AND co_maker_financial_info_id = $2`, [applicationId, d.co_maker_financial_info_id]);
  if (existing) throw new AppError(409, 'This member is already a co-maker on this application');
  return one(
    db,
    `INSERT INTO public.loan_co_makers
       (loan_application_id,co_maker_financial_info_id,co_maker_branch_code,co_maker_name,co_maker_acct_no,co_maker_special_deposit,co_maker_share_capital,co_maker_savings,added_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
    [
      applicationId,
      d.co_maker_financial_info_id,
      d.co_maker_branch_code,
      d.co_maker_name,
      d.co_maker_acct_no ?? null,
      d.co_maker_special_deposit ?? null,
      d.co_maker_share_capital ?? null,
      d.co_maker_savings ?? null,
      employeeId,
    ],
  );
}

export async function removeCoMaker(db: Pool, applicationId: string, coMakerId: string) {
  const r = await one(db, `DELETE FROM public.loan_co_makers WHERE id = $1 AND loan_application_id = $2 RETURNING id`, [coMakerId, applicationId]);
  if (!r) throw new AppError(404, 'Co-maker not found on this application');
  return { removed: true };
}

const NEXT: Record<string, { from: string[]; to: string }> = {
  // APPROVED's real target is decided below: straight to APPROVED, or to PENDING_GM_APPROVAL first if gm_required.
  APPROVED: { from: ['UNDER_REVIEW'], to: 'APPROVED' },
  REJECTED: { from: ['UNDER_REVIEW'], to: 'REJECTED' },
  CANCELLED: { from: ['UNDER_REVIEW'], to: 'CANCELLED' },
  GM_APPROVE: { from: ['PENDING_GM_APPROVAL'], to: 'APPROVED' },
  GM_REJECT: { from: ['PENDING_GM_APPROVAL'], to: 'REJECTED' },
};

/**
 * Workflow: filing an application submits it straight into UNDER_REVIEW (no separate "start review" step -
 * it lands directly in the Supervisor's queue). From there: APPROVED (creates the loan, in
 * APPROVED_FOR_RELEASING status - still awaiting an actual release/disbursement) | REJECTED | CANCELLED.
 * Applications of PHP 50,000+ take a detour: UNDER_REVIEW -(APPROVED)-> PENDING_GM_APPROVAL -(GM_APPROVE)-> APPROVED,
 * or -(GM_REJECT)-> REJECTED. Only the General Manager can act once an application reaches PENDING_GM_APPROVAL
 * (enforced by the gmOnly/applicationAbility middleware, not here - this function trusts the action it is given).
 */
export async function actOnApplication(db: Pool, id: string, action: string, remarks: string | undefined, employeeId: string) {
  return withTransaction(db, async (c) => {
    const app = await one(c, `SELECT * FROM public.loan_applications WHERE id = $1 FOR UPDATE`, [id]);
    if (!app) throw new AppError(404, 'Application not found');
    const rule = NEXT[action];
    if (!rule?.from.includes(app.status)) throw new AppError(409, `Cannot ${action} an application that is ${app.status}`);

    // a regular/approve action on a GM-required application is routed to the GM instead of approving outright
    const toStatus = action === 'APPROVED' && app.gm_required && app.status === 'UNDER_REVIEW' ? 'PENDING_GM_APPROVAL' : rule.to;
    const historyAction = toStatus === 'PENDING_GM_APPROVAL' ? 'SUBMITTED_TO_GM' : action;

    // Approved By 2 is no longer auto-assigned at filing time - it's whichever Supervisor actually
    // performs the real approve/reject decision, recorded at the moment they do it.
    const setApprovedBy2 = action === 'APPROVED' || action === 'REJECTED';

    const updated = await one(
      c,
      `UPDATE public.loan_applications SET status=$1, processed_by=$2, remarks=COALESCE($3, remarks), approved_by_2_id=CASE WHEN $5 THEN $2 ELSE approved_by_2_id END
         WHERE id=$4 RETURNING *`,
      [toStatus, employeeId, remarks ?? null, id, setApprovedBy2],
    );

    // denied or withdrawn applications are not kept around - remove the application (and its history) right away
    // so the database doesn't accumulate dead rows over time
    if (toStatus === 'REJECTED' || toStatus === 'CANCELLED') {
      await c.query(`DELETE FROM public.approval_history WHERE reference_type='LOAN_APPLICATION' AND reference_id=$1`, [id]);
      await c.query(`DELETE FROM public.loan_applications WHERE id=$1`, [id]);
      return { application: updated, loan: null, deleted: true };
    }

    await c.query(`INSERT INTO public.approval_history (employee_id,reference_type,reference_id,action,remarks) VALUES ($1,'LOAN_APPLICATION',$2,$3,$4)`, [employeeId, id, historyAction, remarks ?? null]);

    let loan = null;
    if (toStatus === 'APPROVED') {
      const p = await one(c, `SELECT * FROM public.loan_products WHERE id = $1`, [app.loan_product_id]);
      // the GM who actually clicked GM_APPROVE becomes Approved By (3); otherwise the application already has no 3rd approver to record
      const approvedBy3Id = action === 'GM_APPROVE' ? employeeId : app.approved_by_3_id;
      loan = await one(
        c,
        `INSERT INTO public.loans (application_id,financial_info_id,loan_product_id,loan_reference,principal_amount,interest_rate,interest_method_id,term_months,loan_date,outstanding_principal,status,
                                    payment_frequency,fixed_retention,retention_amount,insurance_provider,insurance_rate_pct,insurance_amount,service_fee_rate_pct,service_fee_amount,
                                    savings_deposit_rate_pct,savings_deposit_amount,life_insurance_amount,
                                    approved_by_1_id,approved_by_2_id,approved_by_3_id,gm_required)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$5,'APPROVED_FOR_RELEASING',$10,2,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23) RETURNING *`,
        [
          app.id,
          app.financial_info_id,
          app.loan_product_id,
          // the loan's reference number IS the application's reference number - one identifier for the
          // whole process, from filing through disbursement, repayment, and every printed document
          app.application_no,
          app.requested_amount,
          p.interest_rate,
          p.interest_method_id,
          app.requested_term,
          today(),
          app.payment_frequency,
          // the deduction snapshot computed at filing time is carried over as-is, so what a member was
          // actually told (and what prints on the Loan Application) is exactly what's deducted at release,
          // even if the rate tables are edited in between
          app.retention_amount,
          app.insurance_provider,
          app.insurance_rate_pct,
          app.insurance_amount,
          app.service_fee_rate_pct,
          app.service_fee_amount,
          app.savings_deposit_rate_pct,
          app.savings_deposit_amount,
          app.life_insurance_amount,
          app.approved_by_1_id,
          updated.approved_by_2_id,
          approvedBy3Id,
          app.gm_required,
        ],
      );
      // Co-Makers (purely informational) follow the application onto the loan it became, so they're still
      // visible once the application record itself is gone (applications aren't kept around forever).
      await c.query(`UPDATE public.loan_co_makers SET loan_id = $1 WHERE loan_application_id = $2`, [loan.id, app.id]);
    }
    return { application: updated, loan };
  });
}

/** Every branch's applications waiting on the GM, newest first. */
export async function listGmPendingApplications() {
  const { data, warnings } = await fanOut((pool) =>
    rows(
      pool,
      `SELECT la.id, la.application_no, la.requested_amount, la.requested_term, la.application_date,
              lp.product_name, (p.firstname || ' ' || p.lastname) AS member_name, p.acct_no,
              (a1.firstname || ' ' || a1.lastname) AS approved_by_1_name, (a2.firstname || ' ' || a2.lastname) AS approved_by_2_name
         FROM public.loan_applications la
         JOIN public.loan_products lp ON lp.id = la.loan_product_id
         JOIN public.users_financial_info fi ON fi.id = la.financial_info_id
         JOIN public.users_info_profile p ON p.id = fi.users_id
         LEFT JOIN public.employee_profiles a1 ON a1.id = la.approved_by_1_id
         LEFT JOIN public.employee_profiles a2 ON a2.id = la.approved_by_2_id
        WHERE la.status = 'PENDING_GM_APPROVAL' ORDER BY la.created_at`,
    ),
  );
  return { data, warnings };
}

// ---- loans
export const listLoans = (db: Pool, q: Request['query']) => {
  const { limit, offset } = paging(q);
  return rows(
    db,
    `SELECT l.*, lp.product_name
       FROM public.loans l JOIN public.loan_products lp ON lp.id = l.loan_product_id
      WHERE ($1::text IS NULL OR l.status = $1) AND ($2::uuid IS NULL OR l.financial_info_id = $2)
      ORDER BY l.created_at DESC LIMIT $3 OFFSET $4`,
    [q.status ?? null, q.financial_info_id ?? null, limit, offset],
  );
};

/**
 * The loan's schedule rows, each carrying the member's actual outstanding balance right after that
 * installment was paid (null for a row with no payment recorded against it yet). Driven entirely by
 * the real loan_payment_allocations history, so it reflects the true payment-by-payment paydown
 * however the member actually paid (on time, late, with an excess credited forward, etc.) rather than
 * the theoretical schedule.
 */
/**
 * Balance After for every installment is just the loan's principal minus however much principal_due has
 * been retired by that point - this is ALWAYS the current, live figure, because principal_due itself is
 * rewritten in place whenever an excess payment triggers a recalculation (see settleLoanPayment). So by
 * default (nothing paid yet, nothing recalculated) this matches the original projected schedule exactly -
 * the same "Balance After" the Loan Preview showed - and it automatically shifts for every row still ahead
 * the moment an excess payment lowers the remaining principal. No separate "predicted vs actual" bookkeeping
 * is needed; the schedule table itself is always the single source of truth.
 */
async function scheduleWithBalances(db: Pool | PoolClient, loanId: string) {
  return rows(
    db,
    `SELECT ls.*,
            (SELECT l.principal_amount FROM public.loans l WHERE l.id = $1)
              - SUM(ls.principal_due) OVER (ORDER BY ls.installment_number) AS balance_after
       FROM public.loan_schedules ls
      WHERE ls.loan_id = $1
      ORDER BY ls.installment_number`,
    [loanId],
  );
}

/** The "why did the balance change" audit trail - one row per excess payment that reduced the schedule. */
async function loanAdjustments(db: Pool | PoolClient, loanId: string) {
  return rows(
    db,
    `SELECT a.id, a.amount, a.description, a.adjustment_date, p.payment_reference
       FROM public.loan_balance_adjustments a
       LEFT JOIN public.loan_payments p ON p.id = a.payment_id
      WHERE a.loan_id = $1
      ORDER BY a.adjustment_date`,
    [loanId],
  );
}

export async function getLoan(db: Pool, id: string) {
  const loan = await one(db, `SELECT * FROM public.loans WHERE id = $1`, [id]);
  if (!loan) throw new AppError(404, 'Loan not found');
  const schedule = await scheduleWithBalances(db, id);
  const adjustments = await loanAdjustments(db, id);
  const co_makers = await listCoMakers(db, { loan_id: id });
  return { ...loan, schedule, adjustments, co_makers };
}

/**
 * The Truth-in-Lending disclosure CDA Memorandum Circular 2012-05 requires for every loan: the total
 * loan amount, the finance charge (total interest over the whole term), the net proceeds actually
 * released to the member, and the percentage the finance charge bears to the loan amount. Net proceeds
 * are the principal less Fixed Retention, Loan Insurance and Service Fee - whatever was actually deducted
 * for this specific loan, from the same snapshot columns disburseLoan() used at release.
 *
 * Figures come straight from the loan's own persisted schedule (not re-derived from the product's
 * current rate), so this always matches exactly what the member was actually billed, even if the
 * product's rate changes later.
 */
export async function loanDisclosure(db: Pool, id: string) {
  const loan = await one(
    db,
    `SELECT l.id, l.loan_reference, l.principal_amount, l.interest_rate, l.term_months, l.loan_date, l.status,
            l.retention_amount, l.insurance_provider, l.insurance_rate_pct, l.insurance_amount, l.service_fee_rate_pct, l.service_fee_amount,
            l.savings_deposit_rate_pct, l.savings_deposit_amount, l.life_insurance_amount,
            lp.product_name, m.method_name, (p.firstname || ' ' || p.lastname) AS member_name, p.acct_no
       FROM public.loans l
       JOIN public.loan_products lp ON lp.id = l.loan_product_id
       JOIN public.loan_interest_methods m ON m.id = l.interest_method_id
       JOIN public.users_financial_info fi ON fi.id = l.financial_info_id
       JOIN public.users_info_profile p ON p.id = fi.users_id
      WHERE l.id = $1`,
    [id],
  );
  if (!loan) throw new AppError(404, 'Loan not found');
  const principal = Number(loan.principal_amount);
  const notYetDisbursed = loan.status === 'UNDER_REVIEW' || loan.status === 'PENDING_GM_APPROVAL' || loan.status === 'APPROVED_FOR_RELEASING';
  let totalInterest: number;
  if (notYetDisbursed) {
    // not disbursed yet - no persisted schedule exists, so project it the same way the application preview did
    totalInterest = diminishingMonthlyCents(principal, Number(loan.interest_rate), loan.term_months).reduce((t, r) => t + r.interest, 0) / 100;
  } else {
    const agg = await one(db, `SELECT COALESCE(SUM(interest_due), 0) AS total_interest FROM public.loan_schedules WHERE loan_id = $1`, [id]);
    totalInterest = Number(agg.total_interest);
  }
  const retentionAmount = Number(loan.retention_amount ?? 0);
  const insuranceAmount = Number(loan.insurance_amount ?? 0);
  const serviceFeeAmount = Number(loan.service_fee_amount ?? 0);
  const savingsDepositAmount = Number(loan.savings_deposit_amount ?? 0);
  const lifeInsuranceAmount = Number(loan.life_insurance_amount ?? 0);
  const totalDeductions = round2(retentionAmount + insuranceAmount + serviceFeeAmount + savingsDepositAmount + lifeInsuranceAmount);
  // Retention, Loan Insurance, Service Fee, Savings Deposit and Life Insurance all come out of the
  // principal before it reaches the member - this used to be hardcoded to the full principal, which was
  // wrong the moment any deduction applied.
  const netProceeds = round2(principal - totalDeductions);
  const totalObligation = round2(principal + totalInterest);
  const financeChargePct = principal > 0 ? (totalInterest / principal) * 100 : 0;
  return {
    loan_id: loan.id,
    loan_reference: loan.loan_reference,
    member_name: loan.member_name,
    acct_no: loan.acct_no,
    product_name: loan.product_name,
    method_name: loan.method_name,
    principal_amount: principal,
    interest_rate: Number(loan.interest_rate),
    term_months: loan.term_months,
    // loan_date is set to a placeholder (today, at approval time) until the loan is actually disbursed -
    // showing that placeholder on a disclosure statement would misleadingly claim the loan has been released
    loan_date: notYetDisbursed ? null : loan.loan_date,
    total_finance_charge: totalInterest,
    total_payable: totalObligation,
    total_obligation: totalObligation,
    total_deductions: totalDeductions,
    net_proceeds: netProceeds,
    retention_amount: retentionAmount,
    insurance_provider: loan.insurance_provider,
    insurance_rate_pct: loan.insurance_rate_pct != null ? Number(loan.insurance_rate_pct) : null,
    insurance_amount: insuranceAmount,
    service_fee_rate_pct: loan.service_fee_rate_pct != null ? Number(loan.service_fee_rate_pct) : null,
    service_fee_amount: serviceFeeAmount,
    savings_deposit_rate_pct: Number(loan.savings_deposit_rate_pct ?? 1),
    savings_deposit_amount: savingsDepositAmount,
    life_insurance_amount: lifeInsuranceAmount,
    finance_charge_pct: financeChargePct,
  };
}

/**
 * Loan Releaser review/correction, right before release: the full computed deduction breakdown (what
 * would be credited/collected, and what the member would actually receive) plus whichever peso AMOUNTS
 * the Releaser is allowed to correct. Only available while the loan is still Approved for Releasing -
 * once it's Disbursed, the real deductions are locked in from whatever they were at that moment.
 */
export const releaseReview = (db: Pool, id: string) => loanDisclosure(db, id);

export async function updateLoanDeductions(db: Pool, id: string, patch: any) {
  return withTransaction(db, async (c) => {
    const loan = await one(c, `SELECT status FROM public.loans WHERE id = $1 FOR UPDATE`, [id]);
    if (!loan) throw new AppError(404, 'Loan not found');
    if (loan.status !== 'APPROVED_FOR_RELEASING') throw new AppError(409, 'Deductions can only be corrected before this loan is released');
    const u = buildUpdate('loans', id, patch, ['retention_amount', 'insurance_amount', 'service_fee_amount', 'savings_deposit_amount', 'life_insurance_amount']);
    const r = await one(c, u.text, u.values);
    if (!r) throw new AppError(400, 'Nothing to update');
    return r;
  });
}

/** Generates the repayment schedule and moves the loan APPROVED -> DISBURSED. */
/**
 * Builds the repayment schedule, moves the loan APPROVED -> DISBURSED, and credits the principal to the
 * member's Savings Deposit account in the same transaction - that is how the member actually gets the
 * money; from there they withdraw it like any other Savings balance.
 */
export async function disburseLoan(db: Pool, id: string, employeeId: string, processedAt: string) {
  return withTransaction(db, async (c) => {
    const loan = await one(c, `SELECT l.*, m.method_code FROM public.loans l JOIN public.loan_interest_methods m ON m.id = l.interest_method_id WHERE l.id = $1 FOR UPDATE OF l`, [id]);
    if (!loan) throw new AppError(404, 'Loan not found');
    if (loan.status !== 'APPROVED_FOR_RELEASING') throw new AppError(409, `Loan is ${loan.status}, only loans Approved for Releasing can be released`);
    // The repayment schedule is only built for monthly payments so far. Refuse rather than silently build a wrong one.
    if (loan.payment_frequency && loan.payment_frequency !== 'MONTHLY')
      throw new AppError(409, 'Weekly and semi-monthly repayment schedules are not available yet. This loan cannot be released until they are.');
    const method = /FLAT/i.test(loan.method_code) ? 'FLAT' : 'DIMINISHING';
    const start = today();
    const sched = buildSchedule(Number(loan.principal_amount), Number(loan.interest_rate), loan.term_months, start, method);
    for (const s of sched) {
      await c.query(
        `INSERT INTO public.loan_schedules (loan_id,installment_number,due_date,principal_due,interest_due,total_due) VALUES ($1,$2,$3,$4,$5,$6)`,
        [id, s.installment_number, s.due_date, s.principal_due, s.interest_due, s.total_due],
      );
    }
    // Fixed Retention, Loan Insurance, Service Fee, Savings Deposit and Savings3/Life Insurance all come
    // out of the principal before the member ever sees it: the member's Savings is credited with what's
    // left over, Retention is separately credited to the member's Special Deposit, and Savings Deposit is
    // separately credited BACK to the member's own Savings (so it still shows as the member's money, just
    // its own distinct ledger line rather than folded into the net-proceeds credit). Loan Insurance,
    // Service Fee and Life Insurance are just collected/recorded - never deposited anywhere, per how the
    // cooperative actually handles them.
    const retentionAmount = Number(loan.retention_amount ?? 0);
    const insuranceAmount = Number(loan.insurance_amount ?? 0);
    const serviceFeeAmount = Number(loan.service_fee_amount ?? 0);
    const savingsDepositAmount = Number(loan.savings_deposit_amount ?? 0);
    const lifeInsuranceAmount = Number(loan.life_insurance_amount ?? 0);
    const netToSavings = round2(Number(loan.principal_amount) - retentionAmount - insuranceAmount - serviceFeeAmount - savingsDepositAmount - lifeInsuranceAmount);
    const credit = await creditLoanDisbursement(c, { financial_info_id: loan.financial_info_id, amount: netToSavings, loan_reference: loan.loan_reference }, employeeId, processedAt);
    let retentionCredit = null;
    if (retentionAmount > 0) {
      retentionCredit = await creditDepositByProductCode(
        c,
        { financial_info_id: loan.financial_info_id, product_code: 'SPEC-DEP', amount: retentionAmount, ref_prefix: 'RETAIN', description: `Fixed retention - ${loan.loan_reference}` },
        employeeId,
        processedAt,
      );
    }
    let savingsDepositCredit = null;
    if (savingsDepositAmount > 0) {
      savingsDepositCredit = await creditDepositByProductCode(
        c,
        { financial_info_id: loan.financial_info_id, product_code: 'REG-SAV', amount: savingsDepositAmount, ref_prefix: 'SAVDEP', description: `Savings Deposit (loan deduction) - ${loan.loan_reference}` },
        employeeId,
        processedAt,
      );
    }

    // Service Fee, Loan Insurance (CISP/PARAMOUNT) and Life Insurance are collected, not deposited into
    // any account - but they still get their own ledger entry (loan_collection_entries), visible on the
    // member's ledger for transaction history and totalled up for Accounting, kept entirely separate from
    // every deposit product's balance (Savings/Special Deposit/Share Capital/...).
    // (collected_at is left to its own default of now() - this function's own "processedAt" parameter is
    // actually the active branch code, not a timestamp, the same way creditDepositByProductCode uses it)
    if (insuranceAmount > 0 && loan.insurance_provider) {
      await c.query(
        `INSERT INTO public.loan_collection_entries (loan_id, financial_info_id, collection_type, amount, rate_pct, processed_by)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [loan.id, loan.financial_info_id, loan.insurance_provider, insuranceAmount, loan.insurance_rate_pct, employeeId],
      );
    }
    if (serviceFeeAmount > 0) {
      await c.query(
        `INSERT INTO public.loan_collection_entries (loan_id, financial_info_id, collection_type, amount, rate_pct, processed_by)
         VALUES ($1,$2,'SERVICE_FEE',$3,$4,$5)`,
        [loan.id, loan.financial_info_id, serviceFeeAmount, loan.service_fee_rate_pct, employeeId],
      );
    }
    if (lifeInsuranceAmount > 0) {
      await c.query(
        `INSERT INTO public.loan_collection_entries (loan_id, financial_info_id, collection_type, amount, rate_pct, processed_by)
         VALUES ($1,$2,'LIFE_INSURANCE',$3,NULL,$4)`,
        [loan.id, loan.financial_info_id, lifeInsuranceAmount, employeeId],
      );
    }

    // Loans Prep: if this member banked money when a previous loan of theirs was paid off in full, apply
    // up to this new loan's principal against it right away - they still receive the full amount they
    // asked for (the disbursement credit above already did that in full), but what they actually owe
    // starts out lower from day one. Only safe to recalculate for the diminishing-balance method today.
    let outstandingPrincipal = Number(loan.principal_amount);
    let loansPrepApplied: Awaited<ReturnType<typeof debitDepositByProductCode>> | null = null;
    if (method === 'DIMINISHING') {
      const prep = await one(
        c,
        `SELECT COALESCE(SUM(dt.amount * dtt.balance_direction), 0) AS bal
           FROM public.deposit_transactions dt
           JOIN public.deposit_transaction_types dtt ON dtt.id = dt.transaction_type_id
           JOIN public.deposit_accounts da ON da.id = dt.account_id
           JOIN public.deposit_products dp ON dp.id = da.product_id
          WHERE da.financial_info_id = $1 AND dp.product_code = 'LOANS-PREP' AND dt.status = 'POSTED'`,
        [loan.financial_info_id],
      );
      const prepAmountCents = Math.min(cents(prep.bal), cents(loan.principal_amount));
      if (prepAmountCents > 0) {
        loansPrepApplied = await debitDepositByProductCode(
          c,
          { financial_info_id: loan.financial_info_id, product_code: 'LOANS-PREP', amount: prepAmountCents / 100, ref_prefix: 'LNPREP', description: `Applied to new loan ${loan.loan_reference}` },
          employeeId,
          processedAt,
        );
        if (loansPrepApplied) {
          outstandingPrincipal = Number(loan.principal_amount) - prepAmountCents / 100;
          const recalculated = diminishingMonthlyCents(outstandingPrincipal, Number(loan.interest_rate), loan.term_months);
          for (let i = 0; i < sched.length; i++) {
            const { principal, interest } = recalculated[i];
            await c.query(`UPDATE public.loan_schedules SET principal_due=$1, interest_due=$2, total_due=$3 WHERE loan_id=$4 AND installment_number=$5`, [
              principal / 100,
              interest / 100,
              (principal + interest) / 100,
              id,
              sched[i].installment_number,
            ]);
          }
          await c.query(`INSERT INTO public.loan_balance_adjustments (loan_id,payment_id,amount,description) VALUES ($1,NULL,$2,'Loans Prep Applied')`, [id, -(prepAmountCents / 100)]);
        }
      }
    }

    const updated = await one(
      c,
      `UPDATE public.loans SET status='DISBURSED', loan_date=$1, maturity_date=$2, outstanding_principal=$3, updated_at=now() WHERE id=$4 RETURNING *`,
      [start, sched[sched.length - 1].due_date, outstandingPrincipal, id],
    );
    const schedule = await scheduleWithBalances(c, id);
    return { loan: updated, schedule, credit, retention_credit: retentionCredit, savings_deposit_credit: savingsDepositCredit, loans_prep_applied: loansPrepApplied };
  });
}

/**
 * Loan Payoff Using Another Loan: a Cash/Teller account zeroes out one of a member's active loans
 * (`fromLoanId`) and folds its entire remaining PRINCIPAL into another active loan of the SAME member
 * (`toLoanId`) - the two loans can be different products/terms. Only the principal moves; whatever
 * interest was still left on the paid-off loan is waived outright (the member confirmed this is intended).
 * The receiving loan's still-unpaid installments are then re-amortized over its own remaining term (same
 * number of months left, bigger payments from here on) - the same diminishing-balance recalculation
 * already used for an excess payment or a Loans Prep credit, just moving the balance UP instead of down.
 */
export async function transferLoanBalance(db: Pool, fromLoanId: string, toLoanId: string, employeeId: string, processedBranchCode: string) {
  if (fromLoanId === toLoanId) throw new AppError(400, 'Choose a different loan to transfer into - this is the same loan');
  return withTransaction(db, async (c) => {
    const [from, to] = await Promise.all([
      one(c, `SELECT l.*, m.method_code FROM public.loans l JOIN public.loan_interest_methods m ON m.id = l.interest_method_id WHERE l.id = $1 FOR UPDATE OF l`, [fromLoanId]),
      one(c, `SELECT l.*, m.method_code FROM public.loans l JOIN public.loan_interest_methods m ON m.id = l.interest_method_id WHERE l.id = $1 FOR UPDATE OF l`, [toLoanId]),
    ]);
    if (!from) throw new AppError(404, 'Loan to settle not found');
    if (!to) throw new AppError(404, 'Destination loan not found');
    if (from.financial_info_id !== to.financial_info_id) throw new AppError(400, 'Both loans must belong to the same member');
    if (!['DISBURSED', 'ACTIVE', 'DEFAULTED'].includes(from.status)) throw new AppError(409, `The loan to settle is ${from.status} - only a released, active loan can be paid off this way`);
    if (!['DISBURSED', 'ACTIVE', 'DEFAULTED'].includes(to.status)) throw new AppError(409, `The destination loan is ${to.status} - only a released, active loan can receive a transferred balance`);
    const toMethod = /FLAT/i.test(to.method_code) ? 'FLAT' : 'DIMINISHING';
    if (toMethod !== 'DIMINISHING') throw new AppError(409, 'The destination loan uses a Flat interest method - balance transfers can only be re-amortized onto a Diminishing-balance loan today');

    const amount = round2(Number(from.outstanding_principal));
    if (amount <= 0) throw new AppError(400, 'This loan has no remaining balance to transfer');

    // zero out the loan being settled: every installment still open is marked PAID (principal kept as a
    // record of what it was, interest/penalty waived) and the loan itself is COMPLETED, exactly like
    // paying it off in full would - because that's exactly what this is, just paid from another loan
    // instead of cash.
    await c.query(`UPDATE public.loan_schedules SET interest_due=0, penalty_due=0, total_due=principal_due, status='PAID' WHERE loan_id=$1 AND status <> 'PAID'`, [fromLoanId]);
    const updatedFrom = await one(c, `UPDATE public.loans SET outstanding_principal=0, status='COMPLETED', updated_at=now() WHERE id=$1 RETURNING *`, [fromLoanId]);
    await c.query(`INSERT INTO public.loan_balance_adjustments (loan_id,payment_id,amount,description) VALUES ($1,NULL,$2,$3)`, [
      fromLoanId,
      -amount,
      `Balance Transferred Out - to loan ${to.loan_reference}`,
    ]);

    // fold that amount into the destination loan's remaining principal, then re-spread its still-unpaid
    // installments over the SAME number of months it already had left - bigger payments from here on,
    // never more months added.
    const future = await rows(c, `SELECT id, installment_number FROM public.loan_schedules WHERE loan_id = $1 AND status <> 'PAID' ORDER BY installment_number`, [toLoanId]);
    if (!future.length) throw new AppError(409, 'The destination loan has no remaining installments to re-spread the transferred balance over');
    const newOutstanding = round2(Number(to.outstanding_principal) + amount);
    const recalculated = diminishingMonthlyCents(newOutstanding, Number(to.interest_rate), future.length);
    for (let i = 0; i < future.length; i++) {
      const { principal, interest } = recalculated[i];
      await c.query(`UPDATE public.loan_schedules SET principal_due=$1, interest_due=$2, total_due=$3 WHERE id=$4`, [principal / 100, interest / 100, (principal + interest) / 100, future[i].id]);
    }
    const updatedTo = await one(c, `UPDATE public.loans SET outstanding_principal=$1, updated_at=now() WHERE id=$2 RETURNING *`, [newOutstanding, toLoanId]);
    await c.query(`INSERT INTO public.loan_balance_adjustments (loan_id,payment_id,amount,description) VALUES ($1,NULL,$2,$3)`, [
      toLoanId,
      amount,
      `Balance Transferred In - from loan ${from.loan_reference}`,
    ]);

    const transfer = await one(
      c,
      `INSERT INTO public.loan_balance_transfers (from_loan_id,to_loan_id,financial_info_id,amount,processed_by,processed_branch_code) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [fromLoanId, toLoanId, from.financial_info_id, amount, employeeId, processedBranchCode],
    );

    return { transfer, from_loan: updatedFrom, to_loan: updatedTo, to_loan_schedule: await scheduleWithBalances(c, toLoanId) };
  });
}

// ---- payments
/**
 * Everything needed to print a physical passbook page for a loan on the cash desk's Epson LX-310: the
 * header figures (Term / current MPAY / current Due Date / Loan Type) and one row per POSTED payment
 * (Date, M.Payment, running principal Balance After, the loan's own Reference, that payment's own
 * Reference, and who processed it) - the teller then picks which dates actually go on the page.
 */
export async function loanPassbook(db: Pool, loanId: string) {
  const loan = await one(
    db,
    `SELECT l.id, l.loan_reference, l.term_months, l.principal_amount, l.retention_amount, l.insurance_provider,
            l.insurance_amount, l.service_fee_amount, l.savings_deposit_amount, l.life_insurance_amount, lp.product_name,
            (SELECT COALESCE(SUM(interest_due), 0) FROM public.loan_schedules WHERE loan_id = l.id) AS total_interest
       FROM public.loans l JOIN public.loan_products lp ON lp.id = l.loan_product_id WHERE l.id = $1`,
    [loanId],
  );
  if (!loan) throw new AppError(404, 'Loan not found');

  // the next (oldest unpaid) installment is what the passbook header calls the current MPAY/Due Date -
  // once every installment is PAID, fall back to the last one so the header still shows something sensible
  const current = await one(
    db,
    `SELECT due_date, total_due FROM public.loan_schedules WHERE loan_id = $1 AND status <> 'PAID' ORDER BY installment_number ASC LIMIT 1`,
    [loanId],
  );
  const last = current ?? (await one(db, `SELECT due_date, total_due FROM public.loan_schedules WHERE loan_id = $1 ORDER BY installment_number DESC LIMIT 1`, [loanId]));

  // one row per posted payment, oldest first, with the principal paid (direct allocation + any "balance"
  // destination adjustment tied to that same payment) folded in so a running balance can be kept alongside
  const paymentRows = await rows(
    db,
    `SELECT p.id, p.payment_reference, p.payment_date, p.amount_paid, e.firstname, e.lastname,
            COALESCE((SELECT SUM(a.principal_paid) FROM public.loan_payment_allocations a WHERE a.payment_id = p.id), 0)
              - COALESCE((SELECT SUM(adj.amount) FROM public.loan_balance_adjustments adj WHERE adj.payment_id = p.id), 0) AS principal_reduction
       FROM public.loan_payments p
       LEFT JOIN public.employee_profiles e ON e.id = p.processed_by
      WHERE p.loan_id = $1 AND p.status = 'POSTED'
      ORDER BY p.payment_date ASC`,
    [loanId],
  );

  let balance = Number(loan.principal_amount);
  const paymentLines = paymentRows.map((p) => {
    balance = round2(balance - Number(p.principal_reduction));
    return {
      id: p.id,
      date: p.payment_date,
      amount_paid: Number(p.amount_paid),
      balance_after: balance,
      loan_reference: loan.loan_reference,
      payment_reference: p.payment_reference,
      teller_name: p.firstname ? `${p.firstname} ${p.lastname}` : null,
    };
  });

  const retentionAmount = Number(loan.retention_amount ?? 0);
  const insuranceAmount = Number(loan.insurance_amount ?? 0);
  const serviceFeeAmount = Number(loan.service_fee_amount ?? 0);
  const savingsDepositAmount = Number(loan.savings_deposit_amount ?? 0);
  const lifeInsuranceAmount = Number(loan.life_insurance_amount ?? 0);
  const totalDeductions = round2(retentionAmount + insuranceAmount + serviceFeeAmount + savingsDepositAmount + lifeInsuranceAmount);
  return {
    loan: {
      id: loan.id,
      loan_reference: loan.loan_reference,
      term_months: loan.term_months,
      product_name: loan.product_name,
      // everything a "New Passbook" first page needs to pre-print, with no transactions to pick yet
      released_amount: Number(loan.principal_amount),
      interest_amount: Number(loan.total_interest),
      total_obligation: round2(Number(loan.principal_amount) + Number(loan.total_interest)),
      retention_amount: retentionAmount,
      insurance_provider: loan.insurance_provider,
      insurance_amount: insuranceAmount,
      service_fee_amount: serviceFeeAmount,
      savings_deposit_amount: savingsDepositAmount,
      life_insurance_amount: lifeInsuranceAmount,
      total_deductions: totalDeductions,
      net_proceeds: round2(Number(loan.principal_amount) - totalDeductions),
    },
    mpay: last ? Number(last.total_due) : null,
    due_date: last ? last.due_date : null,
    rows: paymentLines.reverse(), // newest first, same convention as listPayments
  };
}

/**
 * Accounting-only: accumulated Service Fee / CISP / PARAMOUNT collections, each kept separate from the
 * other and from every deposit product (Savings/Special Deposit/Share Capital/...) - these were never
 * deposited anywhere, only collected at release, so this (and the member's own ledger) is the only place
 * they're ever visible as a trail. type filters to one category; omitted returns all three plus totals.
 */
export async function loanCollections(db: Pool, type?: string) {
  const validType = type && ['SERVICE_FEE', 'CISP', 'PARAMOUNT', 'LIFE_INSURANCE'].includes(type) ? type : null;
  const totals = await rows(db, `SELECT collection_type, COALESCE(SUM(amount), 0) AS total, COUNT(*) AS count FROM public.loan_collection_entries GROUP BY collection_type`);
  const entries = await rows(
    db,
    `SELECT ce.id, ce.collection_type, ce.amount, ce.rate_pct, ce.collected_at, l.loan_reference,
            (p.firstname || ' ' || p.lastname) AS member_name, p.acct_no
       FROM public.loan_collection_entries ce
       JOIN public.loans l ON l.id = ce.loan_id
       JOIN public.users_financial_info fi ON fi.id = ce.financial_info_id
       JOIN public.users_info_profile p ON p.id = fi.users_id
      WHERE ($1::text IS NULL OR ce.collection_type = $1)
      ORDER BY ce.collected_at DESC
      LIMIT 500`,
    [validType],
  );
  const byType = (t: string) => totals.find((r) => r.collection_type === t) ?? { total: 0, count: 0 };
  return {
    totals: {
      SERVICE_FEE: Number(byType('SERVICE_FEE').total),
      CISP: Number(byType('CISP').total),
      PARAMOUNT: Number(byType('PARAMOUNT').total),
      LIFE_INSURANCE: Number(byType('LIFE_INSURANCE').total),
    },
    entries,
  };
}

export const listPayments = (db: Pool, loanId: string) =>
  rows(
    db,
    `SELECT p.*, COALESCE(json_agg(a.*) FILTER (WHERE a.id IS NOT NULL), '[]') AS allocations
       FROM public.loan_payments p LEFT JOIN public.loan_payment_allocations a ON a.payment_id = p.id
      WHERE p.loan_id = $1 GROUP BY p.id ORDER BY p.payment_date DESC`,
    [loanId],
  );

/**
 * Posts a payment. The CURRENT (oldest unpaid) installment is settled first, in the usual order:
 * penalty -> interest -> principal.
 *
 * Anything paid beyond that installment's full due is an EXCESS, and the teller ALWAYS says where it goes
 * via `d.excess_destination` - nothing is ever applied automatically:
 *   - { type: 'balance' }: lowers THIS loan's own remaining principal and recalculates every installment
 *     still ahead (same diminishing-balance rule, smaller balance, same number of installments left).
 *     Only valid while there's still a future installment to reduce, and only for an amount that doesn't
 *     overpay the loan entirely (if it would, pick a deposit or another loan instead).
 *   - { type: 'deposit', product_code }: swept into that deposit product for this member (Savings, Share
 *     Capital, Special Deposit, Damayan Deposit, Loans Prep, or any other deposit-enabled product),
 *     opening the account if needed. Loans Prep specifically is only offered once this loan is fully paid
 *     off and the member has no other active loan to apply it to instead.
 *   - { type: 'loan', loan_id }: applied as an immediate payment on another of the member's own active
 *     loans (which may itself reduce THAT loan's balance and recalculate its own remaining schedule).
 * An excess with no (or an invalid) destination is rejected - the teller must choose.
 */
export async function recordPayment(db: Pool, d: any, employeeId: string, processedAt: string) {
  return withTransaction(db, async (c) => {
    const result = await settleLoanPayment(c, d.loan_id, cents(d.amount_paid), employeeId, processedAt, d.payment_method ?? null, 'PAY', d.excess_destination ?? null);
    const schedule = await scheduleWithBalances(c, d.loan_id);
    const adjustments = await loanAdjustments(c, d.loan_id);
    return { ...result, loan: { ...result.loan, schedule, adjustments } };
  });
}

/**
 * The actual settlement engine behind recordPayment(), factored out so a "final excess" that the teller
 * routes onto ANOTHER of the member's loans can be applied with exactly the same rules (settle the
 * current installment, reduce principal and recalculate the rest with any further excess, and - in the
 * rare case that even THAT loan is overpaid beyond its own remaining balance - fail clearly rather than
 * silently chaining onto a third loan).
 */
interface SettlePaymentResult {
  payment: any;
  loan: any;
  excess_deposit: Awaited<ReturnType<typeof creditDepositByProductCode>> | null;
  excess_loan: SettlePaymentResult | null;
}

type ExcessDestination = { type: 'balance' } | { type: 'deposit'; product_code: string } | { type: 'loan'; loan_id: string };

async function settleLoanPayment(
  c: PoolClient,
  loanId: string,
  amountCents: number,
  employeeId: string,
  processedAt: string,
  paymentMethod: string | null,
  refPrefix: string,
  excessDestination: ExcessDestination | null,
): Promise<SettlePaymentResult> {
  const loan = await one(c, `SELECT * FROM public.loans WHERE id = $1 FOR UPDATE`, [loanId]);
  if (!loan) throw new AppError(404, 'Loan not found');
  if (!['DISBURSED', 'ACTIVE', 'DEFAULTED'].includes(loan.status)) throw new AppError(409, `Loan is ${loan.status}, cannot accept payments`);

  const sched = await rows(
    c,
    `SELECT s.*, COALESCE(x.pp,0) AS pp, COALESCE(x.ip,0) AS ip, COALESCE(x.pen,0) AS pen
       FROM public.loan_schedules s
       LEFT JOIN (SELECT a.schedule_id, SUM(a.principal_paid) pp, SUM(a.interest_paid) ip, SUM(a.penalty_paid) pen
                    FROM public.loan_payment_allocations a JOIN public.loan_payments p ON p.id = a.payment_id
                   WHERE p.status = 'POSTED' GROUP BY a.schedule_id) x ON x.schedule_id = s.id
      WHERE s.loan_id = $1 AND s.status <> 'PAID' ORDER BY s.installment_number FOR UPDATE OF s`,
    [loan.id],
  );
  if (!sched.length) throw new AppError(409, 'This loan has nothing left to pay');

  const left = sched.map((s) => ({
    s,
    pen: cents(s.penalty_due) - cents(s.pen),
    int: cents(s.interest_due) - cents(s.ip),
    pri: cents(s.principal_due) - cents(s.pp),
  }));
  const [cur, ...future] = left;

  // any credit left over from BEFORE this feature existed (prepaid_credit used to be where an excess
  // was parked, instead of reducing the balance right away) - fold it in here, once, so nothing is lost
  const legacyCredit = cents(loan.prepaid_credit);
  const available0 = legacyCredit + amountCents;

  // No more partial payments: whatever is still owed on the current (oldest unpaid) installment -
  // penalty, interest and principal together - must be covered in full by this one payment (plus any
  // leftover legacy credit). This applies the same way whether the payment lands here directly or arrives
  // as an excess routed onto another of the member's loans, so there's no way around the rule either way.
  const curDueTotal = cur.pen + cur.int + cur.pri;
  if (available0 < curDueTotal) {
    throw new AppError(400, `This payment is less than the full amount currently due (₱${(curDueTotal / 100).toFixed(2)}) - partial payments are not accepted. Pay the full amount due, or more.`, {
      code: 'UNDERPAYMENT',
      amount_due: curDueTotal / 100,
      amount_paid: amountCents / 100,
    });
  }

  const payment = await one(
    c,
    `INSERT INTO public.loan_payments (loan_id,payment_reference,amount_paid,payment_method,processed_by,processed_branch_code,status)
     VALUES ($1,$2,$3,$4,$5,$6,'POSTED') RETURNING *`,
    [loan.id, genRef(refPrefix), amountCents / 100, paymentMethod, employeeId, processedAt],
  );

  // settle the current (oldest unpaid) installment: penalty -> interest -> principal
  let available = available0;
  const pen0 = Math.min(available, cur.pen); available -= pen0;
  const int0 = Math.min(available, cur.int); available -= int0;
  const pri0 = Math.min(available, cur.pri); available -= pri0;
  const curFull = cur.pen - pen0 === 0 && cur.int - int0 === 0 && cur.pri - pri0 === 0;
  if (pen0 + int0 + pri0 > 0) {
    await c.query(
      `INSERT INTO public.loan_payment_allocations (payment_id,schedule_id,principal_paid,interest_paid,penalty_paid) VALUES ($1,$2,$3,$4,$5)`,
      [payment.id, cur.s.id, pri0 / 100, int0 / 100, pen0 / 100],
    );
    await c.query(`UPDATE public.loan_schedules SET status=$1 WHERE id=$2`, [curFull ? 'PAID' : 'PARTIALLY_PAID', cur.s.id]);
  }

  // whatever is left over once the current installment is fully settled is this payment's excess - the
  // teller ALWAYS decides where it goes: reduce this loan's own remaining balance (recalculating the
  // schedule), bank it in a deposit product (Savings, Share Capital, Special Deposit, Damayan Deposit, or
  // Loans Prep), or apply it straight onto another of the member's active loans. Nothing is ever applied
  // automatically without that choice.
  const excess = available;
  const futurePriTotal = future.reduce((t, l) => t + l.pri, 0);

  let excessDeposit: Awaited<ReturnType<typeof creditDepositByProductCode>> | null = null;
  let excessLoan: SettlePaymentResult | null = null;
  let principalReduction = 0;

  if (excess > 0) {
    if (!excessDestination)
      throw new AppError(400, `This payment includes ${(excess / 100).toFixed(2)} more than the current installment needs - choose where that should go`, {
        code: 'NEEDS_EXCESS_DESTINATION',
        excess_amount: excess / 100,
        has_future_installments: future.length > 0,
      });

    if (excessDestination.type === 'balance') {
      if (!future.length) throw new AppError(400, 'This is the last installment on this loan - there is no further balance to reduce. Choose a deposit or another loan for the excess instead.');
      if (excess > futurePriTotal) throw new AppError(400, 'This excess is more than enough to pay the loan off completely - choose a deposit or another loan for the leftover instead.');
      principalReduction = excess;
      const newRemainingPrincipal = futurePriTotal - principalReduction;
      const closedOut = newRemainingPrincipal === 0;
      // recalculate every remaining installment's principal/interest on the new, smaller balance - same
      // diminishing-balance rule, same number of installments left, just smaller payments from here on
      // (or, if that exactly exhausts the remaining principal, the loan ends right here)
      const recalculated = diminishingMonthlyCents(newRemainingPrincipal / 100, Number(loan.interest_rate), future.length);
      for (let i = 0; i < future.length; i++) {
        const row = future[i].s;
        const { principal, interest } = recalculated[i];
        if (closedOut) {
          await c.query(`UPDATE public.loan_schedules SET principal_due=$1, interest_due=0, penalty_due=0, total_due=$1, status='PAID' WHERE id=$2`, [row.principal_due, row.id]);
          await c.query(
            `INSERT INTO public.loan_payment_allocations (payment_id,schedule_id,principal_paid,interest_paid,penalty_paid) VALUES ($1,$2,$3,0,0)`,
            [payment.id, row.id, future[i].pri / 100],
          );
        } else {
          await c.query(`UPDATE public.loan_schedules SET principal_due=$1, interest_due=$2, total_due=$3 WHERE id=$4`, [principal / 100, interest / 100, (principal + interest) / 100, row.id]);
        }
      }
      // leave a visible audit trail of *why* the balance moved - shown interleaved with the schedule and
      // on the printed/reprinted copy, so a member or employee can see exactly when and by how much
      await c.query(
        `INSERT INTO public.loan_balance_adjustments (loan_id,payment_id,amount,description) VALUES ($1,$2,$3,'Excess Payment')`,
        [loan.id, payment.id, -(principalReduction / 100)],
      );
    } else if (excessDestination.type === 'deposit') {
      if (excessDestination.product_code === 'LOANS-PREP') {
        // Loans Prep only makes sense once THIS loan is actually finished, and when there's no other
        // active loan of the member's that the money could be put to more immediate use on instead.
        if (future.length) throw new AppError(400, 'Loans Prep is only available once this loan is fully paid off - choose another destination for now.');
        const otherActive = await one(c, `SELECT id FROM public.loans WHERE financial_info_id = $1 AND id <> $2 AND status NOT IN ('COMPLETED','CANCELLED') LIMIT 1`, [loan.financial_info_id, loan.id]);
        if (otherActive) throw new AppError(400, 'This member has another active loan - apply the excess to that loan instead of Loans Prep.');
      }
      excessDeposit = await creditDepositByProductCode(
        c,
        { financial_info_id: loan.financial_info_id, product_code: excessDestination.product_code, amount: excess / 100, ref_prefix: 'LNEXCS', description: `Excess payment - loan ${loan.loan_reference}` },
        employeeId,
        processedAt,
      );
    } else {
      if (excessDestination.loan_id === loan.id) throw new AppError(400, 'Choose a different loan for the excess - this is the same loan');
      const target = await one(c, `SELECT financial_info_id FROM public.loans WHERE id = $1`, [excessDestination.loan_id]);
      if (!target || target.financial_info_id !== loan.financial_info_id) throw new AppError(400, 'That loan does not belong to this member');
      excessLoan = await settleLoanPayment(c, excessDestination.loan_id, excess, employeeId, processedAt, paymentMethod, 'PAY', null);
    }
  }

  const outstandingCents = Math.max(0, cents(loan.outstanding_principal) - pri0 - principalReduction);
  const loanComplete = outstandingCents === 0;
  const status = loanComplete ? 'COMPLETED' : loan.status === 'DISBURSED' ? 'ACTIVE' : loan.status;
  const updatedLoan = await one(
    c,
    `UPDATE public.loans SET outstanding_principal=$1, prepaid_credit=0, status=$2, updated_at=now() WHERE id=$3 RETURNING *`,
    [outstandingCents / 100, status, loan.id],
  );
  return { payment, loan: updatedLoan, excess_deposit: excessDeposit, excess_loan: excessLoan };
}

/**
 * Recomputes penalty_due for every overdue, unpaid-or-partially-paid installment and flags it OVERDUE.
 * Rule: a 7-day grace period from the due date, then a 1% (of whatever principal + interest is still
 * owed on that installment) penalty per day it stays unpaid, growing every day after that. Always
 * recalculated fresh from how many days overdue it is - never stacked on top of itself - so running
 * this more than once a day is harmless. Run daily via a scheduler, or call POST /loans/schedules/mark-overdue.
 */
export async function accruePenalties(db: Pool) {
  const due = await rows(
    db,
    `SELECT s.id, s.principal_due, s.interest_due, (CURRENT_DATE - s.due_date) AS days_overdue, COALESCE(x.pp,0) AS pp, COALESCE(x.ip,0) AS ip
       FROM public.loan_schedules s
       LEFT JOIN (SELECT a.schedule_id, SUM(a.principal_paid) pp, SUM(a.interest_paid) ip
                    FROM public.loan_payment_allocations a JOIN public.loan_payments p ON p.id = a.payment_id
                   WHERE p.status = 'POSTED' GROUP BY a.schedule_id) x ON x.schedule_id = s.id
      WHERE s.due_date < CURRENT_DATE AND s.status IN ('UNPAID', 'PARTIALLY_PAID', 'OVERDUE')`,
  );
  const GRACE_DAYS = 7;
  let updated = 0;
  for (const s of due) {
    const penaltyDays = Math.max(0, Number(s.days_overdue) - GRACE_DAYS);
    const stillOwed = Math.max(0, Number(s.principal_due) - Number(s.pp)) + Math.max(0, Number(s.interest_due) - Number(s.ip));
    const penalty = Math.round(stillOwed * 0.01 * penaltyDays * 100) / 100;
    await db.query(`UPDATE public.loan_schedules SET status='OVERDUE', penalty_due=$1::numeric, total_due=principal_due+interest_due+$1::numeric WHERE id=$2`, [penalty, s.id]);
    updated++;
  }
  return { updated };
}
export const markOverdue = accruePenalties;
