import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ACKNOWLEDGE_ONLY_KINDS, COUNTED_ACK_KINDS, FIX_WARNING_KINDS, openFixItems, UNAPPROVED_DUPLICATE_SKIP, UNCHOSEN_CUSTOMER_LINK } from '../src/modules/pipeline/write-gate';

type Warning = { kind: string; severity: string; nodeIds: string[]; detail: Record<string, unknown>; raw: string; acknowledged?: boolean };
const warning = (kind: string, nodeIds: string[], extra: Partial<Warning> = {}): Warning => ({
  kind, severity: 'needs_review', nodeIds, detail: {}, raw: `${kind} ${nodeIds.join(',')}`, ...extra,
});
const entry = (localId: string, extra: Record<string, unknown> = {}) => ({ localId, parentLocalId: null, action: 'create', ...extra });

describe('openFixItems (the server side of the Write gate)', () => {
  it('has nothing open without warnings', () => {
    expect(openFixItems([], [entry('a')])).toEqual({ remaining: 0, blockers: [] });
  });

  it('counts the items of an open fix kind that have not been decided', () => {
    const result = openFixItems([warning('duplicate_customer_id', ['a', 'b', 'c'])], [entry('a', { reviewed: true }), entry('b'), entry('c')]);
    expect(result.remaining).toBe(2);
    expect(result.blockers).toEqual([{ kind: 'duplicate_customer_id', remaining: 2 }]);
  });

  it('treats an item left out of the write as decided: excluded itself or through an excluded ancestor', () => {
    const diff = [entry('p', { excluded: true }), entry('a', { parentLocalId: 'p' }), entry('b', { excluded: true }), entry('c')];
    const result = openFixItems([warning('duplicate_customer_id', ['a', 'b', 'c'])], diff);
    expect(result.remaining).toBe(1);
  });

  it('treats an item the caller did not select as decided (it is not written)', () => {
    const result = openFixItems([warning('duplicate_customer_id', ['a', 'b'])], [entry('a'), entry('b')], ['a']);
    expect(result.remaining).toBe(1);
    expect(openFixItems([warning('duplicate_customer_id', ['a', 'b'])], [entry('a'), entry('b')], ['c']).remaining).toBe(0);
  });

  it('lets one counted acknowledgement clear a missing-Customer-ID kind, but only once every record is acknowledged', () => {
    const open = openFixItems([warning('missing_source_reference', ['a', 'b'])], [entry('a'), entry('b')]);
    expect(open.remaining).toBe(2);
    const done = openFixItems([warning('missing_source_reference', ['a', 'b'], { acknowledged: true })], [entry('a'), entry('b')]);
    expect(done.remaining).toBe(0);
    const partial = openFixItems(
      [warning('missing_source_reference', ['a'], { acknowledged: true }), warning('missing_source_reference', ['b'], { raw: 'other' })],
      [entry('a'), entry('b')],
    );
    // Still open, and counted like the page counts it: the items nobody decided (both), not the records.
    expect(partial.remaining).toBe(2);
  });

  it('never lets an acknowledgement clear a per-item fix kind that has items: only item decisions do', () => {
    const acknowledged = warning('duplicate_customer_id', ['a', 'b'], { acknowledged: true });
    expect(openFixItems([acknowledged], [entry('a'), entry('b')]).remaining).toBe(2);
    expect(openFixItems([acknowledged], [entry('a', { reviewed: true }), entry('b', { reviewed: true })]).remaining).toBe(0);
  });

  it('clears an item-less fix kind when each of its notices is acknowledged', () => {
    const first = warning('zero_nodes', [], { raw: 'Section 3 produced 0 work items.' });
    const second = warning('zero_nodes', [], { raw: 'Section 7 produced 0 work items.' });
    expect(openFixItems([first, second], [entry('a')]).remaining).toBe(2);
    expect(openFixItems([{ ...first, acknowledged: true }, second], [entry('a')]).remaining).toBe(1);
    expect(openFixItems([{ ...first, acknowledged: true }, { ...second, acknowledged: true }], [entry('a')]).remaining).toBe(0);
  });

  it('never blocks on a review or info kind, an auto-fixed warning, or a legacy plain-string warning', () => {
    const result = openFixItems(
      [
        warning('low_grounding', ['a']),
        warning('enhancement_call_failed', ['a']),
        warning('duplicate_customer_id', ['a'], { severity: 'auto_fixed' }),
        'a legacy warning string' as unknown as Warning,
      ],
      [entry('a')],
    );
    expect(result.remaining).toBe(0);
  });

  it('does not block on an item that is not in the diff at all (nothing to decide on)', () => {
    expect(openFixItems([warning('duplicate_customer_id', ['ghost'])], [entry('a')]).remaining).toBe(0);
  });

  it('sums across kinds and lists each blocker', () => {
    const result = openFixItems(
      [warning('duplicate_customer_id', ['a']), warning('parent_title_collision', ['b', 'c'])],
      [entry('a'), entry('b'), entry('c')],
    );
    expect(result.remaining).toBe(3);
    expect(result.blockers.map((b) => b.kind)).toEqual(['duplicate_customer_id', 'parent_title_collision']);
  });

  it('is linear: 20,000 items against a kind naming all of them', () => {
    const ids = Array.from({ length: 20000 }, (_, i) => `n${i}`);
    const diff = ids.map((id, i) => entry(id, { reviewed: i < 19990 }));
    const started = Date.now();
    const result = openFixItems([warning('duplicate_customer_id', ids)], diff);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(result.remaining).toBe(10);
  });
});

