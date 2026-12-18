-- Member account numbers are PREFIX-000001, PREFIX-000002 ... (prefix is per branch, see src/config/branches.ts)
CREATE SEQUENCE IF NOT EXISTS public.member_acct_seq START 1;
