jest.mock('bullmq'); // as in jobs.service.spec.ts: no real queue connection
import { JobsService } from '../src/modules/pipeline/jobs.service';

// The reviewer's decisions live on the job row (warnings and the diff), so reopening the same job -- a new page load, another tab, a
// restarted server -- shows them as they were left (2026-12-01 delta probe: "accepted Customer IDs undone after reopening?"). A new job
// (a resubmission) is a different row and starts undecided. An in-memory job table stands in for Postgres; nothing else is mocked away.
function jobTable(initial: Record<string, any>) {
  const rows = new Map<string, Record<string, any>>([[initial.id, { ...initial }]]);
  return {
    rows,
    job: {
      findUnique: jest.fn(async ({ where }: any) => {
        const row = rows.get(where.id);
        return row ? JSON.parse(JSON.stringify({ ...row, traceLinkFailures: [], _count: { createdItemMappings: 0 }, createdItemMappings: [] })) : null;
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const row = rows.get(where.id);
        if (!row || (where.status && row.status !== where.status) || (where.diffVersion !== undefined && row.diffVersion !== where.diffVersion)) return { count: 0 };
        for (const [key, value] of Object.entries(data)) {
          row[key] = key === 'diffVersion' && typeof value === 'object' ? row.diffVersion + (value as any).increment : JSON.parse(JSON.stringify(value));
        }
        return { count: 1 };
      }),
    },
    jobAuditEntry: { create: jest.fn(async () => ({})) },
    auditEntry: { create: jest.fn(async () => ({})) },
    dedupDecisionLog: { updateMany: jest.fn(async () => ({ count: 0 })) },
    createdItemMapping: { findUnique: jest.fn(async () => null), findMany: jest.fn(async () => []) },
  };
}

const entry = (localId: string, extra: Record<string, unknown> = {}) => ({
  localId, parentLocalId: null, type: 'Requirement', title: localId, description: 'd', action: 'create', existingAdoId: null, similarity: null,
  sourceHash: `h-${localId}`, customerId: null, ...extra,
});

describe('decisions survive reopening the same persisted job', () => {
  const job = {
    id: 'job-1', status: 'diff_ready', diffVersion: 0, mode: 'baseline', areaPath: 'P\\A', adoProject: 'P', userId: 'u', createdAt: new Date(0).toISOString(),
    dryRunDiff: [entry('a'), entry('b'), entry('s', { action: 'dedup_skip', existingAdoId: 41, similarity: 0.95 })],
    warnings: [
      { kind: 'missing_source_reference', severity: 'needs_review', nodeIds: ['a', 'b'], detail: {}, raw: 'no id' },
      { kind: 'near_duplicate_conflict', severity: 'needs_review', nodeIds: ['a', 'b'], detail: {}, raw: 'conflict' },
    ],
  };

  it('keeps the accepted Customer IDs, the acknowledged conflict, the reviewed marks and the approved skip', async () => {
    const db = jobTable(job);
    const working = new JobsService(db as any, {} as any, {} as any, {} as any, 'redis://unused');
    await working.setWarningsAcknowledged('job-1', { kind: 'missing_source_reference', acknowledged: true });
    await working.setWarningsAcknowledged('job-1', { kind: 'near_duplicate_conflict', acknowledged: true });
    await working.setDiffEntriesReviewed('job-1', ['a', 'b'], true);
    await working.setDuplicateSkipApproval('job-1', ['s'], true);

    // Reopen: a fresh service (a restarted server, another tab) reads the same row.
    const reopened = await new JobsService(db as any, {} as any, {} as any, {} as any, 'redis://unused').getById('job-1');
    const warnings = (reopened as any).warnings as { kind: string; acknowledged?: boolean }[];
    expect(warnings.map((w) => [w.kind, w.acknowledged])).toEqual([
      ['missing_source_reference', true],
      ['near_duplicate_conflict', true],
    ]);
    const diff = (reopened as any).dryRunDiff as { localId: string; reviewed?: boolean; skipApproved?: boolean }[];
    expect(diff.find((e) => e.localId === 'a')?.reviewed).toBe(true);
    expect(diff.find((e) => e.localId === 's')?.skipApproved).toBe(true);
  });

  it('keeps an undo too: reopening shows the decision as last left', async () => {
    const db = jobTable(job);
    const service = new JobsService(db as any, {} as any, {} as any, {} as any, 'redis://unused');
    await service.setWarningsAcknowledged('job-1', { kind: 'near_duplicate_conflict', acknowledged: true });
    await service.setWarningsAcknowledged('job-1', { kind: 'near_duplicate_conflict', acknowledged: false });
    const reopened = await new JobsService(db as any, {} as any, {} as any, {} as any, 'redis://unused').getById('job-1');
    expect(((reopened as any).warnings as { kind: string; acknowledged?: boolean }[]).find((w) => w.kind === 'near_duplicate_conflict')?.acknowledged).toBe(false);
  });
});
