-- 011_loan_approval_chain.sql
--
-- Adds the 3-tier "Approved By" chain to loan applications (and the loan it becomes):
--   1) Approved By 1 - whoever is filing the application (or, when a loans supervisor files it,
--      whoever that supervisor chooses to put here instead - themselves or another Loan Account)
--   2) Approved By 2 - the Loans Supervisor (the filer, if the filer IS the supervisor; otherwise
--      whichever supervisor created the filer's regular Loan Account)
--   3) Approved By 3 - the General Manager, only shown/required when the requested amount is
--      PHP 50,000 or more. A new 'gm' employee role is used for this account (no DB change needed:
--      emp_sys_acct.role is already a free-text varchar).
--
-- Applications of PHP 50,000+ now pass through a new PENDING_GM_APPROVAL status between
-- UNDER_REVIEW and APPROVED: a loans supervisor/approver who tries to approve one of these moves it
-- to PENDING_GM_APPROVAL instead of approving it outright; only the GM (via GM_APPROVE / GM_REJECT)
-- can take it from there to APPROVED (which is what creates the `loans` row) or REJECTED.
-- Applications under PHP 50,000 are not affected: APPROVED still goes straight to APPROVED as before.

ALTER TABLE public.loan_applications
  ADD COLUMN IF NOT EXISTS approved_by_1_id uuid REFERENCES public.employee_profiles(id),
  ADD COLUMN IF NOT EXISTS approved_by_2_id uuid REFERENCES public.employee_profiles(id),
  ADD COLUMN IF NOT EXISTS approved_by_3_id uuid REFERENCES public.employee_profiles(id),
  ADD COLUMN IF NOT EXISTS gm_required      boolean NOT NULL DEFAULT false;

ALTER TABLE public.loans
  ADD COLUMN IF NOT EXISTS approved_by_1_id uuid REFERENCES public.employee_profiles(id),
  ADD COLUMN IF NOT EXISTS approved_by_2_id uuid REFERENCES public.employee_profiles(id),
  ADD COLUMN IF NOT EXISTS approved_by_3_id uuid REFERENCES public.employee_profiles(id),
  ADD COLUMN IF NOT EXISTS gm_required      boolean NOT NULL DEFAULT false;

-- existing applications already worth >= 50,000 are flagged so the Approved Loans page can
-- immediately show them if they are still mid-workflow (harmless for already-finished ones)
UPDATE public.loan_applications SET gm_required = true WHERE requested_amount >= 50000 AND NOT gm_required;

ALTER TABLE public.loan_applications DROP CONSTRAINT IF EXISTS chk_application_status;
ALTER TABLE public.loan_applications ADD CONSTRAINT chk_application_status
  CHECK (status IN ('PENDING', 'UNDER_REVIEW', 'PENDING_GM_APPROVAL', 'APPROVED', 'REJECTED', 'CANCELLED'));
