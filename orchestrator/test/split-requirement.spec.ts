import { splitParts, splitRequirement, unsplitRequirement } from '../src/modules/pipeline/split-requirement';
import { reviewChanges } from '../src/modules/pipeline/review-log';

const TEXT = 'The remote shall pass a test before it is packed. bit_1\tThe receiver shall run a self-test.\n\nSYS_39';
const entry = (extra: Record<string, unknown> = {}) =>
  ({
    localId: 'r1', parentLocalId: 'f', type: 'Requirement', title: 'Requirement', description: TEXT, statement: TEXT.split('\n\n')[0], action: 'create',
    existingAdoId: null, similarity: null, sourceHash: 'h', customerId: 'tst_2', figureIds: ['fig'], qualityScore: 3, qualityIssues: ['x'],
    suggestion: { id: 's' }, traceLinks: [{ targetCustomerId: 'SYS_39' }], ...extra,
  }) as never;
const finding = () =>
  ({ kind: 'requirement_holds_others', severity: 'needs_review', nodeIds: ['r1'], detail: { byItem: { r1: ['bit_1', 'bit_1'] } }, raw: '1 item holds 2' }) as never;
const at = TEXT.indexOf('bit_1');

describe('splitting a requirement', () => {
  it('keeps every word: the code becomes the Customer ID and the rest follows it', () => {
    const { diff, warnings } = splitRequirement([entry()], [finding()], { localId: 'r1', at, customerId: 'bit_1' });
    const [first, second] = diff as unknown as Record<string, unknown>[];
    expect(first.description).toBe('The remote shall pass a test before it is packed.');
    expect(second.description).toBe('The receiver shall run a self-test.\n\nSYS_39');
    expect(second).toMatchObject({ localId: 'r1-split', parentLocalId: 'f', customerId: 'bit_1', statement: 'The receiver shall run a self-test.', figureIds: [] });
    expect(second.traceLinks).toHaveLength(1); // the part that names SYS_39
    expect(first).toMatchObject({ customerId: 'tst_2', figureIds: ['fig'], traceLinks: [], qualityScore: null });
    expect(first).not.toHaveProperty('suggestion');
    expect(first.sourceHash).not.toBe(second.sourceHash);
    expect(warnings).toEqual([]); // the finding is answered
  });

  it('undoes to exactly what was there', () => {
    const before = { diff: [entry()], warnings: [finding()] };
    const split = splitRequirement(before.diff, before.warnings, { localId: 'r1', at, customerId: 'bit_1' });
    expect(unsplitRequirement(split.diff, split.warnings, 'r1')).toEqual(before);
    expect(reviewChanges(before, split).map((e) => e.decision)).toEqual(['Split into two requirements', 'Added by splitting']);
  });

  it('refuses an ID already used, a second split of the same item, and a cut that loses a part or breaks a table', () => {
    const other = entry({ localId: 'r2', customerId: 'bit_1' });
    expect(() => splitRequirement([entry(), other], [], { localId: 'r1', at, customerId: 'bit_1' })).toThrow('already another item');
    const once = splitRequirement([entry()], [], { localId: 'r1', at, customerId: 'bit_1' });
    expect(() => splitRequirement(once.diff, [], { localId: 'r1', at: 5, customerId: null })).toThrow('already split');
    expect(() => splitParts(TEXT, 0, null)).toThrow();
    expect(() => splitParts('a <table><tr><td>x y</td></tr></table>', 20, null)).toThrow('table');
  });
});

describe('two items sharing one ID', () => {
  it('refuses to split, so neither is changed', () => {
    expect(() => splitRequirement([entry(), entry({ title: 'Other' })], [finding()], { localId: 'r1', at, customerId: 'bit_1' })).toThrow('share one internal ID');
  });

  it('undo replaces only the split copy', () => {
    const split = splitRequirement([entry()], [finding()], { localId: 'r1', at, customerId: 'bit_1' });
    const other = entry({ title: 'Other' });
    const { diff } = unsplitRequirement([...split.diff, other], split.warnings, 'r1');
    expect(diff).toEqual([entry(), other]);
  });
});

describe('what a split copies and what undo must not lose', () => {
  it('leaves figures and discussion notes on the first part only', () => {
    const { diff } = splitRequirement([entry({ uncaptionedFigureIds: ['u1'], detachedFigureIds: ['d1'], discussion: [{ text: 'n' }] })], [], { localId: 'r1', at, customerId: 'bit_1' });
    expect(diff[1]).toMatchObject({ uncaptionedFigureIds: [], detachedFigureIds: [], discussion: [] });
    expect(diff[0]).toMatchObject({ uncaptionedFigureIds: ['u1'] });
  });

  it('refuses to undo while a figure attached after the split would be lost', () => {
    const split = splitRequirement([entry()], [], { localId: 'r1', at, customerId: 'bit_1' });
    for (const targetLocalId of ['r1', 'r1-split']) {
      const assets = { kind: 'assets_unattached', nodeIds: [], raw: 'a', detail: { resolutions: { f9: { decision: 'attached', targetLocalId } } } } as never;
      expect(() => unsplitRequirement(split.diff, [assets], 'r1')).toThrow('attached after the split');
    }
  });
});
