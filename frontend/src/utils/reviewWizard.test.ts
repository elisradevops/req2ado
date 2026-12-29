import { describe, expect, it } from 'vitest';
import { buildKindGroups } from './warningKinds';
import type { WarningRecord } from './warnings';
import { gradeTone } from './qualityBands';
import { unchosenCustomerLinkIds } from './writeGate';
import { buildWizardModel, decisionTargets, finalGroups, mergeChangedEntries, nextOpenStep, type WizardEntry, wizardNotes } from './reviewWizard';

// The review wizard's model (plan P2 C2): its phases and steps, built from the job as it stands, so every count is read from the diff and the
// warnings and never kept on the side. A step's total is fixed for the job (decided + open): deciding moves rows from open to decided.

const e = (localId: string, extra: Partial<WizardEntry> = {}): WizardEntry => ({
  localId,
  parentLocalId: null,
  type: 'Requirement',
  action: 'create',
  ...extra,
});

const w = (kind: string, nodeIds: string[], extra: Partial<WarningRecord> = {}): WarningRecord => ({
  kind,
  severity: 'needs_review',
  nodeIds,
  detail: {},
  raw: `${kind}: ${nodeIds.join(',')}`,
  ...extra,
});

const assets = (figureIds: string[], extra: Record<string, unknown> = {}): WarningRecord =>
  w('assets_unattached', [], { raw: 'assets', detail: { figure_ids: figureIds, table_ids: [], relevance: {}, ...extra } });

const linkable = (localId: string, resolutionStatus: string, extra: Partial<WizardEntry> = {}): WizardEntry =>
  e(localId, {
    traceLinks: [{ origin: 'customer_code', targetCustomerId: 'CR-1', resolutionStatus, candidates: [{ adoId: 1 }, { adoId: 2 }] }],
    ...extra,
  });

interface Input {
  diff: WizardEntry[];
  warnings?: WarningRecord[];
  reviewed?: string[];
  leftOut?: string[];
}

const model = ({ diff, warnings = [], reviewed = [], leftOut = [] }: Input) =>
  buildWizardModel({ diff, kindGroups: buildKindGroups(warnings), reviewedIds: new Set(reviewed), leftOutIds: new Set(leftOut), warnings });

const step = (m: ReturnType<typeof model>, id: string) => m.steps.find((s) => s.id === id);
const statuses = (m: ReturnType<typeof model>, id: string) => Object.fromEntries((step(m, id)?.rows ?? []).map((r) => [r.id, r.status]));

