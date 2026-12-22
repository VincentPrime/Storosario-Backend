import { z } from 'zod';

const uuid = z.string().uuid();
const money = z.number().nonnegative();
export const roleEnum = z.enum(['loans', 'accounting', 'teller', 'gm', 'admin', 'superadmin', 'marketing']);

export const loginSchema = z.object({ username: z.string().min(1), password: z.string().min(1) });

const imageData = z
  .string()
  .regex(/^data:image\/(png|jpeg|webp);base64,/, 'Upload a PNG, JPEG or WebP image')
  .max(3_000_000, 'The image is too large');

/** users_addi_info. Valid IDs are plain text (ID type + number). */
export const memberAdditional = z
  .object({
    occupation: z.string().max(200),
    occu_position: z.string().max(200),
    serv_years: z.string().max(50),
    income: z.string().max(100),
    comp_name: z.string().max(100),
    emergency_contact: z.string().max(100),
    valid_id_1: z.string().max(100),
    id_no_1: z.string().max(50),
    valid_id_2: z.string().max(100),
    id_no_2: z.string().max(50),
  })
  .partial();

export const memberCreate = z.object({
  firstname: z.string().min(1).max(30),
  lastname: z.string().min(1).max(30),
  middlename: z.string().max(30).optional(),
  birthday: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  phone_number: z.string().max(20).optional(),
  address: z.string().optional(),
  sex: z.string().max(20).optional(),
  religion: z.string().max(100).optional(),
  civil_status: z.string().max(30).optional(),
  birth_place: z.string().max(200).optional(),
  profile_pict: imageData.optional(),
  signature_pict: imageData.optional(),
  additional: memberAdditional.optional(),
  username: z.string().min(3).max(20),
  email: z.string().email(),
  password: z.string().min(8),
});
export const memberUpdate = memberCreate
  .pick({ firstname: true, lastname: true, middlename: true, birthday: true, phone_number: true, address: true, sex: true, religion: true, civil_status: true, birth_place: true, profile_pict: true, signature_pict: true, additional: true })
  .partial();

export const loanAccessEnum = z.enum(['supervisor', 'process', 'release', 'both']);
export const cashAccessEnum = z.enum(['supervisor', 'withdraw', 'deposit', 'both']);

export const employeeCreate = z
  .object({
  employee_no: z.string().min(1).max(30),
  firstname: z.string().min(1).max(100),
  lastname: z.string().min(1).max(100),
  middlename: z.string().max(100).optional(),
  position: z.string().max(100).optional(),
  username: z.string().min(3).max(255),
  password: z.string().min(8),
  role: roleEnum,
  loan_access: loanAccessEnum.optional(),
  cash_access: cashAccessEnum.optional(),
  })
  .refine((d) => d.role !== 'loans' || !!d.loan_access, { message: 'Choose a loans access level', path: ['loan_access'] })
  .refine((d) => d.role !== 'teller' || !!d.cash_access, { message: 'Choose a cash access level', path: ['cash_access'] });
export const employeeUpdate = z
  .object({
    firstname: z.string().max(100),
    lastname: z.string().max(100),
    middlename: z.string().max(100),
    position: z.string().max(100),
    employment_status: z.string().max(30),
  })
  .partial();
export const employeeAccountUpdate = z.object({ role: roleEnum.optional(), password: z.string().min(8).optional(), loan_access: loanAccessEnum.optional(), cash_access: cashAccessEnum.optional() });

export const employeeDelete = z
  .object({ ids: z.array(uuid).min(1).max(200).optional(), all: z.boolean().optional() })
  .refine((d) => d.all || !!d.ids?.length, { message: 'Select employees, or choose delete all' });

export const cashStaffCreate = z.object({
  employee_no: z.string().min(1).max(30),
  firstname: z.string().min(1).max(100),
  lastname: z.string().min(1).max(100),
  middlename: z.string().max(100).optional(),
  position: z.string().max(100).optional(),
  username: z.string().min(3).max(255),
  password: z.string().min(8),
  cash_access: z.enum(['withdraw', 'deposit', 'both']),
});
export const cashStaffUpdate = z
  .object({
    firstname: z.string().max(100),
    lastname: z.string().max(100),
    middlename: z.string().max(100),
    position: z.string().max(100),
    employment_status: z.enum(['ACTIVE', 'INACTIVE']),
    password: z.string().min(8),
    cash_access: z.enum(['withdraw', 'deposit', 'both']),
  })
  .partial();

