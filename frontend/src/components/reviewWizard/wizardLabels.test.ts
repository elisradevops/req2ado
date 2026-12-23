import { describe, expect, it } from 'vitest';
import {
  DECISION_MEANING,
  DECISION_VARIANT,
  MEANING_TONE,
  decisionButtonLabel,
  decisionsOf,
  decidedOfItem,
  decidedOfRecord,
  firstOpenStep,
  nowCardText,
  phaseChipStatus,
  reviewCtaLabel,
  scopeSuffix,
} from './wizardLabels';
import type { WizardModel, WizardPhase, WizardStep } from '../../utils/reviewWizard';

describe('scopeSuffix (decision 16)', () => {
  it('says "all N" when nothing is selected and there are several open rows', () => {
    expect(scopeSuffix(4, 0)).toBe('all 4');
  });
  it('says "N selected" when rows are selected', () => {
    expect(scopeSuffix(2, 2)).toBe('2 selected');
  });
  it('says nothing for a single open row with nothing selected', () => {
    expect(scopeSuffix(1, 0)).toBe('');
  });
});

describe('decisionButtonLabel', () => {
  it('adds the scope after a middle dot', () => {
    expect(decisionButtonLabel('approve', 4, 0)).toBe('Approve skip · all 4');
    expect(decisionButtonLabel('exclude', 2, 2)).toBe('Exclude · 2 selected');
  });
  it('is just the decision for a single open row', () => {
    expect(decisionButtonLabel('exclude', 1, 0)).toBe('Exclude');
  });
  it('words Attach as the prototype does', () => {
    expect(decisionButtonLabel('attach', 3, 0)).toBe('Attach all 3, each to its item');
    expect(decisionButtonLabel('attach', 2, 2)).toBe('Attach 2 selected, each to its item');
    expect(decisionButtonLabel('attach', 1, 0)).toBe('Attach to its item');
  });
});

describe('meaning colours (decisions 4 and 14)', () => {
  it('maps each decision to its meaning tone', () => {
    const tone = (kind: keyof typeof DECISION_MEANING) => MEANING_TONE[DECISION_MEANING[kind]];
    expect(tone('approve')).toBe('info');
    for (const kind of ['create', 'reviewed', 'keep', 'link', 'attach', 'approveFinal'] as const) expect(tone(kind)).toBe('ok');
    for (const kind of ['exclude', 'excludeFinal'] as const) expect(tone(kind)).toBe('danger');
    for (const kind of ['nolink', 'notneeded'] as const) expect(tone(kind)).toBe('neutral');
  });
  it('maps each decision to its button variant; cta is never used', () => {
    expect(DECISION_VARIANT.approve).toBe('primary');
    expect(DECISION_VARIANT.create).toBe('outline');
    expect(DECISION_VARIANT.nolink).toBe('outline');
    expect(DECISION_VARIANT.notneeded).toBe('outline');
    expect(DECISION_VARIANT.exclude).toBe('danger');
    expect(Object.values(DECISION_VARIANT)).not.toContain('cta');
  });
});

describe('decisionsOf: the buttons a step offers, in order', () => {
  it('follows the prototype per step', () => {
    expect(decisionsOf('skips')).toEqual(['approve', 'create']);
    expect(decisionsOf('imported')).toEqual(['exclude', 'reviewed']);
    expect(decisionsOf('notChecked')).toEqual(['exclude', 'reviewed']);
    expect(decisionsOf('fix:some_kind')).toEqual(['exclude', 'reviewed']);
    expect(decisionsOf('customerLinks')).toEqual(['link', 'nolink']);
    expect(decisionsOf('figures')).toEqual(['attach', 'notneeded']);
    expect(decisionsOf('warn:low_grounding')).toEqual(['keep', 'exclude']);
    expect(decisionsOf('final')).toEqual(['approveFinal', 'excludeFinal']);
  });
});

