import * as fs from 'fs';
import * as path from 'path';
import { codesIn, lookupCustomerCodes } from '../src/modules/pipeline/customer-links';

const PATTERN = String.raw`(?<![A-Za-z0-9])(?<![A-Za-z0-9][-_./])[A-Z]{1}\-[A-Z]{3}\-\d{1,4}(?![A-Za-z0-9])(?![-_./][A-Za-z0-9])`;
const FIELD = 'Custom.CustomerId';

describe('codesIn: the same reading as ingestion', () => {
  const file = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'shared', 'test-vectors', 'customer-code-pattern.json'), 'utf8')) as {
    vectors: { pattern: string; cases: { text: string; note: string; codes: string[] }[] }[];
  };

  it('finds exactly the codes the shared vectors state', () => {
    expect(file.vectors.length).toBeGreaterThan(0);
    for (const group of file.vectors) {
      for (const c of group.cases) {
        expect({ note: c.note, codes: codesIn(c.text, group.pattern) }).toEqual({ note: c.note, codes: c.codes });
      }
    }
  });
});

const item = (id: number, customerId: string, extra: Partial<{ type: string; title: string; areaPath: string; parentId: number | null }> = {}) => ({
  id,
  type: extra.type ?? 'Requirement',
  fields: { [FIELD]: customerId, 'System.Title': extra.title ?? `Item ${id}`, 'System.AreaPath': extra.areaPath ?? 'Customer\\Shapes' },
  parentId: extra.parentId ?? null,
});

describe('lookupCustomerCodes', () => {
  const run = (over: Partial<Parameters<typeof lookupCustomerCodes>[0]> & { items?: ReturnType<typeof item>[]; ids?: Record<string, number[]> }) => {
    const items = over.items ?? [];
    const queryIds = over.queryIds ?? jest.fn(async (match: Record<string, string>) => over.ids?.[match[`${FIELD}~`]] ?? items.map((i) => i.id));
    const getItems = over.getItems ?? jest.fn(async (ids: number[]) => items.filter((i) => ids.includes(i.id)));
    return { queryIds, getItems, promise: lookupCustomerCodes({ codes: ['X-ABC-123'], pattern: PATTERN, customerIdField: FIELD, project: 'Synthetic Project', queryIds, getItems, ...over }) };
  };

  it('resolves a code carried by one item, whatever surrounds it in the field', async () => {
    const { promise } = run({ items: [item(500, 'X-ABC-123#', { title: 'Triangle Properties', parentId: 77 })] });
    const result = (await promise).get('X-ABC-123');
    expect(result).toEqual({
      status: 'resolved',
      candidates: [{ adoId: 500, type: 'Requirement', title: 'Triangle Properties', areaPath: 'Customer\\Shapes', parentId: 77, customerId: 'X-ABC-123#' }],
    });
  });

  it('searches the whole project, never one area path, and says which field', async () => {
    const { queryIds, promise } = run({ items: [item(500, 'X-ABC-123')] });
    await promise;
    expect(queryIds).toHaveBeenCalledWith({ 'System.TeamProject': 'Synthetic Project', [`${FIELD}~`]: 'X-ABC-123' });
    const sent = JSON.stringify((queryIds as jest.Mock).mock.calls);
    expect(sent).not.toMatch(/AreaPath/);
  });

  it('does not take a longer code for the one asked for', async () => {
    const { promise } = run({ items: [item(501, 'X-ABC-1234')] });
    expect((await promise).get('X-ABC-123')).toEqual({ status: 'not_found' });
  });

  it('asks the user to choose when several items carry the code, with what tells them apart', async () => {
    const { promise } = run({ items: [item(500, 'X-ABC-123#', { areaPath: 'Customer\\Shapes', parentId: 77 }), item(731, 'X-ABC-123', { areaPath: 'Customer\\Archive' })] });
    const result = (await promise).get('X-ABC-123');
    expect(result?.status).toBe('needs_choice');
    expect(result && 'candidates' in result ? result.candidates.map((c) => [c.adoId, c.areaPath, c.parentId]) : []).toEqual([
      [500, 'Customer\\Shapes', 77],
      [731, 'Customer\\Archive', null],
    ]);
  });

  it('says not found when nothing carries the code', async () => {
    const { getItems, promise } = run({ items: [], ids: { 'X-ABC-123': [] } });
    expect((await promise).get('X-ABC-123')).toEqual({ status: 'not_found' });
    expect(getItems).not.toHaveBeenCalled();
  });

  it('keeps only the allowed work item types when told which', async () => {
    const { promise } = run({ allowedTypes: ['Requirement'], items: [item(500, 'X-ABC-123', { type: 'Test Case' }), item(501, 'X-ABC-123', { type: 'Requirement' })] });
    const result = (await promise).get('X-ABC-123');
    expect(result && result.status === 'resolved' ? result.candidates[0].adoId : null).toBe(501);
  });

  it('asks about each distinct code once and fetches each item once', async () => {
    const queryIds = jest.fn(async (match: Record<string, string>) => (match[`${FIELD}~`] === 'X-ABC-123' ? [500, 501] : [501]));
    const getItems = jest.fn(async (ids: number[]) => ids.map((id) => item(id, id === 500 ? 'X-ABC-123' : 'X-ABC-123 X-ABC-124')));
    const result = await lookupCustomerCodes({ codes: ['X-ABC-123', 'X-ABC-123', 'X-ABC-124'], pattern: PATTERN, customerIdField: FIELD, project: 'P', queryIds, getItems });
    expect(queryIds).toHaveBeenCalledTimes(2);
    expect([...result.keys()].sort()).toEqual(['X-ABC-123', 'X-ABC-124']);
    expect(getItems.mock.calls.flat(2).filter((id) => id === 501)).toHaveLength(1);
  });

  it('never throws: a failed query is a failed lookup for that code only', async () => {
    const queryIds = jest.fn(async (match: Record<string, string>) => {
      if (match[`${FIELD}~`] === 'X-ABC-124') throw new Error('mcp down');
      return [500];
    });
    const getItems = jest.fn(async () => [item(500, 'X-ABC-123')]);
    const result = await lookupCustomerCodes({ codes: ['X-ABC-123', 'X-ABC-124'], pattern: PATTERN, customerIdField: FIELD, project: 'P', queryIds, getItems });
    expect(result.get('X-ABC-123')?.status).toBe('resolved');
    expect(result.get('X-ABC-124')).toEqual({ status: 'failed' });
  });
});

