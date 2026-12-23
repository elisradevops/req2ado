import { ServiceUnavailableException } from '@nestjs/common';
import { JobsService } from '../src/modules/pipeline/jobs.service';
import { confirmedMessage, CONFIRM_FAILED_PREFIX } from '../src/modules/pipeline/write-outcome';

jest.mock('bullmq');

// BE-016: with a WriteRunner, confirm() checks and claims, then hands the Write to the write worker and answers at once. The worker runs
// performWrite() with no prepared context: everything is read again, and a job no longer in 'writing' is left alone.
describe('JobsService write runner', () => {
  const diff = [
    { localId: 'n0', parentLocalId: null, type: 'Feature', title: 'A', description: 'dA', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null, sourceRef: null, tags: [] },
  ];
  const build = (opts: { status?: string; runner?: { enqueue: jest.Mock }; createWorkItem?: jest.Mock } = {}) => {
    const createWorkItem = opts.createWorkItem ?? jest.fn().mockResolvedValue({ id: 100 });
    const publish = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: opts.status ?? 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project', dryRunDiff: diff,
          diffVersion: 3, destinationVersion: 0,
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
      jobFigureFile: { findMany: jest.fn().mockResolvedValue([]) },
      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild: jest.fn(), discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn().mockResolvedValue(undefined) } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused', undefined, undefined, undefined,
      { publish, publishNarration: jest.fn().mockResolvedValue(undefined) } as any,
      undefined, undefined, undefined, undefined,
      opts.runner as any,
    );
    return { service, prisma, createWorkItem, publish };
  };
  const revert = { where: { id: 'job-1', status: 'writing' }, data: { status: 'diff_ready' } };

  it('claims, announces writing, queues the Write for the confirming user and answers without writing', async () => {
    const runner = { enqueue: jest.fn().mockResolvedValue(undefined) };
    const { service, prisma, createWorkItem, publish } = build({ runner });

    const result = await service.confirm('job-1', { orgUrl: 'https://ado', pat: 'secret' }, ['n0'], undefined, 'user-1');

    expect(result).toEqual({ status: 'writing', createdCount: 0, queued: true });
    expect(prisma.job.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { status: 'writing' } }));
    expect(publish).toHaveBeenCalledWith('job-1', 'writing');
    expect(runner.enqueue).toHaveBeenCalledWith({ jobId: 'job-1', userId: 'user-1', selectedLocalIds: ['n0'] });
    // Never the credential in the queue.
    expect(JSON.stringify(runner.enqueue.mock.calls)).not.toContain('secret');
    expect(createWorkItem).not.toHaveBeenCalled();
    expect(prisma.job.update).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'succeeded' }) }));
  });

  it('puts the job back and refuses plainly when the Write cannot be queued', async () => {
    const runner = { enqueue: jest.fn().mockRejectedValue(new Error('redis down')) };
    const { service, prisma, createWorkItem, publish } = build({ runner });
    jest.spyOn(console, 'error').mockImplementation(() => undefined);

    await expect(service.confirm('job-1', undefined, undefined, undefined, 'user-1')).rejects.toThrow(ServiceUnavailableException);

    expect(prisma.job.updateMany).toHaveBeenCalledWith(revert);
    expect(publish).toHaveBeenCalledWith('job-1', 'diff_ready');
    expect(createWorkItem).not.toHaveBeenCalled();
  });

  it('puts the job back when nobody is named to run the Write as', async () => {
    const runner = { enqueue: jest.fn() };
    const { service, prisma } = build({ runner });

    await expect(service.confirm('job-1')).rejects.toThrow(/needs the confirming user/);

    expect(prisma.job.updateMany).toHaveBeenCalledWith(revert);
    expect(runner.enqueue).not.toHaveBeenCalled();
  });

  it('the worker writes a claimed job, marks it succeeded and says so', async () => {
    const { service, prisma, createWorkItem, publish } = build({ status: 'writing' });

    const result = await service.performWrite('job-1', { orgUrl: 'https://ado', pat: 'p' }, undefined);

    expect(result.status).toBe('succeeded');
    expect(result.createdCount).toBe(1);
    expect(createWorkItem).toHaveBeenCalledTimes(1);
    expect(prisma.job.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'succeeded' }) }));
    expect(prisma.auditEntry.create).toHaveBeenCalledWith({ data: { jobId: 'job-1', message: confirmedMessage(1) } });
    expect(publish).toHaveBeenCalledWith('job-1', 'succeeded');
  });

  it('the worker leaves alone a job that is no longer being written', async () => {
    const { service, createWorkItem } = build({ status: 'succeeded' });

    const result = await service.performWrite('job-1', undefined, undefined);

    expect(result).toEqual({ status: 'succeeded', createdCount: 0, skipped: true });
    expect(createWorkItem).not.toHaveBeenCalled();
  });

  it('a failed Write goes back to diff_ready, safe to retry, and the page is told', async () => {
    const createWorkItem = jest.fn().mockRejectedValue(new Error('ADO unreachable'));
    const { service, prisma, publish } = build({ status: 'writing', createWorkItem });

    await expect(service.performWrite('job-1', undefined, undefined)).rejects.toThrow('ADO unreachable');

    expect(prisma.job.update).toHaveBeenCalledWith({ where: { id: 'job-1' }, data: { status: 'diff_ready' } });
    expect(prisma.auditEntry.create).toHaveBeenCalledWith({ data: { jobId: 'job-1', message: `${CONFIRM_FAILED_PREFIX}ADO unreachable` } });
    expect(publish).toHaveBeenCalledWith('job-1', 'diff_ready');
  });

  it('reads the last Write back from the job audit log, asking only for the Write entries', async () => {
    const { service, prisma } = build();
    (prisma as any).auditEntry.findMany = jest.fn().mockResolvedValue([{ message: confirmedMessage(4), createdAt: new Date('2026-12-21T10:00:00Z') }]);

    expect(await service.getLastWrite('job-1')).toEqual({ outcome: 'succeeded', at: '2026-12-21T10:00:00.000Z', createdCount: 4 });
    expect((prisma as any).auditEntry.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ jobId: 'job-1', OR: expect.any(Array) }) }));
  });
});
