-- 009_loan_terms.sql
-- Regular and Character loans are loan PRODUCTS. Their terms are fixed: 6, 12, 18, 24, 36 or 48 months (never 60).
-- The allowed terms live on the product, so a different product can have a different list later without code changes.
ALTER TABLE public.loan_products
  ADD COLUMN IF NOT EXISTS allowed_terms integer[] NOT NULL DEFAULT ARRAY[6, 12, 18, 24, 36, 48];

ALTER TABLE public.loan_products
  ADD CONSTRAINT chk_loan_allowed_terms CHECK (cardinality(allowed_terms) > 0);

-- 48 months is the longest term for the existing products too.
UPDATE public.loan_products SET maximum_term_months = 48 WHERE maximum_term_months IS NULL OR maximum_term_months > 48;
