import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { JobsService } from '../src/modules/pipeline/jobs.service';
import { ReviewDecisionsService, type ReviewDecisionRequest } from '../src/modules/pipeline/review-decisions.service';
import { buildExclusionChecker } from '../src/modules/pipeline/diff-summary';
import { UNATTACHED_ASSETS_KIND } from '../src/modules/pipeline/write-gate';

jest.mock('bullmq');

// applyReviewDecision: one reviewer decision over many items, applied all-or-nothing in ONE versioned write (S4 of the Review wizard plan).
// A real JobsService over a mocked Prisma, so the already-written check and the versioned write are the real ones.

const entry = (localId: string, extra: Record<string, unknown> = {}) => ({
  localId, parentLocalId: null, type: 'Requirement', title: `T-${localId}`, description: `d-${localId}`, action: 'create', existingAdoId: null, sourceHash: `h-${localId}`, customerId: null, ...extra,
});
const skip = (localId: string, adoId: number, extra: Record<string, unknown> = {}) =>
  entry(localId, { action: 'dedup_skip', existingAdoId: adoId, similarity: 0.91, matchedText: `existing ${adoId}`, ...extra });
const createdAnyway = (localId: string, adoId: number) =>
  entry(localId, { duplicateOf: { existingAdoId: adoId, similarity: 0.9 }, duplicateOverride: { linkTree: true, relateToExisting: false } });
const customerLink = (localId: string, code: string, candidates: number[]) =>
  entry(localId, {
    traceLinks: [{
      sourceLocalId: localId, referenceName: 'System.LinkTypes.Related', displayName: 'Related', targetKind: 'crossJob', origin: 'customer_code',
      targetCustomerId: code, resolutionStatus: 'ambiguous', candidates: candidates.map((adoId) => ({ adoId, title: `#${adoId}` })),
    }],
  });

const DIFF = [
  entry('p', { type: 'Feature' }),
  entry('c', { parentLocalId: 'p', figureIds: ['f1'] }),
  entry('x', { figureIds: ['fig6'] }),
  entry('e1', { excluded: true, reviewed: true }),
  entry('e2', { excluded: true, reviewed: true }),
  skip('s1', 101),
  skip('s2', 102),
  skip('s3', 103, { skipApproved: true }),
  skip('s4', 104, { skipApproved: true }),
  createdAnyway('o1', 201),
  createdAnyway('o2', 202),
  customerLink('cl1', 'C-1', [301, 302]),
  customerLink('cl2', 'C-2', [303, 304]),
];
const WARNINGS = [
  {
    kind: UNATTACHED_ASSETS_KIND, severity: 'needs_review', nodeIds: [], raw: 'assets',
    detail: {
      figure_ids: ['fig9', 'fig8', 'fig7', 'fig6'],
      figure_captioned: { fig9: true, fig8: true, fig6: true },
      resolutions: { fig7: { decision: 'not_needed' }, fig6: { decision: 'attached', targetLocalId: 'x' } },
    },
  },
  { kind: 'near_duplicate_conflict', severity: 'needs_review', nodeIds: ['s1'], raw: 'r1' },
  { kind: 'near_duplicate_conflict', severity: 'needs_review', nodeIds: ['s2'], raw: 'r2' },
  { kind: 'missing_source_reference', severity: 'needs_review', nodeIds: ['x'], raw: 'm1' },
];

// Real Prisma deserializes the JSON columns afresh on every read.
const row = (diffVersion = 7) => ({ id: 'job-1', status: 'diff_ready', diffVersion, dryRunDiff: structuredClone(DIFF), warnings: structuredClone(WARNINGS) });

function build({ written = [] as string[], conflicts = 0 } = {}) {
  const findUnique = jest.fn().mockImplementation(async () => row());
  let lost = 0;
  const updateMany = jest.fn().mockImplementation(async () => ({ count: lost++ < conflicts ? 0 : 1 }));
  const findMany = jest.fn().mockImplementation(async ({ where }: { where: { jobId: string; localId?: { in: string[] } } }) =>
    written.filter((localId) => !where.localId || where.localId.in.includes(localId)).map((localId) => ({ localId })));
  const decisionLog = jest.fn().mockResolvedValue({ count: 1 });
  const audit = jest.fn().mockResolvedValue({});
  const prisma = {
    job: { findUnique, updateMany },
    createdItemMapping: { findMany },
    dedupDecisionLog: { updateMany: decisionLog },
    auditEntry: { create: audit },
  };
  const jobs = new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');
  const service = new ReviewDecisionsService(prisma as any, jobs);
  return { service, findUnique, updateMany, decisionLog, audit };
}

async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error('expected the decision to be refused');
}