describe('buildWizardModel', () => {
  it('makes no step of a review finding that names no item: it is information', () => {
    const warnings: WarningRecord[] = [{ kind: 'spreadsheet_mapped', severity: 'needs_review', nodeIds: [], raw: 'Read row by row.' }];
    expect(model({ diff: [e('r1')], warnings }).steps.map((s) => s.id)).toEqual(['final']);
    expect(wizardNotes(buildKindGroups(warnings)).map((group) => group.kind)).toEqual(['spreadsheet_mapped']);
  });

  describe('headings to check', () => {
    const tree = (skip: Partial<WizardEntry> = {}, sub: Partial<WizardEntry> = {}) => [
      e('top', { type: 'Epic' }),
      e('sub', { type: 'Feature', parentLocalId: 'top', ...sub }),
      e('r1', { parentLocalId: 'sub', action: 'dedup_skip', ...skip }),
      e('bare', { type: 'Feature' }),
    ];
    const headings = (m: ReturnType<typeof model>) => step(m, 'warn:headings_to_check')?.rows.map((r) => r.id) ?? [];

    it('asks nothing about a heading whose requirements all already exist, in any step', () => {
      const m = model({ diff: tree({ existingAdoId: 7 }) });
      expect(headings(m)).toEqual([]);
      expect(step(m, 'final')?.rows.map((r) => r.id)).toEqual(['bare']);
    });

    it('lists every level of heading whose requirements are all excluded, and no heading without requirements', () => {
      expect(headings(model({ diff: tree({ action: 'create', excluded: true }), leftOut: ['r1'] }))).toEqual(['top', 'sub']);
    });

    it('drops the heading once a requirement under it is created as new', () => {
      expect(headings(model({ diff: tree({ action: 'create', duplicateOf: { existingAdoId: 1 }, duplicateOverride: { linkTree: true, relateToExisting: false } }) }))).toEqual([]);
    });

    it('keeps a heading decided here, and never lists one left out together with items that would be created', () => {
      const decided = model({ diff: tree({}, { excluded: true }), leftOut: ['sub', 'r1'] });
      expect(statuses(decided, 'warn:headings_to_check')).toEqual({ top: 'open', sub: 'here' });
      const leftOut = model({ diff: tree({ action: 'create' }, { excluded: true }), leftOut: ['sub', 'r1'] });
      expect(headings(leftOut)).toEqual(['top']);
    });
  });

  it('orders the steps: skips, imported, not checked, customer links, figures, other fixes, then one per warning kind, then final', () => {
    const m = model({
      diff: [e('s1', { action: 'dedup_skip' }), linkable('r1', 'needs_choice'), e('r2'), e('r3'), e('r4'), e('r5')],
      warnings: [
        w('low_grounding', ['r5']),
        w('identity_check_failed', ['r3']),
        w('canonical_change_reverted', ['r2']),
        w('identity_unreconciled', ['r2']),
        w('duplicate_customer_id', ['r4']),
        assets(['f1']),
      ],
    });
    expect(m.steps.map((s) => s.id)).toEqual([
      'skips',
      'imported',
      'notChecked',
      'customerLinks',
      'figures',
      'fix:duplicate_customer_id',
      'warn:low_grounding',
      'final',
    ]);
    expect(m.phases.map((p) => [p.name, p.steps.map((s) => s.id).length])).toEqual([
      ['Fixes', 6],
      ['Warnings', 1],
      ['Final review', 1],
    ]);
  });

  it('a step exists only when it has rows, and the info kinds never make one', () => {
    const m = model({ diff: [e('r1')], warnings: [w('canonical_change_reverted', ['r1'])] });
    expect(m.steps.map((s) => s.id)).toEqual(['final']);
  });

  it("names the steps with the prototype's titles, and a warning kind's step with the kind's own title", () => {
    const m = model({
      diff: [e('s1', { action: 'dedup_skip' }), linkable('r1', 'needs_choice'), e('r2'), e('r3'), e('r4')],
      warnings: [w('identity_unreconciled', ['r2']), w('identity_check_failed', ['r3']), assets(['f1']), w('near_duplicate_kept', ['r4'])],
    });
    expect(m.steps.map((s) => s.title)).toEqual([
      'Already in Azure DevOps',
      'Imported before, not matched',
      'Not checked by Customer ID',
      'Choose the customer requirement to link',
      'Figures and tables to place',
      'Same as an existing item, but another Customer ID or section',
      'Final items review',
    ]);
  });

  it('skips: an approved skip, one created as new and one left out are decided; the rest are open', () => {
    const m = model({
      diff: [
        e('s1', { action: 'dedup_skip' }),
        e('s2', { action: 'dedup_skip', skipApproved: true }),
        e('s3', { action: 'create', duplicateOf: { existingAdoId: 4537 }, duplicateOverride: { linkTree: true, relateToExisting: false } }),
        e('s4', { action: 'dedup_skip' }),
        e('s5', { action: 'reuse', changedSinceWritten: true, statement: 'changed text' }),
        e('r1'),
      ],
      leftOut: ['s4'],
    });
    expect(statuses(m, 'skips')).toEqual({ s1: 'open', s2: 'here', s3: 'here', s4: 'here', s5: 'open' });
    expect(step(m, 'skips')).toMatchObject({ total: 5, decided: 3, open: 2 });
  });

  it('identity steps: an item reviewed or left out is decided', () => {
    const m = model({ diff: [e('r1'), e('r2'), e('r3')], warnings: [w('identity_unreconciled', ['r1', 'r2', 'r3'])], reviewed: ['r1'], leftOut: ['r2'] });
    expect(statuses(m, 'imported')).toEqual({ r1: 'here', r2: 'here', r3: 'open' });
  });

  it('customer links: a chosen or declined link is decided, an unchosen one is open, and an item that already exists has no row', () => {
    const m = model({
      diff: [linkable('r1', 'needs_choice'), linkable('r2', 'resolved'), linkable('r3', 'skipped'), linkable('r4', 'needs_choice', { action: 'reuse' })],
    });
    expect(statuses(m, 'customerLinks')).toEqual({ r1: 'open', r2: 'here', r3: 'here' });
  });

  it('customer links: every item the write gate holds has an open row here, and a link with nothing to choose holds nothing (one rule)', () => {
    const empty = linkable('r2', 'needs_choice');
    const other = linkable('r3', 'needs_choice');
    const diff = [
      linkable('r1', 'needs_choice'),
      { ...empty, traceLinks: empty.traceLinks!.map((link) => ({ ...link, candidates: [] })) },
      { ...other, traceLinks: other.traceLinks!.map((link) => ({ ...link, origin: 'explicit' })) },
    ];
    const m = model({ diff });
    const held = unchosenCustomerLinkIds(diff, () => false);
    expect(held).toEqual(['r1']);
    for (const id of held) expect(statuses(m, 'customerLinks')[id]).toBe('open');
  });

  it('figures: one row per figure or table that may hold content; a decorative one has none; a decided one is decided', () => {
    const m = model({
      diff: [e('r1')],
      warnings: [
        w('assets_unattached', [], {
          raw: 'assets',
          detail: {
            figure_ids: ['f1', 'f2', 'f3'],
            table_ids: ['t1'],
            relevance: { f2: 'decorative' },
            resolutions: { f3: { decision: 'not_needed' } },
          },
        }),
      ],
    });
    expect(statuses(m, 'figures')).toEqual({ f1: 'open', f3: 'here', t1: 'open' });
    expect(step(m, 'figures')?.rows.every((r) => r.target === 'asset')).toBe(true);
  });

  it('a kind cleared by acknowledgement has one row per finding, decided when acknowledged or when one of its items is left out', () => {
    const m = model({
      diff: [e('r1'), e('r2'), e('r3')],
      warnings: [
        w('near_duplicate_conflict', ['r1'], { raw: 'a', acknowledged: true }),
        w('near_duplicate_conflict', ['r2'], { raw: 'b' }),
        w('near_duplicate_conflict', ['r3'], { raw: 'c' }),
      ],
      reviewed: ['r3'],
      leftOut: ['r2'],
    });
    const fix = m.steps.find((s) => s.id.endsWith(':near_duplicate_conflict'));
    expect(fix?.rows).toEqual([
      { id: 'a', target: 'record', status: 'here' },
      { id: 'b', target: 'record', status: 'here' },
      { id: 'c', target: 'record', status: 'open' }, // marking an item reviewed never clears an acknowledge-only finding
    ]);
  });

  it('an item is asked about once: a Warnings step does not list again what a Fixes step holds, and both reasons are shown there', () => {
    const m = model({ diff: [e('r1'), e('r2')], warnings: [w('identity_unreconciled', ['r1']), w('low_grounding', ['r1', 'r2'])] });
    expect(statuses(m, 'imported')).toEqual({ r1: 'open' });
    expect(statuses(m, 'warn:low_grounding')).toEqual({ r2: 'open' });
    expect(step(m, 'imported')?.reasons?.r1).toEqual([step(m, 'imported')!.title, step(m, 'warn:low_grounding')!.title]);
  });

  it('of two Fixes steps naming an item, the one with more to do keeps it', () => {
    const m = model({ diff: [e('r1')], warnings: [w('identity_unreconciled', ['r1']), w('missing_source_reference', ['r1'])] });
    expect(step(m, 'imported')).toBeUndefined();
    expect(statuses(m, 'fix:missing_source_reference')).toEqual({ r1: 'open' });
    const split = model({ diff: [e('r1')], warnings: [w('identity_unreconciled', ['r1']), w('requirement_holds_others', ['r1'])] });
    expect(step(split, 'imported')).toBeUndefined();
    expect(statuses(split, 'fix:requirement_holds_others')).toEqual({ r1: 'open' });
  });

  it('a skipped item is not asked about again in Warnings, but keeps its Fixes step (the write still waits for it)', () => {
    const m = model({
      diff: [e('s1', { action: 'dedup_skip' }), e('r1')],
      warnings: [w('identity_unreconciled', ['s1']), w('low_grounding', ['s1', 'r1'])],
    });
    expect(statuses(m, 'skips')).toEqual({ s1: 'open' });
    expect(statuses(m, 'imported')).toEqual({ s1: 'open' });
    expect(statuses(m, 'warn:low_grounding')).toEqual({ r1: 'open' });
  });

  it('an item with one Fixes finding answered and another open stays open in the step that keeps it', () => {
    const groups = [w('requirement_holds_others', ['r1']), w('identity_unreconciled', ['r1'])];
    const kindGroups = buildKindGroups(groups).map((g) => (g.kind === 'requirement_holds_others' ? { ...g, records: g.records.map((r) => ({ ...r, acknowledged: true })) } : g));
    const m = buildWizardModel({ diff: [e('r1')], kindGroups, reviewedIds: new Set(), leftOutIds: new Set(), warnings: groups });
    expect(statuses(m, 'fix:requirement_holds_others')).toEqual({ r1: 'open' });
  });

  it('a split item that a finding still names is open, not shown as done', () => {
    const m = model({
      diff: [e('r1', { splitUndo: {} } as Partial<WizardEntry>)],
      warnings: [w('item_crosses_heading', ['r1'])],
    });
    expect(statuses(m, 'fix:requirement_holds_others')).toEqual({ r1: 'open' });
  });

  it('a heading with nothing under it that a finding already lists stays in that step only', () => {
    const m = model({
      diff: [e('F1', { type: 'Feature' }), e('s1', { action: 'dedup_skip', parentLocalId: 'F1' })],
      warnings: [w('low_grounding', ['F1'])],
    });
    expect(statuses(m, 'warn:low_grounding')).toEqual({ F1: 'open' });
    expect(step(m, 'warn:headings_to_check')).toBeUndefined();
    expect(step(m, 'warn:low_grounding')?.reasons?.F1).toContain('Every requirement under it is left out.');
  });

  it('an item left out is decided wherever it is still listed, never open', () => {
    const m = model({
      diff: [e('s1', { action: 'dedup_skip' }), e('r1')],
      warnings: [w('identity_unreconciled', ['s1']), w('low_grounding', ['s1', 'r1'])],
      leftOut: ['s1'],
    });
    expect(statuses(m, 'skips')).toEqual({ s1: 'here' });
    expect(statuses(m, 'imported')).toEqual({ s1: 'earlier' });
    expect(statuses(m, 'warn:low_grounding')).toEqual({ r1: 'open' });
  });

  it('final: every item to create, open until reviewed or left out; a skip is not created, so it has no row', () => {
    const m = model({
      diff: [e('E1', { type: 'Epic' }), e('r1'), e('r2'), e('s1', { action: 'dedup_skip' }), e('x1', { action: 'reuse' })],
      reviewed: ['r1'],
      leftOut: ['r2'],
    });
    expect(statuses(m, 'final')).toEqual({ E1: 'open', r1: 'here', r2: 'here' });
  });

  it('total stays fixed after decisions (the prototype counted 56, then 52)', () => {
    const diff = [e('s1', { action: 'dedup_skip' }), linkable('r1', 'needs_choice'), e('r2'), e('r3')];
    const warnings = [w('identity_unreconciled', ['r2', 'r3']), w('low_grounding', ['r2', 'r3']), assets(['f1'])];
    const before = model({ diff, warnings });

    const after = model({
      diff: [
        e('s1', { action: 'dedup_skip', skipApproved: true }),
        linkable('r1', 'skipped'),
        e('r2', { excluded: true }),
        e('r3'),
      ],
      warnings: [w('identity_unreconciled', ['r2', 'r3']), w('low_grounding', ['r2', 'r3']), assets(['f1'], { resolutions: { f1: { decision: 'not_needed' } } })],
      reviewed: ['r1', 'r3'],
      leftOut: ['r2'],
    });

    expect(after.steps.map((s) => [s.id, s.total])).toEqual(before.steps.map((s) => [s.id, s.total]));
    expect(after.overall.total).toBe(before.overall.total);
    expect(before.overall.decided).toBe(0);
    expect(after.overall).toEqual({ decided: after.overall.total, total: before.overall.total, pct: 100 });
  });

  it('counts decided and total per phase and overall, with a whole-number percentage', () => {
    const m = model({ diff: [e('s1', { action: 'dedup_skip' }), e('s2', { action: 'dedup_skip', skipApproved: true }), e('r1')], reviewed: ['r1'] });
    // Fixes: skips 1 of 2; Final: r1 decided of r1 (skips are not created).
    expect(m.phases.map((p) => [p.name, p.decided, p.total])).toEqual([
      ['Fixes', 1, 2],
      ['Final review', 1, 1],
    ]);
    expect(m.overall).toEqual({ decided: 2, total: 3, pct: 67 });
  });

  it('an empty job is 100% decided', () => {
    expect(model({ diff: [] }).overall).toEqual({ decided: 0, total: 0, pct: 100 });
  });
});

