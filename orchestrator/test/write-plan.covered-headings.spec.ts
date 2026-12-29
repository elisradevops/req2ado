import { reviewProgressOf } from '../src/modules/pipeline/review-progress';
import { buildWritePreview, checkExternalParentRoots, findOrphanedSelections, selectEntriesToCreate, type WritePlanEntry } from '../src/modules/pipeline/write-plan';

function entry(partial: Partial<WritePlanEntry> & { localId: string; excluded?: boolean }): WritePlanEntry {
  return { parentLocalId: null, type: 'Requirement', action: 'create', existingAdoId: null, ...partial };
}
const existing = (localId: string, parentLocalId: string) => entry({ localId, parentLocalId, action: 'dedup_skip', existingAdoId: 7 });

// "old" holds only requirements that already exist; "new" holds one new requirement.
const diff = () => [
  entry({ localId: 'old', type: 'Epic' }),
  entry({ localId: 'oldF', type: 'Feature', parentLocalId: 'old' }),
  existing('r1', 'oldF'),
  entry({ localId: 'new', type: 'Epic' }),
  entry({ localId: 'newF', type: 'Feature', parentLocalId: 'new' }),
  entry({ localId: 'r2', parentLocalId: 'newF' }),
];

const created = (rows: WritePlanEntry[]) =>
  selectEntriesToCreate(rows, () => false, { resumedAdoIdByLocalId: new Map() }).toCreate.map((e) => e.localId);

describe('headings whose requirements all already exist', () => {
  it('are not created, while a heading with a new requirement is', () => {
    expect(created(diff())).toEqual(['new', 'newF', 'r2']);
    expect(buildWritePreview(diff()).createdByType).toEqual({ Epic: 1, Feature: 1, Requirement: 1 });
  });

  it('are created again once one of their requirements is to be created', () => {
    const rows = diff().map((e) => (e.localId === 'r1' ? { ...e, action: 'create', existingAdoId: null } : e));
    expect(created(rows)).toEqual(['old', 'oldF', 'r1', 'new', 'newF', 'r2']);
  });

  it('are still created when nothing under them exists yet, whatever was excluded', () => {
    const rows = [entry({ localId: 'e', type: 'Epic' }), entry({ localId: 'r', parentLocalId: 'e', excluded: true } as never)];
    expect(selectEntriesToCreate(rows, (e) => e.localId === 'r', { resumedAdoIdByLocalId: new Map() }).toCreate.map((e) => e.localId)).toEqual(['e']);
  });

  it('take no parent link and leave no selected item without a parent', () => {
    const roots = checkExternalParentRoots(diff(), () => false, 99);
    expect(roots.status === 'ok' ? roots.roots.map((e) => e.localId) : roots.status).toEqual(['new']);
    expect(findOrphanedSelections(diff(), () => false, { resumedAdoIdByLocalId: new Map(), selectedLocalIds: ['oldF'] })).toEqual([]);
  });

  it('are not counted as items to review', () => {
    expect(reviewProgressOf(diff())).toEqual({ reviewed: 0, reviewable: 3 });
  });
});
