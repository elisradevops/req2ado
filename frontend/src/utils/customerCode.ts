import type { CustomerCodeColumn, CustomerCodeRule, CustomerCodeStudy } from '../api/jobs';

// The wizard's reading of the customer-code study (owner decision 2026-12-17). The study lists every column that could hold the customer's code;
// the rule a job carries is one of them (its shape is the one the study found) and the user's on/off switch.

/** The shapes a column's codes take, the commonest first: the one the study proposes, then the others it found in the same column. */
export function shapesOf(column: CustomerCodeColumn): CustomerCodeColumn['shape'][] {
  return [column.shape, ...column.other_shapes];
}

/** The rule that reads the code from `column`, in the shape the study found there (the commonest, or the `shapeIndex`th it listed). */
export function ruleFor(column: CustomerCodeColumn, enabled = true, shapeIndex = 0): CustomerCodeRule {
  const shape = shapesOf(column)[shapeIndex] ?? column.shape;
  return { column: column.label, segments: shape.segments, example: shape.example, enabled };
}

/** Which of the column's shapes a rule reads (0 when it matches none: the commonest). */
export function shapeIndexOf(column: CustomerCodeColumn, rule: CustomerCodeRule | null): number {
  if (!rule) return 0;
  const wanted = JSON.stringify(rule.segments);
  const index = shapesOf(column).findIndex((shape) => JSON.stringify(shape.segments) === wanted);
  return index === -1 ? 0 : index;
}

/** Every code is the whole cell: usually the row's own ID, so it is never proposed. It can still be chosen, when those ARE the customer's codes. */
export function looksLikeOwnId(column: CustomerCodeColumn): boolean {
  return column.identity_like;
}

/** The column "tick the box" starts from: the best covered one that is not the row's own ID (the study sorts them), else the first. */
export function bestChoosable(study: CustomerCodeStudy): CustomerCodeColumn | null {
  return study.details.columns.find((c) => !looksLikeOwnId(c)) ?? study.details.columns[0] ?? null;
}

/** The rule the job starts from: the study's proposal, on. None when no column was proposed (the user must choose one). */
export function initialRule(study: CustomerCodeStudy): CustomerCodeRule | null {
  return study.rule ? { ...study.rule, enabled: true } : null;
}

/** The column the rule reads from, as the study lists it. */
export function columnOf(study: CustomerCodeStudy, rule: CustomerCodeRule | null): CustomerCodeColumn | null {
  if (!rule) return null;
  const wanted = rule.column.trim().toLowerCase();
  return study.details.columns.find((c) => c.label.trim().toLowerCase() === wanted) ?? null;
}

/** Rows that carry a code in the chosen column, and rows that do not: the figures the rail and the section state. */
export function rowFigures(study: CustomerCodeStudy, rule: CustomerCodeRule | null): { withCode: number; withoutCode: number } | null {
  const column = rule?.enabled ? columnOf(study, rule) : null;
  return column ? { withCode: column.with_code, withoutCode: column.rows - column.with_code } : null;
}

/** What the job is sent: the rule, on or off, whenever the study found a column to choose from; nothing when the file has none. */
export function ruleToSend(study: CustomerCodeStudy | null, rule: CustomerCodeRule | null): CustomerCodeRule | undefined {
  if (!study || study.details.columns.length === 0 || !rule) return undefined;
  return rule;
}

/** "2 rows have no code" / "1 row has no code". */
export function rowsWithoutCode(count: number): string {
  return count === 1 ? '1 row has no code' : `${count} rows have no code`;
}

/** "2 rows have no code and get no link." / "1 row has no code and gets no link." */
export function noLinkSentence(count: number): string {
  return `${rowsWithoutCode(count)} and ${count === 1 ? 'gets' : 'get'} no link.`;
}