describe('nextOpenStep', () => {
  const m = model({
    diff: [e('s1', { action: 'dedup_skip' }), e('r1'), e('r2')],
    warnings: [w('identity_unreconciled', ['r1']), w('low_grounding', ['r2'])],
    reviewed: ['r1'],
  });

  it('is the next step after the current one with something open, passing decided steps', () => {
    expect(nextOpenStep(m, 'skips')).toBe('warn:low_grounding');
  });

  it('wraps to an open step before the current one, and is null when nothing is open', () => {
    expect(nextOpenStep(m, 'final')).toBe('skips');
    expect(nextOpenStep(model({ diff: [e('r1')], reviewed: ['r1'] }), 'final')).toBeNull();
  });
});

describe('decisionTargets', () => {
  it('is every open row when nothing is selected (no "tick first")', () => {
    expect(decisionTargets(['a', 'b', 'c'], new Set())).toEqual(['a', 'b', 'c']);
  });

  it('is only the selected open rows when some are selected; a selected row that is not open is ignored', () => {
    expect(decisionTargets(['a', 'b', 'c'], new Set(['c', 'a', 'z']))).toEqual(['a', 'c']);
    expect(decisionTargets(['a', 'b'], new Set(['z']))).toEqual(['a', 'b']);
  });
});