import { customerTraceLinks, type CustomerLookup } from '../src/modules/pipeline/customer-links';

describe('customerTraceLinks', () => {
  const affects = { referenceName: 'Microsoft.VSTS.Common.Affects-Forward', displayName: 'Affects' };
  const candidate = (adoId: number) => ({ adoId, type: 'Requirement', title: `T${adoId}`, areaPath: 'Customer\\Shapes', parentId: null, customerId: 'X-ABC-123' });
  const lookups = new Map<string, CustomerLookup>([
    ['X-ABC-123', { status: 'resolved', candidates: [candidate(500)] }],
    ['X-ABC-124', { status: 'needs_choice', candidates: [candidate(500), candidate(731)] }],
    ['Y-QRS-7', { status: 'not_found' }],
    ['Z-ERR-1', { status: 'failed' }],
  ]);

  it('makes one Affects link per code a row names, in the way each lookup ended', () => {
    const links = customerTraceLinks({
      nodes: [
        { local_id: 'a', customer_codes: ['X-ABC-123'] },
        { local_id: 'b', customer_codes: ['X-ABC-124', 'Y-QRS-7'] },
        { local_id: 'c', customer_codes: ['Z-ERR-1'] },
        { local_id: 'd', customer_codes: [] },
        { local_id: 'e' },
      ],
      lookups,
      affects,
    });
    expect(links.map((l) => [l.sourceLocalId, l.targetCustomerId, l.resolutionStatus, l.resolvedAdoId ?? null, l.lookup ?? null])).toEqual([
      ['a', 'X-ABC-123', 'resolved', 500, null],
      ['b', 'X-ABC-124', 'needs_choice', null, null],
      ['b', 'Y-QRS-7', 'unresolved', null, 'not_found'],
      ['c', 'Z-ERR-1', 'unresolved', null, 'failed'],
    ]);
    expect(links.every((l) => l.referenceName === affects.referenceName && l.displayName === 'Affects' && l.targetKind === 'crossJob')).toBe(true);
    expect(links[1].candidates?.map((c) => c.adoId)).toEqual([500, 731]);
  });

  it('makes no link for a code the lookup never answered', () => {
    expect(customerTraceLinks({ nodes: [{ local_id: 'a', customer_codes: ['Q-ZZZ-9'] }], lookups, affects })).toEqual([]);
  });
});

