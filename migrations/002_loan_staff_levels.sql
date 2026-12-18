-- Loans staff levels:
--   loan_level  : 'supervisor' (does everything, manages regular accounts) or 'regular'
--   can_process : may file / review / cancel applications
--   can_approve : may approve / reject applications and disburse loans
--   created_by  : the employee profile that created this login (supervisors manage only their own)
ALTER TABLE public.emp_sys_acct
  ADD COLUMN IF NOT EXISTS loan_level varchar(20) CHECK (loan_level IN ('supervisor', 'regular')),
  ADD COLUMN IF NOT EXISTS can_process boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS can_approve boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS created_by uuid REFERENCES public.employee_profiles(id);

-- Existing loans accounts keep today's behaviour (can do everything except manage staff).
UPDATE public.emp_sys_acct SET loan_level = 'regular', can_process = true, can_approve = true
 WHERE role = 'loans' AND loan_level IS NULL;

-- Staff can work in other branches. A "shadow" profile (same id as their home profile) is created
-- on demand in the other branch database so processed_by / audit foreign keys stay valid.
ALTER TABLE public.employee_profiles ADD COLUMN IF NOT EXISTS is_shadow boolean NOT NULL DEFAULT false;
