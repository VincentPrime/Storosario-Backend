import bcrypt from 'bcryptjs';
import { fanOut, rows } from '../config/db';
import { AppError } from '../utils/AppError';

/** If nothing matched but some branch databases failed, say so instead of claiming the password is wrong. */
function failLogin(warnings: { branch: string; message: string }[]): never {
  if (warnings.length) {
    warnings.forEach((w) => console.error(`[login] branch "${w.branch}" failed: ${w.message}`));
    throw new AppError(503, `Could not check the ${warnings.map((w) => w.branch).join(', ')} database(s): ${warnings[0].message}`);
  }
  throw new AppError(401, 'Invalid credentials');
}
import { signToken } from '../utils/jwt';

/** Member login: finds the account in whichever branch database it lives in. */
export async function loginMember(username: string, password: string) {
  const { data, warnings } = await fanOut((pool) =>
    rows(pool, `SELECT user_id, username, password_hash, email FROM public.users_acct WHERE username = $1 OR email = $1`, [username]),
  );
  for (const a of data) {
    if (await bcrypt.compare(password, a.password_hash)) {
      const token = signToken({ id: a.user_id, type: 'member', username: a.username, branch: a.branch_code });
      return { token, user: { id: a.user_id, username: a.username, email: a.email, type: 'member', branch: a.branch_code } };
    }
  }
  failLogin(warnings);
}

/** Staff login: one account works everywhere; the account's home branch goes into the token. */
export async function loginEmployee(username: string, password: string) {
  const { data, warnings } = await fanOut((pool) =>
    rows(
      pool,
      `SELECT s.*, e.employment_status, e.firstname, e.lastname
         FROM public.emp_sys_acct s LEFT JOIN public.employee_profiles e ON e.id = s.employee_profile_id
        WHERE s.username = $1`,
      [username],
    ),
  );
  for (const s of data) {
    if (!(await bcrypt.compare(password, s.password_hash))) continue;
    if (s.employment_status && s.employment_status !== 'ACTIVE') throw new AppError(403, 'Employee account is not active');
    const token = signToken({ id: s.id, type: 'employee', username: s.username, role: s.role, employeeId: s.employee_profile_id, branch: s.branch_code });
    return {
      token,
      user: {
        id: s.id, username: s.username, role: s.role, employee_id: s.employee_profile_id, type: 'employee', branch: s.branch_code,
        name: `${s.firstname ?? ''} ${s.lastname ?? ''}`.trim(),
        loan_level: s.loan_level ?? null, can_process: s.can_process ?? false, can_approve: s.can_approve ?? false,
        cash_level: s.cash_level ?? null, can_deposit: s.can_deposit ?? false, can_withdraw: s.can_withdraw ?? false,
      },
    };
  }
  failLogin(warnings);
}