import { attachCustomerLinks } from '../src/modules/pipeline/customer-links';

describe('attachCustomerLinks', () => {
  const link = (sourceLocalId: string) => ({ sourceLocalId, referenceName: 'r', displayName: 'Affects', targetKind: 'crossJob' as const, targetCustomerId: 'X-ABC-123', resolvedAdoId: 500, resolutionStatus: 'resolved' as const });

  it('adds each link to its own item, after the links the item already had', () => {
    const own = { sourceLocalId: 'a', referenceName: 'k', displayName: 'Covers', targetKind: 'intraJob' as const, targetLocalId: 'z', resolutionStatus: 'resolved' as const };
    const diff = [{ localId: 'a', traceLinks: [own] }, { localId: 'b' }, { localId: 'c', traceLinks: [] }];
    const result = attachCustomerLinks(diff, [link('a'), link('b')]);
    expect(result[0].traceLinks).toEqual([own, link('a')]);
    expect(result[1].traceLinks).toEqual([link('b')]);
    expect(result[2].traceLinks).toEqual([]);
  });

  it('drops the item\'s own link to the same customer requirement (the Related the trace pass drew), and keeps every other link', () => {
    const related = { ...link('a'), displayName: 'Related', referenceName: 'System.LinkTypes.Related' };
    const other = { ...link('a'), targetCustomerId: 'Y-OTHER-9', resolvedAdoId: 9, displayName: 'Related' };
    const affects = { ...link('a'), origin: 'customer_code' as const };
    const result = attachCustomerLinks([{ localId: 'a', traceLinks: [related, other] }], [affects]);
    expect(result[0].traceLinks).toEqual([other, affects]);
  });

  it('keeps an existing-item link and a link of another origin even when it names the same code', () => {
    const existing = { ...link('f'), origin: 'existing_item' as const };
    const customer = { ...link('f'), origin: 'customer_code' as const };
    expect(attachCustomerLinks([{ localId: 'f', traceLinks: [existing] }], [customer])[0].traceLinks).toEqual([existing, customer]);
  });

  it('leaves entries untouched when there are no links', () => {
    const diff = [{ localId: 'a' }];
    expect(attachCustomerLinks(diff, [])).toBe(diff);
  });
});

import { chooseCustomerLink, existingItemLinks } from '../src/modules/pipeline/customer-links';

describe('existingItemLinks (case 2)', () => {
  const affects = { referenceName: 'Microsoft.VSTS.Common.Affects-Forward', displayName: 'Affects' };

  it('links a new Feature to the existing item under it, carried by the existing item', () => {
    const diff = [
      { localId: 'f', parentLocalId: null, action: 'create' as const, existingAdoId: null },
      { localId: 'r1', parentLocalId: 'f', action: 'dedup_skip' as const, existingAdoId: 612 },
      { localId: 'r2', parentLocalId: 'f', action: 'create' as const, existingAdoId: null },
    ];
    const links = existingItemLinks(diff, affects);
    expect(links).toEqual([
      { sourceLocalId: 'f', carrierLocalId: 'r1', referenceName: affects.referenceName, displayName: 'Affects', targetKind: 'crossJob', resolvedAdoId: 612, resolutionStatus: 'resolved', origin: 'existing_item' },
    ]);
  });

  it('adds nothing when the parent is itself an existing item, or there is no parent, and one link per pair', () => {
    const diff = [
      { localId: 'f', parentLocalId: null, action: 'reuse' as const, existingAdoId: 77 },
      { localId: 'r1', parentLocalId: 'f', action: 'reuse' as const, existingAdoId: 612 },
      { localId: 'r0', parentLocalId: null, action: 'reuse' as const, existingAdoId: 613 },
    ];
    expect(existingItemLinks(diff, affects)).toEqual([]);
  });
});

