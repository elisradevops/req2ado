import { describe, expect, it } from 'vitest';
import { buildWizardModel, itemsToCheck, wizardNotes } from './reviewWizard';
import { buildKindGroups, KIND_META } from './warningKinds';

const item = (localId: string, parentLocalId: string | null = null) => ({
  localId,
  parentLocalId,
  type: 'Requirement',
  title: localId,
  action: 'create' as const,
});

const finding = (kind: string, nodeIds: string[]) => ({ kind, severity: 'needs_review' as const, nodeIds, detail: {}, raw: `${kind} raw` });

function read(kind: string, nodeIds: string[]) {
  const warnings = [finding(kind, nodeIds)];
  const kindGroups = buildKindGroups(warnings);
  const model = buildWizardModel({ diff: [item('a')], kindGroups, reviewedIds: new Set<string>(), leftOutIds: new Set<string>(), warnings });
  return { steps: model.steps.map((step) => step.id), notes: wizardNotes(kindGroups), check: itemsToCheck(kindGroups) };
}

describe('what a warning asks of the reviewer', () => {
  it('is declared by every kind', () => {
    for (const [kind, meta] of Object.entries(KIND_META)) expect(['decide', 'change', 'tell', 'missing'], kind).toContain(meta.asks);
  });

  it.each(['near_duplicate_kept', 'low_grounding', 'oversized_requirement'])('%s naming an item is a step', (kind) => {
    const result = read(kind, ['a']);
    expect(result.steps).toContain(`warn:${kind}`);
    expect(result.notes).toHaveLength(0);
  });

  it.each(['external_reference', 'customer_code_not_found'])('%s naming an item is information, not a step', (kind) => {
    const result = read(kind, ['a']);
    expect(result.steps).not.toContain(`warn:${kind}`);
    expect(result.notes.map((group) => group.kind)).toEqual([kind]);
  });

  it.each(['dropped_blocks', 'requirements_not_items', 'items_lost'])('%s is to check before writing', (kind) => {
    const result = read(kind, []);
    expect(result.steps).not.toContain(`warn:${kind}`);
    expect(result.notes).toHaveLength(0);
    expect(result.check.map((group) => group.kind)).toEqual([kind]);
  });
});
