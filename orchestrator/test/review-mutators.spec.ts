import { BadRequestException, NotFoundException } from '@nestjs/common';
import {
  acknowledgeRecords,
  chooseCustomerLinks,
  excludeEntries,
  overrideDuplicates,
  resolveAssets,
  setReviewed,
  setSkipApproval,
  undoOverrides,
} from '../src/modules/pipeline/review-mutators';

// The review decisions as pure functions over the stored review tree (and the warnings, for assets and acknowledgements): no I/O, the input is
// never changed, and a throw means nothing is applied. The per-item service methods and the bulk review-decisions endpoint both run these.

const e = (localId: string, extra: Record<string, unknown> = {}): any => ({
  localId, parentLocalId: null, type: 'Requirement', title: `T-${localId}`, description: `d-${localId}`, action: 'create', existingAdoId: null,
  similarity: null, sourceHash: `h-${localId}`, customerId: null, figureIds: [], uncaptionedFigureIds: [], insignificantFigureIds: [], tableIds: [], ...extra,
});

const skip = (localId: string, extra: Record<string, unknown> = {}) =>
  e(localId, { action: 'dedup_skip', existingAdoId: 700, similarity: 0.93, matchedText: 'the existing text', ...extra });

const ctx = { jobId: 'job-1' };

// jest's toThrow(errorObject) compares only the message; the per-item methods' callers also rely on the exception class (its HTTP status).
declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace jest {
    interface Matchers<R> {
      toThrowExactly(expected: Error): R;
    }
  }
}
expect.extend({
  toThrowExactly(fn: () => unknown, expected: Error) {
    try {
      fn();
    } catch (error) {
      const pass = error instanceof Error && error.constructor === expected.constructor && error.message === expected.message;
      const got = error instanceof Error ? `${error.constructor.name}('${error.message}')` : String(error);
      return { pass, message: () => `expected ${expected.constructor.name}('${expected.message}'), got ${got}` };
    }
    return { pass: false, message: () => `expected ${expected.constructor.name}('${expected.message}'), but nothing was thrown` };
  },
});

// Calls `fn` on a deep copy of `input` twice: the results are deep-equal and the input is untouched.
function expectPure<T>(input: T, fn: (copy: T) => unknown): void {
  const before = structuredClone(input);
  const first = fn(input);
  expect(input).toEqual(before);
  expect(fn(structuredClone(before))).toEqual(first);
}

describe('excludeEntries', () => {
  it('flips excluded on every listed entry and leaves the others untouched', () => {
    const out = excludeEntries([e('a'), e('b'), e('c')], ['a', 'c'], true);
    expect(out.map((entry) => entry.excluded)).toEqual([true, undefined, true]);
  });

  it('can include an excluded entry again', () => {
    expect(excludeEntries([e('a', { excluded: true })], ['a'], false)[0].excluded).toBe(false);
  });

  it('throws not found, with today\'s message, when a listed localId does not exist', () => {
    expect(() => excludeEntries([e('a')], ['a', 'nope'], true)).toThrowExactly(new NotFoundException('Diff entry nope not found'));
  });

  it('is pure', () => {
    expectPure([e('a'), e('b')], (diff) => excludeEntries(diff, ['b'], true));
  });
});

describe('setReviewed', () => {
  it('marks every requested entry and leaves the others untouched', () => {
    const diff = [e('a'), e('b'), e('c')];
    const out = setReviewed(diff, ['a', 'b'], true);
    expect(out.map((entry) => entry.reviewed)).toEqual([true, true, undefined]);
    expect(out[2]).toBe(diff[2]);
  });

  it('keeps an entry already in the wanted state as it is', () => {
    const diff = [e('a', { reviewed: true })];
    expect(setReviewed(diff, ['a'], true)[0]).toBe(diff[0]);
  });

  it('can clear the flag again', () => {
    expect(setReviewed([e('a', { reviewed: true })], ['a'], false)[0].reviewed).toBe(false);
  });

  it('refuses the whole request when any id is unknown, naming the missing ids', () => {
    expect(() => setReviewed([e('a')], ['a', 'x', 'y'], true)).toThrowExactly(new NotFoundException('Diff entries not found: x, y'));
  });

  it('is pure', () => {
    expectPure([e('a'), e('b')], (diff) => setReviewed(diff, ['a'], true));
  });
});

