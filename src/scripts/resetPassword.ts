/**
 * Sets a new password for an existing staff login, in every branch database where that username exists.
 * The password is hashed here, so nothing has to be pasted into SQL.
 *   npm run reset-password -- <username> <newPassword>
 */
import bcrypt from 'bcryptjs';
import { BRANCHES } from '../config/branches';
import { closeAllPools, getPool } from '../config/db';

async function main() {
  const [username, password] = process.argv.slice(2);
  if (!username || !password || password.length < 8) {
    console.log('Usage: npm run reset-password -- <username> <newPassword>   (password: at least 8 characters)');
    process.exit(1);
  }
  const hash = await bcrypt.hash(password, 10);
  let total = 0;
  for (const b of BRANCHES) {
    try {
      const r = await getPool(b.code).query(`UPDATE public.emp_sys_acct SET password_hash = $1 WHERE username = $2`, [hash, username]);
      console.log(`[${b.code}] ${b.database}: ${r.rowCount ? `password updated (${r.rowCount} account)` : 'no account with that exact username'}`);
      total += r.rowCount ?? 0;
    } catch (e: any) {
      console.log(`[${b.code}] ${b.database}: ERROR ${e.message}`);
    }
  }
  console.log(total ? `\nDone. Sign in with username "${username}" and the new password.` : `\nNothing changed: no account named exactly "${username}" was found. Run check-login to see the real usernames.`);
  await closeAllPools();
}
main();
