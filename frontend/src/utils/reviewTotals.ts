import { coveredHeadingIds, isExcludedWithAncestors, type ReviewQueueEntry } from './reviewQueue';
import { plural } from './plural';

// The one set of numbers the review page states (header, Write bar, Write button), counted once from the diff as it stands so they cannot
// disagree: every item is exactly one of "to create", "skipped as duplicate", "reused" or "left out" (itself or under an excluded parent),
// so the four add up to the total. The Write dialog's own figures come from the server preview of the same rules.
export interface ReviewTotals {
  total: number;
  toCreate: number;
  skipped: number;
  reused: number;
  leftOut: number;
  toCreateByType: { Epic: number; Feature: number; Requirement: number };
}

export function reviewTotals(diff: ReviewQueueEntry[]): ReviewTotals {
  const byId = new Map(diff.map((entry) => [entry.localId, entry]));
  const cache = new Map<string, boolean>();
  const covered = coveredHeadingIds(diff);
  const totals: ReviewTotals = { total: diff.length, toCreate: 0, skipped: 0, reused: 0, leftOut: 0, toCreateByType: { Epic: 0, Feature: 0, Requirement: 0 } };
  for (const entry of diff) {
    if (covered.has(entry.localId) || isExcludedWithAncestors(entry, byId, cache)) totals.leftOut += 1;
    else if (entry.action === 'create') {
      totals.toCreate += 1;
      if (entry.type === 'Epic' || entry.type === 'Feature' || entry.type === 'Requirement') totals.toCreateByType[entry.type] += 1;
    } else if (entry.action === 'dedup_skip') totals.skipped += 1;
    else if (entry.action === 'reuse') totals.reused += 1;
  }
  return totals;
}

/** "28 proposed: 21 to create (1 Epic · 11 Features · 9 Requirements) · 4 skipped as duplicates · 3 left out". Parts that are 0 are left out, except "to create". */
export function reviewTotalsLine(totals: ReviewTotals): string {
  const types = (['Epic', 'Feature', 'Requirement'] as const)
    .filter((type) => totals.toCreateByType[type] > 0)
    .map((type) => plural(totals.toCreateByType[type], type));
  const parts = [
    `${totals.toCreate.toLocaleString('en-US')} to create${types.length > 0 ? ` (${types.join(' · ')})` : ''}`,
    totals.skipped > 0 ? plural(totals.skipped, 'skipped as duplicate', 'skipped as duplicates') : null,
    totals.reused > 0 ? `${totals.reused.toLocaleString('en-US')} reused` : null,
    totals.leftOut > 0 ? `${totals.leftOut.toLocaleString('en-US')} left out` : null,
  ].filter((part): part is string => part !== null);
  return `${totals.total.toLocaleString('en-US')} proposed: ${parts.join(' · ')}`;
}
