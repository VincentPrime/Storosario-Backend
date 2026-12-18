-- 012_loan_prepaid_credit.sql
--
-- Reverts the previous "overpayment rebalances the schedule" behaviour. An excess payment (paying
-- more than the current installment's full due) no longer touches any loan_schedules row - the
-- regular monthly principal_due/interest_due/total_due stay exactly as originally generated, for
-- every remaining installment, diminishing-balance recalculation included.
--
-- Instead the excess is kept as a running credit on the loan itself, and is automatically folded
-- into whatever installment is current the next time a payment is recorded against this loan - so
-- it ends up "reflected in the final payment calculation" without ever rewriting the schedule.

ALTER TABLE public.loans
  ADD COLUMN IF NOT EXISTS prepaid_credit numeric(14,2) NOT NULL DEFAULT 0;
