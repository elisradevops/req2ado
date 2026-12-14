import { resolveExternalParentById, searchExternalParentCandidates } from '../src/modules/pipeline/external-parent';

describe('external-parent resolver', () => {
  const categories = { Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' };

  function makeClient(records: Record<number, { id: number; type: string; fields: Record<string, string>; parentId: number | null }>) {
    return {
      discoverWorkItemTypeCategories: jest.fn().mockResolvedValue(categories),
      getWorkItemsBatch: jest.fn(async (ids: number[]) => ids.map((id) => records[id]).filter(Boolean)),
      queryIds: jest.fn(async (match: Record<string, string>) => {
        const title = (match['System.Title'] ?? '').toLowerCase();
        return Object.values(records)
          .filter((r) => (r.fields['System.Title'] ?? '').toLowerCase() === title)
          .map((r) => r.id);
      }),
    };
  }

  it('resolves an eligible Epic parent with full ancestry in the selected project and area path', async () => {
    const client = makeClient({
      10: { id: 10, type: 'Epic', fields: { 'System.Title': 'System Requirements - SysRS', 'System.AreaPath': 'Proj\\Tech', 'System.TeamProject': 'Proj' }, parentId: null },
      11: { id: 11, type: 'Epic', fields: { 'System.Title': 'TECHNICAL DESCRIPTION', 'System.AreaPath': 'Proj\\Tech', 'System.TeamProject': 'Proj' }, parentId: 10 },
      12: { id: 12, type: 'Epic', fields: { 'System.Title': '[SUBSYSTEM]', 'System.AreaPath': 'Proj\\Tech', 'System.TeamProject': 'Proj' }, parentId: 11 },
    });

    const res = await resolveExternalParentById(client as any, 12, 'Proj', 'Proj\\Tech');
    expect(res.error).toBeNull();
    expect(res.item).toMatchObject({
      id: 12,
      title: '[SUBSYSTEM]',
      type: 'Epic',
      category: 'Epic',
      inSelectedAreaPath: true,
      eligible: true,
      ineligibleReason: null,
      ancestry: [
        { id: 10, title: 'System Requirements - SysRS', type: 'Epic' },
        { id: 11, title: 'TECHNICAL DESCRIPTION', type: 'Epic' },
      ],
    });
  });

  it('rejects missing IDs, wrong-project items, and non-Epic parents for an Epic root', async () => {
    const client = makeClient({
      20: { id: 20, type: 'Epic', fields: { 'System.Title': 'OtherProj', 'System.AreaPath': 'Other\\A', 'System.TeamProject': 'Other' }, parentId: null },
      21: { id: 21, type: 'Requirement', fields: { 'System.Title': 'LeafReq', 'System.AreaPath': 'Proj\\Tech', 'System.TeamProject': 'Proj' }, parentId: null },
      22: { id: 22, type: 'Feature', fields: { 'System.Title': 'Feat', 'System.AreaPath': 'Proj\\Tech', 'System.TeamProject': 'Proj' }, parentId: null },
    });

    const missing = await resolveExternalParentById(client as any, 999, 'Proj', 'Proj\\Tech');
    expect(missing.item).toBeNull();
    expect(missing.error).toMatch(/not found/i);

    const wrongProj = await resolveExternalParentById(client as any, 20, 'Proj', 'Proj\\Tech');
    expect(wrongProj.item?.eligible).toBe(false);
    expect(wrongProj.item?.ineligibleReason).toMatch(/Other.*Proj/);

    const leaf = await resolveExternalParentById(client as any, 21, 'Proj', 'Proj\\Tech');
    expect(leaf.item?.eligible).toBe(false);
    expect(leaf.item?.ineligibleReason).toMatch(/cannot be the parent/i);

    const featForEpic = await resolveExternalParentById(client as any, 22, 'Proj', 'Proj\\Tech', undefined, 'Epic');
    expect(featForEpic.item?.eligible).toBe(false);

    const featForFeature = await resolveExternalParentById(client as any, 22, 'Proj', 'Proj\\Tech', undefined, 'Feature');
    expect(featForFeature.item?.eligible).toBe(true);
  });

  it('separates out-of-Area-Path decoys and ineligible items from in-scope candidates', async () => {
    const client = makeClient({
      1: { id: 1, type: 'Epic', fields: { 'System.Title': '[SUBSYSTEM]', 'System.AreaPath': 'Proj\\OtherArea', 'System.TeamProject': 'Proj' }, parentId: null },
      2: { id: 2, type: 'Requirement', fields: { 'System.Title': '[SUBSYSTEM]', 'System.AreaPath': 'Proj\\Tech', 'System.TeamProject': 'Proj' }, parentId: null },
      3: { id: 3, type: 'Epic', fields: { 'System.Title': '[SUBSYSTEM]', 'System.AreaPath': 'Proj\\Tech\\Sub', 'System.TeamProject': 'Proj' }, parentId: null },
      4: { id: 4, type: 'Epic', fields: { 'System.Title': '[SUBSYSTEM]', 'System.AreaPath': 'Proj\\Tech', 'System.TeamProject': 'Proj' }, parentId: null },
    });

    const search = await searchExternalParentCandidates(client as any, '[SUBSYSTEM]', 'Proj', 'Proj\\Tech');
    expect(search.candidates.map((c) => c.id)).toEqual([4, 3]);
    expect(search.outOfAreaPathCount).toBe(1);
    expect(search.ineligibleInScopeCount).toBe(1);
  });

  it('title words (the picker\'s typed search) find the words anywhere in a title; the file-name suggestion stays exact (2026-12-14)', async () => {
    const records = {
      5: { id: 5, type: 'Epic', fields: { 'System.Title': '[SUBSYSTEM] Radar Subsystem', 'System.AreaPath': 'Proj\\Tech', 'System.TeamProject': 'Proj' }, parentId: null },
      6: { id: 6, type: 'Epic', fields: { 'System.Title': '[SUBSYSTEM] Radar Subsystem', 'System.AreaPath': 'Proj\\Other', 'System.TeamProject': 'Proj' }, parentId: null },
    };
    const client = {
      ...makeClient(records as any),
      queryIds: jest.fn(async (match: Record<string, string>) =>
        Object.values(records)
          .filter((r) => (match['System.Title~'] ? r.fields['System.Title'].toLowerCase().includes(match['System.Title~'].toLowerCase()) : r.fields['System.Title'] === match['System.Title']))
          .map((r) => r.id),
      ),
    };
    const words = await searchExternalParentCandidates(client as any, 'Radar Subsystem', 'Proj', 'Proj\\Tech', undefined, 'Epic', undefined, 'words');
    expect(client.queryIds).toHaveBeenLastCalledWith({ 'System.Title~': 'Radar Subsystem' }, 'Proj', undefined);
    expect(words.candidates.map((c) => c.id)).toEqual([5]); // the same title in another area path is counted, not offered
    expect(words.outOfAreaPathCount).toBe(1);
    const exact = await searchExternalParentCandidates(client as any, 'Radar Subsystem', 'Proj', 'Proj\\Tech');
    expect(client.queryIds).toHaveBeenLastCalledWith({ 'System.Title': 'Radar Subsystem' }, 'Proj', undefined);
    expect(exact.candidates).toEqual([]);
  });
});
