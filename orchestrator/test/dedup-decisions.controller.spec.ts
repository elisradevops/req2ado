import { BadRequestException } from '@nestjs/common';
import { DedupDecisionsController } from '../src/modules/pipeline/dedup-decisions.controller';
import { AdminService } from '../src/modules/admins/admin.service';

const ROW = {
  id: '1', jobId: 'job-1', localId: 'n1', itemType: 'Requirement', areaPath: 'P\\A', scope: 'area_path', candidateTitle: 'T', candidateText: 'text', matchedAdoId: 5,
  matchedText: 'existing', similarity: 0.95, threshold: 0.9, judgeVerdict: 'redundant', decision: 'skipped', reviewerOutcome: null, reviewerAt: null, createdAt: new Date('2026-11-12T10:00:00Z'),
};

// SEC-02 (2026-12-18): the rows hold uploaded text that may never have been written to ADO, so a user sees only the decisions of jobs
// they own; only the ids in REQ2ADO_ADMIN_USER_IDS see everyone's (fail-closed: with none set, nobody does).
const ADMIN = { userId: 'admin-1', displayName: 'Admin' } as never;
const USER_B = { userId: 'user-b', displayName: 'B' } as never;

function build(rows: unknown[] = [ROW], admins: string | null = 'admin-1, other-admin', pickedAdmin: string | null = null) {
  const findMany = jest.fn().mockResolvedValue(rows);
  const jobFindMany = jest.fn().mockResolvedValue([{ id: 'job-2' }, { id: 'job-3' }]);
  const config = { get: jest.fn((key: string) => (key === 'REQ2ADO_ADMIN_USER_IDS' ? (admins ?? undefined) : undefined)) };
  const picked = { appUser: { findUnique: jest.fn(async ({ where }: any) => (where.userId === pickedAdmin ? { isAdmin: true } : null)), count: jest.fn(async () => (pickedAdmin ? 1 : 0)) } };
  const controller = new DedupDecisionsController({ dedupDecisionLog: { findMany }, job: { findMany: jobFindMany } } as any, new AdminService(picked as any, config as any));
  const res = { type: jest.fn(), setHeader: jest.fn() };
  return { controller, findMany, jobFindMany, res };
}

describe('GET /dedup/decisions', () => {
  it('returns the rows as JSON by default', async () => {
    const { controller, res } = build();

    await expect(controller.list(ADMIN, {}, res as any)).resolves.toEqual([ROW]);
  });

  it('passes the filters on, parsed', async () => {
    const { controller, findMany, res } = build();

    await controller.list(ADMIN, { since: '2026-11-01', until: '2026-11-30T00:00:00Z', jobId: 'job-1', outcome: 'created_anyway', limit: '50' }, res as any);

    expect(findMany).toHaveBeenCalledWith({
      where: { createdAt: { gte: new Date('2026-11-01'), lte: new Date('2026-11-30T00:00:00Z') }, jobId: 'job-1', reviewerOutcome: 'created_anyway' },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
  });

  it('returns CSV, with its content type, when asked', async () => {
    const { controller, res } = build();

    const body = await controller.list(ADMIN, { format: 'csv' }, res as any);

    expect(res.type).toHaveBeenCalledWith('text/csv; charset=utf-8');
    expect(typeof body).toBe('string');
    expect(String(body).split('\r\n')[0]).toMatch(/^id,jobId,localId/);
  });

  it.each([
    [{ since: 'not a date' }],
    [{ until: '31/31/2026' }],
    [{ outcome: 'whatever' }],
    [{ format: 'xml' }],
    [{ limit: 'many' }],
  ])('refuses a bad query: %j', async (query) => {
    const { controller, findMany, res } = build();

    await expect(controller.list(ADMIN, query as any, res as any)).rejects.toThrow(BadRequestException);
    expect(findMany).not.toHaveBeenCalled();
  });
});

describe('GET /dedup/decisions: who sees which rows (SEC-02)', () => {
  it("scopes a user who is not an administrator to their own jobs' decisions", async () => {
    const { controller, findMany, jobFindMany, res } = build();

    await controller.list(USER_B, { outcome: 'kept_skipped' }, res as any);

    expect(jobFindMany).toHaveBeenCalledWith({ where: { userId: 'user-b' }, select: { id: true } });
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { reviewerOutcome: 'kept_skipped', AND: [{ jobId: { in: ['job-2', 'job-3'] } }] },
    }));
  });

  it("keeps the scope when the user names someone else's job", async () => {
    const { controller, findMany, res } = build();

    await controller.list(USER_B, { jobId: 'job-1' }, res as any);

    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { jobId: 'job-1', AND: [{ jobId: { in: ['job-2', 'job-3'] } }] } }));
  });

  it('scopes the CSV export the same way', async () => {
    const { controller, findMany, res } = build();

    await controller.list(USER_B, { format: 'csv' }, res as any);

    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { AND: [{ jobId: { in: ['job-2', 'job-3'] } }] } }));
  });

  it("lets an administrator see everyone's rows, without looking up jobs", async () => {
    const { controller, findMany, jobFindMany, res } = build();

    await controller.list(ADMIN, {}, res as any);

    expect(jobFindMany).not.toHaveBeenCalled();
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: {} }));
  });

  it("lets someone picked as administrator in the app see everyone's rows (owner 2026-12-18)", async () => {
    const { controller, findMany, jobFindMany, res } = build([ROW], null, 'user-b');

    await controller.list(USER_B, {}, res as any);

    expect(jobFindMany).not.toHaveBeenCalled();
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: {} }));
  });

  it.each([[null], [''], [' , ']])('with no administrators set (%j) nobody sees all rows', async (admins) => {
    const { controller, findMany, jobFindMany, res } = build([ROW], admins);

    await controller.list(ADMIN, {}, res as any);

    expect(jobFindMany).toHaveBeenCalledWith({ where: { userId: 'admin-1' }, select: { id: true } });
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { AND: [{ jobId: { in: ['job-2', 'job-3'] } }] } }));
  });
});
