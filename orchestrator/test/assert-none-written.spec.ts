import { BadRequestException } from '@nestjs/common';
import { JobsService } from '../src/modules/pipeline/jobs.service';

jest.mock('bullmq');

// assertNoneWritten: the bulk form of assertNotWritten. An item with a CreatedItemMapping row is already in Azure DevOps and can no longer
// change, so a decision about many items reads all their mappings in ONE query (never one per item) and refuses the whole decision when any
// item was written, with the message the per-item check gives, naming the first written item in the order the caller listed them.

function build(written: string[]) {
  const findMany = jest.fn().mockImplementation(({ where }) =>
    Promise.resolve((where.localId.in as string[]).filter((localId) => written.includes(localId)).map((localId) => ({ localId }))),
  );
  const findUnique = jest.fn();
  const service = new JobsService({ createdItemMapping: { findMany, findUnique } } as any, {} as any, {} as any, {} as any, 'redis://unused');
  return { service, findMany, findUnique };
}

describe('JobsService.assertNoneWritten', () => {
  it('passes when none of the items was written, after one query for all of them', async () => {
    const { service, findMany, findUnique } = build([]);

    await expect(service.assertNoneWritten('job-1', ['a', 'b', 'c'])).resolves.toBeUndefined();

    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany.mock.calls[0][0].where).toEqual({ jobId: 'job-1', localId: { in: ['a', 'b', 'c'] } });
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('refuses when one item was written, with the per-item message naming it', async () => {
    const { service } = build(['b']);

    await expect(service.assertNoneWritten('job-1', ['a', 'b', 'c'])).rejects.toThrow(
      new BadRequestException('Diff entry b was already written to Azure DevOps by an earlier attempt, so it can no longer change'),
    );
  });

  it('names the first written item in the order the caller listed them, not the order the rows came back', async () => {
    const { service, findMany } = build(['c', 'a']);
    findMany.mockResolvedValueOnce([{ localId: 'c' }, { localId: 'a' }]);

    await expect(service.assertNoneWritten('job-1', ['b', 'a', 'c'])).rejects.toThrow('Diff entry a was already written');
  });

  it('asks once per item even when an item is listed twice, and makes no query for an empty list', async () => {
    const { service, findMany } = build([]);

    await service.assertNoneWritten('job-1', ['a', 'a', 'b']);
    expect(findMany.mock.calls[0][0].where.localId.in).toEqual(['a', 'b']);

    await service.assertNoneWritten('job-1', []);
    expect(findMany).toHaveBeenCalledTimes(1);
  });
});
