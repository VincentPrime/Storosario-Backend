-- 008_special_sweep_and_loan_fields.sql

-- 1) Automatic transfer rule, stored as data on the account type (not hard-coded):
--    "whenever this account's balance reaches <threshold>, move each full <threshold> to <target type>".
ALTER TABLE public.deposit_products
  ADD COLUMN IF NOT EXISTS sweep_to_product_code varchar(30),
  ADD COLUMN IF NOT EXISTS sweep_threshold       numeric(15,2);

ALTER TABLE public.deposit_products
  ADD CONSTRAINT chk_deposit_sweep CHECK ((sweep_to_product_code IS NULL) = (sweep_threshold IS NULL) AND (sweep_threshold IS NULL OR sweep_threshold > 0));

-- Special Deposit -> Share Capital Deposit, every 1,000
UPDATE public.deposit_products SET sweep_to_product_code = 'SHARE', sweep_threshold = 1000 WHERE product_code = 'SPEC-DEP';

-- 2) An automatic transfer is two transactions (out of one account, into the other), each linked to the deposit that caused it.
ALTER TABLE public.deposit_transactions ADD COLUMN IF NOT EXISTS related_transaction_id uuid REFERENCES public.deposit_transactions(id);
CREATE INDEX IF NOT EXISTS idx_deposit_tx_related ON public.deposit_transactions (related_transaction_id) WHERE related_transaction_id IS NOT NULL;

-- 3) Transaction types used by the transfer. Inactive on purpose: the system uses them, staff cannot pick them by hand.
INSERT INTO public.deposit_transaction_types (transaction_code, transaction_name, description, balance_direction, is_active) VALUES
  ('TRANSFER_OUT', 'Transfer Out', 'Automatic transfer to another account of the same member', -1, false),
  ('TRANSFER_IN',  'Transfer In',  'Automatic transfer from another account of the same member',  1, false)
ON CONFLICT (transaction_code) DO NOTHING;
UPDATE public.deposit_transaction_types SET is_active = false WHERE transaction_code IN ('TRANSFER_OUT', 'TRANSFER_IN');

-- 4) Loan applications and loans: how often the member pays, and the Fixed Retention percentage (default 2%).
--    Existing rows become MONTHLY / 2.00.
ALTER TABLE public.loan_applications
  ADD COLUMN IF NOT EXISTS payment_frequency varchar(15) NOT NULL DEFAULT 'MONTHLY' CHECK (payment_frequency IN ('MONTHLY', 'WEEKLY', 'SEMI_MONTHLY')),
  ADD COLUMN IF NOT EXISTS fixed_retention   numeric(5,2) NOT NULL DEFAULT 2.00 CHECK (fixed_retention >= 0 AND fixed_retention <= 100);

ALTER TABLE public.loans
  ADD COLUMN IF NOT EXISTS payment_frequency varchar(15) NOT NULL DEFAULT 'MONTHLY' CHECK (payment_frequency IN ('MONTHLY', 'WEEKLY', 'SEMI_MONTHLY')),
  ADD COLUMN IF NOT EXISTS fixed_retention   numeric(5,2) NOT NULL DEFAULT 2.00 CHECK (fixed_retention >= 0 AND fixed_retention <= 100);