describe('nowCardText: the card says the step own two choices, never a bare "Decide"', () => {
  it('names both choices for all N rows, with the "click rows first" hint', () => {
    expect(nowCardText('imported', 3, 0)).toEqual({ title: 'Create all 3 items as they are, or exclude them', hint: 'To decide only some, click their rows first.' });
  });
  it('names both choices for the N selected once rows are ticked', () => {
    expect(nowCardText('imported', 3, 2).title).toBe('Create the 2 selected as they are, or exclude them');
    expect(nowCardText('imported', 3, 2).hint).toBe('The rest stay for later. Click a row again to leave it out.');
  });
  it('uses the singular for one row, without the "only some" hint', () => {
    expect(nowCardText('imported', 1, 0)).toEqual({ title: 'Create this item as it is, or exclude it', hint: '' });
  });
  it('words each step by what its buttons do', () => {
    expect(nowCardText('skips', 4, 0).hint).toBe('To decide only some, click their rows first. Use Compare on a row to see it next to the existing item.');
    expect(nowCardText('skips', 1, 0).title).toBe('Skip this item because it already exists, or create it as new');
    expect(nowCardText('skips', 4, 0).title).toBe('Skip all 4 items because they already exist, or create them as new');
    expect(nowCardText('figures', 3, 0).title).toBe('Attach all 3 figures and tables to their items, or mark them not needed');
    expect(nowCardText('figures', 1, 0).title).toBe('Attach this figure or table to its item, or mark it not needed');
    expect(nowCardText('figures', 3, 1).title).toBe('Attach the 1 selected to their items, or mark them not needed');
    expect(nowCardText('warn:customer_code_unmatched', 1, 0).title).toBe('Keep this item as written, or exclude it');
    expect(nowCardText('warn:customer_code_unmatched', 2, 0).title).toBe('Keep all 2 items as written, or exclude them');
    expect(nowCardText('fix:missing_customer_id', 2, 0).title).toBe('Create all 2 items as they are, or exclude them');
  });
  it('never starts with "Decide"', () => {
    for (const id of ['skips', 'imported', 'notChecked', 'figures', 'fix:x', 'warn:y'] as const)
      for (const [open, selected] of [[1, 0], [3, 0], [3, 2]]) expect(nowCardText(id, open, selected).title).not.toMatch(/^Decide/);
  });
});

describe('decidedOfItem: what a decided item row shows (from the job data, not a session log)', () => {
  const base = { localId: 'a', action: 'create', excluded: false, reviewed: false };
  it('a left-out item reads Exclude, undoable only when it was excluded itself', () => {
    expect(decidedOfItem('imported', { ...base, excluded: true }, true)).toEqual({ kind: 'exclude', label: 'Exclude', undo: 'include' });
    expect(decidedOfItem('imported', { ...base }, true)).toEqual({ kind: 'exclude', label: 'Exclude', undo: null });
  });
  it('a reviewed item reads the step’s own approving decision', () => {
    expect(decidedOfItem('imported', { ...base, reviewed: true }, false)).toEqual({ kind: 'reviewed', label: 'Mark reviewed to create', undo: 'unreviewed' });
    expect(decidedOfItem('warn:x', { ...base, reviewed: true }, false)).toEqual({ kind: 'keep', label: 'Keep', undo: 'unreviewed' });
    expect(decidedOfItem('final', { ...base, reviewed: true }, false)).toEqual({ kind: 'approveFinal', label: 'Approved', undo: 'unreviewed' });
    expect(decidedOfItem('final', { ...base, excluded: true }, true)).toEqual({ kind: 'excludeFinal', label: 'Excluded', undo: 'include' });
  });
  it('a skip reads Approve skip, or Create as new with its options', () => {
    expect(decidedOfItem('skips', { ...base, action: 'dedup_skip', skipApproved: true }, false)).toEqual({ kind: 'approve', label: 'Approve skip', undo: 'unapprove_skip' });
    expect(
      decidedOfItem('skips', { ...base, duplicateOf: { existingAdoId: 4120 }, duplicateOverride: { linkTree: false, relateToExisting: true } }, false),
    ).toEqual({ kind: 'create', label: 'Create as new, outside the tree, Related to WI-4120', undo: 'undo_create_as_new' });
    expect(decidedOfItem('skips', { ...base, duplicateOf: { existingAdoId: 4120 }, duplicateOverride: { linkTree: true, relateToExisting: false } }, false).label).toBe(
      'Create as new',
    );
  });
});