// The browser decides the same thing with its own copy of the kind list (frontend/src/utils/warningKinds.ts), so the two cannot drift
// without a test failing: this reads the frontend file and compares.
describe('the fix-kind list matches the frontend', () => {
  const source = readFileSync(join(__dirname, '..', '..', 'frontend', 'src', 'utils', 'warningKinds.ts'), 'utf8');
  const frontendFixKinds = [...source.matchAll(/^ {2}([a-z_]+): \{\n(?:(?! {2}\},\n).*\n)*? {4}group: 'fix',/gm)].map((m) => m[1]);
  const countedKinds = [...source.matchAll(/^ {2}([a-z_]+): \{\n(?:(?! {2}\},\n).*\n)*? {4}ackPolicy: 'kind_counted',/gm)].map((m) => m[1]);

  it('has the same fix kinds', () => {
    expect(frontendFixKinds.length).toBeGreaterThan(3);
    expect([...FIX_WARNING_KINDS].sort()).toEqual([...frontendFixKinds].sort());
  });

  it('has the same counted-acknowledgement kinds', () => {
    expect([...COUNTED_ACK_KINDS].sort()).toEqual([...countedKinds].sort());
  });

  it('has the same acknowledge-only kinds', () => {
    const acknowledgeKinds = [...source.matchAll(/^ {2}([a-z_]+): \{\n(?:(?! {2}\},\n).*\n)*? {4}ackPolicy: 'acknowledge',/gm)].map((m) => m[1]);
    expect(acknowledgeKinds.length).toBeGreaterThan(0);
    expect([...ACKNOWLEDGE_ONLY_KINDS].sort()).toEqual([...acknowledgeKinds].sort());
  });
});


describe('openFixItems: proposed duplicate skips and confirmed conflicts', () => {
  it('blocks the write while a proposed skip is not approved', () => {
    const result = openFixItems([], [entry('a', { action: 'dedup_skip' }), entry('b', { action: 'dedup_skip', skipApproved: true }), entry('c')]);
    expect(result.blockers).toEqual([{ kind: UNAPPROVED_DUPLICATE_SKIP, remaining: 1 }]);
  });

  it('does not take "reviewed" or a create-only selection as an approval, but does take leaving the skip out of the write', () => {
    expect(openFixItems([], [entry('a', { action: 'dedup_skip', reviewed: true })]).remaining).toBe(1);
    expect(openFixItems([], [entry('a', { action: 'dedup_skip' }), entry('b')], ['b']).remaining).toBe(1);
    expect(openFixItems([], [entry('p', { excluded: true }), entry('a', { action: 'dedup_skip', parentLocalId: 'p' })]).remaining).toBe(0);
  });

  it('holds a job whose warnings predate the rule: the skips are read from the diff', () => {
    expect(openFixItems(['an old plain-string warning'], [entry('a', { action: 'dedup_skip' })]).remaining).toBe(1);
  });

  it('blocks on each confirmed near-duplicate conflict until it is acknowledged, and never on an unsure one', () => {
    const diff = [entry('a'), entry('b'), entry('c'), entry('d')];
    const conflicts = [warning('near_duplicate_conflict', ['a', 'b']), warning('near_duplicate_conflict', ['c', 'd'])];
    expect(openFixItems(conflicts, diff).blockers).toEqual([{ kind: 'near_duplicate_conflict', remaining: 2 }]);
    expect(openFixItems([warning('near_duplicate_conflict', ['a', 'b'], { acknowledged: true }), conflicts[1]], diff).remaining).toBe(1);
    expect(openFixItems([warning('conflict_judgment_skipped', ['a', 'b'])], diff).remaining).toBe(0);
  });

  it('never takes a generic "reviewed" mark on the items as acknowledging a conflict', () => {
    const reviewed = [entry('a', { reviewed: true }), entry('b', { reviewed: true })];
    expect(openFixItems([warning('near_duplicate_conflict', ['a', 'b'])], reviewed).remaining).toBe(1);
  });

  it('takes leaving one of the two items out of the write as resolving the conflict', () => {
    expect(openFixItems([warning('near_duplicate_conflict', ['a', 'b'])], [entry('a'), entry('b', { excluded: true })]).remaining).toBe(0);
    expect(openFixItems([warning('near_duplicate_conflict', ['a', 'b'])], [entry('a')]).remaining).toBe(0);
  });
});

