-- Branch ownership is now expressed by WHICH DATABASE a row lives in, so the branches table
-- and the 7 branch_id foreign keys are no longer needed.
-- Where a transaction was physically processed is still useful (cross-branch work),
-- so it is kept as a plain text code with no foreign key.

ALTER TABLE public.deposit_transactions ADD COLUMN IF NOT EXISTS processed_branch_code varchar(20);
ALTER TABLE public.loan_payments        ADD COLUMN IF NOT EXISTS processed_branch_code varchar(20);

UPDATE public.deposit_transactions t SET processed_branch_code = lower(b.branch_code)
  FROM public.branches b WHERE b.id = t.branch_id AND t.processed_branch_code IS NULL;
UPDATE public.loan_payments p SET processed_branch_code = lower(b.branch_code)
  FROM public.branches b WHERE b.id = p.branch_id AND p.processed_branch_code IS NULL;

-- Dropping a column also drops its foreign key and any index on it (e.g. idx_deposit_branch).
ALTER TABLE public.employee_profiles   DROP COLUMN IF EXISTS branch_id;
ALTER TABLE public.deposit_accounts    DROP COLUMN IF EXISTS branch_id;
ALTER TABLE public.deposit_transactions DROP COLUMN IF EXISTS branch_id;
ALTER TABLE public.loan_applications   DROP COLUMN IF EXISTS branch_id;
ALTER TABLE public.loans               DROP COLUMN IF EXISTS branch_id;
ALTER TABLE public.loan_payments       DROP COLUMN IF EXISTS branch_id;
ALTER TABLE public.journal_entries     DROP COLUMN IF EXISTS branch_id;

DROP TABLE IF EXISTS public.branches;