describe('decidedOfRecord: what a decided finding row shows', () => {
  const record = { raw: 'r1', nodeIds: ['a', 'b'], acknowledged: false };
  it('an acknowledged finding reads the step’s approving decision and is undone by unacknowledging it', () => {
    expect(decidedOfRecord('fix:x', { ...record, acknowledged: true }, new Set(), new Set())).toEqual({ kind: 'reviewed', label: 'Mark reviewed to create', undo: { unacknowledge: ['r1'] } });
    expect(decidedOfRecord('warn:x', { ...record, acknowledged: true }, new Set(), new Set())).toEqual({ kind: 'keep', label: 'Keep', undo: { unacknowledge: ['r1'] } });
  });
  it('a finding decided by leaving its items out reads Exclude, undone by including the items excluded themselves', () => {
    expect(decidedOfRecord('fix:x', record, new Set(['a', 'b']), new Set(['b']))).toEqual({ kind: 'exclude', label: 'Exclude', undo: { include: ['b'] } });
    expect(decidedOfRecord('fix:x', record, new Set(['a']), new Set())).toEqual({ kind: 'exclude', label: 'Exclude', undo: null });
  });
});

// The Review page's way into the wizard (U3, decision 10; prototype phases / wizardCta / barNext).
function step(id: WizardStep['id'], phase: WizardStep['phase'], total: number, open: number): WizardStep {
  return { id, phase, title: `Title of ${id}`, rows: [], total, decided: total - open, open };
}
function model(steps: WizardStep[]): WizardModel {
  const phases: WizardPhase[] = ([1, 2, 3] as const)
    .map((id) => {
      const inPhase = steps.filter((s) => s.phase === id);
      const total = inPhase.reduce((n, s) => n + s.total, 0);
      const open = inPhase.reduce((n, s) => n + s.open, 0);
      return { id, name: String(id), steps: inPhase, total, decided: total - open, open };
    })
    .filter((p) => p.steps.length > 0);
  const total = steps.reduce((n, s) => n + s.total, 0);
  const decided = steps.reduce((n, s) => n + s.decided, 0);
  return { phases, steps, overall: { decided, total, pct: 0 } };
}

describe('phaseChipStatus (page phase chips)', () => {
  it('says "N left" for Fixes and Warnings, "N to review" for the final review, and "Done" when nothing is open', () => {
    const m = model([step('skips', 1, 3, 2), step('warn:a', 2, 4, 4), step('final', 3, 5, 1)]);
    expect(m.phases.map(phaseChipStatus)).toEqual(['2 left', '4 left', '1 to review']);
    const done = model([step('skips', 1, 3, 0), step('final', 3, 5, 0)]);
    expect(done.phases.map(phaseChipStatus)).toEqual(['Done', 'Done']);
  });
});

describe('reviewCtaLabel (Write bar button)', () => {
  it('starts with the Fixes count before anything is decided', () => {
    expect(reviewCtaLabel(model([step('skips', 1, 3, 3), step('final', 3, 2, 2)]))).toBe('Start review · 3 to fix');
  });
  it('continues with the Fixes count once something is decided', () => {
    expect(reviewCtaLabel(model([step('skips', 1, 3, 2), step('final', 3, 2, 2)]))).toBe('Continue review · 2 to fix');
  });
  it('drops the count once the Fixes are done, and when there were none', () => {
    expect(reviewCtaLabel(model([step('skips', 1, 3, 0), step('final', 3, 2, 2)]))).toBe('Continue review');
    expect(reviewCtaLabel(model([step('final', 3, 2, 2)]))).toBe('Start review');
  });
});

describe('firstOpenStep (Write bar "Next:")', () => {
  it('is the first step with something open, in wizard order, or null', () => {
    const m = model([step('skips', 1, 3, 0), step('warn:a', 2, 4, 1), step('final', 3, 5, 5)]);
    expect(firstOpenStep(m)?.id).toBe('warn:a');
    expect(firstOpenStep(model([step('skips', 1, 3, 0)]))).toBeNull();
  });
});
