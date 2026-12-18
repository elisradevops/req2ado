import { createHash } from 'crypto';

/**
 * The customer-code rule the wizard sends with a job (owner decision 2026-12-17): the column the code is read from and the code's SHAPE. It is
 * sent for every engine, because an SSE job is given no stored rulebook. A shape is only runs of letters or digits with a length range and
 * separators, never a pattern, so nothing is compiled from browser input; ingestion checks it again, strictly, when the job reaches it.
 */
export interface CustomerCodeRule {
  column: string;
  segments: ({ kind: 'letters'; min: number; max: number; case?: string } | { kind: 'digits'; min: number; max: number } | { kind: 'separator'; text: string })[];
  example: string;
  enabled: boolean;
}

const COLUMN_MAX = 80;
const SEGMENTS_MAX = 12;
const KEYS = new Set(['column', 'segments', 'example', 'enabled']);

const bad = (why: string): never => {
  throw new Error(`The customer code rule is not valid: ${why}`);
};

/** The rule from a form field: null when absent, an Error (what is wrong) when it does not fit. */
export function parseCustomerCodeRule(raw: string | undefined): CustomerCodeRule | null {
  if (raw === undefined || raw.trim() === '') return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return bad('it is not JSON');
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return bad('it must be an object');
  const rule = value as Record<string, unknown>;
  if (Object.keys(rule).some((key) => !KEYS.has(key))) return bad('it has a field it should not');
  if (typeof rule.column !== 'string' || !rule.column.trim() || rule.column.length > COLUMN_MAX) return bad('the column must be a heading');
  if (typeof rule.enabled !== 'boolean') return bad('the on/off switch must be true or false');
  if (rule.example !== undefined && (typeof rule.example !== 'string' || rule.example.length > 80)) return bad('the example must be a short string');
  if (!Array.isArray(rule.segments) || rule.segments.length < 1 || rule.segments.length > SEGMENTS_MAX) return bad('the shape must have 1 to 12 parts');
  for (const part of rule.segments as Record<string, unknown>[]) {
    const known = part && typeof part === 'object' && (part.kind === 'letters' || part.kind === 'digits' || part.kind === 'separator');
    if (!known) return bad('a part of the shape is unknown');
  }
  return { column: rule.column, segments: rule.segments as CustomerCodeRule['segments'], example: (rule.example as string | undefined) ?? '', enabled: rule.enabled };
}

/** True when the rulebook holds nothing but the rule: the wizard sent it for a job with no stored rulebook, and the job still has the file to study. */
export function isCustomerCodeOnly(rulebook: Record<string, unknown> | null | undefined): boolean {
  if (!rulebook || !('customer_code' in rulebook) || rulebook.customer_code == null) return false;
  const tables = rulebook.tables;
  const noTables = tables === undefined || (typeof tables === 'object' && tables !== null && Object.keys(tables).length === 0);
  return noTables && (rulebook.document === undefined || rulebook.document === null);
}

/**
 * The rulebook with the user's choice on it, and its new hash: the hash is part of the result-cache key, so a result cached for another choice
 * is not served. `rulebook` null (nothing studied) gives a rulebook of the rule alone, its hash null until a study is merged in.
 */
export function withCustomerCode(
  rulebook: Record<string, unknown> | null,
  hash: string | null,
  rule: CustomerCodeRule,
): { rulebook: Record<string, unknown>; hash: string | null } {
  const merged = { ...(rulebook ?? { version: 1, tables: {}, document: null }), customer_code: rule };
  if (rulebook === null && hash === null) return { rulebook: merged, hash: null };
  const next = createHash('sha256').update(`${hash ?? ''}\n${JSON.stringify(rule)}`).digest('hex');
  return { rulebook: merged, hash: next };
}