describe('setSkipApproval', () => {
  it('approves exactly the listed skips and counts the ones that changed', () => {
    const { diff, changed } = setSkipApproval([skip('a'), skip('b', { skipApproved: true }), skip('c')], ['a', 'b'], true);
    expect(diff.map((entry) => entry.skipApproved)).toEqual([true, true, undefined]);
    expect(changed).toBe(1);
  });

  it('takes an approval back', () => {
    const { diff, changed } = setSkipApproval([skip('a', { skipApproved: true })], ['a'], false);
    expect(diff[0].skipApproved).toBe(false);
    expect(changed).toBe(1);
  });

  it('counts a listed id once when it is listed twice', () => {
    expect(setSkipApproval([skip('a')], ['a', 'a'], true).changed).toBe(1);
  });

  it('accepts a reuse changed since it was written that has a statement', () => {
    const { diff } = setSkipApproval([e('a', { action: 'reuse', existingAdoId: 9, changedSinceWritten: true, statement: 's' })], ['a'], true);
    expect(diff[0].skipApproved).toBe(true);
  });

  it('refuses an empty list', () => {
    expect(() => setSkipApproval([skip('a')], [], true)).toThrowExactly(new BadRequestException('no items to decide'));
  });

  it('is all or none: one listed item that is not a skip refuses the whole list', () => {
    expect(() => setSkipApproval([skip('a'), e('b')], ['a', 'b'], true)).toThrowExactly(
      new BadRequestException('Diff entry b is not a skipped near-duplicate or an item changed since it was written'),
    );
  });

  it('refuses an item that is not in the diff', () => {
    expect(() => setSkipApproval([skip('a')], ['a', 'nope'], true)).toThrowExactly(new NotFoundException('Diff entry nope not found'));
  });

  it('is pure', () => {
    expectPure([skip('a'), skip('b')], (diff) => setSkipApproval(diff, ['a', 'b'], true));
  });
});

describe('overrideDuplicates', () => {
  const opts = { linkTree: true, relateToExisting: false };

  it('turns each listed skip into a new item that remembers what it matched, dropping the approval and the matched text', () => {
    const [a] = overrideDuplicates([skip('a', { skipApproved: true })], ['a'], opts);
    expect(a).toMatchObject({
      action: 'create',
      existingAdoId: null,
      similarity: null,
      duplicateOf: { existingAdoId: 700, similarity: 0.93 },
      duplicateOverride: { linkTree: true, relateToExisting: false },
      traceLinks: [],
    });
    expect(a).not.toHaveProperty('skipApproved');
    expect(a).not.toHaveProperty('matchedText');
  });

  it('adds one resolved Related link to the existing item when asked, keeping the links the entry already had', () => {
    const own = { sourceLocalId: 'a', referenceName: 'System.LinkTypes.Hierarchy-Reverse', displayName: 'Parent', targetKind: 'inJob', resolutionStatus: 'resolved' };
    const [a] = overrideDuplicates([skip('a', { traceLinks: [own] })], ['a'], { linkTree: false, relateToExisting: true });
    expect(a.traceLinks).toEqual([
      own,
      { sourceLocalId: 'a', referenceName: 'System.LinkTypes.Related', displayName: 'Related', targetKind: 'crossJob', resolvedAdoId: 700, resolutionStatus: 'resolved' },
    ]);
  });

  it('marks a reuse changed since it was written with its source', () => {
    const [a] = overrideDuplicates([e('a', { action: 'reuse', existingAdoId: 9, similarity: 1, changedSinceWritten: true })], ['a'], opts);
    expect(a.duplicateOf).toEqual({ existingAdoId: 9, similarity: 1, source: 'changed_since_written' });
  });

  it('applies to every listed item', () => {
    const out = overrideDuplicates([skip('a'), skip('b'), skip('c')], ['a', 'c'], opts);
    expect(out.map((entry) => entry.action)).toEqual(['create', 'dedup_skip', 'create']);
  });

  it('refuses a plain create or an exact reuse, with today\'s message', () => {
    const message = 'only an item skipped as a near-duplicate, or one that changed since it was written, can be created anyway';
    expect(() => overrideDuplicates([e('a')], ['a'], opts)).toThrowExactly(new BadRequestException(message));
    expect(() => overrideDuplicates([e('a', { action: 'reuse', existingAdoId: 9 })], ['a'], opts)).toThrowExactly(new BadRequestException(message));
  });

  it('throws not found for an entry that is not in the diff', () => {
    expect(() => overrideDuplicates([skip('a')], ['a', 'nope'], opts)).toThrowExactly(new NotFoundException('Diff entry nope not found'));
  });

  it('is pure', () => {
    expectPure([skip('a'), skip('b')], (diff) => overrideDuplicates(diff, ['a', 'b'], { linkTree: false, relateToExisting: true }));
  });
});

