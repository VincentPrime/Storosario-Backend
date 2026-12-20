import { addDays, addMonths, today } from './helpers';
import { diminishingMonthlyCents } from './loanCalc';

export type Frequency = 'MONTHLY' | 'SEMI_MONTHLY' | 'WEEKLY';
const PER_MONTH: Record<Frequency, number> = { MONTHLY: 1, SEMI_MONTHLY: 2, WEEKLY: 4 };

export interface PreviewInstallment {
  installment_number: number;
  /** projected only - the real due dates are fixed when the loan is disbursed */
  due_date: string;
  principal: number;
  interest: number;
  payment: number;
  /** outstanding principal remaining right after this installment is paid */
  balance_after: number;
}

export interface PreviewRow {
  frequency: Frequency;
  installments: number;
  /** every installment, in order, with its own due date, running balance, and own payment amount -
   * since interest is recalculated every month, the payment amount is DIFFERENT on every row, not just
   * once a year; there is no "flat block" to summarize any more, so none is offered here */
  schedule: PreviewInstallment[];
  /** the very first payment - normally the largest, since the balance is at its highest then */
  first_payment: number;
  /** the last payment can differ by a few centavos (rounding is absorbed there) */
  final_payment: number;
  total_interest: number;
  total_payable: number;
  /** the amount actually released to the member, after Fixed Retention, Loan Insurance and Service Fee */
  net_proceeds: number;
  /** what the CDA Truth-in-Lending disclosure calls "the percentage that the finance charge bears to
   * the total amount of the loan" (total_interest / principal * 100) */
  finance_charge_pct: number;
  /** 'sheet' = follows the cooperative's computation sheet; 'provisional' = rule not confirmed yet */
  basis: 'sheet' | 'provisional';
}

/**
 * Payment preview for a loan, for each payment frequency. All maths in centavos.
 *
 * Interest follows the cooperative's Regular loan computation sheet (DEC.xlsx, verified against every term there),
 * via diminishingMonthlyCents() in loanCalc.ts - the same rule the real schedule is built with at disbursement,
 * and the rule required by CDA Memorandum Circular 2012-05 ("Rules Implementing the Truth in Lending Act"):
 * interest is charged only on the outstanding balance at the start of EVERY interest period (every month here),
 * not on the original principal for the whole term, and not re-averaged across a whole year at a time.
 *   - monthly interest rate = annual rate / 12 (9% a year -> 0.75% a month)
 *   - principal is paid in equal parts
 *   - every month's interest is its own fresh 0.75%-of-whatever-is-left-that-month figure, so the payment
 *     amount is slightly smaller every single month, not just once a year
 * Semi-monthly and weekly are PROVISIONAL: each month's principal and interest are split into 2 / 4 equal
 * sub-payments, until the cooperative confirms how those schedules are actually computed.
 *
 * Due dates are projected from `startDate` (today, by default) one period apart - they are only a preview.
 * The real due dates are fixed when the loan is approved and disbursed.
 */
export function previewPayments(principal: number, annualRatePct: number, months: number, startDate: string = today(), netDeductions = 0): PreviewRow[] {
  const monthly = diminishingMonthlyCents(principal, annualRatePct, months);
  const totalInterest = monthly.reduce((t, m) => t + m.interest, 0);
  const P = Math.round(principal * 100);

  const DAY_STEP: Record<Frequency, number> = { MONTHLY: 0, SEMI_MONTHLY: 15, WEEKLY: 7 };

  return (['MONTHLY', 'SEMI_MONTHLY', 'WEEKLY'] as Frequency[]).map((frequency) => {
    const per = PER_MONTH[frequency];
    const schedule: PreviewInstallment[] = [];
    let balance = P;
    let n = 0;

    monthly.forEach((m) => {
      // split this month's principal/interest into `per` equal sub-payments (per=1 for monthly)
      const prParts = splitEven(m.principal, per);
      const itParts = splitEven(m.interest, per);
      for (let k = 0; k < per; k++) {
        n++;
        balance -= prParts[k];
        schedule.push({
          installment_number: n,
          due_date: frequency === 'MONTHLY' ? addMonths(startDate, n) : addDays(startDate, DAY_STEP[frequency] * n),
          principal: prParts[k] / 100,
          interest: itParts[k] / 100,
          payment: (prParts[k] + itParts[k]) / 100,
          balance_after: Math.max(0, balance) / 100,
        });
      }
    });

    return {
      frequency,
      installments: schedule.length,
      schedule,
      first_payment: schedule[0].payment,
      final_payment: schedule[schedule.length - 1].payment,
      total_interest: totalInterest / 100,
      total_payable: (P + totalInterest) / 100,
      // Retention, Loan Insurance and Service Fee all come out before the member ever sees the money
      net_proceeds: Math.round((principal - netDeductions) * 100) / 100,
      finance_charge_pct: (totalInterest / P) * 100,
      basis: frequency === 'MONTHLY' ? 'sheet' : 'provisional',
    };
  });
}

/** splits a centavo amount into `n` as-equal-as-possible parts that sum back to the original exactly */
function splitEven(amountCents: number, n: number): number[] {
  const base = Math.floor(amountCents / n);
  const remainder = amountCents - base * n;
  return Array.from({ length: n }, (_, i) => base + (i < remainder ? 1 : 0));
}
