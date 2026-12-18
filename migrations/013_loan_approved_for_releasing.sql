-- 013_loan_approved_for_releasing.sql
--
-- Supervisor approval no longer means the loan is ready to hand to the member - it means it is ready
-- for the Releasing account to actually disburse it. Renames that in-between status from the generic
-- "APPROVED" to the clearer "APPROVED_FOR_RELEASING", and carries forward any loan already sitting in
-- the old status so it doesn't silently vanish from the Releasing queue after this migration runs.

ALTER TABLE public.loans DROP CONSTRAINT IF EXISTS chk_loan_status;

UPDATE public.loans SET status = 'APPROVED_FOR_RELEASING' WHERE status = 'APPROVED';

ALTER TABLE public.loans ALTER COLUMN status SET DEFAULT 'APPROVED_FOR_RELEASING';

ALTER TABLE public.loans
  ADD CONSTRAINT chk_loan_status CHECK (status IN ('APPROVED_FOR_RELEASING', 'DISBURSED', 'ACTIVE', 'COMPLETED', 'DEFAULTED', 'CANCELLED'));
