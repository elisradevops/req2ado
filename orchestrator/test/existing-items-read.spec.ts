import { NotFoundException } from '@nestjs/common';
import { JobsService } from '../src/modules/pipeline/jobs.service';

jest.mock('bullmq');

// readExistingItems (Review wizard S6, plan decision 12): the fields of existing ADO items a review compares an item with, read in one batch
// call, with the parents' titles in at most one more. A field ADO did not return is null, never guessed.

type Item = { id: number; type: string; fields: Record<string, string>; parentId: number | null };

// Behaves like mcp-ado-server's mock backend: unknown ids are left out of the answer.
const ADO: Record<number, Item> = {
  10: { id: 10, type: 'Requirement', fields: { 'System.Title': 'Ten', 'System.Description': '<p>ten</p>', 'System.AreaPath': 'P\\A', 'Custom.CustomerId': 'C-10' }, parentId: 50 },
  11: { id: 11, type: 'Requirement', fields: { 'System.Title': 'Eleven', 'System.AreaPath': 'P\\B', 'Custom.CustomerId': 'C-11' }, parentId: 51 },
  12: { id: 12, type: 'Feature', fields: { 'System.Title': 'Twelve', 'System.Description': 'twelve' }, parentId: 50 },
  13: { id: 13, type: 'Requirement', fields: { 'System.Title': 'Thirteen' }, parentId: null },
  14: { id: 14, type: 'Requirement', fields: { 'System.Title': 'Fourteen' }, parentId: 13 },
  15: { id: 15, type: 'Requirement', fields: { 'System.Title': 'Fifteen' }, parentId: 99 },
  50: { id: 50, type: 'Feature', fields: { 'System.Title': 'Parent fifty' }, parentId: null },
  51: { id: 51, type: 'Feature', fields: { 'System.Title': 'Parent fifty-one' }, parentId: null },
};

const STAMPED_DIFF = [
  { localId: 'a', action: 'create' },
  { localId: 'b', action: 'dedup_skip', existingAdoId: 10, customerIdField: 'Custom.CustomerId' },
];

function build(dryRunDiff: unknown = STAMPED_DIFF, job: unknown = undefined) {
  const getWorkItemsBatch = jest.fn(async (ids: number[]) => ids.map((id) => ADO[id]).filter(Boolean));
  const findUnique = jest.fn().mockResolvedValue(job === undefined ? { dryRunDiff } : job);
  const service = new JobsService({ job: { findUnique } } as any, { getWorkItemsBatch } as any, {} as any, {} as any, 'redis://unused');
  return { service, getWorkItemsBatch, findUnique };
}

const CREDENTIAL = { orgUrl: 'https://ado.example/org', pat: 'p' };

describe('JobsService.readExistingItems', () => {
  it('reads all in one call, with the credential, and maps every field', async () => {
    const { service, getWorkItemsBatch } = build();

    const result = await service.readExistingItems('job-1', [10, 13], CREDENTIAL);

    expect(getWorkItemsBatch.mock.calls[0]).toEqual([[10, 13], CREDENTIAL]);
    expect(result.items).toEqual([
      { id: 10, title: 'Ten', description: '<p>ten</p>', customerId: 'C-10', type: 'Requirement', areaPath: 'P\\A', parentId: 50, parentTitle: 'Parent fifty' },
      { id: 13, title: 'Thirteen', description: null, customerId: null, type: 'Requirement', areaPath: null, parentId: null, parentTitle: null },
    ]);
    expect(result.missing).toEqual([]);
  });

  it('unknown ids → missing, in the order asked', async () => {
    const { service } = build();

    const result = await service.readExistingItems('job-1', [404, 13, 405], undefined);

    expect(result.items.map((item) => item.id)).toEqual([13]);
    expect(result.missing).toEqual([404, 405]);
  });

  it('parent titles in one second call, each parent once', async () => {
    const { service, getWorkItemsBatch } = build();

    const result = await service.readExistingItems('job-1', [10, 11, 12], CREDENTIAL);

    expect(getWorkItemsBatch).toHaveBeenCalledTimes(2);
    expect(getWorkItemsBatch.mock.calls[1]).toEqual([[50, 51], CREDENTIAL]);
    expect(result.items.map((item) => item.parentTitle)).toEqual(['Parent fifty', 'Parent fifty-one', 'Parent fifty']);
  });

  it('makes no second call when no item has a parent, or the parents were already read', async () => {
    const { service, getWorkItemsBatch } = build();

    const result = await service.readExistingItems('job-1', [13, 14], undefined);

    expect(getWorkItemsBatch).toHaveBeenCalledTimes(1);
    expect(result.items.find((item) => item.id === 14)?.parentTitle).toBe('Thirteen');
  });

  it('a parent ADO does not return has no title (null), its id stays', async () => {
    const { service } = build();

    const [item] = (await service.readExistingItems('job-1', [15], undefined)).items;

    expect(item.parentId).toBe(99);
    expect(item.parentTitle).toBeNull();
  });

  it('reads each id once even when it is asked for twice', async () => {
    const { service, getWorkItemsBatch } = build();

    const result = await service.readExistingItems('job-1', [13, 13], undefined);

    expect(getWorkItemsBatch.mock.calls[0][0]).toEqual([13]);
    expect(result.items).toHaveLength(1);
  });

  it('customerId is null when the job has no stamped Customer ID field, even if the item has a field that looks like one', async () => {
    const { service } = build([{ localId: 'a', action: 'dedup_skip', existingAdoId: 10 }]);

    const [item] = (await service.readExistingItems('job-1', [10], undefined)).items;

    expect(item.customerId).toBeNull();
  });

  it('no credential → reads with the server default (passes undefined on, as every route does)', async () => {
    const { service, getWorkItemsBatch } = build();

    await service.readExistingItems('job-1', [13], undefined);

    expect(getWorkItemsBatch.mock.calls[0]).toEqual([[13], undefined]);
  });

  it('an unknown job → NotFound, nothing read from ADO', async () => {
    const { service, getWorkItemsBatch } = build(undefined, null);

    await expect(service.readExistingItems('job-1', [10], undefined)).rejects.toBeInstanceOf(NotFoundException);
    expect(getWorkItemsBatch).not.toHaveBeenCalled();
  });
});