describe('undoOverrides', () => {
  it('returns a created-anyway item to the skip it was, removing only the Related link the override added', () => {
    const own = { sourceLocalId: 'a', referenceName: 'System.LinkTypes.Hierarchy-Reverse', displayName: 'Parent', targetKind: 'inJob', resolutionStatus: 'resolved' };
    const created = overrideDuplicates([skip('a', { traceLinks: [own] })], ['a'], { linkTree: true, relateToExisting: true });
    const [a] = undoOverrides(created, ['a']);
    expect(a).toMatchObject({ action: 'dedup_skip', existingAdoId: 700, similarity: 0.93, traceLinks: [own] });
    expect(a).not.toHaveProperty('duplicateOf');
    expect(a).not.toHaveProperty('duplicateOverride');
    expect(a).not.toHaveProperty('skipApproved');
  });

  it('returns a reuse changed since it was written to that flagged reuse', () => {
    const created = overrideDuplicates([e('a', { action: 'reuse', existingAdoId: 9, similarity: 1, changedSinceWritten: true })], ['a'], { linkTree: true, relateToExisting: false });
    expect(undoOverrides(created, ['a'])[0]).toMatchObject({ action: 'reuse', existingAdoId: 9, similarity: 1 });
  });

  it('refuses an item that was not created anyway, and one not in the diff', () => {
    expect(() => undoOverrides([e('a')], ['a'])).toThrowExactly(new BadRequestException('this item was not created anyway'));
    expect(() => undoOverrides([e('a')], ['nope'])).toThrowExactly(new NotFoundException('Diff entry nope not found'));
  });

  it('is pure', () => {
    const created = overrideDuplicates([skip('a'), skip('b')], ['a', 'b'], { linkTree: true, relateToExisting: true });
    expectPure(created, (diff) => undoOverrides(diff, ['a', 'b']));
  });
});

describe('chooseCustomerLinks', () => {
  const cand = (adoId: number) => ({ adoId, type: 'Requirement', title: `T${adoId}`, areaPath: 'Customer\\Shapes', parentId: null, customerId: 'X-ABC-124' });
  const pending = (localId: string) => ({
    sourceLocalId: localId, referenceName: 'Microsoft.VSTS.Common.Affects-Forward', displayName: 'Affects', targetKind: 'crossJob', targetCustomerId: 'X-ABC-124',
    origin: 'customer_code', resolutionStatus: 'needs_choice', candidates: [cand(500), cand(731)],
  });
  const linked = (localId: string) => e(localId, { traceLinks: [pending(localId)] });

  it('turns each choice into one resolved link per chosen item, on the item it belongs to', () => {
    const out = chooseCustomerLinks([linked('n1'), linked('n2')], [
      { localId: 'n1', code: 'X-ABC-124', adoIds: [500, 731] },
      { localId: 'n2', code: 'X-ABC-124', adoIds: [731] },
    ]);
    expect(out[0].traceLinks?.map((l) => [l.resolutionStatus, l.resolvedAdoId])).toEqual([['resolved', 500], ['resolved', 731]]);
    expect(out[1].traceLinks?.map((l) => [l.resolutionStatus, l.resolvedAdoId])).toEqual([['resolved', 731]]);
  });

  it('records "do not link" (no ids) as skipped', () => {
    const out = chooseCustomerLinks([linked('n1')], [{ localId: 'n1', code: 'X-ABC-124', adoIds: [] }]);
    expect(out[0].traceLinks?.map((l) => l.resolutionStatus)).toEqual(['skipped']);
  });

  it('refuses an item that is not a candidate and a code with nothing to choose as bad requests, and an unknown item as not found', () => {
    expect(() => chooseCustomerLinks([linked('n1')], [{ localId: 'n1', code: 'X-ABC-124', adoIds: [999] }])).toThrowExactly(
      new BadRequestException('#999 is not one of the candidates for X-ABC-124'),
    );
    expect(() => chooseCustomerLinks([linked('n1')], [{ localId: 'n1', code: 'Q-NONE-1', adoIds: [] }])).toThrowExactly(
      new BadRequestException('customer code Q-NONE-1 has nothing to choose'),
    );
    expect(() => chooseCustomerLinks([linked('n1')], [{ localId: 'nope', code: 'X-ABC-124', adoIds: [500] }])).toThrowExactly(new NotFoundException('Diff entry nope not found'));
  });

  it('is pure', () => {
    expectPure([linked('n1'), linked('n2')], (diff) => chooseCustomerLinks(diff, [{ localId: 'n2', code: 'X-ABC-124', adoIds: [500] }]));
  });
});

