-- Audit trail of why a loan's balance/schedule changed outside the normal installment plan - currently
-- written only for excess payments that reduce the outstanding principal and trigger a schedule
-- recalculation (see settleLoanPayment in loan.service.ts). Shown interleaved with the repayment schedule
-- (by adjustment_date) in both the UI and the printed schedule.
CREATE TABLE IF NOT EXISTS public.loan_balance_adjustments (
  id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
  loan_id uuid NOT NULL REFERENCES public.loans(id),
  payment_id uuid REFERENCES public.loan_payments(id),
  amount numeric(15,2) NOT NULL,
  description varchar(100) NOT NULL DEFAULT 'Excess Payment',
  adjustment_date timestamptz DEFAULT now() NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_loan_balance_adjustments_loan_id ON public.loan_balance_adjustments(loan_id);

-- Loan reference numbers can now be assigned by staff at approval time instead of only ever being
-- auto-generated - enforce that two loans never end up sharing one (a staff-entered value is the only way
-- that could happen; genRef's random suffix has never collided in practice, but this closes the gap either way).
ALTER TABLE public.loans ADD CONSTRAINT loans_loan_reference_unique UNIQUE (loan_reference);
