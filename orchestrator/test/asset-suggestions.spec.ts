import { suggestAssetTargets } from '../src/modules/pipeline/asset-suggestions';

// The figure's suggested item (review wizard decision 6): the "Goes to" picker of a figure no item carries starts on the item the document
// places just before it -- the not-left-out Requirement whose last block is the nearest one at or before the figure's block (any item when no
// Requirement qualifies). A figure with no block (the loader could not place it, or the record never had one) gets no suggestion.

const record = (figureBlocks: Record<string, string | null>, tableIds: string[] = []) => ({
  kind: 'assets_unattached',
  detail: { figure_ids: Object.keys(figureBlocks), table_ids: tableIds, figure_blocks: figureBlocks },
});

const e = (localId: string, blockId: string | null, extra: Record<string, unknown> = {}) => ({
  localId,
  parentLocalId: null as string | null,
  type: 'Requirement',
  action: 'create',
  sourceRef: { blockId, lastBlockId: null as string | null },
  ...extra,
});

describe('suggestAssetTargets', () => {
  it('places an item with no block (a table row) by the record\'s item_positions: a figure after its table finds it, one before does not', () => {
    const rec = { kind: 'assets_unattached', detail: { figure_ids: ['after', 'before'], table_ids: [], figure_blocks: { after: 'b6', before: 'b5' }, item_positions: { row: 5.5 } } };
    const diff = [e('r1', 'b2'), e('row', null)];
    expect(suggestAssetTargets(rec, diff)).toEqual({ after: 'row', before: 'r1' });
  });

  it('an item with its own block keeps it, whatever item_positions says', () => {
    const rec = { kind: 'assets_unattached', detail: { figure_ids: ['f0'], table_ids: [], figure_blocks: { f0: 'b4' }, item_positions: { r1: 9.5 } } };
    expect(suggestAssetTargets(rec, [e('r1', 'b3')])).toEqual({ f0: 'r1' });
  });

  it('a figure before the first item gets no suggestion', () => {
    expect(suggestAssetTargets(record({ f0: 'b1' }), [e('r1', 'b3'), e('r2', 'b8')])).toEqual({ f0: null });
  });

  it('a figure between two items is suggested for the earlier one', () => {
    expect(suggestAssetTargets(record({ f0: 'b5' }), [e('r1', 'b3'), e('r2', 'b8')])).toEqual({ f0: 'r1' });
  });

  it("an item's last block places it, before its first block", () => {
    const diff = [e('r1', 'b2', { sourceRef: { blockId: 'b2', lastBlockId: 'b6' } }), e('r2', 'b4')];
    expect(suggestAssetTargets(record({ f0: 'b7' }), diff)).toEqual({ f0: 'r1' });
  });

  it('compares block numbers, not their text (b10 comes after b9)', () => {
    expect(suggestAssetTargets(record({ f0: 'b10' }), [e('r1', 'b2'), e('r2', 'b9')])).toEqual({ f0: 'r2' });
  });

  it('a figure on the same block as an item is suggested for that item', () => {
    expect(suggestAssetTargets(record({ f0: 'b4' }), [e('r1', 'b2'), e('r2', 'b4')])).toEqual({ f0: 'r2' });
  });

  it('a left-out candidate is skipped, also when it is left out through its parent', () => {
    const diff = [
      e('r1', 'b2'),
      e('r2', 'b5', { excluded: true }),
      e('F1', 'b6', { type: 'Feature', excluded: true }),
      e('r3', 'b7', { parentLocalId: 'F1' }),
    ];
    expect(suggestAssetTargets(record({ f0: 'b8' }), diff)).toEqual({ f0: 'r1' });
  });

  it('a Requirement is preferred to a nearer item of another type', () => {
    const diff = [e('r1', 'b2'), e('F1', 'b5', { type: 'Feature' })];
    expect(suggestAssetTargets(record({ f0: 'b6' }), diff)).toEqual({ f0: 'r1' });
  });

  it('any item is suggested when no Requirement qualifies', () => {
    const diff = [e('E1', 'b1', { type: 'Epic' }), e('F1', 'b3', { type: 'Feature' }), e('r1', 'b9')];
    expect(suggestAssetTargets(record({ f0: 'b4' }), diff)).toEqual({ f0: 'F1' });
  });

  it('an item that already exists is never suggested, since a figure cannot be attached to it', () => {
    const diff = [e('r1', 'b2'), e('r2', 'b4', { action: 'reuse' }), e('r3', 'b5', { action: 'dedup_skip' })];
    expect(suggestAssetTargets(record({ f0: 'b6' }), diff)).toEqual({ f0: 'r1' });
  });

  it('a missing block gets no suggestion: a figure the loader could not place, one absent from the record, or an unreadable id', () => {
    const rec = { kind: 'assets_unattached', detail: { figure_ids: ['f0', 'f1', 'f2'], table_ids: [], figure_blocks: { f0: null, f2: 'x7' } } };
    expect(suggestAssetTargets(rec, [e('r1', 'b2')])).toEqual({ f0: null, f1: null, f2: null });
  });

  it('an item without a block is not a candidate', () => {
    const diff = [e('r1', 'b2'), e('r2', null), { ...e('r3', null), sourceRef: null }];
    expect(suggestAssetTargets(record({ f0: 'b6' }), diff)).toEqual({ f0: 'r1' });
  });

  it('a table gets no suggestion, since the record holds no block for a table', () => {
    expect(suggestAssetTargets(record({ f0: 'b5' }, ['t0']), [e('r1', 'b3')])).toEqual({ f0: 'r1', t0: null });
  });

  it('a record without a detail gives no suggestions', () => {
    expect(suggestAssetTargets({ kind: 'assets_unattached' }, [e('r1', 'b3')])).toEqual({});
  });

  it('is pure: the same input twice gives the same output, and the input is not changed', () => {
    const rec = record({ f0: 'b5', f1: null }, ['t0']);
    const diff = [e('r1', 'b3'), e('r2', 'b8', { excluded: true })];
    const before = JSON.parse(JSON.stringify({ rec, diff }));
    expect(suggestAssetTargets(rec, diff)).toEqual(suggestAssetTargets(rec, diff));
    expect({ rec, diff }).toEqual(before);
  });
});
