import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { JobsService } from '../src/modules/pipeline/jobs.service';

jest.mock('bullmq');

// mutateJobStateVersioned: one versioned write over BOTH the review tree and the warnings, for a decision that changes both (a figure attached
// to an item changes its record and the item). Same compare-and-set as mutateDiffVersioned: re-read, re-apply, give up with a 409 after three
// lost races, and never retry a mutator's own refusal.

const entry = (localId: string, extra: Record<string, unknown> = {}) => ({
  localId, parentLocalId: null, type: 'Requirement', title: `T-${localId}`, description: `d-${localId}`, action: 'create', existingAdoId: null, sourceHash: `h-${localId}`, customerId: null, ...extra,
});
const record = (raw: string, extra: Record<string, unknown> = {}) => ({ kind: 'k', severity: 'needs_review', nodeIds: [], raw, ...extra });

// Real Prisma deserializes the JSON columns afresh on every read: each read returns a new object graph.
const row = (diffVersion: number, dryRunDiff: unknown[], warnings: unknown[] | null, status = 'diff_ready') =>
  ({ id: 'job-1', status, diffVersion, dryRunDiff: structuredClone(dryRunDiff), warnings: structuredClone(warnings) });

function build(findUnique: jest.Mock, updateMany: jest.Mock) {
  const service = new JobsService({ job: { findUnique, updateMany } } as any, {} as any, {} as any, {} as any, 'redis://unused');
  return (mutate: (s: { diff: any[]; warnings: any[] }, job: any) => { diff: any[]; warnings: any[] }) =>
    (service as any).mutateJobStateVersioned('job-1', mutate) as Promise<{ diff: any[]; warnings: any[] }>;
}

const markBoth = (s: { diff: any[]; warnings: any[] }) => ({
  diff: s.diff.map((e) => ({ ...e, excluded: true })),
  warnings: s.warnings.map((w) => ({ ...w, acknowledged: true })),
});

describe('JobsService.mutateJobStateVersioned', () => {
  it('writes the tree and the warnings in one guarded write that bumps the version once, and returns both', async () => {
    const findUnique = jest.fn().mockResolvedValueOnce(row(4, [entry('a')], [record('r')]));
    const updateMany = jest.fn().mockResolvedValueOnce({ count: 1 });

    const result = await build(findUnique, updateMany)(markBoth);

    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(updateMany.mock.calls[0][0]).toEqual({
      where: { id: 'job-1', status: 'diff_ready', diffVersion: 4 },
      data: { dryRunDiff: [entry('a', { excluded: true })], warnings: [record('r', { acknowledged: true })], diffVersion: { increment: 1 } },
    });
    expect(result).toEqual({ diff: [entry('a', { excluded: true })], warnings: [record('r', { acknowledged: true })] });
  });

  it('hands the mutator an empty list when the job has no warnings yet', async () => {
    const findUnique = jest.fn().mockResolvedValueOnce(row(0, [entry('a')], null));
    const updateMany = jest.fn().mockResolvedValueOnce({ count: 1 });
    const mutate = jest.fn((s) => s);

    await build(findUnique, updateMany)(mutate);

    expect(mutate.mock.calls[0][0].warnings).toEqual([]);
  });

  it('on a lost race re-reads and re-applies the change to what the other request wrote, then succeeds', async () => {
    const findUnique = jest
      .fn()
      .mockResolvedValueOnce(row(0, [entry('a'), entry('b')], [record('r1')]))
      // Another request wrote in between: it reviewed b and added a record.
      .mockResolvedValueOnce(row(1, [entry('a'), entry('b', { reviewed: true })], [record('r1'), record('r2')]));
    const updateMany = jest.fn().mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 });
    const mutate = jest.fn(markBoth);

    const result = await build(findUnique, updateMany)(mutate);

    expect(mutate).toHaveBeenCalledTimes(2);
    expect(updateMany.mock.calls.map((call) => call[0].where.diffVersion)).toEqual([0, 1]);
    // Both requests' changes survive: nothing is overwritten with the stale first read.
    expect(result.diff).toEqual([entry('a', { excluded: true }), entry('b', { reviewed: true, excluded: true })]);
    expect(result.warnings).toEqual([record('r1', { acknowledged: true }), record('r2', { acknowledged: true })]);
  });

  it('gives up with a 409 after three lost races, never writing a fourth time', async () => {
    const findUnique = jest.fn().mockImplementation(() => Promise.resolve(row(0, [entry('a')], [record('r')])));
    const updateMany = jest.fn().mockResolvedValue({ count: 0 });

    await expect(build(findUnique, updateMany)(markBoth)).rejects.toThrow(ConflictException);
    expect(updateMany).toHaveBeenCalledTimes(3);
  });

  it('does not retry a refusal from the mutator, and writes nothing', async () => {
    const findUnique = jest.fn().mockImplementation(() => Promise.resolve(row(0, [entry('a')], [record('r')])));
    const updateMany = jest.fn();
    const mutate = jest.fn(() => {
      throw new BadRequestException('that choice cannot be made');
    });

    await expect(build(findUnique, updateMany)(mutate)).rejects.toThrow(BadRequestException);
    expect(mutate).toHaveBeenCalledTimes(1);
    expect(findUnique).toHaveBeenCalledTimes(1);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('refuses a job that is missing or no longer editable, writing nothing', async () => {
    const updateMany = jest.fn();
    await expect(build(jest.fn().mockResolvedValue(null), updateMany)(markBoth)).rejects.toThrow(NotFoundException);
    await expect(build(jest.fn().mockResolvedValue(row(0, [entry('a')], [], 'writing')), updateMany)(markBoth)).rejects.toThrow(
      new ConflictException('Job job-1 is not in a diff-editable state'),
    );
    expect(updateMany).not.toHaveBeenCalled();
  });
});
