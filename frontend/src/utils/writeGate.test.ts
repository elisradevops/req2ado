import { describe, it, expect } from 'vitest';
import { buildKindGroups } from './warningKinds';
import { blockedSummary, firstBlockedItem, computeWriteGate, openReviewRecordCount, UNAPPROVED_DUPLICATE_SKIP, unapprovedSkipIds, UNCHOSEN_CUSTOMER_LINK, unchosenCustomerLinkIds } from './writeGate';
import type { WarningRecord } from './warnings';

function warning(overrides: Partial<WarningRecord> & Pick<WarningRecord, 'kind' | 'severity' | 'raw'>): WarningRecord {
  return { nodeIds: [], detail: {}, ...overrides };
}

const none: ReadonlySet<string> = new Set();

describe('computeWriteGate', () => {
  it('is open when there are no warnings', () => {
    const gate = computeWriteGate(buildKindGroups([]), none);
    expect(gate.blocked).toBe(false);
    expect(gate.remaining).toBe(0);
    expect(gate.blockers).toEqual([]);
  });

  it('blocks on an open fix kind and counts the items still to decide', () => {
    const groups = buildKindGroups([
      warning({ kind: 'duplicate_customer_id', severity: 'needs_review', raw: 'a', nodeIds: ['n1', 'n2', 'n3'] }),
    ]);
    const gate = computeWriteGate(groups, new Set(['n1']));
    expect(gate.blocked).toBe(true);
    expect(gate.remaining).toBe(2);
    expect(gate.blockers).toHaveLength(1);
    expect(gate.firstBlocker?.kind).toBe('duplicate_customer_id');
    expect(gate.firstBlocker?.nodeIds).toEqual(['n2', 'n3']);
  });

  it('opens once every affected item is reviewed or excluded (handled)', () => {
    const groups = buildKindGroups([
      warning({ kind: 'duplicate_customer_id', severity: 'needs_review', raw: 'a', nodeIds: ['n1', 'n2'] }),
    ]);
    expect(computeWriteGate(groups, new Set(['n1', 'n2'])).blocked).toBe(false);
  });

  it('never blocks on review, info or auto-fixed warnings', () => {
    const groups = buildKindGroups([
      warning({ kind: 'criteria_value_ungrounded', severity: 'needs_review', raw: 'r', nodeIds: ['n1'] }),
      warning({ kind: 'duplicate_customer_id', severity: 'auto_fixed', raw: 'f', nodeIds: ['n2'] }),
    ]);
    expect(computeWriteGate(groups, none).blocked).toBe(false);
  });

  it('a counted acknowledgement clears a kind that allows it', () => {
    const open = buildKindGroups([
      warning({ kind: 'missing_source_reference', severity: 'needs_review', raw: 'a', nodeIds: ['n1', 'n2'] }),
    ]);
    const gateOpen = computeWriteGate(open, none);
    expect(gateOpen.blocked).toBe(true);
    expect(gateOpen.firstBlocker?.ackPolicy).toBe('kind_counted');

    const acknowledged = buildKindGroups([
      warning({ kind: 'missing_source_reference', severity: 'needs_review', raw: 'a', nodeIds: ['n1', 'n2'], acknowledged: true }),
    ]);
    expect(computeWriteGate(acknowledged, none).blocked).toBe(false);
  });

  it('an acknowledgement does not clear a per-item kind that has affected items... unless every record is acknowledged', () => {
    // Per-item kinds are cleared by item decisions. A record-level acknowledgement of the whole kind (the
    // existing "Mark handled" for kinds with no tree) still completes it, as kindProgress already says.
    const groups = buildKindGroups([
      warning({ kind: 'zero_nodes', severity: 'pipeline_issue', raw: 'z', acknowledged: false }),
    ]);
    expect(computeWriteGate(groups, none).blocked).toBe(true);
    const handled = buildKindGroups([
      warning({ kind: 'zero_nodes', severity: 'pipeline_issue', raw: 'z', acknowledged: true }),
    ]);
    expect(computeWriteGate(handled, none).blocked).toBe(false);
  });

  it('keeps blocking on a per-item Fix kind whose records were acknowledged before the gate existed, until its items are decided', () => {
    const legacy = buildKindGroups([
      warning({ kind: 'duplicate_customer_id', severity: 'needs_review', raw: 'a', nodeIds: ['n1', 'n2'], acknowledged: true }),
    ]);
    const gate = computeWriteGate(legacy, none);
    expect(gate.blocked).toBe(true);
    expect(gate.remaining).toBe(2);
    expect(gate.firstBlocker?.nodeIds).toEqual(['n1', 'n2']);
    expect(computeWriteGate(legacy, new Set(['n1', 'n2'])).blocked).toBe(false);
  });

  it('orders blockers as the groups are ordered and sums remaining across kinds', () => {
    const groups = buildKindGroups([
      warning({ kind: 'duplicate_customer_id', severity: 'needs_review', raw: 'a', nodeIds: ['n1', 'n2'] }),
      warning({ kind: 'parent_title_collision', severity: 'needs_review', raw: 'b', nodeIds: ['n3'] }),
    ]);
    const gate = computeWriteGate(groups, none);
    expect(gate.remaining).toBe(3);
    expect(gate.blockers.map((b) => b.kind)).toEqual(['duplicate_customer_id', 'parent_title_collision']);
  });

  it('is linear in the number of kinds and nodes (one pass; 20k nodes stay fast)', () => {
    const nodeIds = Array.from({ length: 20000 }, (_, i) => `n${i}`);
    const groups = buildKindGroups([warning({ kind: 'duplicate_customer_id', severity: 'needs_review', raw: 'a', nodeIds })]);
    const handled = new Set(nodeIds.slice(0, 19990));
    const started = performance.now();
    const gate = computeWriteGate(groups, handled);
    expect(performance.now() - started).toBeLessThan(200);
    expect(gate.remaining).toBe(10);
  });
});

