-- 005_member_account_types.sql
-- Member account types: Savings, Special, Share Capital, Damayan (deposit-enabled), plus Time Deposit and Credit
-- (created, but not yet usable: their workflows are not defined).
-- Reuses the product codes your users_financial_summary view already depends on:
--   REG-SAV = Savings Deposit, SPEC-DEP = Special Deposit, SHARE = Share Capital Deposit.

-- 1) deposit_products: what an account type can do ---------------------------------------------
ALTER TABLE public.deposit_products
  ADD COLUMN IF NOT EXISTS account_suffix  varchar(5),                      -- used in account numbers: MOJ-000001-SAV
  ADD COLUMN IF NOT EXISTS deposit_enabled boolean  NOT NULL DEFAULT false, -- may the Deposit form credit this type?
  ADD COLUMN IF NOT EXISTS auto_open       boolean  NOT NULL DEFAULT false, -- opened automatically for every member
  ADD COLUMN IF NOT EXISTS min_deposit     numeric(15,2),                   -- NULL = no rule yet
  ADD COLUMN IF NOT EXISTS max_deposit     numeric(15,2),
  ADD COLUMN IF NOT EXISTS sort_order      smallint NOT NULL DEFAULT 100;

ALTER TABLE public.deposit_products
  ADD CONSTRAINT chk_deposit_limits CHECK (min_deposit IS NULL OR max_deposit IS NULL OR min_deposit <= max_deposit);

-- 2) the six account types (existing rows with the same code are kept, only renamed / ordered) ---
INSERT INTO public.deposit_products (product_code, product_name, description, account_suffix, sort_order) VALUES
  ('REG-SAV',  'Savings Deposit',       'Regular savings account',           'SAV', 1),
  ('SPEC-DEP', 'Special Deposit',       'Special deposit account',           'SPC', 2),
  ('SHARE',    'Share Capital Deposit', 'Member share capital',              'SHC', 3),
  ('DAMAYAN',  'Damayan Deposit',       'Damayan (mutual aid) deposit',      'DMY', 4),
  ('TIME-DEP', 'Time Deposit',          'Workflow not defined yet',          'TMD', 5),
  ('CREDIT',   'Credit',                'Workflow not defined yet',          'CRD', 6)
ON CONFLICT (product_code) DO NOTHING;

UPDATE public.deposit_products p SET product_name = v.name, account_suffix = v.suffix, sort_order = v.ord
  FROM (VALUES ('REG-SAV','Savings Deposit','SAV',1), ('SPEC-DEP','Special Deposit','SPC',2), ('SHARE','Share Capital Deposit','SHC',3),
               ('DAMAYAN','Damayan Deposit','DMY',4), ('TIME-DEP','Time Deposit','TMD',5), ('CREDIT','Credit','CRD',6)) AS v(code, name, suffix, ord)
 WHERE p.product_code = v.code;

-- Deposit form rules (for now): PHP 20 minimum, PHP 100,000 maximum. Time Deposit / Credit stay NULL / disabled.
UPDATE public.deposit_products SET deposit_enabled = true, auto_open = true, min_deposit = 20, max_deposit = 100000
 WHERE product_code IN ('REG-SAV', 'SPEC-DEP', 'SHARE', 'DAMAYAN');

-- 3) transaction types the Deposit / Withdrawal forms use ----------------------------------------
INSERT INTO public.deposit_transaction_types (transaction_code, transaction_name, description, balance_direction) VALUES
  ('DEPOSIT',    'Deposit',    'Cash deposit',    1),
  ('WITHDRAWAL', 'Withdrawal', 'Cash withdrawal', -1)
ON CONFLICT (transaction_code) DO NOTHING;

-- 4) give every EXISTING member the auto-open accounts (new members get them when registered) -----
INSERT INTO public.deposit_accounts (financial_info_id, product_id, account_number)
SELECT fi.id, dp.id, p.acct_no || '-' || dp.account_suffix
  FROM public.users_financial_info fi
  JOIN public.users_info_profile p ON p.id = fi.users_id
  CROSS JOIN public.deposit_products dp
 WHERE dp.auto_open AND dp.is_active AND dp.account_suffix IS NOT NULL AND p.acct_no IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM public.deposit_accounts da WHERE da.financial_info_id = fi.id AND da.product_id = dp.id AND da.status <> 'CLOSED')
