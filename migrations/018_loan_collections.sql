-- Service Fee and Loan Insurance (CISP/PARAMOUNT) were, as of the previous patch, only ever stored as
-- columns on the loan itself (insurance_amount/service_fee_amount) - correct for computing net proceeds,
-- but with no ledger trail of their own and no way for Accounting to see them separated out by category.
-- This adds that: a dedicated collection entry per deduction, created automatically at release, visible on
-- the member's own ledger for transaction history, but never touching any deposit product's balance
-- (Savings, Special Deposit, Share Capital, ...) - these are collected amounts, not deposits.

CREATE TABLE public.loan_collection_entries (
  id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
  loan_id uuid NOT NULL REFERENCES public.loans(id),
  financial_info_id uuid NOT NULL,
  -- CISP and PARAMOUNT are both "Loan Insurance" - kept as two categories because the cooperative tracks
  -- their accumulated collections separately (different insurer, different rate table).
  collection_type varchar(20) NOT NULL CHECK (collection_type IN ('SERVICE_FEE', 'CISP', 'PARAMOUNT')),
  amount numeric(15,2) NOT NULL,
  rate_pct numeric(5,2),
  collected_at timestamptz NOT NULL DEFAULT now(),
  processed_by uuid REFERENCES public.employee_profiles(id)
);

CREATE INDEX idx_loan_collection_entries_type ON public.loan_collection_entries(collection_type);
CREATE INDEX idx_loan_collection_entries_financial_info ON public.loan_collection_entries(financial_info_id);