describe('openReviewRecordCount', () => {
  const review = (nodeIds: string[], acknowledged = false) =>
    warning({ kind: 'criteria_value_ungrounded', severity: 'needs_review', raw: 'r', nodeIds, acknowledged });

  it('counts the records of a Check kind whose items are not all decided', () => {
    const groups = buildKindGroups([review(['n1', 'n2'])]);
    expect(openReviewRecordCount(groups, new Set(['n1']))).toBe(1);
  });

  it('is zero once every item of the kind is decided, even though the records themselves were never marked', () => {
    const groups = buildKindGroups([review(['n1', 'n2'])]);
    expect(openReviewRecordCount(groups, new Set(['n1', 'n2']))).toBe(0);
  });

  it('ignores Fix and info kinds', () => {
    const groups = buildKindGroups([
      warning({ kind: 'duplicate_customer_id', severity: 'needs_review', raw: 'a', nodeIds: ['n1'] }),
      warning({ kind: 'enhancement_call_failed', severity: 'info', raw: 'i', nodeIds: ['n2'] }),
    ]);
    expect(openReviewRecordCount(groups, none)).toBe(0);
  });
});

describe('unapproved duplicate skips', () => {
  const skip = (localId: string, extra: Partial<{ skipApproved: boolean; excluded: boolean }> = {}) => ({ localId, action: 'dedup_skip', ...extra });

  it('blocks the write until each proposed skip is approved', () => {
    const ids = unapprovedSkipIds([skip('a'), skip('b', { skipApproved: true }), { localId: 'c', action: 'create' }], () => false);
    expect(ids).toEqual(['a']);
    const gate = computeWriteGate([], new Set(), ids);
    expect(gate.blocked).toBe(true);
    expect(gate.remaining).toBe(1);
    expect(gate.firstBlocker?.kind).toBe(UNAPPROVED_DUPLICATE_SKIP);
    expect(gate.firstBlocker?.nodeIds).toEqual(['a']);
  });

  it('counts a skip left out of the write as decided, and a reviewed one as not', () => {
    const entries = [skip('a', { excluded: true }), skip('b')];
    expect(unapprovedSkipIds(entries, (entry) => !!entry.excluded)).toEqual(['b']);
    // "Reviewed" is not an approval: handledIds does not decide a skip.
    expect(computeWriteGate([], new Set(['b']), ['b']).blocked).toBe(true);
  });

  it('does not block when nothing waits for approval', () => {
    expect(computeWriteGate([], new Set(), []).blocked).toBe(false);
  });
});