describe('resolveAssets', () => {
  const TABLE_HTML = '<table><tbody><tr><td>Input voltage</td><td>18 V to 32 V</td></tr></tbody></table>';
  const record = (extra: Record<string, unknown> = {}): any => ({
    kind: 'assets_unattached',
    severity: 'needs_review',
    nodeIds: [],
    raw: '2 figures and 1 table of the document are not inside any requirement or section',
    detail: {
      figure_ids: ['f1', 'f2', 'f3'],
      table_ids: ['t4'],
      figure_captioned: { f1: true, f2: false, f3: false },
      table_html: { t4: TABLE_HTML },
      ...extra,
    },
  });
  const state = (diff: any[], warnings: any[] = [record()]) => ({ diff, warnings });
  const resolutions = (s: { warnings: any[] }) => s.warnings[0].detail.resolutions;

  it('attaches a captioned figure to the figure list and an uncaptioned one to the uncaptioned list, recording each decision', () => {
    const out = resolveAssets(state([e('a'), e('b')]), [
      { assetId: 'f1', decision: 'attach', targetLocalId: 'a' },
      { assetId: 'f3', decision: 'attach', targetLocalId: 'b' },
    ], ctx);
    expect(out.diff[0].figureIds).toEqual(['f1']);
    expect(out.diff[1].uncaptionedFigureIds).toEqual(['f3']);
    expect(resolutions(out)).toEqual({ f1: { decision: 'attached', targetLocalId: 'a' }, f3: { decision: 'attached', targetLocalId: 'b' } });
  });

  it('attaches a table by writing the table into the description, and undo removes exactly that', () => {
    const attached = resolveAssets(state([e('a')]), [{ assetId: 't4', decision: 'attach', targetLocalId: 'a' }], ctx);
    expect(attached.diff[0]).toMatchObject({ tableIds: ['t4'], description: `d-a\n\n${TABLE_HTML}` });
    const undone = resolveAssets(attached, [{ assetId: 't4', decision: 'undo' }], ctx);
    expect(undone.diff[0]).toMatchObject({ tableIds: [], description: 'd-a' });
    expect(resolutions(undone)).toEqual({});
  });

  it('marks assets not needed, detaching one that was attached', () => {
    const attached = resolveAssets(state([e('a')]), [{ assetId: 'f1', decision: 'attach', targetLocalId: 'a' }], ctx);
    const out = resolveAssets(attached, [{ assetId: 'f1', decision: 'not_needed' }, { assetId: 'f2', decision: 'not_needed' }], ctx);
    expect(out.diff[0].figureIds).toEqual([]);
    expect(resolutions(out)).toEqual({ f1: { decision: 'not_needed' }, f2: { decision: 'not_needed' } });
  });

  it('moves an asset that is already attached: it is never on two items', () => {
    const out = resolveAssets(state([e('a'), e('b')]), [
      { assetId: 'f1', decision: 'attach', targetLocalId: 'a' },
      { assetId: 'f1', decision: 'attach', targetLocalId: 'b' },
    ], ctx);
    expect([out.diff[0].figureIds, out.diff[1].figureIds]).toEqual([[], ['f1']]);
  });

  it('refuses an attach without a target, a target that is excluded or already exists, and one not in the tree', () => {
    const s = state([e('x', { excluded: true }), e('r', { action: 'reuse', existingAdoId: 9 })]);
    expect(() => resolveAssets(s, [{ assetId: 'f1', decision: 'attach' }], ctx)).toThrowExactly(new BadRequestException('targetLocalId is required to attach an asset'));
    expect(() => resolveAssets(s, [{ assetId: 'f1', decision: 'attach', targetLocalId: 'x' }], ctx)).toThrowExactly(
      new BadRequestException('Diff entry x is excluded, so it cannot take a figure or table'),
    );
    expect(() => resolveAssets(s, [{ assetId: 'f1', decision: 'attach', targetLocalId: 'r' }], ctx)).toThrowExactly(
      new BadRequestException('Figures and tables are not attached to items that already exist'),
    );
    expect(() => resolveAssets(s, [{ assetId: 'f1', decision: 'attach', targetLocalId: 'nope' }], ctx)).toThrowExactly(new NotFoundException('Diff entry nope not found'));
  });

  it('refuses an asset not waiting for a decision on this job, naming the job, and an undo with nothing to undo', () => {
    expect(() => resolveAssets(state([e('a')]), [{ assetId: 'f99', decision: 'not_needed' }], ctx)).toThrowExactly(
      new NotFoundException('No figure or table f99 is waiting for a decision on job job-1'),
    );
    expect(() => resolveAssets(state([e('a')]), [{ assetId: 'f1', decision: 'undo' }], ctx)).toThrowExactly(new BadRequestException('f1 has no decision to undo'));
  });

  it('refuses a table whose content is not available', () => {
    expect(() => resolveAssets(state([e('a')], [record({ table_html: {} })]), [{ assetId: 't4', decision: 'attach', targetLocalId: 'a' }], ctx)).toThrowExactly(
      new BadRequestException('The content of table t4 is not available, so it cannot be written'),
    );
  });

  it('is pure', () => {
    expectPure(state([e('a'), e('b')]), (s) => resolveAssets(s, [
      { assetId: 'f1', decision: 'attach', targetLocalId: 'a' },
      { assetId: 't4', decision: 'attach', targetLocalId: 'b' },
      { assetId: 'f2', decision: 'not_needed' },
    ], ctx));
  });
});

