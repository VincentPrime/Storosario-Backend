import { Request } from 'express';
import { Pool, PoolClient } from 'pg';
import { fanOut, one, rows, withTransaction } from '../config/db';
import { AppError } from '../utils/AppError';
import { buildUpdate, cents, genRef, paging, today } from '../utils/helpers';
import { buildSchedule, diminishingMonthlyCents } from '../utils/loanCalc';
import { previewPayments } from '../utils/loanPreview';
import { creditDepositByProductCode, creditLoanDisbursement } from './deposit.service';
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

/** What the member would pay, for monthly, semi-monthly and weekly payments. Nothing is saved. */
export async function previewLoan(db: Pool, d: { loan_product_id: string; amount: number; term: number }) {
  const p = await one(db, `SELECT * FROM public.loan_products WHERE id = $1`, [d.loan_product_id]);
  assertApplicable(p, d.amount, d.term);
  return { product: { id: p.id, product_name: p.product_name, interest_rate: Number(p.interest_rate) }, amount: d.amount, term: d.term, rows: previewPayments(d.amount, Number(p.interest_rate), d.term) };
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

    const { approvedBy1Id, gmRequired, gm } = await resolveApprovers(c, employeeId, d.requested_amount, d.approved_by_1_id);
    let approvedBy3Id: string | null = null;
    if (gm) {
      await ensureShadowProfile(c, gm.branch_code, gm.id);
      approvedBy3Id = gm.id;
    }

    // filing an application submits it for review right away - there is no separate "Start Review" step
    // any more, so it starts life already in UNDER_REVIEW, ready and waiting in the Supervisor's queue.
    const app = await one(
      c,
      `INSERT INTO public.loan_applications
         (financial_info_id,loan_product_id,application_no,requested_amount,requested_term,payment_frequency,fixed_retention,processed_by,remarks,
          approved_by_1_id,approved_by_2_id,approved_by_3_id,gm_required,status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,NULL,$11,$12,'UNDER_REVIEW') RETURNING *`,
      [
        d.financial_info_id,
        d.loan_product_id,
        genRef('LA'),
        d.requested_amount,
        d.requested_term,
        d.payment_frequency ?? 'MONTHLY',
        d.fixed_retention ?? 2,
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
  return { ...a, history };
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
                                    payment_frequency,fixed_retention,approved_by_1_id,approved_by_2_id,approved_by_3_id,gm_required)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$5,'APPROVED_FOR_RELEASING',$10,$11,$12,$13,$14,$15) RETURNING *`,
        [
          app.id,
          app.financial_info_id,
          app.loan_product_id,
          genRef('LN'),
          app.requested_amount,
          p.interest_rate,
          p.interest_method_id,
          app.requested_term,
          today(),
          app.payment_frequency,
          app.fixed_retention,
          app.approved_by_1_id,
          updated.approved_by_2_id,
          approvedBy3Id,
          app.gm_required,
        ],
      );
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
async function scheduleWithBalances(db: Pool | PoolClient, loanId: string) {
  return rows(
    db,
    `WITH alloc AS (
       SELECT schedule_id, SUM(principal_paid) AS principal_paid FROM public.loan_payment_allocations GROUP BY schedule_id
     ), sched AS (
       SELECT ls.*, COALESCE(a.principal_paid, 0) AS row_principal_paid
         FROM public.loan_schedules ls LEFT JOIN alloc a ON a.schedule_id = ls.id
        WHERE ls.loan_id = $1
     )
     SELECT s.*,
            CASE WHEN s.row_principal_paid > 0
                 THEN (SELECT l.principal_amount FROM public.loans l WHERE l.id = $1) - SUM(s.row_principal_paid) OVER (ORDER BY s.installment_number)
                 ELSE NULL END AS balance_after
       FROM sched s
      ORDER BY s.installment_number`,
    [loanId],
  );
}

export async function getLoan(db: Pool, id: string) {
  const loan = await one(db, `SELECT * FROM public.loans WHERE id = $1`, [id]);
  if (!loan) throw new AppError(404, 'Loan not found');
  const schedule = await scheduleWithBalances(db, id);
  return { ...loan, schedule };
}

/**
 * The Truth-in-Lending disclosure CDA Memorandum Circular 2012-05 requires for every loan: the total
 * loan amount, the finance charge (total interest over the whole term), the net proceeds actually
 * released to the member, and the percentage the finance charge bears to the loan amount. This product
 * deducts nothing from the principal at disbursement, so net proceeds always equal the principal amount.
 *
 * Figures come straight from the loan's own persisted schedule (not re-derived from the product's
 * current rate), so this always matches exactly what the member was actually billed, even if the
 * product's rate changes later.
 */
export async function loanDisclosure(db: Pool, id: string) {
  const loan = await one(
    db,
    `SELECT l.id, l.loan_reference, l.principal_amount, l.interest_rate, l.term_months, l.loan_date, l.status,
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
  const netProceeds = principal;
  const totalPayable = principal + totalInterest;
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
    total_payable: totalPayable,
    net_proceeds: netProceeds,
    finance_charge_pct: financeChargePct,
  };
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
    if (loan.status !== 'APPROVED_FOR_RELEASING') throw new AppError(409, `Loan is ${loan.status}, only loans Approved for Releasing can be disbursed`);
    // The repayment schedule is only built for monthly payments so far. Refuse rather than silently build a wrong one.
    if (loan.payment_frequency && loan.payment_frequency !== 'MONTHLY')
      throw new AppError(409, 'Weekly and semi-monthly repayment schedules are not available yet. This loan cannot be disbursed until they are.');
    const method = /FLAT/i.test(loan.method_code) ? 'FLAT' : 'DIMINISHING';
    const start = today();
    const sched = buildSchedule(Number(loan.principal_amount), Number(loan.interest_rate), loan.term_months, start, method);
    for (const s of sched) {
      await c.query(
        `INSERT INTO public.loan_schedules (loan_id,installment_number,due_date,principal_due,interest_due,total_due) VALUES ($1,$2,$3,$4,$5,$6)`,
        [id, s.installment_number, s.due_date, s.principal_due, s.interest_due, s.total_due],
      );
    }
    const updated = await one(
      c,
      `UPDATE public.loans SET status='DISBURSED', loan_date=$1, maturity_date=$2, updated_at=now() WHERE id=$3 RETURNING *`,
      [start, sched[sched.length - 1].due_date, id],
    );
    const credit = await creditLoanDisbursement(c, { financial_info_id: loan.financial_info_id, amount: Number(loan.principal_amount), loan_reference: loan.loan_reference }, employeeId, processedAt);
    return { loan: updated, schedule: sched, credit };
  });
}

