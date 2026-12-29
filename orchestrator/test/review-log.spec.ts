import { of } from 'rxjs';
import type { ExecutionContext } from '@nestjs/common';
import { JobsService } from '../src/modules/pipeline/jobs.service';
import { ReviewActorInterceptor } from '../src/modules/pipeline/review-actor.interceptor';
import { ReviewLogController } from '../src/modules/pipeline/review-log.controller';
import { closingEvents, noteEvents, reviewActor, reviewChanges, reviewLogCsv } from '../src/modules/pipeline/review-log';

const entry = (localId: string, extra: Record<string, unknown> = {}) =>
  ({ localId, parentLocalId: null, type: 'Requirement', title: `T ${localId}`, description: 'secret text', action: 'create', customerId: null, existingAdoId: null, ...extra }) as never;

const decisions = (events: { decision: string }[]) => events.map((e) => e.decision);

describe('the review record', () => {
  it('names each decision a save made, and its undo, never the requirement text', () => {
    const before = { diff: [entry('a'), entry('b', { excluded: true }), entry('c', { action: 'dedup_skip' })] };
    const after = { diff: [entry('a', { excluded: true, reviewed: true }), entry('b'), entry('c', { action: 'dedup_skip', skipApproved: true })] };
    const events = reviewChanges(before, after);
    expect(decisions(events)).toEqual(['Excluded', 'Marked reviewed', 'Included again', 'Skip approved']);
    expect(JSON.stringify(events)).not.toContain('secret text');
  });

  it('records acceptances, figure decisions, edits, additions and removals', () => {
    const warning = (extra: Record<string, unknown>) => ({ kind: 'missing_source_reference', severity: 'needs_review', nodeIds: ['a'], raw: 'r', detail: {}, ...extra }) as never;
    const events = reviewChanges(
      { diff: [entry('a'), entry('gone')], warnings: [warning({})] },
      {
        diff: [entry('a', { title: 'New' }), entry('added')],
        warnings: [warning({ acknowledged: true, detail: { resolutions: { f1: { decision: 'attach', targetLocalId: 'a' } } } })],
      },
    );
    expect(decisions(events)).toEqual(['Title edited', 'Added by hand', 'Removed', 'Accepted: missing_source_reference', 'Figure or table f1: attached']);
  });

  it('closes a write with one row per item and the notes, as codes and counts only', () => {
    const rows = closingEvents([entry('a', { reviewed: true }), entry('b'), entry('c', { action: 'reuse', existingAdoId: 7 })], 'write_approved', (e) => e.localId === 'b');
    expect(rows.map((r) => [r.decision, r.reviewed, r.adoId])).toEqual([['Will be created', true, null], ['Left out', false, null], ['Existing item kept', false, 7]]);
    expect(decisions(noteEvents([{ kind: 'requirements_not_items', raw: 'x', detail: { codes: ['SR-1', 'SR-2'] } } as never, { kind: 'text_unaccounted', raw: 'a quote', detail: { count: 3 } } as never]))).toEqual([
      'requirements_not_items: SR-1, SR-2',
      'text_unaccounted: 3',
    ]);
  });

  it('writes a CSV a spreadsheet cannot run', () => {
    expect(reviewLogCsv([{ itemTitle: '=HYPERLINK("x")', userName: 'Dana' }])).toContain(`"'=HYPERLINK(""x"")"`);
  });

  const job = { id: 'j1', userId: 'owner', originalFilename: 'spec.doc', sourceHash: 'h', areaPath: 'P', status: 'diff_ready', diffVersion: 0, dryRunDiff: [entry('a')], warnings: [] };
  const service = () => {
    const tx = { job: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) }, reviewLog: { createMany: jest.fn() } };
    const prisma = {
      job: { findUnique: jest.fn().mockResolvedValue(job), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      createdItemMapping: { findUnique: jest.fn().mockResolvedValue(null) },
      auditEntry: { create: jest.fn() },
      $transaction: jest.fn(async (run: (t: typeof tx) => unknown) => run(tx)),
    };
    const jobs = new JobsService(prisma as never, {} as never, {} as never, {} as never, {} as never);
    return { jobs, prisma, tx };
  };
  const dana = { userId: 'u1', userName: 'Dana' };

  it('saves a decision and its row, with who made it, in one transaction', async () => {
    const { jobs, prisma, tx } = service();
    await reviewActor.run(dana, () => jobs.setDiffEntryExcluded('j1', 'a', true));
    expect(prisma.job.updateMany).not.toHaveBeenCalled();
    expect(tx.reviewLog.createMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({ jobId: 'j1', ownerId: 'owner', fileName: 'spec.doc', userId: 'u1', userName: 'Dana', event: 'decision', decision: 'Excluded', itemTitle: 'T a' })],
    });
  });

  it('records a rejection for every item', async () => {
    const { jobs, tx } = service();
    await reviewActor.run(dana, () => jobs.reject('j1'));
    expect(tx.reviewLog.createMany.mock.calls[0][0].data).toEqual([expect.objectContaining({ event: 'rejected', userName: 'Dana', localId: 'a' })]);
  });

  it('carries the signed-in person into the request', (done) => {
    const context = { switchToHttp: () => ({ getRequest: () => ({ user: { userId: 'u1', displayName: 'Dana' } }) }) } as unknown as ExecutionContext;
    new ReviewActorInterceptor().intercept(context, { handle: () => of(null).pipe() }).subscribe(() => done());
  });

  it('gives a user their own jobs and an administrator all', async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    const download = async (isAdmin: boolean) => {
      const controller = new ReviewLogController({ reviewLog: { findMany } } as never, { isAdmin: async () => isAdmin } as never);
      await controller.download({ userId: 'u1', displayName: 'Dana' }, 'j1', { type: jest.fn(), setHeader: jest.fn() } as never);
      return findMany.mock.calls.at(-1)[0].where;
    };
    expect(await download(false)).toEqual({ jobId: 'j1', ownerId: 'u1' });
    expect(await download(true)).toEqual({ jobId: 'j1' });
  });
});