describe('acknowledgeRecords', () => {
  const rec = (kind: string, raw: string, extra: Record<string, unknown> = {}) => ({ kind, severity: 'needs_review', nodeIds: [] as string[], raw, ...extra });

  it('acknowledges every record of the kind, counting the records and items that changed', () => {
    const warnings = [rec('k', 'one', { nodeIds: ['a', 'b'] }), rec('k', 'two', { nodeIds: ['b'], acknowledged: true }), rec('other', 'x'), 'legacy text'];
    const out = acknowledgeRecords(warnings as any, { kind: 'k', acknowledged: true }, ctx);
    expect(out.warnings.map((w: any) => (typeof w === 'string' ? w : w.acknowledged))).toEqual([true, true, undefined, 'legacy text']);
    expect(out.changedRecords).toBe(1);
    expect(out.changedNodeIds).toEqual(['a', 'b']);
  });

  it('acknowledges only the records whose raw text is listed', () => {
    const out = acknowledgeRecords([rec('k', 'one'), rec('k', 'two')] as any, { kind: 'k', raws: ['two'], acknowledged: true }, ctx);
    expect(out.warnings.map((w: any) => w.acknowledged)).toEqual([undefined, true]);
  });

  it('can clear the flag, keeping every other field of the record', () => {
    const out = acknowledgeRecords([rec('k', 'one', { acknowledged: true, detail: { x: 1 } })] as any, { kind: 'k', acknowledged: false }, ctx);
    expect(out.warnings[0]).toEqual(rec('k', 'one', { acknowledged: false, detail: { x: 1 } }));
  });

  it('throws not found, naming the job, when no record of the kind matches', () => {
    expect(() => acknowledgeRecords([rec('k', 'one')] as any, { kind: 'none', acknowledged: true }, ctx)).toThrowExactly(
      new NotFoundException('No none warning found on job job-1'),
    );
  });

  it('is pure', () => {
    expectPure([rec('k', 'one', { nodeIds: ['a'] }), rec('k', 'two')] as any[], (w) => acknowledgeRecords(w, { kind: 'k', acknowledged: true }, ctx));
  });
});