describe('chooseCustomerLink', () => {
  const cand = (adoId: number) => ({ adoId, type: 'Requirement', title: `T${adoId}`, areaPath: 'A', parentId: null, customerId: 'X-ABC-124' });
  const base = { sourceLocalId: 'r', referenceName: 'k', displayName: 'Affects', targetKind: 'crossJob' as const, targetCustomerId: 'X-ABC-124', origin: 'customer_code' as const };
  const pending = [{ ...base, resolutionStatus: 'needs_choice' as const, candidates: [cand(500), cand(731)] }, { ...base, targetCustomerId: 'Y-QRS-7', resolutionStatus: 'unresolved' as const, lookup: 'not_found' as const }];

  it('makes one resolved link per chosen item and keeps the candidates so it can be chosen again', () => {
    const next = chooseCustomerLink(pending, { code: 'X-ABC-124', adoIds: [500, 731] });
    expect(next.filter((l) => l.targetCustomerId === 'X-ABC-124').map((l) => [l.resolutionStatus, l.resolvedAdoId])).toEqual([['resolved', 500], ['resolved', 731]]);
    expect(next.find((l) => l.targetCustomerId === 'X-ABC-124')?.candidates).toHaveLength(2);
    expect(next.find((l) => l.targetCustomerId === 'Y-QRS-7')).toEqual(pending[1]);
  });

  it('records "do not link" as skipped, and a later choice replaces it', () => {
    const skipped = chooseCustomerLink(pending, { code: 'X-ABC-124', adoIds: [] });
    expect(skipped.filter((l) => l.targetCustomerId === 'X-ABC-124').map((l) => l.resolutionStatus)).toEqual(['skipped']);
    const again = chooseCustomerLink(skipped, { code: 'X-ABC-124', adoIds: [731] });
    expect(again.filter((l) => l.targetCustomerId === 'X-ABC-124').map((l) => [l.resolutionStatus, l.resolvedAdoId])).toEqual([['resolved', 731]]);
  });

  it('refuses an item that is not a candidate, and a code with nothing to choose', () => {
    expect(() => chooseCustomerLink(pending, { code: 'X-ABC-124', adoIds: [999] })).toThrow(/not one of the candidates/);
    expect(() => chooseCustomerLink(pending, { code: 'Y-QRS-7', adoIds: [1] })).toThrow(/nothing to choose/);
    expect(() => chooseCustomerLink(pending, { code: 'Q-NONE-1', adoIds: [] })).toThrow(/nothing to choose/);
  });
});

import { stampCustomerIdField } from '../src/modules/pipeline/customer-links';

describe('stampCustomerIdField', () => {
  it('names the Customer ID field on the items that already exist, so a later fill knows where to write', () => {
    const diff = [
      { localId: 'a', action: 'create' },
      { localId: 'b', action: 'reuse' },
      { localId: 'c', action: 'dedup_skip' },
    ];
    expect(stampCustomerIdField(diff, 'Custom.CustomerId')).toEqual([
      { localId: 'a', action: 'create' },
      { localId: 'b', action: 'reuse', customerIdField: 'Custom.CustomerId' },
      { localId: 'c', action: 'dedup_skip', customerIdField: 'Custom.CustomerId' },
    ]);
  });
});

import { releaseDuplicatesOfOwnTarget } from '../src/modules/pipeline/customer-links';

