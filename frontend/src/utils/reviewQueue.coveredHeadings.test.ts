import { describe, expect, it } from 'vitest';
import { coveredHeadingIds } from './reviewQueue';

const row = (localId: string, type: string, parentLocalId: string | null, action = 'create', existingAdoId: number | null = null) => ({
  localId,
  type,
  parentLocalId,
  action,
  existingAdoId,
});

// The same cases as the orchestrator's write-plan.covered-headings.spec.ts: the two rules must agree.
describe('coveredHeadingIds', () => {
  const diff = [
    row('old', 'Epic', null),
    row('oldF', 'Feature', 'old'),
    row('r1', 'Requirement', 'oldF', 'dedup_skip', 7),
    row('new', 'Epic', null),
    row('r2', 'Requirement', 'new'),
  ];

  it('names the headings whose requirements all already exist', () => {
    expect([...coveredHeadingIds(diff)]).toEqual(['old', 'oldF']);
  });

  it('drops them once a requirement under them is to be created', () => {
    expect(coveredHeadingIds(diff.map((e) => (e.localId === 'r1' ? row('r1', 'Requirement', 'oldF') : e))).size).toBe(0);
  });
});
