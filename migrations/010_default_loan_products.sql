-- 010_default_loan_products.sql
-- backup.sql was a schema-only dump (no data), so every branch database's loan_interest_methods
-- and loan_products tables are empty. That is why the loan-application page's product dropdown
-- shows nothing for Regular or Character: those two loan PRODUCTS have never actually existed
-- as rows anywhere. This seeds them, using the interest rule already verified against DEC.xlsx
-- (9% per year, recalculated on the outstanding balance at the start of each 12-installment block
-- -- i.e. diminishing balance, not flat).
--
-- Safe to re-run: every insert is keyed on a unique code and skipped if that code already exists,
-- so if you already created a "Regular Loan" or "Character Loan" product yourself (or one with
-- these exact codes), this migration will not touch or duplicate it.

-- NOTE: this seeds the method the first time a branch database is migrated. If that branch has
-- already run this migration before the monthly-diminishing fix (see 014_diminishing_description_monthly.sql),
-- its existing row is untouched here (ON CONFLICT DO NOTHING) and gets corrected by migration 014 instead.
INSERT INTO public.loan_interest_methods (method_code, method_name, description)
VALUES ('DIMINISHING', 'Diminishing balance', 'Interest is recalculated every month on the outstanding principal at the start of that month (true monthly diminishing balance), per CDA Memorandum Circular 2012-05.')
ON CONFLICT (method_code) DO NOTHING;

-- Character Loan's own computation sheet was never provided, so it is seeded with the same
-- verified Regular-loan rule (9% p.a., diminishing) as a starting point. Edit its rate from the
-- Loans > Products tab once the real Character Loan figures are confirmed.
INSERT INTO public.loan_products (product_code, product_name, interest_method_id, interest_rate, minimum_amount, maximum_amount, maximum_term_months, allowed_terms, is_active)
SELECT 'REGULAR', 'Regular Loan', m.id, 9.0000, 0, NULL, 48, ARRAY[6, 12, 18, 24, 36, 48], true
FROM public.loan_interest_methods m WHERE m.method_code = 'DIMINISHING'
ON CONFLICT (product_code) DO NOTHING;

INSERT INTO public.loan_products (product_code, product_name, interest_method_id, interest_rate, minimum_amount, maximum_amount, maximum_term_months, allowed_terms, is_active)
SELECT 'CHARACTER', 'Character Loan', m.id, 9.0000, 0, NULL, 48, ARRAY[6, 12, 18, 24, 36, 48], true
FROM public.loan_interest_methods m WHERE m.method_code = 'DIMINISHING'
ON CONFLICT (product_code) DO NOTHING;
