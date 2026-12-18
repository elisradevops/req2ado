import { describe, expect, it } from 'vitest';
import { REVIEW_GROUP_META } from './reviewGroupMeta';
import { REVIEW_GROUP_ORDER } from '../utils/reviewQueue';

// Owner-approved colour table, 2026-12-17: the filter chips are neutral. Severity is carried by the group's icon (shape and colour, WCAG 1.4.1),
// not by a tinted fill; a selected chip is the accent tint (plus a check mark, drawn by the page).
describe('REVIEW_GROUP_META chips', () => {
  it.each(REVIEW_GROUP_ORDER)('%s is a neutral chip at rest and an accent tint when selected', (group) => {
    const meta = REVIEW_GROUP_META[group];
    expect(meta.offClass).toBe('border-hairline-strong bg-surface text-ink-2');
    expect(meta.onClass).toBe('border-accent-soft-border bg-accent-soft text-accent-ink');
  });

  it('colours only the icon, by severity', () => {
    expect(REVIEW_GROUP_META.fix.iconClass).toBe('text-danger');
    expect(REVIEW_GROUP_META.check.iconClass).toBe('text-warning');
    expect(REVIEW_GROUP_META.clean.iconClass).toBe('text-ok');
    expect(REVIEW_GROUP_META.structure.iconClass).toBe('text-ink-3');
  });
});
