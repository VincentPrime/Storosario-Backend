-- Loan deductions: Fixed Retention (now truly fixed at 2%, only the computed amount is editable), Loan
-- Insurance (CISP for members 64 and under, PARAMOUNT for 65-69, none for 70+), and Service Fee - all
-- computed from the requested amount and term (insurance also from the member's age) at application time,
-- shown to the loan officer before approval, carried onto the loan at approval, and actually deducted at
-- release: Retention still goes to the member's own Special Deposit account (same as before), while
-- Insurance and Service Fee are simply recorded/reported - never deposited anywhere - and all three reduce
-- the net amount credited to the member's Savings at disbursement.

-- 1) the rate tables themselves - small and editable without a redeploy, the same spirit as a loan
--    product's own interest_rate column.
CREATE TABLE IF NOT EXISTS public.loan_deduction_rates (
  id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
  deduction_type varchar(20) NOT NULL CHECK (deduction_type IN ('CISP', 'PARAMOUNT', 'SERVICE_FEE')),
  term_months integer NOT NULL,
  rate_pct numeric(5,2) NOT NULL,
  UNIQUE (deduction_type, term_months)
);

INSERT INTO public.loan_deduction_rates (deduction_type, term_months, rate_pct) VALUES
  ('CISP', 6, 0.70), ('CISP', 12, 1.00), ('CISP', 18, 1.50), ('CISP', 24, 2.00), ('CISP', 36, 3.00), ('CISP', 48, 4.00),
  ('PARAMOUNT', 6, 1.00), ('PARAMOUNT', 12, 1.20), ('PARAMOUNT', 18, 1.80), ('PARAMOUNT', 24, 2.40), ('PARAMOUNT', 36, 3.60), ('PARAMOUNT', 48, 4.80),
  ('SERVICE_FEE', 6, 1.00), ('SERVICE_FEE', 12, 1.50), ('SERVICE_FEE', 18, 2.00), ('SERVICE_FEE', 24, 2.50), ('SERVICE_FEE', 36, 3.00), ('SERVICE_FEE', 48, 3.00)
ON CONFLICT (deduction_type, term_months) DO NOTHING;

-- 2) the computed deduction snapshot, stored on the application (and carried onto the loan at approval, the
--    same way payment_frequency/fixed_retention already are) - so what was actually charged on a real loan
--    never silently drifts if the rate table is edited later.
ALTER TABLE public.loan_applications
  ADD COLUMN IF NOT EXISTS retention_amount     numeric(15,2),
  ADD COLUMN IF NOT EXISTS insurance_provider   varchar(20) CHECK (insurance_provider IN ('CISP', 'PARAMOUNT')),
  ADD COLUMN IF NOT EXISTS insurance_rate_pct   numeric(5,2),
  ADD COLUMN IF NOT EXISTS insurance_amount     numeric(15,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS service_fee_rate_pct numeric(5,2),
  ADD COLUMN IF NOT EXISTS service_fee_amount   numeric(15,2) NOT NULL DEFAULT 0;

ALTER TABLE public.loans
  ADD COLUMN IF NOT EXISTS retention_amount     numeric(15,2),
  ADD COLUMN IF NOT EXISTS insurance_provider   varchar(20) CHECK (insurance_provider IN ('CISP', 'PARAMOUNT')),
  ADD COLUMN IF NOT EXISTS insurance_rate_pct   numeric(5,2),
  ADD COLUMN IF NOT EXISTS insurance_amount     numeric(15,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS service_fee_rate_pct numeric(5,2),
  ADD COLUMN IF NOT EXISTS service_fee_amount   numeric(15,2) NOT NULL DEFAULT 0;

-- fixed_retention on existing rows becomes the one true rate (2%) - it was always meant to be this and was
-- never actually applied anywhere before now, so there is nothing real to preserve by leaving old values as-is.
UPDATE public.loan_applications SET fixed_retention = 2.00 WHERE fixed_retention IS DISTINCT FROM 2.00;
UPDATE public.loans SET fixed_retention = 2.00 WHERE fixed_retention IS DISTINCT FROM 2.00;

-- backfill retention_amount for existing rows so every application/loan has a sensible value even before
-- being re-saved (2% of the requested/principal amount, same formula applied going forward)
UPDATE public.loan_applications SET retention_amount = ROUND(requested_amount * 0.02, 2) WHERE retention_amount IS NULL;
UPDATE public.loans SET retention_amount = ROUND(principal_amount * 0.02, 2) WHERE retention_amount IS NULL;

-- 3) the new "Marketing" employee role - member registration and membership information only.
--    No DB-level enum/check to update: employee_role/emp_sys_acct.role has always been free text,
--    enforced at the application layer (roleEnum in schemas.ts, RoleRoute on the frontend).
