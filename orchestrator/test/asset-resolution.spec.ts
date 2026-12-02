import { BadRequestException, NotFoundException } from '@nestjs/common';
import { JobsService } from '../src/modules/pipeline/jobs.service';
import { openFixItems, UNRESOLVED_ASSET } from '../src/modules/pipeline/write-gate';

jest.mock('bullmq');

// A canonical reading's figures and tables that no item carries ('assets_unattached'): each needs a reviewer decision before Write --
// attach it to an item or mark it not needed -- stored on the record, so it survives reopening the job, and undoing it reopens the gate.

const TABLE_HTML = '<table><tbody><tr><td>Input voltage</td><td>18 V to 32 V</td></tr></tbody></table>';

const record = (extra: Record<string, unknown> = {}) => ({
  kind: 'assets_unattached',
  severity: 'needs_review',
  nodeIds: [],
  raw: '2 figures and 1 table of the document are not inside any requirement or section',
  detail: {
    figure_ids: ['f1', 'f2', 'f3'],
    table_ids: ['t4'],
    where: { f1: 'document_context', f2: 'left_out', f3: 'position_unknown', t4: 'not_in_reading' },
    relevance: { f1: 'uncertain', f2: 'decorative', f3: 'uncertain', t4: 'uncertain' },
    figure_captioned: { f1: true, f2: false, f3: false },
    table_html: { t4: TABLE_HTML },
    ...extra,
  },
});

const e = (localId: string, extra: Record<string, unknown> = {}) => ({
  localId, parentLocalId: null, type: 'Requirement', title: `T-${localId}`, description: `d-${localId}`, action: 'create', existingAdoId: null,
  sourceHash: `h-${localId}`, customerId: null, figureIds: [], uncaptionedFigureIds: [], insignificantFigureIds: [], tableIds: [], ...extra,
});

function setup(diff: unknown[], warnings: unknown[] = [record()], opts: { mappings?: string[] } = {}) {
  // The stored job, updated by each write, so a sequence of calls sees what the previous one stored (as a reopened job would).
  const stored = { id: 'job-1', status: 'diff_ready', diffVersion: 3, dryRunDiff: structuredClone(diff), warnings: structuredClone(warnings) };
  const updateMany = jest.fn().mockImplementation(({ data }) => {
    stored.dryRunDiff = data.dryRunDiff;
    stored.warnings = data.warnings;
    stored.diffVersion += 1;
    return Promise.resolve({ count: 1 });
  });
  const prisma = {
    createdItemMapping: {
      findUnique: jest.fn().mockImplementation(({ where }) =>
        Promise.resolve(opts.mappings?.includes(where.jobId_localId.localId) ? { localId: where.jobId_localId.localId, adoWorkItemId: 5 } : null),
      ),
    },
    job: { updateMany, findUnique: jest.fn().mockImplementation(() => Promise.resolve(structuredClone(stored))) },
  };
  const service = new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');
  const gate = () => openFixItems(stored.warnings as any, stored.dryRunDiff as any);
  return { service, stored, updateMany, gate };
}

const open = (gate: ReturnType<typeof openFixItems>) => gate.blockers.find((b) => b.kind === UNRESOLVED_ASSET)?.remaining ?? 0;

describe('the Write gate for figures and tables no item carries', () => {
  it('blocks Write for every asset that may matter until it is decided; a decorative one is listed but never blocks', () => {
    const { gate } = setup([e('a')]);
    expect(open(gate())).toBe(3); // f1, f3, t4 -- not f2 (decorative)
  });

  it('is not cleared by marking items reviewed: only a decision about the asset clears it', () => {
    const { gate } = setup([e('a', { reviewed: true })]);
    expect(open(gate())).toBe(3);
  });

  it('a job whose record predates the relevance field holds every listed asset to a decision', () => {
    const legacyRecord = record({ relevance: undefined, figure_captioned: undefined, table_html: undefined });
    expect(open(openFixItems([legacyRecord] as any, [e('a')] as any))).toBe(4);
  });
});

