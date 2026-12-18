/**
 * Branch registry = the single place that says which databases exist.
 * To add a branch later: create its database from the template, add one entry here, run `npm run migrate`.
 * All databases live on the same PostgreSQL server (see DB_HOST in .env).
 */
export interface BranchConfig {
  code: string; // used in URLs / headers / JWT (lowercase)
  name: string; // shown in the UI
  database: string; // PostgreSQL database name
  prefix: string; // member account number prefix, e.g. MOJ-000001
}

const e = process.env;

export const BRANCHES: BranchConfig[] = [
  { code: 'main', name: 'Main', database: e.DB_MAIN ?? 'Srcdc_Main', prefix: 'MAIN' },
  { code: 'mojon', name: 'Mojon', database: e.DB_MOJON ?? 'Srcdc_Mojon', prefix: 'MOJ' },
  { code: 'pulilan', name: 'Pulilan', database: e.DB_PULILAN ?? 'Srcdc_Pulilan', prefix: 'PUL' },
  { code: 'sumapa', name: 'Sumapa', database: e.DB_SUMAPA ?? 'Srcdc_Sumapa', prefix: 'SUM' },
];

export const DEFAULT_BRANCH = 'main';

export const getBranch = (code?: string | null) => BRANCHES.find((b) => b.code === code?.toLowerCase());
