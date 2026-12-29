import { JobsService } from '../src/modules/pipeline/jobs.service';
import { JobWriteService } from '../src/modules/pipeline/job-write.service';
import { reviewActor } from '../src/modules/pipeline/review-log';

// Pins what the versioned saves do today, before they are merged and moved (restructuring of jobs.service.ts).

const ACTOR = { userId: 'u1', userName: 'Reviewer' } as never;
const entry = (extra: Record<string, unknown> = {}) => ({
  localId: 'a', parentLocalId: null, type: 'Requirement', title: 'A', description: 'The A shall X.', action: 'create',
  existingAdoId: null, sourceHash: 'h', customerId: null, tags: [], ...extra,
});
const job = (extra: Record<string, unknown> = {}) => ({
  id: 'job-1', status: 'diff_ready', diffVersion: 3, originalFilename: 'a.doc', sourceHash: 's', areaPath: 'P', userId: 'u1', model: 'm',
  dryRunDiff: [entry()], warnings: [] as unknown[], ...extra,
});

function setup(row: Record<string, unknown>, { count = 1, mapped = [] as string[] } = {}) {
  const tx = { job: { updateMany: jest.fn().mockResolvedValue({ count }) }, reviewLog: { createMany: jest.fn() } };
  const prisma = {
    job: { findUnique: jest.fn().mockResolvedValue(row), updateMany: jest.fn().mockResolvedValue({ count }) },
    createdItemMapping: { findMany: jest.fn().mockResolvedValue(mapped.map((localId) => ({ localId }))) },
    auditEntry: { create: jest.fn() },
    $transaction: jest.fn(async (run: (t: typeof tx) => unknown) => run(tx)),
  };
  const mcp = {
    discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({}),
    discoverFields: jest.fn().mockResolvedValue([]),
    discoverFieldsDetailed: jest.fn().mockResolvedValue([{ referenceName: 'Custom.CustomerId', allowedValues: [], alwaysRequired: false }]),
    queryIds: jest.fn().mockResolvedValue([]),
  };
  const ingestion = { enhanceItems: jest.fn().mockResolvedValue({ results: { a: { title: 'New A' } }, omitted: [] }) };
  const service = new JobsService(prisma as never, mcp as never, {} as never, ingestion as never, 'redis://unused', 8, ['Custom.CustomerId']);
  return { service, prisma, tx, mcp };
}

const assetWarning = { kind: 'assets_unattached', severity: 'needs_review', nodeIds: [], raw: 'assets', detail: { figure_ids: ['f1'], table_ids: [] } };

describe('a save that keeps losing the race', () => {
  it('resolveAsset gives up after three tries with the review-tree message', async () => {
    const { service, prisma } = setup(job({ warnings: [assetWarning] }), { count: 0 });
    await expect(service.resolveAsset('job-1', 'f1', 'not_needed', null)).rejects.toThrow(
      "Job job-1's review tree was changed by another request while this edit was being applied -- please retry.",
    );
    expect(prisma.job.updateMany).toHaveBeenCalledTimes(3);
  });

  it('setWarningsAcknowledged gives up after three tries with its own message', async () => {
    const { service, prisma } = setup(job({ warnings: [{ kind: 'zero_nodes', nodeIds: [], raw: 'z' }] }), { count: 0 });
    await expect(service.setWarningsAcknowledged('job-1', { kind: 'zero_nodes', acknowledged: true })).rejects.toThrow(
      "Job job-1's warnings were changed by another request while this edit was being applied -- please retry.",
    );
    expect(prisma.job.updateMany).toHaveBeenCalledTimes(3);
  });
});