type Case = {
  decision: ReviewDecisionRequest['decision'];
  // The request without decision/expectedCount; `targets` is the distinct count it names.
  body: Record<string, unknown>;
  targets: number;
  // The localIds the already-written check covers (none for reviewed/unreviewed/asset_not_needed/asset_undo/acknowledge, as today).
  checked: string[];
  invalid: Record<string, unknown>;
  changed: string[];
  touchesWarnings: boolean;
};

const CASES: Case[] = [
  { decision: 'exclude', body: { localIds: ['p', 'x'] }, targets: 2, checked: ['p', 'x'], invalid: { localIds: ['p', 'nope'] }, changed: ['p', 'c', 'x'], touchesWarnings: false },
  { decision: 'include', body: { localIds: ['e1', 'e2'] }, targets: 2, checked: ['e1', 'e2'], invalid: { localIds: ['e1', 'nope'] }, changed: ['e1', 'e2'], touchesWarnings: false },
  { decision: 'reviewed', body: { localIds: ['x', 'c'] }, targets: 2, checked: [], invalid: { localIds: ['x', 'nope'] }, changed: ['c', 'x'], touchesWarnings: false },
  { decision: 'unreviewed', body: { localIds: ['e1', 'e2'] }, targets: 2, checked: [], invalid: { localIds: ['e1', 'nope'] }, changed: ['e1', 'e2'], touchesWarnings: false },
  { decision: 'approve_skip', body: { localIds: ['s1', 's2'] }, targets: 2, checked: ['s1', 's2'], invalid: { localIds: ['s1', 'nope'] }, changed: ['s1', 's2'], touchesWarnings: false },
  { decision: 'unapprove_skip', body: { localIds: ['s3', 's4'] }, targets: 2, checked: ['s3', 's4'], invalid: { localIds: ['s3', 'nope'] }, changed: ['s3', 's4'], touchesWarnings: false },
  {
    decision: 'create_as_new', body: { localIds: ['s1', 's2'], params: { linkTree: false, relateToExisting: true } }, targets: 2, checked: ['s1', 's2'],
    invalid: { localIds: ['s1', 'nope'], params: { linkTree: true, relateToExisting: false } }, changed: ['s1', 's2'], touchesWarnings: false,
  },
  { decision: 'undo_create_as_new', body: { localIds: ['o1', 'o2'] }, targets: 2, checked: ['o1', 'o2'], invalid: { localIds: ['o1', 'nope'] }, changed: ['o1', 'o2'], touchesWarnings: false },
  {
    decision: 'customer_link', body: { items: [{ localId: 'cl1', code: 'C-1', adoIds: [301] }, { localId: 'cl2', code: 'C-2', adoIds: [] }] }, targets: 2, checked: ['cl1', 'cl2'],
    invalid: { items: [{ localId: 'cl1', code: 'C-1', adoIds: [301] }, { localId: 'nope', code: 'C-2', adoIds: [] }] }, changed: ['cl1', 'cl2'], touchesWarnings: false,
  },
  {
    decision: 'attach_asset', body: { items: [{ assetId: 'fig9', targetLocalId: 'x' }, { assetId: 'fig8', targetLocalId: 'c' }] }, targets: 2, checked: ['x', 'c'],
    invalid: { items: [{ assetId: 'fig9', targetLocalId: 'x' }, { assetId: 'nope', targetLocalId: 'c' }] }, changed: ['c', 'x'], touchesWarnings: true,
  },
  { decision: 'asset_not_needed', body: { assetIds: ['fig9', 'fig8'] }, targets: 2, checked: [], invalid: { assetIds: ['fig9', 'nope'] }, changed: [], touchesWarnings: true },
  { decision: 'asset_undo', body: { assetIds: ['fig7', 'fig6'] }, targets: 2, checked: [], invalid: { assetIds: ['fig7', 'nope'] }, changed: ['x'], touchesWarnings: true },
  { decision: 'acknowledge', body: { kind: 'near_duplicate_conflict', raws: ['r1', 'r2'] }, targets: 2, checked: [], invalid: { kind: 'near_duplicate_conflict', raws: ['r1', 'nope'] }, changed: [], touchesWarnings: true },
];

const request = (c: Case, body = c.body, expectedCount = c.targets) => ({ decision: c.decision, expectedCount, ...body }) as ReviewDecisionRequest;