describe('confirmed conflicts are cleared only on purpose', () => {
  const conflict = (nodeIds: string[], acknowledged = false) =>
    warning({ kind: 'near_duplicate_conflict', severity: 'needs_review', raw: `conflict ${nodeIds.join(',')}`, nodeIds, acknowledged });

  it('blocks per open finding, and a generic reviewed mark does not clear one', () => {
    const groups = buildKindGroups([conflict(['a', 'b']), conflict(['c', 'd'])]);
    const gate = computeWriteGate(groups, new Set(['a', 'b', 'c', 'd']));
    expect(gate.blocked).toBe(true);
    expect(gate.firstBlocker).toMatchObject({ kind: 'near_duplicate_conflict', remaining: 2 });
  });

  it('clears an acknowledged finding, keeping both items', () => {
    const gate = computeWriteGate(buildKindGroups([conflict(['a', 'b'], true), conflict(['c', 'd'])]), none);
    expect(gate.remaining).toBe(1);
    expect(gate.firstBlocker?.nodeIds).toEqual(['c', 'd']);
  });

  it('clears a finding when one of its items is left out of the write', () => {
    const gate = computeWriteGate(buildKindGroups([conflict(['a', 'b'])]), none, [], new Set(['b']));
    expect(gate.blocked).toBe(false);
  });
});

describe('a canonical reading\'s changed identity matches need the same approval as a duplicate skip', () => {
  it('counts a canonical reuse whose text changed, and never an unchanged reuse', () => {
    const ids = unapprovedSkipIds(
      [
        { localId: 'a', action: 'reuse', changedSinceWritten: true, statement: 'The unit shall do a.' },
        { localId: 'b', action: 'reuse', statement: 'The unit shall do b.' },
        { localId: 'c', action: 'reuse', changedSinceWritten: true, skipApproved: true, statement: 'The unit shall do c.' },
      ],
      () => false,
    );
    expect(ids).toEqual(['a']);
  });

  it('leaves a changed match on the legacy path a Check notice, never a Write blocker (W1)', () => {
    expect(unapprovedSkipIds([{ localId: 'a', action: 'reuse', changedSinceWritten: true }], () => false)).toEqual([]);
  });
});

describe('computeWriteGate: one counting rule for the footer, its button and the announcements (R2)', () => {
  it('counts a confirmed conflict once, apart from items, with the items it covers, and an item listed twice once', () => {
    const groups = buildKindGroups([
      warning({ kind: 'near_duplicate_conflict', severity: 'needs_review', raw: 'c', nodeIds: ['a', 'b'] }),
      warning({ kind: 'missing_source_reference', severity: 'needs_review', raw: 'm', nodeIds: ['a', 'c'] }),
      warning({ kind: 'requirement_holds_others', severity: 'needs_review', raw: 'h', nodeIds: ['c'] }),
    ]);
    const gate = computeWriteGate(groups, none);
    expect([gate.openItems, gate.openConflicts, gate.openConflictItems]).toEqual([2, 1, 2]);
    expect(blockedSummary(gate)).toBe('2 items to fix and 1 conflict to acknowledge');
  });

  it('drops to the conflict alone once the items are decided, and to nothing once it is acknowledged', () => {
    const open = [warning({ kind: 'near_duplicate_conflict', severity: 'needs_review', raw: 'c', nodeIds: ['a', 'b'] })];
    expect(blockedSummary(computeWriteGate(buildKindGroups(open), new Set(['a', 'b'])))).toBe('1 conflict to acknowledge'); // reviewed is not acknowledged
    const acknowledged = computeWriteGate(buildKindGroups([{ ...open[0], acknowledged: true }]), none);
    expect([acknowledged.blocked, acknowledged.openItems, acknowledged.openConflicts]).toEqual([false, 0, 0]);
  });
});