export const loanStaffCreate = z.object({
  employee_no: z.string().min(1).max(30),
  firstname: z.string().min(1).max(100),
  lastname: z.string().min(1).max(100),
  middlename: z.string().max(100).optional(),
  position: z.string().max(100).optional(),
  username: z.string().min(3).max(255),
  password: z.string().min(8),
  loan_access: z.enum(['process', 'release', 'both']),
});
export const loanStaffUpdate = z
  .object({
    firstname: z.string().max(100),
    lastname: z.string().max(100),
    middlename: z.string().max(100),
    position: z.string().max(100),
    employment_status: z.enum(['ACTIVE', 'INACTIVE']),
    password: z.string().min(8),
    loan_access: z.enum(['process', 'release', 'both']),
  })
  .partial();

export const depositProductCreate = z.object({
  product_code: z.string().min(1).max(30),
  product_name: z.string().min(1).max(100),
  description: z.string().optional(),
  minimum_balance: money.optional(),
  interest_rate: money.optional(),
});
export const depositProductUpdate = depositProductCreate.partial().extend({ is_active: z.boolean().optional() });
export const txnTypeCreate = z.object({
  transaction_code: z.string().min(1).max(30),
  transaction_name: z.string().min(1).max(100),
  description: z.string().optional(),
  balance_direction: z.union([z.literal(-1), z.literal(0), z.literal(1)]),
});
export const depositAccountOpen = z.object({ financial_info_id: uuid, product_id: uuid });
export const depositAccountStatus = z.object({ status: z.enum(['ACTIVE', 'INACTIVE', 'CLOSED', 'FROZEN']) });
/** Cash deposit into one of a member's accounts. deposit_type is the product code (e.g. REG-SAV). */
export const memberDeposit = z.object({
  financial_info_id: uuid,
  deposit_type: z.string().min(1).max(30),
  amount: z.number().positive(),
  reference_no: z.string().trim().min(1, 'Reference no. is required').max(50),
});
/** Cash withdrawal. Only account types flagged withdraw_enabled (Savings) are accepted; the default is Savings. */
export const memberWithdraw = z.object({
  financial_info_id: uuid,
  amount: z.number().positive(),
  reference_no: z.string().trim().min(1, 'Reference no. is required').max(50),
  withdraw_type: z.string().min(1).max(30).optional(),
});
export const depositTxnCreate = z.object({
  account_id: uuid,
  transaction_type_id: uuid,
  amount: z.number().positive(),
  description: z.string().optional(),
});

export const loanProductCreate = z.object({
  product_code: z.string().min(1).max(30),
  product_name: z.string().min(1).max(100),
  interest_method_id: uuid,
  interest_rate: money,
  minimum_amount: money.optional(),
  maximum_amount: money.optional(),
  maximum_term_months: z.number().int().positive().optional(),
  allowed_terms: z.array(z.number().int().min(1).max(120)).min(1).optional(),
});
export const loanProductUpdate = loanProductCreate.partial().extend({ is_active: z.boolean().optional() });
export const interestMethodCreate = z.object({
  method_code: z.string().min(1).max(30),
  method_name: z.string().min(1).max(100),
  description: z.string().optional(),
});
export const applicationCreate = z.object({
  financial_info_id: uuid,
  loan_product_id: uuid,
  requested_amount: z.number().positive(),
  requested_term: z.number().int().positive(),
  payment_frequency: z.enum(['MONTHLY', 'WEEKLY', 'SEMI_MONTHLY']).default('MONTHLY'),
  // Fixed Retention is always 2% - the RATE can no longer be chosen. Only the resulting peso amount can be
  // overridden (defaults to 2% of requested_amount, computed server-side, when this is left out).
  retention_amount: z.number().min(0, 'Cannot be negative').optional(),
  // Savings3/Life Insurance defaults to ₱1,000 server-side when left out; may be set to any amount from
  // 0 up (0 included - "the Loan Releaser should be able to... set it to ₱0 when necessary").
  life_insurance_amount: z.number().min(0, 'Cannot be negative').optional(),
  // Only honored when the filer is a loans supervisor choosing someone else as "Approved By" #1;
  // everyone else always gets their own name there, regardless of what is sent.
  approved_by_1_id: uuid.optional(),
  remarks: z.string().optional(),
});
/** Co-Maker: record-keeping only - a snapshot of the member and their balances at the moment they were
 *  picked, since they may live in a different branch's database than this application. */
