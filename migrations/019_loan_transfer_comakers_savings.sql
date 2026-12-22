-- Round G: Loan Payoff Using Another Loan (balance transfer between two of a member's own loans),
-- two new loan deductions (Savings Deposit 1%, Savings3/Life Insurance flat ₱1,000 editable), and
-- Co-Makers (record-keeping only - no holds, no deductions from the co-maker's own accounts).

-- 1) Savings Deposit (always 1%, never editable - same spirit as Fixed Retention) and Savings3/Life
--    Insurance (defaults to ₱1,000, the Loan Releaser can edit the amount down to ₱0 before release).
ALTER TABLE public.loan_applications
  ADD COLUMN IF NOT EXISTS savings_deposit_rate_pct numeric(5,2) NOT NULL DEFAULT 1.00,
  ADD COLUMN IF NOT EXISTS savings_deposit_amount   numeric(15,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS life_insurance_amount    numeric(15,2) NOT NULL DEFAULT 1000;

ALTER TABLE public.loans
  ADD COLUMN IF NOT EXISTS savings_deposit_rate_pct numeric(5,2) NOT NULL DEFAULT 1.00,
  ADD COLUMN IF NOT EXISTS savings_deposit_amount   numeric(15,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS life_insurance_amount    numeric(15,2) NOT NULL DEFAULT 1000;

-- Savings3/Life Insurance is collected/recorded under Accounting exactly like Service Fee and CISP/
-- PARAMOUNT already are (migration 018) - never deposited anywhere, just its own ledger line.
ALTER TABLE public.loan_collection_entries DROP CONSTRAINT IF EXISTS loan_collection_entries_collection_type_check;
ALTER TABLE public.loan_collection_entries ADD CONSTRAINT loan_collection_entries_collection_type_check
  CHECK (collection_type IN ('SERVICE_FEE', 'CISP', 'PARAMOUNT', 'LIFE_INSURANCE'));

-- 2) Loan Payoff Using Another Loan: a Cash/Teller account zeroes out loan A's remaining principal and
--    folds it straight into loan B's outstanding principal (B's remaining installments are then
--    re-amortized over B's own remaining term). Only the remaining PRINCIPAL moves - any remaining
--    interest on loan A is waived outright, per how the cooperative actually wants this to work.
CREATE TABLE IF NOT EXISTS public.loan_balance_transfers (
  id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
  from_loan_id uuid NOT NULL REFERENCES public.loans(id),
  to_loan_id   uuid NOT NULL REFERENCES public.loans(id),
  financial_info_id uuid NOT NULL,
  amount numeric(15,2) NOT NULL,
  processed_by uuid,
  processed_branch_code varchar(20),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_loan_balance_transfers_from ON public.loan_balance_transfers(from_loan_id);
CREATE INDEX IF NOT EXISTS idx_loan_balance_transfers_to ON public.loan_balance_transfers(to_loan_id);

-- 3) Co-Makers: purely informational record of who was added as a co-maker on a loan application - their
--    balances are shown at the time they're picked (for the loan officer's own reference) but nothing is
--    ever held, reserved, or deducted from the co-maker's own deposit accounts. Carried from the
--    application onto the resulting loan the same way the deduction snapshot already is.
-- The co-maker may be a member of a DIFFERENT branch database than the one this application/loan lives
-- in (there is no cross-branch member id to join against locally, the same reason staff "shadow" their
-- profile across branches for processed_by/approved_by - but there's no member-shadowing mechanism, and
-- none is needed here since this is read-only record-keeping) - so the member's name/account number/branch
-- are snapshotted at the moment they're added, exactly as they appeared in the search results then.
CREATE TABLE IF NOT EXISTS public.loan_co_makers (
  id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
  loan_application_id uuid REFERENCES public.loan_applications(id) ON DELETE CASCADE,
  loan_id uuid REFERENCES public.loans(id) ON DELETE CASCADE,
  co_maker_financial_info_id uuid NOT NULL,
  co_maker_branch_code varchar(20) NOT NULL,
  co_maker_name varchar(200) NOT NULL,
  co_maker_acct_no varchar(50),
  co_maker_special_deposit numeric(15,2),
  co_maker_share_capital numeric(15,2),
  co_maker_savings numeric(15,2),
  added_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (loan_application_id IS NOT NULL OR loan_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_loan_co_makers_app ON public.loan_co_makers(loan_application_id);
CREATE INDEX IF NOT EXISTS idx_loan_co_makers_loan ON public.loan_co_makers(loan_id);
