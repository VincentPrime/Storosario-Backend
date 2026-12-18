/**
 * Diagnoses a login problem without changing anything.
 *   npm run check-login -- <username> <password>
 * For every branch database it reports: does the account exist, is it active, does the password match.
 */
import bcrypt from 'bcryptjs';
import { BRANCHES } from '../config/branches';
import { closeAllPools, getPool } from '../config/db';

async function main() {
  const [username, password] = process.argv.slice(2);
  if (!username || !password) {
    console.log('Usage: npm run check-login -- <username> <password>');
    process.exit(1);
  }
  console.log(`\nChecking username "${username}" (${username.length} characters) in every branch database...\n`);

  for (const b of BRANCHES) {
    const tag = `[${b.code}] ${b.database}`;
    try {
      const pool = getPool(b.code);
      const exact = (
        await pool.query(
          `SELECT s.username, s.password_hash, s.role, e.employment_status
             FROM public.emp_sys_acct s LEFT JOIN public.employee_profiles e ON e.id = s.employee_profile_id
            WHERE s.username = $1`,
          [username],
        )
      ).rows;

      if (!exact.length) {
        const similar = (await pool.query(`SELECT username FROM public.emp_sys_acct WHERE lower(trim(username)) = lower(trim($1))`, [username])).rows;
        const all = (await pool.query(`SELECT username FROM public.emp_sys_acct ORDER BY username LIMIT 10`)).rows.map((r) => `"${r.username}"`);
        console.log(`${tag}: NO account with exactly that username.`);
        if (similar.length) console.log(`    but a similar one exists: ${similar.map((r) => `"${r.username}" (${r.username.length} chars)`).join(', ')}  -> check spaces / capital letters`);
        console.log(`    usernames in this database: ${all.length ? all.join(', ') : '(none)'}`);
        continue;
      }
      for (const a of exact) {
        const hash: string = a.password_hash ?? '';
        const looksHashed = /^\$2[aby]\$\d{2}\$/.test(hash) && hash.length === 60;
        const ok = looksHashed ? await bcrypt.compare(password, hash) : false;
        console.log(`${tag}: account found, role=${a.role}, status=${a.employment_status ?? '(no profile)'}`);
        console.log(`    stored password is a valid bcrypt hash: ${looksHashed ? 'yes' : `NO (length ${hash.length}, starts with "${hash.slice(0, 7)}") -> it was pasted/stored incorrectly`}`);
        console.log(`    password matches: ${ok ? 'YES' : 'no'}`);
        if (a.employment_status && a.employment_status !== 'ACTIVE') console.log(`    NOTE: status is ${a.employment_status}; only ACTIVE employees can sign in`);
      }
    } catch (e: any) {
      console.log(`${tag}: ERROR ${e.message}`);
    }
  }
  await closeAllPools();
}
main();