export const coMakerCreate = z.object({
  co_maker_financial_info_id: uuid,
  co_maker_branch_code: z.string().min(1).max(20),
  co_maker_name: z.string().min(1).max(200),
  co_maker_acct_no: z.string().max(50).optional(),
  co_maker_special_deposit: z.number().optional(),
  co_maker_share_capital: z.number().optional(),
  co_maker_savings: z.number().optional(),
});

export const applicationAction = z.object({
  action: z.enum(['APPROVED', 'REJECTED', 'CANCELLED', 'GM_APPROVE', 'GM_REJECT']),
  remarks: z.string().optional(),
});
/** Loan Releaser review/correction, right before release - only the computed peso AMOUNTS can be
 *  corrected (never the rates/provider, which stay rule-driven), and only while still Approved for Releasing. */
export const loanDeductionsUpdate = z.object({
  retention_amount: money.optional(),
  insurance_amount: money.optional(),
  service_fee_amount: money.optional(),
  savings_deposit_amount: money.optional(),
  life_insurance_amount: money.optional(),
});

/** Loan Payoff Using Another Loan: zero out THIS loan's remaining principal and fold it into to_loan_id
 *  (the member's other loan) - only the remaining principal moves, any remaining interest is waived. */
export const loanBalanceTransfer = z.object({ to_loan_id: uuid });

export const loanPaymentCreate = z.object({
  loan_id: uuid,
  amount_paid: z.number().positive(),
  payment_method: z.string().max(30).optional(),
  // Whenever a payment includes more than the current installment needs, the teller says where that
  // excess goes: 'balance' lowers THIS loan's own remaining principal and recalculates the installments
  // still ahead; 'deposit' banks it in one of the member's deposit products (Savings, Share Capital,
  // Special Deposit, Damayan Deposit, or Loans Prep); 'loan' applies it straight onto another of the
  // member's active loans as an immediate payment there. Required whenever there IS an excess - the
  // backend rejects with a clear error (and no partial side effects) if it's missing.
  excess_destination: z.union([z.object({ type: z.literal('balance') }), z.object({ type: z.literal('deposit'), product_code: z.string().min(1) }), z.object({ type: z.literal('loan'), loan_id: uuid })]).optional(),
});

export const coaCreate = z.object({
  account_code: z.string().min(1).max(30),
  account_name: z.string().min(1).max(150),
  account_type: z.enum(['ASSET', 'LIABILITY', 'EQUITY', 'REVENUE', 'EXPENSE']),
  parent_account_id: uuid.optional(),
});
export const coaUpdate = coaCreate.partial().extend({ is_active: z.boolean().optional() });
export const journalCreate = z.object({
  description: z.string().optional(),
  transaction_date: z.string().optional(),
  lines: z
    .array(z.object({ account_id: uuid, debit: money.default(0), credit: money.default(0), description: z.string().optional() }))
    .min(2),
});

export const roleCreate = z.object({ role_name: z.string().min(1).max(50), description: z.string().optional() });
export const permissionCreate = z.object({ permission_name: z.string().min(1).max(100), description: z.string().optional() });
export const rolePermissionAssign = z.object({ permission_id: uuid });
export const employeeRoleAssign = z.object({ role_id: uuid });

/** Superadmin sets a new password for a member. */
export const memberPassword = z.object({ password: z.string().min(8, 'At least 8 characters').max(100) });

/** Payment preview while filling in a loan application. */
export const loanPreview = z.object({
  loan_product_id: uuid,
  amount: z.number().positive(),
  term: z.number().int().positive(),
  financial_info_id: uuid,
});