describe('firstBlockedItem (#7)', () => {
  const gate = (firstBlocker: unknown) => ({ firstBlocker }) as Parameters<typeof firstBlockedItem>[0];
  it('names the first blocked item of the first blocker by its title, with the blocker as the reason', () => {
    const titles: Record<string, string> = { n2: 'PWR-010 Receiver lock' };
    expect(firstBlockedItem(gate({ kind: 'k', title: 'Unmet conditions', ackPolicy: 'per_item', nodeIds: ['n2', 'n3'], remaining: 2, total: 2 }), (id) => titles[id])).toEqual({
      title: 'PWR-010 Receiver lock',
      reason: 'Unmet conditions',
    });
  });
  it('is null without a blocker, for a blocker without items, or when the item is unknown', () => {
    expect(firstBlockedItem(gate(null), () => 'x')).toBeNull();
    expect(firstBlockedItem(gate({ kind: 'k', title: 'T', ackPolicy: 'kind_counted', nodeIds: [], remaining: 3, total: 3 }), () => 'x')).toBeNull();
    expect(firstBlockedItem(gate({ kind: 'k', title: 'T', ackPolicy: 'per_item', nodeIds: ['gone'], remaining: 1, total: 1 }), () => undefined)).toBeNull();
  });
});


describe('a customer code several existing items carry (the server holds the write to the same rule)', () => {
  const choose = { origin: 'customer_code', targetCustomerId: 'CR-1', resolutionStatus: 'needs_choice', candidates: [{ adoId: 1 }, { adoId: 2 }] };
  const entry = (localId: string, extra: Record<string, unknown> = {}) => ({ localId, action: 'create', traceLinks: [choose], ...extra });

  it('lists the items to create that still need a choice, left-out and existing ones excepted', () => {
    const diff = [
      entry('a'),
      entry('b', { traceLinks: [{ resolutionStatus: 'resolved' }] }),
      entry('c', { traceLinks: [{ resolutionStatus: 'skipped' }] }),
      entry('d', { excluded: true }),
      entry('e', { action: 'reuse' }),
      entry('f', { action: 'dedup_skip' }),
      { localId: 'g', action: 'create' },
    ];
    expect(unchosenCustomerLinkIds(diff, (e) => !!(e as { excluded?: boolean }).excluded)).toEqual(['a']);
  });

  it('holds only a choice the wizard can offer and the server accepts: a customer code with candidates', () => {
    const diff = [
      entry('none', { traceLinks: [{ ...choose, candidates: [] }] }),
      entry('missing', { traceLinks: [{ ...choose, candidates: undefined }] }),
      entry('other', { traceLinks: [{ ...choose, origin: 'explicit' }] }),
      entry('one', { traceLinks: [{ ...choose, candidates: [{ adoId: 1 }] }] }),
    ];
    expect(unchosenCustomerLinkIds(diff, () => false)).toEqual(['one']);
  });

  it('blocks the write, counting items, with its own title', () => {
    const gate = computeWriteGate(buildKindGroups([]), none, [], none, 0, ['a', 'b']);
    expect(gate.blocked).toBe(true);
    expect(gate.blockers).toEqual([expect.objectContaining({ kind: UNCHOSEN_CUSTOMER_LINK, remaining: 2, nodeIds: ['a', 'b'] })]);
    expect(gate.openItems).toBe(2);
    expect(gate.firstBlocker?.title).toMatch(/customer requirement/i);
  });

  it('is open when none is left', () => {
    expect(computeWriteGate(buildKindGroups([]), none, [], none, 0, []).blocked).toBe(false);
  });
});
