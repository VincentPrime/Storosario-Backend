export interface ScheduleRow {
  installment_number: number;
  due_date: string;
  principal_due: number;
  interest_due: number;
  total_due: number;
}

import { addMonths } from './helpers';

/**
 * The cooperative's "diminishing" rule: equal principal every month; interest is recalculated EVERY
 * month on whatever principal is still outstanding at the start of that month (true monthly
 * diminishing - a 9%-per-year product charges 0.75% of the remaining balance each month, and that
 * 0.75% bite gets smaller every month as the balance goes down). All amounts in centavos; the last
 * installment absorbs any rounding remainder so the total is exact.
 *
 * (Earlier versions of this function only recalculated once every 12 installments, averaging the
 * interest flat across each year-block. That block-stepped version is gone - every month now gets
 * its own, correctly-declining interest amount instead of a yearly-averaged one.)
 *
 * This is the single source of truth for that rule - both the real disbursed schedule (buildSchedule)
 * and the pre-application payment preview (loanPreview.ts) are built from it, so what a member is
 * shown before applying always matches what they are actually billed after disbursement.
 */
export function diminishingMonthlyCents(principalPesos: number, annualRatePct: number, months: number): { principal: number; interest: number }[] {
  const P = Math.round(principalPesos * 100);
  const monthlyRate = annualRatePct / 100 / 12;
  const part = Math.round(P / months);
  const out: { principal: number; interest: number }[] = [];

  let interestAssigned = 0;
  let interestTotalExact = 0;
  for (let i = 0; i < months; i++) {
    const isLast = i === months - 1;
    const principal = isLast ? P - part * (months - 1) : part;
    // outstanding balance at the START of this month, from the EXACT (unrounded) declining principal -
    // not from already-rounded prior installments, so rounding never compounds across the schedule
    const owed = (P * (months - i)) / months;
    const interestExact = owed * monthlyRate;
    interestTotalExact += interestExact;
    const interest = isLast ? 0 : Math.round(interestExact); // last installment's interest settled below so the total is exact
    out.push({ principal, interest });
    interestAssigned += interest;
  }
  out[months - 1].interest += Math.round(interestTotalExact) - interestAssigned;
  return out;
}

/**
 * Builds a monthly repayment schedule (all math in centavos, last installment absorbs rounding).
 * interest rate = annual percent. FLAT: interest on original principal; DIMINISHING: see diminishingMonthlyCents above.
 */
export function buildSchedule(
  principal: number,
  annualRatePct: number,
  months: number,
  start: string,
  method: 'FLAT' | 'DIMINISHING',
): ScheduleRow[] {
  const P = Math.round(principal * 100);
  const out: ScheduleRow[] = [];
  const push = (i: number, pr: number, it: number) =>
    out.push({
      installment_number: i,
      due_date: addMonths(start, i),
      principal_due: pr / 100,
      interest_due: it / 100,
      total_due: (pr + it) / 100,
    });

  if (method === 'FLAT') {
    const totalInt = Math.round(P * (annualRatePct / 100) * (months / 12));
    let pLeft = P;
    let iLeft = totalInt;
    for (let i = 1; i <= months; i++) {
      const last = i === months;
      const pr = last ? pLeft : Math.round(P / months);
      const it = last ? iLeft : Math.round(totalInt / months);
      pLeft -= pr;
      iLeft -= it;
      push(i, pr, it);
    }
  } else {
    const block = diminishingMonthlyCents(principal, annualRatePct, months);
    block.forEach((b, idx) => push(idx + 1, b.principal, b.interest));
  }
  return out;
}
