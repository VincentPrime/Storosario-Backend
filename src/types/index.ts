import type { Pool } from 'pg';
import type { BranchConfig } from '../config/branches';

export type EmployeeRole = 'loans' | 'accounting' | 'teller' | 'gm' | 'admin' | 'superadmin' | 'marketing';
export type LoanLevel = 'supervisor' | 'regular';
export type LoanAccess = 'supervisor' | 'process' | 'release' | 'both';
export type CashAccess = 'supervisor' | 'withdraw' | 'deposit' | 'both';

export interface AuthUser {
  id: string; // users_acct.user_id (member) or emp_sys_acct.id (employee)
  type: 'member' | 'employee';
  username: string;
  branch: string; // HOME branch code: the database this account lives in
  role?: EmployeeRole;
  employeeId?: string | null; // employee_profiles.id (same id in every branch database)
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: AuthUser;
      /** Branch the user is working in (superadmin can switch it with the X-Branch header). */
      activeBranch: BranchConfig;
      /** Branch whose database holds the data this request touches (can differ from activeBranch). */
      branch: BranchConfig;
      /** Connection pool of `branch`. */
      db: Pool;
    }
  }
}
