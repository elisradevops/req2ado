import { JobWriteService } from '../src/modules/pipeline/job-write.service';
import { ReviewStore } from '../src/modules/pipeline/review-store';

const service = JobWriteService.prototype as any;

describe('undoing a split after a write that failed halfway', () => {
  it('refuses when the second part is already in Azure DevOps', async () => {
    const prisma = {
      job: { findUnique: jest.fn().mockResolvedValue({ dryRunDiff: [{ localId: 'r1', splitUndo: { addedLocalId: 'r1-split' } }] }) },
      createdItemMapping: { findMany: jest.fn().mockResolvedValue([{ localId: 'r1-split' }]) },
    };
    await expect(new ReviewStore(prisma as never).assertSplitUnwritten('j', 'r1')).rejects.toThrow();
    expect(prisma.createdItemMapping.findMany.mock.calls[0][0].where.localId.in).toEqual(['r1', 'r1-split']);
  });
});

describe('the review record of an item the write linked instead of creating', () => {
  it('says it was linked, not that the write failed', async () => {
    const row = { at: new Date(), localId: 'r1', itemTitle: 't', customerId: null, reviewed: true, decision: 'Will be created', adoId: null, userId: 'u', userName: 'n' };
    const prisma = {
      reviewLog: { findFirst: jest.fn().mockResolvedValue(row), findMany: jest.fn().mockResolvedValue([row]), createMany: jest.fn() },
      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const job = { id: 'j', originalFilename: 'a.doc', sourceHash: 'h', areaPath: 'P' };
    await service.recordWritten.call({ prisma }, job, 'written', [{ localId: 'r1', action: 'reuse', existingAdoId: 77 }]);
    expect(prisma.reviewLog.createMany.mock.calls[0][0].data[0]).toMatchObject({ event: 'written', decision: 'Linked to an existing item', adoId: 77 });
  });
});
