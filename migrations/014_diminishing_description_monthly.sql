-- 014_diminishing_description_monthly.sql
-- Pure data fix, no schema change. The DIMINISHING interest method's description (shown to staff on the
-- Loans > Products tab) still described the OLD, now-removed once-per-12-installment-block computation.
-- The actual computation (diminishingMonthlyCents in loanCalc.ts) was corrected to recompute interest
-- every single month, matching CDA Memorandum Circular 2012-05's rule that interest is charged only on
-- the outstanding balance at the start of EACH interest period. This updates the stored description to
-- match, so what staff read on that screen matches what the system actually does.
UPDATE public.loan_interest_methods
   SET description = 'Interest is recalculated every month on the outstanding principal at the start of that month (true monthly diminishing balance), per CDA Memorandum Circular 2012-05.'
 WHERE method_code = 'DIMINISHING'
   AND description = 'Interest is recalculated on the outstanding principal at the start of each 12-installment block, not on the original amount for the whole term.';