describe('what a signed-in reviewer leaves in the review record', () => {
  it('an AI retry writes no record row: a plain update, no transaction', async () => {
    const { service, prisma } = setup(job({ warnings: [{ kind: 'enhancement_call_failed', nodeIds: ['a'], detail: { pass: 'title_tag' }, raw: 'r' }] }));
    await reviewActor.run(ACTOR, () => service.retryEnhancement('job-1', { kind: 'enhancement_call_failed', pass: 'title_tag', localIds: ['a'] }));
    expect(prisma.job.updateMany).toHaveBeenCalledTimes(1);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('an acknowledgement writes its row in the same transaction as the save, which changes the warnings only', async () => {
    const { service, tx } = setup(job({ warnings: [{ kind: 'zero_nodes', nodeIds: [], raw: 'z' }] }));
    await reviewActor.run(ACTOR, () => service.setWarningsAcknowledged('job-1', { kind: 'zero_nodes', acknowledged: true }));
    expect(Object.keys(tx.job.updateMany.mock.calls[0][0].data).sort()).toEqual(['diffVersion', 'warnings']);
    expect(tx.reviewLog.createMany).toHaveBeenCalledTimes(1);
  });
});

describe('setRequirementMetadata', () => {
  const diff = [entry(), entry({ localId: 'w' }), entry({ localId: 'x', excluded: true }), entry({ localId: 'f', type: 'Feature' })];

  it('without a list, leaves out written, excluded and non-Requirement items', async () => {
    const { service } = setup(job({ dryRunDiff: diff }), { mapped: ['w'] });
    const next = (await service.setRequirementMetadata('job-1', { discipline: 'SW' })) as { localId: string; discipline?: string }[];
    expect(next.filter((e) => e.discipline === 'SW').map((e) => e.localId)).toEqual(['a']);
  });

  it('with a list, changes a listed excluded item too', async () => {
    const { service } = setup(job({ dryRunDiff: diff }));
    const next = (await service.setRequirementMetadata('job-1', { discipline: 'SW', localIds: ['x'] })) as { localId: string; discipline?: string }[];
    expect(next.filter((e) => e.discipline === 'SW').map((e) => e.localId)).toEqual(['x']);
  });
});

describe('the Customer ID check before a split', () => {
  const run = (mcpOver: (m: ReturnType<typeof setup>['mcp']) => void) => {
    const ctx = setup(job());
    mcpOver(ctx.mcp);
    return ctx;
  };

  it('passes when nothing carries the ID', async () => {
    const { service } = run(() => undefined);
    await expect(service.assertCustomerIdFree('job-1', 'a', 'c_1')).resolves.toBeUndefined();
  });

  it('refuses an ID already in Azure DevOps', async () => {
    const { service } = run((m) => m.queryIds.mockResolvedValue([9]));
    await expect(service.assertCustomerIdFree('job-1', 'a', 'c_1')).rejects.toThrow('already in Azure DevOps (#9)');
  });

  it('passes, without a query, when the project has no Customer ID field', async () => {
    const { service, mcp } = run((m) => m.discoverFieldsDetailed.mockResolvedValue([]));
    await expect(service.assertCustomerIdFree('job-1', 'a', 'c_1')).resolves.toBeUndefined();
    expect(mcp.queryIds).not.toHaveBeenCalled();
  });

  it('refuses when it cannot check', async () => {
    const { service } = run((m) => m.queryIds.mockRejectedValue(new Error('down')));
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(service.assertCustomerIdFree('job-1', 'a', 'c_1')).rejects.toThrow('nothing was split');
  });
});

describe('what a Write leaves in the review record', () => {
  it('approval writes one row per item, under the approver, with the claim of the job', async () => {
    const diff = [entry(), entry({ localId: 'x', excluded: true }), entry({ localId: 'r', action: 'reuse', existingAdoId: 5 })];
    const { prisma, tx } = setup(job({ dryRunDiff: diff, destinationVersion: 0 }));
    const enqueue = jest.fn();
    const service = new JobsService(prisma as never, {} as never, {} as never, {} as never, 'redis://unused', 8, ['Custom.CustomerId'], 1, undefined, [], [], undefined, [], { enqueue } as never);
    await reviewActor.run(ACTOR, () => service.confirm('job-1', undefined, undefined, undefined, 'u1'));
    expect(tx.job.updateMany.mock.calls[0][0].data).toEqual({ status: 'writing' });
    const rows = tx.reviewLog.createMany.mock.calls[0][0].data;
    expect(rows.map((r: { event: string; localId: string; decision: string }) => [r.event, r.localId, r.decision])).toEqual([
      ['write_approved', 'a', 'Will be created'],
      ['write_approved', 'x', 'Left out'],
      ['write_approved', 'r', 'Existing item kept'],
    ]);
    expect(enqueue).toHaveBeenCalledWith({ jobId: 'job-1', userId: 'u1' });
  });

  it('a failed Write records only the items that were to be created and were not', async () => {
    const approved = (localId: string, decision: string) => ({ at: new Date(), localId, itemTitle: localId, customerId: null, reviewed: false, decision, adoId: null, userId: 'u', userName: 'n' });
    const rows = [approved('a', 'Will be created'), approved('b', 'Will be created'), approved('x', 'Left out')];
    const prisma = {
      reviewLog: { findFirst: jest.fn().mockResolvedValue(rows[0]), findMany: jest.fn().mockResolvedValue(rows), createMany: jest.fn() },
      createdItemMapping: { findMany: jest.fn().mockResolvedValue([{ localId: 'a', adoWorkItemId: 10 }]) },
    };
    await (JobWriteService.prototype as never as { recordWritten: (...args: unknown[]) => Promise<void> }).recordWritten.call({ prisma }, job(), 'write_failed', []);
    expect(prisma.reviewLog.createMany.mock.calls[0][0].data).toEqual([expect.objectContaining({ event: 'write_failed', localId: 'b', decision: 'Not created: the write failed', adoId: null })]);
  });
});