describe('JobsService.resolveAsset', () => {
  it('attaches a captioned figure to an item: it is uploaded with that item at the write, and the gate counts it decided', async () => {
    const { service, stored, gate } = setup([e('a'), e('b')]);
    await service.resolveAsset('job-1', 'f1', 'attach', 'b');
    const b = (stored.dryRunDiff as any[]).find((entry) => entry.localId === 'b');
    expect(b.figureIds).toEqual(['f1']);
    expect(open(gate())).toBe(2);
  });

  it('attaches an uncaptioned figure to the uncaptioned list (its list kind is kept)', async () => {
    const { service, stored } = setup([e('a')]);
    await service.resolveAsset('job-1', 'f3', 'attach', 'a');
    expect((stored.dryRunDiff as any[])[0]).toMatchObject({ figureIds: [], uncaptionedFigureIds: ['f3'] });
  });

  it('attaches a table by writing the table itself into the item description, and undo removes exactly that', async () => {
    const { service, stored, gate } = setup([e('a')]);
    await service.resolveAsset('job-1', 't4', 'attach', 'a');
    expect((stored.dryRunDiff as any[])[0]).toMatchObject({ tableIds: ['t4'], description: `d-a\n\n${TABLE_HTML}` });
    await service.resolveAsset('job-1', 't4', 'undo', null);
    expect((stored.dryRunDiff as any[])[0]).toMatchObject({ tableIds: [], description: 'd-a' });
    expect(open(gate())).toBe(3);
  });

  it('marks an asset not needed: kept on the record, written nowhere, and undo puts it back in front of the reviewer', async () => {
    const { service, stored, gate } = setup([e('a')]);
    await service.resolveAsset('job-1', 'f1', 'not_needed', null);
    expect(open(gate())).toBe(2);
    expect((stored.warnings as any[])[0].detail.figure_ids).toContain('f1'); // its evidence stays
    expect((stored.dryRunDiff as any[])[0].figureIds).toEqual([]);
    await service.resolveAsset('job-1', 'f1', 'undo', null);
    expect(open(gate())).toBe(3);
  });

  it('every decision survives reopening the job: it is stored on the record the gate reads', async () => {
    const { service, stored } = setup([e('a'), e('b')]);
    await service.resolveAsset('job-1', 'f1', 'attach', 'a');
    await service.resolveAsset('job-1', 'f3', 'not_needed', null);
    await service.resolveAsset('job-1', 't4', 'attach', 'b');
    const reopened = structuredClone(stored);
    expect((reopened.warnings as any[])[0].detail.resolutions).toEqual({
      f1: { decision: 'attached', targetLocalId: 'a' },
      f3: { decision: 'not_needed' },
      t4: { decision: 'attached', targetLocalId: 'b', appended: TABLE_HTML },
    });
    expect(open(openFixItems(reopened.warnings as any, reopened.dryRunDiff as any))).toBe(0);
  });

  it('attaching an asset that is already attached moves it: it is never on two items by accident', async () => {
    const { service, stored } = setup([e('a'), e('b')]);
    await service.resolveAsset('job-1', 'f1', 'attach', 'a');
    await service.resolveAsset('job-1', 'f1', 'attach', 'b');
    const [a, b] = stored.dryRunDiff as any[];
    expect([a.figureIds, b.figureIds]).toEqual([[], ['f1']]);
  });

  it('refuses a target that is excluded, already exists in Azure DevOps, was already written, or is not in the tree', async () => {
    const { service } = setup([e('x', { excluded: true }), e('r', { action: 'reuse', existingAdoId: 9 }), e('w')], [record()], { mappings: ['w'] });
    await expect(service.resolveAsset('job-1', 'f1', 'attach', 'x')).rejects.toThrow(BadRequestException);
    await expect(service.resolveAsset('job-1', 'f1', 'attach', 'r')).rejects.toThrow(BadRequestException);
    await expect(service.resolveAsset('job-1', 'f1', 'attach', 'w')).rejects.toThrow(BadRequestException);
    await expect(service.resolveAsset('job-1', 'f1', 'attach', 'nope')).rejects.toThrow(NotFoundException);
  });

  it('refuses an asset that is not waiting for a decision on this job, and an undo with nothing to undo', async () => {
    const { service } = setup([e('a')]);
    await expect(service.resolveAsset('job-1', 'f99', 'not_needed', null)).rejects.toThrow(NotFoundException);
    await expect(service.resolveAsset('job-1', 'f1', 'undo', null)).rejects.toThrow(BadRequestException);
  });
});

