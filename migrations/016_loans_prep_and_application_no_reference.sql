-- The loan reference number is no longer its own generated value - it IS the application's own
-- application_no, reused throughout the whole process (processing, disbursement, repayment schedules,
-- payment records, printed documents). Backfill every already-disbursed/approved loan to match the
-- application it came from, so historical loans line up too.
UPDATE public.loans l
   SET loan_reference = la.application_no
  FROM public.loan_applications la
 WHERE la.id = l.application_id
   AND l.loan_reference <> la.application_no;

-- Loans Prep: a member's own deposit-style "holding" product for money that was left over when one of
-- their loans was paid off in full. It can be credited like any other deposit-enabled product (so it shows
-- up as a destination choice both on the loan payment screen and the plain Deposit form, in case a member
-- wants to top it up directly), but it is never teller-withdrawable (withdraw_enabled = false) - it is only
-- ever drawn down automatically, by the system, the moment the member takes out a new loan (see
-- disburseLoan in loan.service.ts), reducing that new loan's outstanding balance from day one while the
-- member still receives the full amount they asked for.
INSERT INTO public.deposit_products (product_code, product_name, description, account_suffix, sort_order, deposit_enabled, withdraw_enabled, auto_open)
VALUES ('LOANS-PREP', 'Loans Prep', 'Held for automatic use toward the member''s next loan', 'LNP', 7, true, false, false)
ON CONFLICT (product_code) DO NOTHING;