describe('mergeChangedEntries', () => {
  it('replaces each changed entry by localId and keeps the order; an unknown entry is ignored', () => {
    const diff = [e('a'), e('b'), e('c')];
    const merged = mergeChangedEntries(diff, [e('c', { excluded: true }), e('a', { reviewed: true }), e('zz')]);
    expect(merged.map((x) => [x.localId, x.excluded ?? false, x.reviewed ?? false])).toEqual([
      ['a', false, true],
      ['b', false, false],
      ['c', true, false],
    ]);
    expect(diff[0].reviewed).toBeUndefined(); // the input is not changed
  });
});

describe('finalGroups', () => {
  const groups = (entries: WizardEntry[], warnings: WarningRecord[] = []) => finalGroups(entries, buildKindGroups(warnings));

  it('puts an item below 50, with an unmet condition, or with an open warning under "Needs a look", lowest grade first', () => {
    const entries = [
      e('ok', { qualityScore: 90 }),
      e('low', { qualityScore: 40 }),
      e('lower', { qualityScore: 20 }),
      e('unmet', { qualityScore: 95, qualityFailedCategories: ['Verifiable?'] }),
      e('warned', { qualityScore: 85 }),
      e('ungraded', { qualityScore: null }),
    ];
    const result = groups(entries, [w('low_grounding', ['warned'])]);
    expect(result.needsLook.map((x) => x.localId)).toEqual(['lower', 'low', 'warned', 'unmet']);
    expect(result.noIssues.map((x) => x.localId)).toEqual(['ok', 'ungraded']);
  });

  it('an acknowledged warning or an info notice is not open, so the item has no issues found', () => {
    const entries = [e('a', { qualityScore: 90 }), e('b', { qualityScore: 90 })];
    const result = groups(entries, [w('low_grounding', ['a'], { acknowledged: true }), w('canonical_change_reverted', ['b'])]);
    expect(result.needsLook).toEqual([]);
    expect(result.noIssues.map((x) => x.localId)).toEqual(['a', 'b']);
  });

  it('keeps the order of the tree for equal grades and for "No issues found"', () => {
    const result = groups([e('b', { qualityScore: 30 }), e('a', { qualityScore: 30 }), e('y', { qualityScore: 80 }), e('x', { qualityScore: 99 })]);
    expect(result.needsLook.map((x) => x.localId)).toEqual(['b', 'a']);
    expect(result.noIssues.map((x) => x.localId)).toEqual(['y', 'x']);
  });
});