describe('JobsService.moveTable', () => {
  const html = '<table><tbody><tr><td>Mode</td><td>Limit</td></tr></tbody></table>';
  const holder = () => e('a', { description: `d-a\n\n${html}`, tableIds: ['t0'], tableHtml: { t0: html } });

  it('moves a table the reading attached to one item to another: its id, its exact HTML and the written description follow it', async () => {
    const { service, stored } = setup([holder(), e('b')]);
    await service.moveTable('job-1', 'a', 't0', 'b');
    const [a, b] = stored.dryRunDiff as any[];
    expect([a.description, a.tableIds, a.tableHtml]).toEqual(['d-a', [], {}]);
    expect([b.description, b.tableIds, b.tableHtml]).toEqual([`d-b\n\n${html}`, ['t0'], { t0: html }]);
  });

  it('is undone by the same move back, which restores the first item exactly', async () => {
    const { service, stored } = setup([holder(), e('b')]);
    await service.moveTable('job-1', 'a', 't0', 'b');
    await service.moveTable('job-1', 'b', 't0', 'a');
    const [a, b] = stored.dryRunDiff as any[];
    expect([a.description, a.tableIds, a.tableHtml]).toEqual([`d-a\n\n${html}`, ['t0'], { t0: html }]);
    expect([b.description, b.tableIds]).toEqual(['d-b', []]);
  });

  it('refuses a target that is already in Azure DevOps, already exists, is left out, or is missing, and a table the item does not hold', async () => {
    await expect(setup([holder(), e('b')], [], { mappings: ['b'] }).service.moveTable('job-1', 'a', 't0', 'b')).rejects.toThrow(BadRequestException);
    await expect(setup([holder(), e('b', { action: 'reuse' })]).service.moveTable('job-1', 'a', 't0', 'b')).rejects.toThrow(BadRequestException);
    await expect(setup([holder(), e('b', { excluded: true })]).service.moveTable('job-1', 'a', 't0', 'b')).rejects.toThrow(BadRequestException);
    await expect(setup([holder()]).service.moveTable('job-1', 'a', 't0', 'zz')).rejects.toThrow(NotFoundException);
    await expect(setup([holder(), e('b')]).service.moveTable('job-1', 'b', 't0', 'a')).rejects.toThrow(BadRequestException);
  });

  it('takes a table moved out of an item that already exists back there (Undo), and nowhere else that exists', async () => {
    const matched = () => e('a', { action: 'dedup_skip', description: `d-a\n\n${html}`, tableIds: ['t0'], tableHtml: { t0: html } });
    const { service, stored } = setup([matched(), e('b'), e('c', { action: 'reuse' })]);
    await service.moveTable('job-1', 'a', 't0', 'b');
    await expect(service.moveTable('job-1', 'b', 't0', 'c')).rejects.toThrow(BadRequestException);
    await service.moveTable('job-1', 'b', 't0', 'a');
    const [a, b] = stored.dryRunDiff as any[];
    expect([a.description, a.tableIds, a.tableHtml]).toEqual([`d-a\n\n${html}`, ['t0'], { t0: html }]);
    expect([b.description, b.tableIds, b.tableMovedFrom]).toEqual(['d-b', [], {}]);
  });

  it('refuses when the reviewer edited the table out of the text, instead of writing it twice', async () => {
    const edited = e('a', { description: 'edited by hand', tableIds: ['t0'], tableHtml: { t0: html } });
    await expect(setup([edited, e('b')]).service.moveTable('job-1', 'a', 't0', 'b')).rejects.toThrow('edited');
  });
});

describe('an obligation in no item (a canonical reading)', () => {
  const obligation = (raw: string, acknowledged = false) => ({ kind: 'obligation_unaccounted', severity: 'needs_review', nodeIds: [], raw, acknowledged, detail: { blockIds: ['b1'] } });

  it('blocks Write one paragraph at a time: marking items reviewed never clears it, acknowledging that paragraph does', () => {
    const one = obligation('A paragraph that states an obligation is in no item: "All units shall withstand 40 g shock."');
    const two = obligation('A paragraph that states an obligation is in no item: "The unit must log faults."');
    const blocked = openFixItems([one, two] as any, [e('a', { reviewed: true })] as any);
    expect(blocked.blockers).toEqual([expect.objectContaining({ kind: 'obligation_unaccounted', remaining: 2 })]);
    const oneLeft = openFixItems([{ ...one, acknowledged: true }, two] as any, [e('a')] as any);
    expect(oneLeft.blockers).toEqual([expect.objectContaining({ kind: 'obligation_unaccounted', remaining: 1 })]);
  });
});
