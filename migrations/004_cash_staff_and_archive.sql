-- Cash (teller) staff levels, same idea as loans:
--   cash_level   : 'supervisor' or 'regular'
--   can_deposit  : may post deposits (balance_direction = +1)
--   can_withdraw : may post withdrawals (balance_direction = -1)
ALTER TABLE public.emp_sys_acct
  ADD COLUMN IF NOT EXISTS cash_level varchar(20) CHECK (cash_level IN ('supervisor', 'regular')),
  ADD COLUMN IF NOT EXISTS can_deposit boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS can_withdraw boolean NOT NULL DEFAULT false;

-- Existing teller accounts keep today's behaviour (deposit and withdraw).
UPDATE public.emp_sys_acct SET cash_level = 'regular', can_deposit = true, can_withdraw = true
 WHERE role = 'teller' AND cash_level IS NULL;

-- Terminated employees are moved to the archive (archived_at set) before they can be deleted for good.
ALTER TABLE public.employee_profiles ADD COLUMN IF NOT EXISTS archived_at timestamptz;
