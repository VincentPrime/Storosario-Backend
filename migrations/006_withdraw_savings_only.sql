-- Which account types may be withdrawn from. For now: Savings Deposit only.
-- (Change later with a plain UPDATE, e.g. enable Special Deposit: UPDATE public.deposit_products SET withdraw_enabled = true WHERE product_code = 'SPEC-DEP';)
ALTER TABLE public.deposit_products ADD COLUMN IF NOT EXISTS withdraw_enabled boolean NOT NULL DEFAULT false;
UPDATE public.deposit_products SET withdraw_enabled = true WHERE product_code = 'REG-SAV';