describe('openFixItems: a canonical reading\'s identity match whose text changed since it was written', () => {
  it('leaves a changed match on the legacy path a Check notice, never a Write blocker (W1, D-W1b)', () => {
    expect(openFixItems([], [entry('a', { action: 'reuse', changedSinceWritten: true })]).remaining).toBe(0);
  });

  it('blocks the write until the reviewer approves keeping the existing item', () => {
    const changed = entry('a', { action: 'reuse', changedSinceWritten: true, statement: 'The unit shall do a.' });
    expect(openFixItems([], [changed]).blockers).toEqual([{ kind: UNAPPROVED_DUPLICATE_SKIP, remaining: 1 }]);
    expect(openFixItems([], [{ ...changed, skipApproved: true }]).remaining).toBe(0);
    expect(openFixItems([], [{ ...changed, reviewed: true }]).remaining).toBe(1);
  });

  it('never blocks an unchanged identity match: it is certain', () => {
    expect(openFixItems([], [entry('a', { action: 'reuse' })]).remaining).toBe(0);
  });
});


describe('openFixItems: a customer code that several items carry', () => {
  const choose = { origin: 'customer_code', targetCustomerId: 'CR-1', resolutionStatus: 'needs_choice', candidates: [{ adoId: 1 }, { adoId: 2 }] };
  const done = { resolutionStatus: 'resolved' };

  it('blocks the write until each such item is chosen, counting items not links', () => {
    const diff = [entry('a', { traceLinks: [choose, choose] }), entry('b', { traceLinks: [choose] }), entry('c', { traceLinks: [done] })];
    expect(openFixItems([], diff).blockers).toEqual([{ kind: UNCHOSEN_CUSTOMER_LINK, remaining: 2 }]);
  });

  it('is open no longer once the item is chosen, declined, or the item is left out of the write', () => {
    expect(openFixItems([], [entry('a', { traceLinks: [{ resolutionStatus: 'skipped' }] })]).remaining).toBe(0);
    expect(openFixItems([], [entry('a', { excluded: true, traceLinks: [choose] })]).remaining).toBe(0);
    expect(openFixItems([], [entry('a', { traceLinks: [choose] })], ['b']).remaining).toBe(0); // not in the selection: not written
  });

  it('does not block an item that already exists: it is never created, so its customer link is never written', () => {
    expect(openFixItems([], [entry('a', { action: 'reuse', skipApproved: true, traceLinks: [choose] })]).remaining).toBe(0);
  });

  it('holds only a choice that can be made: a customer code with candidates (chooseCustomerLink refuses any other, so it would block for good)', () => {
    expect(openFixItems([], [entry('a', { traceLinks: [{ ...choose, candidates: [] }] })]).remaining).toBe(0);
    expect(openFixItems([], [entry('a', { traceLinks: [{ ...choose, candidates: undefined }] })]).remaining).toBe(0);
    expect(openFixItems([], [entry('a', { traceLinks: [{ ...choose, origin: 'explicit' }] })]).remaining).toBe(0);
    expect(openFixItems([], [entry('a', { traceLinks: [{ ...choose, candidates: [{ adoId: 1 }] }] })]).remaining).toBe(1);
  });
});