ON CONFLICT (account_number) DO NOTHING;

-- 5) one open account per member per type (skipped with a notice if old test data has duplicates) ---
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.deposit_accounts WHERE status <> 'CLOSED' GROUP BY financial_info_id, product_id HAVING count(*) > 1) THEN
    RAISE NOTICE 'Duplicate open accounts exist for the same member and type: unique index NOT created. Close the duplicates, then create uq_deposit_account_member_product manually.';
  ELSE
    CREATE UNIQUE INDEX IF NOT EXISTS uq_deposit_account_member_product
      ON public.deposit_accounts (financial_info_id, product_id) WHERE status <> 'CLOSED';
  END IF;
END $$;

-- 6) member summary view: the same 9 columns as before + Damayan and Time Deposit totals -----------
CREATE OR REPLACE VIEW public.users_financial_summary AS
 SELECT fi.id AS financial_info_id,
    u.id AS users_id,
    u.firstname,
    u.lastname,
    u.acct_no,
    COALESCE(( SELECT sum((dt.amount * (dtt.balance_direction)::numeric))
           FROM public.deposit_accounts da
             JOIN public.deposit_products dp ON dp.id = da.product_id
             JOIN public.deposit_transactions dt ON dt.account_id = da.id
             JOIN public.deposit_transaction_types dtt ON dtt.id = dt.transaction_type_id
          WHERE da.financial_info_id = fi.id AND dp.product_code::text = 'REG-SAV' AND dt.status::text = 'POSTED' AND da.status::text <> 'CLOSED'), (0)::numeric) AS total_savings,
    COALESCE(( SELECT sum((dt.amount * (dtt.balance_direction)::numeric))
           FROM public.deposit_accounts da
             JOIN public.deposit_products dp ON dp.id = da.product_id
             JOIN public.deposit_transactions dt ON dt.account_id = da.id
             JOIN public.deposit_transaction_types dtt ON dtt.id = dt.transaction_type_id
          WHERE da.financial_info_id = fi.id AND dp.product_code::text = 'SPEC-DEP' AND dt.status::text = 'POSTED' AND da.status::text <> 'CLOSED'), (0)::numeric) AS total_special_deposit,
    COALESCE(( SELECT sum((dt.amount * (dtt.balance_direction)::numeric))
           FROM public.deposit_accounts da
             JOIN public.deposit_products dp ON dp.id = da.product_id
             JOIN public.deposit_transactions dt ON dt.account_id = da.id
             JOIN public.deposit_transaction_types dtt ON dtt.id = dt.transaction_type_id
          WHERE da.financial_info_id = fi.id AND dp.product_code::text = 'SHARE' AND dt.status::text = 'POSTED' AND da.status::text <> 'CLOSED'), (0)::numeric) AS total_share_capital,
    COALESCE(( SELECT sum(l.outstanding_principal) FROM public.loans l
          WHERE l.financial_info_id = fi.id AND l.status::text = ANY (ARRAY['DISBURSED','ACTIVE','DEFAULTED'])), (0)::numeric) AS total_outstanding_loans,
    COALESCE(( SELECT sum((dt.amount * (dtt.balance_direction)::numeric))
           FROM public.deposit_accounts da
             JOIN public.deposit_products dp ON dp.id = da.product_id
             JOIN public.deposit_transactions dt ON dt.account_id = da.id
             JOIN public.deposit_transaction_types dtt ON dtt.id = dt.transaction_type_id
          WHERE da.financial_info_id = fi.id AND dp.product_code::text = 'DAMAYAN' AND dt.status::text = 'POSTED' AND da.status::text <> 'CLOSED'), (0)::numeric) AS total_damayan_deposit,
    COALESCE(( SELECT sum((dt.amount * (dtt.balance_direction)::numeric))
           FROM public.deposit_accounts da
             JOIN public.deposit_products dp ON dp.id = da.product_id
             JOIN public.deposit_transactions dt ON dt.account_id = da.id
             JOIN public.deposit_transaction_types dtt ON dtt.id = dt.transaction_type_id
          WHERE da.financial_info_id = fi.id AND dp.product_code::text = 'TIME-DEP' AND dt.status::text = 'POSTED' AND da.status::text <> 'CLOSED'), (0)::numeric) AS total_time_deposit
   FROM public.users_financial_info fi
     JOIN public.users_info_profile u ON u.id = fi.users_id;