describe('releaseDuplicatesOfOwnTarget', () => {
  const customerLink = (resolvedAdoId?: number, candidates: { adoId: number }[] = []) => ({
    sourceLocalId: 'r1', referenceName: 'Microsoft.VSTS.Common.Affects-Forward', displayName: 'Affects', targetKind: 'crossJob' as const,
    targetCustomerId: 'X-ABC-123', origin: 'customer_code' as const, resolutionStatus: resolvedAdoId ? ('resolved' as const) : ('needs_choice' as const),
    ...(resolvedAdoId ? { resolvedAdoId } : {}), ...(candidates.length ? { candidates } : {}),
  });
  const skip = (over: Record<string, unknown> = {}) => ({
    localId: 'r1', action: 'dedup_skip' as const, existingAdoId: 500, similarity: 0.93, matchedText: 'The housing shall be red.', skipApproved: true,
    traceLinks: [customerLink(500)], ...over,
  });

  it('makes a row a plain create when its only match is the customer requirement it Affects (derived text is naturally similar to its parent)', () => {
    const [entry] = releaseDuplicatesOfOwnTarget([skip()] as never) as unknown as Record<string, unknown>[];
    expect(entry).toMatchObject({ action: 'create', existingAdoId: null, similarity: null, matchedText: null });
    expect(entry.skipApproved).toBeUndefined();
    expect(entry.traceLinks).toHaveLength(1); // the link stays
  });

  it('drops the Feature-to-existing-item link the skipped row carried, since it is a new item now', () => {
    const carried = { ...customerLink(500), origin: 'existing_item' as const, sourceLocalId: 'f1' };
    const [entry] = releaseDuplicatesOfOwnTarget([skip({ traceLinks: [carried, customerLink(500)] })] as never) as unknown as { traceLinks: { origin: string }[] }[];
    expect(entry.traceLinks.map((l) => l.origin)).toEqual(['customer_code']);
  });

  it('does so when the matched item is one of the candidates still to choose between', () => {
    const [entry] = releaseDuplicatesOfOwnTarget([skip({ traceLinks: [customerLink(undefined, [{ adoId: 500 }, { adoId: 731 }])] })] as never) as unknown as Record<string, unknown>[];
    expect(entry.action).toBe('create');
  });

  it('leaves a skip that matched some other item, one matched by its own Customer ID, and every non-skip', () => {
    const other = skip({ existingAdoId: 999 });
    const byId = skip({ matchedBy: 'customer_id' });
    const create = { localId: 'r2', action: 'create', existingAdoId: null, traceLinks: [customerLink(500)] };
    const result = releaseDuplicatesOfOwnTarget([other, byId, create] as never);
    expect(result[0]).toBe(other);
    expect(result[1]).toBe(byId);
    expect(result[2]).toBe(create);
  });
});

import { customerLinkWarnings } from '../src/modules/pipeline/customer-links';

describe('customerLinkWarnings', () => {
  const node = (local_id: string, customer_codes: string[] | null) => ({ local_id, customer_codes });
  const lookups = new Map<string, any>([
    ['X-A-1', { status: 'resolved', candidates: [{ adoId: 1 }] }],
    ['X-B-2', { status: 'not_found' }],
    ['X-C-3', { status: 'failed' }],
    ['X-D-4', { status: 'needs_choice', candidates: [{ adoId: 4 }, { adoId: 5 }] }],
  ]);

  it('says which rows name a code no item carries, which could not be looked up, and which row names no code at all', () => {
    const warnings = customerLinkWarnings({
      nodes: [node('r1', ['X-A-1']), node('r2', ['X-B-2', 'X-A-1']), node('r3', ['X-C-3']), node('r4', ['X-D-4']), node('r5', []), node('r6', []), node('s1', null)],
      lookups,
    });
    const byKind = Object.fromEntries(warnings.map((w) => [w.kind, w]));
    expect(byKind.customer_code_not_found).toMatchObject({ severity: 'needs_review', nodeIds: ['r2'], detail: { codes: ['X-B-2'] } });
    expect(byKind.customer_code_not_found.raw).toMatch(/1 requirement names a customer code that no item in Azure DevOps carries: X-B-2/);
    expect(byKind.customer_lookup_failed).toMatchObject({ severity: 'needs_review', nodeIds: ['r3'] });
    expect(byKind.customer_code_missing).toMatchObject({ severity: 'info', nodeIds: ['r5', 'r6'] });
    expect(byKind.customer_code_missing.raw).toMatch(/2 requirements have no customer code and are created without a link/);
    expect(warnings).toHaveLength(3); // a resolved code, a choice still to make, and a row that is not read at all say nothing here
  });

  it('says nothing when every row resolves', () => {
    expect(customerLinkWarnings({ nodes: [node('r1', ['X-A-1'])], lookups })).toEqual([]);
  });
});