describe('ReviewDecisionsService.applyReviewDecision', () => {
  describe.each(CASES)('$decision', (c) => {
    it('applies to all N in one write', async () => {
      const { service, updateMany } = build();

      const result = await service.applyReviewDecision('job-1', request(c));

      expect(updateMany).toHaveBeenCalledTimes(1);
      expect(updateMany.mock.calls[0][0].where).toEqual({ id: 'job-1', status: 'diff_ready', diffVersion: 7 });
      expect(result.decision).toBe(c.decision);
      expect(result.applied).toBe(c.targets);
    });

    it('expectedCount mismatch → 400, nothing written', async () => {
      const { service, updateMany, findUnique } = build();

      const error = await rejection(service.applyReviewDecision('job-1', request(c, c.body, c.targets + 1)));

      expect(error).toBeInstanceOf(BadRequestException);
      expect(error.message).toBe('expectedCount must equal the number of distinct items sent');
      expect(findUnique).not.toHaveBeenCalled();
      expect(updateMany).not.toHaveBeenCalled();
    });

    if (c.checked.length > 0) {
      it('a written item → 400, nothing written', async () => {
        const last = c.checked[c.checked.length - 1];
        const { service, updateMany } = build({ written: [last] });

        const error = await rejection(service.applyReviewDecision('job-1', request(c)));

        expect(error).toBeInstanceOf(BadRequestException);
        expect(error.message).toBe(`Diff entry ${last} was already written to Azure DevOps by an earlier attempt, so it can no longer change`);
        expect(updateMany).not.toHaveBeenCalled();
      });
    } else {
      it('does not check what is already written (as the per-item route does not)', async () => {
        const { service, updateMany } = build({ written: ['p', 'c', 'x', 'e1', 'e2'] });

        await service.applyReviewDecision('job-1', request(c));

        expect(updateMany).toHaveBeenCalledTimes(1);
      });
    }

    it('a mid-batch invalid id → NotFound, nothing written', async () => {
      const { service, updateMany } = build();

      const error = await rejection(service.applyReviewDecision('job-1', request(c, c.invalid)));

      expect(error).toBeInstanceOf(NotFoundException);
      expect(updateMany).not.toHaveBeenCalled();
    });

    it('returns only changed entries', async () => {
      const { service } = build();

      const result = await service.applyReviewDecision('job-1', request(c));

      expect(result.entries.map((e) => e.localId).sort()).toEqual([...c.changed].sort());
      for (const decorated of result.entries) expect(Array.isArray(decorated.attachFigureIds)).toBe(true);
      if (c.touchesWarnings) expect(Array.isArray(result.warnings)).toBe(true);
      else expect(result).not.toHaveProperty('warnings');
    });

    it('version conflict retries, then 409', async () => {
      const { service, updateMany, findUnique } = build({ conflicts: 3 });

      const error = await rejection(service.applyReviewDecision('job-1', request(c)));

      expect(error).toBeInstanceOf(ConflictException);
      expect(findUnique).toHaveBeenCalledTimes(3);
      expect(updateMany).toHaveBeenCalledTimes(3);
    });

    it('a lost race is re-applied to a fresh read and then succeeds', async () => {
      const { service, updateMany } = build({ conflicts: 1 });

      const result = await service.applyReviewDecision('job-1', request(c));

      expect(updateMany).toHaveBeenCalledTimes(2);
      expect(result.applied).toBe(c.targets);
    });
  });

  describe('request limits', () => {
    it('refuses an empty decision before reading anything', async () => {
      const { service, findUnique } = build();

      const error = await rejection(service.applyReviewDecision('job-1', { decision: 'exclude', expectedCount: 0, localIds: [] }));

      expect(error).toBeInstanceOf(BadRequestException);
      expect(error.message).toBe('no items to decide');
      expect(findUnique).not.toHaveBeenCalled();
    });

    it('refuses more than 500 items in one decision', async () => {
      const { service, findUnique } = build();
      const localIds = Array.from({ length: 501 }, (_, i) => `n${i}`);

      const error = await rejection(service.applyReviewDecision('job-1', { decision: 'reviewed', expectedCount: 501, localIds }));

      expect(error).toBeInstanceOf(BadRequestException);
      expect(error.message).toBe('at most 500 items can be decided at once');
      expect(findUnique).not.toHaveBeenCalled();
    });

    it('counts a repeated id once', async () => {
      const { service } = build();

      const result = await service.applyReviewDecision('job-1', { decision: 'reviewed', expectedCount: 1, localIds: ['x', 'x'] });

      expect(result.applied).toBe(1);
    });
  });

  describe('what each decision writes', () => {
    const written = (updateMany: jest.Mock) => updateMany.mock.calls[0][0].data as { dryRunDiff: any[]; warnings: any[]; diffVersion: unknown };
    const byId = (diff: any[], localId: string) => diff.find((e) => e.localId === localId);

    it('excluded parent cascade unchanged: only the parent is marked, its child is left out through it and loses its figures', async () => {
      const { service, updateMany } = build();

      const result = await service.applyReviewDecision('job-1', { decision: 'exclude', expectedCount: 1, localIds: ['p'] });

      const diff = written(updateMany).dryRunDiff;
      expect(byId(diff, 'p').excluded).toBe(true);
      expect(byId(diff, 'c')).not.toHaveProperty('excluded');
      expect(buildExclusionChecker(diff)(byId(diff, 'c'))).toBe(true);
      expect(result.entries.find((e) => e.localId === 'c')?.attachFigureIds).toEqual([]);
    });

    it('create_as_new passes its params to every item', async () => {
      const { service, updateMany } = build();

      await service.applyReviewDecision('job-1', { decision: 'create_as_new', expectedCount: 2, localIds: ['s1', 's2'], params: { linkTree: false, relateToExisting: true } });

      for (const localId of ['s1', 's2']) {
        const e = byId(written(updateMany).dryRunDiff, localId);
        expect(e.action).toBe('create');
        expect(e.duplicateOverride).toEqual({ linkTree: false, relateToExisting: true });
      }
    });

    it('attach_asset changes the tree and the record in the same write', async () => {
      const { service, updateMany } = build();

      const result = await service.applyReviewDecision('job-1', { decision: 'attach_asset', expectedCount: 1, items: [{ assetId: 'fig9', targetLocalId: 'c' }] });

      expect(byId(written(updateMany).dryRunDiff, 'c').figureIds).toEqual(['f1', 'fig9']);
      expect(written(updateMany).warnings[0].detail.resolutions.fig9).toEqual({ decision: 'attached', targetLocalId: 'c' });
      expect(result.warnings).toEqual(written(updateMany).warnings);
    });

    it('acknowledge only acknowledges the listed records of the kind', async () => {
      const { service, updateMany } = build();

      await service.applyReviewDecision('job-1', { decision: 'acknowledge', expectedCount: 1, kind: 'near_duplicate_conflict', raws: ['r2'] });

      expect(written(updateMany).warnings.map((w: any) => !!w.acknowledged)).toEqual([false, false, true, false]);
    });
  });

  describe('side effects after the write, as the per-item routes have them', () => {
    it.each([
      ['approve_skip', ['s1', 's2'], { reviewerOutcome: 'kept_skipped' }],
      ['unapprove_skip', ['s3', 's4'], { reviewerOutcome: null }],
      ['create_as_new', ['s1', 's2'], { reviewerOutcome: 'created_anyway' }],
      ['undo_create_as_new', ['o1', 'o2'], { reviewerOutcome: null }],
    ] as const)('%s tells the decision log, once, for all its items', async (decision, localIds, outcome) => {
      const { service, decisionLog } = build();
      const params = decision === 'create_as_new' ? { params: { linkTree: true, relateToExisting: false } } : {};

      await service.applyReviewDecision('job-1', { decision, expectedCount: 2, localIds: [...localIds], ...params } as ReviewDecisionRequest);

      expect(decisionLog).toHaveBeenCalledTimes(1);
      expect(decisionLog.mock.calls[0][0].where).toEqual({ jobId: 'job-1', localId: { in: localIds }, decision: 'skipped' });
      expect(decisionLog.mock.calls[0][0].data).toMatchObject(outcome);
    });

    it('the other decisions do not touch the decision log or the audit', async () => {
      const { service, decisionLog, audit } = build();

      await service.applyReviewDecision('job-1', { decision: 'exclude', expectedCount: 1, localIds: ['x'] });
      await service.applyReviewDecision('job-1', { decision: 'customer_link', expectedCount: 1, items: [{ localId: 'cl1', code: 'C-1', adoIds: [] }] });

      expect(decisionLog).not.toHaveBeenCalled();
      expect(audit).not.toHaveBeenCalled();
    });

    it('a refused decision has no side effect', async () => {
      const { service, decisionLog } = build({ written: ['s2'] });

      await rejection(service.applyReviewDecision('job-1', { decision: 'approve_skip', expectedCount: 2, localIds: ['s1', 's2'] }));

      expect(decisionLog).not.toHaveBeenCalled();
    });

    it('acknowledging conflicts writes the acknowledgement audit line', async () => {
      const { service, audit } = build();

      await service.applyReviewDecision('job-1', { decision: 'acknowledge', expectedCount: 2, kind: 'near_duplicate_conflict', raws: ['r1', 'r2'] });

      expect(audit).toHaveBeenCalledTimes(1);
      expect(audit.mock.calls[0][0]).toEqual({ data: { jobId: 'job-1', message: 'Acknowledged 2 conflicts: both items of each are kept as they are.' } });
    });

    it('acknowledging a counted kind writes the counted-acceptance audit line, counted in items', async () => {
      const { service, audit } = build();

      await service.applyReviewDecision('job-1', { decision: 'acknowledge', expectedCount: 1, kind: 'missing_source_reference', raws: ['m1'] });

      expect(audit.mock.calls[0][0]).toEqual({ data: { jobId: 'job-1', message: 'Accepted 1 requirement without a Customer ID: they will be written without one.' } });
    });
  });
});