// ---- payments
export const listPayments = (db: Pool, loanId: string) =>
  rows(
    db,
    `SELECT p.*, COALESCE(json_agg(a.*) FILTER (WHERE a.id IS NOT NULL), '[]') AS allocations
       FROM public.loan_payments p LEFT JOIN public.loan_payment_allocations a ON a.payment_id = p.id
      WHERE p.loan_id = $1 GROUP BY p.id ORDER BY p.payment_date DESC`,
    [loanId],
  );

/**
 * Posts a payment. The CURRENT (oldest unpaid) installment is settled in the usual order:
 * penalty -> interest -> principal. No other schedule row's principal_due/interest_due/total_due is
 * ever touched here, and no future installment is ever marked paid early.
 *
 * Anything paid beyond the current installment's full due (the "excess") goes, per `d.excess_destination`:
 *   - { type: 'credit' } or left out (the default): kept on the loan itself as `prepaid_credit`, to be
 *     applied the same way (penalty -> interest -> principal) against the next installment that falls due.
 *   - { type: 'deposit', product_code }: swept immediately into that deposit product's account for this
 *     member (Savings, Share Capital, Special Deposit, or any other deposit-enabled product), opening the
 *     account if the member doesn't already have one - nothing is left as loan credit in that case.
 */
export async function recordPayment(db: Pool, d: any, employeeId: string, processedAt: string) {
  return withTransaction(db, async (c) => {
    const loan = await one(c, `SELECT * FROM public.loans WHERE id = $1 FOR UPDATE`, [d.loan_id]);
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

    // the cap: the full remaining balance of the loan exactly as currently billed (every row's
    // original principal_due/interest_due/penalty_due, unmodified) minus whatever credit is already
    // sitting on the loan from a previous overpayment
    const grandTotalRemaining = cur.pen + cur.int + cur.pri + future.reduce((t, l) => t + l.pen + l.int + l.pri, 0);
    const existingCredit = cents(loan.prepaid_credit);
    const newMoney = cents(d.amount_paid);
    if (newMoney > grandTotalRemaining - existingCredit) {
      throw new AppError(409, `Payment exceeds the remaining balance of ${((grandTotalRemaining - existingCredit) / 100).toFixed(2)}`);
    }

    const payment = await one(
      c,
      `INSERT INTO public.loan_payments (loan_id,payment_reference,amount_paid,payment_method,processed_by,processed_branch_code,status)
       VALUES ($1,$2,$3,$4,$5,$6,'POSTED') RETURNING *`,
      [loan.id, genRef('PAY'), d.amount_paid, d.payment_method ?? null, employeeId, processedAt],
    );

    // Settle the current (oldest unpaid) installment only: penalty -> interest -> principal. Any
    // prepaid credit already on the loan (from a past overpayment) is combined with this payment
    // first, so it is consumed in order as installments come due - but the schedule row's own
    // principal_due/interest_due/total_due are never changed, and no later row is ever touched here.
    let available = existingCredit + newMoney;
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

    // whatever is left over once the current installment is fully settled is the excess for THIS
    // payment. By default (or when the teller explicitly asks) it becomes/stays the loan's own running
    // credit, applied the same way against the next installment that falls due. If the teller instead
    // chose a deposit destination, it is swept straight into that deposit product (opening the account
    // if the member doesn't have one yet) and nothing is left as loan credit from this payment.
    const excess = available;
    const wantsDeposit = d.excess_destination?.type === 'deposit';
    let depositCredit: Awaited<ReturnType<typeof creditDepositByProductCode>> | null = null;
    let newCredit = excess;
    if (wantsDeposit && excess > 0) {
      depositCredit = await creditDepositByProductCode(
        c,
        { financial_info_id: loan.financial_info_id, product_code: d.excess_destination!.product_code, amount: excess / 100, ref_prefix: 'LNEXCS', description: `Excess payment - loan ${loan.loan_reference}` },
        employeeId,
        processedAt,
      );
      newCredit = 0;
    }

    const outstandingCents = Math.max(0, cents(loan.outstanding_principal) - pri0);
    const loanComplete = outstandingCents === 0 && !future.length;

    const status = loanComplete ? 'COMPLETED' : loan.status === 'DISBURSED' ? 'ACTIVE' : loan.status;
    const updatedLoan = await one(
      c,
      `UPDATE public.loans SET outstanding_principal=$1, prepaid_credit=$2, status=$3, updated_at=now() WHERE id=$4 RETURNING *`,
      [outstandingCents / 100, newCredit / 100, status, loan.id],
    );
    // the member's updated schedule, straight from the database, so the receipt dialog can offer it for
    // download/print without a second round trip - it reflects this payment and the remaining balance
    const schedule = await scheduleWithBalances(c, loan.id);
    return { payment, loan: { ...updatedLoan, schedule }, excess_deposit: depositCredit };
  });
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