describe('grade colour (the shared bands)', () => {
  it('is red below 50, amber 50 to 79 and green from 80', () => {
    expect([49, 50, 79, 80].map(gradeTone)).toEqual(['failing', 'partial', 'partial', 'good']);
  });
});

describe('the "read wrong" step (owner, 2026-12-28: one decision for one wrongly read item)', () => {
  const unread = w('requirements_not_items', [], { raw: 'unread', detail: { codes: ['tst_2', 'bit_1'] } });
  const findings = [w('requirement_holds_others', ['r1']), w('item_crosses_heading', ['r1']), w('duplicate_customer_id', ['r1'])];
  const diff = [e('r1'), e('r2')];

  it('merges the kinds that name the same item into one row, with each reason', () => {
    const m = model({ diff, warnings: findings });
    expect(m.steps.map((s) => s.id)).toEqual(['readWrong', 'final']);
    expect(step(m, 'readWrong')!.reasons?.r1).toHaveLength(3);
    expect(statuses(model({ diff, warnings: findings, reviewed: ['r1'] }), 'readWrong')).toEqual({ r1: 'here' });
  });

  it('leaves one kind alone as it was, and asks nothing about a finding that names no item', () => {
    expect(model({ diff, warnings: [findings[0]!, unread, w('text_unaccounted', []), w('lines_beside_requirements', []), w('obligation_unaccounted', [])] }).steps.map((s) => s.id)).toEqual(['fix:requirement_holds_others', 'final']);
  });
});

describe('a split item', () => {
  const split = [e('r1', { splitUndo: {} }), e('r1-split', { splitFromLocalId: 'r1' })];

  it('stays listed as decided after its finding is answered, so it can be undone, and both parts still go to the final review', () => {
    const m = model({ diff: split });
    expect(statuses(m, 'fix:requirement_holds_others')).toEqual({ r1: 'here' });
    expect(statuses(m, 'final')).toEqual({ r1: 'open', 'r1-split': 'open' });
  });

  it('merges the added item after its original, and drops it on undo', () => {
    const before = [{ localId: 'r1' }, { localId: 'r2' }];
    const merged = mergeChangedEntries<{ localId: string; splitFromLocalId?: string }>(before, [{ localId: 'r1' }, { localId: 'r1-split', splitFromLocalId: 'r1' }]);
    expect(merged.map((x) => x.localId)).toEqual(['r1', 'r1-split', 'r2']);
    expect(mergeChangedEntries(merged, [], ['r1-split']).map((x) => x.localId)).toEqual(['r1', 'r2']);
  });
});
