import { BadGatewayException, BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { Queue } from 'bullmq';
import { JobsService, buildFigureAttachmentFilename, decorateDiffForRead, queuePayloadOf } from '../src/modules/pipeline/jobs.service';
import { isFlaggedDiffEntry } from '../src/modules/pipeline/diff-summary';
import { AI_LABEL_HTML, toAdoDescriptionHtml } from '../src/modules/pipeline/description-html';

// What req2ado writes for a description: its HTML, then the AI label (owner decision 2026-12-14).
const written = (text: string): string => `${toAdoDescriptionHtml(text)}${AI_LABEL_HTML}`;
import { IngestionHttpError } from '../src/modules/pipeline/ingestion-http.client';
import { makeConfirmPrismaMock } from './helpers/prismaMock';

// JobsService's constructor eagerly creates a REAL bullmq Queue (see
// jobs.service.ts) against whatever redisUrl it's given -- every `new
// JobsService(...)` below passes the placeholder 'redis://unused', intending
// it to be inert, but bullmq's Queue attempts a real ioredis connection
// regardless of the URL's validity. That connection error is asynchronous
// and outlives the test that triggered it, so it was surfacing as a leaked
// "Cannot log after tests are done" failure misattributed to whichever spec
// file happened to be running when it fired -- confirmed live in CI, where
// (unlike a local dev machine with docker-compose's Redis on localhost:6379)
// nothing is listening. Auto-mocking bullmq removes the real connection
// entirely; Queue.prototype spies further down in this file still work
// against the auto-mocked prototype the same way they did against the real
// one.
jest.mock('bullmq');

describe('buildFigureAttachmentFilename', () => {
  it('builds a sanitized, figure-numbered filename from a real name', () => {
    expect(buildFigureAttachmentFilename('f11', 'CubeConnect PCB (PC104 Variants) – Interior (Back) View', 'image/jpeg')).toBe(
      'Figure-12-CubeConnect-PCB-PC104-Variants-Interior-Back-View.jpg',
    );
  });

  it('derives the extension from mimeType, not a hardcoded .png', () => {
    expect(buildFigureAttachmentFilename('f0', 'A Diagram', 'image/gif')).toBe('Figure-1-A-Diagram.gif');
    expect(buildFigureAttachmentFilename('f0', 'A Diagram', 'image/webp')).toBe('Figure-1-A-Diagram.webp');
  });

  it('falls back to png for an unrecognized mimeType', () => {
    expect(buildFigureAttachmentFilename('f0', 'A Diagram', 'application/octet-stream')).toBe('Figure-1-A-Diagram.png');
  });

  it('falls back to f{id}.{ext} when the figure has no name', () => {
    expect(buildFigureAttachmentFilename('f13', null, 'image/png')).toBe('f13.png');
    expect(buildFigureAttachmentFilename('f13', undefined, 'image/png')).toBe('f13.png');
  });

  it('falls back to f{id}.{ext} when the name sanitizes down to nothing', () => {
    expect(buildFigureAttachmentFilename('f0', '!!!', 'image/png')).toBe('f0.png');
  });

  it('caps the sanitized name at 80 characters', () => {
    const longName = 'A'.repeat(200);
    const result = buildFigureAttachmentFilename('f0', longName, 'image/png');
    // "Figure-1-" prefix + at most 80 sanitized chars + ".png"
    expect(result).toBe(`Figure-1-${'A'.repeat(80)}.png`);
  });
});

// jobs.service.ts's field resolution moved from ado_discover_fields to
// ado_discover_fields_detailed (Phase 1 of the tag-misuse plan) so
// resolveCustomerIdField/resolveSourceRefField/the classification resolver
// share one ADO round-trip per work-item type. Every existing fixture below
// mocks a bare `discoverFields` (name list) -- this derives the detailed
// mock from it so each fixture's original intent (which field names are
// "available" on that work-item type) survives unchanged. Field-specific
// allowedValues a test actually needs (e.g. the classification tests in a
// later phase) should mock discoverFieldsDetailed directly instead of going
// through this helper.
function discoverFieldsDetailedFrom(discoverFields: jest.Mock): jest.Mock {
  return jest.fn().mockImplementation(async (...args: unknown[]) => {
    const names: string[] = await discoverFields(...args);
    return names.map((referenceName) => ({ referenceName, allowedValues: [], alwaysRequired: false }));
  });
}

describe('JobsService.confirm', () => {
  it('creates items in tree order and links each child to its already-created parent', async () => {
    const createWorkItem = jest.fn()
      .mockResolvedValueOnce({ id: 100 }) // parent
      .mockResolvedValueOnce({ id: 101 }); // child
    const linkParentChild = jest.fn().mockResolvedValue(undefined);
    const record = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1',
          status: 'diff_ready', state: 'Proposed',
          areaPath: 'Project\\Area1',
          adoProject: 'Project',
          dryRunDiff: [
            { localId: 'n0', parentLocalId: null, type: 'Feature', title: 'Parent', description: 'd0', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null, sourceRef: null, tags: [] },
            { localId: 'n1', parentLocalId: 'n0', type: 'Requirement', title: 'Child', description: 'd1', action: 'create', existingAdoId: null, sourceHash: 'h1', customerId: null, sourceRef: null, tags: [] },
          ],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },

      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild, discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
    );

    const result = await service.confirm('job-1');

    expect(result).toEqual({ status: 'succeeded', createdCount: 2 });
    expect(linkParentChild).toHaveBeenCalledWith(101, 100, undefined);
  });

  it('adds each created item to the duplicate index with its kind, so a later check compares it with items of the same kind', async () => {
    const createWorkItem = jest.fn().mockResolvedValueOnce({ id: 100 }).mockResolvedValueOnce({ id: 101 });
    const upsertDedupEntriesBatch = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project', userId: 'user-1',
          dryRunDiff: [
            { localId: 'n0', parentLocalId: null, type: 'Feature', title: 'Parent', description: 'd0', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null, sourceRef: null, tags: [] },
            { localId: 'n1', parentLocalId: 'n0', type: 'Requirement', title: 'Child', description: 'd1', action: 'create', existingAdoId: null, sourceHash: 'h1', customerId: null, sourceRef: null, tags: [] },
          ],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild: jest.fn().mockResolvedValue(undefined), discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn().mockResolvedValue(undefined) } as any,
      { upsertDedupEntriesBatch } as any,
      'redis://unused',
    );

    await service.confirm('job-1');

    expect(upsertDedupEntriesBatch).toHaveBeenCalledWith(
      [
        { itemId: '100', text: 'd0', title: 'Parent', areaPath: 'Project\\Area1', typeCategory: 'Feature' },
        // Its section path (the Feature above it) is kept with the entry for the duplicate judge (C4).
        { itemId: '101', text: 'd1', title: 'Child', areaPath: 'Project\\Area1', typeCategory: 'Requirement', parentPath: ['Parent'] },
      ],
      'user-1',
    );
  });

  it('throws and reverts status back to diff_ready (not stuck in writing) when adoProject is null -- the write-path hard-fail this column exists to enforce', async () => {
    const createWorkItem = jest.fn();
    const updateSpy = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1',
          status: 'diff_ready',
          state: 'Proposed',
          areaPath: 'Project\\Area1',
          adoProject: null,
          dryRunDiff: [
            { localId: 'n0', parentLocalId: null, type: 'Requirement', title: 'T', description: 'D', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null, sourceRef: null, tags: [] },
          ],
        }),
        update: updateSpy,
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild: jest.fn(), discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
    );

    await expect(service.confirm('job-1')).rejects.toThrow(/has no adoProject set/);

    expect(createWorkItem).not.toHaveBeenCalled();
    expect(updateSpy).toHaveBeenCalledWith({ where: { id: 'job-1' }, data: { status: 'diff_ready' } });
  });

  it('publishes a writing stage and per-sub-phase narration when a JobEventsPublisher is provided', async () => {
    // Regression coverage: previously JobsService held no
    // JobEventsPublisher at all, so confirm() was structurally incapable
    // of publishing anything -- a 'writing' job showed zero progress UI.
    const createWorkItem = jest.fn().mockResolvedValue({ id: 100 });
    const record = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1',
          status: 'diff_ready', state: 'Proposed',
          areaPath: 'Project\\Area1',
          adoProject: 'Project',
          dryRunDiff: [
            { localId: 'n0', parentLocalId: null, type: 'Feature', title: 'Parent', description: 'd0', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null, sourceRef: null, tags: [] },
          ],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const publish = jest.fn().mockResolvedValue(undefined);
    const publishNarration = jest.fn().mockResolvedValue(undefined);
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild: jest.fn(), discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
      undefined,
      undefined,
      undefined,
      { publish, publishNarration } as any,
    );

    await service.confirm('job-1');

    expect(publish).toHaveBeenCalledWith('job-1', 'writing');
    expect(publishNarration).toHaveBeenCalledWith(
      'job-1',
      expect.objectContaining({ phase: 'writing', writeSubPhase: 'create', blocksDone: 1, blocksTotal: 1 }),
    );
  });

  it('publishes an unconditional "create" kick-off narration with blocksDone: 0 before the first item resolves', async () => {
    // Regression coverage: previously the first 'create' narration only
    // fired from INSIDE the mapWithConcurrency callback, once item #1
    // actually finished -- so the ticker sat frozen on 'discover_types' for
    // however long the first ADO create round-trip took, however long that
    // was. This kick-off must exist and must come before the blocksDone:1
    // event, not just exist somewhere in the call history.
    const createWorkItem = jest.fn().mockResolvedValue({ id: 100 });
    const record = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1',
          status: 'diff_ready', state: 'Proposed',
          areaPath: 'Project\\Area1',
          adoProject: 'Project',
          dryRunDiff: [
            { localId: 'n0', parentLocalId: null, type: 'Feature', title: 'Parent', description: 'd0', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null, sourceRef: null, tags: [] },
          ],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const publishNarration = jest.fn().mockResolvedValue(undefined);
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild: jest.fn(), discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
      undefined,
      undefined,
      undefined,
      { publish: jest.fn(), publishNarration } as any,
    );

    await service.confirm('job-1');

    const createCalls = publishNarration.mock.calls.filter(([, event]) => event.writeSubPhase === 'create');
    expect(createCalls[0][1]).toMatchObject({ blocksDone: 0, blocksTotal: 1 });
    expect(createCalls[createCalls.length - 1][1]).toMatchObject({ blocksDone: 1, blocksTotal: 1 });
    expect(createCalls.length).toBeGreaterThanOrEqual(2);
  });

  it('publishes a "link_parents" narration even when there is nothing to link (toLink is empty)', async () => {
    // Regression coverage: a single-root diff with no parent/child relations
    // previously published nothing at all for this sub-phase -- the ticker
    // stayed frozen on the last 'create' narration for the rest of confirm(),
    // even though linking had (trivially) already finished.
    const createWorkItem = jest.fn().mockResolvedValue({ id: 100 });
    const record = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1',
          status: 'diff_ready', state: 'Proposed',
          areaPath: 'Project\\Area1',
          adoProject: 'Project',
          dryRunDiff: [
            { localId: 'n0', parentLocalId: null, type: 'Feature', title: 'Only node', description: 'd0', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null, sourceRef: null, tags: [] },
          ],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const publishNarration = jest.fn().mockResolvedValue(undefined);
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild: jest.fn(), discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
      undefined,
      undefined,
      undefined,
      { publish: jest.fn(), publishNarration } as any,
    );

    await service.confirm('job-1');

    expect(publishNarration).toHaveBeenCalledWith(
      'job-1',
      expect.objectContaining({ phase: 'writing', writeSubPhase: 'link_parents', blocksDone: 0, blocksTotal: 0 }),
    );
  });

  it('publishes a "trace_links" narration even when there are no trace links to write (toTraceLink is empty)', async () => {
    const createWorkItem = jest.fn().mockResolvedValue({ id: 100 });
    const record = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1',
          status: 'diff_ready', state: 'Proposed',
          areaPath: 'Project\\Area1',
          adoProject: 'Project',
          dryRunDiff: [
            { localId: 'n0', parentLocalId: null, type: 'Feature', title: 'Only node', description: 'd0', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null, sourceRef: null, tags: [] },
          ],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const publishNarration = jest.fn().mockResolvedValue(undefined);
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild: jest.fn(), discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
      undefined,
      undefined,
      undefined,
      { publish: jest.fn(), publishNarration } as any,
    );

    await service.confirm('job-1');

    expect(publishNarration).toHaveBeenCalledWith(
      'job-1',
      expect.objectContaining({ phase: 'writing', writeSubPhase: 'trace_links', blocksDone: 0, blocksTotal: 0 }),
    );
  });

  it('creates work items using the project\'s REAL work-item type name, not req2ado\'s internal Epic/Feature/Requirement label', async () => {
    // Confirmed real bug: entry.type ("Requirement") was previously sent
    // straight to ADO as the literal type name -- 404s on any non-CMMI
    // process template. An Agile project's real Requirement-category type
    // is "User Story".
    const createWorkItem = jest.fn()
      .mockResolvedValueOnce({ id: 100 })
      .mockResolvedValueOnce({ id: 101 });
    const linkParentChild = jest.fn().mockResolvedValue(undefined);
    const discoverWorkItemTypeCategories = jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'User Story' });
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1',
          status: 'diff_ready', state: 'Proposed',
          areaPath: 'AgileProject\\Area1',
          adoProject: 'AgileProject',
          dryRunDiff: [
            { localId: 'n0', parentLocalId: null, type: 'Feature', title: 'Parent', description: 'd0', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null, sourceRef: null, tags: [] },
            { localId: 'n1', parentLocalId: 'n0', type: 'Requirement', title: 'Child', description: 'd1', action: 'create', existingAdoId: null, sourceHash: 'h1', customerId: null, sourceRef: null, tags: [] },
          ],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild, discoverWorkItemTypeCategories } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
    );

    await service.confirm('job-1');

    expect(discoverWorkItemTypeCategories).toHaveBeenCalledWith('AgileProject', undefined);
    expect(createWorkItem.mock.calls[0][0]).toBe('Feature');
    expect(createWorkItem.mock.calls[1][0]).toBe('User Story');
  });

  it('links a child to a REUSED parent (existingAdoId), not just newly-created parents', async () => {
    const createWorkItem = jest.fn().mockResolvedValueOnce({ id: 101 });
    const linkParentChild = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project',
          dryRunDiff: [
            { localId: 'n0', parentLocalId: null, type: 'Feature', title: 'Parent', description: 'd0', action: 'reuse', existingAdoId: 42, sourceHash: 'h0', customerId: null, sourceRef: null, tags: [] },
            { localId: 'n1', parentLocalId: 'n0', type: 'Requirement', title: 'Child', description: 'd1', action: 'create', existingAdoId: null, sourceHash: 'h1', customerId: null, sourceRef: null, tags: [] },
          ],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },

      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild, discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
    );

    await service.confirm('job-1');

    expect(linkParentChild).toHaveBeenCalledWith(101, 42, undefined);
  });

  it('writes AreaPath, State, and a runtime-resolved Customer ID field on every created item', async () => {
    const createWorkItem = jest.fn().mockResolvedValue({ id: 200 });
    const discoverFields = jest
      .fn()
      .mockResolvedValue(['System.Title', 'System.Description', 'Custom.CustomerRequirementId']);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project',
          dryRunDiff: [
            { localId: 'n0', parentLocalId: null, type: 'Requirement', title: 'T', description: 'D', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: 'CUST-1', sourceRef: null, tags: [] },
          ],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },

      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild: jest.fn(), discoverFields, discoverFieldsDetailed: discoverFieldsDetailedFrom(discoverFields), discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
    );

    await service.confirm('job-1');

    expect(discoverFields).toHaveBeenCalledWith('Requirement', 'Project', undefined);
    expect(createWorkItem).toHaveBeenCalledWith(
      'Requirement',
      {
        'System.Title': 'T',
        'System.Description': written('D'),
        'System.State': 'Proposed',
        'System.AreaPath': 'Project\\Area1',
        'Custom.CustomerRequirementId': 'CUST-1',
      },
      'Project',
      undefined,
    );
  });

  it('never resolves or writes a Customer ID field/tag for Epic or Feature, even when they carry a non-null customerId', async () => {
    // Customer ID is a per-Requirement, document-derived attribute -- Epic/
    // Feature must never trigger the discoverFields round-trip or receive
    // the field/tag, even if (e.g. a stale fixture, a future ingestion bug)
    // entry.customerId is non-null on one of them.
    const createWorkItem = jest.fn().mockImplementation((type: string) => Promise.resolve({ id: type === 'Epic' ? 300 : type === 'Feature' ? 301 : 302 }));
    const discoverFields = jest.fn().mockResolvedValue(['System.Title', 'System.Description', 'Custom.CustomerRequirementId']);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project',
          dryRunDiff: [
            { localId: 'e0', parentLocalId: null, type: 'Epic', title: 'E', description: 'D', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: 'CUST-1', sourceRef: null, tags: [] },
            { localId: 'f0', parentLocalId: 'e0', type: 'Feature', title: 'F', description: 'D', action: 'create', existingAdoId: null, sourceHash: 'h1', customerId: 'CUST-1', sourceRef: null, tags: [] },
            { localId: 'n0', parentLocalId: 'f0', type: 'Requirement', title: 'R', description: 'D', action: 'create', existingAdoId: null, sourceHash: 'h2', customerId: 'CUST-1', sourceRef: null, tags: [] },
          ],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild: jest.fn(), discoverFields, discoverFieldsDetailed: discoverFieldsDetailedFrom(discoverFields), discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
    );

    await service.confirm('job-1');

    // Only ever resolved for Requirement -- one call, not three.
    expect(discoverFields).toHaveBeenCalledTimes(1);
    expect(discoverFields).toHaveBeenCalledWith('Requirement', 'Project', undefined);
    const epicCall = createWorkItem.mock.calls.find((c) => c[0] === 'Epic')!;
    const featureCall = createWorkItem.mock.calls.find((c) => c[0] === 'Feature')!;
    const requirementCall = createWorkItem.mock.calls.find((c) => c[0] === 'Requirement')!;
    expect(epicCall[1]).not.toHaveProperty('Custom.CustomerRequirementId');
    expect(epicCall[1]).not.toHaveProperty('System.Tags');
    expect(featureCall[1]).not.toHaveProperty('Custom.CustomerRequirementId');
    expect(featureCall[1]).not.toHaveProperty('System.Tags');
    expect(requirementCall[1]).toMatchObject({ 'Custom.CustomerRequirementId': 'CUST-1' });
  });

  it('leaves Customer ID unwritten (no field, no System.Tags fallback) when no candidate field is discovered', async () => {
    const createWorkItem = jest.fn().mockResolvedValue({ id: 201 });
    const discoverFields = jest.fn().mockResolvedValue(['System.Title', 'System.Description']);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project',
          dryRunDiff: [
            { localId: 'n0', parentLocalId: null, type: 'Requirement', title: 'T', description: 'D', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: 'CUST-1', sourceRef: null, tags: [] },
          ],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },

      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild: jest.fn(), discoverFields, discoverFieldsDetailed: discoverFieldsDetailedFrom(discoverFields), discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
    );

    await service.confirm('job-1');

    expect(createWorkItem).toHaveBeenCalledWith(
      'Requirement',
      {
        'System.Title': 'T',
        'System.Description': written('D'),
        'System.State': 'Proposed',
        'System.AreaPath': 'Project\\Area1',
      },
      'Project',
      undefined,
    );
    expect(createWorkItem.mock.calls[0][1]).not.toHaveProperty('System.Tags');
  });

  it('uses a configurable Customer ID candidate list instead of the hardcoded default', async () => {
    const createWorkItem = jest.fn().mockResolvedValue({ id: 205 });
    const discoverFields = jest.fn().mockResolvedValue(['Custom.OrgSpecificCustomerRef']);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project',
          dryRunDiff: [
            { localId: 'n0', parentLocalId: null, type: 'Requirement', title: 'T', description: 'D', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: 'CUST-1', sourceRef: null, tags: [] },
          ],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },

      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild: jest.fn(), discoverFields, discoverFieldsDetailed: discoverFieldsDetailedFrom(discoverFields), discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
      8,
      ['Custom.OrgSpecificCustomerRef'],
    );

    await service.confirm('job-1');

    expect(createWorkItem.mock.calls[0][1]['Custom.OrgSpecificCustomerRef']).toBe('CUST-1');
  });

  it('writes a runtime-resolved source traceability field on every created item that has a sourceRef', async () => {
    const createWorkItem = jest.fn().mockResolvedValue({ id: 202 });
    const discoverFields = jest
      .fn()
      .mockResolvedValue(['System.Title', 'System.Description', 'Custom.SourceDocument']);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project',
          dryRunDiff: [
            {
              localId: 'n0', parentLocalId: null, type: 'Requirement', title: 'T', description: 'D',
              action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null,
              sourceRef: { documentPath: '/tmp/doc.docx', startOffset: 10, endOffset: 20, page: null },
              tags: [],
            },
          ],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },

      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild: jest.fn(), discoverFields, discoverFieldsDetailed: discoverFieldsDetailedFrom(discoverFields), discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
    );

    await service.confirm('job-1');

    expect(createWorkItem).toHaveBeenCalledWith(
      'Requirement',
      {
        'System.Title': 'T',
        'System.Description': written('D'),
        'System.State': 'Proposed',
        'System.AreaPath': 'Project\\Area1',
        'Custom.SourceDocument': '/tmp/doc.docx#offset=10-20',
      },
      'Project',
      undefined,
    );
  });

  it('leaves source ref unwritten (no field, no System.Tags fallback) when no candidate source-ref field is discovered', async () => {
    const createWorkItem = jest.fn().mockResolvedValue({ id: 203 });
    const discoverFields = jest.fn().mockResolvedValue(['System.Title', 'System.Description']);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project',
          dryRunDiff: [
            {
              localId: 'n0', parentLocalId: null, type: 'Requirement', title: 'T', description: 'D',
              action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null,
              sourceRef: { documentPath: '/tmp/doc.docx', startOffset: 10, endOffset: 20, page: null },
              tags: [],
            },
          ],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },

      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild: jest.fn(), discoverFields, discoverFieldsDetailed: discoverFieldsDetailedFrom(discoverFields), discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
    );

    await service.confirm('job-1');

    expect(createWorkItem).toHaveBeenCalledWith(
      'Requirement',
      {
        'System.Title': 'T',
        'System.Description': written('D'),
        'System.State': 'Proposed',
        'System.AreaPath': 'Project\\Area1',
      },
      'Project',
      undefined,
    );
    expect(createWorkItem.mock.calls[0][1]).not.toHaveProperty('System.Tags');
  });

  it('formats a sourceRef with a page number as #page=N&offset=start-end', async () => {
    const createWorkItem = jest.fn().mockResolvedValue({ id: 204 });
    const discoverFields = jest.fn().mockResolvedValue(['Custom.SourceDocument']);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project',
          dryRunDiff: [
            {
              localId: 'n0', parentLocalId: null, type: 'Requirement', title: 'T', description: 'D',
              action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null,
              sourceRef: { documentPath: '/tmp/doc.pdf', startOffset: 5, endOffset: 15, page: 3 },
              tags: [],
            },
          ],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },

      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild: jest.fn(), discoverFields, discoverFieldsDetailed: discoverFieldsDetailedFrom(discoverFields), discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
    );

    await service.confirm('job-1');

    expect(createWorkItem.mock.calls[0][1]['Custom.SourceDocument']).toBe('/tmp/doc.pdf#page=3&offset=5-15');
  });

  it('resolves the real RequirementType field and writes the priority-mapped value for a multi-tag Requirement, never System.Tags', async () => {
    const createWorkItem = jest.fn().mockResolvedValue({ id: 205 });
    const discoverFieldsDetailed = jest.fn().mockResolvedValue([
      { referenceName: 'System.Title', allowedValues: [], alwaysRequired: false },
      {
        referenceName: 'Microsoft.VSTS.CMMI.RequirementType',
        allowedValues: ['Business Objective', 'Feature', 'Functional', 'Interface', 'Operational', 'Quality of Service', 'Safety', 'Scenario', 'Security'],
        alwaysRequired: true,
      },
    ]);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project',
          dryRunDiff: [
            {
              localId: 'n0', parentLocalId: null, type: 'Requirement', title: 'T', description: 'D',
              action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null,
              sourceRef: null, tags: ['functional', 'safety'],
            },
          ],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },

      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild: jest.fn(), discoverFieldsDetailed, discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
    );

    await service.confirm('job-1');

    // safety outranks functional in REQUIREMENT_TAG_PRIORITY.
    expect(createWorkItem.mock.calls[0][1]['Microsoft.VSTS.CMMI.RequirementType']).toBe('Safety');
    expect(createWorkItem.mock.calls[0][1]).not.toHaveProperty('System.Tags');
  });

  // What the file states (owner decisions, 2026-11-25): its Requirement Type wins over the model's classification, its tags go to
  // System.Tags, and the review marks are never written.
  const confirmWith = async (entries: Record<string, unknown>[]) => {
    const createWorkItem = jest.fn().mockImplementation(async () => ({ id: 300 + createWorkItem.mock.calls.length }));
    const discoverFieldsDetailed = jest.fn().mockResolvedValue([
      { referenceName: 'System.Title', allowedValues: [], alwaysRequired: false },
      {
        referenceName: 'Microsoft.VSTS.CMMI.RequirementType',
        allowedValues: ['Business Objective', 'Feature', 'Functional', 'Interface', 'Operational', 'Quality of Service', 'Safety', 'Scenario', 'Security'],
        alwaysRequired: true,
      },
    ]);
    const jobUpdate = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project', warnings: [],
          dryRunDiff: entries.map((e, i) => ({
            localId: `n${i}`, parentLocalId: null, type: 'Requirement', title: 'T', description: 'D',
            action: 'create', existingAdoId: null, sourceHash: `h${i}`, customerId: null, sourceRef: null, tags: [], ...e,
          })),
        }),
        update: jobUpdate,
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild: jest.fn(), discoverFieldsDetailed, discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
    );
    await service.confirm('job-1');
    const finalUpdate = jobUpdate.mock.calls.find((call) => call[0].data.status === 'succeeded');
    return { fields: createWorkItem.mock.calls.map((call) => call[1]), warnings: finalUpdate![0].data.warnings };
  };

  it("writes the file's Requirement Type over the model's classification, in the picklist's own spelling", async () => {
    const { fields } = await confirmWith([{ tags: ['functional', 'safety'], requirementType: ' quality  of SERVICE ' }]);
    expect(fields[0]['Microsoft.VSTS.CMMI.RequirementType']).toBe('Quality of Service');
  });

  it("does not write a file Requirement Type the picklist does not have, and says so", async () => {
    const { fields, warnings } = await confirmWith([{ tags: ['safety'], requirementType: 'Regulatory' }]);
    expect(fields[0]).not.toHaveProperty('Microsoft.VSTS.CMMI.RequirementType');
    expect(warnings).toEqual([expect.objectContaining({ kind: 'classification_not_representable', nodeIds: ['n0'] })]);
  });

  it("writes the file's own tags to System.Tags, cleaned, on any type, and never the review marks", async () => {
    const { fields } = await confirmWith([
      { fileTags: [' customer-baseline ', 'Phase 2', 'phase 2', 'a;b,c'], derivedMarks: ['TBD', 'Should'] },
      { type: 'Feature', fileTags: ['customer-baseline'] },
      { derivedMarks: ['No obligation'] },
    ]);
    expect(fields[0]['System.Tags']).toBe('customer-baseline; Phase 2; a b c');
    expect(fields[1]['System.Tags']).toBe('customer-baseline');
    expect(fields[2]).not.toHaveProperty('System.Tags');
    expect(JSON.stringify(fields)).not.toMatch(/TBD|Should|No obligation/);
  });

  it('leaves the RequirementType field at its ADO default and warns when none of a Requirement\'s tags are representable', async () => {
    const createWorkItem = jest.fn().mockResolvedValue({ id: 207 });
    const discoverFieldsDetailed = jest.fn().mockResolvedValue([
      {
        referenceName: 'Microsoft.VSTS.CMMI.RequirementType',
        allowedValues: ['Business Objective', 'Feature', 'Functional', 'Interface', 'Operational', 'Quality of Service', 'Safety', 'Scenario', 'Security'],
        alwaysRequired: true,
      },
    ]);
    const jobUpdate = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project', warnings: [],
          dryRunDiff: [
            {
              localId: 'n0', parentLocalId: null, type: 'Requirement', title: 'T', description: 'D',
              action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null,
              sourceRef: null, tags: ['regulatory'],
            },
          ],
        }),
        update: jobUpdate,
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },

      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild: jest.fn(), discoverFieldsDetailed, discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
    );

    await service.confirm('job-1');

    expect(createWorkItem.mock.calls[0][1]).not.toHaveProperty('Microsoft.VSTS.CMMI.RequirementType');
    expect(createWorkItem.mock.calls[0][1]).not.toHaveProperty('System.Tags');
    const finalUpdateCall = jobUpdate.mock.calls.find((call) => call[0].data.status === 'succeeded');
    const warningsWritten = finalUpdateCall![0].data.warnings;
    expect(warningsWritten).toEqual([
      expect.objectContaining({ kind: 'classification_not_representable', nodeIds: ['n0'] }),
    ]);
  });

  it('warns when a Requirement carries a Customer ID but this project has no matching field (NEW-06)', async () => {
    const createWorkItem = jest.fn().mockResolvedValue({ id: 208 });
    // No candidate Customer ID field name (System.CustomerId / Custom.CustomerId
    // / Custom.CustomerRequirementId / Custom.CustomerID) is present -- same
    // "org exposes none of these" shape as resolveCustomerIdField's own doc
    // comment, forcing it to resolve null.
    const discoverFieldsDetailed = jest.fn().mockResolvedValue([
      { referenceName: 'System.Title', allowedValues: [], alwaysRequired: false },
    ]);
    const jobUpdate = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project', warnings: [],
          dryRunDiff: [
            {
              localId: 'n0', parentLocalId: null, type: 'Requirement', title: 'T', description: 'D',
              action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: 'REQ-AV-014',
              sourceRef: null, tags: [],
            },
          ],
        }),
        update: jobUpdate,
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild: jest.fn(), discoverFieldsDetailed, discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
    );

    await service.confirm('job-1');

    for (const candidate of ['System.CustomerId', 'Custom.CustomerId', 'Custom.CustomerRequirementId', 'Custom.CustomerID']) {
      expect(createWorkItem.mock.calls[0][1]).not.toHaveProperty(candidate);
    }
    const finalUpdateCall = jobUpdate.mock.calls.find((call) => call[0].data.status === 'succeeded');
    const warningsWritten = finalUpdateCall![0].data.warnings;
    expect(warningsWritten).toEqual([
      expect.objectContaining({ kind: 'customer_id_field_not_configured', nodeIds: ['n0'] }),
    ]);
  });

  it('leaves System.Tags off the written item when the node has no tags', async () => {
    const createWorkItem = jest.fn().mockResolvedValue({ id: 206 });
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project',
          dryRunDiff: [
            {
              localId: 'n0', parentLocalId: null, type: 'Requirement', title: 'T', description: 'D',
              action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null,
              sourceRef: null, tags: [],
            },
          ],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },

      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild: jest.fn(), discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
    );

    await service.confirm('job-1');

    expect(createWorkItem.mock.calls[0][1]).not.toHaveProperty('System.Tags');
  });

  it('skips creating a dedup_skip node and does not re-parent its matched existing item', async () => {
    const createWorkItem = jest.fn().mockResolvedValueOnce({ id: 300 }); // only the new child gets created
    const linkParentChild = jest.fn().mockResolvedValue(undefined);
    const upsertDedupEntriesBatch = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project',
          dryRunDiff: [
            // A probable duplicate of an existing ADO item — must be skipped like 'reuse',
            // but its match is NOT a certainty, so it must never be re-parented.
            { localId: 'n0', parentLocalId: null, type: 'Feature', title: 'Parent', description: 'd0', action: 'dedup_skip', existingAdoId: 42, similarity: 0.95, skipApproved: true, sourceHash: 'h0', customerId: null, sourceRef: null, tags: [] },
            { localId: 'n1', parentLocalId: 'n0', type: 'Requirement', title: 'Child', description: 'd1', action: 'create', existingAdoId: null, similarity: null, sourceHash: 'h1', customerId: null, sourceRef: null, tags: [] },
          ],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },

      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild, discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch } as any,
      'redis://unused',
    );

    const result = await service.confirm('job-1');

    expect(result).toEqual({ status: 'succeeded', createdCount: 1 });
    expect(createWorkItem).toHaveBeenCalledTimes(1); // n0 (dedup_skip) never creates
    // n1 (a real 'create' node) links UP to n0's matched real ADO id fine —
    // only n0 acting as a CHILD of something else would be suppressed, and
    // n0 has no parent here so that guard isn't exercised by this case.
    expect(linkParentChild).toHaveBeenCalledWith(300, 42, undefined);
  });

  it('refuses to write while a proposed duplicate skip is not approved, before anything is created', async () => {
    const createWorkItem = jest.fn().mockResolvedValueOnce({ id: 300 });
    const linkParentChild = jest.fn().mockResolvedValue(undefined);
    const upsertDedupEntriesBatch = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project',
          dryRunDiff: [
            // A similarity match the reviewer has not approved: the write is refused before the job is claimed or anything created.
            { localId: 'n0', parentLocalId: null, type: 'Feature', title: 'Parent', description: 'd0', action: 'dedup_skip', existingAdoId: 42, similarity: 0.95, sourceHash: 'h0', customerId: null, sourceRef: null, tags: [] },
            { localId: 'n1', parentLocalId: 'n0', type: 'Requirement', title: 'Child', description: 'd1', action: 'create', existingAdoId: null, similarity: null, sourceHash: 'h1', customerId: null, sourceRef: null, tags: [] },
          ],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },

      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild, discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch } as any,
      'redis://unused',
    );

    await expect(service.confirm('job-1')).rejects.toMatchObject({ response: expect.objectContaining({ code: 'fix_before_writing', blockers: [{ kind: 'duplicate_skip_unapproved', remaining: 1 }] }) });

    expect(createWorkItem).not.toHaveBeenCalled();
  });

  it('does not re-parent an existing item matched by dedup_skip when IT is the child', async () => {
    const createWorkItem = jest.fn().mockResolvedValueOnce({ id: 100 }).mockResolvedValueOnce({ id: 101 });
    const linkParentChild = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project',
          dryRunDiff: [
            { localId: 'n0', parentLocalId: null, type: 'Feature', title: 'Parent', description: 'd0', action: 'create', existingAdoId: null, similarity: null, sourceHash: 'h0', customerId: null, sourceRef: null, tags: [] },
            // A probable duplicate that would otherwise be re-parented under the new n0 —
            // must NOT happen, since its match is a similarity guess, not a certainty.
            { localId: 'n1', parentLocalId: 'n0', type: 'Requirement', title: 'Child', description: 'd1', action: 'dedup_skip', existingAdoId: 42, similarity: 0.95, skipApproved: true, sourceHash: 'h1', customerId: null, sourceRef: null, tags: [] },
            // A new sibling, so the Feature has something to hold and is created.
            { localId: 'n2', parentLocalId: 'n0', type: 'Requirement', title: 'New', description: 'd2', action: 'create', existingAdoId: null, similarity: null, sourceHash: 'h2', customerId: null, sourceRef: null, tags: [] },
          ],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },

      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild, discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
    );

    await service.confirm('job-1');

    // Only the new sibling is linked; the existing item keeps its own parent.
    expect(linkParentChild).toHaveBeenCalledTimes(1);
    expect(linkParentChild.mock.calls[0]).not.toContain(42);
  });

  it('does not re-link a reuse-matched item that IS the child -- it already has a Parent relation from its original creation', async () => {
    // Regression: confirmed live (TF401349 from real ADO) -- a 'reuse'
    // (exact-hash, certain) match is an item that already exists in ADO
    // from a prior job, with its own already-established Parent relation.
    // Re-adding that same relation on a later confirm (e.g. resubmitting
    // the same document) violates ADO's one-Parent-per-item rule and 400s
    // with a generic, non-obvious error. Same suppression as dedup_skip's
    // child case, for a different (certain, not probabilistic) reason.
    const createWorkItem = jest.fn().mockResolvedValueOnce({ id: 100 }).mockResolvedValueOnce({ id: 101 });
    const linkParentChild = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project',
          dryRunDiff: [
            { localId: 'n0', parentLocalId: null, type: 'Feature', title: 'Parent', description: 'd0', action: 'create', existingAdoId: null, similarity: null, sourceHash: 'h0', customerId: null, sourceRef: null, tags: [] },
            // An exact-hash match to an item already created (and already
            // parented) in a prior job -- must NOT be re-linked here.
            { localId: 'n1', parentLocalId: 'n0', type: 'Requirement', title: 'Child', description: 'd1', action: 'reuse', existingAdoId: 42, similarity: null, sourceHash: 'h1', customerId: null, sourceRef: null, tags: [] },
            // A new sibling, so the Feature has something to hold and is created.
            { localId: 'n2', parentLocalId: 'n0', type: 'Requirement', title: 'New', description: 'd2', action: 'create', existingAdoId: null, similarity: null, sourceHash: 'h2', customerId: null, sourceRef: null, tags: [] },
          ],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },

      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild, discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
    );

    await service.confirm('job-1');

    // Only the new sibling is linked; the existing item keeps its own parent.
    expect(linkParentChild).toHaveBeenCalledTimes(1);
    expect(linkParentChild.mock.calls[0]).not.toContain(42);
  });

  // Investigation finding (the actual gap this test closes): every other
  // reuse/dedup_skip fixture in this suite happens to already sit under
  // its "original" parentLocalId, which never actually exercises whether
  // the suppression is keyed on `action` (correct) or would accidentally
  // still hold if it silently depended on parentLocalId being unchanged.
  // A reviewer using DiffTree.tsx's drag-and-drop (DESIGN.md §11.5) can
  // reparent a reuse entry to a BRAND NEW parent it never had before this
  // job even ran -- moveDiffEntry allows this (it has no CreatedItemMapping
  // row, see JobsService.moveDiffEntry's own tests), and the diff persists
  // with the new parentLocalId. This proves confirm()'s toLink filter still
  // suppresses linkParentChild for that entry regardless -- the real
  // regression this whole investigation was about.
  it('does not link a reuse-matched item to its NEW parent after a reviewer reparents it in the review tree', async () => {
    const createWorkItem = jest.fn()
      .mockResolvedValueOnce({ id: 100 }) // n0, the original parent
      .mockResolvedValueOnce({ id: 101 }); // n2, the NEW parent the reviewer dragged n1 under
    const linkParentChild = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project',
          dryRunDiff: [
            { localId: 'n0', parentLocalId: null, type: 'Feature', title: 'Original Parent', description: 'd0', action: 'create', existingAdoId: null, similarity: null, sourceHash: 'h0', customerId: null, sourceRef: null, tags: [] },
            { localId: 'n2', parentLocalId: null, type: 'Feature', title: 'New Parent', description: 'd2', action: 'create', existingAdoId: null, similarity: null, sourceHash: 'h2', customerId: null, sourceRef: null, tags: [] },
            // Reparented via moveDiffEntry from n0 to n2 (simulated here by
            // the fixture's own parentLocalId, matching what the frontend's
            // drag-and-drop persists) -- an exact-hash match to an item
            // that already has its own real Parent relation in ADO from
            // whenever it was originally created, unrelated to n2.
            { localId: 'n1', parentLocalId: 'n2', type: 'Requirement', title: 'Child', description: 'd1', action: 'reuse', existingAdoId: 42, similarity: null, sourceHash: 'h1', customerId: null, sourceRef: null, tags: [] },
          ],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },

      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild, discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
    );

    await service.confirm('job-1');

    // n1 (reuse) is never linked to n2, its new displayed parent -- ADO
    // still thinks n1's parent is whatever it always was, and that's
    // correct: this job never touches it. Only a real create-to-create
    // link (n0/n2 have no parentLocalId here, so none applies) would fire.
    expect(linkParentChild).not.toHaveBeenCalled();
  });

  it('batches a dedup upsert for every newly-created item, but not for reused/dedup_skip ones', async () => {
    // Regression: confirm() previously called upsertDedupEntry once per
    // newly-created node inline in the loop (one embed() round-trip each);
    // now collects all of them and calls upsertDedupEntriesBatch ONCE.
    const createWorkItem = jest.fn()
      .mockResolvedValueOnce({ id: 500 })
      .mockResolvedValueOnce({ id: 501 });
    const upsertDedupEntriesBatch = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project',
          dryRunDiff: [
            { localId: 'n0', parentLocalId: null, type: 'Requirement', title: 'T', description: 'D', action: 'create', existingAdoId: null, similarity: null, sourceHash: 'h0', customerId: null, sourceRef: null, tags: [] },
            { localId: 'n1', parentLocalId: null, type: 'Requirement', title: 'T2', description: 'D2', action: 'create', existingAdoId: null, similarity: null, sourceHash: 'h1', customerId: null, sourceRef: null, tags: [] },
          ],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },

      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild: jest.fn(), discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch } as any,
      'redis://unused',
    );

    await service.confirm('job-1');

    expect(upsertDedupEntriesBatch).toHaveBeenCalledTimes(1);
    expect(upsertDedupEntriesBatch).toHaveBeenCalledWith(
      [
        { itemId: '500', text: 'D', title: 'T', areaPath: 'Project\\Area1', typeCategory: 'Requirement' },
        { itemId: '501', text: 'D2', title: 'T2', areaPath: 'Project\\Area1', typeCategory: 'Requirement' },
      ],
      undefined,
    );
  });

  it("forwards job.userId to upsertDedupEntriesBatch, so ingestion's /dedup/upsert-batch embed() call resolves the submitting user's own Open WebUI connection", async () => {
    const createWorkItem = jest.fn().mockResolvedValueOnce({ id: 500 });
    const upsertDedupEntriesBatch = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project', userId: 'user-1',
          dryRunDiff: [
            { localId: 'n0', parentLocalId: null, type: 'Requirement', title: 'T', description: 'D', action: 'create', existingAdoId: null, similarity: null, sourceHash: 'h0', customerId: null, sourceRef: null, tags: [] },
          ],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild: jest.fn(), discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch } as any,
      'redis://unused',
    );

    await service.confirm('job-1');

    expect(upsertDedupEntriesBatch).toHaveBeenCalledWith(
      [{ itemId: '500', text: 'D', title: 'T', areaPath: 'Project\\Area1', typeCategory: 'Requirement' }],
      'user-1',
    );
  });

  it('writes a configured initial state instead of the hardcoded "Proposed" default', async () => {
    // Regression: System.State was previously hardcoded literal 'Proposed'
    // in the create-fields object -- an on-prem custom process template
    // without that exact state would fail every create. System.State is now
    // sourced from job.state (the caller's explicit state, or '' for "Default"),
    // so this fixture sets job.state directly to prove confirm() honors a
    // non-default value. The state is also checked against the type's own
    // workflow (see 'start state per type' below); this client has no
    // readStates, so the check cannot be made and the chosen state is sent.
    const createWorkItem = jest.fn().mockResolvedValue({ id: 300 });
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'New', areaPath: 'Project\\Area1', adoProject: 'Project',
          dryRunDiff: [
            { localId: 'n0', parentLocalId: null, type: 'Requirement', title: 'T', description: 'D', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null, sourceRef: null, tags: [] },
          ],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },

      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild: jest.fn(), discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
    );

    await service.confirm('job-1');

    expect(createWorkItem).toHaveBeenCalledWith(
      'Requirement',
      expect.objectContaining({ 'System.State': 'New' }),
      'Project',
      undefined,
    );
  });

  it('does not fail confirm() when the dedup upsert itself fails (best-effort, not a required write)', async () => {
    const createWorkItem = jest.fn().mockResolvedValue({ id: 501 });
    const upsertDedupEntriesBatch = jest.fn().mockRejectedValue(new Error('ingestion unreachable'));
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project',
          dryRunDiff: [
            { localId: 'n0', parentLocalId: null, type: 'Requirement', title: 'T', description: 'D', action: 'create', existingAdoId: null, similarity: null, sourceHash: 'h0', customerId: null, sourceRef: null, tags: [] },
          ],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },

      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild: jest.fn(), discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch } as any,
      'redis://unused',
    );

    (service as any).jobWrite.dedupUpsertRetryDelaysMs = [0, 0];

    const result = await service.confirm('job-1');

    expect(result).toEqual({ status: 'succeeded', createdCount: 1 });
    // Tried 3 times (the first, then two retries) before giving up.
    expect(upsertDedupEntriesBatch).toHaveBeenCalledTimes(3);
    // ...but the failure is visible on the job's audit trail, not only in a console line.
    const messages = prisma.auditEntry.create.mock.calls.map((call: any[]) => call[0].data.message as string);
    expect(messages.some((m) => m.includes('Dedup index may be only partly updated for 1 newly-created item(s)') && m.includes('ingestion unreachable'))).toBe(true);
  });

  it('retries the dedup upsert after a transient failure, and leaves no warning when the retry works', async () => {
    const createWorkItem = jest.fn().mockResolvedValue({ id: 501 });
    const upsertDedupEntriesBatch = jest.fn().mockRejectedValueOnce(new Error('embedding service is unreachable')).mockResolvedValue(undefined);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project',
          dryRunDiff: [
            { localId: 'n0', parentLocalId: null, type: 'Requirement', title: 'T', description: 'D', action: 'create', existingAdoId: null, similarity: null, sourceHash: 'h0', customerId: null, sourceRef: null, tags: [] },
          ],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild: jest.fn(), discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch } as any,
      'redis://unused',
    );
    (service as any).jobWrite.dedupUpsertRetryDelaysMs = [0, 0];
    jest.spyOn(console, 'error').mockImplementation(() => undefined);

    const result = await service.confirm('job-1');

    expect(result).toEqual({ status: 'succeeded', createdCount: 1 });
    expect(upsertDedupEntriesBatch).toHaveBeenCalledTimes(2);
    const messages = prisma.auditEntry.create.mock.calls.map((call: any[]) => call[0].data.message as string);
    expect(messages.some((m) => m.includes('Dedup index may be only partly updated'))).toBe(false);
  });

  // BE-016 follow-up: an item ADO created for an interrupted Write but never recorded is kept on the retry, not created a second time.
  describe('retry after an interrupted write', () => {
    const entry = (localId: string, title: string) => ({
      localId, parentLocalId: null, type: 'Requirement', title, description: 'D', action: 'create', existingAdoId: null, similarity: null, sourceHash: `h-${localId}`, customerId: null, sourceRef: null, tags: [],
    });
    const orphan = (id: number, title: string, createdDate = '2026-12-22T06:30:00Z') => ({
      id, type: 'Requirement', parentId: null,
      fields: { 'System.Title': title, 'System.WorkItemType': 'Requirement', 'System.AreaPath': 'Project\\Area1', 'System.CreatedDate': createdDate },
    });
    const build = (opts: { interrupted: boolean; found: Record<string, number[]>; items: ReturnType<typeof orphan>[]; searchFails?: boolean }) => {
      const createWorkItem = jest.fn().mockResolvedValue({ id: 901 });
      const prisma = {
        job: {
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
          findUnique: jest.fn().mockResolvedValue({
            id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project',
            dryRunDiff: [entry('n0', 'T0'), entry('n1', 'T1')],
          }),
          update: jest.fn().mockResolvedValue(undefined),
        },
        auditEntry: { create: jest.fn().mockResolvedValue(undefined), count: jest.fn().mockResolvedValue(opts.interrupted ? 1 : 0) },
        jobEvent: { findFirst: jest.fn().mockResolvedValue({ createdAt: new Date('2026-12-22T06:00:00Z') }) },
        createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
      };
      const searchWorkItems = opts.searchFails
        ? jest.fn().mockRejectedValue(new Error('search down'))
        : jest.fn().mockImplementation(async (q: { titleEquals: string }) => opts.found[q.titleEquals] ?? []);
      const service = new JobsService(
        prisma as any,
        {
          createWorkItem, linkParentChild: jest.fn(), searchWorkItems,
          getWorkItemsBatch: jest.fn().mockImplementation(async (ids: number[]) => opts.items.filter((i) => ids.includes(i.id))),
          discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }),
        } as any,
        { record: jest.fn().mockResolvedValue(undefined) } as any,
        { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
        'redis://unused',
      );
      return { service, prisma, createWorkItem, searchWorkItems };
    };
    const messages = (prisma: { auditEntry: { create: jest.Mock } }) => prisma.auditEntry.create.mock.calls.map((call: any[]) => call[0].data.message as string);

    it('keeps an item the interrupted write created but never recorded, and creates only the other one', async () => {
      const { service, prisma, createWorkItem } = build({ interrupted: true, found: { T0: [700] }, items: [orphan(700, 'T0')] });

      const result = await service.confirm('job-1');

      // The kept item counts as written earlier (like one resumed from a previous attempt), not as created by this retry.
      expect(result).toEqual({ status: 'succeeded', createdCount: 1 });
      expect(createWorkItem).toHaveBeenCalledTimes(1);
      expect(createWorkItem.mock.calls[0][1]).toEqual(expect.objectContaining({ 'System.Title': 'T1' }));
      expect(prisma.createdItemMapping.upsert).toHaveBeenCalledWith(expect.objectContaining({ create: { jobId: 'job-1', localId: 'n0', adoWorkItemId: 700 } }));
      expect(messages(prisma).some((m) => m.includes('1 item created by the interrupted write was found and kept, not created again'))).toBe(true);
    });

    it('does not look for orphans on a first write', async () => {
      const { service, createWorkItem, searchWorkItems } = build({ interrupted: false, found: { T0: [700] }, items: [orphan(700, 'T0')] });
      await service.confirm('job-1');
      expect(searchWorkItems).not.toHaveBeenCalled();
      expect(createWorkItem).toHaveBeenCalledTimes(2);
    });

    it('does not keep an item created before the write started', async () => {
      const { service, createWorkItem } = build({ interrupted: true, found: { T0: [700] }, items: [orphan(700, 'T0', '2026-12-01T06:30:00Z')] });
      await service.confirm('job-1');
      expect(createWorkItem).toHaveBeenCalledTimes(2);
    });

    it('creates everything as before, and says so, when the search fails', async () => {
      jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      const { service, prisma, createWorkItem } = build({ interrupted: true, found: {}, items: [], searchFails: true });
      const result = await service.confirm('job-1');
      expect(result.status).toBe('succeeded');
      expect(createWorkItem).toHaveBeenCalledTimes(2);
      expect(messages(prisma).some((m) => m.includes('could not check for items the interrupted write had already created'))).toBe(true);
    });
  });

  it('reverts to diff_ready (not stuck in writing) when createWorkItem fails before anything was created', async () => {
    // Regression: confirm() previously set status='writing' with no
    // try/catch -- a mid-write failure left the job stuck there forever,
    // since confirm()'s own guard requires status==='diff_ready'. Found live
    // against a real ADO org: the first createWorkItem call failed (bad
    // api-version resolution) and the job could never be retried again.
    const createWorkItem = jest.fn().mockRejectedValue(new Error('ADO connectionData validation failed: 401'));
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project',
          dryRunDiff: [
            { localId: 'n0', parentLocalId: null, type: 'Requirement', title: 'T', description: 'D', action: 'create', existingAdoId: null, similarity: null, sourceHash: 'h0', customerId: null, sourceRef: null, tags: [] },
          ],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },

      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild: jest.fn(), discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch: jest.fn() } as any,
      'redis://unused',
    );

    await expect(service.confirm('job-1')).rejects.toThrow('ADO connectionData validation failed: 401');

    expect(prisma.job.update).toHaveBeenCalledWith({ where: { id: 'job-1' }, data: { status: 'diff_ready' } });
    expect(prisma.auditEntry.create).toHaveBeenCalledWith({
      data: { jobId: 'job-1', message: 'Confirm failed (safe to retry): ADO connectionData validation failed: 401' },
    });
  });

  it('reverts to diff_ready (not failed) even when the write fails after some items were already created, now that P4b resume state exists', async () => {
    // P4b built: CreatedItemMapping durably records the first item's create
    // before the second one fails, so a retry will skip re-creating it (see
    // the 'JobsService.confirm resume (P4b)' describe block below for the
    // dedicated resume-behavior tests) -- reverting to diff_ready is now
    // always safe, not just when createdCount was 0.
    const createWorkItem = jest.fn()
      .mockResolvedValueOnce({ id: 100 })
      .mockRejectedValueOnce(new Error('ADO unreachable'));
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project',
          dryRunDiff: [
            { localId: 'n0', parentLocalId: null, type: 'Feature', title: 'A', description: 'dA', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null, sourceRef: null, tags: [] },
            { localId: 'n1', parentLocalId: null, type: 'Feature', title: 'B', description: 'dB', action: 'create', existingAdoId: null, sourceHash: 'h1', customerId: null, sourceRef: null, tags: [] },
          ],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },

      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild: jest.fn(), discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn().mockResolvedValue(undefined) } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
    );

    await expect(service.confirm('job-1')).rejects.toThrow('ADO unreachable');

    expect(prisma.job.update).toHaveBeenCalledWith({ where: { id: 'job-1' }, data: { status: 'diff_ready' } });
  });
});

describe('JobsService.confirm post-claim mapping re-check', () => {
  const diff = [
    { localId: 'n0', parentLocalId: null, type: 'Feature', title: 'A', description: 'dA', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null, sourceRef: null, tags: [] },
    { localId: 'n1', parentLocalId: null, type: 'Feature', title: 'B', description: 'dB', action: 'create', existingAdoId: null, sourceHash: 'h1', customerId: null, sourceRef: null, tags: [] },
  ];
  const build = (findMany: jest.Mock) => {
    const createWorkItem = jest.fn().mockResolvedValue({ id: 100 });
    const publish = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project', dryRunDiff: diff,
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
      jobFigureFile: { findMany: jest.fn().mockResolvedValue([]) },
      createdItemMapping: { findMany, upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild: jest.fn(), discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn().mockResolvedValue(undefined) } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused', undefined, undefined, undefined,
      { publish, publishNarration: jest.fn().mockResolvedValue(undefined) } as any,
    );
    return { service, prisma, createWorkItem, publish };
  };
  const revert = { where: { id: 'job-1', status: 'writing' }, data: { status: 'diff_ready' } };

  it('confirm 409s and returns the job to diff_ready when mappings changed between validation and claim', async () => {
    const findMany = jest.fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ localId: 'n0', adoWorkItemId: 100, linked: false }]);
    const { service, prisma, createWorkItem, publish } = build(findMany);

    await expect(service.confirm('job-1')).rejects.toThrow(ConflictException);

    expect(prisma.job.updateMany).toHaveBeenCalledWith(revert);
    expect(createWorkItem).not.toHaveBeenCalled();
    expect(prisma.auditEntry.create).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalledWith('job-1', 'writing');
  });

  it('confirm proceeds when the post-claim mapping read equals the validated snapshot', async () => {
    const rows = [{ localId: 'n0', adoWorkItemId: 100, linked: true }];
    const findMany = jest.fn().mockResolvedValue(rows);
    const { service, prisma, createWorkItem } = build(findMany);

    const result = await service.confirm('job-1');

    expect(result.status).toBe('succeeded');
    expect(createWorkItem).toHaveBeenCalledTimes(1);
    expect(prisma.job.updateMany).not.toHaveBeenCalledWith(revert);
  });

  it('confirm reverts to diff_ready when the post-claim mapping read throws', async () => {
    const findMany = jest.fn().mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('db blip'));
    const { service, prisma, createWorkItem } = build(findMany);

    await expect(service.confirm('job-1')).rejects.toThrow('db blip');

    expect(prisma.job.updateMany).toHaveBeenCalledWith(revert);
    expect(createWorkItem).not.toHaveBeenCalled();
  });

  it('confirm returns the job to diff_ready when publishing the writing event throws', async () => {
    const { service, prisma, createWorkItem, publish } = build(jest.fn().mockResolvedValue([]));
    publish.mockImplementation(async (_id: string, status: string) => {
      if (status === 'writing') throw new Error('redis down');
    });

    await expect(service.confirm('job-1')).rejects.toThrow('redis down');

    expect(prisma.job.updateMany).toHaveBeenCalledWith(revert);
    expect(createWorkItem).not.toHaveBeenCalled();
    expect(prisma.auditEntry.create).not.toHaveBeenCalled();
  });

  it('confirm returns the job to diff_ready when the job cannot be re-read after the claim', async () => {
    const { service, prisma, createWorkItem } = build(jest.fn().mockResolvedValue([]));
    const first = await prisma.job.findUnique();
    prisma.job.findUnique.mockReset();
    prisma.job.findUnique.mockResolvedValueOnce(first).mockResolvedValueOnce(null);

    await expect(service.confirm('job-1')).rejects.toThrow();

    expect(prisma.job.updateMany).toHaveBeenCalledWith(revert);
    expect(createWorkItem).not.toHaveBeenCalled();
    expect(prisma.auditEntry.create).not.toHaveBeenCalled();
  });
});

describe('JobsService.confirm resume (P4b)', () => {
  it('writes a CreatedItemMapping row immediately after each successful create', async () => {
    const createWorkItem = jest.fn().mockResolvedValue({ id: 100 });
    const upsert = jest.fn().mockResolvedValue(undefined);
    const prisma = makeConfirmPrismaMock(
      {
        id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project',
        dryRunDiff: [
          { localId: 'n0', parentLocalId: null, type: 'Requirement', title: 'T', description: 'D', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null, sourceRef: null, tags: [] },
        ],
      },
      { createdItemMapping: { upsert } },
    );
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild: jest.fn(), discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn().mockResolvedValue(undefined) } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
    );

    await service.confirm('job-1');

    expect(upsert).toHaveBeenCalledWith({
      where: { jobId_localId: { jobId: 'job-1', localId: 'n0' } },
      create: { jobId: 'job-1', localId: 'n0', adoWorkItemId: 100 },
      update: { adoWorkItemId: 100 },
    });
  });

  it('skips re-creating a localId that already has a CreatedItemMapping row from a prior attempt', async () => {
    const createWorkItem = jest.fn().mockResolvedValue({ id: 999 });
    const prisma = makeConfirmPrismaMock(
      {
        id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project',
        dryRunDiff: [
          { localId: 'n0', parentLocalId: null, type: 'Feature', title: 'A', description: 'dA', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null, sourceRef: null, tags: [] },
          { localId: 'n1', parentLocalId: 'n0', type: 'Requirement', title: 'B', description: 'dB', action: 'create', existingAdoId: null, sourceHash: 'h1', customerId: null, sourceRef: null, tags: [] },
        ],
      },
      { createdItemMapping: { findMany: jest.fn().mockResolvedValue([{ localId: 'n0', adoWorkItemId: 100, linked: false }]) } },
    );
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild: jest.fn(), discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn().mockResolvedValue(undefined) } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
    );

    const result = await service.confirm('job-1');

    // Only 'n1' gets created this call -- 'n0' was resumed from the prior
    // attempt's mapping, not re-created.
    expect(createWorkItem).toHaveBeenCalledTimes(1);
    expect(createWorkItem).toHaveBeenCalledWith('Requirement', expect.objectContaining({ 'System.Title': 'B' }), 'Project', undefined);
    expect(result).toEqual({ status: 'succeeded', createdCount: 1 });
  });

  it('links a resumed parent to a newly-created child using the resumed ADO id', async () => {
    const createWorkItem = jest.fn().mockResolvedValue({ id: 200 });
    const linkParentChild = jest.fn().mockResolvedValue(undefined);
    const prisma = makeConfirmPrismaMock(
      {
        id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project',
        dryRunDiff: [
          { localId: 'n0', parentLocalId: null, type: 'Feature', title: 'A', description: 'dA', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null, sourceRef: null, tags: [] },
          { localId: 'n1', parentLocalId: 'n0', type: 'Requirement', title: 'B', description: 'dB', action: 'create', existingAdoId: null, sourceHash: 'h1', customerId: null, sourceRef: null, tags: [] },
        ],
      },
      { createdItemMapping: { findMany: jest.fn().mockResolvedValue([{ localId: 'n0', adoWorkItemId: 500, linked: false }]) } },
    );
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild, discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn().mockResolvedValue(undefined) } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
    );

    await service.confirm('job-1');

    expect(linkParentChild).toHaveBeenCalledWith(200, 500, undefined);
  });

  it('does not re-link a localId already marked linked=true from a prior attempt', async () => {
    const createWorkItem = jest.fn();
    const linkParentChild = jest.fn().mockResolvedValue(undefined);
    const prisma = makeConfirmPrismaMock(
      {
        id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project',
        dryRunDiff: [
          { localId: 'n0', parentLocalId: null, type: 'Feature', title: 'A', description: 'dA', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null, sourceRef: null, tags: [] },
          { localId: 'n1', parentLocalId: 'n0', type: 'Requirement', title: 'B', description: 'dB', action: 'create', existingAdoId: null, sourceHash: 'h1', customerId: null, sourceRef: null, tags: [] },
        ],
      },
      {
        createdItemMapping: {
          findMany: jest.fn().mockResolvedValue([
            { localId: 'n0', adoWorkItemId: 500, linked: true },
            { localId: 'n1', adoWorkItemId: 600, linked: true },
          ]),
        },
      },
    );
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild, discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn().mockResolvedValue(undefined) } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
    );

    const result = await service.confirm('job-1');

    expect(createWorkItem).not.toHaveBeenCalled();
    expect(linkParentChild).not.toHaveBeenCalled();
    expect(result).toEqual({ status: 'succeeded', createdCount: 0 });
  });

  it('marks a CreatedItemMapping row linked=true immediately after a successful link', async () => {
    const createWorkItem = jest.fn()
      .mockResolvedValueOnce({ id: 100 }) // parent
      .mockResolvedValueOnce({ id: 101 }); // child
    const update = jest.fn().mockResolvedValue(undefined);
    const prisma = makeConfirmPrismaMock(
      {
        id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project',
        dryRunDiff: [
          { localId: 'n0', parentLocalId: null, type: 'Feature', title: 'Parent', description: 'd0', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null, sourceRef: null, tags: [] },
          { localId: 'n1', parentLocalId: 'n0', type: 'Requirement', title: 'Child', description: 'd1', action: 'create', existingAdoId: null, sourceHash: 'h1', customerId: null, sourceRef: null, tags: [] },
        ],
      },
      { createdItemMapping: { update } },
    );
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild: jest.fn().mockResolvedValue(undefined), discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn().mockResolvedValue(undefined) } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
    );

    await service.confirm('job-1');

    expect(update).toHaveBeenCalledWith({
      where: { jobId_localId: { jobId: 'job-1', localId: 'n1' } },
      data: { linked: true },
    });
  });
});

describe('JobsService.confirm — row deselect', () => {
  it('only creates entries whose localId is in selectedLocalIds, when provided', async () => {
    const createWorkItem = jest.fn().mockResolvedValue({ id: 500 });
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project',
          dryRunDiff: [
            { localId: 'n0', parentLocalId: null, type: 'Requirement', title: 'A', description: 'dA', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null, sourceRef: null, tags: [] },
            { localId: 'n1', parentLocalId: null, type: 'Requirement', title: 'B', description: 'dB', action: 'create', existingAdoId: null, sourceHash: 'h1', customerId: null, sourceRef: null, tags: [] },
          ],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },

      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild: jest.fn(), discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
    );

    const result = await service.confirm('job-1', undefined, ['n0']);

    expect(result).toEqual({ status: 'succeeded', createdCount: 1 });
    expect(createWorkItem).toHaveBeenCalledTimes(1);
    expect(createWorkItem).toHaveBeenCalledWith('Requirement', expect.objectContaining({ 'System.Title': 'A' }), 'Project', undefined);
  });

  it('rejects a selection that keeps a child but deselects its new parent, writing and linking nothing', async () => {
    const createWorkItem = jest.fn().mockResolvedValue({ id: 501 });
    const linkParentChild = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project',
          dryRunDiff: [
            { localId: 'n0', parentLocalId: null, type: 'Feature', title: 'Parent', description: 'd0', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null, sourceRef: null, tags: [] },
            { localId: 'n1', parentLocalId: 'n0', type: 'Requirement', title: 'Child', description: 'd1', action: 'create', existingAdoId: null, sourceHash: 'h1', customerId: null, sourceRef: null, tags: [] },
          ],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },

      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild, discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
    );

    await expect(service.confirm('job-1', undefined, ['n1'])).rejects.toBeInstanceOf(BadRequestException);

    expect(createWorkItem).not.toHaveBeenCalled();
    expect(linkParentChild).not.toHaveBeenCalled();
    expect(prisma.job.updateMany).not.toHaveBeenCalled();
  });

  it('selects every create entry when selectedLocalIds is omitted (backward-compatible default)', async () => {
    const createWorkItem = jest.fn().mockResolvedValue({ id: 502 });
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project',
          dryRunDiff: [
            { localId: 'n0', parentLocalId: null, type: 'Requirement', title: 'A', description: 'dA', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null, sourceRef: null, tags: [] },
            { localId: 'n1', parentLocalId: null, type: 'Requirement', title: 'B', description: 'dB', action: 'create', existingAdoId: null, sourceHash: 'h1', customerId: null, sourceRef: null, tags: [] },
          ],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },

      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild: jest.fn(), discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
    );

    const result = await service.confirm('job-1');

    expect(result).toEqual({ status: 'succeeded', createdCount: 2 });
  });
});

describe('JobsService.reject', () => {
  it('rejects a diff_ready job and records an audit entry', async () => {
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready' }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },

      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');

    const result = await service.reject('job-1');

    expect(result).toEqual({ status: 'rejected' });
    expect(prisma.job.updateMany).toHaveBeenCalledWith({ where: { id: 'job-1', status: 'diff_ready' }, data: { status: 'rejected' } });
    expect(prisma.auditEntry.create).toHaveBeenCalledWith({
      data: { jobId: 'job-1', message: 'Job rejected: no work items written' },
    });
  });

  it('throws when the job is not in a rejectable state', async () => {
    const prisma = {
      job: { findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'succeeded' }), update: jest.fn() },
      auditEntry: { create: jest.fn() },

      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');

    await expect(service.reject('job-1')).rejects.toThrow('cannot be rejected');
  });

  it('throws for an unknown job id', async () => {
    const prisma = { job: { findUnique: jest.fn().mockResolvedValue(null), update: jest.fn() }, auditEntry: { create: jest.fn() } };
    const service = new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');

    await expect(service.reject('unknown')).rejects.toThrow(ConflictException);
  });
});

describe('JobsService.getDebugCaptures', () => {
  it('returns whatever the ingestion client returns', async () => {
    const ingestionClient = {
      getDebugCaptures: jest.fn().mockResolvedValue([{ kind: 'infer_trace_links', identifier: 'document', content: 'raw content' }]),
    };
    const service = new JobsService({} as any, {} as any, { record: jest.fn() } as any, ingestionClient as any, 'redis://unused');

    const result = await service.getDebugCaptures('job-1');

    expect(ingestionClient.getDebugCaptures).toHaveBeenCalledWith('job-1');
    expect(result).toEqual([{ kind: 'infer_trace_links', identifier: 'document', content: 'raw content' }]);
  });

  it('returns an empty array when the ingestion client is unreachable, rather than failing the Audit tab', async () => {
    const ingestionClient = { getDebugCaptures: jest.fn().mockRejectedValue(new Error('connection refused')) };
    const service = new JobsService({} as any, {} as any, { record: jest.fn() } as any, ingestionClient as any, 'redis://unused');

    const result = await service.getDebugCaptures('job-1');

    expect(result).toEqual([]);
  });
});

describe('JobsService.getDedupSkips', () => {
  it('returns the durable dedup-skip audit rows for a job, ordered oldest-first', async () => {
    const rows = [
      { id: 'a1', localId: 'n1', similarity: 0.95, existingAdoId: 42, createdAt: new Date('2026-01-01') },
      { id: 'a2', localId: 'n2', similarity: 0.91, existingAdoId: 43, createdAt: new Date('2026-01-02') },
    ];
    const findMany = jest.fn().mockResolvedValue(rows);
    const prisma = { dedupSkipAudit: { findMany } };
    const service = new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');

    const result = await service.getDedupSkips('job-1');

    expect(result).toEqual(rows);
    expect(findMany).toHaveBeenCalledWith({ where: { jobId: 'job-1' }, orderBy: { createdAt: 'asc' } });
  });
});

describe('JobsService.getSummary', () => {
  function makeService(job: unknown): JobsService {
    const prisma = { job: { findUnique: jest.fn().mockResolvedValue(job) }, auditEntry: { create: jest.fn() } };
    return new JobsService(
      prisma as any,
      {} as any,
      {} as any,
      {} as any,
      'redis://unused',
    );
  }

  it('aggregates create/reuse/dedup_skip counts and warnings from the stored job (legacy string[] jobs)', async () => {
    const service = makeService({
      id: 'job-1',
      dryRunDiff: [
        { action: 'create', groundingScore: null, qualityScore: null },
        { action: 'create', groundingScore: null, qualityScore: null },
        { action: 'reuse', groundingScore: null, qualityScore: null },
        { action: 'dedup_skip', groundingScore: null, qualityScore: null },
      ],
      warnings: ['SURVEY node count diverges from source block count'],
    });

    const summary = await service.getSummary('job-1');

    expect(summary).toEqual({
      created: 2,
      reused: 1,
      dedupSkipped: 1,
      flagged: 0,
      warnings: ['SURVEY node count diverges from source block count'],
    });
  });

  it('round-trips a structured WarningRecord[] job unchanged (no reclassification at this layer)', async () => {
    const warning = {
      kind: 'reparented_to_feature',
      severity: 'auto_fixed',
      nodeIds: ['n0', 'n1'],
      detail: { targetFeatureId: 'f0' },
      raw: '2 Requirement(s) were re-parented under Feature f0 to keep the Epic -> Feature -> Requirement chain intact.',
    };
    const service = makeService({
      id: 'job-1',
      dryRunDiff: [],
      warnings: [warning],
    });

    const summary = await service.getSummary('job-1');

    expect(summary?.warnings).toEqual([warning]);
  });

  it('counts an entry as flagged when groundingScore is below 0.2 or qualityScore is below 50', async () => {
    const service = makeService({
      id: 'job-1',
      dryRunDiff: [
        { action: 'create', groundingScore: 0.1, qualityScore: null },
        { action: 'create', groundingScore: null, qualityScore: 30 },
        { action: 'create', groundingScore: 0.9, qualityScore: 95 },
      ],
      warnings: [],
    });

    const summary = await service.getSummary('job-1');

    expect(summary?.flagged).toBe(2);
  });

  it('defaults dryRunDiff/warnings to empty when the job has neither yet (still pending/running)', async () => {
    const service = makeService({ id: 'job-1', dryRunDiff: null, warnings: null });

    const summary = await service.getSummary('job-1');

    expect(summary).toEqual({ created: 0, reused: 0, dedupSkipped: 0, flagged: 0, warnings: [] });
  });

  it('returns null for an unknown job id', async () => {
    const service = makeService(null);

    expect(await service.getSummary('unknown')).toBeNull();
  });

  it('excludes an entry (and its whole subtree) from created/reused/dedupSkipped/flagged counts, matching what confirm() would actually write', async () => {
    const service = makeService({
      id: 'job-1',
      dryRunDiff: [
        { localId: 'feat-1', parentLocalId: null, action: 'create', excluded: true, groundingScore: null, qualityScore: null },
        { localId: 'req-1', parentLocalId: 'feat-1', action: 'create', groundingScore: null, qualityScore: null },
        { localId: 'req-2', parentLocalId: null, action: 'reuse', groundingScore: null, qualityScore: null },
      ],
      warnings: [],
    });

    const summary = await service.getSummary('job-1');

    // feat-1 is directly excluded; req-1 is excluded via its excluded
    // ancestor (feat-1) even though req-1 itself carries no excluded
    // flag -- only req-2 (unrelated, not excluded) should count.
    expect(summary).toEqual({ created: 0, reused: 1, dedupSkipped: 0, flagged: 0, warnings: [] });
  });
});

describe('JobsService.validateCreatedTree', () => {
  function makeService(
    job: unknown,
    mappings: { localId: string; adoWorkItemId: number }[],
    getWorkItemsBatch: jest.Mock,
  ): JobsService {
    const prisma = {
      job: { findUnique: jest.fn().mockResolvedValue(job) },
      createdItemMapping: { findMany: jest.fn().mockResolvedValue(mappings) },
    };
    return new JobsService(prisma as any, { getWorkItemsBatch } as any, {} as any, {} as any, 'redis://unused');
  }

  it('returns valid:true with checkedCount 0 when nothing has been created yet', async () => {
    const getWorkItemsBatch = jest.fn();
    const service = makeService({ id: 'job-1', dryRunDiff: [] }, [], getWorkItemsBatch);

    const result = await service.validateCreatedTree('job-1');

    expect(result).toEqual({ valid: true, checkedCount: 0, mismatches: [] });
    expect(getWorkItemsBatch).not.toHaveBeenCalled();
  });

  it('reports valid:true when every ADO field/parent matches the dry-run diff', async () => {
    const getWorkItemsBatch = jest.fn().mockResolvedValue([
      { id: 100, type: 'Feature', fields: { 'System.Title': 'Parent', 'System.Description': written('d0') }, parentId: null },
      { id: 101, type: 'Requirement', fields: { 'System.Title': 'Child', 'System.Description': written('d1') }, parentId: 100 },
    ]);
    const service = makeService(
      {
        id: 'job-1',
        dryRunDiff: [
          { localId: 'n0', parentLocalId: null, title: 'Parent', description: 'd0' },
          { localId: 'n1', parentLocalId: 'n0', title: 'Child', description: 'd1' },
        ],
      },
      [
        { localId: 'n0', adoWorkItemId: 100 },
        { localId: 'n1', adoWorkItemId: 101 },
      ],
      getWorkItemsBatch,
    );

    const result = await service.validateCreatedTree('job-1');

    expect(result).toEqual({ valid: true, checkedCount: 2, mismatches: [] });
    expect(getWorkItemsBatch).toHaveBeenCalledWith([100, 101], undefined);
  });

  it('treats standalone duplicateOverride (linkTree: false) and its direct child as unlinked (expected parentId null)', async () => {
    const getWorkItemsBatch = jest.fn().mockResolvedValue([
      { id: 100, type: 'Feature', fields: { 'System.Title': 'Parent', 'System.Description': written('d0') }, parentId: null },
      { id: 101, type: 'Requirement', fields: { 'System.Title': 'Standalone', 'System.Description': written('d1') }, parentId: null },
      { id: 102, type: 'Requirement', fields: { 'System.Title': 'Child', 'System.Description': written('d2') }, parentId: null },
    ]);
    const service = makeService(
      {
        id: 'job-1',
        dryRunDiff: [
          { localId: 'n0', parentLocalId: null, title: 'Parent', description: 'd0' },
          { localId: 'n1', parentLocalId: 'n0', title: 'Standalone', description: 'd1', duplicateOverride: { linkTree: false } },
          { localId: 'n2', parentLocalId: 'n1', title: 'Child', description: 'd2' },
        ],
      },
      [
        { localId: 'n0', adoWorkItemId: 100 },
        { localId: 'n1', adoWorkItemId: 101 },
        { localId: 'n2', adoWorkItemId: 102 },
      ],
      getWorkItemsBatch,
    );

    const result = await service.validateCreatedTree('job-1');

    expect(result?.valid).toBe(true);
    expect(result?.mismatches).toEqual([]);
  });

  // Real bug found during the reparent/relationship investigation: a
  // 'reuse'/'dedup_skip' entry is never created by this job, so it never
  // gets a CreatedItemMapping row -- only `entry.existingAdoId` (known at
  // diff time, before this job is even confirmed) resolves its real ADO
  // id. Before this fix, expectedParentAdoId for a created child of such a
  // parent looked ONLY at adoIdByLocalId (mapping rows), missed, and
  // defaulted to null -- false-flagging a correctly-written item's real
  // parentId (the matched item's existingAdoId) as a mismatch on every
  // single confirm. Mirrors attachFigureToAdo's own documented two-source
  // resolution rule.
  it('does not false-positive a parentId mismatch when a created child\'s parent is a reuse-matched (not created-by-this-job) entry', async () => {
    const getWorkItemsBatch = jest.fn().mockResolvedValue([
      { id: 101, type: 'Requirement', fields: { 'System.Title': 'Child', 'System.Description': written('d1') }, parentId: 100 },
    ]);
    const service = makeService(
      {
        id: 'job-1',
        dryRunDiff: [
          { localId: 'n0', parentLocalId: null, title: 'Parent', description: 'd0', action: 'reuse', existingAdoId: 100 },
          { localId: 'n1', parentLocalId: 'n0', title: 'Child', description: 'd1', action: 'create', existingAdoId: null },
        ],
      },
      // Only n1 has a mapping row -- n0 (reuse) was never created by this job.
      [{ localId: 'n1', adoWorkItemId: 101 }],
      getWorkItemsBatch,
    );

    const result = await service.validateCreatedTree('job-1');

    expect(result).toEqual({ valid: true, checkedCount: 1, mismatches: [] });
  });

  it('does not false-positive on ADO own write-time HTML re-serialization (confirmed via a real round-trip spike)', async () => {
    // Real captured shape from a live ADO work item (see
    // docs/superpowers/specs/2026-08-12-table-fidelity-design.md's Phase 0
    // findings): ADO unquotes numeric colspan/rowspan, appends a trailing
    // `;` to style values, and adds a trailing space inside leaf text --
    // none of that is a REAL mismatch, and before normalizeAdoStoredHtml
    // this reported one on every single item, table or not.
    const getWorkItemsBatch = jest.fn().mockResolvedValue([
      {
        id: 100, type: 'Requirement',
        fields: {
          'System.Title': 'Table 1',
          'System.Description':
            '<table><thead><tr><th colspan=3 style="text-align:center;">Config</th></tr></thead><tbody><tr><td rowspan=2>GPU </td><td>60 </td><td>3 </td></tr><tr><td>85 </td><td>2 </td></tr></tbody></table><div data-r2a="ai-label"><hr><p style="color:#6b7280;font-size:12px;"><em>AI-generated content may be incorrect </em></p></div>',
        },
        parentId: null,
      },
    ]);
    const service = makeService(
      {
        id: 'job-1',
        dryRunDiff: [
          {
            localId: 'n0', parentLocalId: null, title: 'Table 1',
            description:
              '<table><thead><tr><th colspan="3" style="text-align:center">Config</th></tr></thead><tbody><tr><td rowspan="2">GPU</td><td>60</td><td>3</td></tr><tr><td>85</td><td>2</td></tr></tbody></table>',
          },
        ],
      },
      [{ localId: 'n0', adoWorkItemId: 100 }],
      getWorkItemsBatch,
    );

    const result = await service.validateCreatedTree('job-1');

    expect(result).toEqual({ valid: true, checkedCount: 1, mismatches: [] });
  });

  it('does not false-positive on ADO entity/space/style re-serialization, but still flags a changed word', async () => {
    const getWorkItemsBatch = jest.fn().mockResolvedValue([
      { id: 100, type: 'Requirement', fields: { 'System.Title': 'T', 'System.Description': "<p>The SRUs' locations&nbsp;are: </p>\n<table style=\"width:100%;border-collapse:collapse;\"><tr><td>x </td></tr></table><div data-r2a=\"ai-label\"><hr><p style=\"color:#6b7280;font-size:12px;\"><em>AI-generated content may be incorrect </em></p></div>" }, parentId: null },
      { id: 101, type: 'Requirement', fields: { 'System.Title': 'U', 'System.Description': '<p>changed word </p>' }, parentId: null },
    ]);
    const service = makeService(
      {
        id: 'job-1',
        dryRunDiff: [
          { localId: 'n0', parentLocalId: null, title: 'T', description: "The SRUs' locations are:\n\n<table style=\"width:100%; border-collapse:collapse\"><tr><td>x</td></tr></table>" },
          { localId: 'n1', parentLocalId: null, title: 'U', description: 'original word' },
        ],
      },
      [{ localId: 'n0', adoWorkItemId: 100 }, { localId: 'n1', adoWorkItemId: 101 }],
      getWorkItemsBatch,
    );

    const result = await service.validateCreatedTree('job-1');

    expect(result?.mismatches.map((m) => [m.localId, m.field, m.actual])).toEqual([['n1', 'System.Description', '<p>changed word </p>']]);
  });

  it('reports a mismatch when the real ADO title differs from the dry-run diff', async () => {
    const getWorkItemsBatch = jest.fn().mockResolvedValue([
      { id: 100, type: 'Requirement', fields: { 'System.Title': 'Truncated Ti', 'System.Description': written('d0') }, parentId: null },
    ]);
    const service = makeService(
      { id: 'job-1', dryRunDiff: [{ localId: 'n0', parentLocalId: null, title: 'Truncated Title', description: 'd0' }] },
      [{ localId: 'n0', adoWorkItemId: 100 }],
      getWorkItemsBatch,
    );

    const result = await service.validateCreatedTree('job-1');

    expect(result?.valid).toBe(false);
    expect(result?.mismatches).toEqual([
      { localId: 'n0', adoWorkItemId: 100, field: 'System.Title', expected: 'Truncated Title', actual: 'Truncated Ti' },
    ]);
  });

  it('reports a mismatch when the real ADO parent link differs from the dry-run diff', async () => {
    const getWorkItemsBatch = jest.fn().mockResolvedValue([
      { id: 100, type: 'Feature', fields: { 'System.Title': 'Parent', 'System.Description': written('d0') }, parentId: null },
      { id: 101, type: 'Requirement', fields: { 'System.Title': 'Child', 'System.Description': written('d1') }, parentId: null },
    ]);
    const service = makeService(
      {
        id: 'job-1',
        dryRunDiff: [
          { localId: 'n0', parentLocalId: null, title: 'Parent', description: 'd0' },
          { localId: 'n1', parentLocalId: 'n0', title: 'Child', description: 'd1' },
        ],
      },
      [
        { localId: 'n0', adoWorkItemId: 100 },
        { localId: 'n1', adoWorkItemId: 101 },
      ],
      getWorkItemsBatch,
    );

    const result = await service.validateCreatedTree('job-1');

    expect(result?.valid).toBe(false);
    expect(result?.mismatches).toEqual([
      { localId: 'n1', adoWorkItemId: 101, field: 'parentId', expected: '100', actual: 'null' },
    ]);
  });

  it('reports an existence mismatch when a mapped work item is missing from ADO entirely', async () => {
    const getWorkItemsBatch = jest.fn().mockResolvedValue([]);
    const service = makeService(
      { id: 'job-1', dryRunDiff: [{ localId: 'n0', parentLocalId: null, title: 'T', description: 'd0' }] },
      [{ localId: 'n0', adoWorkItemId: 100 }],
      getWorkItemsBatch,
    );

    const result = await service.validateCreatedTree('job-1');

    expect(result?.valid).toBe(false);
    expect(result?.mismatches).toEqual([
      { localId: 'n0', adoWorkItemId: 100, field: 'existence', expected: 'work item exists in ADO', actual: 'not found' },
    ]);
  });

  it('forwards the ADO credential to getWorkItemsBatch', async () => {
    const getWorkItemsBatch = jest.fn().mockResolvedValue([]);
    const service = makeService(
      { id: 'job-1', dryRunDiff: [{ localId: 'n0', parentLocalId: null, title: 'T', description: 'd0' }] },
      [{ localId: 'n0', adoWorkItemId: 100 }],
      getWorkItemsBatch,
    );
    const credential = { orgUrl: 'https://ado.example.com/tfs', pat: 'secret' };

    await service.validateCreatedTree('job-1', credential);

    expect(getWorkItemsBatch).toHaveBeenCalledWith([100], credential);
  });

  it('returns null for an unknown job id', async () => {
    const service = makeService(null, [], jest.fn());

    expect(await service.validateCreatedTree('unknown')).toBeNull();
  });
});

describe('JobsService.setDiffEntriesReviewed', () => {
  const entry = (localId: string, extra: object = {}) => ({
    localId, parentLocalId: null, type: 'Feature', title: localId, description: 'd', action: 'create',
    existingAdoId: null, sourceHash: `h-${localId}`, customerId: null, ...extra,
  });
  const makeService = (diff: object[], updateMany = jest.fn().mockResolvedValue({ count: 1 })) => {
    const prisma = { job: { updateMany, findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', diffVersion: 3, dryRunDiff: diff }) } };
    return { service: new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused'), updateMany };
  };

  it('marks every requested entry in ONE guarded write and leaves the others untouched', async () => {
    const { service, updateMany } = makeService([entry('n0'), entry('n1'), entry('n2')]);

    const result = await service.setDiffEntriesReviewed('job-1', ['n0', 'n2'], true);

    expect(result.map((e) => !!e.reviewed)).toEqual([true, false, true]);
    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'job-1', status: 'diff_ready', diffVersion: 3 },
      data: { dryRunDiff: expect.any(Array), diffVersion: { increment: 1 } },
    });
  });

  it('can clear the flag again', async () => {
    const { service } = makeService([entry('n0', { reviewed: true }), entry('n1', { reviewed: true })]);

    const result = await service.setDiffEntriesReviewed('job-1', ['n0'], false);

    expect(result.map((e) => !!e.reviewed)).toEqual([false, true]);
  });

  it('is idempotent: re-marking an already-reviewed entry keeps it as is', async () => {
    const { service } = makeService([entry('n0', { reviewed: true })]);

    const result = await service.setDiffEntriesReviewed('job-1', ['n0'], true);

    expect(result[0].reviewed).toBe(true);
  });

  it('refuses the WHOLE request when any id is unknown, writing nothing', async () => {
    const { service, updateMany } = makeService([entry('n0')]);

    await expect(service.setDiffEntriesReviewed('job-1', ['n0', 'ghost'], true)).rejects.toThrow('not found: ghost');
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('throws a conflict when the job is no longer diff_ready', async () => {
    const prisma = { job: { findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'writing', dryRunDiff: [] }) } };
    const service = new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');

    await expect(service.setDiffEntriesReviewed('job-1', ['n0'], true)).rejects.toThrow('not in a diff-editable state');
  });
});

describe('JobsService.setWarningsAcknowledged', () => {
  const warn = (kind: string, raw: string, extra: object = {}) => ({
    kind, severity: 'needs_review', nodeIds: [], detail: {}, raw, ...extra,
  });
  const makeService = (warnings: unknown[], updateMany = jest.fn().mockResolvedValue({ count: 1 })) => {
    const prisma = { job: { updateMany, findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', diffVersion: 5, warnings }) } };
    return { service: new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused'), updateMany };
  };

  it('acknowledges every record of a kind and persists under the version/status guard', async () => {
    const { service, updateMany } = makeService([warn('dropped_blocks', 'a'), warn('dropped_blocks', 'b'), warn('low_grounding', 'c')]);

    const result = (await service.setWarningsAcknowledged('job-1', { kind: 'dropped_blocks', acknowledged: true })) as any[];

    expect(result.map((w) => !!w.acknowledged)).toEqual([true, true, false]);
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'job-1', status: 'diff_ready', diffVersion: 5 },
      data: { warnings: expect.any(Array), diffVersion: { increment: 1 } },
    });
  });

  it('acknowledges only the records whose raw text is listed', async () => {
    const { service } = makeService([warn('dropped_blocks', 'a'), warn('dropped_blocks', 'b')]);

    const result = (await service.setWarningsAcknowledged('job-1', { kind: 'dropped_blocks', raws: ['b'], acknowledged: true })) as any[];

    expect(result.map((w) => !!w.acknowledged)).toEqual([false, true]);
  });

  it('can clear the flag, and keeps every other field of the record', async () => {
    const { service } = makeService([warn('zero_nodes', 'x', { acknowledged: true, nodeIds: ['n0'], detail: { k: 1 } })]);

    const [result] = (await service.setWarningsAcknowledged('job-1', { kind: 'zero_nodes', acknowledged: false })) as any[];

    expect(result).toEqual(expect.objectContaining({ kind: 'zero_nodes', raw: 'x', nodeIds: ['n0'], detail: { k: 1 }, acknowledged: false }));
  });

  describe('the audit trail for a counted acceptance', () => {
    const counted = (raw: string, nodeIds: string[], extra: object = {}) => warn('missing_source_reference', raw, { nodeIds, ...extra });
    function build(warnings: unknown[], create = jest.fn().mockResolvedValue(undefined)) {
      const prisma = {
        job: { updateMany: jest.fn().mockResolvedValue({ count: 1 }), findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', diffVersion: 5, warnings }) },
        auditEntry: { create },
      };
      return { service: new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused'), create };
    }

    it('records who-did-what when a missing-Customer-ID kind is accepted: how many requirements, and that they go without one', async () => {
      const { service, create } = build([counted('a', ['n1', 'n2']), counted('b', ['n3'])]);
      await service.setWarningsAcknowledged('job-1', { kind: 'missing_source_reference', acknowledged: true });
      expect(create).toHaveBeenCalledTimes(1);
      expect(create.mock.calls[0][0].data).toEqual({ jobId: 'job-1', message: expect.stringMatching(/^Accepted 3 requirements without a Customer ID/) });
    });

    it('records it when the acceptance is taken back', async () => {
      const { service, create } = build([counted('a', ['n1'], { acknowledged: true })]);
      await service.setWarningsAcknowledged('job-1', { kind: 'missing_source_reference', acknowledged: false });
      expect(create.mock.calls[0][0].data.message).toMatch(/^Acceptance undone: 1 requirement without a Customer ID/);
    });

    it('writes nothing for a kind that is not a counted acceptance, or when nothing changed', async () => {
      const other = build([warn('zero_nodes', 'x')]);
      await other.service.setWarningsAcknowledged('job-1', { kind: 'zero_nodes', acknowledged: true });
      expect(other.create).not.toHaveBeenCalled();
      const same = build([counted('a', ['n1'], { acknowledged: true })]);
      await same.service.setWarningsAcknowledged('job-1', { kind: 'missing_source_reference', acknowledged: true });
      expect(same.create).not.toHaveBeenCalled();
    });

    it('keeps the acknowledgement when the audit line cannot be written (best effort, never undoes the decision)', async () => {
      const { service } = build([counted('a', ['n1'])], jest.fn().mockRejectedValue(new Error('db down')));
      const result = (await service.setWarningsAcknowledged('job-1', { kind: 'missing_source_reference', acknowledged: true })) as any[];
      expect(result[0].acknowledged).toBe(true);
    });
  });

  it('skips legacy plain-string warnings and never matches on them', async () => {
    const { service } = makeService(['an old string warning', warn('zero_nodes', 'x')]);

    const result = await service.setWarningsAcknowledged('job-1', { kind: 'zero_nodes', acknowledged: true });

    expect(result[0]).toBe('an old string warning');
    expect((result[1] as any).acknowledged).toBe(true);
  });

  it('404s when no warning of that kind (or raw) exists, writing nothing', async () => {
    const { service, updateMany } = makeService([warn('low_grounding', 'c')]);

    await expect(service.setWarningsAcknowledged('job-1', { kind: 'zero_nodes', acknowledged: true })).rejects.toThrow('No zero_nodes warning');
    await expect(service.setWarningsAcknowledged('job-1', { kind: 'low_grounding', raws: ['other'], acknowledged: true })).rejects.toThrow('No low_grounding warning');
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('re-reads and re-applies when a concurrent write landed first', async () => {
    const updateMany = jest.fn().mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 });
    const findUnique = jest
      .fn()
      .mockResolvedValueOnce({ id: 'job-1', status: 'diff_ready', diffVersion: 5, warnings: [warn('zero_nodes', 'x')] })
      // The retry sees what the racing writer left behind (another kind acked).
      .mockResolvedValueOnce({ id: 'job-1', status: 'diff_ready', diffVersion: 6, warnings: [warn('zero_nodes', 'x'), warn('low_grounding', 'c', { acknowledged: true })] });
    const service = new JobsService({ job: { findUnique, updateMany } } as any, {} as any, {} as any, {} as any, 'redis://unused');

    const result = (await service.setWarningsAcknowledged('job-1', { kind: 'zero_nodes', acknowledged: true })) as any[];

    expect(updateMany.mock.calls[1][0].where).toEqual({ id: 'job-1', status: 'diff_ready', diffVersion: 6 });
    expect(result.map((w) => !!w.acknowledged)).toEqual([true, true]);
  });

  it('throws a conflict when the job is not diff_ready', async () => {
    const prisma = { job: { findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'confirmed', warnings: [] }) } };
    const service = new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');

    await expect(service.setWarningsAcknowledged('job-1', { kind: 'zero_nodes', acknowledged: true })).rejects.toThrow('not in a diff-editable state');
  });
});

describe('JobsService.retryEnhancement', () => {
  const entry = (localId: string, extra: object = {}) => ({
    localId, parentLocalId: 'p1', type: 'Requirement', title: `orig ${localId}`, description: `verbatim ${localId}`,
    action: 'create', existingAdoId: null, sourceHash: `h-${localId}`, customerId: null, tags: [], ...extra,
  });
  const parent = { localId: 'p1', parentLocalId: 'p0', type: 'Feature', title: 'Chassis', description: '', action: 'create', existingAdoId: null, sourceHash: 'hp', customerId: null, tags: [] };
  const root = { localId: 'p0', parentLocalId: null, type: 'Epic', title: 'Power', description: '', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null, tags: [] };
  const warn = (kind: string, pass: string, nodeIds: string[]) => ({ kind, severity: 'pipeline_issue', nodeIds, detail: { pass }, raw: 'old raw' });

  const makeService = (diff: object[], warnings: object[], enhanceItems: jest.Mock, updateMany = jest.fn().mockResolvedValue({ count: 1 }), mappingFindMany = jest.fn().mockResolvedValue([])) => {
    const job = { id: 'job-1', status: 'diff_ready', diffVersion: 7, userId: 'u1', model: 'm1', dryRunDiff: diff, warnings };
    const prisma = { job: { updateMany, findUnique: jest.fn().mockResolvedValue(job) }, createdItemMapping: { findMany: mappingFindMany } };
    const service = new JobsService(prisma as any, {} as any, {} as any, { enhanceItems } as any, 'redis://unused');
    return { service, updateMany, prisma };
  };

  it('sends the verbatim text with its parent chain, applies the result, and shrinks the warning', async () => {
    const enhanceItems = jest.fn().mockResolvedValue({
      results: { a: { title: 'New A', description: 'The A shall X.', groundingScore: 0.8, tags: ['functional'] } },
      omitted: [],
    });
    const { service, updateMany } = makeService([root, parent, entry('a'), entry('b')], [warn('enhancement_call_failed', 'synthesis', ['a', 'b'])], enhanceItems);

    const result = await service.retryEnhancement('job-1', { kind: 'enhancement_call_failed', pass: 'synthesis', localIds: ['a'] });

    expect(enhanceItems).toHaveBeenCalledWith(
      'synthesis',
      [{ id: 'a', text: 'verbatim a', type: 'Requirement', context: 'Power > Chassis' }],
      'u1',
      'm1',
    );
    const a = result.dryRunDiff.find((e) => e.localId === 'a')!;
    expect(a).toEqual(expect.objectContaining({ title: 'New A', description: 'The A shall X.', groundingScore: 0.8, tags: ['functional'] }));
    // sourceHash is position-based identity, never touched by a text rewrite.
    expect(a.sourceHash).toBe('h-a');
    expect(result.enhanced).toEqual(['a']);
    expect(result.warnings).toEqual([
      expect.objectContaining({ nodeIds: ['b'], raw: 'The text synthesis enhancement call failed for 1 item(s) -- those kept their existing text.' }),
    ]);
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'job-1', status: 'diff_ready', diffVersion: 7 },
      data: { dryRunDiff: expect.any(Array), warnings: expect.any(Array), diffVersion: { increment: 1 } },
    });
  });

  it('drops the warning record once every item is enhanced', async () => {
    const enhanceItems = jest.fn().mockResolvedValue({ results: { a: { title: 'T' } }, omitted: [] });
    const { service } = makeService([entry('a')], [warn('enhancement_call_failed', 'title_tag', ['a']), warn('low_grounding', 'x', ['a'])], enhanceItems);

    const result = await service.retryEnhancement('job-1', { kind: 'enhancement_call_failed', pass: 'title_tag', localIds: ['a'] });

    expect(result.warnings).toHaveLength(1);
    expect((result.warnings[0] as any).kind).toBe('low_grounding');
  });

  it('title_tag changes only title and tags, never the description', async () => {
    const enhanceItems = jest.fn().mockResolvedValue({ results: { a: { title: 'T', description: 'SHOULD NOT APPLY', tags: ['functional'] } }, omitted: [] });
    const { service } = makeService([entry('a')], [warn('enhancement_call_failed', 'title_tag', ['a'])], enhanceItems);

    const result = await service.retryEnhancement('job-1', { kind: 'enhancement_call_failed', pass: 'title_tag', localIds: ['a'] });

    expect(result.dryRunDiff[0]).toEqual(expect.objectContaining({ title: 'T', description: 'verbatim a', tags: ['functional'] }));
  });

  it('never gives an Epic or Feature tags', async () => {
    const enhanceItems = jest.fn().mockResolvedValue({ results: { f: { title: 'T', tags: ['functional'] } }, omitted: [] });
    const { service } = makeService([entry('f', { type: 'Feature' })], [warn('enhancement_call_failed', 'title_tag', ['f'])], enhanceItems);

    const result = await service.retryEnhancement('job-1', { kind: 'enhancement_call_failed', pass: 'title_tag', localIds: ['f'] });

    expect(result.dryRunDiff[0].tags).toEqual([]);
  });

  it('marks an existing quality score stale when synthesis rewrites the text it judged', async () => {
    const enhanceItems = jest.fn().mockResolvedValue({ results: { a: { description: 'New text.' } }, omitted: [] });
    const { service } = makeService([entry('a', { qualityScore: 80 })], [warn('enhancement_call_failed', 'synthesis', ['a'])], enhanceItems);

    const result = await service.retryEnhancement('job-1', { kind: 'enhancement_call_failed', pass: 'synthesis', localIds: ['a'] });

    expect(result.dryRunDiff[0].qualityStale).toBe(true);
  });

  it('withdraws an accepted proposal when synthesis rewrites the text it was proposed for (P9d)', async () => {
    const enhanceItems = jest.fn().mockResolvedValue({ results: { a: { description: 'New text.' } }, omitted: [] });
    const proposal = { kind: 'criteria', html: '<div data-r2a="criteria"><ul><li>Given X</li></ul></div>' };
    const { service } = makeService([entry('a', { proposal, proposalAccepted: true })], [warn('enhancement_call_failed', 'synthesis', ['a'])], enhanceItems);

    const result = await service.retryEnhancement('job-1', { kind: 'enhancement_call_failed', pass: 'synthesis', localIds: ['a'] });

    expect(result.dryRunDiff[0].description).toBe('New text.');
    expect(result.dryRunDiff[0].proposalAccepted).toBe(false);
  });

  it('keeps items the model skipped in the warning and reports them as failed', async () => {
    const enhanceItems = jest.fn().mockResolvedValue({ results: { a: { title: 'T' } }, omitted: ['b'] });
    const { service } = makeService([entry('a'), entry('b')], [warn('enhancement_call_failed', 'title_tag', ['a', 'b'])], enhanceItems);

    const result = await service.retryEnhancement('job-1', { kind: 'enhancement_call_failed', pass: 'title_tag', localIds: ['a', 'b'] });

    expect(result.enhanced).toEqual(['a']);
    expect(result.failed).toEqual(['b']);
    expect((result.warnings[0] as any).nodeIds).toEqual(['b']);
  });

  it('skips excluded, manual and non-create items without sending them', async () => {
    const enhanceItems = jest.fn().mockResolvedValue({ results: {}, omitted: [] });
    const { service } = makeService(
      [entry('x', { excluded: true }), entry('m', { isManual: true }), entry('r', { action: 'reuse' })],
      [warn('enhancement_call_failed', 'title_tag', ['x', 'm', 'r', 'gone'])],
      enhanceItems,
    );

    const result = await service.retryEnhancement('job-1', { kind: 'enhancement_call_failed', pass: 'title_tag', localIds: ['x', 'm', 'r', 'gone'] });

    expect(enhanceItems).not.toHaveBeenCalled();
    expect(result.skipped).toEqual(['x', 'm', 'r', 'gone']);
    expect(result.enhanced).toEqual([]);
  });

  it('does not overwrite an item the reviewer edited while the call was in flight', async () => {
    // Phase 1 reads the original text; by the guarded write the item was edited.
    const findUnique = jest
      .fn()
      .mockResolvedValueOnce({ id: 'job-1', status: 'diff_ready', diffVersion: 1, dryRunDiff: [entry('a')], warnings: [warn('enhancement_call_failed', 'synthesis', ['a'])] })
      .mockResolvedValueOnce({ id: 'job-1', status: 'diff_ready', diffVersion: 2, dryRunDiff: [entry('a', { description: 'edited by hand' })], warnings: [warn('enhancement_call_failed', 'synthesis', ['a'])] });
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const enhanceItems = jest.fn().mockResolvedValue({ results: { a: { description: 'Model text.' } }, omitted: [] });
    const service = new JobsService({ job: { findUnique, updateMany }, createdItemMapping: { findMany: jest.fn().mockResolvedValue([]) } } as any, {} as any, {} as any, { enhanceItems } as any, 'redis://unused');

    const result = await service.retryEnhancement('job-1', { kind: 'enhancement_call_failed', pass: 'synthesis', localIds: ['a'] });

    expect(result.dryRunDiff[0].description).toBe('edited by hand');
    expect(result.enhanced).toEqual([]);
    expect(result.skipped).toEqual(['a']);
    // Still listed: it wasn't enhanced.
    expect((result.warnings[0] as any).nodeIds).toEqual(['a']);
  });

  it('re-applies on a version race without calling the model twice', async () => {
    const updateMany = jest.fn().mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 });
    const enhanceItems = jest.fn().mockResolvedValue({ results: { a: { title: 'T' } }, omitted: [] });
    const { service } = makeService([entry('a')], [warn('enhancement_call_failed', 'title_tag', ['a'])], enhanceItems, updateMany);

    await service.retryEnhancement('job-1', { kind: 'enhancement_call_failed', pass: 'title_tag', localIds: ['a'] });

    expect(updateMany).toHaveBeenCalledTimes(2);
    expect(enhanceItems).toHaveBeenCalledTimes(1);
  });

  it('turns an ingestion failure into a 502 and writes nothing', async () => {
    const enhanceItems = jest.fn().mockRejectedValue(new IngestionHttpError(502, 'enhancement call failed: boom'));
    const { service, updateMany } = makeService([entry('a')], [warn('enhancement_call_failed', 'title_tag', ['a'])], enhanceItems);

    await expect(service.retryEnhancement('job-1', { kind: 'enhancement_call_failed', pass: 'title_tag', localIds: ['a'] })).rejects.toThrow('boom');
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('400s when a target entry is already written', async () => {
    const enhanceItems = jest.fn();
    const updateMany = jest.fn();
    const findMany = jest.fn().mockResolvedValue([{ localId: 'b' }]);
    const { service } = makeService([entry('a'), entry('b')], [warn('enhancement_call_failed', 'synthesis', ['a', 'b'])], enhanceItems, updateMany, findMany);

    const call = service.retryEnhancement('job-1', { kind: 'enhancement_call_failed', pass: 'synthesis', localIds: ['a', 'b'] });
    await expect(call).rejects.toThrow(BadRequestException);
    await expect(
      service.retryEnhancement('job-1', { kind: 'enhancement_call_failed', pass: 'synthesis', localIds: ['a', 'b'] }),
    ).rejects.toThrow(/Diff entry b was already written to Azure DevOps/);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { jobId: 'job-1', localId: { in: ['a', 'b'] } } }));
    expect(enhanceItems).not.toHaveBeenCalled();
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('still retries unwritten entries', async () => {
    const enhanceItems = jest.fn().mockResolvedValue({ results: { a: { title: 'New A' } }, omitted: [] });
    const findMany = jest.fn().mockResolvedValue([]);
    const { service } = makeService([entry('a'), entry('b')], [warn('enhancement_call_failed', 'title_tag', ['a', 'b'])], enhanceItems, undefined, findMany);

    const result = await service.retryEnhancement('job-1', { kind: 'enhancement_call_failed', pass: 'title_tag', localIds: ['a'] });

    expect(result.enhanced).toEqual(['a']);
    expect(findMany).toHaveBeenCalled();
  });

  it('refuses ids that are not part of the warning, a missing warning, and a job past diff_ready', async () => {
    const enhanceItems = jest.fn();
    const { service } = makeService([entry('a'), entry('z')], [warn('enhancement_call_failed', 'title_tag', ['a'])], enhanceItems);

    await expect(service.retryEnhancement('job-1', { kind: 'enhancement_call_failed', pass: 'title_tag', localIds: ['z'] })).rejects.toThrow('Not part of this warning: z');
    await expect(service.retryEnhancement('job-1', { kind: 'enhancement_call_failed', pass: 'synthesis', localIds: ['a'] })).rejects.toThrow('No enhancement_call_failed warning');
    expect(enhanceItems).not.toHaveBeenCalled();

    const prisma = { job: { findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'confirmed' }) } };
    const closed = new JobsService(prisma as any, {} as any, {} as any, { enhanceItems } as any, 'redis://unused');
    await expect(closed.retryEnhancement('job-1', { kind: 'enhancement_call_failed', pass: 'title_tag', localIds: ['a'] })).rejects.toThrow('not in a diff-editable state');
  });
});

describe('JobsService.setDiffEntryExcluded', () => {
  it('flips excluded on the matching entry and persists the whole array', async () => {
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const prisma = {
      createdItemMapping: { findUnique: jest.fn().mockResolvedValue(null) },
      job: {
        updateMany,
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1',
          status: 'diff_ready',
          diffVersion: 0,
          dryRunDiff: [
            { localId: 'n0', parentLocalId: null, type: 'Feature', title: 'A', description: 'd0', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null },
          ],
        }),
      },
    };
    const service = new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');

    const result = await service.setDiffEntryExcluded('job-1', 'n0', true);

    expect(result[0].excluded).toBe(true);
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'job-1', status: 'diff_ready', diffVersion: 0 },
      data: { dryRunDiff: [expect.objectContaining({ localId: 'n0', excluded: true })], diffVersion: { increment: 1 } },
    });
  });

  it('400s for an entry with a CreatedItemMapping row and leaves the diff untouched', async () => {
    const updateMany = jest.fn();
    const findUnique = jest.fn();
    const mappingFind = jest.fn().mockResolvedValue({ jobId: 'job-1', localId: 'n0', adoWorkItemId: 5 });
    const service = new JobsService({ job: { findUnique, updateMany }, createdItemMapping: { findUnique: mappingFind } } as any, {} as any, {} as any, {} as any, 'redis://unused');

    await expect(service.setDiffEntryExcluded('job-1', 'n0', true)).rejects.toThrow(BadRequestException);
    await expect(service.setDiffEntryExcluded('job-1', 'n0', true)).rejects.toThrow('already written to Azure DevOps');
    expect(mappingFind).toHaveBeenCalledWith({ where: { jobId_localId: { jobId: 'job-1', localId: 'n0' } } });
    expect(updateMany).not.toHaveBeenCalled();
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('still excludes an unwritten entry on a job that has other mappings', async () => {
    const entry = { localId: 'n1', parentLocalId: null, type: 'Feature', title: 'B', description: 'd1', action: 'create', existingAdoId: null, sourceHash: 'h1', customerId: null };
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const findUnique = jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', diffVersion: 0, dryRunDiff: [{ ...entry }] });
    const mappingFind = jest.fn().mockImplementation(({ where }) =>
      Promise.resolve(where.jobId_localId.localId === 'n0' ? { localId: 'n0', adoWorkItemId: 5 } : null),
    );
    const service = new JobsService({ job: { findUnique, updateMany }, createdItemMapping: { findUnique: mappingFind } } as any, {} as any, {} as any, {} as any, 'redis://unused');

    const result = await service.setDiffEntryExcluded('job-1', 'n1', true);

    expect(result[0].excluded).toBe(true);
    expect(updateMany).toHaveBeenCalledTimes(1);
  });

  it('throws a conflict when the job is not diff_ready', async () => {
    const prisma = {
      job: { findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'writing', dryRunDiff: [] }) },
      createdItemMapping: { findUnique: jest.fn().mockResolvedValue(null) },
    };
    const service = new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');

    await expect(service.setDiffEntryExcluded('job-1', 'n0', true)).rejects.toThrow('not in a diff-editable state');
  });

  it('throws not found when the entry localId does not exist', async () => {
    const prisma = {
      job: { findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', dryRunDiff: [] }) },
      createdItemMapping: { findUnique: jest.fn().mockResolvedValue(null) },
    };
    const service = new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');

    await expect(service.setDiffEntryExcluded('job-1', 'missing', true)).rejects.toThrow('not found');
  });

  it('re-reads and re-applies its edit when a concurrent write landed first -- both clients\' edits survive', async () => {
    // Two "clients" both read diffVersion 0. Client A (not modelled as a
    // second call here -- just as the state it left behind) wins the race,
    // lands its own exclusion of node n1, and bumps the row to
    // diffVersion 1. THIS call is client B, excluding a DIFFERENT node
    // (n0). Its first conditional write must match zero rows because its
    // read is already stale, and it must then re-read the array A actually
    // wrote and re-apply n0's exclusion on top of it -- NOT overwrite A's
    // n1 edit with its own stale copy of the array. That silent overwrite
    // is exactly the lost update SWEEP.md section 8a describes.
    const n0 = { localId: 'n0', parentLocalId: null, type: 'Feature', title: 'A', description: 'd0', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null };
    const n1 = { localId: 'n1', parentLocalId: null, type: 'Feature', title: 'B', description: 'd1', action: 'create', existingAdoId: null, sourceHash: 'h1', customerId: null };
    const updateMany = jest
      .fn()
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 1 });
    const findUnique = jest
      .fn()
      // Attempt 1 reads the pre-race array at version 0.
      .mockResolvedValueOnce({ id: 'job-1', status: 'diff_ready', diffVersion: 0, dryRunDiff: [{ ...n0 }, { ...n1 }] })
      // Attempt 2 reads what client A actually left behind at version 1.
      // Fresh object literals, never the same object graph twice --
      // mirroring real Prisma, which deserializes a JSON column afresh on
      // every query (the same hazard moveDiffEntry's own makeService
      // fixture-cloning comment already documents in this file).
      .mockResolvedValueOnce({ id: 'job-1', status: 'diff_ready', diffVersion: 1, dryRunDiff: [{ ...n0 }, { ...n1, excluded: true }] });
    const service = new JobsService({ job: { findUnique, updateMany }, createdItemMapping: { findUnique: jest.fn().mockResolvedValue(null) } } as any, {} as any, {} as any, {} as any, 'redis://unused');

    const result = await service.setDiffEntryExcluded('job-1', 'n0', true);

    expect(findUnique).toHaveBeenCalledTimes(2);
    expect(updateMany).toHaveBeenCalledTimes(2);
    // Each attempt guards on the version it actually read, not a constant.
    expect(updateMany.mock.calls[0][0].where).toEqual({ id: 'job-1', status: 'diff_ready', diffVersion: 0 });
    expect(updateMany.mock.calls[1][0].where).toEqual({ id: 'job-1', status: 'diff_ready', diffVersion: 1 });
    expect(updateMany.mock.calls[1][0].data.diffVersion).toEqual({ increment: 1 });
    // Both edits survive. Before this fix, n1 would come back undefined --
    // client B's stale array had no record of A's edit at all.
    expect(result.find((e) => e.localId === 'n0')!.excluded).toBe(true);
    expect(result.find((e) => e.localId === 'n1')!.excluded).toBe(true);
  });

  // SWEEP.md 8a review (C1): the guarded write must carry
  // `status: 'diff_ready'` in its WHERE clause, not rely on the read-time
  // status check alone -- that read is check-then-act and racy. confirm()
  // atomically claims status:'writing' and then refreshes dryRunDiff after
  // its ADO writes WITHOUT bumping diffVersion (by design, see
  // schema.prisma's diffVersion comment). So a review-tree edit whose read
  // predates that claim would, on diffVersion alone, still match and
  // overwrite confirm()'s post-ADO refresh with a stale array -- exactly
  // the "stale diff clobbers an ADO write" class this whole item closes.
  // With the status predicate on the write, that write matches zero rows,
  // the retry re-reads, sees the new status, and 409s instead.
  it('refuses to write when the job left diff_ready between attempts -- the status predicate is on the WRITE', async () => {
    const entry = { localId: 'n0', parentLocalId: null, type: 'Feature', title: 'A', description: 'd0', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null };
    // Same diffVersion both times: the version guard alone CANNOT tell these
    // two reads apart, which is the whole point -- only the status can.
    const findUnique = jest
      .fn()
      .mockResolvedValueOnce({ id: 'job-1', status: 'diff_ready', diffVersion: 0, dryRunDiff: [{ ...entry }] })
      // confirm() claimed the job in between.
      .mockResolvedValueOnce({ id: 'job-1', status: 'writing', diffVersion: 0, dryRunDiff: [{ ...entry }] });
    const updateMany = jest.fn().mockResolvedValueOnce({ count: 0 });
    const service = new JobsService({ job: { findUnique, updateMany }, createdItemMapping: { findUnique: jest.fn().mockResolvedValue(null) } } as any, {} as any, {} as any, {} as any, 'redis://unused');

    await expect(service.setDiffEntryExcluded('job-1', 'n0', true)).rejects.toThrow('not in a diff-editable state');
    // Attempt 1's write guarded on the status it read; attempt 2 never wrote
    // at all (a second updateMany call would return undefined and throw).
    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(updateMany.mock.calls[0][0].where).toEqual({ id: 'job-1', status: 'diff_ready', diffVersion: 0 });
    expect(findUnique).toHaveBeenCalledTimes(2);
  });

  it('gives up with a conflict after the retry budget is exhausted, without writing a stale array', async () => {
    // Helper-level behavior, tested once here rather than at all five call
    // sites: three consecutive lost races is pathological (a hot write
    // loop or an automation storm), not two reviewers colliding, so the
    // honest answer is a 409 telling the caller to back off -- never a
    // fourth attempt and never a stale write.
    const entry = { localId: 'n0', parentLocalId: null, type: 'Feature', title: 'A', description: 'd0', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null };
    const updateMany = jest.fn().mockResolvedValue({ count: 0 });
    const findUnique = jest.fn().mockImplementation(() =>
      Promise.resolve({ id: 'job-1', status: 'diff_ready', diffVersion: 0, dryRunDiff: [{ ...entry }] }),
    );
    const service = new JobsService({ job: { findUnique, updateMany }, createdItemMapping: { findUnique: jest.fn().mockResolvedValue(null) } } as any, {} as any, {} as any, {} as any, 'redis://unused');

    await expect(service.setDiffEntryExcluded('job-1', 'n0', true)).rejects.toThrow(ConflictException);
    expect(updateMany).toHaveBeenCalledTimes(3);
  });
});

describe('JobsService.editDiffEntry', () => {
  const baseEntry = { localId: 'n0', parentLocalId: null, type: 'Requirement', title: 'Old', description: 'Old desc', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null };

  it('updates title and description on a create entry', async () => {
    const update = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      createdItemMapping: { findUnique: jest.fn().mockResolvedValue(null) },
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', dryRunDiff: [baseEntry] }),
        update,
      },
    };
    const service = new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');

    const result = await service.editDiffEntry('job-1', 'n0', { title: 'New', description: 'New desc' });

    expect(result[0].title).toBe('New');
    expect(result[0].description).toBe('New desc');
  });

  it('updates customerId on a Requirement entry', async () => {
    const update = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      createdItemMapping: { findUnique: jest.fn().mockResolvedValue(null) },
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', dryRunDiff: [baseEntry] }),
        update,
      },
    };
    const service = new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');

    const result = await service.editDiffEntry('job-1', 'n0', { customerId: '1.1.2.2' });

    expect(result[0].customerId).toBe('1.1.2.2');
  });

  it('clears customerId to null on a Requirement entry', async () => {
    const update = jest.fn().mockResolvedValue(undefined);
    const withCustomerId = { ...baseEntry, customerId: '1.1.2.2' };
    const prisma = {
      createdItemMapping: { findUnique: jest.fn().mockResolvedValue(null) },
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', dryRunDiff: [withCustomerId] }),
        update,
      },
    };
    const service = new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');

    const result = await service.editDiffEntry('job-1', 'n0', { customerId: null });

    expect(result[0].customerId).toBeNull();
  });

  it('rejects setting customerId on an Epic or Feature entry', async () => {
    const updateMany = jest.fn();
    const epicEntry = { ...baseEntry, type: 'Epic' };
    const prisma = {
      createdItemMapping: { findUnique: jest.fn().mockResolvedValue(null) },
      job: { findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', dryRunDiff: [epicEntry] }), updateMany },
    };
    const service = new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');

    await expect(service.editDiffEntry('job-1', 'n0', { customerId: '1' })).rejects.toThrow(
      'customerId can only be set on a Requirement entry',
    );
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('leaves customerId untouched when the patch omits it entirely', async () => {
    const update = jest.fn().mockResolvedValue(undefined);
    const withCustomerId = { ...baseEntry, customerId: '1.1.2.2' };
    const prisma = {
      createdItemMapping: { findUnique: jest.fn().mockResolvedValue(null) },
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', dryRunDiff: [withCustomerId] }),
        update,
      },
    };
    const service = new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');

    const result = await service.editDiffEntry('job-1', 'n0', { title: 'New' });

    expect(result[0].customerId).toBe('1.1.2.2');
  });

  it('rejects editing a reuse entry', async () => {
    const reuseEntry = { ...baseEntry, action: 'reuse', existingAdoId: 42 };
    const updateMany = jest.fn();
    const prisma = {
      createdItemMapping: { findUnique: jest.fn().mockResolvedValue(null) },
      job: { findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', dryRunDiff: [reuseEntry] }), updateMany },
    };
    const service = new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');

    await expect(service.editDiffEntry('job-1', 'n0', { title: 'New' })).rejects.toThrow('only create entries can be edited');
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('preserves description when only title is supplied in the patch', async () => {
    const update = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      createdItemMapping: { findUnique: jest.fn().mockResolvedValue(null) },
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', dryRunDiff: [baseEntry] }),
        update,
      },
    };
    const service = new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');

    const result = await service.editDiffEntry('job-1', 'n0', { title: 'New Title' });

    expect(result[0].title).toBe('New Title');
    expect(result[0].description).toBe('Old desc');
  });

  // The HTTP controller extracts title/description independently via
  // @Body('title')/@Body('description'), so a PATCH body that omits
  // `description` still produces a patch object with an explicit
  // `description: undefined` key (JS shorthand property syntax always
  // creates the key). This reproduces that exact shape to guard against
  // the service clobbering an existing description with undefined.
  it('does not clobber description with an explicit undefined value from the controller', async () => {
    const update = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      createdItemMapping: { findUnique: jest.fn().mockResolvedValue(null) },
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', dryRunDiff: [baseEntry] }),
        update,
      },
    };
    const service = new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');

    const result = await service.editDiffEntry('job-1', 'n0', { title: 'New Title', description: undefined });

    expect(result[0].title).toBe('New Title');
    expect(result[0].description).toBe('Old desc');
  });

  // CR-7d rescore: a description edit invalidates the PREVIOUS score's
  // grounding text -- the gauge must go Stale, not keep looking fresh.
  it('marks qualityStale when the description changes on an already-scored entry', async () => {
    const scoredEntry = { ...baseEntry, qualityScore: 60, qualityCategoryScores: { clarity: 60 } };
    const update = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      createdItemMapping: { findUnique: jest.fn().mockResolvedValue(null) },
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', diffVersion: 0, dryRunDiff: [scoredEntry] }),
        update,
      },
    };
    const service = new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');

    const result = await service.editDiffEntry('job-1', 'n0', { description: 'New desc' });

    expect(result[0].qualityStale).toBe(true);
    expect(result[0].qualityScore).toBe(60); // last-known number is KEPT, never zeroed
  });

  it('does not mark qualityStale when only title changes -- scoring judges description text only', async () => {
    const scoredEntry = { ...baseEntry, qualityScore: 60, qualityCategoryScores: { clarity: 60 } };
    const update = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      createdItemMapping: { findUnique: jest.fn().mockResolvedValue(null) },
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', diffVersion: 0, dryRunDiff: [scoredEntry] }),
        update,
      },
    };
    const service = new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');

    const result = await service.editDiffEntry('job-1', 'n0', { title: 'New Title' });

    expect(result[0].qualityStale).toBeUndefined();
  });

  it('does not mark qualityStale on a description change when the entry was never scored', async () => {
    const update = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      createdItemMapping: { findUnique: jest.fn().mockResolvedValue(null) },
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', diffVersion: 0, dryRunDiff: [baseEntry] }),
        update,
      },
    };
    const service = new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');

    const result = await service.editDiffEntry('job-1', 'n0', { description: 'New desc' });

    expect(result[0].qualityStale).toBeUndefined();
  });

  it('does not mark qualityStale when the new description is identical to the old one', async () => {
    const scoredEntry = { ...baseEntry, qualityScore: 60 };
    const update = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      createdItemMapping: { findUnique: jest.fn().mockResolvedValue(null) },
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', diffVersion: 0, dryRunDiff: [scoredEntry] }),
        update,
      },
    };
    const service = new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');

    const result = await service.editDiffEntry('job-1', 'n0', { description: 'Old desc' });

    expect(result[0].qualityStale).toBeUndefined();
  });

  it('re-reads and re-applies its patch when a concurrent write landed first -- the other client\'s edit survives', async () => {
    // Client A excluded a DIFFERENT node (n1) and bumped the row to
    // diffVersion 1 between this call's read and its write. This edit of
    // n0's title must be re-applied on top of A's array, not overwrite it.
    const n0 = { ...baseEntry };
    const n1 = { localId: 'n1', parentLocalId: null, type: 'Requirement', title: 'Other', description: 'other desc', action: 'create', existingAdoId: null, sourceHash: 'h1', customerId: null };
    const updateMany = jest
      .fn()
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 1 });
    const findUnique = jest
      .fn()
      .mockResolvedValueOnce({ id: 'job-1', status: 'diff_ready', diffVersion: 0, dryRunDiff: [{ ...n0 }, { ...n1 }] })
      .mockResolvedValueOnce({ id: 'job-1', status: 'diff_ready', diffVersion: 1, dryRunDiff: [{ ...n0 }, { ...n1, excluded: true }] });
    const service = new JobsService({ job: { findUnique, updateMany }, createdItemMapping: { findUnique: jest.fn().mockResolvedValue(null) } } as any, {} as any, {} as any, {} as any, 'redis://unused');

    const result = await service.editDiffEntry('job-1', 'n0', { title: 'New title' });

    expect(updateMany).toHaveBeenCalledTimes(2);
    expect(updateMany.mock.calls[0][0].where).toEqual({ id: 'job-1', status: 'diff_ready', diffVersion: 0 });
    expect(updateMany.mock.calls[1][0].where).toEqual({ id: 'job-1', status: 'diff_ready', diffVersion: 1 });
    expect(result.find((e) => e.localId === 'n0')!.title).toBe('New title');
    expect(result.find((e) => e.localId === 'n1')!.excluded).toBe(true);
  });

  it('recomputes qualityStale against the freshly-read description on a retry, not the stale one', async () => {
    // The staleness rule (CR-7d) is "only a real description CHANGE marks
    // the gauge stale." On a retry that rule must be re-evaluated against
    // whatever the winning writer left behind: here client A already set
    // n0's description to the exact text this patch is trying to write, so
    // by the time this call's retry runs there is no longer any change to
    // mark stale -- and qualityStale must stay false.
    const scored = { ...baseEntry, description: 'old desc', qualityScore: 40 };
    const updateMany = jest
      .fn()
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 1 });
    const findUnique = jest
      .fn()
      .mockResolvedValueOnce({ id: 'job-1', status: 'diff_ready', diffVersion: 0, dryRunDiff: [{ ...scored }] })
      .mockResolvedValueOnce({ id: 'job-1', status: 'diff_ready', diffVersion: 1, dryRunDiff: [{ ...scored, description: 'new desc' }] });
    const service = new JobsService({ job: { findUnique, updateMany }, createdItemMapping: { findUnique: jest.fn().mockResolvedValue(null) } } as any, {} as any, {} as any, {} as any, 'redis://unused');

    const result = await service.editDiffEntry('job-1', 'n0', { description: 'new desc' });

    expect(result[0].description).toBe('new desc');
    expect(result[0].qualityStale).toBeUndefined();
  });
});

describe('JobsService.editDiffEntry / setProposalAccepted -- already-written entries (WG group C)', () => {
  const create = (localId: string, extra: object = {}) => ({
    localId, parentLocalId: null, type: 'Requirement', title: localId, description: 'd', action: 'create',
    existingAdoId: null, sourceHash: `h-${localId}`, customerId: null, ...extra,
  });
  const withProposal = (localId: string) =>
    create(localId, { proposal: { kind: 'criteria', text: 'AC' }, proposalAccepted: false });
  const makeService = (diff: object[], writtenLocalIds: string[]) => {
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const findUnique = jest.fn().mockImplementation(({ where }: any) =>
      Promise.resolve(writtenLocalIds.includes(where.jobId_localId.localId) ? { jobId: 'job-1', localId: where.jobId_localId.localId, adoWorkItemId: 9, linked: false } : null));
    const prisma = {
      job: { updateMany, findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', diffVersion: 3, dryRunDiff: diff }) },
      createdItemMapping: { findUnique },
    };
    return { service: new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused'), prisma, updateMany, findUnique };
  };

  it('setProposalAccepted 400s for an entry with a CreatedItemMapping row', async () => {
    const { service, findUnique } = makeService([withProposal('n0')], ['n0']);

    await expect(service.setProposalAccepted('job-1', 'n0', true)).rejects.toThrow(BadRequestException);
    await expect(service.setProposalAccepted('job-1', 'n0', true)).rejects.toThrow(/already written to Azure DevOps/);
    expect(findUnique).toHaveBeenCalledWith({ where: { jobId_localId: { jobId: 'job-1', localId: 'n0' } } });
  });

  it('editDiffEntry 400s for an entry with a CreatedItemMapping row', async () => {
    const { service } = makeService([create('n0')], ['n0']);

    await expect(service.editDiffEntry('job-1', 'n0', { title: 'New' })).rejects.toThrow(BadRequestException);
    await expect(service.editDiffEntry('job-1', 'n0', { title: 'New' })).rejects.toThrow(/already written to Azure DevOps/);
  });

  it('both still succeed for an unwritten create entry on a job that already has other mappings', async () => {
    const { service } = makeService([withProposal('n0'), withProposal('n1')], ['n0']);

    const accepted = await service.setProposalAccepted('job-1', 'n1', true);
    expect(accepted.find((e) => e.localId === 'n1')?.proposalAccepted).toBe(true);
    const edited = await service.editDiffEntry('job-1', 'n1', { title: 'New' });
    expect(edited.find((e) => e.localId === 'n1')?.title).toBe('New');
  });

  it('a 400 here leaves dryRunDiff and diffVersion untouched', async () => {
    const { service, updateMany, prisma } = makeService([withProposal('n0')], ['n0']);

    await expect(service.setProposalAccepted('job-1', 'n0', true)).rejects.toThrow(BadRequestException);
    await expect(service.editDiffEntry('job-1', 'n0', { title: 'New' })).rejects.toThrow(BadRequestException);

    expect(updateMany).not.toHaveBeenCalled();
    expect(prisma.job.findUnique).not.toHaveBeenCalled();
  });
});

describe('JobsService.rescoreDiffEntry', () => {
  const staleEntry = {
    localId: 'n0', parentLocalId: null, type: 'Requirement', title: 'Old', description: 'The system shall be fast.',
    action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null,
    qualityScore: 40, qualityIssues: ['vague_term'], qualityCategoryScores: { clarity: 20 }, qualityStale: true,
  };

  it('rescores against the entry\'s OWN existing category keys, forcing the same rubric', async () => {
    const update = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', userId: 'user-1', model: 'qwen3.6:35b', dryRunDiff: [staleEntry] }),
        update,
      },
    };
    const scoreItem = jest.fn().mockResolvedValue({ qualityScore: 80, qualityIssues: [], qualityCategoryScores: { clarity: 80 } });
    const service = new JobsService(prisma as any, {} as any, {} as any, { scoreItem } as any, 'redis://unused');

    const result = await service.rescoreDiffEntry('job-1', 'n0');

    expect(scoreItem).toHaveBeenCalledWith('The system shall be fast.', ['clarity'], 'user-1', 'qwen3.6:35b', { parents: [], children: [] });
    expect(result[0].qualityScore).toBe(80);
    expect(result[0].qualityCategoryScores).toEqual({ clarity: 80 });
    expect(result[0].qualityStale).toBe(false);
  });

  it('sends the entry\'s parents and children with it (owner rule, 2026-12-16)', async () => {
    const parent = { ...staleEntry, localId: 'f0', parentLocalId: null, type: 'Feature', title: 'Speed', description: 'Speed feature.' };
    const child = { ...staleEntry, localId: 'c0', parentLocalId: 'n0', title: 'Child', description: 'Child text.' };
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', userId: 'user-1', model: 'm', dryRunDiff: [parent, { ...staleEntry, parentLocalId: 'f0' }, child],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
    };
    const scoreItem = jest.fn().mockResolvedValue({ qualityScore: 80, qualityIssues: [], qualityCategoryScores: { clarity: 80 } });
    const service = new JobsService(prisma as any, {} as any, {} as any, { scoreItem } as any, 'redis://unused');

    await service.rescoreDiffEntry('job-1', 'n0');

    expect(scoreItem.mock.calls[0][4]).toEqual({
      parents: [{ type: 'Feature', title: 'Speed', text: 'Speed feature.' }],
      children: [{ type: 'Requirement', title: 'Child', text: 'Child text.' }],
    });
  });

  it('a rescore stores the fresh check results and weights, never the pre-edit text\'s (grading by checks, 2026-12-15)', async () => {
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', userId: 'user-1', model: 'm',
          dryRunDiff: [{ ...staleEntry, qualityChecks: [{ category: 'clarity', kind: 'judgment', question: 'Old?', codeId: null, verdict: 'fail', evidence: '' }] }],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
    };
    const fresh = [{ category: 'clarity', kind: 'judgment', question: 'One reading?', codeId: null, verdict: 'pass', evidence: 'shall' }];
    const scoreItem = jest.fn().mockResolvedValue({
      qualityScore: 80, qualityIssues: [], qualityCategoryScores: { clarity: 80 }, qualityChecks: fresh, qualityCategoryWeights: { clarity: 2 },
    });
    const service = new JobsService(prisma as any, {} as any, {} as any, { scoreItem } as any, 'redis://unused');

    const result = await service.rescoreDiffEntry('job-1', 'n0');

    expect(result[0].qualityChecks).toEqual(fresh);
    expect(result[0].qualityCategoryWeights).toEqual({ clarity: 2 });
  });

  it('a rescore not graded by checks clears the earlier check results', async () => {
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', userId: 'user-1', model: 'm',
          dryRunDiff: [{ ...staleEntry, qualityChecks: [{ category: 'clarity', kind: 'judgment', question: 'Old?', codeId: null, verdict: 'fail', evidence: '' }] }],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
    };
    const scoreItem = jest.fn().mockResolvedValue({ qualityScore: 80, qualityIssues: [], qualityCategoryScores: { clarity: 80 } });
    const service = new JobsService(prisma as any, {} as any, {} as any, { scoreItem } as any, 'redis://unused');
    const result = await service.rescoreDiffEntry('job-1', 'n0');
    expect(result[0].qualityChecks).toBeNull();
  });

  it('says there is no quality score, before any model call, when the job\'s checklist has no quality category (P0, 2026-12-14)', async () => {
    const gateOnly = { ...staleEntry, qualityScore: null, qualityCategoryScores: { completeness_as_requirement: 100 } };
    const prisma = { job: { updateMany: jest.fn(), findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', userId: 'user-1', model: 'm', dryRunDiff: [gateOnly] }), update: jest.fn() } };
    const scoreItem = jest.fn();
    const service = new JobsService(prisma as any, {} as any, {} as any, { scoreItem } as any, 'redis://unused');
    await expect(service.rescoreDiffEntry('job-1', 'n0')).rejects.toMatchObject({ status: 422, response: expect.objectContaining({ code: 'no_quality_categories' }) });
    expect(scoreItem).not.toHaveBeenCalled();
    expect(prisma.job.update).not.toHaveBeenCalled();
  });

  it('says the same when the scorer answers with only the completeness check and no score', async () => {
    const prisma = { job: { updateMany: jest.fn(), findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', userId: 'user-1', model: 'm', dryRunDiff: [{ ...staleEntry, qualityCategoryScores: null }] }), update: jest.fn() } };
    const scoreItem = jest.fn().mockResolvedValue({ qualityScore: null, qualityIssues: [], qualityCategoryScores: { completeness_as_requirement: 100 } });
    const service = new JobsService(prisma as any, {} as any, {} as any, { scoreItem } as any, 'redis://unused');
    await expect(service.rescoreDiffEntry('job-1', 'n0')).rejects.toMatchObject({ status: 422 });
    expect(prisma.job.update).not.toHaveBeenCalled();
  });

  it('persists the fresh qualityConfidence returned by a rescore', async () => {
    // A rescore that comes back low-confidence must re-flag the entry -- the
    // reviewer edited the text, the model is now unsure, and the "Needs
    // review" filter is exactly where that item belongs.
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', userId: 'user-1', model: 'qwen3.6:35b', dryRunDiff: [staleEntry] }),
        update: jest.fn().mockResolvedValue(undefined),
      },
    };
    const scoreItem = jest.fn().mockResolvedValue({
      qualityScore: 88, qualityIssues: [], qualityCategoryScores: { clarity: 88 }, qualityConfidence: 'low',
    });
    const service = new JobsService(prisma as any, {} as any, {} as any, { scoreItem } as any, 'redis://unused');

    const diff = await service.rescoreDiffEntry('job-1', 'n0');

    const entry = diff.find((e) => e.localId === 'n0')!;
    expect(entry.qualityConfidence).toBe('low');
    expect(entry.qualityScore).toBe(88);
    expect(entry.qualityStale).toBe(false);
    expect(isFlaggedDiffEntry(entry)).toBe(true);
  });

  it('falls back to null instead of passing through an unexpected qualityConfidence value', async () => {
    // M3: IngestionHttpClient.scoreItem's return type only declares
    // qualityConfidence as `string | null` -- a runtime narrow, not a bare
    // cast, must reject anything outside 'high'/'medium'/'low' rather than
    // silently persisting it as a false-typed literal (which
    // isFlaggedDiffEntry would then read as "not low", a silently unflagged
    // item).
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', userId: 'user-1', model: 'qwen3.6:35b', dryRunDiff: [staleEntry] }),
        update: jest.fn().mockResolvedValue(undefined),
      },
    };
    const scoreItem = jest.fn().mockResolvedValue({
      qualityScore: 88, qualityIssues: [], qualityCategoryScores: { clarity: 88 }, qualityConfidence: 'bogus',
    });
    const service = new JobsService(prisma as any, {} as any, {} as any, { scoreItem } as any, 'redis://unused');

    const diff = await service.rescoreDiffEntry('job-1', 'n0');

    const entry = diff.find((e) => e.localId === 'n0')!;
    expect(entry.qualityConfidence).toBeNull();
  });

  it('leaves qualityCategoryChecklist untouched across a rescore -- ingestion has no fresher citation text to offer', async () => {
    // The rescore rubric is forced to the SAME category keys (see
    // resolveCategoryChecklist above), so the entry's EXISTING checklist
    // citation text is still accurate for them -- ingestion's /score-item
    // route only ever receives category NAMES, never the raw KB definition
    // text, so there is nothing new to overwrite it with.
    const entryWithChecklist = {
      ...staleEntry,
      qualityCategoryChecklist: { clarity: 'Per your organization\'s document: "Wording is unambiguous."' },
    };
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', userId: 'user-1', model: 'qwen3.6:35b', dryRunDiff: [entryWithChecklist] }),
        update: jest.fn().mockResolvedValue(undefined),
      },
    };
    const scoreItem = jest.fn().mockResolvedValue({ qualityScore: 80, qualityIssues: [], qualityCategoryScores: { clarity: 80 } });
    const service = new JobsService(prisma as any, {} as any, {} as any, { scoreItem } as any, 'redis://unused');

    const result = await service.rescoreDiffEntry('job-1', 'n0');

    expect(result[0].qualityCategoryChecklist).toEqual({
      clarity: 'Per your organization\'s document: "Wording is unambiguous."',
    });
  });

  it('passes null as the category checklist when the entry has no existing category breakdown and no scored sibling exists', async () => {
    const neverScored = { ...staleEntry, qualityScore: null, qualityCategoryScores: null, qualityStale: undefined };
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', userId: null, model: null, dryRunDiff: [neverScored] }),
        update: jest.fn().mockResolvedValue(undefined),
      },
    };
    const scoreItem = jest.fn().mockResolvedValue({ qualityScore: 50, qualityIssues: [], qualityCategoryScores: null });
    const service = new JobsService(prisma as any, {} as any, {} as any, { scoreItem } as any, 'redis://unused');

    await service.rescoreDiffEntry('job-1', 'n0');

    expect(scoreItem).toHaveBeenCalledWith('The system shall be fast.', null, undefined, undefined, expect.anything());
  });

  // DESIGN.md §11.4.4 flags persisting the document-wide category_checklist
  // as a prerequisite so a rescore never compares two different rubrics --
  // a same-job sibling's own already-persisted qualityCategoryScores keys
  // achieve the identical guarantee without a new DB column, since one
  // whole-document scoring pass applies the SAME checklist to every
  // Requirement node in it (scoring.py's _score_all_requirements).
  it('falls back to a scored SIBLING Requirement\'s category keys when this entry has none of its own', async () => {
    const ownNeverScored = { ...staleEntry, localId: 'n0', qualityScore: null, qualityCategoryScores: null, qualityStale: undefined };
    const scoredSibling = { ...staleEntry, localId: 'n1', qualityCategoryScores: { Necessary: 90, Verifiable: 70 } };
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', userId: 'user-1', model: null, dryRunDiff: [ownNeverScored, scoredSibling] }),
        update: jest.fn().mockResolvedValue(undefined),
      },
    };
    const scoreItem = jest.fn().mockResolvedValue({ qualityScore: 50, qualityIssues: [], qualityCategoryScores: { Necessary: 60, Verifiable: 55 } });
    const service = new JobsService(prisma as any, {} as any, {} as any, { scoreItem } as any, 'redis://unused');

    await service.rescoreDiffEntry('job-1', 'n0');

    expect(scoreItem).toHaveBeenCalledWith('The system shall be fast.', ['Necessary', 'Verifiable'], 'user-1', undefined, expect.anything());
  });

  it('rejects rescoring a non-create entry', async () => {
    const reuseEntry = { ...staleEntry, action: 'reuse', existingAdoId: 42 };
    const prisma = {
      job: { findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', dryRunDiff: [reuseEntry] }) },
    };
    const scoreItem = jest.fn();
    const service = new JobsService(prisma as any, {} as any, {} as any, { scoreItem } as any, 'redis://unused');

    await expect(service.rescoreDiffEntry('job-1', 'n0')).rejects.toThrow('only create entries can be rescored');
    expect(scoreItem).not.toHaveBeenCalled();
  });

  it('rejects rescoring a non-Requirement entry -- Epic/Feature use a separate rubric with no single-item endpoint', async () => {
    const epicEntry = { ...staleEntry, type: 'Epic' };
    const prisma = {
      job: { findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', dryRunDiff: [epicEntry] }) },
    };
    const scoreItem = jest.fn();
    const service = new JobsService(prisma as any, {} as any, {} as any, { scoreItem } as any, 'redis://unused');

    await expect(service.rescoreDiffEntry('job-1', 'n0')).rejects.toThrow('only Requirement entries can be rescored');
    expect(scoreItem).not.toHaveBeenCalled();
  });

  it('propagates an ingestion failure and never writes a fabricated fresh score', async () => {
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const prisma = {
      job: {
        updateMany,
        findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', userId: 'user-1', model: null, dryRunDiff: [staleEntry] }),
      },
    };
    const scoreItem = jest.fn().mockRejectedValue(new Error('ingestion unreachable'));
    const service = new JobsService(prisma as any, {} as any, {} as any, { scoreItem } as any, 'redis://unused');

    await expect(service.rescoreDiffEntry('job-1', 'n0')).rejects.toThrow('ingestion unreachable');
    expect(updateMany).not.toHaveBeenCalled();
  });

  // Confirmed real bug found+fixed during the review-fix pass: a bare
  // IngestionHttpError (not a NestJS HttpException) reaching the default
  // exception filter surfaced as a generic, undiagnosable 500 -- this route
  // is the first diff-mutation route with an inline external HTTP
  // dependency in its own request/response cycle, unlike editDiffEntry/
  // addDiffEntry (pure DB/array operations, nothing to fail this way).
  it('maps a real IngestionHttpError to a BadGatewayException, preserving the real reason', async () => {
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const prisma = {
      job: {
        updateMany,
        findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', userId: 'user-1', model: null, dryRunDiff: [staleEntry] }),
      },
    };
    const scoreItem = jest.fn().mockRejectedValue(new IngestionHttpError(503, 'Ingestion /score-item request failed: LLM backend unreachable'));
    const service = new JobsService(prisma as any, {} as any, {} as any, { scoreItem } as any, 'redis://unused');

    await expect(service.rescoreDiffEntry('job-1', 'n0')).rejects.toThrow(BadGatewayException);
    await expect(service.rescoreDiffEntry('job-1', 'n0')).rejects.toThrow('LLM backend unreachable');
    expect(updateMany).not.toHaveBeenCalled();
  });

  // Confirmed real bug found+fixed during the review-fix pass: ingestion's
  // /score-item can return a real HTTP 200 with quality_score: null (the
  // LLM response was missing/malformed for this one item -- the same
  // tolerant-parse path the batch scorer already warns on, see
  // scoring.py's score_single_requirement_text). That is NOT a network
  // failure, but it IS a failed rescore from this entry's point of view --
  // writing it through unconditionally would silently destroy the entry's
  // last real score and clear qualityStale, violating DESIGN.md §11.4.4's
  // "a failed rescore must never launder a stale number into a
  // fresh-looking one." Untested before this fix.
  it('treats a 200-OK-but-null rescore result as a failure -- never overwrites the last real score', async () => {
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const prisma = {
      job: {
        updateMany,
        findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', userId: 'user-1', model: null, dryRunDiff: [staleEntry] }),
      },
    };
    const scoreItem = jest.fn().mockResolvedValue({ qualityScore: null, qualityIssues: [], qualityCategoryScores: null });
    const service = new JobsService(prisma as any, {} as any, {} as any, { scoreItem } as any, 'redis://unused');

    await expect(service.rescoreDiffEntry('job-1', 'n0')).rejects.toThrow(BadGatewayException);
    // The entry (and its qualityStale flag) is never written -- the old
    // score of 40 stays exactly as it was, not overwritten with null.
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('rejects when the job is not in a diff-editable state', async () => {
    const prisma = {
      job: { findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'confirmed', dryRunDiff: [staleEntry] }) },
    };
    const service = new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');

    await expect(service.rescoreDiffEntry('job-1', 'n0')).rejects.toThrow('not in a diff-editable state');
  });

  it('calls ingestion exactly once across a lost race and re-applies the same score to the fresh array', async () => {
    // The retry must NOT re-run the LLM call: it costs money, takes
    // seconds, and can return a DIFFERENT score per invocation, which
    // would make the persisted number depend on retry luck. The score is
    // obtained once, before the guarded write; only the re-apply retries.
    const scoredEntry = { ...staleEntry };
    const other = { localId: 'n1', parentLocalId: null, type: 'Requirement', title: 'Other', description: 'other', action: 'create', existingAdoId: null, sourceHash: 'h1', customerId: null };
    const updateMany = jest
      .fn()
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 1 });
    const findUnique = jest
      .fn()
      // Phase 1's unguarded validation/context read.
      .mockResolvedValueOnce({ id: 'job-1', status: 'diff_ready', userId: 'user-1', model: null, diffVersion: 0, dryRunDiff: [{ ...scoredEntry }, { ...other }] })
      // The guarded read for attempt 1.
      .mockResolvedValueOnce({ id: 'job-1', status: 'diff_ready', userId: 'user-1', model: null, diffVersion: 0, dryRunDiff: [{ ...scoredEntry }, { ...other }] })
      // Attempt 2 sees what the other client landed on n1.
      .mockResolvedValueOnce({ id: 'job-1', status: 'diff_ready', userId: 'user-1', model: null, diffVersion: 1, dryRunDiff: [{ ...scoredEntry }, { ...other, excluded: true }] });
    const scoreItem = jest.fn().mockResolvedValue({ qualityScore: 82, qualityIssues: [], qualityCategoryScores: { clarity: 90 } });
    const service = new JobsService({ job: { findUnique, updateMany } } as any, {} as any, {} as any, { scoreItem } as any, 'redis://unused');

    const result = await service.rescoreDiffEntry('job-1', 'n0');

    // The whole point of hoisting the call out of the retried region.
    expect(scoreItem).toHaveBeenCalledTimes(1);
    expect(updateMany).toHaveBeenCalledTimes(2);
    expect(updateMany.mock.calls[0][0].where).toEqual({ id: 'job-1', status: 'diff_ready', diffVersion: 0 });
    expect(updateMany.mock.calls[1][0].where).toEqual({ id: 'job-1', status: 'diff_ready', diffVersion: 1 });
    const rescored = result.find((e) => e.localId === 'n0')!;
    expect(rescored.qualityScore).toBe(82);
    expect(rescored.qualityStale).toBe(false);
    // The other client's edit survives.
    expect(result.find((e) => e.localId === 'n1')!.excluded).toBe(true);
  });

  // SWEEP.md 8a review (M1): the mutator re-validates localId / action /
  // type against the freshly-read array, but NOT the description -- the one
  // thing the score is actually ABOUT. The /score-item call takes seconds;
  // a concurrent editDiffEntry landing in that window means the returned
  // number judged text that is no longer there, and writing it with
  // qualityStale: false launders a stale score as fresh -- precisely what
  // DESIGN.md §11.4.4 forbids ("a failed rescore must never launder a stale
  // number into a fresh-looking one"), and what the BadGateway-on-null-score
  // path above already protects against for the other failure mode.
  it('refuses to write the score when the description changed while the LLM call was in flight', async () => {
    const findUnique = jest
      .fn()
      // Phase 1 reads the description that is actually sent to the LLM.
      .mockResolvedValueOnce({ id: 'job-1', status: 'diff_ready', userId: 'user-1', model: null, diffVersion: 0, dryRunDiff: [{ ...staleEntry, description: 'the text that was scored' }] })
      // Another client edited the description while /score-item was in
      // flight. Same localId, still a create Requirement -- every existing
      // re-validation passes; only the description tells them apart.
      .mockResolvedValueOnce({ id: 'job-1', status: 'diff_ready', userId: 'user-1', model: null, diffVersion: 1, dryRunDiff: [{ ...staleEntry, description: 'edited out from under the rescore' }] });
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const scoreItem = jest.fn().mockResolvedValue({ qualityScore: 91, qualityIssues: [], qualityCategoryScores: { clarity: 95 } });
    const service = new JobsService({ job: { findUnique, updateMany } } as any, {} as any, {} as any, { scoreItem } as any, 'redis://unused');

    const err = await service.rescoreDiffEntry('job-1', 'n0').then(() => null, (e: Error) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err!.message).toContain('The description changed while the rescore was in flight');
    // The LLM was asked about the ORIGINAL text, and the stale score for it
    // never reached the database -- the entry keeps its old score and its
    // qualityStale flag.
    expect(scoreItem.mock.calls[0][0]).toBe('the text that was scored');
    expect(updateMany).not.toHaveBeenCalled();
  });
});

describe('JobsService.addDiffEntry', () => {
  const parent = { localId: 'n0', parentLocalId: null, type: 'Feature', title: 'Parent', description: 'd0', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null, childType: 'Requirement' };

  it('appends a new create entry with sha256(description) as sourceHash, for a matching BASELINE childType', async () => {
    const update = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', mode: 'baseline', dryRunDiff: [parent] }),
        update,
      },
    };
    const service = new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');

    const result = await service.addDiffEntry('job-1', { parentLocalId: 'n0', type: 'Requirement', title: 'New Req', description: 'New desc' });

    expect(result).toHaveLength(2);
    const added = result[1];
    expect(added.action).toBe('create');
    expect(added.parentLocalId).toBe('n0');
    expect(added.isManual).toBe(true);
    expect(added.childType).toBeNull();
    const crypto = require('crypto');
    expect(added.sourceHash).toBe(crypto.createHash('sha256').update('New desc').digest('hex'));
  });

  it('rejects a BASELINE add whose type does not match the parent childType', async () => {
    const prisma = {
      job: { findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', mode: 'baseline', dryRunDiff: [parent] }) },
    };
    const service = new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');

    await expect(
      service.addDiffEntry('job-1', { parentLocalId: 'n0', type: 'Feature', title: 'X', description: 'Y' }),
    ).rejects.toThrow('does not match');
  });

  it('accepts a SURVEY add whose category can nest under the parent category (repeat-tier)', async () => {
    // parent.type is 'Feature' -- canNest allows Feature-under-Feature
    // (repeat tier) and Requirement-under-Feature (advance one tier).
    const surveyParent = { ...parent, childType: null };
    const update = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', mode: 'survey', dryRunDiff: [surveyParent] }),
        update,
      },
    };
    const service = new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');

    const result = await service.addDiffEntry('job-1', { parentLocalId: 'n0', type: 'Requirement', title: 'X', description: 'Y' });

    expect(result[1].type).toBe('Requirement');
  });

  // CR: reparent -- this test previously asserted the OLD, buggy behavior
  // (any of Epic/Feature/Requirement accepted under ANY parent, with no
  // relationship to the parent's own type). That was the exact hole
  // jobs.service.ts:659-661 left open -- a SURVEY job could add an Epic as
  // a child of a Requirement. Now asserts the fix: an Epic cannot be added
  // under a Feature parent (moving backward a tier is never legal).
  it('rejects a SURVEY add that would move backward a tier', async () => {
    const surveyParent = { ...parent, childType: null }; // type: 'Feature'
    const prisma = {
      job: { findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', mode: 'survey', dryRunDiff: [surveyParent] }) },
    };
    const service = new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');

    await expect(
      service.addDiffEntry('job-1', { parentLocalId: 'n0', type: 'Epic', title: 'X', description: 'Y' }),
    ).rejects.toThrow('cannot be added under');
  });

  it('rejects an invalid type for a SURVEY job', async () => {
    const surveyParent = { ...parent, childType: null };
    const prisma = {
      job: { findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', mode: 'survey', dryRunDiff: [surveyParent] }) },
    };
    const service = new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');

    await expect(
      service.addDiffEntry('job-1', { parentLocalId: 'n0', type: 'Bug', title: 'X', description: 'Y' }),
    ).rejects.toThrow('cannot be added under');
  });

  // CR: reparent -- the isManual-parent restriction previously applied
  // uniformly to BASELINE and SURVEY. It is now scoped to BASELINE only
  // (see addDiffEntry's own comment: a manual entry's childType is always
  // null, so BASELINE could never match it anyway and the guard exists
  // purely to give an honest error there). SURVEY mode now allows this --
  // it's the plan's own headline scenario: create a manual Epic to house
  // orphaned Features, then add a Feature under it.
  it('allows adding a child under a manually-added parent in a SURVEY job', async () => {
    const manualParent = { ...parent, isManual: true, childType: null }; // type: 'Feature'
    const update = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', mode: 'survey', dryRunDiff: [manualParent] }),
        update,
      },
    };
    const service = new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');

    const result = await service.addDiffEntry('job-1', { parentLocalId: 'n0', type: 'Requirement', title: 'X', description: 'Y' });

    expect(result[1].parentLocalId).toBe('n0');
  });

  it('still rejects adding under a manually-added parent in a BASELINE job, with an honest error', async () => {
    const manualParent = { ...parent, isManual: true, childType: null };
    const prisma = {
      job: { findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', mode: 'baseline', dryRunDiff: [manualParent] }) },
    };
    const service = new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');

    await expect(
      service.addDiffEntry('job-1', { parentLocalId: 'n0', type: 'Requirement', title: 'X', description: 'Y' }),
    ).rejects.toThrow('manually-added');
  });

  // CR: reparent -- root-level creation. AddChildForm's parent field offers
  // "Top level" as a real option (allowRoot via canBeRoot), which requires
  // the endpoint to accept an explicit null parentLocalId, not just reject
  // it as a missing field the way the pre-reparent version did.
  it('allows creating a root-level Epic in a SURVEY job (null parentLocalId)', async () => {
    const update = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', mode: 'survey', dryRunDiff: [] }),
        update,
      },
    };
    const service = new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');

    const result = await service.addDiffEntry('job-1', { parentLocalId: null, type: 'Epic', title: 'New Epic', description: 'Y' });

    expect(result[0].parentLocalId).toBeNull();
    expect(result[0].type).toBe('Epic');
  });

  it('rejects a root-level Feature in a SURVEY job when an Epic already exists', async () => {
    const epic = { ...parent, localId: 'e0', type: 'Epic' };
    const prisma = {
      job: { findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', mode: 'survey', dryRunDiff: [epic] }) },
    };
    const service = new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');

    await expect(
      service.addDiffEntry('job-1', { parentLocalId: null, type: 'Feature', title: 'X', description: 'Y' }),
    ).rejects.toThrow('top-level');
  });

  it('allows a root-level Feature in a SURVEY job when no Epic exists yet', async () => {
    const update = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', diffVersion: 0, mode: 'survey', dryRunDiff: [] }),
        update,
      },
    };
    const service = new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');

    const result = await service.addDiffEntry('job-1', { parentLocalId: null, type: 'Feature', title: 'X', description: 'Y' });

    expect(result[0].parentLocalId).toBeNull();
  });

  it('rejects a root-level Requirement in a SURVEY job -- Requirement can never be a root', async () => {
    const prisma = {
      job: { findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', mode: 'survey', dryRunDiff: [] }) },
    };
    const service = new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');

    await expect(
      service.addDiffEntry('job-1', { parentLocalId: null, type: 'Requirement', title: 'X', description: 'Y' }),
    ).rejects.toThrow('top-level');
  });

  it('rejects a null parentLocalId in a BASELINE job -- BASELINE has no root-creation concept', async () => {
    const prisma = {
      job: { findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', mode: 'baseline', dryRunDiff: [] }) },
    };
    const service = new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');

    await expect(
      service.addDiffEntry('job-1', { parentLocalId: null, type: 'Epic', title: 'X', description: 'Y' }),
    ).rejects.toThrow('existing parent');
  });

  it('re-appends against the fresh array when a concurrent write landed first -- the other client\'s new entry survives', async () => {
    // Client A added its own child and bumped the row to diffVersion 1
    // between this call's read and its write. This add must land ON TOP of
    // A's array -- the pre-fix behavior overwrote it, so A's brand-new item
    // vanished from the review tree while A's request had returned 200.
    const epic = { localId: 'e1', parentLocalId: null, type: 'Epic', title: 'Epic', description: 'd', action: 'create', existingAdoId: null, sourceHash: 'h1', customerId: null };
    const clientAsAdd = { localId: 'manual-1-111', parentLocalId: 'e1', type: 'Feature', title: 'client A feature', description: 'a', action: 'create', existingAdoId: null, sourceHash: 'ha', customerId: null, isManual: true };
    const updateMany = jest
      .fn()
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 1 });
    const findUnique = jest
      .fn()
      .mockResolvedValueOnce({ id: 'job-1', status: 'diff_ready', mode: 'survey', diffVersion: 0, dryRunDiff: [{ ...epic }] })
      .mockResolvedValueOnce({ id: 'job-1', status: 'diff_ready', mode: 'survey', diffVersion: 1, dryRunDiff: [{ ...epic }, { ...clientAsAdd }] });
    const service = new JobsService({ job: { findUnique, updateMany } } as any, {} as any, {} as any, {} as any, 'redis://unused');

    const result = await service.addDiffEntry('job-1', { parentLocalId: 'e1', type: 'Feature', title: 'client B feature', description: 'b' });

    expect(updateMany).toHaveBeenCalledTimes(2);
    expect(updateMany.mock.calls[0][0].where).toEqual({ id: 'job-1', status: 'diff_ready', diffVersion: 0 });
    expect(updateMany.mock.calls[1][0].where).toEqual({ id: 'job-1', status: 'diff_ready', diffVersion: 1 });
    // Three entries, not two: the epic, A's add, and this one.
    expect(result).toHaveLength(3);
    expect(result.some((e) => e.title === 'client A feature')).toBe(true);
    expect(result.some((e) => e.title === 'client B feature')).toBe(true);
    // localId is derived from the FRESH array's length, so it cannot
    // collide with the entry A appended at the same index.
    expect(result[2].localId).not.toBe(clientAsAdd.localId);
  });
});

describe('JobsService.moveDiffEntry', () => {
  const epic1 = { localId: 'e1', parentLocalId: null, type: 'Epic', title: 'Epic 1', description: 'd', action: 'create', existingAdoId: null, sourceHash: 'h1', customerId: null };
  const epic2 = { localId: 'e2', parentLocalId: null, type: 'Epic', title: 'Epic 2', description: 'd', action: 'create', existingAdoId: null, sourceHash: 'h2', customerId: null };
  const feature1 = { localId: 'f1', parentLocalId: 'e1', type: 'Feature', title: 'Feature 1', description: 'd', action: 'create', existingAdoId: null, sourceHash: 'h3', customerId: null };
  const feature2 = { localId: 'f2', parentLocalId: 'e1', type: 'Feature', title: 'Feature 2', description: 'd', action: 'create', existingAdoId: null, sourceHash: 'h4', customerId: null };
  const requirement1 = { localId: 'r1', parentLocalId: 'f1', type: 'Requirement', title: 'Req 1', description: 'd', action: 'create', existingAdoId: null, sourceHash: 'h5', customerId: null };

  // CR: reparent review fix -- deep-clones the fixture array/objects on
  // every call, matching real Prisma behavior (a JSON column is
  // deserialized fresh on every query, never the same object graph
  // twice). Without this, moveDiffEntry's real in-place mutations
  // (entry.parentLocalId = ...; diff.splice(...)) landed directly on the
  // shared epic1/epic2/feature1/feature2/requirement1 fixture objects
  // above, so one test's mutation could silently leak into a LATER test
  // that reuses the same fixtures -- including a mutation made just
  // before an early validation throw, which never reaches
  // prisma.job.update and so has no real-world equivalent to leak from.
  function makeService(dryRunDiff: unknown[], opts?: { status?: string; mapping?: { linked: boolean } | null }) {
    const clonedDiff = JSON.parse(JSON.stringify(dryRunDiff));
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const findUnique = jest.fn().mockResolvedValue({ id: 'job-1', status: opts?.status ?? 'diff_ready', diffVersion: 0, dryRunDiff: clonedDiff });
    const mappingFindUnique = jest.fn().mockResolvedValue(opts?.mapping ?? null);
    const prisma = {
      job: { findUnique, updateMany },
      createdItemMapping: { findUnique: mappingFindUnique },
    };
    const service = new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');
    return { service, updateMany, mappingFindUnique };
  }

  it('reparents a Feature under a different Epic', async () => {
    const { service, updateMany } = makeService([epic1, epic2, feature1, feature2, requirement1]);
    const result = await service.moveDiffEntry('job-1', 'f1', { parentLocalId: 'e2' });
    const moved = result.find((e) => e.localId === 'f1')!;
    expect(moved.parentLocalId).toBe('e2');
    expect(updateMany).toHaveBeenCalled();
  });

  it('moves a node to the top level when parentLocalId is null and its category allows root', async () => {
    const { service } = makeService([epic1, epic2, feature1, feature2, requirement1]);
    const result = await service.moveDiffEntry('job-1', 'e1', { parentLocalId: null });
    expect(result.find((e) => e.localId === 'e1')!.parentLocalId).toBeNull();
  });

  it('rejects root placement for a category that cannot be a root (Requirement)', async () => {
    const { service } = makeService([epic1, feature1, requirement1]);
    await expect(service.moveDiffEntry('job-1', 'r1', { parentLocalId: null })).rejects.toThrow('top-level');
  });

  it('rejects root placement for a Feature when an Epic exists', async () => {
    const { service } = makeService([epic1, feature1]);
    await expect(service.moveDiffEntry('job-1', 'f1', { parentLocalId: null })).rejects.toThrow('top-level');
  });

  it('allows root placement for a Feature when no Epic exists', async () => {
    const orphanFeature = { ...feature1, parentLocalId: null };
    const { service } = makeService([orphanFeature]);
    const result = await service.moveDiffEntry('job-1', 'f1', { parentLocalId: null });
    expect(result.find((e) => e.localId === 'f1')!.parentLocalId).toBeNull();
  });

  it('rejects a tier violation (Requirement onto an Epic, skipping a tier)', async () => {
    const { service } = makeService([epic1, epic2, feature1, requirement1]);
    await expect(service.moveDiffEntry('job-1', 'r1', { parentLocalId: 'e2' })).rejects.toThrow('cannot be nested under');
  });

  it('allows a same-tier move (Epic under Epic) -- flagged client-side, not rejected server-side', async () => {
    const { service } = makeService([epic1, epic2]);
    const result = await service.moveDiffEntry('job-1', 'e2', { parentLocalId: 'e1' });
    expect(result.find((e) => e.localId === 'e2')!.parentLocalId).toBe('e1');
  });

  it('rejects moving a node inside its own descendant (cycle)', async () => {
    const { service } = makeService([epic1, feature1, requirement1]);
    await expect(service.moveDiffEntry('job-1', 'f1', { parentLocalId: 'r1' })).rejects.toThrow('own descendant');
  });

  it('rejects moving a node onto itself', async () => {
    const { service } = makeService([epic1, epic2]);
    await expect(service.moveDiffEntry('job-1', 'e1', { parentLocalId: 'e1' })).rejects.toThrow('own descendant');
  });

  it('rejects reparenting an entry already linked to ADO in a prior confirm', async () => {
    const { service } = makeService([epic1, epic2, feature1], { mapping: { linked: true } });
    await expect(service.moveDiffEntry('job-1', 'f1', { parentLocalId: 'e2' })).rejects.toThrow('already linked');
  });

  it('allows reparenting an entry with a mapping row that is not yet linked', async () => {
    const { service } = makeService([epic1, epic2, feature1], { mapping: { linked: false } });
    const result = await service.moveDiffEntry('job-1', 'f1', { parentLocalId: 'e2' });
    expect(result.find((e) => e.localId === 'f1')!.parentLocalId).toBe('e2');
  });

  // Investigation finding: a 'reuse'/'dedup_skip' entry was never created
  // by THIS job, so it has no CreatedItemMapping row at all -- the
  // already-linked guard above (keyed on `mapping.linked`) is a no-op for
  // it regardless of `mapping` being null. That's deliberate, not a gap:
  // confirm()'s own toLink filter unconditionally excludes both actions
  // from linkParentChild (ADO enforces at most one Parent relation per
  // work item), so this move can never actually reach ADO either way --
  // it only reorganizes the review tree. Locks in the allowance; the
  // matching "still never calls linkParentChild" assertion lives in the
  // confirm() suite below.
  it('allows reparenting a reuse-matched entry -- it has no mapping row (this job never created it), and the move only affects the review tree, never ADO', async () => {
    const reuseFeature = { localId: 'f1', parentLocalId: 'e1', type: 'Feature', title: 'Feature 1', description: 'd', action: 'reuse', existingAdoId: 999, sourceHash: 'h3', customerId: null };
    const { service, mappingFindUnique } = makeService([epic1, epic2, reuseFeature]);
    const result = await service.moveDiffEntry('job-1', 'f1', { parentLocalId: 'e2' });
    expect(result.find((e) => e.localId === 'f1')!.parentLocalId).toBe('e2');
    expect(mappingFindUnique).toHaveBeenCalled();
  });

  it('rejects when the job is not diff_ready', async () => {
    const { service } = makeService([epic1, epic2], { status: 'writing' });
    await expect(service.moveDiffEntry('job-1', 'e1', { parentLocalId: 'e2' })).rejects.toThrow('diff-editable');
  });

  // SWEEP.md 8a review (O1): pins the already-linked-BEFORE-status check
  // ordering. Hoisting the createdItemMapping lookup above the guarded read
  // (so it is issued once rather than once per retry attempt -- it is keyed
  // on { jobId, localId } alone and does not depend on the diff array) moved
  // it ahead of the diff-editable-state check. Both rejections are
  // legitimate, so the deviation is accepted, not a bug -- but nothing was
  // pinning WHICH message a caller hitting both conditions sees, leaving the
  // ordering free to flip back silently on the next refactor.
  it('surfaces "already linked" over "not diff-editable" when a not-diff_ready job\'s entry is also already linked', async () => {
    const { service } = makeService([epic1, epic2, feature1], {
      status: 'writing',
      mapping: { linked: true },
    });
    const err = await service
      .moveDiffEntry('job-1', 'f1', { parentLocalId: 'e2' })
      .then(() => null, (e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err!.message).toContain('already linked');
    expect(err!.message).not.toContain('diff-editable');
  });

  it('rejects a nonexistent entry', async () => {
    const { service } = makeService([epic1, epic2]);
    await expect(service.moveDiffEntry('job-1', 'bogus', { parentLocalId: 'e2' })).rejects.toThrow('not found');
  });

  it('rejects a nonexistent target parent', async () => {
    const { service } = makeService([epic1]);
    await expect(service.moveDiffEntry('job-1', 'e1', { parentLocalId: 'bogus' })).rejects.toThrow('not found');
  });

  it('reorders within the same parent using anchorLocalId/placement, and array order reflects it', async () => {
    const { service } = makeService([epic1, feature1, feature2]);
    const result = await service.moveDiffEntry('job-1', 'f2', {
      parentLocalId: 'e1',
      anchorLocalId: 'f1',
      placement: 'before',
    });
    const order = result.map((e) => e.localId);
    expect(order.indexOf('f2')).toBeLessThan(order.indexOf('f1'));
  });

  it('reorders to "after" a sibling', async () => {
    const { service } = makeService([epic1, feature1, feature2]);
    const result = await service.moveDiffEntry('job-1', 'f1', {
      parentLocalId: 'e1',
      anchorLocalId: 'f2',
      placement: 'after',
    });
    const order = result.map((e) => e.localId);
    expect(order.indexOf('f1')).toBeGreaterThan(order.indexOf('f2'));
  });

  // CR: reparent review fix -- anchorLocalId's own entry must actually be
  // a sibling under the requested parentLocalId. DiffTree.tsx always
  // supplies a real sibling, so this wasn't reachable from the shipped UI,
  // but nothing previously stopped a malformed/stale request from
  // splicing an entry into an arbitrary array position relative to
  // unrelated nodes (harmless to tree structure, but a confusing sibling
  // order for the true siblings).
  it('rejects an anchorLocalId that does not belong to the requested parentLocalId', async () => {
    const { service } = makeService([epic1, epic2, feature1, feature2]);
    // f1's real parent is e1, not e2 -- requesting parentLocalId: 'e2'
    // with anchorLocalId: 'f1' asks to reorder relative to a "sibling"
    // that isn't actually one under the target parent.
    await expect(
      service.moveDiffEntry('job-1', 'f2', { parentLocalId: 'e2', anchorLocalId: 'f1', placement: 'before' }),
    ).rejects.toThrow('not a sibling');
  });

  it('appends after the new parent\'s last existing child when no anchor is given', async () => {
    const { service } = makeService([epic1, epic2, feature1, feature2]);
    const result = await service.moveDiffEntry('job-1', 'f1', { parentLocalId: 'e2' });
    // f1 moved under e2, which had no prior children -- it should land
    // immediately, and f2 (still under e1) is unaffected.
    expect(result.find((e) => e.localId === 'f1')!.parentLocalId).toBe('e2');
    expect(result.find((e) => e.localId === 'f2')!.parentLocalId).toBe('e1');
  });

  it('re-applies the move against the fresh array when a concurrent write landed first -- the other client\'s edit survives', async () => {
    // Client A excluded r1 and bumped the row to diffVersion 1 between this
    // call's read and its write. This reparent of f1 must be re-applied on
    // top of A's array. Each findUnique returns a FRESHLY cloned array --
    // moveDiffEntry mutates in place (splice + entry.parentLocalId = ...),
    // and real Prisma deserializes a JSON column afresh on every query, so
    // sharing one object graph across attempts would both hide the bug and
    // leak this test's mutations, exactly as makeService's own comment
    // above documents.
    const fixture = [epic1, epic2, feature1, feature2, requirement1];
    const clone = (extra?: (rows: any[]) => void) => {
      const rows = JSON.parse(JSON.stringify(fixture));
      extra?.(rows);
      return rows;
    };
    const updateMany = jest
      .fn()
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 1 });
    const findUnique = jest
      .fn()
      .mockResolvedValueOnce({ id: 'job-1', status: 'diff_ready', diffVersion: 0, dryRunDiff: clone() })
      .mockResolvedValueOnce({
        id: 'job-1',
        status: 'diff_ready',
        diffVersion: 1,
        dryRunDiff: clone((rows) => {
          rows.find((r: any) => r.localId === 'r1').excluded = true;
        }),
      });
    const mappingFindUnique = jest.fn().mockResolvedValue(null);
    const prisma = {
      job: { findUnique, updateMany },
      createdItemMapping: { findUnique: mappingFindUnique },
    };
    const service = new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');

    const result = await service.moveDiffEntry('job-1', 'f1', { parentLocalId: 'e2' });

    expect(updateMany).toHaveBeenCalledTimes(2);
    expect(updateMany.mock.calls[0][0].where).toEqual({ id: 'job-1', status: 'diff_ready', diffVersion: 0 });
    expect(updateMany.mock.calls[1][0].where).toEqual({ id: 'job-1', status: 'diff_ready', diffVersion: 1 });
    // The already-linked guard is a pre-read, issued once, not per retry.
    expect(mappingFindUnique).toHaveBeenCalledTimes(1);
    expect(result.find((e) => e.localId === 'f1')!.parentLocalId).toBe('e2');
    expect(result.find((e) => e.localId === 'r1')!.excluded).toBe(true);
  });
});

describe('JobsService.confirm — exclusion', () => {
  it('skips an excluded entry and any child of it, even if the child itself is not excluded', async () => {
    const createWorkItem = jest.fn().mockResolvedValue({ id: 700 });
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project',
          dryRunDiff: [
            { localId: 'n0', parentLocalId: null, type: 'Feature', title: 'Parent', description: 'd0', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null, excluded: true },
            { localId: 'n1', parentLocalId: 'n0', type: 'Requirement', title: 'Child', description: 'd1', action: 'create', existingAdoId: null, sourceHash: 'h1', customerId: null, excluded: false },
            // Not under the excluded subtree: keeps this a real write, so the exclusion (not an empty plan) is what is under test.
            { localId: 'n2', parentLocalId: null, type: 'Requirement', title: 'Sibling', description: 'd2', action: 'create', existingAdoId: null, sourceHash: 'h2', customerId: null, excluded: false },
          ],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild: jest.fn(), discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
    );

    const result = await service.confirm('job-1');

    expect(result).toEqual({ status: 'succeeded', createdCount: 1 });
    expect(createWorkItem).toHaveBeenCalledTimes(1);
    expect(createWorkItem).toHaveBeenCalledWith('Requirement', expect.objectContaining({ 'System.Title': 'Sibling' }), 'Project', undefined);
  });
});

describe('JobsService.confirm — the decision log', () => {
  const build = (dryRunDiff: Record<string, unknown>[]) => {
    const logUpdateMany = jest.fn().mockResolvedValue({ count: 1 });
    const prisma = {
      job: { updateMany: jest.fn().mockResolvedValue({ count: 1 }), findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project', dryRunDiff }), update: jest.fn().mockResolvedValue(undefined) },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
      dedupDecisionLog: { updateMany: logUpdateMany },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem: jest.fn().mockResolvedValue({ id: 700 }), linkParentChild: jest.fn(), discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
    );
    return { service, logUpdateMany };
  };
  const entry = (overrides: Record<string, unknown>) => ({ parentLocalId: null, type: 'Requirement', title: 'T', description: 'd', action: 'create', existingAdoId: null, sourceHash: 'h', customerId: null, ...overrides });

  it('records which skips the reviewer left alone and which they created anyway, once the diff is final', async () => {
    const { service, logUpdateMany } = build([
      entry({ localId: 'n0', title: 'New one' }),
      entry({ localId: 'n1', action: 'dedup_skip', existingAdoId: 123, similarity: 0.94, skipApproved: true }),
      entry({ localId: 'n2', duplicateOf: { existingAdoId: 124, similarity: 0.93 }, duplicateOverride: { linkTree: true, relateToExisting: false } }),
    ]);

    await service.confirm('job-1');

    expect(logUpdateMany).toHaveBeenCalledWith({ where: { jobId: 'job-1', localId: { in: ['n1'] }, decision: 'skipped' }, data: { reviewerOutcome: 'kept_skipped', reviewerAt: expect.any(Date) } });
    expect(logUpdateMany).toHaveBeenCalledWith({ where: { jobId: 'job-1', localId: { in: ['n2'] }, decision: 'skipped' }, data: { reviewerOutcome: 'created_anyway', reviewerAt: expect.any(Date) } });
  });

  it('writes nothing to the log when the job had no skips', async () => {
    const { service, logUpdateMany } = build([entry({ localId: 'n0' })]);

    await service.confirm('job-1');

    expect(logUpdateMany).not.toHaveBeenCalled();
  });

  it('does not fail the confirm when the log cannot be updated', async () => {
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const { service, logUpdateMany } = build([entry({ localId: 'n0' }), entry({ localId: 'n1', action: 'dedup_skip', existingAdoId: 123, similarity: 0.94, skipApproved: true })]);
    logUpdateMany.mockRejectedValue(new Error('db down'));

    await expect(service.confirm('job-1')).resolves.toMatchObject({ status: 'succeeded' });
    error.mockRestore();
  });
});

describe('JobsService.confirm — trace links', () => {
  it('writes a resolved intraJob trace link after both endpoints have real ADO ids', async () => {
    const createWorkItem = jest.fn()
      .mockResolvedValueOnce({ id: 100 }) // n0
      .mockResolvedValueOnce({ id: 101 }); // n1
    const linkParentChild = jest.fn().mockResolvedValue(undefined);
    const linkWorkItems = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project',
          dryRunDiff: [
            { localId: 'n0', parentLocalId: null, type: 'Feature', title: 'Sys Req', description: 'd0', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null, traceLinks: [] },
            {
              localId: 'n1', parentLocalId: 'n0', type: 'Requirement', title: 'Cust Req', description: 'd1', action: 'create', existingAdoId: null, sourceHash: 'h1', customerId: null,
              traceLinks: [
                { sourceLocalId: 'n1', referenceName: 'Elisra.CoveredBy-Reverse', displayName: 'Covers', targetKind: 'intraJob', targetLocalId: 'n0', resolutionStatus: 'pending' },
              ],
            },
          ],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild, linkWorkItems, discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
    );

    await service.confirm('job-1');

    expect(linkWorkItems).toHaveBeenCalledWith(101, 100, 'Elisra.CoveredBy-Reverse', undefined);
  });

  it('skips writing an unresolved trace link without failing confirm', async () => {
    const createWorkItem = jest.fn().mockResolvedValueOnce({ id: 100 });
    const linkParentChild = jest.fn().mockResolvedValue(undefined);
    const linkWorkItems = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project',
          dryRunDiff: [
            {
              localId: 'n0', parentLocalId: null, type: 'Requirement', title: 'Req', description: 'd0', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null,
              traceLinks: [
                { sourceLocalId: 'n0', referenceName: 'Elisra.CoveredBy-Forward', displayName: 'Covered by', targetKind: 'crossJob', targetCustomerId: 'REQ-MISSING', resolutionStatus: 'unresolved' },
              ],
            },
          ],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild, linkWorkItems, discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
    );

    const result = await service.confirm('job-1');

    expect(result).toEqual({ status: 'succeeded', createdCount: 1 });
    expect(linkWorkItems).not.toHaveBeenCalled();
  });

  it('writes an already-resolved crossJob trace link using its resolvedAdoId', async () => {
    const createWorkItem = jest.fn().mockResolvedValueOnce({ id: 100 });
    const linkParentChild = jest.fn().mockResolvedValue(undefined);
    const linkWorkItems = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project',
          dryRunDiff: [
            {
              localId: 'n0', parentLocalId: null, type: 'Requirement', title: 'Req', description: 'd0', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null,
              traceLinks: [
                { sourceLocalId: 'n0', referenceName: 'System.LinkTypes.Affects-Forward', displayName: 'Affects', targetKind: 'crossJob', targetCustomerId: 'REQ-SYS-012', resolvedAdoId: 555, resolutionStatus: 'resolved' },
              ],
            },
          ],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild, linkWorkItems, discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
    );

    await service.confirm('job-1');

    expect(linkWorkItems).toHaveBeenCalledWith(100, 555, 'System.LinkTypes.Affects-Forward', undefined);
  });

  it('does not abort confirm when linkWorkItems rejects — the failure is logged and swallowed', async () => {
    const createWorkItem = jest.fn()
      .mockResolvedValueOnce({ id: 100 }) // n0
      .mockResolvedValueOnce({ id: 101 }); // n1
    const linkParentChild = jest.fn().mockResolvedValue(undefined);
    const linkWorkItems = jest.fn().mockRejectedValue(new Error('ADO rejected the rel'));
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project',
          dryRunDiff: [
            { localId: 'n0', parentLocalId: null, type: 'Feature', title: 'Sys Req', description: 'd0', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null, traceLinks: [] },
            {
              localId: 'n1', parentLocalId: 'n0', type: 'Requirement', title: 'Cust Req', description: 'd1', action: 'create', existingAdoId: null, sourceHash: 'h1', customerId: null,
              traceLinks: [
                { sourceLocalId: 'n1', referenceName: 'Elisra.CoveredBy-Reverse', displayName: 'Covers', targetKind: 'intraJob', targetLocalId: 'n0', resolutionStatus: 'pending' },
              ],
            },
          ],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild, linkWorkItems, discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
    );

    const result = await service.confirm('job-1');

    expect(linkWorkItems).toHaveBeenCalledWith(101, 100, 'Elisra.CoveredBy-Reverse', undefined);
    expect(result).toEqual({ status: 'succeeded', createdCount: 2 });
  });

  it('attempts every trace link even when one of several rejects, now that they run concurrently instead of one at a time', async () => {
    const createWorkItem = jest.fn()
      .mockResolvedValueOnce({ id: 100 }) // n0
      .mockResolvedValueOnce({ id: 101 }) // n1
      .mockResolvedValueOnce({ id: 102 }); // n2
    const linkParentChild = jest.fn().mockResolvedValue(undefined);
    const linkWorkItems = jest.fn()
      .mockRejectedValueOnce(new Error('ADO rejected the rel'))
      .mockResolvedValue(undefined);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project',
          dryRunDiff: [
            { localId: 'n0', parentLocalId: null, type: 'Feature', title: 'Sys Req', description: 'd0', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null, traceLinks: [] },
            {
              localId: 'n1', parentLocalId: 'n0', type: 'Requirement', title: 'Cust Req 1', description: 'd1', action: 'create', existingAdoId: null, sourceHash: 'h1', customerId: null,
              traceLinks: [
                { sourceLocalId: 'n1', referenceName: 'Elisra.CoveredBy-Reverse', displayName: 'Covers', targetKind: 'intraJob', targetLocalId: 'n0', resolutionStatus: 'pending' },
              ],
            },
            {
              localId: 'n2', parentLocalId: 'n0', type: 'Requirement', title: 'Cust Req 2', description: 'd2', action: 'create', existingAdoId: null, sourceHash: 'h2', customerId: null,
              traceLinks: [
                { sourceLocalId: 'n2', referenceName: 'Elisra.CoveredBy-Reverse', displayName: 'Covers', targetKind: 'intraJob', targetLocalId: 'n0', resolutionStatus: 'pending' },
              ],
            },
          ],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild, linkWorkItems, discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
    );

    const result = await service.confirm('job-1');

    // Both trace links attempted despite the first one rejecting -- a
    // sequential loop with an unguarded await would have stopped after the
    // first failure (or, pre-fix, thrown out of confirm entirely).
    expect(linkWorkItems).toHaveBeenCalledTimes(2);
    expect(linkWorkItems).toHaveBeenCalledWith(101, 100, 'Elisra.CoveredBy-Reverse', undefined);
    expect(linkWorkItems).toHaveBeenCalledWith(102, 100, 'Elisra.CoveredBy-Reverse', undefined);
    expect(result).toEqual({ status: 'succeeded', createdCount: 3 });
  });

  it('serializes trace links to the SAME source ADO work item, never running two concurrently', async () => {
    // Real, confirmed bug this locks in: two trace-link PATCHes racing
    // against the SAME work item both read its revision before either
    // commits -- ADO's optimistic-concurrency check 409s the second to
    // land (TF26071 "This work item has been changed by someone else
    // since you opened it"). This test proves the fix -- links from the
    // SAME sourceAdoId never overlap in time -- by tracking whether a
    // second call starts while an earlier call for the same sourceAdoId is
    // still pending. The test also verifies link order: sources are written
    // in document/inference order (n0→200, then n0→201, then n0→202),
    // confirming that the sequential for loop inside each group serializes
    // by order as promised.
    const createWorkItem = jest.fn()
      .mockResolvedValueOnce({ id: 100 }) // n0
      .mockResolvedValueOnce({ id: 200 }) // n1
      .mockResolvedValueOnce({ id: 201 }) // n2
      .mockResolvedValueOnce({ id: 202 }); // n3
    const linkParentChild = jest.fn().mockResolvedValue(undefined);
    const inFlightBySourceId = new Set<number>();
    let overlapDetected = false;
    const callOrder: number[] = [];
    const linkWorkItems = jest.fn().mockImplementation(async (sourceAdoId: number, targetAdoId: number) => {
      if (inFlightBySourceId.has(sourceAdoId)) overlapDetected = true;
      inFlightBySourceId.add(sourceAdoId);
      callOrder.push(targetAdoId);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlightBySourceId.delete(sourceAdoId);
    });
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project',
          dryRunDiff: [
            { localId: 'n0', parentLocalId: null, type: 'Feature', title: 'F', description: 'd0', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null, traceLinks: [
              { sourceLocalId: 'n0', referenceName: 'Elisra.CoveredBy-Forward', displayName: 'Covered by', targetKind: 'intraJob', targetLocalId: 'n1', resolutionStatus: 'pending' },
              { sourceLocalId: 'n0', referenceName: 'Elisra.CoveredBy-Forward', displayName: 'Covered by', targetKind: 'intraJob', targetLocalId: 'n2', resolutionStatus: 'pending' },
              { sourceLocalId: 'n0', referenceName: 'Elisra.CoveredBy-Forward', displayName: 'Covered by', targetKind: 'intraJob', targetLocalId: 'n3', resolutionStatus: 'pending' },
            ] },
            { localId: 'n1', parentLocalId: 'n0', type: 'Requirement', title: 'T1', description: 'd1', action: 'create', existingAdoId: null, sourceHash: 'h1', customerId: null, traceLinks: [] },
            { localId: 'n2', parentLocalId: 'n0', type: 'Requirement', title: 'T2', description: 'd2', action: 'create', existingAdoId: null, sourceHash: 'h2', customerId: null, traceLinks: [] },
            { localId: 'n3', parentLocalId: 'n0', type: 'Requirement', title: 'T3', description: 'd3', action: 'create', existingAdoId: null, sourceHash: 'h3', customerId: null, traceLinks: [] },
          ],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild, linkWorkItems, discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
      4, // writeConcurrency -- deliberately > 1, so overlap would show up if the 3 links for this one work item weren't serialized
    );

    await service.confirm('job-1');

    expect(linkWorkItems).toHaveBeenCalledTimes(3);
    expect(overlapDetected).toBe(false);
    // Verify document order is preserved: links were created in order n0→200, n0→201, n0→202
    expect(callOrder).toEqual([200, 201, 202]);
  });

  it('Task 2: upserts a JobTraceLinkFailure with the right triple on a failing linkWorkItems, and still surfaces the run as succeeded with a warning', async () => {
    const createWorkItem = jest.fn()
      .mockResolvedValueOnce({ id: 100 }) // n0
      .mockResolvedValueOnce({ id: 101 }); // n1
    const linkParentChild = jest.fn().mockResolvedValue(undefined);
    const linkWorkItems = jest.fn().mockRejectedValue(new Error('ADO rejected the rel'));
    const jobTraceLinkFailureUpsert = jest.fn().mockResolvedValue(undefined);
    const jobUpdate = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project', warnings: [],
          dryRunDiff: [
            { localId: 'n0', parentLocalId: null, type: 'Feature', title: 'Sys Req', description: 'd0', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null, traceLinks: [] },
            {
              localId: 'n1', parentLocalId: 'n0', type: 'Requirement', title: 'Cust Req', description: 'd1', action: 'create', existingAdoId: null, sourceHash: 'h1', customerId: null,
              traceLinks: [
                { sourceLocalId: 'n1', referenceName: 'Elisra.CoveredBy-Reverse', displayName: 'Covers', targetKind: 'intraJob', targetLocalId: 'n0', resolutionStatus: 'pending' },
              ],
            },
          ],
        }),
        update: jobUpdate,
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
      jobTraceLinkFailure: { upsert: jobTraceLinkFailureUpsert },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild, linkWorkItems, discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
    );

    const result = await service.confirm('job-1');

    expect(result).toEqual({ status: 'succeeded', createdCount: 2 });
    expect(jobTraceLinkFailureUpsert).toHaveBeenCalledWith({
      where: { jobId_sourceAdoId_targetAdoId_referenceName: { jobId: 'job-1', sourceAdoId: 101, targetAdoId: 100, referenceName: 'Elisra.CoveredBy-Reverse' } },
      create: { jobId: 'job-1', sourceLocalId: 'n1', sourceAdoId: 101, targetAdoId: 100, referenceName: 'Elisra.CoveredBy-Reverse', error: 'ADO rejected the rel' },
      update: { sourceLocalId: 'n1', error: 'ADO rejected the rel' },
    });

    const finalUpdateCall = jobUpdate.mock.calls.find((call) => call[0].data.status === 'succeeded');
    expect(finalUpdateCall).toBeDefined();
    expect(finalUpdateCall![0].data.warnings).toEqual([
      { kind: 'trace_link_write_failed', severity: 'pipeline_issue', nodeIds: ['n1'], detail: {}, raw: expect.stringContaining('1 trace link') },
    ]);
  });

  it('Task 2: a fully successful trace-link phase writes no JobTraceLinkFailure rows and appends no warning', async () => {
    const createWorkItem = jest.fn()
      .mockResolvedValueOnce({ id: 100 }) // n0
      .mockResolvedValueOnce({ id: 101 }); // n1
    const linkParentChild = jest.fn().mockResolvedValue(undefined);
    const linkWorkItems = jest.fn().mockResolvedValue(undefined);
    const jobTraceLinkFailureUpsert = jest.fn().mockResolvedValue(undefined);
    const jobUpdate = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project', warnings: [],
          dryRunDiff: [
            { localId: 'n0', parentLocalId: null, type: 'Feature', title: 'Sys Req', description: 'd0', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null, traceLinks: [] },
            {
              localId: 'n1', parentLocalId: 'n0', type: 'Requirement', title: 'Cust Req', description: 'd1', action: 'create', existingAdoId: null, sourceHash: 'h1', customerId: null,
              traceLinks: [
                { sourceLocalId: 'n1', referenceName: 'Elisra.CoveredBy-Reverse', displayName: 'Covers', targetKind: 'intraJob', targetLocalId: 'n0', resolutionStatus: 'pending' },
              ],
            },
          ],
        }),
        update: jobUpdate,
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
      jobTraceLinkFailure: { upsert: jobTraceLinkFailureUpsert },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild, linkWorkItems, discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
    );

    const result = await service.confirm('job-1');

    expect(result).toEqual({ status: 'succeeded', createdCount: 2 });
    expect(jobTraceLinkFailureUpsert).not.toHaveBeenCalled();
    const finalUpdateCall = jobUpdate.mock.calls.find((call) => call[0].data.status === 'succeeded');
    expect(finalUpdateCall).toBeDefined();
    expect(finalUpdateCall![0].data.warnings).toBeUndefined();
  });

  it('Finding 5: does not count a failed link toward the trace_link_write_failed warning when its JobTraceLinkFailure row fails to persist', async () => {
    // If jobTraceLinkFailure.upsert itself rejects (DB blip, or a non-Error
    // rejection making `(error as Error).message` undefined and hitting the
    // `error` column's NOT NULL constraint), the in-memory traceLinkFailures
    // list -- used to build the trace_link_write_failed warning -- must NOT
    // record that link: no durable row means no retry control anywhere, so
    // the warning's own "can be retried from the node detail panel" promise
    // would otherwise be false with zero recovery path.
    const createWorkItem = jest.fn()
      .mockResolvedValueOnce({ id: 100 }) // n0
      .mockResolvedValueOnce({ id: 101 }); // n1
    const linkParentChild = jest.fn().mockResolvedValue(undefined);
    const linkWorkItems = jest.fn().mockRejectedValue(new Error('ADO rejected the rel'));
    const jobTraceLinkFailureUpsert = jest.fn().mockRejectedValue(new Error('DB blip'));
    const jobUpdate = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project', warnings: [],
          dryRunDiff: [
            { localId: 'n0', parentLocalId: null, type: 'Feature', title: 'Sys Req', description: 'd0', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null, traceLinks: [] },
            {
              localId: 'n1', parentLocalId: 'n0', type: 'Requirement', title: 'Cust Req', description: 'd1', action: 'create', existingAdoId: null, sourceHash: 'h1', customerId: null,
              traceLinks: [
                { sourceLocalId: 'n1', referenceName: 'Elisra.CoveredBy-Reverse', displayName: 'Covers', targetKind: 'intraJob', targetLocalId: 'n0', resolutionStatus: 'pending' },
              ],
            },
          ],
        }),
        update: jobUpdate,
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
      jobTraceLinkFailure: { upsert: jobTraceLinkFailureUpsert },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild, linkWorkItems, discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
    );

    const result = await service.confirm('job-1');

    expect(result).toEqual({ status: 'succeeded', createdCount: 2 });
    expect(jobTraceLinkFailureUpsert).toHaveBeenCalledTimes(1);
    // No durable row was persisted, so no trace_link_write_failed warning
    // should be appended -- the warnings field is left untouched (same as
    // the fully-successful case above).
    const finalUpdateCall = jobUpdate.mock.calls.find((call) => call[0].data.status === 'succeeded');
    expect(finalUpdateCall).toBeDefined();
    expect(finalUpdateCall![0].data.warnings).toBeUndefined();
  });
});

describe('JobsService.confirm — figure attachments', () => {
  it('uploads a figure_ids-cited JobFigureFile as an ADO attachment and deletes the row on success', async () => {
    const createWorkItem = jest.fn().mockResolvedValueOnce({ id: 100 });
    const linkParentChild = jest.fn().mockResolvedValue(undefined);
    const uploadAttachment = jest.fn().mockResolvedValue(undefined);
    const figureFileDelete = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project',
          dryRunDiff: [
            { localId: 'n0', parentLocalId: null, type: 'Requirement', title: 'Req', description: 'd0', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null, figureIds: ['f0'] },
          ],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
      jobFigureFile: {
        findMany: jest.fn().mockResolvedValue([{ id: 'jff-1', jobId: 'job-1', figureId: 'f0', bytes: Buffer.from('png bytes'), mimeType: 'image/png' }]),
        deleteMany: figureFileDelete,
      },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild, uploadAttachment, discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
    );

    const result = await service.confirm('job-1');

    expect(uploadAttachment).toHaveBeenCalledWith(100, 'f0.png', Buffer.from('png bytes').toString('base64'), 'image/png', 'Project', undefined);
    expect(figureFileDelete).toHaveBeenCalledWith({ where: { id: 'jff-1' } });
    expect(result).toEqual({ status: 'succeeded', createdCount: 1 });
  });

  it('Task 6: uploads a named figure with a human-readable filename built from its own name, not f{id}.{ext}', async () => {
    const createWorkItem = jest.fn().mockResolvedValueOnce({ id: 100 });
    const linkParentChild = jest.fn().mockResolvedValue(undefined);
    const uploadAttachment = jest.fn().mockResolvedValue(undefined);
    const figureFileDelete = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project',
          dryRunDiff: [
            { localId: 'n0', parentLocalId: null, type: 'Requirement', title: 'Req', description: 'd0', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null, figureIds: ['f11'] },
          ],
          // figureId "f11" -> 1-based figure number 12, matching the doc's
          // own "Figure 12: ..." caption -- see buildFigureAttachmentFilename.
          figureDescriptions: [{ figureIndex: 12, figureId: 'f11', name: 'CubeConnect PCB (PC104 Variants) – Interior (Back) View', caption: null }],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
      jobFigureFile: {
        findMany: jest.fn().mockResolvedValue([{ id: 'jff-11', jobId: 'job-1', figureId: 'f11', bytes: Buffer.from('jpeg bytes'), mimeType: 'image/jpeg' }]),
        deleteMany: figureFileDelete,
      },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild, uploadAttachment, discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
    );

    await service.confirm('job-1');

    // Sanitized name, correct .jpg extension derived from the real
    // mimeType (not hardcoded .png), figure number 12 (not the raw "f11"
    // internal id).
    expect(uploadAttachment).toHaveBeenCalledWith(
      100,
      'Figure-12-CubeConnect-PCB-PC104-Variants-Interior-Back-View.jpg',
      Buffer.from('jpeg bytes').toString('base64'),
      'image/jpeg',
      'Project',
      undefined,
    );
    expect(figureFileDelete).toHaveBeenCalledWith({ where: { id: 'jff-11' } });
  });

  it('skips a JobFigureFile row no node references and never uploads or deletes it', async () => {
    const createWorkItem = jest.fn().mockResolvedValueOnce({ id: 100 });
    const linkParentChild = jest.fn().mockResolvedValue(undefined);
    const uploadAttachment = jest.fn().mockResolvedValue(undefined);
    const figureFileDelete = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project',
          dryRunDiff: [
            { localId: 'n0', parentLocalId: null, type: 'Requirement', title: 'Req', description: 'd0', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null, figureIds: [] },
          ],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
      jobFigureFile: {
        findMany: jest.fn().mockResolvedValue([{ id: 'jff-1', jobId: 'job-1', figureId: 'f9', bytes: Buffer.from('unreferenced'), mimeType: 'image/png' }]),
        deleteMany: figureFileDelete,
      },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild, uploadAttachment, discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
    );

    await service.confirm('job-1');

    expect(uploadAttachment).not.toHaveBeenCalled();
    expect(figureFileDelete).not.toHaveBeenCalled();
  });

  it('never queries JobFigureFile when no entry has figure_ids and no rows exist', async () => {
    const createWorkItem = jest.fn().mockResolvedValueOnce({ id: 100 });
    const linkParentChild = jest.fn().mockResolvedValue(undefined);
    const figureFileFindMany = jest.fn().mockResolvedValue([]);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project',
          dryRunDiff: [
            { localId: 'n0', parentLocalId: null, type: 'Requirement', title: 'Req', description: 'd0', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null },
          ],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
      jobFigureFile: { findMany: figureFileFindMany, deleteMany: jest.fn() },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild, discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
    );

    const result = await service.confirm('job-1');

    expect(figureFileFindMany).toHaveBeenCalledWith({ where: { jobId: 'job-1' } });
    expect(result).toEqual({ status: 'succeeded', createdCount: 1 });
  });

  it('does not abort or revert confirm when uploadAttachment rejects — best-effort, logged and swallowed', async () => {
    const createWorkItem = jest.fn().mockResolvedValueOnce({ id: 100 });
    const linkParentChild = jest.fn().mockResolvedValue(undefined);
    const uploadAttachment = jest.fn().mockRejectedValue(new Error('ADO attachment upload failed'));
    const figureFileDelete = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project',
          dryRunDiff: [
            { localId: 'n0', parentLocalId: null, type: 'Requirement', title: 'Req', description: 'd0', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null, figureIds: ['f0'] },
          ],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
      jobFigureFile: {
        findMany: jest.fn().mockResolvedValue([{ id: 'jff-1', jobId: 'job-1', figureId: 'f0', bytes: Buffer.from('png bytes'), mimeType: 'image/png' }]),
        deleteMany: figureFileDelete,
      },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild, uploadAttachment, discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
    );

    const result = await service.confirm('job-1');

    expect(figureFileDelete).not.toHaveBeenCalled();
    expect(result).toEqual({ status: 'succeeded', createdCount: 1 });
  });

  it('confirm records an audit entry naming the figures whose attachment failed and still succeeds', async () => {
    const createWorkItem = jest.fn().mockResolvedValueOnce({ id: 1234 });
    const linkParentChild = jest.fn().mockResolvedValue(undefined);
    const uploadAttachment = jest.fn().mockImplementation(async (_adoId: number, filename: string) => { if (filename.startsWith('f1')) throw new Error('too large'); });
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project',
          dryRunDiff: [
            { localId: 'n0', parentLocalId: null, type: 'Requirement', title: 'Req', description: 'd0', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null, figureIds: ['f0', 'f1'] },
          ],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
      jobFigureFile: {
        findMany: jest.fn().mockResolvedValue([{ id: 'jff-f0', jobId: 'job-1', figureId: 'f0', bytes: Buffer.from('b'), mimeType: 'image/png' }, { id: 'jff-f1', jobId: 'job-1', figureId: 'f1', bytes: Buffer.from('b'), mimeType: 'image/png' }]),
        deleteMany: jest.fn().mockResolvedValue(undefined),
      },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild, uploadAttachment, discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
    );

    const result = await service.confirm('job-1');

    expect(result).toEqual({ status: 'succeeded', createdCount: 1 });
    const messages = prisma.auditEntry.create.mock.calls.map((c: any[]) => c[0].data.message as string);
    const figureMessages = messages.filter((m) => m.includes('figure attachment'));
    expect(figureMessages).toHaveLength(1);
    expect(figureMessages[0]).toContain('1 figure attachment(s) failed');
    expect(figureMessages[0]).toContain('f1 on #1234');
    expect(figureMessages[0]).toContain('Azure DevOps Server default is 4 MB');
    expect(figureMessages[0]).toContain('first error: too large');
    expect(figureMessages[0]).not.toContain('f0 on');
    expect(prisma.jobFigureFile.deleteMany).toHaveBeenCalledTimes(1);
    expect(prisma.jobFigureFile.deleteMany).toHaveBeenCalledWith({ where: { id: 'jff-f0' } });
  });

  it('a figure whose row delete fails after a successful upload is not reported as failed', async () => {
    const createWorkItem = jest.fn().mockResolvedValueOnce({ id: 1234 });
    const uploadAttachment = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project',
          dryRunDiff: [
            { localId: 'n0', parentLocalId: null, type: 'Requirement', title: 'Req', description: 'd0', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null, figureIds: ['f0'] },
          ],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
      jobFigureFile: {
        findMany: jest.fn().mockResolvedValue([{ id: 'jff-f0', jobId: 'job-1', figureId: 'f0', bytes: Buffer.from('b'), mimeType: 'image/png' }]),
        deleteMany: jest.fn().mockRejectedValue(new Error('db gone')),
      },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild: jest.fn().mockResolvedValue(undefined), uploadAttachment, discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
    );
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const result = await service.confirm('job-1');
      expect(result).toEqual({ status: 'succeeded', createdCount: 1 });
    } finally {
      errorSpy.mockRestore();
    }
    expect(uploadAttachment).toHaveBeenCalledTimes(1);
    expect(prisma.jobFigureFile.deleteMany).toHaveBeenCalledWith({ where: { id: 'jff-f0' } });
    const messages = prisma.auditEntry.create.mock.calls.map((c: any[]) => c[0].data.message as string);
    expect(messages.filter((m) => m.includes('figure attachment'))).toHaveLength(0);
  });

  it('confirm writes no figure audit entry when all attachments succeed', async () => {
    const createWorkItem = jest.fn().mockResolvedValueOnce({ id: 1234 });
    const linkParentChild = jest.fn().mockResolvedValue(undefined);
    const uploadAttachment = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project',
          dryRunDiff: [
            { localId: 'n0', parentLocalId: null, type: 'Requirement', title: 'Req', description: 'd0', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null, figureIds: ['f0'] },
          ],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
      jobFigureFile: {
        findMany: jest.fn().mockResolvedValue([{ id: 'jff-f0', jobId: 'job-1', figureId: 'f0', bytes: Buffer.from('b'), mimeType: 'image/png' }]),
        deleteMany: jest.fn().mockResolvedValue(undefined),
      },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild, uploadAttachment, discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
    );

    const result = await service.confirm('job-1');

    expect(result).toEqual({ status: 'succeeded', createdCount: 1 });
    const messages = prisma.auditEntry.create.mock.calls.map((c: any[]) => c[0].data.message as string);
    expect(messages.filter((m) => m.includes('figure attachment'))).toHaveLength(0);
  });

  it('does not abort or revert confirm when the whole figure-attachment phase throws (e.g. JobFigureFile query fails)', async () => {
    const createWorkItem = jest.fn().mockResolvedValueOnce({ id: 100 });
    const linkParentChild = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project',
          dryRunDiff: [
            { localId: 'n0', parentLocalId: null, type: 'Requirement', title: 'Req', description: 'd0', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null, figureIds: ['f0'] },
          ],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
      jobFigureFile: { findMany: jest.fn().mockRejectedValue(new Error('connection lost')) },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild, discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
    );

    const result = await service.confirm('job-1');

    expect(result).toEqual({ status: 'succeeded', createdCount: 1 });
    expect(prisma.job.update).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'diff_ready' }) }));
  });

  it('excludes a deselected/excluded entry from figure attachment even if it carries figure_ids', async () => {
    const createWorkItem = jest.fn().mockResolvedValueOnce({ id: 100 }); // only n1 is created
    const linkParentChild = jest.fn().mockResolvedValue(undefined);
    const uploadAttachment = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project',
          dryRunDiff: [
            { localId: 'n0', parentLocalId: null, type: 'Requirement', title: 'Excluded', description: 'd0', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null, figureIds: ['f0'], excluded: true },
            { localId: 'n1', parentLocalId: null, type: 'Requirement', title: 'Included', description: 'd1', action: 'create', existingAdoId: null, sourceHash: 'h1', customerId: null, figureIds: ['f1'] },
          ],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
      jobFigureFile: {
        findMany: jest.fn().mockResolvedValue([
          { id: 'jff-0', jobId: 'job-1', figureId: 'f0', bytes: Buffer.from('excluded'), mimeType: 'image/png' },
          { id: 'jff-1', jobId: 'job-1', figureId: 'f1', bytes: Buffer.from('included'), mimeType: 'image/png' },
        ]),
        deleteMany: jest.fn().mockResolvedValue(undefined),
      },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild, uploadAttachment, discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
    );

    await service.confirm('job-1');

    expect(uploadAttachment).toHaveBeenCalledTimes(1);
    expect(uploadAttachment).toHaveBeenCalledWith(100, 'f1.png', Buffer.from('included').toString('base64'), 'image/png', 'Project', undefined);
  });

  it('serializes figure attachments to the SAME ADO work item, never running two concurrently', async () => {
    // Real, confirmed bug this locks in: two attachment PATCHes racing
    // against the SAME work item both read its revision before either
    // commits -- ADO's optimistic-concurrency check 409s the second to
    // land (TF26071 "This work item has been changed by someone else
    // since you opened it"). Reproduced live: 8 of 18 figures on one real
    // Feature silently failed this way, matching the user's reported
    // "10 landed" count. This test proves the fix -- attachments to the
    // SAME adoId never overlap in time -- by tracking whether a second
    // call starts while an earlier call for the same adoId is still
    // pending.
    const createWorkItem = jest.fn().mockResolvedValueOnce({ id: 100 });
    const linkParentChild = jest.fn().mockResolvedValue(undefined);
    const inFlightByAdoId = new Set<number>();
    let overlapDetected = false;
    const uploadAttachment = jest.fn().mockImplementation(async (adoId: number) => {
      if (inFlightByAdoId.has(adoId)) overlapDetected = true;
      inFlightByAdoId.add(adoId);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlightByAdoId.delete(adoId);
    });
    const figureFileDelete = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project',
          dryRunDiff: [
            { localId: 'n0', parentLocalId: null, type: 'Feature', title: 'F', description: 'd0', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null, figureIds: ['f0', 'f1', 'f2'] },
          ],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
      jobFigureFile: {
        findMany: jest.fn().mockResolvedValue([
          { id: 'jff-0', jobId: 'job-1', figureId: 'f0', bytes: Buffer.from('a'), mimeType: 'image/png' },
          { id: 'jff-1', jobId: 'job-1', figureId: 'f1', bytes: Buffer.from('b'), mimeType: 'image/png' },
          { id: 'jff-2', jobId: 'job-1', figureId: 'f2', bytes: Buffer.from('c'), mimeType: 'image/png' },
        ]),
        deleteMany: figureFileDelete,
      },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild, uploadAttachment, discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
      4, // writeConcurrency -- deliberately > 1, so overlap would show up if the 3 figures for this one work item weren't serialized
    );

    await service.confirm('job-1');

    expect(uploadAttachment).toHaveBeenCalledTimes(3);
    expect(overlapDetected).toBe(false);
  });
});

describe('JobsService.confirm — dryRunDiff refresh on success', () => {
  it('rewrites dryRunDiff with real ADO ids on success, so a re-fetched job stops showing stale create placeholders', async () => {
    // Real, confirmed bug this locks in: GET /jobs/:id served the frozen
    // pre-confirm dryRunDiff forever, even on a fully 'succeeded' job --
    // every entry kept existingAdoId: null / action: 'create', which is
    // exactly what NodeDetailPanel.tsx gates its "not available for a new
    // item in this view" figure-upload placeholder on. Reproduced live
    // against a real confirmed job.
    const createWorkItem = jest.fn().mockResolvedValueOnce({ id: 100 }).mockResolvedValueOnce({ id: 101 });
    const linkParentChild = jest.fn().mockResolvedValue(undefined);
    const jobUpdate = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project',
          dryRunDiff: [
            { localId: 'n0', parentLocalId: null, type: 'Feature', title: 'Parent', description: 'd0', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null },
            { localId: 'n1', parentLocalId: 'n0', type: 'Requirement', title: 'Child', description: 'd1', action: 'create', existingAdoId: null, sourceHash: 'h1', customerId: null },
          ],
        }),
        update: jobUpdate,
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild, discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
    );

    await service.confirm('job-1');

    const finalUpdateCall = jobUpdate.mock.calls.find((call) => call[0].data.status === 'succeeded');
    expect(finalUpdateCall).toBeDefined();
    const updatedDiff = finalUpdateCall![0].data.dryRunDiff as { localId: string; existingAdoId: number | null; action: string }[];
    expect(updatedDiff.find((e) => e.localId === 'n0')).toMatchObject({ existingAdoId: 100, action: 'create' });
    expect(updatedDiff.find((e) => e.localId === 'n1')).toMatchObject({ existingAdoId: 101, action: 'create' });
  });

  it('does NOT rewrite dryRunDiff on the partial-failure revert path — only the final success path may flip action to reuse', async () => {
    // Deliberately narrow scope, not an oversight: confirm() refuses to
    // run again once status is 'succeeded' (guarded at the very top of
    // this method), so rewriting action to 'reuse' on the SUCCESS path is
    // permanent and safe. Doing the same rewrite in the catch-block's
    // revert-to-'diff_ready' path would be actively wrong -- a resumed
    // retry's own toLink filter treats action === 'reuse' as "already
    // linked from an earlier, unrelated job, skip re-linking", which is
    // false for an item THIS job just created but hadn't linked yet when
    // it failed.
    // Two mocked values required (not one as in the original brief): both the parent (n0)
    // and child (n1) entries must successfully create in the create-phase loop before
    // the link-phase's rejection can be reached. With only one mock value, the second
    // createWorkItem call would resolve to undefined, causing a TypeError before the
    // intended linkParentChild rejection failure path is ever exercised.
    const createWorkItem = jest.fn().mockResolvedValueOnce({ id: 100 }).mockResolvedValueOnce({ id: 101 });
    const linkParentChild = jest.fn().mockRejectedValue(new Error('ADO link failed'));
    const jobUpdate = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project',
          dryRunDiff: [
            { localId: 'n0', parentLocalId: null, type: 'Feature', title: 'Parent', description: 'd0', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null },
            { localId: 'n1', parentLocalId: 'n0', type: 'Requirement', title: 'Child', description: 'd1', action: 'create', existingAdoId: null, sourceHash: 'h1', customerId: null },
          ],
        }),
        update: jobUpdate,
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild, discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
    );

    await expect(service.confirm('job-1')).rejects.toThrow('ADO link failed');

    const revertCall = jobUpdate.mock.calls.find((call) => call[0].data.status === 'diff_ready');
    expect(revertCall).toBeDefined();
    expect(revertCall![0].data.dryRunDiff).toBeUndefined();
  });

  it('does not relabel pre-existing reuse/dedup_skip entries when refreshing existingAdoId', async () => {
    // Real bug this locks in: adoIdByLocalId is seeded from BOTH newly
    // created items and pre-existing reuse/dedup_skip matches (see the
    // seeding around line 1067-1068), so a blanket action: 'reuse' rewrite
    // here silently destroyed the dedup_skip near-duplicate distinction
    // getSummary() and the frontend's ActionBadge both depend on.
    const createWorkItem = jest.fn().mockResolvedValueOnce({ id: 100 });
    const linkParentChild = jest.fn().mockResolvedValue(undefined);
    const jobUpdate = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project',
          dryRunDiff: [
            { localId: 'n0', parentLocalId: null, type: 'Feature', title: 'Parent', description: 'd0', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null },
            { localId: 'n1', parentLocalId: null, type: 'Requirement', title: 'Reused', description: 'd1', action: 'reuse', existingAdoId: 555, sourceHash: 'h1', customerId: null },
            { localId: 'n2', parentLocalId: null, type: 'Requirement', title: 'Near-dup', description: 'd2', action: 'dedup_skip', existingAdoId: 777, skipApproved: true, sourceHash: 'h2', customerId: null },
          ],
        }),
        update: jobUpdate,
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild, discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
    );

    await service.confirm('job-1');

    const finalUpdateCall = jobUpdate.mock.calls.find((call) => call[0].data.status === 'succeeded');
    const updatedDiff = finalUpdateCall![0].data.dryRunDiff as { localId: string; existingAdoId: number | null; action: string }[];
    expect(updatedDiff.find((e) => e.localId === 'n0')).toMatchObject({ existingAdoId: 100, action: 'create' });
    expect(updatedDiff.find((e) => e.localId === 'n1')).toMatchObject({ existingAdoId: 555, action: 'reuse' });
    expect(updatedDiff.find((e) => e.localId === 'n2')).toMatchObject({ existingAdoId: 777, action: 'dedup_skip' });
  });
});

describe('JobsService.confirm — sibling creation order', () => {
  it('creates siblings under the SAME parent strictly in document order, never two in flight at once', async () => {
    // Real requirement this fixes (clarified live by the user): an ADO
    // "direct links"/tree query sorts each parent's children by
    // System.Id ascending by default, and ADO assigns System.Id in
    // request-ARRIVAL order, not caller-array order. With flat
    // concurrency across every create regardless of parent, up to
    // writeConcurrency siblings of the SAME parent could be in flight at
    // once -- network jitter alone could hand a LATER document-order
    // child a LOWER id than an earlier one, scrambling the tree view
    // relative to this app's own order. This test proves siblings of one
    // parent are created strictly in sequence, in document order.
    const siblingTitles = ['Child 0', 'Child 1', 'Child 2'];
    const inFlightSiblings = new Set<string>();
    let siblingOverlapDetected = false;
    const callOrder: string[] = [];
    let nextId = 101;
    const createWorkItem = jest.fn().mockImplementation(async (_type: string, fields: Record<string, string>) => {
      const title = fields['System.Title'];
      callOrder.push(title);
      const isSibling = siblingTitles.includes(title);
      if (isSibling) {
        if (inFlightSiblings.size > 0) siblingOverlapDetected = true;
        inFlightSiblings.add(title);
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
      if (isSibling) inFlightSiblings.delete(title);
      return { id: title === 'Parent' ? 100 : nextId++ };
    });
    const linkParentChild = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project',
          dryRunDiff: [
            { localId: 'p0', parentLocalId: null, type: 'Feature', title: 'Parent', description: 'd', action: 'create', existingAdoId: null, sourceHash: 'hp', customerId: null },
            { localId: 'n0', parentLocalId: 'p0', type: 'Requirement', title: 'Child 0', description: 'd0', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null },
            { localId: 'n1', parentLocalId: 'p0', type: 'Requirement', title: 'Child 1', description: 'd1', action: 'create', existingAdoId: null, sourceHash: 'h1', customerId: null },
            { localId: 'n2', parentLocalId: 'p0', type: 'Requirement', title: 'Child 2', description: 'd2', action: 'create', existingAdoId: null, sourceHash: 'h2', customerId: null },
          ],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild, discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
      4, // writeConcurrency -- deliberately > 1, so overlap would show up if the 3 siblings weren't serialized relative to each other
    );

    const result = await service.confirm('job-1');

    expect(siblingOverlapDetected).toBe(false);
    expect(callOrder.filter((t) => siblingTitles.includes(t))).toEqual(['Child 0', 'Child 1', 'Child 2']);
    expect(result).toEqual({ status: 'succeeded', createdCount: 4 });
  });

  it('creates DIFFERENT parents subtrees concurrently, while still serializing each parent\'s own children', async () => {
    // Real risk this guards against: grouping by parent must not collapse
    // into one big sequential queue for the WHOLE job -- only siblings of
    // the SAME parent need strict order. Two DISTINCT parents (p0, p1),
    // each with two children, should have their CHILD groups overlap in
    // time with each other, while each parent's own two children never
    // overlap with EACH OTHER.
    const groupByTitle: Record<string, string> = { A0: 'A', A1: 'A', B0: 'B', B1: 'B' };
    const inFlightByGroup = new Map<string, Set<string>>();
    let crossGroupOverlapDetected = false;
    let sameGroupOverlapDetected = false;
    let nextChildId = 200;
    const createWorkItem = jest.fn().mockImplementation(async (_type: string, fields: Record<string, string>) => {
      const title = fields['System.Title'];
      if (title === 'Parent0' || title === 'Parent1') {
        return { id: title === 'Parent0' ? 100 : 101 };
      }
      const group = groupByTitle[title];
      const otherGroupsInFlight = Array.from(inFlightByGroup.entries()).some(([g, set]) => g !== group && set.size > 0);
      if (otherGroupsInFlight) crossGroupOverlapDetected = true;
      const sameGroupSet = inFlightByGroup.get(group) ?? new Set<string>();
      if (sameGroupSet.size > 0) sameGroupOverlapDetected = true;
      sameGroupSet.add(title);
      inFlightByGroup.set(group, sameGroupSet);
      await new Promise((resolve) => setTimeout(resolve, 5));
      sameGroupSet.delete(title);
      return { id: nextChildId++ };
    });
    const linkParentChild = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project',
          dryRunDiff: [
            { localId: 'p0', parentLocalId: null, type: 'Feature', title: 'Parent0', description: 'd', action: 'create', existingAdoId: null, sourceHash: 'hp0', customerId: null },
            { localId: 'p1', parentLocalId: null, type: 'Feature', title: 'Parent1', description: 'd', action: 'create', existingAdoId: null, sourceHash: 'hp1', customerId: null },
            { localId: 'a0', parentLocalId: 'p0', type: 'Requirement', title: 'A0', description: 'd', action: 'create', existingAdoId: null, sourceHash: 'ha0', customerId: null },
            { localId: 'a1', parentLocalId: 'p0', type: 'Requirement', title: 'A1', description: 'd', action: 'create', existingAdoId: null, sourceHash: 'ha1', customerId: null },
            { localId: 'b0', parentLocalId: 'p1', type: 'Requirement', title: 'B0', description: 'd', action: 'create', existingAdoId: null, sourceHash: 'hb0', customerId: null },
            { localId: 'b1', parentLocalId: 'p1', type: 'Requirement', title: 'B1', description: 'd', action: 'create', existingAdoId: null, sourceHash: 'hb1', customerId: null },
          ],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild, discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
      4,
    );

    const result = await service.confirm('job-1');

    expect(crossGroupOverlapDetected).toBe(true);
    expect(sameGroupOverlapDetected).toBe(false);
    expect(result).toEqual({ status: 'succeeded', createdCount: 6 });
  });

  it('stops a sibling group at its first failure instead of creating later siblings out of order', async () => {
    // Real edge case this locks in: without this, a mid-group failure let
    // the loop keep going and create LATER siblings anyway -- on retry,
    // only the failed one gets recreated (CreatedItemMapping already has
    // the others), landing it with a HIGHER System.Id than siblings that
    // come after it in document order. This test proves the tail is left
    // un-created (not partially created) when an earlier sibling fails.
    const createWorkItem = jest.fn()
      .mockResolvedValueOnce({ id: 100 }) // Parent
      .mockResolvedValueOnce({ id: 101 }) // Child 0 -- succeeds
      .mockRejectedValueOnce(new Error('ADO create failed')) // Child 1 -- fails
      .mockResolvedValueOnce({ id: 103 }); // Child 2 -- must NOT be reached
    const linkParentChild = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project',
          dryRunDiff: [
            { localId: 'p0', parentLocalId: null, type: 'Feature', title: 'Parent', description: 'd', action: 'create', existingAdoId: null, sourceHash: 'hp', customerId: null },
            { localId: 'n0', parentLocalId: 'p0', type: 'Requirement', title: 'Child 0', description: 'd0', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null },
            { localId: 'n1', parentLocalId: 'p0', type: 'Requirement', title: 'Child 1', description: 'd1', action: 'create', existingAdoId: null, sourceHash: 'h1', customerId: null },
            { localId: 'n2', parentLocalId: 'p0', type: 'Requirement', title: 'Child 2', description: 'd2', action: 'create', existingAdoId: null, sourceHash: 'h2', customerId: null },
          ],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild, discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
      4,
    );

    await expect(service.confirm('job-1')).rejects.toThrow();

    // Child 2's create must never have been attempted -- only Parent,
    // Child 0, and the failing Child 1 call happened.
    expect(createWorkItem).toHaveBeenCalledTimes(3);
    const titlesCalled = createWorkItem.mock.calls.map((call) => (call[1] as Record<string, string>)['System.Title']);
    expect(titlesCalled).not.toContain('Child 2');
  });
});

describe('JobsService.cancel', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('throws not found for an unknown job', async () => {
    const prisma = { job: { findUnique: jest.fn().mockResolvedValue(null) } };
    const service = new JobsService(prisma as any, {} as any, { record: jest.fn() } as any, {} as any, 'redis://unused');

    await expect(service.cancel('unknown')).rejects.toThrow('not found');
  });

  it('throws a conflict when the job is not pending or running (e.g. already diff_ready)', async () => {
    const prisma = { job: { findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready' }) } };
    const service = new JobsService(prisma as any, {} as any, { record: jest.fn() } as any, {} as any, 'redis://unused');

    await expect(service.cancel('job-1')).rejects.toThrow("cannot be cancelled from status 'diff_ready'");
  });

  it('removes the still-queued BullMQ job and marks the row cancelled when it has not been picked up yet', async () => {
    const prisma = {
      job: { findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'pending' }), update: jest.fn().mockResolvedValue(undefined) },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
    };
    const remove = jest.fn().mockResolvedValue(undefined);
    const getState = jest.fn().mockResolvedValue('waiting');
    jest.spyOn(Queue.prototype, 'getJob').mockResolvedValue({ getState, remove } as any);
    const service = new JobsService(prisma as any, {} as any, { record: jest.fn() } as any, {} as any, 'redis://unused');

    const result = await service.cancel('job-1');

    expect(remove).toHaveBeenCalled();
    expect(prisma.job.update).toHaveBeenCalledWith({ where: { id: 'job-1' }, data: { status: 'cancelled' } });
    expect(prisma.auditEntry.create).toHaveBeenCalledWith({ data: { jobId: 'job-1', message: 'Job cancelled by user' } });
    expect(result).toEqual({ status: 'cancelled' });
  });

  it('does not try to remove an already-active BullMQ job, but still marks the row cancelled', async () => {
    const prisma = {
      job: { findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'running' }), update: jest.fn().mockResolvedValue(undefined) },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
    };
    const remove = jest.fn().mockResolvedValue(undefined);
    const getState = jest.fn().mockResolvedValue('active');
    jest.spyOn(Queue.prototype, 'getJob').mockResolvedValue({ getState, remove } as any);
    const service = new JobsService(prisma as any, {} as any, { record: jest.fn() } as any, {} as any, 'redis://unused');

    const result = await service.cancel('job-1');

    expect(remove).not.toHaveBeenCalled();
    expect(prisma.job.update).toHaveBeenCalledWith({ where: { id: 'job-1' }, data: { status: 'cancelled' } });
    expect(result).toEqual({ status: 'cancelled' });
  });

  it('still marks the row cancelled when the BullMQ job is already gone (race with completion)', async () => {
    const prisma = {
      job: { findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'running' }), update: jest.fn().mockResolvedValue(undefined) },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
    };
    jest.spyOn(Queue.prototype, 'getJob').mockResolvedValue(undefined);
    const service = new JobsService(prisma as any, {} as any, { record: jest.fn() } as any, {} as any, 'redis://unused');

    const result = await service.cancel('job-1');

    expect(prisma.job.update).toHaveBeenCalledWith({ where: { id: 'job-1' }, data: { status: 'cancelled' } });
    expect(result).toEqual({ status: 'cancelled' });
  });

  it('writes a caller-supplied reason instead of the default "cancelled by user" message', async () => {
    // StaleJobWatchdogService's own use of this method -- an automatic
    // stall-cancellation must never falsely read as "by user".
    const prisma = {
      job: { findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'running' }), update: jest.fn().mockResolvedValue(undefined) },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
    };
    jest.spyOn(Queue.prototype, 'getJob').mockResolvedValue(undefined);
    const service = new JobsService(prisma as any, {} as any, { record: jest.fn() } as any, {} as any, 'redis://unused');

    await service.cancel('job-1', 'Automatically cancelled -- no activity detected for over 60 minutes.');

    expect(prisma.auditEntry.create).toHaveBeenCalledWith({
      data: { jobId: 'job-1', message: 'Automatically cancelled -- no activity detected for over 60 minutes.' },
    });
  });
});

describe('JobsService.confirm start state per type', () => {
  const diff = [
    { localId: 'e0', parentLocalId: null, type: 'Epic', title: 'E', description: 'D', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null, sourceRef: null, tags: [] },
    { localId: 'f0', parentLocalId: 'e0', type: 'Feature', title: 'F', description: 'D', action: 'create', existingAdoId: null, sourceHash: 'h1', customerId: null, sourceRef: null, tags: [] },
    { localId: 'r0', parentLocalId: 'f0', type: 'Requirement', title: 'R', description: 'D', action: 'create', existingAdoId: null, sourceHash: 'h2', customerId: null, sourceRef: null, tags: [] },
  ];

  function build(state: string, readStates?: jest.Mock) {
    let nextId = 100;
    const createWorkItem = jest.fn().mockImplementation(async () => ({ id: nextId++ }));
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', state, areaPath: 'Project\\Area1', adoProject: 'Project', dryRunDiff: diff }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const mcp = {
      createWorkItem,
      linkParentChild: jest.fn(),
      discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }),
      ...(readStates ? { readStates } : {}),
    };
    const service = new JobsService(prisma as any, mcp as any, { record: jest.fn() } as any, { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any, 'redis://unused');
    const stateSent = (type: string) => createWorkItem.mock.calls.find((c) => c[0] === type)?.[1]['System.State'];
    const auditMessages = () => prisma.auditEntry.create.mock.calls.map((c: any[]) => c[0].data.message as string);
    return { service, createWorkItem, stateSent, auditMessages };
  }

  const states = (byType: Record<string, string[]>) => jest.fn().mockImplementation(async (type: string) => byType[type]);

  it('sends no state at all for "Default" (empty), so every type starts in its own default state, and does not even look the states up', async () => {
    const readStates = states({});
    const { service, stateSent } = build('', readStates);

    const result = await service.confirm('job-1');

    expect(['Epic', 'Feature', 'Requirement'].map(stateSent)).toEqual([undefined, undefined, undefined]);
    expect(readStates).not.toHaveBeenCalled();
    expect(result).not.toHaveProperty('startStateNotes');
  });

  it('sends the chosen state for every type whose own workflow has it', async () => {
    const { service, stateSent } = build('New', states({ Epic: ['New', 'Active'], Feature: ['New', 'Active'], Requirement: ['New', 'Active'] }));

    const result = await service.confirm('job-1');

    expect(['Epic', 'Feature', 'Requirement'].map(stateSent)).toEqual(['New', 'New', 'New']);
    expect(result).not.toHaveProperty('startStateNotes');
  });

  it('starts a type that does not have the chosen state in its own default state, keeps it for the others, and says so', async () => {
    // The reported failure: the project's Requirement has "New" but its Epic and Feature do not (their workflow starts at "Proposed").
    const { service, stateSent, auditMessages } = build(
      'New',
      states({ Epic: ['Proposed', 'Active', 'Closed'], Feature: ['Proposed', 'Active'], Requirement: ['New', 'Active'] }),
    );

    const result = await service.confirm('job-1');

    expect(stateSent('Epic')).toBeUndefined();
    expect(stateSent('Feature')).toBeUndefined();
    expect(stateSent('Requirement')).toBe('New');
    expect(result).toMatchObject({ status: 'succeeded', createdCount: 3 });
    expect((result as any).startStateNotes).toEqual([
      '"New" is not a state of Epic in this project (it has: Proposed, Active, Closed), so Epic items start in their default state.',
      '"New" is not a state of Feature in this project (it has: Proposed, Active), so Feature items start in their default state.',
    ]);
    expect(auditMessages()).toEqual(expect.arrayContaining((result as any).startStateNotes));
  });

  it('matches a state by name regardless of case and sends the process\'s own spelling', async () => {
    const { service, stateSent } = build('proposed', states({ Epic: ['Proposed'], Feature: ['Proposed'], Requirement: ['Proposed'] }));

    await service.confirm('job-1');

    expect(['Epic', 'Feature', 'Requirement'].map(stateSent)).toEqual(['Proposed', 'Proposed', 'Proposed']);
  });

  it('looks each type up once, whatever the number of items', async () => {
    const readStates = states({ Epic: ['New'], Feature: ['New'], Requirement: ['New'] });
    const { service } = build('New', readStates);

    await service.confirm('job-1');

    expect(readStates).toHaveBeenCalledTimes(3);
  });

  it('sends the chosen state as it was when a type\'s states cannot be read, because there is nothing to check it against', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { service, stateSent } = build('New', jest.fn().mockRejectedValue(new Error('403')));

    const result = await service.confirm('job-1');

    expect(['Epic', 'Feature', 'Requirement'].map(stateSent)).toEqual(['New', 'New', 'New']);
    expect(result).not.toHaveProperty('startStateNotes');
    warn.mockRestore();
  });
});

describe('JobsService.delete', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('throws not found for an unknown job', async () => {
    const prisma = { job: { findUnique: jest.fn().mockResolvedValue(null) } };
    const service = new JobsService(prisma as any, {} as any, { record: jest.fn() } as any, {} as any, 'redis://unused');

    await expect(service.delete('unknown')).rejects.toThrow('not found');
  });

  it.each(['pending', 'running', 'writing'])('throws a conflict when the job is %s', async (status) => {
    const prisma = { job: { findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status }) } };
    const service = new JobsService(prisma as any, {} as any, { record: jest.fn() } as any, {} as any, 'redis://unused');

    await expect(service.delete('job-1')).rejects.toThrow(`cannot be deleted while '${status}'`);
  });

  it.each(['diff_ready', 'succeeded', 'failed', 'rejected', 'cancelled'])(
    'deletes a %s job and every child row in one transaction, but never touches IdempotencyMapping',
    async (status) => {
      const chatMessageDeleteMany = jest.fn().mockResolvedValue(undefined);
      const createdItemMappingDeleteMany = jest.fn().mockResolvedValue(undefined);
      const dedupSkipAuditDeleteMany = jest.fn().mockResolvedValue(undefined);
      const auditEntryDeleteMany = jest.fn().mockResolvedValue(undefined);
      const jobSourceFileDeleteMany = jest.fn().mockResolvedValue(undefined);
      const jobFigureFileDeleteMany = jest.fn().mockResolvedValue(undefined);
      const jobEventDeleteMany = jest.fn().mockResolvedValue(undefined);
      const jobTraceLinkFailureDeleteMany = jest.fn().mockResolvedValue(undefined);
      const jobDelete = jest.fn().mockResolvedValue(undefined);
      const prisma = {
        job: { findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status }), delete: jobDelete },
        chatMessage: { deleteMany: chatMessageDeleteMany },
        createdItemMapping: { deleteMany: createdItemMappingDeleteMany },
        dedupSkipAudit: { deleteMany: dedupSkipAuditDeleteMany },
        auditEntry: { deleteMany: auditEntryDeleteMany },
        jobSourceFile: { deleteMany: jobSourceFileDeleteMany },
        jobFigureFile: { deleteMany: jobFigureFileDeleteMany },
        jobEvent: { deleteMany: jobEventDeleteMany },
        jobTraceLinkFailure: { deleteMany: jobTraceLinkFailureDeleteMany },
        jobTokenUsage: { deleteMany: jest.fn().mockResolvedValue(undefined) },
        idempotencyMapping: { deleteMany: jest.fn() },
        $transaction: jest.fn(async (ops: unknown[]) => Promise.all(ops)),
      };
      const service = new JobsService(prisma as any, {} as any, { record: jest.fn() } as any, {} as any, 'redis://unused');

      const result = await service.delete('job-1');

      expect(chatMessageDeleteMany).toHaveBeenCalledWith({ where: { jobId: 'job-1' } });
      expect(createdItemMappingDeleteMany).toHaveBeenCalledWith({ where: { jobId: 'job-1' } });
      expect(dedupSkipAuditDeleteMany).toHaveBeenCalledWith({ where: { jobId: 'job-1' } });
      expect(auditEntryDeleteMany).toHaveBeenCalledWith({ where: { jobId: 'job-1' } });
      expect(jobSourceFileDeleteMany).toHaveBeenCalledWith({ where: { jobId: 'job-1' } });
      expect(jobFigureFileDeleteMany).toHaveBeenCalledWith({ where: { jobId: 'job-1' } });
      // Real bug (user-reported): JobEvent has a required FK to Job with no
      // onDelete: Cascade -- was the only child table missing from this
      // transaction, so job.delete() unconditionally hit a foreign key
      // violation for every job that ever emitted a narration event (i.e.
      // every job that actually ran).
      expect(jobEventDeleteMany).toHaveBeenCalledWith({ where: { jobId: 'job-1' } });
      // JobTraceLinkFailure (Task 2) has the same required, non-cascading FK
      // to Job as JobEvent above -- must be in this transaction for the
      // same reason.
      expect(jobTraceLinkFailureDeleteMany).toHaveBeenCalledWith({ where: { jobId: 'job-1' } });
      expect(jobDelete).toHaveBeenCalledWith({ where: { id: 'job-1' } });
      expect(prisma.idempotencyMapping.deleteMany).not.toHaveBeenCalled();
      expect(result).toEqual({ deleted: true });
    },
  );
});

describe('JobsService.delete cached results', () => {
  const prismaFor = () => ({
    job: { findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'succeeded' }), delete: jest.fn().mockResolvedValue(undefined) },
    chatMessage: { deleteMany: jest.fn() },
    createdItemMapping: { deleteMany: jest.fn() },
    dedupSkipAudit: { deleteMany: jest.fn() },
    auditEntry: { deleteMany: jest.fn() },
    jobSourceFile: { deleteMany: jest.fn() },
    jobFigureFile: { deleteMany: jest.fn() },
    jobEvent: { deleteMany: jest.fn() },
    jobTraceLinkFailure: { deleteMany: jest.fn() },
    jobTokenUsage: { deleteMany: jest.fn() },
    $transaction: jest.fn(async (ops: unknown[]) => Promise.all(ops)),
  });

  it("removes the job's stored result and overview after its rows are gone, so a re-run starts clean", async () => {
    const forget = jest.fn().mockResolvedValue(undefined);
    const prisma = prismaFor();
    const service = new JobsService(prisma as any, {} as any, { record: jest.fn() } as any, {} as any, 'redis://unused', undefined, undefined, undefined, undefined, undefined, undefined, { forget });

    await service.delete('job-1');

    expect(forget).toHaveBeenCalledWith('job-1');
    expect(prisma.$transaction.mock.invocationCallOrder[0]).toBeLessThan(forget.mock.invocationCallOrder[0]);
  });

  it('does not clear anything when the job cannot be deleted', async () => {
    const forget = jest.fn();
    const prisma = { job: { findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'running' }) } };
    const service = new JobsService(prisma as any, {} as any, { record: jest.fn() } as any, {} as any, 'redis://unused', undefined, undefined, undefined, undefined, undefined, undefined, { forget });

    await expect(service.delete('job-1')).rejects.toThrow('cannot be deleted');
    expect(forget).not.toHaveBeenCalled();
  });
});

describe('JobsService.getTokenUsage', () => {
  it("reads only that job's ledger rows, largest input first", async () => {
    const rows = [{ stage: 'propose_acceptance_criteria', model: 'm1', calls: 54, promptTokens: 270000, completionTokens: 60000, cachedTokens: 0, reasoningTokens: 0 }];
    const findMany = jest.fn().mockResolvedValue(rows);
    const service = new JobsService({ jobTokenUsage: { findMany } } as any, {} as any, { record: jest.fn() } as any, {} as any, 'redis://unused');

    await expect(service.getTokenUsage('job-1')).resolves.toBe(rows);

    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { jobId: 'job-1' }, orderBy: [{ promptTokens: 'desc' }, { stage: 'asc' }] }));
  });
});

describe('JobsService.storeFigureFile', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('upserts a JobFigureFile row keyed by (jobId, figureId)', async () => {
    const jobFigureFileUpsert = jest.fn().mockResolvedValue(undefined);
    const prisma = { jobFigureFile: { upsert: jobFigureFileUpsert } };
    const service = new JobsService(prisma as any, {} as any, { record: jest.fn() } as any, {} as any, 'redis://unused');

    const bytes = Buffer.from('png bytes');
    await service.storeFigureFile('job-1', 'f3', bytes, 'image/png');

    expect(jobFigureFileUpsert).toHaveBeenCalledWith({
      where: { jobId_figureId: { jobId: 'job-1', figureId: 'f3' } },
      create: { jobId: 'job-1', figureId: 'f3', bytes, mimeType: 'image/png' },
      update: { bytes, mimeType: 'image/png' },
    });
  });
});

describe('JobsService.getFigureFile', () => {
  it('returns bytes/mimeType for a stored figure', async () => {
    const prisma = {
      jobFigureFile: {
        findUnique: jest.fn().mockResolvedValue({ id: 'jff-1', jobId: 'job-1', figureId: 'f0', bytes: Buffer.from('png bytes'), mimeType: 'image/png' }),
      },
    };
    const service = new JobsService(prisma as any, {} as any, { record: jest.fn() } as any, {} as any, 'redis://unused');

    const result = await service.getFigureFile('job-1', 'f0');

    expect(prisma.jobFigureFile.findUnique).toHaveBeenCalledWith({ where: { jobId_figureId: { jobId: 'job-1', figureId: 'f0' } } });
    expect(result).toEqual({ bytes: Buffer.from('png bytes'), mimeType: 'image/png' });
  });

  it('returns null (not a thrown error) when the figure was never stored or already attached', async () => {
    const prisma = { jobFigureFile: { findUnique: jest.fn().mockResolvedValue(null) } };
    const service = new JobsService(prisma as any, {} as any, { record: jest.fn() } as any, {} as any, 'redis://unused');

    const result = await service.getFigureFile('job-1', 'f0');

    expect(result).toBeNull();
  });
});

describe('JobsService.getSourceFileBytes', () => {
  it('returns the stored original upload of a job', async () => {
    const prisma = { jobSourceFile: { findUnique: jest.fn().mockResolvedValue({ jobId: 'job-1', bytes: Buffer.from('docx bytes') }) } };
    const service = new JobsService(prisma as any, {} as any, { record: jest.fn() } as any, {} as any, 'redis://unused');

    await expect(service.getSourceFileBytes('job-1')).resolves.toEqual(Buffer.from('docx bytes'));
    expect(prisma.jobSourceFile.findUnique).toHaveBeenCalledWith({ where: { jobId: 'job-1' }, select: { bytes: true } });
  });

  it('returns null (not a thrown error) when the original was never kept', async () => {
    const prisma = { jobSourceFile: { findUnique: jest.fn().mockResolvedValue(null) } };
    const service = new JobsService(prisma as any, {} as any, { record: jest.fn() } as any, {} as any, 'redis://unused');

    await expect(service.getSourceFileBytes('job-1')).resolves.toBeNull();
  });
});

describe('JobsService.attachFigureToAdo', () => {
  it('attaches using existingAdoId for a reuse entry and deletes the JobFigureFile row on success', async () => {
    const uploadAttachment = jest.fn().mockResolvedValue(undefined);
    const figureFileDelete = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1',
          adoProject: 'Project',
          dryRunDiff: [
            { localId: 'n0', parentLocalId: null, type: 'Requirement', title: 'Req', description: 'd0', action: 'reuse', existingAdoId: 555, sourceHash: 'h0', customerId: null, figureIds: ['f0'] },
          ],
        }),
      },
      jobFigureFile: {
        findUnique: jest.fn().mockResolvedValue({ id: 'jff-1', jobId: 'job-1', figureId: 'f0', bytes: Buffer.from('png bytes'), mimeType: 'image/png' }),
        delete: figureFileDelete,
      },
    };
    const service = new JobsService(prisma as any, { uploadAttachment } as any, { record: jest.fn() } as any, {} as any, 'redis://unused');

    const result = await service.attachFigureToAdo('job-1', 'n0', 'f0', { orgUrl: 'https://ado.example', pat: 'x' });

    expect(uploadAttachment).toHaveBeenCalledWith(555, 'f0.png', Buffer.from('png bytes').toString('base64'), 'image/png', 'Project', { orgUrl: 'https://ado.example', pat: 'x' });
    expect(figureFileDelete).toHaveBeenCalledWith({ where: { id: 'jff-1' } });
    expect(result).toEqual({ attached: true, adoId: 555 });
  });

  it('Task 6: uses the figure\'s own name for the attachment filename when job.figureDescriptions has one', async () => {
    const uploadAttachment = jest.fn().mockResolvedValue(undefined);
    const figureFileDelete = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1',
          adoProject: 'Project',
          dryRunDiff: [
            { localId: 'n0', parentLocalId: null, type: 'Requirement', title: 'Req', description: 'd0', action: 'reuse', existingAdoId: 555, sourceHash: 'h0', customerId: null, figureIds: ['f0'] },
          ],
          figureDescriptions: [{ figureIndex: 1, figureId: 'f0', name: 'Panel Layout Diagram', caption: null }],
        }),
      },
      jobFigureFile: {
        findUnique: jest.fn().mockResolvedValue({ id: 'jff-1', jobId: 'job-1', figureId: 'f0', bytes: Buffer.from('png bytes'), mimeType: 'image/png' }),
        delete: figureFileDelete,
      },
    };
    const service = new JobsService(prisma as any, { uploadAttachment } as any, { record: jest.fn() } as any, {} as any, 'redis://unused');

    await service.attachFigureToAdo('job-1', 'n0', 'f0', { orgUrl: 'https://ado.example', pat: 'x' });

    expect(uploadAttachment).toHaveBeenCalledWith(
      555,
      'Figure-1-Panel-Layout-Diagram.png',
      Buffer.from('png bytes').toString('base64'),
      'image/png',
      'Project',
      { orgUrl: 'https://ado.example', pat: 'x' },
    );
  });

  it('attaches using existingAdoId for a dedup_skip entry', async () => {
    const uploadAttachment = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1',
          adoProject: 'Project',
          dryRunDiff: [
            { localId: 'n0', parentLocalId: null, type: 'Requirement', title: 'Req', description: 'd0', action: 'dedup_skip', existingAdoId: 777, sourceHash: 'h0', customerId: null, figureIds: ['f0'] },
          ],
        }),
      },
      jobFigureFile: {
        findUnique: jest.fn().mockResolvedValue({ id: 'jff-1', jobId: 'job-1', figureId: 'f0', bytes: Buffer.from('png bytes'), mimeType: 'image/png' }),
        delete: jest.fn().mockResolvedValue(undefined),
      },
    };
    const service = new JobsService(prisma as any, { uploadAttachment } as any, { record: jest.fn() } as any, {} as any, 'redis://unused');

    const result = await service.attachFigureToAdo('job-1', 'n0', 'f0');

    expect(uploadAttachment).toHaveBeenCalledWith(777, 'f0.png', expect.any(String), 'image/png', 'Project', undefined);
    expect(result.adoId).toBe(777);
  });

  it('falls back to CreatedItemMapping for a "create" entry (post-confirm)', async () => {
    const uploadAttachment = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1',
          adoProject: 'Project',
          dryRunDiff: [
            { localId: 'n0', parentLocalId: null, type: 'Requirement', title: 'Req', description: 'd0', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null, figureIds: ['f0'] },
          ],
        }),
      },
      createdItemMapping: { findUnique: jest.fn().mockResolvedValue({ jobId: 'job-1', localId: 'n0', adoWorkItemId: 321, linked: true }) },
      jobFigureFile: {
        findUnique: jest.fn().mockResolvedValue({ id: 'jff-1', jobId: 'job-1', figureId: 'f0', bytes: Buffer.from('png bytes'), mimeType: 'image/png' }),
        delete: jest.fn().mockResolvedValue(undefined),
      },
    };
    const service = new JobsService(prisma as any, { uploadAttachment } as any, { record: jest.fn() } as any, {} as any, 'redis://unused');

    const result = await service.attachFigureToAdo('job-1', 'n0', 'f0');

    expect(prisma.createdItemMapping.findUnique).toHaveBeenCalledWith({ where: { jobId_localId: { jobId: 'job-1', localId: 'n0' } } });
    expect(uploadAttachment).toHaveBeenCalledWith(321, 'f0.png', expect.any(String), 'image/png', 'Project', undefined);
    expect(result.adoId).toBe(321);
  });

  it('throws BadRequestException when the entry has no resolved ADO id yet', async () => {
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1',
          dryRunDiff: [
            { localId: 'n0', parentLocalId: null, type: 'Requirement', title: 'Req', description: 'd0', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null, figureIds: ['f0'] },
          ],
        }),
      },
      createdItemMapping: { findUnique: jest.fn().mockResolvedValue(null) },
    };
    const service = new JobsService(prisma as any, { uploadAttachment: jest.fn() } as any, { record: jest.fn() } as any, {} as any, 'redis://unused');

    await expect(service.attachFigureToAdo('job-1', 'n0', 'f0')).rejects.toThrow('no resolved ADO work item id yet');
  });

  it('throws NotFoundException when the job does not exist', async () => {
    const prisma = { job: { findUnique: jest.fn().mockResolvedValue(null) } };
    const service = new JobsService(prisma as any, {} as any, { record: jest.fn() } as any, {} as any, 'redis://unused');

    await expect(service.attachFigureToAdo('missing', 'n0', 'f0')).rejects.toThrow('not found');
  });

  it('throws NotFoundException when the diff entry does not exist', async () => {
    const prisma = { job: { findUnique: jest.fn().mockResolvedValue({ id: 'job-1', dryRunDiff: [] }) } };
    const service = new JobsService(prisma as any, {} as any, { record: jest.fn() } as any, {} as any, 'redis://unused');

    await expect(service.attachFigureToAdo('job-1', 'missing-local-id', 'f0')).rejects.toThrow('not found');
  });

  it('throws NotFoundException when the figure was never stored or already attached', async () => {
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1',
          dryRunDiff: [
            { localId: 'n0', parentLocalId: null, type: 'Requirement', title: 'Req', description: 'd0', action: 'reuse', existingAdoId: 555, sourceHash: 'h0', customerId: null, figureIds: ['f0'] },
          ],
        }),
      },
      jobFigureFile: { findUnique: jest.fn().mockResolvedValue(null) },
    };
    const service = new JobsService(prisma as any, { uploadAttachment: jest.fn() } as any, { record: jest.fn() } as any, {} as any, 'redis://unused');

    await expect(service.attachFigureToAdo('job-1', 'n0', 'f0')).rejects.toThrow('not found');
  });

  it('throws the adoProject hard-fail only after entry/figure are confirmed to exist, not before -- a caller asking about a missing entry or figure must see THAT error, not a generic one', async () => {
    const uploadAttachment = jest.fn();
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1',
          adoProject: null,
          dryRunDiff: [
            { localId: 'n0', parentLocalId: null, type: 'Requirement', title: 'Req', description: 'd0', action: 'reuse', existingAdoId: 555, sourceHash: 'h0', customerId: null, figureIds: ['f0'] },
          ],
        }),
      },
      jobFigureFile: {
        findUnique: jest.fn().mockResolvedValue({ id: 'jff-1', jobId: 'job-1', figureId: 'f0', bytes: Buffer.from('png bytes'), mimeType: 'image/png' }),
      },
    };
    const service = new JobsService(prisma as any, { uploadAttachment } as any, { record: jest.fn() } as any, {} as any, 'redis://unused');

    await expect(service.attachFigureToAdo('job-1', 'n0', 'f0')).rejects.toThrow(/has no adoProject set/);
    expect(uploadAttachment).not.toHaveBeenCalled();
  });
});

describe('JobsService.retryTraceLinkWrite', () => {
  it('links, deletes the failure row, and shrinks the warning to the remaining failures (2 outstanding, 1 retried)', async () => {
    const linkWorkItems = jest.fn().mockResolvedValue(undefined);
    const jobTraceLinkFailureDelete = jest.fn().mockResolvedValue(undefined);
    const jobUpdate = jest.fn().mockResolvedValue(undefined);
    const remainingFailure = {
      id: 'failure-2',
      jobId: 'job-1',
      sourceLocalId: 'n1',
      sourceAdoId: 102,
      targetAdoId: 100,
      referenceName: 'Elisra.CoveredBy-Reverse',
      error: 'ADO rejected the rel',
      createdAt: new Date(),
    };
    const prisma = {
      jobTraceLinkFailure: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'failure-1',
          jobId: 'job-1',
          sourceLocalId: 'n0',
          sourceAdoId: 101,
          targetAdoId: 100,
          referenceName: 'Elisra.CoveredBy-Reverse',
          error: 'ADO rejected the rel',
          createdAt: new Date(),
        }),
        delete: jobTraceLinkFailureDelete,
        findMany: jest.fn().mockResolvedValue([remainingFailure]),
      },
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1',
          warnings: [
            {
              kind: 'trace_link_write_failed',
              severity: 'pipeline_issue',
              nodeIds: ['n0', 'n1'],
              detail: {},
              raw: '2 trace links failed to write to Azure DevOps and can be retried from the node detail panel.',
            },
          ],
        }),
        update: jobUpdate,
      },
    };
    const service = new JobsService(prisma as any, { linkWorkItems } as any, { record: jest.fn() } as any, {} as any, 'redis://unused');

    const result = await service.retryTraceLinkWrite('job-1', 'failure-1', { orgUrl: 'https://ado.example', pat: 'x' });

    expect(linkWorkItems).toHaveBeenCalledWith(101, 100, 'Elisra.CoveredBy-Reverse', { orgUrl: 'https://ado.example', pat: 'x' });
    expect(jobTraceLinkFailureDelete).toHaveBeenCalledWith({ where: { id: 'failure-1' } });
    expect(result).toEqual({ written: true, sourceAdoId: 101, targetAdoId: 100 });

    expect(jobUpdate).toHaveBeenCalledWith({
      where: { id: 'job-1' },
      data: {
        warnings: [
          {
            kind: 'trace_link_write_failed',
            severity: 'pipeline_issue',
            nodeIds: ['n1'],
            detail: {},
            raw: '1 trace link failed to write to Azure DevOps and can be retried from the node detail panel.',
          },
        ],
      },
    });
  });

  it('removes the trace_link_write_failed warning entirely when retrying the last outstanding failure, leaving other warnings untouched', async () => {
    const linkWorkItems = jest.fn().mockResolvedValue(undefined);
    const jobUpdate = jest.fn().mockResolvedValue(undefined);
    const otherWarning = { kind: 'some_other_warning', severity: 'pipeline_issue', nodeIds: ['n9'], detail: {}, raw: 'unrelated' };
    const prisma = {
      jobTraceLinkFailure: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'failure-1',
          jobId: 'job-1',
          sourceLocalId: 'n0',
          sourceAdoId: 101,
          targetAdoId: 100,
          referenceName: 'Elisra.CoveredBy-Reverse',
          error: 'ADO rejected the rel',
          createdAt: new Date(),
        }),
        delete: jest.fn().mockResolvedValue(undefined),
        findMany: jest.fn().mockResolvedValue([]),
      },
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1',
          warnings: [
            otherWarning,
            {
              kind: 'trace_link_write_failed',
              severity: 'pipeline_issue',
              nodeIds: ['n0'],
              detail: {},
              raw: '1 trace link failed to write to Azure DevOps and can be retried from the node detail panel.',
            },
          ],
        }),
        update: jobUpdate,
      },
    };
    const service = new JobsService(prisma as any, { linkWorkItems } as any, { record: jest.fn() } as any, {} as any, 'redis://unused');

    const result = await service.retryTraceLinkWrite('job-1', 'failure-1');

    expect(result).toEqual({ written: true, sourceAdoId: 101, targetAdoId: 100 });
    expect(jobUpdate).toHaveBeenCalledWith({
      where: { id: 'job-1' },
      data: { warnings: [otherWarning] },
    });
  });

  it('throws NotFoundException when no failure row matches the id', async () => {
    const prisma = {
      jobTraceLinkFailure: { findUnique: jest.fn().mockResolvedValue(null) },
    };
    const service = new JobsService(prisma as any, { linkWorkItems: jest.fn() } as any, { record: jest.fn() } as any, {} as any, 'redis://unused');

    await expect(service.retryTraceLinkWrite('job-1', 'missing-failure')).rejects.toThrow('not found');
  });

  it('throws NotFoundException when the failure row belongs to a different job', async () => {
    const prisma = {
      jobTraceLinkFailure: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'failure-1',
          jobId: 'job-2',
          sourceLocalId: 'n0',
          sourceAdoId: 101,
          targetAdoId: 100,
          referenceName: 'Elisra.CoveredBy-Reverse',
          error: 'ADO rejected the rel',
          createdAt: new Date(),
        }),
      },
    };
    const service = new JobsService(prisma as any, { linkWorkItems: jest.fn() } as any, { record: jest.fn() } as any, {} as any, 'redis://unused');

    await expect(service.retryTraceLinkWrite('job-1', 'failure-1')).rejects.toThrow('not found');
  });
});

describe('JobsService.submit', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  // Plan S1 (durable Start): the job and its file are one write; queued only after it commits.
  const submitPrisma = (over: Record<string, unknown> = {}) => ({
    job: { create: jest.fn().mockResolvedValue({ id: 'job-1', attempt: 1 }), updateMany: jest.fn().mockResolvedValue({ count: 1 }), findUnique: jest.fn().mockResolvedValue(null) },
    auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
    ...over,
  });
  const small = { areaPath: 'Project\\Area1', adoProject: 'Project', userId: 'u', mode: 'baseline' as const, fileBuffer: Buffer.from('small file'), filename: 'doc.txt', sourceHash: 'hash-1' };

  it('saves the job and its file in one write, then queues it and marks it queued', async () => {
    const queueAdd = jest.spyOn(Queue.prototype, 'add').mockResolvedValue(undefined as any);
    queueAdd.mockClear();
    const prisma = submitPrisma();
    const service = new JobsService(prisma as any, {} as any, { record: jest.fn() } as any, {} as any, 'redis://unused', undefined, undefined, 1000);

    await expect(service.submit(small)).resolves.toEqual({ jobId: 'job-1' });

    expect(prisma.job.create.mock.calls[0][0].data.sourceFile).toEqual({ create: { bytes: Buffer.from('small file') } });
    expect(queueAdd).toHaveBeenCalledTimes(1);
    expect(queueAdd.mock.calls[0][2]).toEqual({ jobId: 'job-1' });
    expect(queueAdd.mock.calls[0][1]).toMatchObject({ id: 'job-1', attempt: 1, fileBufferBase64: Buffer.from('small file').toString('base64') });
    expect(prisma.job.updateMany).toHaveBeenCalledWith({ where: { id: 'job-1', attempt: 1 }, data: { enqueuedAt: expect.any(Date) } });
  });

  it('creates no job when the file cannot be kept, says "upload again", and queues nothing', async () => {
    const queueAdd = jest.spyOn(Queue.prototype, 'add').mockResolvedValue(undefined as any);
    queueAdd.mockClear();
    const failed = new Prisma.PrismaClientKnownRequestError('disk full', { code: 'P2034', clientVersion: 'x' });
    const prisma = submitPrisma();
    prisma.job.create.mockRejectedValue(failed);
    const service = new JobsService(prisma as any, {} as any, { record: jest.fn() } as any, {} as any, 'redis://unused', undefined, undefined, 1000);

    const err = await service.submit(small).catch((x) => x);

    expect(err.getStatus()).toBe(503);
    expect(err.getResponse()).toMatchObject({ code: 'file_not_kept', message: expect.stringContaining('Upload it again') });
    expect(queueAdd).not.toHaveBeenCalled();
    expect(prisma.auditEntry.create).not.toHaveBeenCalled();
  });

  it('refuses a file over the kept-file cap before creating anything', async () => {
    const prisma = submitPrisma();
    const service = new JobsService(prisma as any, {} as any, { record: jest.fn() } as any, {} as any, 'redis://unused', undefined, undefined, 5);

    await expect(service.submit({ ...small, fileBuffer: Buffer.from('a file bigger than 5 bytes') })).rejects.toMatchObject({ status: 413 });
    expect(prisma.job.create).not.toHaveBeenCalled();
  });

  it('a failed enqueue still returns the saved job, leaves it unmarked, and the reconciler queues it exactly once', async () => {
    const queueAdd = jest.spyOn(Queue.prototype, 'add').mockRejectedValueOnce(new Error('redis down')).mockResolvedValue(undefined as any);
    queueAdd.mockClear();
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const row = { id: 'job-1', attempt: 1, areaPath: 'Project\\Area1', adoProject: 'Project', parentWorkItemId: null, userId: 'u', dedupScope: 'area_path', mode: 'baseline', originalFilename: 'doc.txt', requestedModel: 'm', documentOverview: null, fileRulebook: null, fileRulebookHash: null, createdAt: new Date(Date.now() - 60_000) };
    const prisma = submitPrisma({
      jobSourceFile: { findUnique: jest.fn().mockResolvedValue({ jobId: 'job-1', bytes: Buffer.from('small file') }) },
    });
    (prisma.job as any).findMany = jest.fn().mockResolvedValue([row]);
    const service = new JobsService(prisma as any, {} as any, { record: jest.fn() } as any, {} as any, 'redis://unused', undefined, undefined, 1000);
    jest.spyOn(Queue.prototype, 'getJob').mockResolvedValue(undefined as any);

    await expect(service.submit(small)).resolves.toEqual({ jobId: 'job-1' });
    expect(prisma.job.updateMany).not.toHaveBeenCalled(); // not marked queued

    await expect(service.reconcileUnqueued(30_000, 3_600_000)).resolves.toEqual(['job-1']);
    expect(queueAdd).toHaveBeenCalledTimes(2); // the failed add, then the reconciler's
    expect(queueAdd.mock.calls[1][1]).toMatchObject({ id: 'job-1', model: 'm', fileBufferBase64: Buffer.from('small file').toString('base64') });
    expect(queueAdd.mock.calls[1][2]).toEqual({ jobId: 'job-1' });
    expect(prisma.job.updateMany).toHaveBeenCalledWith({ where: { id: 'job-1', attempt: 1 }, data: { enqueuedAt: expect.any(Date) } });
  });

  it('the reconciler only marks a job that is already in the queue (no second queue entry)', async () => {
    const queueAdd = jest.spyOn(Queue.prototype, 'add').mockResolvedValue(undefined as any);
    queueAdd.mockClear();
    const prisma = submitPrisma();
    (prisma.job as any).findMany = jest.fn().mockResolvedValue([{ id: 'job-1', createdAt: new Date(0) }]);
    const service = new JobsService(prisma as any, {} as any, { record: jest.fn() } as any, {} as any, 'redis://unused');
    jest.spyOn(Queue.prototype, 'getJob').mockResolvedValue({ id: 'job-1', getState: jest.fn().mockResolvedValue('waiting') } as any);

    await service.reconcileUnqueued(30_000, 3_600_000);

    expect(queueAdd).not.toHaveBeenCalled();
    expect(prisma.job.updateMany).toHaveBeenCalledWith({ where: { id: 'job-1', enqueuedAt: null }, data: { enqueuedAt: expect.any(Date) } });
  });

  it('a job that can never be queued fails with "Could not start" once it is past the give-up time', async () => {
    jest.spyOn(Queue.prototype, 'add').mockRejectedValue(new Error('redis down'));
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const row = { id: 'job-1', attempt: 1, areaPath: 'P\\A', adoProject: 'P', parentWorkItemId: null, userId: 'u', dedupScope: 'area_path', mode: 'baseline', originalFilename: 'd.txt', requestedModel: null, documentOverview: null, fileRulebook: null, fileRulebookHash: null, createdAt: new Date(Date.now() - 2 * 3_600_000) };
    const prisma = submitPrisma({ jobSourceFile: { findUnique: jest.fn().mockResolvedValue({ jobId: 'job-1', bytes: Buffer.from('x') }) } });
    (prisma.job as any).findMany = jest.fn().mockResolvedValue([row]);
    const service = new JobsService(prisma as any, {} as any, { record: jest.fn() } as any, {} as any, 'redis://unused');
    jest.spyOn(Queue.prototype, 'getJob').mockResolvedValue(undefined as any);

    await expect(service.reconcileUnqueued(30_000, 3_600_000)).resolves.toEqual([]);
    expect(prisma.job.updateMany).toHaveBeenCalledWith({
      where: { id: 'job-1', status: 'pending', enqueuedAt: null },
      data: expect.objectContaining({ status: 'failed', failureClass: 'start_failed', failureMessage: expect.stringContaining('Could not start') }),
    });
  });

  it('the same intake key sent again returns the same job: one row, one queue entry', async () => {
    const queueAdd = jest.spyOn(Queue.prototype, 'add').mockResolvedValue(undefined as any);
    queueAdd.mockClear();
    const prisma = submitPrisma();
    prisma.job.findUnique.mockResolvedValueOnce(null).mockResolvedValue({ id: 'job-1' });
    const service = new JobsService(prisma as any, {} as any, { record: jest.fn() } as any, {} as any, 'redis://unused', undefined, undefined, 1000);

    const first = await service.submit({ ...small, intakeKey: 'key-12345678' });
    const again = await service.submit({ ...small, intakeKey: 'key-12345678' });

    expect(first).toEqual({ jobId: 'job-1' });
    expect(again).toEqual({ jobId: 'job-1' });
    expect(prisma.job.create).toHaveBeenCalledTimes(1);
    expect(queueAdd).toHaveBeenCalledTimes(1);
    expect(prisma.job.findUnique).toHaveBeenCalledWith({ where: { userId_intakeKey: { userId: 'u', intakeKey: 'key-12345678' } }, select: { id: true } });
  });

  it('two Starts with one key at the same instant: the loser of the unique index returns the winner\'s job', async () => {
    const queueAdd = jest.spyOn(Queue.prototype, 'add').mockResolvedValue(undefined as any);
    queueAdd.mockClear();
    const prisma = submitPrisma();
    prisma.job.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'job-winner' });
    prisma.job.create.mockRejectedValue(new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: 'x' }));
    const service = new JobsService(prisma as any, {} as any, { record: jest.fn() } as any, {} as any, 'redis://unused', undefined, undefined, 1000);

    await expect(service.submit({ ...small, intakeKey: 'key-12345678' })).resolves.toEqual({ jobId: 'job-winner' });
    expect(queueAdd).not.toHaveBeenCalled();
  });

  it('keeps how wide the duplicate check looks on the job and sends it to the worker, defaulting to the area path', async () => {
    const queueAdd = jest.spyOn(Queue.prototype, 'add').mockResolvedValue(undefined as any);
    queueAdd.mockClear(); // a spy left by an earlier test keeps its calls
    const prisma = submitPrisma();
    const jobCreate = prisma.job.create;
    jobCreate.mockImplementation(async ({ data }: any) => ({ id: 'job-1', attempt: 1, dedupScope: data.dedupScope, areaPath: data.areaPath, mode: data.mode, originalFilename: data.originalFilename }));
    const service = new JobsService(prisma as any, {} as any, { record: jest.fn() } as any, {} as any, 'redis://unused');
    const base = { areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'baseline' as const, fileBuffer: Buffer.from('x'), filename: 'doc.txt', sourceHash: 'h' };

    await service.submit({ ...base, dedupScope: 'project' });
    await service.submit(base);

    expect(jobCreate.mock.calls[0][0].data.dedupScope).toBe('project');
    expect(queueAdd.mock.calls[0][1]).toMatchObject({ dedupScope: 'project' });
    expect(jobCreate.mock.calls[1][0].data.dedupScope).toBe('area_path');
    expect(queueAdd.mock.calls[1][1]).toMatchObject({ dedupScope: 'area_path' });
  });

  it('a resubmitted job keeps the scope of the original', async () => {
    jest.spyOn(Queue.prototype, 'add').mockResolvedValue(undefined as any);
    const jobCreate = jest.fn().mockResolvedValue({ id: 'job-2' });
    const prisma = {
      job: {
        findUnique: jest.fn().mockResolvedValue({ id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: 'u', mode: 'survey', originalFilename: 'd.txt', sourceHash: 'h', state: 'Proposed', iterationPath: null, model: null, documentOverview: null, dedupScope: 'project' }),
        create: jobCreate,
      },
      jobSourceFile: { findUnique: jest.fn().mockResolvedValue({ jobId: 'job-1', bytes: Buffer.from('b') }), create: jest.fn() },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(prisma as any, {} as any, { record: jest.fn() } as any, {} as any, 'redis://unused');

    await service.resubmit('job-1');

    expect(jobCreate.mock.calls[0][0].data.dedupScope).toBe('project');
  });

  it.each([
    ['no state chosen ("Default")', undefined, ''],
    ['a state chosen in the wizard', 'Active', 'Active'],
  ])('stores %s as %p, never a guessed starting state', async (_label, chosen, stored) => {
    jest.spyOn(Queue.prototype, 'add').mockResolvedValue(undefined as any);
    const jobCreate = jest.fn().mockResolvedValue({ id: 'job-1' });
    const prisma = {
      job: { create: jobCreate },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
      jobSourceFile: { create: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(prisma as any, {} as any, { record: jest.fn() } as any, {} as any, 'redis://unused');

    await service.submit({
      areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'baseline',
      fileBuffer: Buffer.from('x'), filename: 'doc.txt', sourceHash: 'hash-1',
      ...(chosen !== undefined ? { state: chosen } : {}),
    });

    expect(jobCreate.mock.calls[0][0].data.state).toBe(stored);
  });

  it('persists documentOverview on the created job when provided', async () => {
    jest.spyOn(Queue.prototype, 'add').mockResolvedValue(undefined as any);
    const jobCreate = jest.fn().mockResolvedValue({ id: 'job-1' });
    const prisma = {
      job: { create: jobCreate },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(prisma as any, {} as any, { record: jest.fn() } as any, {} as any, 'redis://unused');

    await service.submit({
      areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'survey',
      fileBuffer: Buffer.from('doc'), filename: 'doc.docx', sourceHash: 'hash-1',
      documentOverview: { synopsis: 'About a backplane.', caveat: null },
    });

    expect(jobCreate).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ documentOverview: { synopsis: 'About a backplane.', caveat: null } }) }),
    );
  });

  it('persists a null documentOverview when omitted (BASELINE, or SURVEY with no override)', async () => {
    jest.spyOn(Queue.prototype, 'add').mockResolvedValue(undefined as any);
    const jobCreate = jest.fn().mockResolvedValue({ id: 'job-1' });
    const prisma = {
      job: { create: jobCreate },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(prisma as any, {} as any, { record: jest.fn() } as any, {} as any, 'redis://unused');

    await service.submit({
      areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'baseline',
      fileBuffer: Buffer.from('doc'), filename: 'doc.docx', sourceHash: 'hash-1',
    });

    expect(jobCreate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ documentOverview: Prisma.DbNull }) }));
  });
});

describe('JobsService.resubmit', () => {
  it('throws not found for an unknown job', async () => {
    const prisma = { job: { findUnique: jest.fn().mockResolvedValue(null) } };
    const service = new JobsService(prisma as any, {} as any, { record: jest.fn() } as any, {} as any, 'redis://unused');

    await expect(service.resubmit('unknown')).rejects.toThrow('not found');
  });

  it('throws not found when the job has no retained source file', async () => {
    const prisma = {
      job: { findUnique: jest.fn().mockResolvedValue({ id: 'job-1' }) },
      jobSourceFile: { findUnique: jest.fn().mockResolvedValue(null) },
    };
    const service = new JobsService(prisma as any, {} as any, { record: jest.fn() } as any, {} as any, 'redis://unused');

    await expect(service.resubmit('job-1')).rejects.toThrow('no retained source file');
  });

  it('creates a new job with the original config and bytes, without mutating the source job', async () => {
    jest.spyOn(Queue.prototype, 'add').mockResolvedValue(undefined as any);
    const jobCreate = jest.fn().mockResolvedValue({ id: 'job-2' });
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: 'user-1', customerId: 'CUST-1', mode: 'survey',
          originalFilename: 'doc.txt', sourceHash: 'hash-1', state: 'Approved', iterationPath: 'Iter\\1',
        }),
        create: jobCreate,
      },
      jobSourceFile: { findUnique: jest.fn().mockResolvedValue({ jobId: 'job-1', bytes: Buffer.from('original bytes') }) },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(prisma as any, {} as any, { record: jest.fn() } as any, {} as any, 'redis://unused');

    const result = await service.resubmit('job-1');

    expect(jobCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        areaPath: 'Project\\Area1', adoProject: 'Project', userId: 'user-1', mode: 'survey',
        state: 'Approved', iterationPath: 'Iter\\1', originalFilename: 'doc.txt', sourceHash: 'hash-1',
      }),
    });
    expect(result).toEqual({ jobId: 'job-2' });
  });

  it('forwards the original job documentOverview so a resubmitted SURVEY job keeps its synopsis', async () => {
    jest.spyOn(Queue.prototype, 'add').mockResolvedValue(undefined as any);
    const jobCreate = jest.fn().mockResolvedValue({ id: 'job-2' });
    const prisma = {
      job: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: 'user-1', mode: 'survey',
          originalFilename: 'doc.txt', sourceHash: 'hash-1', state: 'Approved', iterationPath: 'Iter\\1',
          model: 'gpt-4o', documentOverview: { synopsis: 'About a backplane.', caveat: 'Unusually deep.' },
        }),
        create: jobCreate,
      },
      jobSourceFile: { findUnique: jest.fn().mockResolvedValue({ jobId: 'job-1', bytes: Buffer.from('original bytes') }) },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(prisma as any, {} as any, { record: jest.fn() } as any, {} as any, 'redis://unused');

    await service.resubmit('job-1');

    expect(jobCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        documentOverview: { synopsis: 'About a backplane.', caveat: 'Unusually deep.' },
      }),
    });
  });
  it('keeps the customer-code choice with the stored rulebook, and says under SSE that the new run reads the structure itself', async () => {
    jest.spyOn(Queue.prototype, 'add').mockResolvedValue(undefined as any);
    const jobCreate = jest.fn().mockResolvedValue({ id: 'job-2' });
    const rule = { column: 'Status/owner', segments: [{ kind: 'digits', min: 1, max: 3 }], example: '1', enabled: true };
    const prisma = {
      job: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: 'user-1', mode: 'survey', originalFilename: 'doc.txt',
          sourceHash: 'hash-1', state: 'Approved', iterationPath: 'Iter\\1', fileRulebook: { version: 1, tables: {}, document: null, customer_code: rule }, fileRulebookHash: null,
        }),
        create: jobCreate,
      },
      jobSourceFile: { findUnique: jest.fn().mockResolvedValue({ jobId: 'job-1', bytes: Buffer.from('b') }) },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(prisma as any, {} as any, { record: jest.fn() } as any, {} as any, 'redis://unused');
    await service.resubmit('job-1', { readsStructure: true });
    expect(jobCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ readsStructure: true, fileRulebook: expect.objectContaining({ customer_code: rule }) }) });
  });
});

describe('JobsService.list', () => {
  it('lists jobs newest-first with item counts derived from a separate raw-SQL query, not a full dryRunDiff fetch', async () => {
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'j2',
            mode: 'survey',
            status: 'diff_ready',
            areaPath: 'Proj\\B',
            adoProject: 'Proj',
            originalFilename: 'b.docx',
            createdAt: new Date('2026-07-09T10:00:00Z'),
            batchId: null,
            _count: { createdItemMappings: 0 },
          },
          {
            id: 'j1',
            mode: 'baseline',
            status: 'succeeded',
            areaPath: 'Proj\\A',
            adoProject: 'Proj',
            originalFilename: 'a.docx',
            createdAt: new Date('2026-07-08T10:00:00Z'),
            batchId: 'batch-1',
            _count: { createdItemMappings: 1 },
          },
        ]),
      },
      $queryRaw: jest.fn().mockResolvedValue([
        { id: 'j2', itemCount: 3 },
        { id: 'j1', itemCount: 1 },
      ]),
    };
    const service = new JobsService(prisma as any, {} as any, { record: jest.fn() } as any, {} as any, 'redis://unused');

    const result = await service.list();

    expect(prisma.job.findMany).toHaveBeenCalledWith(expect.objectContaining({ orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] }));
    const callArg = prisma.job.findMany.mock.calls[0][0];
    expect(callArg.select).not.toHaveProperty('dryRunDiff');
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    expect(result).toEqual([
      { id: 'j2', mode: 'survey', status: 'diff_ready', areaPath: 'Proj\\B', originalFilename: 'b.docx', itemCount: 3, createdItemCount: 0, createdAt: new Date('2026-07-09T10:00:00Z'), batchId: null, failureClass: null, reviewedCount: null, reviewableCount: null },
      { id: 'j1', mode: 'baseline', status: 'succeeded', areaPath: 'Proj\\A', originalFilename: 'a.docx', itemCount: 1, createdItemCount: 1, createdAt: new Date('2026-07-08T10:00:00Z'), batchId: 'batch-1', failureClass: null, reviewedCount: null, reviewableCount: null },
    ]);
  });

  it('counts "N of M reviewed" for the jobs in review on this page only, with ancestor exclusion, and null for every other job', async () => {
    const row = (id: string, status: string) => ({
      id, mode: 'baseline', status, areaPath: 'P\\A', adoProject: 'P', originalFilename: `${id}.docx`, createdAt: new Date('2026-07-09T10:00:00Z'), batchId: null,
      failureClass: null, _count: { createdItemMappings: 0 },
    });
    const create = (localId: string, extra: Record<string, unknown> = {}) => ({ localId, parentLocalId: null, type: 'Requirement', action: 'create', ...extra });
    const findMany = jest
      .fn()
      .mockResolvedValueOnce([row('r1', 'diff_ready'), row('done', 'succeeded'), row('r2', 'diff_ready'), row('run', 'running')])
      .mockResolvedValueOnce([
        {
          id: 'r1',
          dryRunDiff: [
            create('a', { reviewed: true }),
            create('b'),
            create('x', { type: 'Feature', excluded: true }),
            create('under', { parentLocalId: 'x', reviewed: true }),
            create('reused', { action: 'reuse', reviewed: true }),
          ],
        },
        { id: 'r2', dryRunDiff: null },
      ]);
    const prisma = { job: { findMany }, $queryRaw: jest.fn().mockResolvedValue([]) };
    const service = new JobsService(prisma as any, {} as any, { record: jest.fn() } as any, {} as any, 'redis://unused');

    const result = await service.list('user-1', { skip: 0, take: 4 });

    expect(findMany).toHaveBeenCalledTimes(2);
    expect(findMany.mock.calls[1][0]).toEqual({ where: { id: { in: ['r1', 'r2'] } }, select: { id: true, dryRunDiff: true } });
    expect(result.map((r) => [r.id, r.reviewedCount, r.reviewableCount])).toEqual([
      ['r1', 1, 2],
      ['done', null, null],
      ['r2', null, null],
      ['run', null, null],
    ]);
  });

  it('does not read any diff when no job on the page is in review', async () => {
    const findMany = jest.fn().mockResolvedValueOnce([
      { id: 'j1', mode: 'survey', status: 'succeeded', areaPath: 'P\\A', originalFilename: 'a.docx', createdAt: new Date(), batchId: null, failureClass: null, _count: { createdItemMappings: 0 } },
    ]);
    const prisma = { job: { findMany }, $queryRaw: jest.fn().mockResolvedValue([]) };
    const service = new JobsService(prisma as any, {} as any, { record: jest.fn() } as any, {} as any, 'redis://unused');
    await service.list();
    expect(findMany).toHaveBeenCalledTimes(1);
  });

  it('carries the short failure class of a failed job (so the list can say why), and null for every other row', async () => {
    const row = (id: string, status: string, failureClass: string | null) => ({
      id, mode: 'survey', status, areaPath: 'P\\A', adoProject: 'P', originalFilename: `${id}.docx`, createdAt: new Date('2026-07-09T10:00:00Z'), batchId: null,
      failureClass, _count: { createdItemMappings: 0 },
    });
    const prisma = {
      job: { findMany: jest.fn().mockResolvedValue([row('f1', 'failed', 'connection_reset'), row('ok', 'diff_ready', null)]) },
      $queryRaw: jest.fn().mockResolvedValue([{ id: 'f1', itemCount: 0 }, { id: 'ok', itemCount: 4 }]),
    };
    const service = new JobsService(prisma as any, {} as any, { record: jest.fn() } as any, {} as any, 'redis://unused');
    const result = await service.list();
    expect(prisma.job.findMany.mock.calls[0][0].select).toMatchObject({ failureClass: true });
    expect(result.map((r) => [r.id, r.failureClass])).toEqual([['f1', 'connection_reset'], ['ok', null]]);
  });

  it('scopes the query to userId when provided -- ownership, matching every per-job route', async () => {
    const prisma = { job: { findMany: jest.fn().mockResolvedValue([]) }, $queryRaw: jest.fn() };
    const service = new JobsService(prisma as any, {} as any, { record: jest.fn() } as any, {} as any, 'redis://unused');

    await service.list('user-1');

    expect(prisma.job.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { userId: 'user-1' } }));
  });

  it('queries all jobs (no where filter) when userId is omitted', async () => {
    const prisma = { job: { findMany: jest.fn().mockResolvedValue([]) }, $queryRaw: jest.fn() };
    const service = new JobsService(prisma as any, {} as any, { record: jest.fn() } as any, {} as any, 'redis://unused');

    await service.list();

    expect(prisma.job.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: {} }));
  });

  it('passes skip/take through to the underlying query when provided', async () => {
    const prisma = { job: { findMany: jest.fn().mockResolvedValue([]) }, $queryRaw: jest.fn() };
    const service = new JobsService(prisma as any, {} as any, { record: jest.fn() } as any, {} as any, 'redis://unused');

    await service.list(undefined, { skip: 20, take: 10 });

    expect(prisma.job.findMany).toHaveBeenCalledWith(expect.objectContaining({ skip: 20, take: 10 }));
  });

  it('omits skip/take (fetches everything) when pagination is not provided -- byte-identical to before this fix', async () => {
    const prisma = { job: { findMany: jest.fn().mockResolvedValue([]) }, $queryRaw: jest.fn() };
    const service = new JobsService(prisma as any, {} as any, { record: jest.fn() } as any, {} as any, 'redis://unused');

    await service.list();

    expect(prisma.job.findMany).toHaveBeenCalledWith(expect.objectContaining({ skip: undefined, take: undefined }));
  });

  it('does not run the item-count query at all when there are no rows', async () => {
    const prisma = { job: { findMany: jest.fn().mockResolvedValue([]) }, $queryRaw: jest.fn() };
    const service = new JobsService(prisma as any, {} as any, { record: jest.fn() } as any, {} as any, 'redis://unused');

    const result = await service.list();

    expect(result).toEqual([]);
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });
});

describe('JobsService.getById', () => {
  it('returns kbCitations alongside the existing job fields', async () => {
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1',
          status: 'diff_ready',
          mode: 'survey',
          dryRunDiff: [{ localId: 'n0' }],
          warnings: null,
          kbCitations: ['doc-a.docx'],
          figureDescriptions: null,
          _count: { createdItemMappings: 0 },
        }),
      },
    };
    const service = new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');

    const result = await service.getById('job-1');

    expect(result).toEqual({
      id: 'job-1',
      status: 'diff_ready',
      mode: 'survey',
      fileContext: null,
      dryRunDiff: [{ localId: 'n0', attachFigureIds: [] }],
      warnings: [],
      kbCitations: ['doc-a.docx'],
      // A job without a target profile (every one before it existed) has no business-impact field.
      businessImpactField: null,
      // A historical job predates the kbCoverage column -- null (unknown),
      // never an error or a fabricated zero.
      kbCoverage: null,
      // A historical job predates the figureDescriptions column -- a null
      // column defaults to [], same convention as warnings above.
      figureDescriptions: [],
      // A historical job predates the tableDescriptions column entirely
      // (absent from the mocked row) -- defaults to [], same convention as
      // figureDescriptions above.
      tableDescriptions: [],
      // A historical job predates the excludedFigureIds/excludedTableIds
      // columns entirely (absent from the mocked row) -- defaults to [],
      // same convention as figureDescriptions above.
      excludedFigureIds: [],
      excludedTableIds: [],
      // No traceLinkFailures relation on the mocked row (the include:
      // {traceLinkFailures: true} clause isn't simulated by this mock) --
      // defaults to [], same convention as the other columns above.
      traceLinkFailures: [],
      // No prior confirm() attempt -- zero durable CreatedItemMapping rows.
      createdItemCount: 0,
      writtenLocalIds: [],
      writtenItems: [],
      dedupScope: 'area_path',
      parentWorkItemId: null,
      failedStage: null,
      failureClass: null,
      failureMessage: null,
      readsStructure: null,
      // Plan S1/S2 fields: a historical row has the defaults.
      attempt: 1,
      diffVersion: 0,
      destinationVersion: 0,
      queued: true,
      phasesDone: [],
      phaseRunning: null,
    });
  });

  it('getById returns writtenLocalIds', async () => {
    const prisma = {
      job: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1',
          status: 'diff_ready',
          mode: 'baseline',
          dryRunDiff: [],
          warnings: null,
          kbCitations: [],
          figureDescriptions: [],
          _count: { createdItemMappings: 2 },
          createdItemMappings: [{ localId: 'n0', adoWorkItemId: 12000 }, { localId: 'n3', adoWorkItemId: 12003 }],
        }),
      },
    };
    const service = new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');

    const result = await service.getById('job-1');

    expect(result?.writtenLocalIds).toEqual(['n0', 'n3']);
    // The Azure DevOps id of each written item, so a written job can show #12000 on its rows instead of reading like a proposal.
    expect(result?.writtenItems).toEqual([
      { localId: 'n0', adoId: 12000 },
      { localId: 'n3', adoId: 12003 },
    ]);
    expect(result?.createdItemCount).toBe(2);
    expect(prisma.job.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        include: expect.objectContaining({ createdItemMappings: { select: { localId: true, adoWorkItemId: true } } }),
      }),
    );
  });

  it('getById returns why a failed job failed, and nulls for a job that has no failure record', async () => {
    const make = (extra: object) => {
      const prisma = {
        job: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'job-f', status: 'failed', mode: 'survey', dryRunDiff: null, warnings: null, kbCitations: [], figureDescriptions: [],
            _count: { createdItemMappings: 0 }, createdItemMappings: [], ...extra,
          }),
        },
      };
      return new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');
    };
    const failed = await make({ failedStage: 'infer_hierarchy_start', failureClass: 'timeout', failureMessage: 'fetch failed (UND_ERR_HEADERS_TIMEOUT)' }).getById('job-f');
    expect(failed).toMatchObject({ failedStage: 'infer_hierarchy_start', failureClass: 'timeout', failureMessage: 'fetch failed (UND_ERR_HEADERS_TIMEOUT)' });
    const old = await make({}).getById('job-f');
    expect(old).toMatchObject({ failedStage: null, failureClass: null, failureMessage: null });
  });

  it('getById returns how wide the duplicate check looked, defaulting to the area path for a job from before the setting', async () => {
    const make = (extra: object) => new JobsService({
      job: { findUnique: jest.fn().mockResolvedValue({ id: 'job-d', status: 'diff_ready', mode: 'survey', dryRunDiff: [], warnings: null, kbCitations: [], figureDescriptions: [], _count: { createdItemMappings: 0 }, createdItemMappings: [], ...extra }) },
    } as any, {} as any, {} as any, {} as any, 'redis://unused');
    expect(await make({ dedupScope: 'project' }).getById('job-d')).toMatchObject({ dedupScope: 'project' });
    expect(await make({}).getById('job-d')).toMatchObject({ dedupScope: 'area_path' });
  });

  it('getById returns no written items for a job nothing has been written for', async () => {
    const prisma = {
      job: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-2', status: 'diff_ready', mode: 'survey', dryRunDiff: [], warnings: null, kbCitations: [], figureDescriptions: [],
          _count: { createdItemMappings: 0 }, createdItemMappings: [],
        }),
      },
    };
    const service = new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');
    const result = await service.getById('job-2');
    expect(result?.writtenItems).toEqual([]);
    expect(result?.writtenLocalIds).toEqual([]);
  });

  it('returns traceLinkFailures shaped for the frontend (id/sourceLocalId/sourceAdoId/targetAdoId/referenceName only, no error/createdAt/jobId)', async () => {
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1',
          status: 'diff_ready',
          mode: 'survey',
          dryRunDiff: [],
          warnings: null,
          kbCitations: [],
          figureDescriptions: [],
          traceLinkFailures: [
            {
              id: 'failure-1',
              jobId: 'job-1',
              sourceLocalId: 'n0',
              sourceAdoId: 100,
              targetAdoId: 200,
              referenceName: 'Elisra.CoveredBy-Forward',
              error: 'TF401349: rejected relation',
              createdAt: new Date('2026-08-01T00:00:00Z'),
            },
          ],
          _count: { createdItemMappings: 0 },
        }),
      },
    };
    const service = new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');

    const result = await service.getById('job-1');

    expect(result?.traceLinkFailures).toEqual([
      { id: 'failure-1', sourceLocalId: 'n0', sourceAdoId: 100, targetAdoId: 200, referenceName: 'Elisra.CoveredBy-Forward' },
    ]);
    expect(prisma.job.findUnique).toHaveBeenCalledWith({
      where: { id: 'job-1' },
      include: {
        traceLinkFailures: true,
        _count: { select: { createdItemMappings: true } },
        createdItemMappings: { select: { localId: true, adoWorkItemId: true } },
      },
    });
  });

  it('returns persisted excludedFigureIds/excludedTableIds when the columns have real data', async () => {
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1',
          status: 'diff_ready',
          mode: 'survey',
          dryRunDiff: [],
          warnings: null,
          kbCitations: [],
          figureDescriptions: [],
          excludedFigureIds: ['fig-1', 'fig-2'],
          excludedTableIds: ['tbl-1'],
          _count: { createdItemMappings: 0 },
        }),
      },
    };
    const service = new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');

    const result = await service.getById('job-1');

    expect(result?.excludedFigureIds).toEqual(['fig-1', 'fig-2']);
    expect(result?.excludedTableIds).toEqual(['tbl-1']);
  });

  it('returns persisted figureDescriptions when the column has real data', async () => {
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1',
          status: 'diff_ready',
          mode: 'survey',
          dryRunDiff: [],
          warnings: null,
          kbCitations: [],
          figureDescriptions: [{ figureIndex: 1, caption: 'A block diagram.' }],
          _count: { createdItemMappings: 0 },
        }),
      },
    };
    const service = new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');

    const result = await service.getById('job-1');

    expect(result?.figureDescriptions).toEqual([{ figureIndex: 1, caption: 'A block diagram.' }]);
  });

  it('returns null for an unknown job', async () => {
    const prisma = { job: { findUnique: jest.fn().mockResolvedValue(null) } };
    const service = new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');

    expect(await service.getById('missing')).toBeNull();
  });

  it('returns a nonzero createdItemCount for a diff_ready job with durable partial-write state (300577)', async () => {
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1',
          status: 'diff_ready',
          mode: 'baseline',
          dryRunDiff: [],
          warnings: null,
          kbCitations: [],
          figureDescriptions: [],
          _count: { createdItemMappings: 3 },
        }),
      },
    };
    const service = new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');

    const result = await service.getById('job-1');

    expect(result?.createdItemCount).toBe(3);
  });

  it('returns the persisted kbCoverage', async () => {
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', mode: 'survey', dryRunDiff: [],
          warnings: null, kbCitations: [], figureDescriptions: null,
          kbCoverage: { filesAvailable: 3, filesCited: 1 },
          _count: { createdItemMappings: 0 },
        }),
      },
    };
    const service = new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');

    const result = await service.getById('job-1');

    expect(result?.kbCoverage).toEqual({ filesAvailable: 3, filesCited: 1 });
  });

  it('returns the persisted documentOverview', async () => {
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', mode: 'survey', dryRunDiff: [],
          warnings: null, kbCitations: [], figureDescriptions: null,
          documentOverview: { synopsis: 'About a backplane.', caveat: 'Unusually deep.' },
          _count: { createdItemMappings: 0 },
        }),
      },
    };
    const service = new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');

    const result = await service.getById('job-1');

    expect(result?.documentOverview).toEqual({ synopsis: 'About a backplane.', caveat: 'Unusually deep.' });
  });

  it('returns null documentOverview for a BASELINE job (never attempted)', async () => {
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', mode: 'baseline', dryRunDiff: [],
          warnings: null, kbCitations: [], figureDescriptions: null, documentOverview: null,
          _count: { createdItemMappings: 0 },
        }),
      },
    };
    const service = new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');

    const result = await service.getById('job-1');

    expect(result?.documentOverview).toBeNull();
  });
});

describe('JobsService.onModuleInit', () => {
  it('selects only id/status for orphan-candidate reconciliation, not full Job rows including dryRunDiff', async () => {
    const prisma = { job: { findMany: jest.fn().mockResolvedValue([]) } };
    const service = new JobsService(prisma as any, {} as any, { record: jest.fn() } as any, {} as any, 'redis://unused');

    await service.onModuleInit();

    expect(prisma.job.findMany).toHaveBeenCalledWith({
      where: { status: { in: ['pending', 'running', 'writing'] } },
      select: { id: true, status: true },
    });
  });

  const orphanHarness = (status: string) => {
    const prisma = {
      job: { findMany: jest.fn().mockResolvedValue([{ id: 'job-1', status }]), update: jest.fn().mockResolvedValue({}), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      auditEntry: { create: jest.fn().mockResolvedValue({}) },
    };
    const publisher = { publish: jest.fn().mockResolvedValue(undefined) };
    const service = new JobsService(prisma as any, {} as any, { record: jest.fn() } as any, {} as any, 'redis://unused', undefined, undefined, undefined, publisher as any);
    (service as any).queue = { getJob: jest.fn().mockResolvedValue(undefined) };
    return { prisma, publisher, service };
  };

  // Plan S1 (durable Start): an orphaned job is queued again by the reconciler from its row and kept file, never failed for it.
  it('an orphaned pending job is handed to the reconciler, not failed', async () => {
    const { prisma, publisher, service } = orphanHarness('pending');

    await service.onModuleInit();

    expect(prisma.job.updateMany).toHaveBeenCalledWith({ where: { id: 'job-1', status: 'pending' }, data: { enqueuedAt: null } });
    expect(prisma.job.update).not.toHaveBeenCalled();
    expect(publisher.publish).not.toHaveBeenCalledWith('job-1', 'failed');
  });

  it('an orphaned running job restarts as a new attempt of the same job, not failed', async () => {
    const { prisma, publisher, service } = orphanHarness('running');

    await service.onModuleInit();

    expect(prisma.job.updateMany).toHaveBeenCalledWith({
      where: { id: 'job-1', status: 'running' },
      data: { status: 'pending', enqueuedAt: null, attempt: { increment: 1 } },
    });
    expect(prisma.auditEntry.create).toHaveBeenCalledWith({ data: { jobId: 'job-1', message: expect.stringContaining('Restarting after an interruption') } });
    expect(publisher.publish).not.toHaveBeenCalledWith('job-1', 'failed');
  });

  it('an orphaned writing job returns to diff_ready with a retry audit entry and event', async () => {
    const { prisma, publisher, service } = orphanHarness('writing');

    await service.onModuleInit();

    expect(prisma.job.updateMany).toHaveBeenCalledWith({ where: { id: 'job-1', status: 'writing' }, data: { status: 'diff_ready' } });
    expect(prisma.auditEntry.create).toHaveBeenCalledWith({
      data: {
        jobId: 'job-1',
        message: 'Write interrupted by a restart; retry skips the items already written (an item that was being created at that moment may need a check in Azure DevOps)',
      },
    });
    expect(publisher.publish).toHaveBeenCalledWith('job-1', 'diff_ready');
    expect(publisher.publish).not.toHaveBeenCalledWith('job-1', 'failed');
  });

  // BE-016 follow-up: a Write lives in its own queue, so the start-up check asks that queue before reverting a 'writing' job.
  const withRunner = (isWriteQueued: jest.Mock | undefined) => {
    const prisma = {
      job: { findMany: jest.fn().mockResolvedValue([{ id: 'job-1', status: 'writing' }]), update: jest.fn().mockResolvedValue({}), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      auditEntry: { create: jest.fn().mockResolvedValue({}) },
    };
    const publisher = { publish: jest.fn().mockResolvedValue(undefined) };
    const runner = { enqueue: jest.fn(), ...(isWriteQueued ? { isWriteQueued } : {}) };
    const service = new JobsService(
      prisma as any, {} as any, { record: jest.fn() } as any, {} as any, 'redis://unused', undefined, undefined, undefined,
      publisher as any, undefined, undefined, undefined, undefined, runner as any,
    );
    (service as any).queue = { getJob: jest.fn().mockResolvedValue(undefined) };
    return { prisma, publisher, service };
  };

  it('a writing job that is queued or running in the write queue is left to the write worker', async () => {
    const { prisma, publisher, service } = withRunner(jest.fn().mockResolvedValue(true));
    await service.onModuleInit();
    expect(prisma.job.updateMany).not.toHaveBeenCalled();
    expect(prisma.auditEntry.create).not.toHaveBeenCalled();
    expect(publisher.publish).not.toHaveBeenCalled();
  });

  it('a writing job with no entry in the write queue is still put back to diff_ready', async () => {
    const { prisma, publisher, service } = withRunner(jest.fn().mockResolvedValue(false));
    await service.onModuleInit();
    expect(prisma.job.updateMany).toHaveBeenCalledWith({ where: { id: 'job-1', status: 'writing' }, data: { status: 'diff_ready' } });
    expect(publisher.publish).toHaveBeenCalledWith('job-1', 'diff_ready');
  });

  it('a runner that cannot be asked leaves the job as it was before this check existed', async () => {
    const { prisma, service } = withRunner(undefined);
    await service.onModuleInit();
    expect(prisma.job.updateMany).toHaveBeenCalledWith({ where: { id: 'job-1', status: 'writing' }, data: { status: 'diff_ready' } });
  });

  it('when the write queue cannot be read, the job is left alone (a live write must not be cut) and the other jobs are still checked', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const { prisma, service } = withRunner(jest.fn().mockRejectedValue(new Error('redis down')));
    await service.onModuleInit();
    expect(prisma.job.updateMany).not.toHaveBeenCalled();
  });

  it('a writing job that already moved on is left alone', async () => {
    const { prisma, publisher, service } = orphanHarness('writing');
    prisma.job.updateMany.mockResolvedValue({ count: 0 });

    await service.onModuleInit();

    expect(prisma.auditEntry.create).not.toHaveBeenCalled();
    expect(publisher.publish).not.toHaveBeenCalled();
  });
});


describe('JobsService.retryEnhancement (parent_summary)', () => {
  const node = (localId: string, type: string, parentLocalId: string | null, extra: object = {}) => ({
    localId, parentLocalId, type, title: `title ${localId}`, description: `desc ${localId}`,
    action: 'create', existingAdoId: null, sourceHash: `h-${localId}`, customerId: null, tags: [], ...extra,
  });
  const warn = (nodeIds: string[]) => ({ kind: 'enhancement_call_failed', severity: 'pipeline_issue', nodeIds, detail: { pass: 'parent_summary' }, raw: 'old raw' });
  // Epic e -> Feature f -> Requirements r1, r2 ; Feature f2 -> Requirement r3 ; an excluded Requirement r4 under f.
  const tree = (extra: Record<string, object> = {}) => [
    node('e', 'Epic', null, extra.e),
    node('f', 'Feature', 'e', extra.f),
    node('r1', 'Requirement', 'f'),
    node('r2', 'Requirement', 'f'),
    node('r4', 'Requirement', 'f', { excluded: true }),
    node('f2', 'Feature', 'e'),
    node('r3', 'Requirement', 'f2'),
  ];
  const makeService = (diff: object[], warnings: object[], enhanceItems: jest.Mock) => {
    const job = { id: 'job-1', status: 'diff_ready', diffVersion: 3, userId: 'u1', model: 'm1', dryRunDiff: diff, warnings };
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const prisma = { job: { updateMany, findUnique: jest.fn().mockResolvedValue(job) }, createdItemMapping: { findMany: jest.fn().mockResolvedValue([]) } };
    return new JobsService(prisma as any, {} as any, {} as any, { enhanceItems } as any, 'redis://unused');
  };
  const input = (localIds: string[]) => ({ kind: 'enhancement_call_failed', pass: 'parent_summary' as const, localIds });

  it('sends every descendant Requirement (however deep, excluded ones left out) and the direct children titles', async () => {
    const enhanceItems = jest.fn().mockResolvedValue({ results: {}, omitted: [] });
    const service = makeService(tree(), [warn(['e', 'f'])], enhanceItems);

    await service.retryEnhancement('job-1', input(['e', 'f']));

    const [pass, items, userId, model] = enhanceItems.mock.calls[0];
    expect(pass).toBe('parent_summary');
    expect([userId, model]).toEqual(['u1', 'm1']);
    const byId = Object.fromEntries(items.map((item: any) => [item.id, item]));
    expect(byId.e).toEqual(expect.objectContaining({
      text: 'title e', type: 'Epic',
      requirement_titles: ['title r1', 'title r2', 'title r3'],
      requirement_descriptions: ['desc r1', 'desc r2', 'desc r3'],
      child_titles: ['title f', 'title f2'],
    }));
    expect(byId.f).toEqual(expect.objectContaining({
      requirement_titles: ['title r1', 'title r2'],
      child_titles: ['title r1', 'title r2'], // the excluded r4 is not a child worth checking against
    }));
  });

  it('applies the new title and description, marks an existing quality score stale, and shrinks the warning', async () => {
    const enhanceItems = jest.fn().mockResolvedValue({
      results: { f: { title: 'Power protection', description: 'Protects the chassis.', groundingScore: 0.6 } },
      omitted: [],
    });
    const service = makeService(tree({ f: { qualityScore: 70 } }), [warn(['e', 'f'])], enhanceItems);

    const result = await service.retryEnhancement('job-1', input(['f']));

    const f = result.dryRunDiff.find((e) => e.localId === 'f')!;
    expect(f).toEqual(expect.objectContaining({ title: 'Power protection', description: 'Protects the chassis.', groundingScore: 0.6, qualityStale: true }));
    expect(f.sourceHash).toBe('h-f');
    expect(result.enhanced).toEqual(['f']);
    expect(result.warnings).toEqual([
      expect.objectContaining({ nodeIds: ['e'], raw: 'The parent title/description enhancement call failed for 1 item(s) -- those kept their existing text.' }),
    ]);
  });

  it('a node that folded a table gets the title only -- replacing the description would drop the table', async () => {
    const enhanceItems = jest.fn().mockResolvedValue({
      results: { f: { title: 'Power protection', description: 'Summary that must NOT replace the table text.' } },
      omitted: [],
    });
    const service = makeService(tree({ f: { tableIds: ['t1'], description: '<table>folded</table>' } }), [warn(['f'])], enhanceItems);

    const result = await service.retryEnhancement('job-1', input(['f']));

    const f = result.dryRunDiff.find((e) => e.localId === 'f')!;
    expect(f.title).toBe('Power protection');
    expect(f.description).toBe('<table>folded</table>');
    expect(result.enhanced).toEqual(['f']);
  });

  it('keeps the heading when the proposed title collided (no title in the result) but still takes the summary', async () => {
    const enhanceItems = jest.fn().mockResolvedValue({
      results: { f: { description: 'Protects the chassis.', titleCollision: true } },
      omitted: [],
    });
    const service = makeService(tree(), [warn(['f'])], enhanceItems);

    const result = await service.retryEnhancement('job-1', input(['f']));

    const f = result.dryRunDiff.find((e) => e.localId === 'f')!;
    expect(f.title).toBe('title f');
    expect(f.description).toBe('Protects the chassis.');
  });

  it('does not overwrite a title the reviewer changed while the call was running', async () => {
    const enhanceItems = jest.fn().mockImplementation(async () => {
      // the review tree is re-read before the write; simulate a rename that landed in between
      freshTitle.value = 'Renamed by reviewer';
      return { results: { f: { title: 'Model title', description: 'D.' } }, omitted: [] };
    });
    const freshTitle = { value: 'title f' };
    const job = { id: 'job-1', status: 'diff_ready', diffVersion: 3, userId: 'u1', model: 'm1', warnings: [warn(['f'])] };
    const findUnique = jest.fn().mockImplementation(async () => ({ ...job, dryRunDiff: tree({ f: { title: freshTitle.value } }) }));
    const prisma = { job: { updateMany: jest.fn().mockResolvedValue({ count: 1 }), findUnique }, createdItemMapping: { findMany: jest.fn().mockResolvedValue([]) } };
    const service = new JobsService(prisma as any, {} as any, {} as any, { enhanceItems } as any, 'redis://unused');

    const result = await service.retryEnhancement('job-1', input(['f']));

    expect(result.dryRunDiff.find((e) => e.localId === 'f')!.title).toBe('Renamed by reviewer');
    expect(result.enhanced).toEqual([]);
    expect(result.skipped).toContain('f');
  });

  it('skips Requirements and parents with nothing underneath, without calling ingestion', async () => {
    const enhanceItems = jest.fn();
    const service = makeService([node('e', 'Epic', null), node('r', 'Requirement', null)], [warn(['e', 'r'])], enhanceItems);

    const result = await service.retryEnhancement('job-1', input(['e', 'r']));

    expect(enhanceItems).not.toHaveBeenCalled();
    expect(result.skipped.sort()).toEqual(['e', 'r']);
  });
});


describe('JobsService.checkRewrite', () => {
  const entry = {
    localId: 'n0', parentLocalId: null, type: 'Requirement', title: 'Lock time', description: 'The receiver shall lock within 5 ms.',
    action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null,
    qualityScore: 64, qualityIssues: [], qualityCategoryScores: { Testable: 60, Clear: 70 },
  };
  const job = { id: 'job-1', status: 'diff_ready', userId: 'user-1', model: 'claude-opus-4-8', dryRunDiff: [entry] };
  const comparison = { before: { score: 64 }, after: { score: 71 }, delta: 7, categoryDeltas: {}, warnings: [] };
  const make = (compareRewrite: jest.Mock, jobRow: unknown = job) => {
    const prisma = { job: { findUnique: jest.fn().mockResolvedValue(jobRow), updateMany: jest.fn(), update: jest.fn() } };
    return { prisma, service: new JobsService(prisma as any, {} as any, {} as any, { compareRewrite } as any, 'redis://unused') };
  };

  it('compares the proposal with the entry as it is now, under the entry\'s own categories, and changes nothing', async () => {
    const compareRewrite = jest.fn().mockResolvedValue(comparison);
    const { prisma, service } = make(compareRewrite);

    const result = await service.checkRewrite('job-1', 'n0', { proposedTitle: null, proposedDescription: 'The receiver shall acquire lock within 5 ms.' });

    expect(result).toEqual(comparison);
    expect(compareRewrite).toHaveBeenCalledWith(
      { title: 'Lock time', description: 'The receiver shall lock within 5 ms.' },
      { title: null, description: 'The receiver shall acquire lock within 5 ms.' },
      ['Testable', 'Clear'],
      'user-1',
      'claude-opus-4-8',
      { relatives: { parents: [], children: [] } },
    );
    expect(prisma.job.updateMany).not.toHaveBeenCalled();
    expect(prisma.job.update).not.toHaveBeenCalled();
  });

  it('passes warningsOnly on, so the cheap answer does not wait for the model', async () => {
    const compareRewrite = jest.fn().mockResolvedValue(comparison);
    await make(compareRewrite).service.checkRewrite('job-1', 'n0', { proposedDescription: 'x', warningsOnly: true });
    expect(compareRewrite).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.anything(), 'user-1', 'claude-opus-4-8', { warningsOnly: true, relatives: { parents: [], children: [] } });
  });

  it('refuses a missing entry, a non-Requirement, a job that is not reviewable and a blank proposal', async () => {
    const compareRewrite = jest.fn().mockResolvedValue(comparison);
    await expect(make(compareRewrite, null).service.checkRewrite('job-1', 'n0', { proposedDescription: 'x' })).rejects.toThrow(NotFoundException);
    await expect(make(compareRewrite).service.checkRewrite('job-1', 'zz', { proposedDescription: 'x' })).rejects.toThrow(NotFoundException);
    await expect(make(compareRewrite, { ...job, status: 'running' }).service.checkRewrite('job-1', 'n0', { proposedDescription: 'x' })).rejects.toThrow(ConflictException);
    await expect(make(compareRewrite, { ...job, dryRunDiff: [{ ...entry, type: 'Feature' }] }).service.checkRewrite('job-1', 'n0', { proposedDescription: 'x' })).rejects.toThrow(BadRequestException);
    await expect(make(compareRewrite).service.checkRewrite('job-1', 'n0', { proposedDescription: '   ' })).rejects.toThrow(BadRequestException);
    expect(compareRewrite).not.toHaveBeenCalled();
  });

  it('turns an ingestion failure into a 502 that keeps the reason', async () => {
    const compareRewrite = jest.fn().mockRejectedValue(new IngestionHttpError(502, 'the model did not score both texts'));
    await expect(make(compareRewrite).service.checkRewrite('job-1', 'n0', { proposedDescription: 'x' })).rejects.toThrow(BadGatewayException);
  });
});

describe('JobsService.setProposalAccepted (P9d review gate)', () => {
  const criteria = { kind: 'criteria' as const, html: '<div data-r2a="criteria"><ul><li>Given X</li></ul></div>' };
  const base = { localId: 'n0', parentLocalId: null, type: 'Requirement', title: 'T', description: 'D', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null };

  function makeService(dryRunDiff: unknown[], status = 'diff_ready') {
    const prisma = {
      createdItemMapping: { findUnique: jest.fn().mockResolvedValue(null) },
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status, dryRunDiff }),
        update: jest.fn().mockResolvedValue(undefined),
      },
    };
    return new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');
  }

  it('accepts a criteria proposal on a create entry', async () => {
    const result = await makeService([{ ...base, proposal: criteria }]).setProposalAccepted('job-1', 'n0', true);
    expect(result[0].proposalAccepted).toBe(true);
    expect(result[0].description).toBe('D');
  });

  it('un-accepts it again', async () => {
    const result = await makeService([{ ...base, proposal: criteria, proposalAccepted: true }]).setProposalAccepted('job-1', 'n0', false);
    expect(result[0].proposalAccepted).toBe(false);
  });

  it('rejects an entry with no proposal', async () => {
    await expect(makeService([base]).setProposalAccepted('job-1', 'n0', true)).rejects.toThrow('no proposal');
  });

  it('rejects accepting a needs-input note', async () => {
    const note = { kind: 'needs-input' as const, html: '<div data-r2a="needs-input"></div>' };
    await expect(makeService([{ ...base, proposal: note }]).setProposalAccepted('job-1', 'n0', true)).rejects.toThrow('criteria');
  });

  it('rejects a reuse entry (it is not written)', async () => {
    await expect(makeService([{ ...base, action: 'reuse', existingAdoId: 5, proposal: criteria }]).setProposalAccepted('job-1', 'n0', true)).rejects.toThrow('create');
  });

  it('rejects an unknown entry', async () => {
    await expect(makeService([{ ...base, proposal: criteria }]).setProposalAccepted('job-1', 'nope', true)).rejects.toThrow('not found');
  });
});

describe('JobsService.confirm — proposal review gate (P9d)', () => {
  const criteria = { kind: 'criteria' as const, html: '<div data-r2a="criteria"><ul><li>Given X</li></ul></div>' };

  async function descriptionWritten(entry: Record<string, unknown>): Promise<string> {
    const createWorkItem = jest.fn().mockResolvedValue({ id: 200 });
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project',
          dryRunDiff: [{ localId: 'n0', parentLocalId: null, type: 'Requirement', title: 'T', description: 'D', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null, sourceRef: null, tags: [], ...entry }],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild: jest.fn(), discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
    );
    await service.confirm('job-1');
    return createWorkItem.mock.calls[0][1]['System.Description'];
  }

  it('does not write an unaccepted proposal (the default)', async () => {
    expect(await descriptionWritten({ proposal: criteria })).toBe(written('D'));
  });

  it('writes an accepted proposal after the description, as real HTML', async () => {
    expect(await descriptionWritten({ proposal: criteria, proposalAccepted: true })).toBe(`${toAdoDescriptionHtml('D')}${criteria.html}${AI_LABEL_HTML}`);
  });

  it('never writes a needs-input note', async () => {
    const note = { kind: 'needs-input' as const, html: '<div data-r2a="needs-input"></div>' };
    expect(await descriptionWritten({ proposal: note, proposalAccepted: true })).toBe(written('D'));
  });

  it('does not leak a section left inside the description of an older diff', async () => {
    const stored = await descriptionWritten({ description: `D\n${criteria.html}` });
    expect(stored).toBe(written('D'));
  });
});

describe('JobsService.validateCreatedTree — accepted proposal (P9d)', () => {
  it('expects the accepted proposal HTML in the stored description', async () => {
    const html = '<div data-r2a="criteria"><ul><li>Given X</li></ul></div>';
    const getWorkItemsBatch = jest.fn().mockResolvedValue([
      { id: 100, type: 'Requirement', fields: { 'System.Title': 'T', 'System.Description': `${toAdoDescriptionHtml('d0')}${html}${AI_LABEL_HTML}` }, parentId: null },
    ]);
    const prisma = {
      job: { findUnique: jest.fn().mockResolvedValue({ id: 'job-1', dryRunDiff: [{ localId: 'n0', parentLocalId: null, title: 'T', description: 'd0', proposal: { kind: 'criteria', html }, proposalAccepted: true }] }) },
      createdItemMapping: { findMany: jest.fn().mockResolvedValue([{ localId: 'n0', adoWorkItemId: 100 }]) },
    };
    const service = new JobsService(prisma as any, { getWorkItemsBatch } as any, {} as any, {} as any, 'redis://unused');
    const result = await service.validateCreatedTree('job-1');
    expect(result?.mismatches).toEqual([]);
  });
});

describe('JobsService.editDiffEntry — accepted proposal (P9d)', () => {
  const proposal = { kind: 'criteria' as const, html: '<div data-r2a="criteria"><ul><li>Given X</li></ul></div>' };
  const base = { localId: 'n0', parentLocalId: null, type: 'Requirement', title: 'T', description: 'Old', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null, proposal, proposalAccepted: true };

  function makeService() {
    const prisma = {
      createdItemMapping: { findUnique: jest.fn().mockResolvedValue(null) },
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', dryRunDiff: [base] }),
        update: jest.fn().mockResolvedValue(undefined),
      },
    };
    return new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');
  }

  it('withdraws the acceptance when the description changes (the criteria were proposed for the old text)', async () => {
    const result = await makeService().editDiffEntry('job-1', 'n0', { description: 'New text' });
    expect(result[0].proposalAccepted).toBe(false);
    expect(result[0].proposal).toEqual(proposal);
  });

  it('keeps the acceptance on a title-only edit or an unchanged description', async () => {
    expect((await makeService().editDiffEntry('job-1', 'n0', { title: 'New title' }))[0].proposalAccepted).toBe(true);
    expect((await makeService().editDiffEntry('job-1', 'n0', { description: 'Old' }))[0].proposalAccepted).toBe(true);
  });
});

describe('JobsService.getWritePreview', () => {
  function makeService(job: unknown, mappings: unknown[] = [], storedFigures: { figureId: string }[] = []): JobsService {
    const prisma = {
      job: { findUnique: jest.fn().mockResolvedValue(job) },
      createdItemMapping: { findMany: jest.fn().mockResolvedValue(mappings) },
      jobFigureFile: { findMany: jest.fn().mockResolvedValue(storedFigures) },
      auditEntry: { create: jest.fn() },
    };
    return new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');
  }

  const entry = (localId: string, extra: Record<string, unknown> = {}) => ({
    localId, parentLocalId: null, type: 'Requirement', action: 'create', existingAdoId: null, ...extra,
  });

  it('counts a stored figure of a resumed entry as work to attach, none for a reuse entry, and none when no figure file is stored', async () => {
    const job = { id: 'job-1', dryRunDiff: [entry('n0', { figureIds: ['f0'] })] };
    const withFile = await makeService(job, [{ localId: 'n0', adoWorkItemId: 7, linked: true }], [{ figureId: 'f0' }]).getWritePreview('job-1');
    expect(withFile?.createdTotal).toBe(0);
    expect(withFile?.figuresToAttach).toBe(1);
    expect((await makeService(job, [{ localId: 'n0', adoWorkItemId: 7, linked: true }]).getWritePreview('job-1'))?.figuresToAttach).toBe(0);
    const reuseJob = { id: 'job-1', dryRunDiff: [entry('n0', { action: 'reuse', existingAdoId: 7, figureIds: ['f0'] })] };
    expect((await makeService(reuseJob, [], [{ figureId: 'f0' }]).getWritePreview('job-1'))?.figuresToAttach).toBe(0);
  });

  it('returns null for an unknown job', async () => {
    expect(await makeService(null).getWritePreview('missing')).toBeNull();
  });

  it('previews what a write would create and link, honouring exclusions', async () => {
    const service = makeService({
      id: 'job-1',
      dryRunDiff: [
        entry('e', { type: 'Epic' }),
        entry('r1', { parentLocalId: 'e' }),
        entry('r2', { parentLocalId: 'e', excluded: true }),
      ],
    });
    const preview = await service.getWritePreview('job-1');
    expect(preview).toMatchObject({ createdTotal: 2, createdByType: { Epic: 1, Requirement: 1 }, parentLinks: 1, excluded: { direct: 1, viaAncestor: 0 } });
  });

  it('counts items and links a failed earlier attempt already wrote as done, not as new', async () => {
    const service = makeService(
      { id: 'job-1', dryRunDiff: [entry('a'), entry('b', { parentLocalId: 'a' })] },
      [{ localId: 'a', adoWorkItemId: 5, linked: false }],
    );
    const preview = await service.getWritePreview('job-1');
    expect(preview).toMatchObject({ createdTotal: 1, parentLinks: 1 });
  });

  it('plans no parent link for an entry whose mapping is already linked', async () => {
    const service = makeService(
      { id: 'job-1', dryRunDiff: [entry('a'), entry('b', { parentLocalId: 'a' })] },
      [{ localId: 'a', adoWorkItemId: 5, linked: true }, { localId: 'b', adoWorkItemId: 6, linked: true }],
    );
    expect(await service.getWritePreview('job-1')).toMatchObject({ createdTotal: 0, parentLinks: 0 });
  });

  it('applies a selection passed to getWritePreview', async () => {
    const service = makeService({ id: 'job-1', dryRunDiff: [entry('a'), entry('b'), entry('c', { parentLocalId: 'b' })] });
    const preview = await service.getWritePreview('job-1', ['a']);
    expect(preview).toMatchObject({ createdTotal: 1, createdLocalIds: ['a'], parentLinks: 0 });
  });

  it('treats a job with no stored diff as an empty write', async () => {
    expect(await makeService({ id: 'job-1', dryRunDiff: null }).getWritePreview('job-1')).toMatchObject({ createdTotal: 0 });
  });
});

describe('JobsService.confirm — pre-claim validation', () => {
  const e = (localId: string, extra: Record<string, unknown> = {}) => ({
    localId, parentLocalId: null, type: 'Requirement', title: `T-${localId}`, description: 'd', action: 'create', existingAdoId: null,
    sourceHash: `h-${localId}`, customerId: null, sourceRef: null, tags: [], ...extra,
  });

  function setup(diff: unknown[], opts: { mappings?: unknown[]; storedFigures?: { figureId: string }[]; claimCount?: number } = {}) {
    let nextId = 100;
    const createWorkItem = jest.fn().mockImplementation(async () => ({ id: nextId++ }));
    const linkParentChild = jest.fn().mockResolvedValue(undefined);
    const linkWorkItems = jest.fn().mockResolvedValue(undefined);
    const publish = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: opts.claimCount ?? 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', diffVersion: 7, state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project', dryRunDiff: diff,
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
      createdItemMapping: {
        findMany: jest.fn().mockResolvedValue(opts.mappings ?? []), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined),
      },
      jobFigureFile: { findMany: jest.fn().mockResolvedValue(opts.storedFigures ?? []), deleteMany: jest.fn().mockResolvedValue(undefined) },
    };
    const mcp = {
      createWorkItem, linkParentChild, linkWorkItems, uploadAttachment: jest.fn().mockResolvedValue(undefined),
      discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }),
    };
    const service = new JobsService(
      prisma as any, mcp as any, { record: jest.fn() } as any, { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused', undefined, undefined, undefined, { publish, publishNarration: jest.fn().mockResolvedValue(undefined) } as any,
    );
    return { service, prisma, mcp, createWorkItem, linkParentChild, linkWorkItems, publish };
  }

  it('confirm 400s when nothing would be created, no link or figure remains and nothing was written before, leaves status diff_ready, publishes no writing event and writes no audit entry', async () => {
    const { service, prisma, publish, createWorkItem } = setup([e('r', { action: 'reuse', existingAdoId: 5 })]);
    await expect(service.confirm('job-1')).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.job.updateMany).not.toHaveBeenCalled();
    expect(prisma.job.update).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    expect(prisma.auditEntry.create).not.toHaveBeenCalled();
    expect(createWorkItem).not.toHaveBeenCalled();
  });

  it('confirm 400s for an empty selection on a diff that would otherwise create', async () => {
    const { service, prisma } = setup([e('a')]);
    await expect(service.confirm('job-1', undefined, [])).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.job.updateMany).not.toHaveBeenCalled();
  });

  it('confirm proceeds on a resume with 0 new items when parent links remain', async () => {
    const { service, linkParentChild } = setup(
      [e('a'), e('b', { parentLocalId: 'a' })],
      { mappings: [{ localId: 'a', adoWorkItemId: 5, linked: true }, { localId: 'b', adoWorkItemId: 6, linked: false }] },
    );
    await expect(service.confirm('job-1')).resolves.toEqual({ status: 'succeeded', createdCount: 0 });
    expect(linkParentChild).toHaveBeenCalledWith(6, 5, undefined);
  });

  it('confirm proceeds on a resume with 0 new items when trace links remain', async () => {
    const link = { sourceLocalId: 'a', referenceName: 'System.LinkTypes.Related', targetKind: 'intraJob', targetLocalId: 'b', resolutionStatus: 'resolved' };
    const { service, linkWorkItems } = setup(
      [e('a', { traceLinks: [link] }), e('b')],
      { mappings: [{ localId: 'a', adoWorkItemId: 5, linked: true }, { localId: 'b', adoWorkItemId: 6, linked: true }] },
    );
    await expect(service.confirm('job-1')).resolves.toEqual({ status: 'succeeded', createdCount: 0 });
    expect(linkWorkItems).toHaveBeenCalledTimes(1);
  });

  it('confirm proceeds with 0 new items when only a stored figure remains to attach', async () => {
    const { service, prisma } = setup([e('r', { figureIds: ['f0'] })], {
      mappings: [{ localId: 'r', adoWorkItemId: 5, linked: true }],
      storedFigures: [{ figureId: 'f0' }],
    });
    prisma.jobFigureFile.findMany.mockResolvedValue([{ id: 'jff', jobId: 'job-1', figureId: 'f0', bytes: Buffer.from('x'), mimeType: 'image/png' }]);
    await expect(service.confirm('job-1')).resolves.toEqual({ status: 'succeeded', createdCount: 0 });
    expect(prisma.job.updateMany).toHaveBeenCalledTimes(1);
  });

  it('confirm proceeds when everything is already written (alreadyWritten > 0) and finishes succeeded', async () => {
    const { service, createWorkItem } = setup(
      [e('a'), e('b', { parentLocalId: 'a' })],
      { mappings: [{ localId: 'a', adoWorkItemId: 5, linked: true }, { localId: 'b', adoWorkItemId: 6, linked: true }] },
    );
    await expect(service.confirm('job-1')).resolves.toEqual({ status: 'succeeded', createdCount: 0 });
    expect(createWorkItem).not.toHaveBeenCalled();
  });

  it("confirm 400s when a selected create entry's parent is a deselected create entry (names up to 5 ids)", async () => {
    const diff = [e('p'), ...Array.from({ length: 7 }, (_, i) => e(`c${i}`, { parentLocalId: 'p' }))];
    const { service, prisma } = setup(diff);
    const err = await service.confirm('job-1', undefined, diff.slice(1).map((d) => d.localId)).catch((x) => x);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.message).toContain('c0, c1, c2, c3, c4');
    expect(err.message).not.toContain('c5');
    expect(prisma.job.updateMany).not.toHaveBeenCalled();
  });

  it('confirm accepts a selection whose deselected parent was already written (mapped)', async () => {
    const { service, createWorkItem, linkParentChild } = setup(
      [e('p'), e('c', { parentLocalId: 'p' })],
      { mappings: [{ localId: 'p', adoWorkItemId: 5, linked: true }] },
    );
    await expect(service.confirm('job-1', undefined, ['c'])).resolves.toEqual({ status: 'succeeded', createdCount: 1 });
    expect(createWorkItem).toHaveBeenCalledTimes(1);
    expect(linkParentChild).toHaveBeenCalledWith(100, 5, undefined);
  });

  it('confirm 400s for an unknown selected id', async () => {
    const { service, prisma } = setup([e('a')]);
    const err = await service.confirm('job-1', undefined, ['a', 'ghost']).catch((x) => x);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.message).toContain('ghost');
    expect(prisma.job.updateMany).not.toHaveBeenCalled();
  });

  it('confirm 409s when the diff version changed between validation and claim', async () => {
    const { service, prisma, publish } = setup([e('a')], { claimCount: 0 });
    await expect(service.confirm('job-1')).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.job.updateMany).toHaveBeenCalledWith({ where: { id: 'job-1', status: 'diff_ready', diffVersion: 7, destinationVersion: 0 }, data: { status: 'writing' } });
    expect(publish).not.toHaveBeenCalled();
  });

  // Plan S2: the write is bound to the review the person approved.
  it('refuses a confirm that names an older diff version, writing nothing', async () => {
    const { service, prisma, createWorkItem, publish } = setup([e('a')]);
    const err = await service.confirm('job-1', undefined, undefined, { diffVersion: 6, destinationVersion: 0 }).catch((x) => x);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ code: 'review_changed', diffVersion: 7 });
    expect(prisma.job.updateMany).not.toHaveBeenCalled();
    expect(createWorkItem).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it('refuses a confirm whose destination changed since review ("check and approve again")', async () => {
    const { service, prisma, createWorkItem } = setup([e('a')]);
    prisma.job.findUnique.mockResolvedValue({ id: 'job-1', status: 'diff_ready', diffVersion: 7, destinationVersion: 2, dryRunDiff: [e('a')] });
    const err = await service.confirm('job-1', undefined, undefined, { diffVersion: 7, destinationVersion: 1 }).catch((x) => x);
    expect(err.getResponse()).toMatchObject({ code: 'destination_changed', message: expect.stringContaining('check and approve again') });
    expect(createWorkItem).not.toHaveBeenCalled();
  });

  it('writes when the confirm names the current versions', async () => {
    const { service, createWorkItem } = setup([e('a')]);
    const result = await service.confirm('job-1', undefined, undefined, { diffVersion: 7, destinationVersion: 0 });
    expect(createWorkItem).toHaveBeenCalledTimes(1);
    expect(result.createdCount).toBe(1);
  });

  it('not confirmable state is a 409', async () => {
    const { service, prisma } = setup([e('a')]);
    prisma.job.findUnique.mockResolvedValue({ id: 'job-1', status: 'writing', diffVersion: 7, dryRunDiff: [e('a')] });
    const err = await service.confirm('job-1').catch((x) => x);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.message).toBe('Job job-1 is not in a confirmable state');
    expect(prisma.job.updateMany).not.toHaveBeenCalled();
  });

  it('confirm with a valid selection writes exactly what POST write-preview reported', async () => {
    const diff = [e('p', { type: 'Feature' }), e('c1', { parentLocalId: 'p' }), e('c2', { parentLocalId: 'p' }), e('r', { action: 'reuse', existingAdoId: 9 }), e('c3', { parentLocalId: 'r' })];
    const selected = ['p', 'c1', 'c3'];
    const { service, createWorkItem, linkParentChild } = setup(diff);
    const preview = await service.getWritePreview('job-1', selected);
    const result = await service.confirm('job-1', undefined, selected);
    expect(createWorkItem).toHaveBeenCalledTimes(preview!.createdTotal);
    expect(linkParentChild).toHaveBeenCalledTimes(preview!.parentLinks);
    expect(result.createdCount).toBe(preview!.createdTotal);
  });

  it('POST write-preview returns the same 400 for an orphaning selection, and for an unknown id', async () => {
    const { service } = setup([e('p'), e('c', { parentLocalId: 'p' })]);
    await expect(service.getWritePreview('job-1', ['c'])).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.getWritePreview('job-1', ['ghost'])).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.getWritePreview('job-1', ['p', 'c'])).resolves.toMatchObject({ createdTotal: 2 });
  });

  it('write-preview does not 400 for nothing to write', async () => {
    const { service } = setup([e('r', { action: 'reuse', existingAdoId: 5 })]);
    await expect(service.getWritePreview('job-1')).resolves.toMatchObject({ createdTotal: 0 });
  });
});

describe('JobsService.confirm round-2 review fixes', () => {
  const row = (figureId: string) => ({ id: `jff-${figureId}`, jobId: 'job-1', figureId, bytes: Buffer.from('b'), mimeType: 'image/png' });
  const node = (localId: string, extra: Record<string, unknown> = {}) => ({
    localId, parentLocalId: null, type: 'Requirement', title: localId, description: 'd', action: 'create', existingAdoId: null, sourceHash: `h-${localId}`, customerId: null, ...extra,
  });
  const build = (opts: {
    diff: unknown[];
    mappings?: unknown[];
    figures?: string[];
    upload?: jest.Mock;
    mappingFindMany?: jest.Mock;
    updateMany?: jest.Mock;
    publish?: jest.Mock;
    createWorkItem?: jest.Mock;
  }) => {
    const createWorkItem = opts.createWorkItem ?? jest.fn().mockResolvedValue({ id: 1234 });
    const uploadAttachment = opts.upload ?? jest.fn().mockResolvedValue(undefined);
    const publish = opts.publish ?? jest.fn().mockResolvedValue(undefined);
    const prisma = {
      job: {
        updateMany: opts.updateMany ?? jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project', dryRunDiff: opts.diff,
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
      createdItemMapping: {
        findMany: opts.mappingFindMany ?? jest.fn().mockResolvedValue(opts.mappings ?? []),
        upsert: jest.fn().mockResolvedValue(undefined),
        update: jest.fn().mockResolvedValue(undefined),
      },
      jobFigureFile: { findMany: jest.fn().mockResolvedValue((opts.figures ?? []).map(row)), deleteMany: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild: jest.fn(), uploadAttachment, discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused', undefined, undefined, undefined,
      { publish, publishNarration: jest.fn().mockResolvedValue(undefined) } as any,
    );
    return { service, prisma, uploadAttachment, publish };
  };
  const figureMessage = (prisma: { auditEntry: { create: jest.Mock } }) =>
    prisma.auditEntry.create.mock.calls.map((c: any[]) => c[0].data.message as string).find((m) => m.includes('figure attachment')) as string;

  it('reuse and dedup_skip entries get no automatic figure attachments', async () => {
    const { service, uploadAttachment } = build({
      diff: [
        node('n0', { action: 'reuse', existingAdoId: 7, figureIds: ['f0'] }),
        node('n1', { action: 'dedup_skip', existingAdoId: 8, skipApproved: true, figureIds: ['f1'] }),
        node('n2', { figureIds: ['f2'] }),
      ],
      figures: ['f0', 'f1', 'f2'],
    });
    await service.confirm('job-1');
    expect(uploadAttachment).toHaveBeenCalledTimes(1);
    expect(uploadAttachment.mock.calls[0][0]).toBe(1234);
  });

  it('resumed entries still get figure attachments', async () => {
    const { service, uploadAttachment } = build({
      diff: [node('n0', { figureIds: ['f0'] }), node('r', { action: 'reuse', existingAdoId: 7, figureIds: ['f1'] })],
      mappings: [{ localId: 'n0', adoWorkItemId: 555, linked: true }],
      figures: ['f0', 'f1'],
    });
    await service.confirm('job-1');
    expect(uploadAttachment).toHaveBeenCalledTimes(1);
    expect(uploadAttachment.mock.calls[0][0]).toBe(555);
  });

  it('audit text redacts urls and credentials', async () => {
    const pat = 'abcPATsecret123';
    const upload = jest.fn().mockRejectedValue(
      new Error(`HTTP 500 at https://ado.example.com/tfs/_apis/x?y=1 Bearer tok.en-1 Basic QWxhZGRpbjpvcGVuIHNlc2FtZQ== ${pat} ${'A'.repeat(50)}`),
    );
    const { service, prisma } = build({ diff: [node('n0', { figureIds: ['f0'] })], figures: ['f0'], upload });
    await service.confirm('job-1', { orgUrl: 'https://ado.example.com/tfs', pat });
    const message = figureMessage(prisma);
    expect(message).toContain('first error: HTTP 500');
    expect(message).toContain('[url]');
    expect(message).not.toContain('ado.example.com');
    expect(message).not.toContain('tok.en-1');
    expect(message).not.toContain('QWxhZGRpbjpvcGVuIHNlc2FtZQ');
    expect(message).not.toContain(pat);
    expect(message).not.toContain('A'.repeat(40));
    expect(message).toContain('***');
  });

  it('size hint only for size errors', async () => {
    const sized = build({ diff: [node('n0', { figureIds: ['f0'] })], figures: ['f0'], upload: jest.fn().mockRejectedValue(new Error('HTTP 413 Request Entity')) });
    await sized.service.confirm('job-1');
    expect(figureMessage(sized.prisma)).toContain('Azure DevOps Server default is 4 MB');

    const other = build({ diff: [node('n0', { figureIds: ['f0'] })], figures: ['f0'], upload: jest.fn().mockRejectedValue(new Error('HTTP 401 unauthorized')) });
    await other.service.confirm('job-1');
    const message = figureMessage(other.prisma);
    expect(message).not.toContain('4 MB');
    expect(message).toContain('first error: HTTP 401 unauthorized');
  });

  it('the original error is rethrown when the revert fails', async () => {
    const updateMany = jest.fn().mockResolvedValueOnce({ count: 1 }).mockRejectedValue(new Error('revert db down'));
    const mappingFindMany = jest.fn().mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('original blip'));
    const { service } = build({ diff: [node('n0')], mappingFindMany, updateMany });
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(service.confirm('job-1')).rejects.toThrow('original blip');
    expect(updateMany).toHaveBeenCalledTimes(2);
    errorSpy.mockRestore();
  });

  it('publishes succeeded once the write is done and recorded, so a page still on writing can move on', async () => {
    const publish = jest.fn().mockResolvedValue(undefined);
    const { service, prisma } = build({ diff: [node('n0')], publish });

    const result = await service.confirm('job-1');

    expect(result).toMatchObject({ status: 'succeeded', createdCount: 1 });
    expect(publish.mock.calls.map((c: any[]) => c[1])).toEqual(['writing', 'succeeded']);
    const lastJobUpdate = Math.max(...prisma.job.update.mock.invocationCallOrder);
    const succeededAt = publish.mock.invocationCallOrder[publish.mock.calls.findIndex((c: any[]) => c[1] === 'succeeded')];
    expect(succeededAt).toBeGreaterThan(lastJobUpdate); // announced only after the job row says succeeded, so the page's refetch sees it
  });

  it('a failed publish of succeeded never fails a write that worked', async () => {
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const publish = jest.fn().mockImplementation(async (_id: string, stage: string) => {
      if (stage === 'succeeded') throw new Error('redis down');
    });
    const { service } = build({ diff: [node('n0')], publish });

    await expect(service.confirm('job-1')).resolves.toMatchObject({ status: 'succeeded', createdCount: 1 });
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });

  it('publishes diff_ready when a write fails part-way, so a page that did not start it leaves writing, and still throws the real error', async () => {
    const publish = jest.fn().mockResolvedValue(undefined);
    const createWorkItem = jest.fn().mockRejectedValue(new Error('TF401320: rule error'));
    const { service, prisma } = build({ diff: [node('n0')], publish, createWorkItem });

    await expect(service.confirm('job-1')).rejects.toThrow('TF401320');

    expect(publish.mock.calls.map((c: any[]) => c[1])).toEqual(['writing', 'diff_ready']);
    expect(prisma.job.update).toHaveBeenCalledWith({ where: { id: 'job-1' }, data: { status: 'diff_ready' } });
  });

  it('a failed publish of that diff_ready never replaces the error the caller sees', async () => {
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const publish = jest.fn().mockImplementation(async (_id: string, stage: string) => {
      if (stage === 'diff_ready') throw new Error('redis down');
    });
    const createWorkItem = jest.fn().mockRejectedValue(new Error('TF401320: rule error'));
    const { service } = build({ diff: [node('n0')], publish, createWorkItem });

    await expect(service.confirm('job-1')).rejects.toThrow('TF401320');
    error.mockRestore();
  });

  it('a diff_ready event is published after reverting a claim that had published writing', async () => {
    const publish = jest.fn().mockResolvedValue(undefined);
    const built = build({ diff: [node('n0')], publish });
    // The claim and re-read succeed (so publish('writing') happens); the exclusion walk then fails on a malformed diff.
    built.prisma.job.findUnique.mockReset();
    built.prisma.job.findUnique
      .mockResolvedValueOnce({ id: 'job-1', status: 'diff_ready', diffVersion: 1, dryRunDiff: [node('n0')] })
      .mockResolvedValueOnce({ id: 'job-1', status: 'writing', dryRunDiff: 'malformed' });
    await expect(built.service.confirm('job-1')).rejects.toThrow();
    const events = publish.mock.calls.map((c: any[]) => c[1]);
    expect(events).toEqual(['writing', 'diff_ready']);
  });
});

describe('JobsService.reindexDedup', () => {
  function setup(opts: { count?: number; upsert?: jest.Mock } = {}) {
    const count = opts.count ?? 2;
    const diff = Array.from({ length: count }, (_, i) => ({ localId: `n${i}`, type: 'Requirement', title: `Title ${i}`, description: `Desc ${i}` }));
    const mappings = diff.map((d, i) => ({ localId: d.localId, adoWorkItemId: 1000 + i, linked: true }));
    const upsert = opts.upsert ?? jest.fn().mockResolvedValue(undefined);
    const auditCreate = jest.fn().mockResolvedValue({});
    const mcp = new Proxy({}, { get: () => { throw new Error('MCP must not be called'); } });
    const prisma = {
      job: { findUnique: jest.fn().mockResolvedValue({ id: 'job-1', userId: 'u1', areaPath: 'P\\A', dryRunDiff: diff }) },
      createdItemMapping: { findMany: jest.fn().mockResolvedValue(mappings) },
      auditEntry: { create: auditCreate },
    };
    const service = new JobsService(prisma as any, mcp as any, {} as any, { upsertDedupEntriesBatch: upsert } as any, 'redis://unused');
    return { service, upsert, auditCreate };
  }

  it('reindexDedup upserts every mapped item with title, description and area path from the diff', async () => {
    const { service, upsert } = setup();
    await expect(service.reindexDedup('job-1')).resolves.toEqual({ indexed: 2 });
    expect(upsert).toHaveBeenCalledWith(
      [
        { itemId: '1000', text: 'Desc 0', title: 'Title 0', areaPath: 'P\\A', typeCategory: 'Requirement' },
        { itemId: '1001', text: 'Desc 1', title: 'Title 1', areaPath: 'P\\A', typeCategory: 'Requirement' },
      ],
      'u1',
    );
  });

  it('chunks large jobs (450 items -> 3 calls)', async () => {
    const { service, upsert } = setup({ count: 450 });
    await expect(service.reindexDedup('job-1')).resolves.toEqual({ indexed: 450 });
    expect(upsert.mock.calls.map((c) => c[0].length)).toEqual([200, 200, 50]);
  });

  it('is a no-op for a job with no mappings', async () => {
    const { service, upsert, auditCreate } = setup({ count: 0 });
    await expect(service.reindexDedup('job-1')).resolves.toEqual({ indexed: 0 });
    expect(upsert).not.toHaveBeenCalled();
    expect(auditCreate).not.toHaveBeenCalled();
  });

  it('records an audit entry on success', async () => {
    const { service, auditCreate } = setup();
    await service.reindexDedup('job-1');
    expect(auditCreate).toHaveBeenCalledWith({ data: { jobId: 'job-1', message: 'Duplicate index rebuilt for 2 item(s)' } });
  });

  it('records a failure audit and throws a bad gateway', async () => {
    const upsert = jest.fn().mockRejectedValue(new Error('embed failed at https://llm.example.com/v1/embeddings with 401'));
    const { service, auditCreate } = setup({ upsert });
    await expect(service.reindexDedup('job-1')).rejects.toBeInstanceOf(BadGatewayException);
    const message: string = auditCreate.mock.calls[0][0].data.message;
    expect(message).toMatch(/^Duplicate index rebuild failed: /);
    expect(message).not.toContain('https://');
    expect(message.length).toBeLessThanOrEqual('Duplicate index rebuild failed: '.length + 120);
  });

  it('a failing audit write does not replace the bad gateway', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const upsert = jest.fn().mockRejectedValue(new Error('embed failed'));
      const { service, auditCreate } = setup({ upsert });
      auditCreate.mockRejectedValue(new Error('db down'));
      await expect(service.reindexDedup('job-1')).rejects.toBeInstanceOf(BadGatewayException);
      expect(consoleError).toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });

  it('a failing success audit still returns indexed', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const { service, auditCreate } = setup();
      auditCreate.mockRejectedValue(new Error('db down'));
      await expect(service.reindexDedup('job-1')).resolves.toEqual({ indexed: 2 });
      expect(consoleError).toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });

  it('never calls the MCP client', async () => {
    const { service } = setup(); // the MCP stand-in throws on any property access
    await expect(service.reindexDedup('job-1')).resolves.toEqual({ indexed: 2 });
  });
});

describe('attachFigureIds (server-computed, read-only)', () => {
  const diffEntry = (localId: string, extra: object = {}) => ({
    localId, parentLocalId: null, type: 'Requirement', title: localId, description: 'd', action: 'create',
    existingAdoId: null, sourceHash: `h-${localId}`, customerId: null, ...extra,
  });
  const jobRow = (dryRunDiff: unknown, mappings: string[] = []) => ({
    id: 'job-1', status: 'diff_ready', mode: 'survey', dryRunDiff, warnings: null, kbCitations: [], figureDescriptions: [],
    _count: { createdItemMappings: mappings.length }, createdItemMappings: mappings.map((localId) => ({ localId })),
  });
  const serviceFor = (row: unknown) => {
    const prisma = { job: { findUnique: jest.fn().mockResolvedValue(row) } };
    return new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');
  };

  it('getById decorates entries with attachFigureIds', async () => {
    const service = serviceFor(jobRow([diffEntry('n0', { figureIds: ['f1'] })]));

    const result = await service.getById('job-1');

    expect((result?.dryRunDiff as any[])[0].attachFigureIds).toEqual(['f1']);
  });

  it('detached figure is not in attachFigureIds', async () => {
    const service = serviceFor(jobRow([diffEntry('n0', { figureIds: ['f1', 'f2'], detachedFigureIds: ['f2'] })]));

    const result = await service.getById('job-1');

    expect((result?.dryRunDiff as any[])[0].attachFigureIds).toEqual(['f1']);
  });

  it('getById leaves a missing diff as it is', async () => {
    const service = serviceFor(jobRow(null));

    expect((await service.getById('job-1'))?.dryRunDiff).toBeNull();
  });

  it('reuse and dedup_skip and excluded entries get an empty attachFigureIds', () => {
    const diff = [
      diffEntry('ru', { action: 'reuse', existingAdoId: 5, figureIds: ['f1'] }),
      diffEntry('ds', { action: 'dedup_skip', existingAdoId: 6, figureIds: ['f2'] }),
      diffEntry('ex', { excluded: true, figureIds: ['f3'] }),
      diffEntry('kid', { parentLocalId: 'ex', figureIds: ['f4'] }),
    ];

    expect(decorateDiffForRead(diff, []).map((e) => e.attachFigureIds)).toEqual([[], [], [], []]);
  });

  it('a created entry gets captioned and uncaptioned-not-insignificant ids', () => {
    const [created] = decorateDiffForRead(
      [diffEntry('n0', { figureIds: ['c1', 'c2'], uncaptionedFigureIds: ['u1', 'u2', 'c1'], insignificantFigureIds: ['u2'] })],
      [],
    );

    expect(created.attachFigureIds).toEqual(['c1', 'c2', 'u1']);
  });

  it('an entry with a CreatedItemMapping is decorated even when its action is not create', () => {
    const [written] = decorateDiffForRead([diffEntry('w', { action: 'reuse', existingAdoId: 3, figureIds: ['f1'] })], ['w']);

    expect(written.attachFigureIds).toEqual(['f1']);
  });

  it('keeps every other field of the entry and returns a new object', () => {
    const original = diffEntry('n0', { figureIds: ['f1'] });

    const [decorated] = decorateDiffForRead([original], []);

    expect(decorated).toEqual({ ...original, attachFigureIds: ['f1'] });
    expect(original).not.toHaveProperty('attachFigureIds');
  });

  it('attachFigureIds is not persisted', async () => {
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const prisma = { job: { updateMany, findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', diffVersion: 3, dryRunDiff: [diffEntry('n0', { figureIds: ['f1'] })] }) } };
    const service = new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');

    await service.setDiffEntriesReviewed('job-1', ['n0'], true);

    expect(JSON.stringify(updateMany.mock.calls[0][0])).not.toContain('attachFigureIds');
  });
});

describe('JobsService.moveFigure', () => {
  const e = (localId: string, extra: Record<string, unknown> = {}) => ({
    localId, parentLocalId: null, type: 'Requirement', title: `T-${localId}`, description: `d-${localId}`, action: 'create', existingAdoId: null,
    sourceHash: `h-${localId}`, customerId: null, figureIds: [], uncaptionedFigureIds: [], insignificantFigureIds: [], ...extra,
  });

  function setup(diff: unknown[], opts: { status?: string; mappings?: string[]; storedFigures?: { figureId: string }[] } = {}) {
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const figureDelete = jest.fn();
    const figureDeleteMany = jest.fn();
    const prisma = {
      createdItemMapping: {
        findUnique: jest.fn().mockImplementation(({ where }) =>
          Promise.resolve(opts.mappings?.includes(where.jobId_localId.localId) ? { localId: where.jobId_localId.localId, adoWorkItemId: 5 } : null),
        ),
        findMany: jest.fn().mockResolvedValue([]),
      },
      jobFigureFile: { findMany: jest.fn().mockResolvedValue(opts.storedFigures ?? []), delete: figureDelete, deleteMany: figureDeleteMany },
      job: {
        updateMany,
        findUnique: jest.fn().mockImplementation(() => Promise.resolve({ id: 'job-1', status: opts.status ?? 'diff_ready', diffVersion: 3, dryRunDiff: structuredClone(diff) })),
      },
    };
    const service = new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');
    return { service, updateMany, figureDelete, figureDeleteMany };
  }

  it('moves a captioned figure and keeps its list kind', async () => {
    const { service } = setup([e('a', { figureIds: ['f0', 'f1'] }), e('b', { figureIds: ['f2'], uncaptionedFigureIds: ['f9'] })]);

    const result = await service.moveFigure('job-1', 'a', 'f1', 'b');

    expect(result[0]).toMatchObject({ figureIds: ['f0'], uncaptionedFigureIds: [] });
    expect(result[1]).toMatchObject({ figureIds: ['f2', 'f1'], uncaptionedFigureIds: ['f9'] });
    expect(result[0].description).toBe('d-a');
    expect(result[1].description).toBe('d-b');
  });

  it('moves an uncaptioned figure and its insignificant marker', async () => {
    const { service } = setup([
      e('a', { uncaptionedFigureIds: ['f0', 'f1'], insignificantFigureIds: ['f1'] }),
      e('b', { uncaptionedFigureIds: [] }),
    ]);

    const result = await service.moveFigure('job-1', 'a', 'f1', 'b');

    expect(result[0]).toMatchObject({ uncaptionedFigureIds: ['f0'], insignificantFigureIds: [], figureIds: [] });
    expect(result[1]).toMatchObject({ uncaptionedFigureIds: ['f1'], insignificantFigureIds: ['f1'], figureIds: [] });
  });

  it('null marks the figure detached, leaves the lists alone and keeps the stored bytes', async () => {
    const { service, figureDelete, figureDeleteMany } = setup([
      e('a', { figureIds: ['f0'], uncaptionedFigureIds: ['f0', 'f1'], insignificantFigureIds: ['f1'] }),
      e('b'),
    ]);

    const result = await service.moveFigure('job-1', 'a', 'f1', null);
    expect(result[0]).toMatchObject({ figureIds: ['f0'], uncaptionedFigureIds: ['f0', 'f1'], insignificantFigureIds: ['f1'], detachedFigureIds: ['f1'] });
    expect(result[1]).toMatchObject({ figureIds: [], uncaptionedFigureIds: [], insignificantFigureIds: [] });
    expect(figureDelete).not.toHaveBeenCalled();
    expect(figureDeleteMany).not.toHaveBeenCalled();

    const { service: second } = setup([e('a', { figureIds: ['f0'], detachedFigureIds: ['f0'] }), e('b')]);
    const again = await second.moveFigure('job-1', 'a', 'f0', null);
    expect(again[0].detachedFigureIds).toEqual(['f0']);
  });

  it('attaching again clears the detached marker', async () => {
    const { service } = setup([e('a', { figureIds: ['f0', 'f1'], detachedFigureIds: ['f0', 'f1'] })]);

    const result = await service.moveFigure('job-1', 'a', 'f0', 'a');

    expect(result[0]).toMatchObject({ figureIds: ['f0', 'f1'], detachedFigureIds: ['f1'] });
  });

  it('attaching a figure judged decorative on its own item clears the marker, so it is written (owner, 2026-12-23: a misjudged diagram)', async () => {
    const { service } = setup([e('a', { uncaptionedFigureIds: ['f0', 'f1'], insignificantFigureIds: ['f0', 'f1'] })]);

    const result = await service.moveFigure('job-1', 'a', 'f0', 'a');

    expect(result[0]).toMatchObject({ uncaptionedFigureIds: ['f0', 'f1'], insignificantFigureIds: ['f1'] });
  });

  it('"Don\'t attach" after "Attach anyway" keeps it out again (detached), undoable like any figure', async () => {
    const { service } = setup([e('a', { uncaptionedFigureIds: ['f0'], insignificantFigureIds: [] })]);

    const result = await service.moveFigure('job-1', 'a', 'f0', null);

    expect(result[0]).toMatchObject({ detachedFigureIds: ['f0'] });
  });

  it('the identical-target 400 still applies to a figure that is not detached', async () => {
    const { service, updateMany } = setup([e('a', { figureIds: ['f0', 'f1'], detachedFigureIds: ['f1'] })]);

    await expect(service.moveFigure('job-1', 'a', 'f0', 'a')).rejects.toThrow('the figure is already on this entry');
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('moving a detached figure to another entry attaches it there and clears the marker', async () => {
    const { service } = setup([e('a', { figureIds: ['f0'], detachedFigureIds: ['f0'] }), e('b')]);

    const result = await service.moveFigure('job-1', 'a', 'f0', 'b');

    expect(result[0]).toMatchObject({ figureIds: [], detachedFigureIds: [] });
    expect(result[1]).toMatchObject({ figureIds: ['f0'] });
    expect(result[1].detachedFigureIds ?? []).toEqual([]);
    const decorated = decorateDiffForRead(result as any[], []);
    expect(decorated[1].attachFigureIds).toEqual(['f0']);
  });

  it('detached figure is not counted in figuresToAttach or figuresUnavailable', async () => {
    const { service } = setup([e('a', { figureIds: ['f0'] })], { storedFigures: [{ figureId: 'f0' }] });
    const detached = await service.moveFigure('job-1', 'a', 'f0', null);
    const { service: after } = setup(detached, { storedFigures: [] });

    const preview = await after.getWritePreview('job-1');

    expect(preview?.figuresToAttach).toBe(0);
    expect(preview?.figuresUnavailable).toBe(0);
  });

  it('rejects a reuse or dedup_skip target', async () => {
    const { service, updateMany } = setup([
      e('a', { figureIds: ['f0'] }),
      e('r', { action: 'reuse', existingAdoId: 9 }),
      e('d', { action: 'dedup_skip', existingAdoId: 8 }),
    ]);

    await expect(service.moveFigure('job-1', 'a', 'f0', 'r')).rejects.toThrow('Figures are not attached automatically to items that already exist');
    await expect(service.moveFigure('job-1', 'a', 'f0', 'd')).rejects.toThrow(BadRequestException);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('rejects a figure that is not on the source entry', async () => {
    const { service, updateMany } = setup([e('a', { figureIds: ['f0'] }), e('b', { figureIds: ['f1'] })]);

    await expect(service.moveFigure('job-1', 'a', 'f1', 'b')).rejects.toThrow(BadRequestException);
    await expect(service.moveFigure('job-1', 'a', 'f1', 'b')).rejects.toThrow('figure not on this entry');
    await expect(service.moveFigure('job-1', 'missing', 'f0', 'b')).rejects.toThrow(NotFoundException);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('rejects a written source or target entry', async () => {
    const diff = [e('a', { figureIds: ['f0'] }), e('b')];
    const { service, updateMany } = setup(diff, { mappings: ['a'] });
    await expect(service.moveFigure('job-1', 'a', 'f0', 'b')).rejects.toThrow('already written to Azure DevOps');
    await expect(service.moveFigure('job-1', 'a', 'f0', null)).rejects.toThrow(BadRequestException);

    const { service: targetWritten, updateMany: updateMany2 } = setup(diff, { mappings: ['b'] });
    await expect(targetWritten.moveFigure('job-1', 'a', 'f0', 'b')).rejects.toThrow('already written to Azure DevOps');
    expect(updateMany).not.toHaveBeenCalled();
    expect(updateMany2).not.toHaveBeenCalled();
  });

  it('rejects an excluded or identical target', async () => {
    const { service, updateMany } = setup([
      e('a', { figureIds: ['f0'] }),
      e('b', { excluded: true }),
      e('c', { parentLocalId: 'b' }),
    ]);

    await expect(service.moveFigure('job-1', 'a', 'f0', 'a')).rejects.toThrow(BadRequestException);
    await expect(service.moveFigure('job-1', 'a', 'f0', 'b')).rejects.toThrow(BadRequestException);
    await expect(service.moveFigure('job-1', 'a', 'f0', 'c')).rejects.toThrow(BadRequestException);
    await expect(service.moveFigure('job-1', 'a', 'f0', 'nope')).rejects.toThrow(NotFoundException);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('rejects a non-diff_ready job', async () => {
    const { service, updateMany } = setup([e('a', { figureIds: ['f0'] }), e('b')], { status: 'writing' });

    await expect(service.moveFigure('job-1', 'a', 'f0', 'b')).rejects.toThrow('not in a diff-editable state');
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('bumps diffVersion', async () => {
    const { service, updateMany } = setup([e('a', { figureIds: ['f0'] }), e('b')]);

    await service.moveFigure('job-1', 'a', 'f0', 'b');

    expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'job-1', status: 'diff_ready', diffVersion: 3 },
      data: expect.objectContaining({ diffVersion: { increment: 1 } }),
    }));
  });

  it('moving to an entry that already has the figure does not duplicate it', async () => {
    const { service } = setup([
      e('a', { figureIds: ['f0'], uncaptionedFigureIds: ['f1'], insignificantFigureIds: ['f1'] }),
      e('b', { figureIds: ['f0'], uncaptionedFigureIds: ['f1'], insignificantFigureIds: ['f1'] }),
    ]);

    const captioned = await service.moveFigure('job-1', 'a', 'f0', 'b');
    expect(captioned[1].figureIds).toEqual(['f0']);
    const uncaptioned = await service.moveFigure('job-1', 'a', 'f1', 'b');
    expect(uncaptioned[1].uncaptionedFigureIds).toEqual(['f1']);
    expect(uncaptioned[1].insignificantFigureIds).toEqual(['f1']);
  });

  it('the preview follows the move', async () => {
    const diff = [e('a', { figureIds: ['f0'] }), e('b'), e('r', { action: 'reuse', existingAdoId: 9 })];
    const { service } = setup(diff, { storedFigures: [{ figureId: 'f0' }] });

    expect((await service.getWritePreview('job-1'))?.figuresToAttach).toBe(1);

    const toCreated = await service.moveFigure('job-1', 'a', 'f0', 'b');
    const { service: afterCreated } = setup(toCreated, { storedFigures: [{ figureId: 'f0' }] });
    expect((await afterCreated.getWritePreview('job-1'))?.figuresToAttach).toBe(1);

    const detached = await service.moveFigure('job-1', 'a', 'f0', null);
    const { service: afterDetach } = setup(detached, { storedFigures: [{ figureId: 'f0' }] });
    expect((await afterDetach.getWritePreview('job-1'))?.figuresToAttach).toBe(0);
  });
});

describe('JobsService.attachFigureToAdo -- membership', () => {
  it('rejects a figure that is not on the entry before touching ADO or the stored file', async () => {
    const uploadAttachment = jest.fn();
    const prisma = {
      job: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1',
          adoProject: 'Project',
          dryRunDiff: [
            { localId: 'n0', parentLocalId: null, type: 'Requirement', title: 'Req', description: 'd0', action: 'reuse', existingAdoId: 555, sourceHash: 'h0', customerId: null, figureIds: ['f1'] },
          ],
        }),
      },
      jobFigureFile: { findUnique: jest.fn(), delete: jest.fn() },
    };
    const service = new JobsService(prisma as any, { uploadAttachment } as any, { record: jest.fn() } as any, {} as any, 'redis://unused');

    await expect(service.attachFigureToAdo('job-1', 'n0', 'f0')).rejects.toThrow(BadRequestException);
    await expect(service.attachFigureToAdo('job-1', 'n0', 'f0')).rejects.toThrow('figure not on this entry');
    expect(prisma.jobFigureFile.findUnique).not.toHaveBeenCalled();
    expect(uploadAttachment).not.toHaveBeenCalled();
  });
});

describe('JobsService.addDiscussionEntry / removeDiscussionEntry', () => {
  const base = { localId: 'n0', parentLocalId: null, type: 'Requirement', title: 'T', description: 'D', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null };

  function makeService(dryRunDiff: unknown[], written = false) {
    const prisma = {
      createdItemMapping: { findUnique: jest.fn().mockResolvedValue(written ? { jobId: 'job-1', localId: 'n0' } : null) },
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', diffVersion: 1, dryRunDiff }),
      },
    };
    return { service: new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused'), prisma };
  }

  it('appends an entry with an id and timestamp and leaves title/description untouched', async () => {
    const { service, prisma } = makeService([base]);
    const result = await service.addDiscussionEntry('job-1', 'n0', { proposedTitle: 'P', proposedDescription: 'PD' });
    expect(result[0].title).toBe('T');
    expect(result[0].description).toBe('D');
    expect(result[0].discussion).toHaveLength(1);
    expect(result[0].discussion![0]).toMatchObject({ proposedTitle: 'P', proposedDescription: 'PD' });
    expect(typeof result[0].discussion![0].id).toBe('string');
    expect(result[0].discussion![0].id.length).toBeGreaterThan(0);
    expect(typeof result[0].discussion![0].createdAt).toBe('string');
    expect(prisma.job.updateMany).toHaveBeenCalledTimes(1);
  });

  it('does not set quality-stale or touch the proposal', async () => {
    const { service } = makeService([{ ...base, qualityScore: 80, proposal: { kind: 'criteria', html: 'x' }, proposalAccepted: false }]);
    const result = await service.addDiscussionEntry('job-1', 'n0', { proposedDescription: 'PD' });
    expect(result[0].qualityStale).toBeUndefined();
    expect(result[0].proposalAccepted).toBe(false);
  });

  it('404s for an unknown entry', async () => {
    const { service } = makeService([base]);
    await expect(service.addDiscussionEntry('job-1', 'nope', { proposedTitle: 'P' })).rejects.toThrow('not found');
  });

  it('400s for a non-create entry', async () => {
    const { service } = makeService([{ ...base, action: 'reuse', existingAdoId: 5 }]);
    await expect(service.addDiscussionEntry('job-1', 'n0', { proposedTitle: 'P' })).rejects.toThrow(BadRequestException);
  });

  it('400s for an entry already written to ADO', async () => {
    const { service } = makeService([base], true);
    await expect(service.addDiscussionEntry('job-1', 'n0', { proposedTitle: 'P' })).rejects.toThrow(/already written to Azure DevOps/);
    await expect(service.removeDiscussionEntry('job-1', 'n0', 'x')).rejects.toThrow(/already written to Azure DevOps/);
  });

  it('400s once the per-node cap is reached', async () => {
    const full = Array.from({ length: 20 }, (_, i) => ({ id: `d${i}`, proposedTitle: 'p', createdAt: 'now' }));
    const { service } = makeService([{ ...base, discussion: full }]);
    await expect(service.addDiscussionEntry('job-1', 'n0', { proposedTitle: 'P' })).rejects.toThrow(BadRequestException);
  });

  it('removes one entry by id and 404s for an unknown entry id', async () => {
    const disc = [{ id: 'd1', proposedTitle: 'a', createdAt: 'now' }, { id: 'd2', proposedTitle: 'b', createdAt: 'now' }];
    const { service } = makeService([{ ...base, discussion: disc }]);
    const result = await service.removeDiscussionEntry('job-1', 'n0', 'd1');
    expect(result[0].discussion!.map((d) => d.id)).toEqual(['d2']);
    await expect(service.removeDiscussionEntry('job-1', 'n0', 'zzz')).rejects.toThrow('not found');
  });
});

describe('JobsService.confirm — discussion (System.History)', () => {
  async function fieldsWritten(entry: Record<string, unknown>): Promise<Record<string, string>> {
    const createWorkItem = jest.fn().mockResolvedValue({ id: 200 });
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project',
          dryRunDiff: [{ localId: 'n0', parentLocalId: null, type: 'Requirement', title: 'T', description: 'D', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null, sourceRef: null, tags: [], ...entry }],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild: jest.fn(), discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
    );
    await service.confirm('job-1');
    return createWorkItem.mock.calls[0][1];
  }

  it('sets System.History from the discussion entries and keeps the description verbatim', async () => {
    const fields = await fieldsWritten({ discussion: [{ id: 'a', proposedTitle: 'PT', proposedDescription: 'PD', createdAt: 'now' }] });
    expect(fields['System.History']).toContain('To be discussed');
    expect(fields['System.History']).toContain('PT');
    expect(fields['System.Description']).toBe(written('D'));
    expect(fields['System.Title']).toBe('T');
  });

  it('omits System.History when there is no discussion', async () => {
    expect('System.History' in (await fieldsWritten({}))).toBe(false);
    expect('System.History' in (await fieldsWritten({ discussion: [] }))).toBe(false);
  });

  // An ADO org that rejects System.History on create (the REST call answers 400 for that field). Simulated at the MCP client, which is where
  // the real backend's error surfaces: any create whose fields carry System.History fails with ADO's own message.
  describe('when ADO rejects System.History on create', () => {
    const ADO_REJECTION = 'TF401320: Rule Error for field History. Error code: InvalidNotEmpty, ReadOnly';
    const discussion = [{ id: 'd1', proposedTitle: 'PT', proposedDescription: 'PD', createdAt: 'now' }];
    const node = (localId: string, parentLocalId: string | null, type: string, extra: Record<string, unknown> = {}) => ({
      localId, parentLocalId, type, title: `T-${localId}`, description: `D-${localId}`, action: 'create', existingAdoId: null,
      sourceHash: `h-${localId}`, customerId: null, sourceRef: null, tags: [], ...extra,
    });

    function setup(
      dryRunDiff: Record<string, unknown>[],
      alreadyMapped: { localId: string; adoWorkItemId: number }[] = [],
      rejects: (fields: Record<string, string>) => string | null = (fields) => ('System.History' in fields ? ADO_REJECTION : null),
    ) {
      let nextId = 100;
      const createWorkItem = jest.fn(async (_type: string, fields: Record<string, string>) => {
        const rejection = rejects(fields);
        if (rejection !== null) throw new Error(rejection);
        return { id: nextId++ };
      });
      const prisma = {
        job: {
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
          findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project', dryRunDiff }),
          update: jest.fn().mockResolvedValue(undefined),
        },
        auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
        createdItemMapping: {
          findMany: jest.fn().mockResolvedValue(alreadyMapped.map((m) => ({ jobId: 'job-1', ...m }))),
          upsert: jest.fn().mockResolvedValue(undefined),
          update: jest.fn().mockResolvedValue(undefined),
        },
      };
      const service = new JobsService(
        prisma as any,
        { createWorkItem, linkParentChild: jest.fn(), discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
        { record: jest.fn() } as any,
        { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
        'redis://unused',
      );
      return { service, prisma, createWorkItem };
    }

    it('fails the confirm with ADO\'s message, returns the job to review, and keeps the item and its later siblings un-created', async () => {
      const diff = [
        node('epic', null, 'Epic'),
        node('r1', 'epic', 'Requirement', { discussion }),
        node('r2', 'epic', 'Requirement'),
      ];
      const { service, prisma, createWorkItem } = setup(diff);
      const failure = await service.confirm('job-1').then(() => null, (error: Error) => error);
      expect(failure).toBeInstanceOf(Error);

      // The message keeps ADO's own text and names the item and the cause, so the reviewer knows which entry to remove.
      const message = failure!.message;
      expect(message).toContain(ADO_REJECTION);
      expect(message).toContain('"T-r1"');
      expect(message).toMatch(/1 "To be discussed" entry/);
      expect(message).toMatch(/remove it and retry/);

      // The job is not stranded: back to diff_ready, with the same reason on its audit trail.
      expect(prisma.job.update).toHaveBeenCalledWith({ where: { id: 'job-1' }, data: { status: 'diff_ready' } });
      expect(prisma.auditEntry.create).toHaveBeenCalledWith({ data: { jobId: 'job-1', message: `Confirm failed (safe to retry): ${message}` } });

      // The parent was created; the rejected item was attempted once; its later sibling was not attempted (ordering rule).
      const attempted = createWorkItem.mock.calls.map((c) => c[1]['System.Title']);
      expect(attempted).toEqual(['T-epic', 'T-r1']);
      const mapped = prisma.createdItemMapping.upsert.mock.calls.map((c) => (c[0] as any).where.jobId_localId.localId);
      expect(mapped).toEqual(['epic']);
    });

    it('leaves the message of a failure on an item without discussion entries exactly as ADO sent it', async () => {
      const diff = [node('epic', null, 'Epic'), node('r1', 'epic', 'Requirement')];
      const { service } = setup(diff, [], (fields) => (fields['System.Title'] === 'T-r1' ? 'TF401347: Invalid tree name given for work item.' : null));
      const failure = await service.confirm('job-1').then(() => null, (error: Error) => error);
      expect(failure!.message).toBe('TF401347: Invalid tree name given for work item.');
    });

    it('is recoverable: removing the discussion entry and retrying creates the remaining items without double-creating the parent', async () => {
      // Retry state: the parent is already mapped from the failed attempt; the reviewer removed the entry from r1.
      const diff = [node('epic', null, 'Epic'), node('r1', 'epic', 'Requirement'), node('r2', 'epic', 'Requirement')];
      const { service, createWorkItem, prisma } = setup(diff, [{ localId: 'epic', adoWorkItemId: 99 }]);
      await service.confirm('job-1');

      const created = createWorkItem.mock.calls.map((c) => c[1]['System.Title']);
      expect(created).toEqual(['T-r1', 'T-r2']);
      expect(createWorkItem.mock.calls.every((c) => !('System.History' in c[1]))).toBe(true);
      expect(prisma.auditEntry.create).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ message: expect.stringContaining('Confirm failed') }) }));
    });
  });
});

describe('JobsService duplicate override', () => {
  const skipped = (overrides: Record<string, unknown> = {}) => ({
    localId: 'n1', parentLocalId: 'n0', type: 'Requirement', title: 'Child', description: 'd1', action: 'dedup_skip', existingAdoId: 123, similarity: 0.93,
    sourceHash: 'h1', customerId: null, traceLinks: [], ...overrides,
  });
  const build = (entries: Record<string, unknown>[]) => {
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const logUpdateMany = jest.fn().mockResolvedValue({ count: 1 });
    const prisma = {
      createdItemMapping: { findUnique: jest.fn().mockResolvedValue(null) },
      job: { updateMany, findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', diffVersion: 0, dryRunDiff: entries }) },
      dedupDecisionLog: { updateMany: logUpdateMany },
    };
    const service = new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');
    return { service, updateMany, logUpdateMany };
  };
  const parent = { localId: 'n0', parentLocalId: null, type: 'Feature', title: 'Parent', description: 'd0', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null };

  it('turns a skipped item into a new one that remembers what it matched', async () => {
    const { service } = build([parent, skipped()]);

    const result = await service.overrideDuplicate('job-1', 'n1', { linkTree: true, relateToExisting: false });

    expect(result[1]).toMatchObject({
      action: 'create', existingAdoId: null, similarity: null,
      duplicateOf: { existingAdoId: 123, similarity: 0.93 },
      duplicateOverride: { linkTree: true, relateToExisting: false },
    });
    expect(result[1].traceLinks).toEqual([]);
  });

  it('adds a Related link to the existing item when asked, as a resolved link the write already knows how to make', async () => {
    const { service } = build([parent, skipped()]);

    const result = await service.overrideDuplicate('job-1', 'n1', { linkTree: true, relateToExisting: true });

    expect(result[1].traceLinks).toEqual([
      expect.objectContaining({ sourceLocalId: 'n1', referenceName: 'System.LinkTypes.Related', targetKind: 'crossJob', resolvedAdoId: 123, resolutionStatus: 'resolved' }),
    ]);
  });

  it('keeps the links the entry already had when it adds the Related one', async () => {
    const existing = { sourceLocalId: 'n1', referenceName: 'Microsoft.VSTS.Common.TestedBy', displayName: 'Tested by', targetKind: 'intraJob', targetLocalId: 'n9', resolutionStatus: 'resolved' };
    const { service } = build([parent, skipped({ traceLinks: [existing] })]);

    const result = await service.overrideDuplicate('job-1', 'n1', { linkTree: false, relateToExisting: true });

    expect(result[1].traceLinks).toHaveLength(2);
    expect(result[1].traceLinks![0]).toEqual(existing);
  });

  it.each([
    ['an entry that is not a skipped duplicate', { action: 'create', existingAdoId: null, similarity: null }],
    ['an exact reuse of an existing item', { action: 'reuse', similarity: null }],
  ])('refuses %s', async (_label, overrides) => {
    const { service, updateMany } = build([parent, skipped(overrides)]);

    await expect(service.overrideDuplicate('job-1', 'n1', { linkTree: true, relateToExisting: false })).rejects.toThrow(BadRequestException);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('lets the reviewer create a reuse flagged as changed since it was written as a new item, and undo returns it to that flagged reuse', async () => {
    const changed = skipped({ action: 'reuse', similarity: null, changedSinceWritten: true, writtenContentHash: 'c-old' });
    const { service } = build([parent, changed]);

    const result = await service.overrideDuplicate('job-1', 'n1', { linkTree: true, relateToExisting: false });

    expect(result[1]).toMatchObject({ action: 'create', existingAdoId: null, duplicateOf: { existingAdoId: 123, similarity: null, source: 'changed_since_written' } });
    const { service: again } = build(result as unknown as Record<string, unknown>[]);
    const undone = await again.undoDuplicateOverride('job-1', 'n1');
    expect(undone[1]).toMatchObject({ action: 'reuse', existingAdoId: 123, changedSinceWritten: true, writtenContentHash: 'c-old' });
    expect(undone[1]).not.toHaveProperty('duplicateOf');
  });

  it('404s for an entry that is not in the diff', async () => {
    const { service } = build([parent]);

    await expect(service.overrideDuplicate('job-1', 'nope', { linkTree: true, relateToExisting: false })).rejects.toThrow(NotFoundException);
  });

  it('undoes the override: the item is a skipped duplicate again, and the Related link it added is gone', async () => {
    const { service } = build([parent, skipped()]);
    const overridden = await service.overrideDuplicate('job-1', 'n1', { linkTree: true, relateToExisting: true });
    const { service: again } = build(overridden as unknown as Record<string, unknown>[]);

    const result = await again.undoDuplicateOverride('job-1', 'n1');

    expect(result[1]).toMatchObject({ action: 'dedup_skip', existingAdoId: 123, similarity: 0.93, traceLinks: [] });
    expect(result[1]).not.toHaveProperty('duplicateOf');
    expect(result[1]).not.toHaveProperty('duplicateOverride');
  });

  it('does not add a second Related link when the entry already has one to the same item', async () => {
    const related = { sourceLocalId: 'n1', referenceName: 'System.LinkTypes.Related', displayName: 'Related', targetKind: 'crossJob', resolvedAdoId: 123, resolutionStatus: 'resolved' };
    const { service } = build([parent, skipped({ traceLinks: [related] })]);

    const result = await service.overrideDuplicate('job-1', 'n1', { linkTree: true, relateToExisting: true });

    expect(result[1].traceLinks).toEqual([related]);
  });

  it('undo keeps a Related link to the same item that the override did not add', async () => {
    const related = { sourceLocalId: 'n1', referenceName: 'System.LinkTypes.Related', displayName: 'Related', targetKind: 'crossJob', resolvedAdoId: 123, resolutionStatus: 'resolved' };
    const { service } = build([parent, skipped({ traceLinks: [related] })]);
    const overridden = await service.overrideDuplicate('job-1', 'n1', { linkTree: true, relateToExisting: false });
    const { service: again } = build(overridden as unknown as Record<string, unknown>[]);

    const result = await again.undoDuplicateOverride('job-1', 'n1');

    expect(result[1].traceLinks).toEqual([related]);
  });

  it('records in the decision log that the reviewer created the item anyway, and that they took it back', async () => {
    const { service, logUpdateMany } = build([parent, skipped()]);
    const overridden = await service.overrideDuplicate('job-1', 'n1', { linkTree: true, relateToExisting: false });

    expect(logUpdateMany).toHaveBeenCalledWith({ where: { jobId: 'job-1', localId: { in: ['n1'] }, decision: 'skipped' }, data: { reviewerOutcome: 'created_anyway', reviewerAt: expect.any(Date) } });

    const { service: again, logUpdateMany: undoLog } = build(overridden as unknown as Record<string, unknown>[]);
    await again.undoDuplicateOverride('job-1', 'n1');

    expect(undoLog).toHaveBeenCalledWith({ where: { jobId: 'job-1', localId: { in: ['n1'] }, decision: 'skipped' }, data: { reviewerOutcome: null, reviewerAt: null } });
  });

  it('writes no outcome when the override is refused', async () => {
    const { service, logUpdateMany } = build([parent, skipped({ action: 'create', existingAdoId: null, similarity: null })]);

    await expect(service.overrideDuplicate('job-1', 'n1', { linkTree: true, relateToExisting: false })).rejects.toThrow(BadRequestException);
    expect(logUpdateMany).not.toHaveBeenCalled();
  });

  it('refuses to undo an entry that was never overridden', async () => {
    const { service } = build([parent, skipped()]);

    await expect(service.undoDuplicateOverride('job-1', 'n1')).rejects.toThrow(BadRequestException);
  });
});


describe('JobsService.confirm: the Write gate (server side)', () => {
  const diffRow = (localId: string, parentLocalId: string | null, type: string, extra: Record<string, unknown> = {}) => ({
    localId, parentLocalId, type, title: localId, description: 'd', action: 'create', existingAdoId: null, sourceHash: `h-${localId}`, customerId: null, sourceRef: null, tags: [], ...extra,
  });
  const fixWarning = (nodeIds: string[], extra: Record<string, unknown> = {}) => ({
    kind: 'duplicate_customer_id', severity: 'needs_review', nodeIds, detail: {}, raw: 'Customer ID reported on several requirements.', ...extra,
  });

  function build(jobExtra: Record<string, unknown>, mappings: unknown[] = []) {
    const createWorkItem = jest.fn().mockResolvedValueOnce({ id: 100 }).mockResolvedValueOnce({ id: 101 });
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const prisma = {
      job: {
        updateMany,
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-g', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project', userId: 'user-1',
          dryRunDiff: [diffRow('n0', null, 'Feature'), diffRow('n1', 'n0', 'Requirement')],
          warnings: [],
          ...jobExtra,
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
      createdItemMapping: { findMany: jest.fn().mockResolvedValue(mappings), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild: jest.fn().mockResolvedValue(undefined), discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn().mockResolvedValue(undefined) } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
    );
    return { service, prisma, createWorkItem, updateMany };
  }

  it('refuses a write while a "Fix before writing" item is open: 409 with the count, nothing claimed, nothing written', async () => {
    const { service, createWorkItem, updateMany } = build({ warnings: [fixWarning(['n1'])] });
    const error = await service.confirm('job-g').catch((e) => e);
    expect(error).toBeInstanceOf(ConflictException);
    expect(error.getResponse()).toMatchObject({ code: 'fix_before_writing', remaining: 1 });
    expect(String(error.message)).toMatch(/1 item to fix before writing/);
    expect(updateMany).not.toHaveBeenCalled();
    expect(createWorkItem).not.toHaveBeenCalled();
  });

  it('writes once the item is decided (reviewed), exactly as before', async () => {
    const { service } = build({ warnings: [fixWarning(['n1'])], dryRunDiff: [diffRow('n0', null, 'Feature'), diffRow('n1', 'n0', 'Requirement', { reviewed: true })] });
    await expect(service.confirm('job-g')).resolves.toEqual({ status: 'succeeded', createdCount: 2 });
  });

  it('writes when the open item is excluded, or when the caller leaves it out of the selection', async () => {
    const excluded = build({ warnings: [fixWarning(['n1'])], dryRunDiff: [diffRow('n0', null, 'Feature'), diffRow('n1', 'n0', 'Requirement', { excluded: true })] });
    await expect(excluded.service.confirm('job-g')).resolves.toMatchObject({ status: 'succeeded' });
    const deselected = build({ warnings: [fixWarning(['n1'])] });
    await expect(deselected.service.confirm('job-g', undefined, ['n0'])).resolves.toMatchObject({ status: 'succeeded' });
  });

  it('writes after the one counted acceptance of a missing-Customer-ID kind', async () => {
    const accepted = { kind: 'missing_source_reference', severity: 'needs_review', nodeIds: ['n1'], detail: {}, raw: 'no id', acknowledged: true };
    const { service } = build({ warnings: [accepted] });
    await expect(service.confirm('job-g')).resolves.toMatchObject({ status: 'succeeded' });
    const open = build({ warnings: [{ ...accepted, acknowledged: false }] });
    await expect(open.service.confirm('job-g')).rejects.toBeInstanceOf(ConflictException);
  });

  it('does not block a resume: once part of the job is written, the gate no longer applies to what is left', async () => {
    const mapping = { jobId: 'job-g', localId: 'n0', adoWorkItemId: 100, linked: false };
    const { service } = build({ warnings: [fixWarning(['n1'])] }, [mapping]);
    await expect(service.confirm('job-g')).resolves.toMatchObject({ status: 'succeeded' });
  });

  it('never blocks on a review or info warning', async () => {
    const review = { kind: 'low_grounding', severity: 'needs_review', nodeIds: ['n1'], detail: {}, raw: 'x' };
    const { service } = build({ warnings: [review] });
    await expect(service.confirm('job-g')).resolves.toMatchObject({ status: 'succeeded' });
  });
});

describe('JobsService.reject (status-guarded)', () => {
  function makeService(job: unknown, updateMany = jest.fn().mockResolvedValue({ count: 1 })) {
    const prisma = {
      job: { findUnique: jest.fn().mockResolvedValue(job), updateMany },
      auditEntry: { create: jest.fn().mockResolvedValue({}) },
    };
    const service = new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');
    return { service, prisma, updateMany };
  }

  it('moves a diff_ready job to rejected with a status-guarded update, and records it', async () => {
    const { service, prisma, updateMany } = makeService({ id: 'job-1', status: 'diff_ready' });

    await expect(service.reject('job-1')).resolves.toEqual({ status: 'rejected' });

    expect(updateMany).toHaveBeenCalledWith({ where: { id: 'job-1', status: 'diff_ready' }, data: { status: 'rejected' } });
    expect(prisma.auditEntry.create).toHaveBeenCalledWith({ data: { jobId: 'job-1', message: 'Job rejected: no work items written' } });
  });

  it('answers 409, not a plain error, for a job that is not waiting for review', async () => {
    const { service } = makeService({ id: 'job-1', status: 'writing' });
    await expect(service.reject('job-1')).rejects.toThrow(ConflictException);
  });

  it('answers 409 and writes no audit line when the job was claimed for writing between the read and the update', async () => {
    const { service, prisma } = makeService({ id: 'job-1', status: 'diff_ready' }, jest.fn().mockResolvedValue({ count: 0 }));

    await expect(service.reject('job-1')).rejects.toThrow(ConflictException);

    expect(prisma.auditEntry.create).not.toHaveBeenCalled();
  });
});

describe('JobsService.confirm write-time duplicate re-check', () => {
  const entry = (localId: string, sourceHash: string, extra: Record<string, unknown> = {}) => ({
    localId, parentLocalId: null, type: 'Feature', title: localId, description: `d${localId}`, action: 'create', existingAdoId: null, sourceHash, customerId: null, sourceRef: null, tags: [], ...extra,
  });
  const build = (
    idempotency: Record<string, jest.Mock>,
    options: { getWorkItemsBatch?: jest.Mock; mappings?: unknown[]; diff?: unknown[] } = {},
  ) => {
    const createWorkItem = jest.fn().mockResolvedValue({ id: 100 });
    const getWorkItemsBatch = options.getWorkItemsBatch ?? jest.fn().mockResolvedValue([{ id: 555 }]);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project', dryRunDiff: options.diff ?? [entry('n0', 'h0'), entry('n1', 'h1')],
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
      jobFigureFile: { findMany: jest.fn().mockResolvedValue([]) },
      createdItemMapping: { findMany: jest.fn().mockResolvedValue(options.mappings ?? []), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const record = jest.fn().mockResolvedValue(undefined);
    const deleteByAdoWorkItemId = jest.fn().mockResolvedValue(undefined);
    const service = new JobsService(
      prisma as any,
      { createWorkItem, getWorkItemsBatch, linkParentChild: jest.fn(), discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record, deleteByAdoWorkItemId, ...idempotency } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused', undefined, undefined, undefined,
      { publish: jest.fn().mockResolvedValue(undefined), publishNarration: jest.fn().mockResolvedValue(undefined) } as any,
    );
    return { service, prisma, createWorkItem, record, getWorkItemsBatch, deleteByAdoWorkItemId };
  };
  const hit = (hash: string, id: number) => jest.fn().mockResolvedValue(new Map([[idempotencyKeyFor(hash, 'Project\\Area1'), id]]));

  it('links, instead of creating again, an item that another job wrote after this diff was built, and says so in the audit', async () => {
    const lookupMany = hit('h0', 555);
    const { service, prisma, createWorkItem, record, getWorkItemsBatch } = build({ lookupMany });

    const result = await service.confirm('job-1');

    expect(lookupMany).toHaveBeenCalledWith([
      { sourceHash: 'h0', areaPath: 'Project\\Area1' },
      { sourceHash: 'h1', areaPath: 'Project\\Area1' },
    ]);
    expect(getWorkItemsBatch.mock.calls[0][0]).toEqual([555]);
    expect(createWorkItem).toHaveBeenCalledTimes(1);
    expect(createWorkItem.mock.calls[0][1]).toMatchObject({ 'System.Title': 'n1' });
    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith('h1', 'Project\\Area1', 100);
    expect(result).toEqual({ status: 'succeeded', createdCount: 1, linkedInsteadCount: 1 });
    expect(prisma.auditEntry.create).toHaveBeenCalledWith({
      data: { jobId: 'job-1', message: '1 item was already written by another job and was linked instead of created again.' },
    });
  });

  it('also looks a Requirement up by its v2 identity, so a renamed or shifted file is not created again by a second job', async () => {
    const diff = [entry('n0', 'h0', { type: 'Requirement', identityHashV2: 'v2-n0' }), entry('n1', 'h1', { type: 'Requirement', identityHashV2: 'v2-n1' })];
    const lookupMany = jest.fn().mockResolvedValue(new Map([[idempotencyKeyFor('v2-n0', 'Project\\Area1'), 555]]));
    const { service, createWorkItem } = build({ lookupMany }, { diff });

    await service.confirm('job-1');

    const keys = lookupMany.mock.calls[0][0].map((k: { sourceHash: string }) => k.sourceHash);
    expect(keys).toEqual(['h0', 'v2-n0', 'h1', 'v2-n1']);
    expect(createWorkItem).toHaveBeenCalledTimes(1);
    expect(createWorkItem.mock.calls[0][1]).toMatchObject({ 'System.Title': 'n1' });
  });

  it('does not link to an item that no longer exists in Azure DevOps: it creates it, and forgets the stale mapping', async () => {
    const lookupMany = hit('h0', 555);
    const { service, createWorkItem, deleteByAdoWorkItemId } = build({ lookupMany }, { getWorkItemsBatch: jest.fn().mockResolvedValue([]) });

    const result = await service.confirm('job-1');

    expect(createWorkItem).toHaveBeenCalledTimes(2);
    expect(deleteByAdoWorkItemId).toHaveBeenCalledWith(555);
    expect(result).toEqual({ status: 'succeeded', createdCount: 2 });
  });

  it('creates as planned when it cannot tell whether the matched item still exists', async () => {
    const lookupMany = hit('h0', 555);
    const { service, createWorkItem } = build({ lookupMany }, { getWorkItemsBatch: jest.fn().mockRejectedValue(new Error('ado down')) });

    const result = await service.confirm('job-1');

    expect(createWorkItem).toHaveBeenCalledTimes(2);
    expect(result).toEqual({ status: 'succeeded', createdCount: 2 });
  });

  it('on a retry, never takes an entry for an item this same job created: the unwritten entry is created (owner acceptance run 2026-12-14)', async () => {
    // n0 was written by the first, interrupted attempt as #25; n1 shares its position identity and must still be created.
    const lookupMany = hit('h0', 25);
    const diff = [entry('n0', 'h0'), entry('n1', 'h0')];
    const { service, createWorkItem, getWorkItemsBatch } = build({ lookupMany }, { diff, mappings: [{ jobId: 'job-1', localId: 'n0', adoWorkItemId: 25, linked: true }], getWorkItemsBatch: jest.fn().mockResolvedValue([{ id: 25 }]) });

    const result = await service.confirm('job-1');

    expect(createWorkItem).toHaveBeenCalledTimes(1);
    expect(createWorkItem.mock.calls[0][1]).toMatchObject({ 'System.Title': 'n1' });
    expect(result).toMatchObject({ status: 'succeeded', createdCount: 1 });
    expect((result as { linkedInsteadCount?: number }).linkedInsteadCount ?? 0).toBe(0);
    expect(getWorkItemsBatch).not.toHaveBeenCalledWith([25], expect.anything());
  });

  it('does not link through an identity two entries of the diff share: neither is taken for another job\'s item', async () => {
    const lookupMany = hit('h0', 555);
    const diff = [entry('n0', 'h0'), entry('n1', 'h0')];
    const { service, createWorkItem } = build({ lookupMany }, { diff });

    const result = await service.confirm('job-1');

    expect(createWorkItem).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ status: 'succeeded', createdCount: 2 });
    expect((result as { linkedInsteadCount?: number }).linkedInsteadCount ?? 0).toBe(0);
  });

  describe('an earlier write under an identity two items shared (P0, 2026-12-14)', () => {
    const ref = { documentPath: 'spec.docx', startOffset: 0, endOffset: 40, page: null, pageEnd: null };
    const legacy = require('crypto').createHash('sha256').update('spec.docx\u00000\u000040').digest('hex');
    const diff = () => [entry('n0', 'h0', { sourceRef: ref, type: 'Feature' }), entry('n1', 'h1', { sourceRef: ref, type: 'Feature' })];

    it('refuses the write before anything is claimed, naming the items, when the old identity points at an existing item', async () => {
      const lookupMany = jest.fn().mockResolvedValue(new Map([[idempotencyKeyFor(legacy, 'Project\\Area1'), 77]]));
      const { service, prisma, createWorkItem } = build({ lookupMany }, { diff: diff(), getWorkItemsBatch: jest.fn().mockResolvedValue([{ id: 77 }]) });
      await expect(service.confirm('job-1')).rejects.toMatchObject({ response: expect.objectContaining({ code: 'ambiguous_earlier_write' }) });
      expect(createWorkItem).not.toHaveBeenCalled();
      expect(prisma.job.updateMany).not.toHaveBeenCalled();
    });

    it('writes as planned when no earlier write holds the old identity', async () => {
      const lookupMany = jest.fn().mockResolvedValue(new Map());
      const { service } = build({ lookupMany }, { diff: diff() });
      // (This fake has no field discovery for the source-reference field the write goes on to need: only the refusal is checked here.)
      const result = await service.confirm('job-1').catch((error) => error);
      expect(lookupMany).toHaveBeenCalled();
      expect(result?.response?.code).not.toBe('ambiguous_earlier_write');
      expect(result?.response?.code).not.toBe('earlier_write_unchecked');
    });

    it('refuses, never writes blindly, when the check itself fails', async () => {
      const lookupMany = jest.fn().mockRejectedValue(new Error('db down'));
      const { service, createWorkItem } = build({ lookupMany }, { diff: diff() });
      await expect(service.confirm('job-1')).rejects.toMatchObject({ response: expect.objectContaining({ code: 'earlier_write_unchecked' }) });
      expect(createWorkItem).not.toHaveBeenCalled();
    });
  });

  it('writes everything as before when the re-check itself fails: a lookup error must not block a write', async () => {
    const lookupMany = jest.fn().mockRejectedValue(new Error('db blip'));
    const { service, createWorkItem } = build({ lookupMany });

    const result = await service.confirm('job-1');

    expect(createWorkItem).toHaveBeenCalledTimes(2);
    expect(result).toEqual({ status: 'succeeded', createdCount: 2 });
  });

  it('leaves alone an item the reviewer chose to create anyway', async () => {
    const lookupMany = hit('h0', 555);
    const diff = [entry('n0', 'h0', { duplicateOf: { existingAdoId: 9, similarity: 0.9 }, duplicateOverride: { linkTree: false, relateToExisting: false } }), entry('n1', 'h1')];
    const { service, createWorkItem } = build({ lookupMany }, { diff });

    await service.confirm('job-1');

    expect(lookupMany).toHaveBeenCalledWith([{ sourceHash: 'h1', areaPath: 'Project\\Area1' }]);
    expect(createWorkItem).toHaveBeenCalledTimes(2);
  });

  it('keeps checking on a retry after a partial write, but never an item this job already wrote', async () => {
    const lookupMany = hit('h1', 555);
    const mappings = [{ localId: 'n0', adoWorkItemId: 90, linked: true }];
    const { service, createWorkItem } = build({ lookupMany }, { mappings });

    await service.confirm('job-1');

    expect(lookupMany).toHaveBeenCalledWith([{ sourceHash: 'h1', areaPath: 'Project\\Area1' }]);
    // n0 was written by this job already (resumed), n1 matched another job's item: nothing is created at all.
    expect(createWorkItem.mock.calls.map((call) => (call[1] as Record<string, string>)['System.Title'])).toEqual([]);
  });
});

import { idempotencyMapKey as idempotencyKeyFor } from '../src/modules/writeback/idempotency.service';

describe('JobsService.confirm identity v2 (W1)', () => {
  const area = 'Project\\Area1';
  const build = (diff: unknown[], priorMappings: { localId: string; adoWorkItemId: number; linked: boolean }[] = []) => {
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: area, adoProject: 'Project', dryRunDiff: diff }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
      jobFigureFile: { findMany: jest.fn().mockResolvedValue([]) },
      createdItemMapping: { findMany: jest.fn().mockResolvedValue(priorMappings), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const record = jest.fn().mockResolvedValue(undefined);
    const recordManyIfMissing = jest.fn().mockResolvedValue(undefined);
    const service = new JobsService(
      prisma as any,
      {
        createWorkItem: jest.fn().mockResolvedValue({ id: 100 }),
        getWorkItemsBatch: jest.fn().mockResolvedValue([]),
        linkParentChild: jest.fn(),
        discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }),
      } as any,
      { record, recordManyIfMissing, deleteByAdoWorkItemId: jest.fn(), lookupMany: jest.fn().mockResolvedValue(new Map()) } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused', undefined, undefined, undefined,
      { publish: jest.fn().mockResolvedValue(undefined), publishNarration: jest.fn().mockResolvedValue(undefined) } as any,
    );
    return { service, record, recordManyIfMissing };
  };
  const entry = (extra: Record<string, unknown>) => ({
    localId: 'n0', parentLocalId: null, type: 'Feature', title: 'Power', description: 'd', action: 'create', existingAdoId: null,
    sourceHash: 'v1', customerId: null, sourceRef: null, tags: [], ...extra,
  });

  it('never repoints an existing v2 row when it creates an item: the v2 row is written only if missing', async () => {
    const { service, record } = build([entry({ type: 'Requirement', identityHashV2: 'v2', contentHash: 'c1' })]);
    await service.confirm('job-1');
    expect(record).toHaveBeenCalledWith('v2', area, 100, { contentHash: 'c1', identityVersion: 2, onlyIfMissing: true });
  });

  it('does not repoint the mapping of the item an entry was created apart from: a create-as-new choice writes its rows only if missing', async () => {
    const { service, record } = build([entry({ type: 'Requirement', identityHashV2: 'v2', contentHash: 'c1', duplicateOf: { existingAdoId: 41, similarity: null, source: 'changed_since_written' } })]);
    await service.confirm('job-1');
    expect(record).toHaveBeenCalledWith('v1', area, 100, { contentHash: 'c1', identityVersion: 1, onlyIfMissing: true });
    expect(record).toHaveBeenCalledWith('v2', area, 100, { contentHash: 'c1', identityVersion: 2, onlyIfMissing: true });
  });

  it('records only the v1 row for a created Epic or Feature: a heading is not an identity another document may adopt', async () => {
    const { service, record } = build([entry({ type: 'Feature', identityHashV2: 'v2', contentHash: 'c1' })]);
    await service.confirm('job-1');
    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith('v1', area, 100, { contentHash: 'c1', identityVersion: 1 });
  });

  it('records both the v1 and the v2 row for a created Requirement, each with the content hash', async () => {
    const { service, record } = build([entry({ type: 'Requirement', identityHashV2: 'v2', contentHash: 'c1' })]);
    await service.confirm('job-1');
    expect(record).toHaveBeenCalledTimes(2);
    expect(record).toHaveBeenCalledWith('v1', area, 100, { contentHash: 'c1', identityVersion: 1 });
    expect(record).toHaveBeenCalledWith('v2', area, 100, { contentHash: 'c1', identityVersion: 2, onlyIfMissing: true });
  });

  it('lazily adds the v2 row for an item reused through its v1 row, in ONE batched insert-if-missing, without moving an existing one', async () => {
    const { service, record, recordManyIfMissing } = build([
      entry({}), // one item to create, so there is something to write
      entry({ localId: 'r0', type: 'Requirement', action: 'reuse', existingAdoId: 55, identityHashV2: 'v2-r', contentHash: 'c2', backfillIdentityV2: true, writtenContentHash: 'c2' }),
      entry({ localId: 'r1', action: 'reuse', existingAdoId: 56, sourceHash: 'v1-b', identityHashV2: 'v2-b', contentHash: 'c3' }),
    ]);
    await service.confirm('job-1');
    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith('v1', area, 100);
    expect(recordManyIfMissing).toHaveBeenCalledTimes(1);
    expect(recordManyIfMissing).toHaveBeenCalledWith([{ sourceHash: 'v2-r', areaPath: area, adoWorkItemId: 55, contentHash: 'c2', identityVersion: 2 }]);
  });

  it('gives an item written before an interruption its missing v2 row when the write is resumed', async () => {
    // n0 was created and mapped by the first attempt (which stopped between its v1 and its v2 record); n1 is still to create.
    const { service, recordManyIfMissing } = build(
      [entry({ localId: 'n0', type: 'Requirement', identityHashV2: 'v2-n0', contentHash: 'c0' }), entry({ localId: 'n1', sourceHash: 'v1-n1' })],
      [{ localId: 'n0', adoWorkItemId: 77, linked: true }],
    );
    await service.confirm('job-1');
    expect(recordManyIfMissing).toHaveBeenCalledWith([{ sourceHash: 'v2-n0', areaPath: area, adoWorkItemId: 77, contentHash: 'c0', identityVersion: 2 }]);
  });

  it('an entry from before W1 (no v2, no content hash) is recorded exactly as before', async () => {
    const { service, record } = build([entry({})]);
    await service.confirm('job-1');
    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith('v1', area, 100);
  });
});

describe('JobsService.changeDiffEntryType', () => {
  const epic = { localId: 'e1', parentLocalId: null, type: 'Epic', title: 'Epic', description: 'd', action: 'create', existingAdoId: null, sourceHash: 'h1', customerId: null };
  const holder = { localId: 'f1', parentLocalId: 'e1', type: 'Feature', title: 'Holds a requirement', description: '', action: 'create', existingAdoId: null, sourceHash: 'h2', customerId: null };
  const empty = { localId: 'f2', parentLocalId: 'e1', type: 'Feature', title: 'Holds nothing', description: '', action: 'create', existingAdoId: null, sourceHash: 'h3', customerId: null };
  const requirement = { localId: 'r1', parentLocalId: 'f1', type: 'Requirement', title: 'Req', description: 'd', action: 'create', existingAdoId: null, sourceHash: 'h4', customerId: 'abc_1' };
  const reused = { ...empty, localId: 'f3', action: 'reuse', existingAdoId: 77, sourceHash: 'h5' };

  function makeService(dryRunDiff: unknown[], mapping: object | null = null) {
    const stored = JSON.parse(JSON.stringify(dryRunDiff));
    const prisma = {
      job: { findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', diffVersion: 0, dryRunDiff: stored }), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      createdItemMapping: { findUnique: jest.fn().mockResolvedValue(mapping) },
    };
    return new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');
  }

  it('changes a type the ladder allows there, remembers the first one, and changing back is Undo', async () => {
    const service = makeService([epic, holder, empty, requirement]);
    const changed = (await service.changeDiffEntryType('job-1', 'f2', 'Epic')).find((e) => e.localId === 'f2')!;
    expect(changed).toMatchObject({ type: 'Epic', retypedFrom: 'Feature' });
    const undone = (await service.changeDiffEntryType('job-1', 'f2', 'Feature')).find((e) => e.localId === 'f2')!;
    expect(undone.type).toBe('Feature');
    expect(undone).not.toHaveProperty('retypedFrom');
  });

  it('refuses a type the parent does not allow', async () => {
    await expect(makeService([epic, holder, empty, requirement]).changeDiffEntryType('job-1', 'r1', 'Epic')).rejects.toThrow('cannot be nested under a Feature');
    await expect(makeService([epic, holder, empty, requirement]).changeDiffEntryType('job-1', 'f2', 'Requirement')).rejects.toThrow('cannot be nested under a Epic');
  });

  it('keeps a top-level item an Epic: only Epics are roots', async () => {
    await expect(makeService([epic]).changeDiffEntryType('job-1', 'e1', 'Feature')).rejects.toThrow('cannot be a top-level item');
  });

  it('refuses a type that cannot hold the items under it', async () => {
    await expect(makeService([epic, holder, empty, requirement]).changeDiffEntryType('job-1', 'f1', 'Epic')).rejects.toThrow('cannot hold the Requirement');
  });

  it('refuses an existing work item, an item this job already wrote, and an unknown type', async () => {
    await expect(makeService([epic, reused]).changeDiffEntryType('job-1', 'f3', 'Epic')).rejects.toThrow('existing work item');
    await expect(makeService([epic, empty], { jobId: 'job-1', localId: 'f2', adoId: 9 }).changeDiffEntryType('job-1', 'f2', 'Epic')).rejects.toThrow('already written');
    await expect(makeService([epic, empty]).changeDiffEntryType('job-1', 'f2', 'Task')).rejects.toThrow("type must be");
  });
});

describe('JobsService.getFileReading', () => {
  const reading = { kind: 'requirements_spec', requirements: 3, decisions: [], fixes: [{ headingId: 'b7', from: 'Enclousure', to: 'Enclosure' }] };
  function serviceWith(job: Record<string, unknown> | null, row: Record<string, unknown> | null) {
    const findFirst = jest.fn().mockResolvedValue(row);
    const prisma = { job: { findUnique: jest.fn().mockResolvedValue(job) }, fileRulebook: { findFirst } };
    return { service: new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused'), findFirst };
  }

  it('returns the reading stored with the exact rulebook the job was built from, and the code shape it learned', async () => {
    const { service, findFirst } = serviceWith(
      { userId: 'u1', sourceHash: 'sha', fileRulebookHash: 'rh', fileRulebook: { document: { grammar: { requirement_codes: ['PWR-1', 'PWR-2'] } } } },
      { details: { approximate: true, reading } },
    );
    await expect(service.getFileReading('job-1')).resolves.toEqual({ reading, codes: ['PWR-1', 'PWR-2'] });
    expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { userId: 'u1', fileSha256: 'sha', hash: 'rh' } }));
  });

  it('for a job built without a rulebook, returns the reading of the study that learned nothing from the same file (one page for every file type)', async () => {
    const found = serviceWith({ userId: 'u1', sourceHash: 'sha', fileRulebookHash: null, fileRulebook: null }, { details: { reading } });
    await expect(found.service.getFileReading('job-1')).resolves.toEqual({ reading, codes: [] });
    expect(found.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: 'u1', fileSha256: 'sha', source: 'none' }, orderBy: { createdAt: 'desc' } }),
    );
  });

  it('returns no reading when nothing was kept for the file, or when the stored row has none', async () => {
    const none = serviceWith({ userId: 'u1', sourceHash: 'sha', fileRulebookHash: null, fileRulebook: null }, null);
    await expect(none.service.getFileReading('job-1')).resolves.toEqual({ reading: null, codes: [] });
    const old = serviceWith({ userId: 'u1', sourceHash: 'sha', fileRulebookHash: 'rh', fileRulebook: {} }, { details: { approximate: false } });
    await expect(old.service.getFileReading('job-1')).resolves.toEqual({ reading: null, codes: [] });
  });
});

describe('JobsService duplicate skip approval', () => {
  const skip = (localId: string, overrides: Record<string, unknown> = {}) => ({
    localId, parentLocalId: null, type: 'Requirement', title: `T-${localId}`, description: 'd', action: 'dedup_skip', existingAdoId: 123, similarity: 0.93,
    sourceHash: `h-${localId}`, customerId: null, traceLinks: [], ...overrides,
  });
  const build = (entries: Record<string, unknown>[], written: string[] = []) => {
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const logUpdateMany = jest.fn().mockResolvedValue({ count: 1 });
    const prisma = {
      createdItemMapping: { findUnique: jest.fn(({ where }) => Promise.resolve(written.includes(where.jobId_localId.localId) ? { localId: where.jobId_localId.localId } : null)) },
      job: { updateMany, findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', diffVersion: 0, dryRunDiff: entries }) },
      dedupDecisionLog: { updateMany: logUpdateMany },
    };
    const service = new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');
    return { service, updateMany, logUpdateMany };
  };

  it('approves exactly the listed skips and records the reviewer kept them', async () => {
    const { service, logUpdateMany } = build([skip('a'), skip('b'), skip('c')]);
    const { dryRunDiff, changed } = await service.setDuplicateSkipApproval('job-1', ['a', 'c'], true);
    expect(dryRunDiff.map((entry) => entry.skipApproved)).toEqual([true, undefined, true]);
    expect(changed).toBe(2);
    expect(logUpdateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ localId: { in: ['a', 'c'] } }), data: expect.objectContaining({ reviewerOutcome: 'kept_skipped' }) }));
  });

  it('takes an approval back', async () => {
    const { service } = build([skip('a', { skipApproved: true })]);
    const { dryRunDiff, changed } = await service.setDuplicateSkipApproval('job-1', ['a'], false);
    expect(dryRunDiff[0].skipApproved).toBe(false);
    expect(changed).toBe(1);
  });

  it('changes nothing when one listed item is not a skip: a bulk approval is all or none', async () => {
    const { service, updateMany } = build([skip('a'), skip('b', { action: 'create', existingAdoId: null })]);
    await expect(service.setDuplicateSkipApproval('job-1', ['a', 'b'], true)).rejects.toThrow(BadRequestException);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('refuses an item that is not in the diff, or one already written', async () => {
    await expect(build([skip('a')]).service.setDuplicateSkipApproval('job-1', ['nope'], true)).rejects.toThrow(NotFoundException);
    await expect(build([skip('a')], ['a']).service.setDuplicateSkipApproval('job-1', ['a'], true)).rejects.toThrow(BadRequestException);
  });

  it('drops the approval and the matched text when the item is created anyway, so undo asks for a fresh decision', async () => {
    const { service } = build([skip('a', { skipApproved: true, matchedText: 'existing text' })]);
    const created = await service.overrideDuplicate('job-1', 'a', { linkTree: true, relateToExisting: false });
    expect(created[0]).not.toHaveProperty('skipApproved');
    expect(created[0]).not.toHaveProperty('matchedText');
    const { service: again } = build(created as unknown as Record<string, unknown>[]);
    const undone = await again.undoDuplicateOverride('job-1', 'a');
    expect(undone[0]).toMatchObject({ action: 'dedup_skip' });
    expect(undone[0].skipApproved).toBeUndefined();
  });
});

describe('JobsService conflict acknowledgement audit', () => {
  it('records an acknowledged conflict on the audit trail as keeping both items', async () => {
    const warnings = [{ kind: 'near_duplicate_conflict', severity: 'needs_review', nodeIds: ['a', 'b'], detail: {}, raw: 'c1' }];
    const auditCreate = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      job: { findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', diffVersion: 0, warnings }), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      auditEntry: { create: auditCreate },
    };
    const service = new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');
    const next = await service.setWarningsAcknowledged('job-1', { kind: 'near_duplicate_conflict', raws: ['c1'], acknowledged: true });
    expect(next[0]).toMatchObject({ acknowledged: true });
    expect(auditCreate).toHaveBeenCalledWith({ data: { jobId: 'job-1', message: 'Acknowledged 1 conflict: both items of each are kept as they are.' } });
  });
});

describe('JobsService approval of a changed identity match', () => {
  const build = (entries: Record<string, unknown>[]) => {
    const prisma = {
      createdItemMapping: { findUnique: jest.fn().mockResolvedValue(null) },
      job: { updateMany: jest.fn().mockResolvedValue({ count: 1 }), findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', diffVersion: 0, dryRunDiff: entries }) },
      dedupDecisionLog: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
    };
    return new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');
  };
  const reuse = (extra: Record<string, unknown>) => ({ localId: 'a', parentLocalId: null, type: 'Requirement', title: 'T', description: 'd', action: 'reuse', existingAdoId: 41, similarity: null, sourceHash: 'h', customerId: null, ...extra });

  it('approves keeping the existing item for a reuse whose text changed', async () => {
    const { dryRunDiff } = await build([reuse({ changedSinceWritten: true, statement: 'd' })]).setDuplicateSkipApproval('job-1', ['a'], true);
    expect(dryRunDiff[0]).toMatchObject({ action: 'reuse', skipApproved: true });
  });

  it('refuses an unchanged reuse: there is nothing to approve', async () => {
    await expect(build([reuse({})]).setDuplicateSkipApproval('job-1', ['a'], true)).rejects.toThrow(BadRequestException);
  });
});

describe('JobsService external parent linking, destination reconciliation, and Discipline fields', () => {
  function makeConfirmService(options: {
    diff: Record<string, unknown>[];
    parentWorkItemId?: number | null;
    mappings?: { localId: string; adoWorkItemId: number; linked: boolean }[];
    workItemsById?: Record<number, { id: number; type: string; fields: Record<string, string>; parentId: number | null }>;
    fieldsDetailed?: { referenceName: string; allowedValues: string[]; alwaysRequired: boolean }[];
    linkParentChild?: jest.Mock;
    createWorkItem?: jest.Mock;
  }) {
    const jobRow = {
      id: 'job-1',
      mode: 'baseline',
      status: 'diff_ready',
      areaPath: 'Proj\\Tech',
      adoProject: 'Proj',
      parentWorkItemId: options.parentWorkItemId ?? 4210,
      diffVersion: 0,
      state: '',
      iterationPath: null,
      warnings: [],
      dryRunDiff: options.diff,
      userId: 'user-1',
      figureDescriptions: [],
    };
    const prisma = {
      job: {
        findUnique: jest.fn().mockResolvedValue(jobRow),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn().mockResolvedValue(jobRow),
      },
      createdItemMapping: {
        findMany: jest.fn().mockResolvedValue(options.mappings ?? []),
        upsert: jest.fn().mockResolvedValue(undefined),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
      dedupDecisionLog: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
      jobFigureFile: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const workItems = options.workItemsById ?? {
      4210: {
        id: 4210,
        type: 'Epic',
        fields: { 'System.Title': '[SUBSYSTEM]', 'System.AreaPath': 'Proj\\Tech', 'System.TeamProject': 'Proj' },
        parentId: 10,
      },
    };
    const mcpClient = {
      discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }),
      discoverFieldsDetailed: jest.fn().mockResolvedValue(
        options.fieldsDetailed ?? [
          { referenceName: 'Microsoft.VSTS.CMMI.RequirementType', allowedValues: ['Functional', 'Mechanical'], alwaysRequired: false },
          { referenceName: 'Microsoft.VSTS.Common.Discipline', allowedValues: ['Mechanical', 'Electrical'], alwaysRequired: false },
        ],
      ),
      getWorkItemsBatch: jest.fn(async (ids: number[]) => ids.map((id) => workItems[id]).filter(Boolean)),
      createWorkItem:
        options.createWorkItem ??
        jest.fn(async (type: string) => ({ id: type === 'Epic' ? 501 : 502 })),
      linkParentChild: options.linkParentChild ?? jest.fn().mockResolvedValue(undefined),
    };
    const idempotency = { record: jest.fn().mockResolvedValue(undefined), lookupMany: jest.fn().mockResolvedValue(new Map()) };
    const ingestion = { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) };
    const service = new JobsService(prisma as any, mcpClient as any, idempotency as any, ingestion as any, 'redis://unused');
    return { service, prisma, mcpClient };
  }

  it('links every top-level item to the external parent when several are included', async () => {
    const idByTitle: Record<string, number> = { '1 Scope': 501, Mechanical_Requirements: 502, Mass: 503 };
    const createWorkItem = jest.fn(async (_type: string, fields: Record<string, string>) => ({ id: idByTitle[fields['System.Title']] }));
    const linkParentChild = jest.fn().mockResolvedValue(undefined);
    const { service } = makeConfirmService({
      diff: [
        { localId: 'e1', parentLocalId: null, type: 'Epic', title: '1 Scope', description: 's', action: 'create', existingAdoId: null, sourceHash: 'h1', customerId: null },
        { localId: 'e2', parentLocalId: null, type: 'Epic', title: 'Mechanical_Requirements', description: 'm', action: 'create', existingAdoId: null, sourceHash: 'h2', customerId: null },
        { localId: 'r1', parentLocalId: 'e2', type: 'Requirement', title: 'Mass', description: 'Mass shall < 5 kg', action: 'create', existingAdoId: null, sourceHash: 'h3', customerId: 'M-1' },
      ],
      createWorkItem,
      linkParentChild,
    });
    const res = await service.confirm('job-1');
    expect(res).toMatchObject({ status: 'succeeded', createdCount: 3 });
    expect(linkParentChild).toHaveBeenCalledWith(501, 4210, undefined);
    expect(linkParentChild).toHaveBeenCalledWith(502, 4210, undefined);
    expect(linkParentChild).toHaveBeenCalledWith(503, 502, undefined);
  });

  it('refuses a Feature parent when an Epic is among the top-level items, with nothing written', async () => {
    const createWorkItem = jest.fn();
    const { service } = makeConfirmService({
      diff: [
        { localId: 'e1', parentLocalId: null, type: 'Epic', title: '1 Scope', description: 's', action: 'create', existingAdoId: null, sourceHash: 'h1', customerId: null },
        { localId: 'f1', parentLocalId: null, type: 'Feature', title: 'Loose feature', description: 'f', action: 'create', existingAdoId: null, sourceHash: 'h2', customerId: null },
      ],
      workItemsById: {
        4210: { id: 4210, type: 'Feature', fields: { 'System.Title': 'A feature', 'System.AreaPath': 'Proj\\Tech', 'System.TeamProject': 'Proj' }, parentId: null },
      },
      createWorkItem,
    });
    await expect(service.confirm('job-1')).rejects.toThrow(/cannot be the parent/i);
    expect(createWorkItem).not.toHaveBeenCalled();
  });

  it('refuses when one of several reused top-level items already sits under another parent, naming it', async () => {
    const createWorkItem = jest.fn();
    const { service } = makeConfirmService({
      diff: [
        { localId: 'e1', parentLocalId: null, type: 'Epic', title: 'Kept', description: 'k', action: 'reuse', existingAdoId: 11, sourceHash: 'h1', customerId: null },
        { localId: 'e2', parentLocalId: null, type: 'Epic', title: 'Elsewhere', description: 'e', action: 'reuse', existingAdoId: 12, sourceHash: 'h2', customerId: null },
      ],
      workItemsById: {
        4210: { id: 4210, type: 'Epic', fields: { 'System.Title': '[SUBSYSTEM]', 'System.AreaPath': 'Proj\\Tech', 'System.TeamProject': 'Proj' }, parentId: null },
        11: { id: 11, type: 'Epic', fields: { 'System.Title': 'Kept' }, parentId: 4210 },
        12: { id: 12, type: 'Epic', fields: { 'System.Title': 'Elsewhere' }, parentId: 9999 },
      },
      createWorkItem,
    });
    await expect(service.confirm('job-1')).rejects.toThrow(/"Elsewhere" \(#12\) is already linked to parent #9999/);
    expect(createWorkItem).not.toHaveBeenCalled();
  });

  it('rejects confirm when the external parent is invalid or belongs to another project', async () => {
    const createWorkItem = jest.fn();
    const { service } = makeConfirmService({
      diff: [{ localId: 'e2', parentLocalId: null, type: 'Epic', title: 'Mechanical_Requirements', description: 'm', action: 'create', existingAdoId: null, sourceHash: 'h2', customerId: null }],
      workItemsById: {
        4210: { id: 4210, type: 'Requirement', fields: { 'System.Title': 'Leaf', 'System.AreaPath': 'Proj\\Tech', 'System.TeamProject': 'Proj' }, parentId: null },
      },
      createWorkItem,
    });
    await expect(service.confirm('job-1')).rejects.toThrow(/cannot be the parent/i);
    expect(createWorkItem).not.toHaveBeenCalled();
  });

  it('links single root to external parent and writes representable Requirement Type and Discipline values', async () => {
    const createWorkItem = jest.fn().mockResolvedValueOnce({ id: 501 }).mockResolvedValueOnce({ id: 502 });
    const linkParentChild = jest.fn().mockResolvedValue(undefined);
    const { service } = makeConfirmService({
      diff: [
        { localId: 'e2', parentLocalId: null, type: 'Epic', title: 'Mechanical_Requirements', description: 'm', action: 'create', existingAdoId: null, sourceHash: 'h2', customerId: null },
        { localId: 'r1', parentLocalId: 'e2', type: 'Requirement', title: 'Mass', description: 'Mass shall < 5 kg', action: 'create', existingAdoId: null, sourceHash: 'h3', customerId: 'M-1', requirementType: 'mechanical', discipline: 'mechanical' },
      ],
      createWorkItem,
      linkParentChild,
    });
    const res = await service.confirm('job-1');
    expect(res).toMatchObject({ status: 'succeeded', createdCount: 2 });
    expect(createWorkItem).toHaveBeenNthCalledWith(
      2,
      'Requirement',
      expect.objectContaining({
        'Microsoft.VSTS.CMMI.RequirementType': 'Mechanical',
        'Microsoft.VSTS.Common.Discipline': 'Mechanical',
      }),
      'Proj',
      undefined,
    );
    expect(linkParentChild).toHaveBeenCalledWith(501, 4210, undefined);
    expect(linkParentChild).toHaveBeenCalledWith(502, 501, undefined);
  });

  it('reconciles a lost-response root link without calling linkParentChild again, and stops on a conflicting parent', async () => {
    const linkParentChild = jest.fn().mockResolvedValue(undefined);
    // Lost-response: root #501 already has parentId 4210 in ADO even though mapping.linked is false.
    const { service: lostService, prisma: lostPrisma } = makeConfirmService({
      diff: [{ localId: 'e2', parentLocalId: null, type: 'Epic', title: 'Mechanical_Requirements', description: 'm', action: 'create', existingAdoId: null, sourceHash: 'h2', customerId: null }],
      mappings: [{ localId: 'e2', adoWorkItemId: 501, linked: false }],
      workItemsById: {
        4210: { id: 4210, type: 'Epic', fields: { 'System.Title': '[SUBSYSTEM]', 'System.AreaPath': 'Proj\\Tech', 'System.TeamProject': 'Proj' }, parentId: null },
        501: { id: 501, type: 'Epic', fields: { 'System.Title': 'Mechanical_Requirements', 'System.AreaPath': 'Proj\\Tech' }, parentId: 4210 },
      },
      linkParentChild,
    });
    const ok = await lostService.confirm('job-1');
    expect(ok).toMatchObject({ status: 'succeeded', createdCount: 0 });
    expect(linkParentChild).not.toHaveBeenCalled();
    expect(lostPrisma.createdItemMapping.update).toHaveBeenCalledWith({
      where: { jobId_localId: { jobId: 'job-1', localId: 'e2' } },
      data: { linked: true },
    });

    // Conflict: root #501 already has parentId 9999 instead of 4210.
    const { service: conflictService } = makeConfirmService({
      diff: [{ localId: 'e2', parentLocalId: null, type: 'Epic', title: 'Mechanical_Requirements', description: 'm', action: 'create', existingAdoId: null, sourceHash: 'h2', customerId: null }],
      mappings: [{ localId: 'e2', adoWorkItemId: 501, linked: false }],
      workItemsById: {
        4210: { id: 4210, type: 'Epic', fields: { 'System.Title': '[SUBSYSTEM]', 'System.AreaPath': 'Proj\\Tech', 'System.TeamProject': 'Proj' }, parentId: null },
        501: { id: 501, type: 'Epic', fields: { 'System.Title': 'Mechanical_Requirements', 'System.AreaPath': 'Proj\\Tech' }, parentId: 9999 },
      },
      linkParentChild,
    });
    await expect(conflictService.confirm('job-1')).rejects.toThrow(/already linked to a different parent \(#9999\)/i);
    expect(linkParentChild).not.toHaveBeenCalled();
  });

  it('validateCreatedTree verifies the external parent link on read-back', async () => {
    const { service } = makeConfirmService({
      diff: [{ localId: 'e2', parentLocalId: null, type: 'Epic', title: 'Mechanical_Requirements', description: 'm', action: 'create', existingAdoId: null, sourceHash: 'h2', customerId: null }],
      mappings: [{ localId: 'e2', adoWorkItemId: 501, linked: true }],
      workItemsById: {
        4210: { id: 4210, type: 'Epic', fields: { 'System.Title': '[SUBSYSTEM]' }, parentId: null },
        501: { id: 501, type: 'Epic', fields: { 'System.Title': 'Mechanical_Requirements', 'System.Description': '<p>m</p>' }, parentId: 999 },
      },
    });
    const validation = await service.validateCreatedTree('job-1');
    expect(validation?.valid).toBe(false);
    expect(validation?.mismatches).toContainEqual(
      expect.objectContaining({ localId: 'e2', adoWorkItemId: 501, field: 'parentId', expected: '4210', actual: '999' }),
    );
  });
});

// Plan S3/S4: Retry runs the same job again as a new attempt, from its kept file.
describe('JobsService.retry', () => {
  afterEach(() => jest.restoreAllMocks());
  const failedRow = { id: 'job-1', status: 'failed', attempt: 1, areaPath: 'P\\A', adoProject: 'P', parentWorkItemId: null, userId: 'u', dedupScope: 'area_path', mode: 'baseline', originalFilename: 'd.docx', requestedModel: 'm', documentOverview: null, fileRulebook: null, fileRulebookHash: null };
  const harness = (row = failedRow, written = 0) => {
    const prisma = {
      job: {
        findUnique: jest.fn().mockResolvedValue(row),
        findUniqueOrThrow: jest.fn().mockResolvedValue({ ...row, status: 'pending', attempt: row.attempt + 1 }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      createdItemMapping: { count: jest.fn().mockResolvedValue(written) },
      jobSourceFile: { findUnique: jest.fn().mockResolvedValue({ jobId: 'job-1', bytes: Buffer.from('f') }) },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(prisma as any, {} as any, { record: jest.fn() } as any, {} as any, 'redis://unused');
    return { prisma, service };
  };

  it('a failed job becomes attempt 2 of the same job, its old queue entry removed, queued again from the kept file', async () => {
    const remove = jest.fn().mockResolvedValue(undefined);
    jest.spyOn(Queue.prototype, 'getJob').mockResolvedValue({ getState: jest.fn().mockResolvedValue('failed'), remove } as any);
    const queueAdd = jest.spyOn(Queue.prototype, 'add').mockResolvedValue(undefined as any);
    queueAdd.mockClear(); // a spy left by an earlier describe keeps its calls
    const { prisma, service } = harness();

    await expect(service.retry('job-1', 'faster-model')).resolves.toEqual({ jobId: 'job-1', attempt: 2 });

    expect(remove).toHaveBeenCalled();
    expect(prisma.job.updateMany.mock.calls[0][0]).toEqual({
      where: { id: 'job-1', status: 'failed', attempt: 1 },
      data: expect.objectContaining({ status: 'pending', attempt: { increment: 1 }, enqueuedAt: null, failureClass: null, requestedModel: 'faster-model' }),
    });
    expect(queueAdd.mock.calls[0][1]).toMatchObject({ id: 'job-1', attempt: 2, fileBufferBase64: Buffer.from('f').toString('base64') });
    expect(queueAdd.mock.calls[0][2]).toEqual({ jobId: 'job-1' });
  });

  it('refuses a job that already wrote items, one still running, and one whose file is gone', async () => {
    jest.spyOn(Queue.prototype, 'getJob').mockResolvedValue(undefined as any);
    await expect(harness(failedRow, 2).service.retry('job-1')).rejects.toMatchObject({ status: 409 });
    await expect(harness({ ...failedRow, status: 'running' }).service.retry('job-1')).rejects.toMatchObject({ status: 409 });
    const gone = harness();
    gone.prisma.jobSourceFile.findUnique.mockResolvedValue(null);
    await expect(gone.service.retry('job-1')).rejects.toMatchObject({ status: 404, response: expect.objectContaining({ code: 'source_not_kept' }) });
  });

  it('refuses while the previous run is still stopping', async () => {
    jest.spyOn(Queue.prototype, 'getJob').mockResolvedValue({ getState: jest.fn().mockResolvedValue('active') } as any);
    await expect(harness().service.retry('job-1')).rejects.toMatchObject({ status: 409, response: expect.objectContaining({ code: 'still_stopping' }) });
  });
});

// Plan S6: where the items land changes without reading the file again, and a write approved before the change is refused (S2).
describe('JobsService.changeDestination', () => {
  afterEach(() => jest.restoreAllMocks());
  const row = { id: 'job-1', status: 'diff_ready', attempt: 1, areaPath: 'P\\A', adoProject: 'P', parentWorkItemId: null, destinationVersion: 2 };
  const harness = (job: Record<string, unknown> = row, levelDone = 0) => {
    const prisma = {
      job: { findUnique: jest.fn().mockResolvedValue(job), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      jobPhase: { count: jest.fn().mockResolvedValue(levelDone) },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
    };
    return { prisma, service: new JobsService(prisma as any, {} as any, { record: jest.fn() } as any, {} as any, 'redis://unused') };
  };

  it('in review, a new parent keeps the decisions and bumps both versions, so an earlier approval no longer writes', async () => {
    const { prisma, service } = harness();
    await expect(service.changeDestination('job-1', { parentWorkItemId: 4210, expectedVersion: 2 })).resolves.toEqual({ destinationVersion: 3, attempt: 1, restarted: false });
    expect(prisma.job.updateMany.mock.calls[0][0]).toEqual({
      where: { id: 'job-1', destinationVersion: 2, status: 'diff_ready' },
      data: { parentWorkItemId: 4210, destinationVersion: { increment: 1 }, diffVersion: { increment: 1 } },
    });
    expect(prisma.auditEntry.create.mock.calls[0][0].data.message).toBe('Destination changed: parent none -> 4210');
  });

  it('refuses an area path change in review, after the duplicate check started, across projects, and from a stale version', async () => {
    await expect(harness().service.changeDestination('job-1', { areaPath: 'P\\B', expectedVersion: 2 })).rejects.toMatchObject({ response: expect.objectContaining({ code: 'area_path_in_review' }) });
    await expect(harness({ ...row, status: 'running' }, 1).service.changeDestination('job-1', { areaPath: 'P\\B', expectedVersion: 2 })).rejects.toMatchObject({ response: expect.objectContaining({ code: 'area_path_too_late' }) });
    await expect(harness({ ...row, status: 'running' }).service.changeDestination('job-1', { areaPath: 'Q\\B', expectedVersion: 2 })).rejects.toMatchObject({ response: expect.objectContaining({ code: 'project_fixed' }) });
    await expect(harness().service.changeDestination('job-1', { parentWorkItemId: 1, expectedVersion: 1 })).rejects.toMatchObject({ status: 409, response: expect.objectContaining({ code: 'destination_changed' }) });
    await expect(harness({ ...row, status: 'writing' }).service.changeDestination('job-1', { parentWorkItemId: 1, expectedVersion: 2 })).rejects.toMatchObject({ response: expect.objectContaining({ code: 'destination_locked' }) });
  });

  it('while it runs, a same-engine area path change is kept for the duplicate check; another engine restarts it as a new attempt', async () => {
    const same = harness({ ...row, status: 'running' });
    await expect(same.service.changeDestination('job-1', { areaPath: 'P\\B', expectedVersion: 2 })).resolves.toEqual({ destinationVersion: 3, attempt: 1, restarted: false });
    expect(same.prisma.job.updateMany.mock.calls[0][0].data).toEqual({ areaPath: 'P\\B', destinationVersion: { increment: 1 } });

    // P0 2026-12-14: "the duplicate check has not started" is part of the write itself.
    expect(same.prisma.job.updateMany.mock.calls[0][0].where).toEqual({ id: 'job-1', destinationVersion: 2, status: 'running', phases: { none: { phase: 'level', attempt: 1 } } });

    jest.spyOn(Queue.prototype, 'getJob').mockResolvedValue(undefined as any);
    const other = harness({ ...row, status: 'running' });
    await expect(other.service.changeDestination('job-1', { areaPath: 'P\\B', expectedVersion: 2, restart: true })).resolves.toEqual({ destinationVersion: 3, attempt: 2, restarted: true });
    expect(other.prisma.job.updateMany.mock.calls[0][0].data).toEqual({ areaPath: 'P\\B', destinationVersion: { increment: 1 }, status: 'pending', attempt: { increment: 1 }, enqueuedAt: null });

    // The other engine: the stored decision flips with the restart, so the steps shown while it waits are the new engine's.
    const stored = harness({ ...row, status: 'running', readsStructure: true });
    await stored.service.changeDestination('job-1', { areaPath: 'P\\B', expectedVersion: 2, restart: true });
    expect(stored.prisma.job.updateMany.mock.calls[0][0].data).toMatchObject({ status: 'pending', readsStructure: false });
  });

  it('P0 race: the duplicate check starting between the check and the write refuses the change as too late, never lands it', async () => {
    const { prisma, service } = harness({ ...row, status: 'running' });
    prisma.jobPhase.count.mockResolvedValueOnce(0).mockResolvedValueOnce(1); // not started at the check; started by the write
    prisma.job.updateMany.mockResolvedValue({ count: 0 }); // the write's own condition saw the phase
    await expect(service.changeDestination('job-1', { areaPath: 'P\\B', expectedVersion: 2 })).rejects.toMatchObject({ response: expect.objectContaining({ code: 'area_path_too_late' }) });
    expect(prisma.auditEntry.create).not.toHaveBeenCalled();
  });
});


// Plan S4: the job row says which phase has started and not finished, so a reopened page shows it before the event stream replays.
describe('JobsService.getById phases (plan S4)', () => {
  it('splits finished phases from the one running, for the current attempt', async () => {
    const service = new JobsService({} as any, {} as any, { record: jest.fn() } as any, {} as any, 'redis://unused');
    const findMany = jest.fn().mockResolvedValue([{ phase: 'parse', status: 'done' }, { phase: 'structure', status: 'running' }]);
    (service as any).prisma = { jobPhase: { findMany } };
    await expect((service as any).phasesOf('job-1', 2)).resolves.toEqual({ phasesDone: ['parse'], phaseRunning: 'structure' });
    expect(findMany.mock.calls[0][0].where).toEqual({ jobId: 'job-1', attempt: 2 });
  });
});

describe('JobsService business impact (owner decisions 2026-12-15)', () => {
  const JUSTIFICATION = 'Microsoft.VSTS.CMMI.Justification';
  const chosen = { referenceName: JUSTIFICATION, name: 'Justification', framing: 'justification' };
  const create = (localId: string, extra: object = {}) => ({
    localId, parentLocalId: null, type: 'Requirement', title: localId, description: 'd', action: 'create',
    existingAdoId: null, sourceHash: `h-${localId}`, customerId: null, ...extra,
  });
  const drafted = (localId: string, extra: object = {}) => create(localId, { impact: { text: 'Lets the operator isolate the channel.' }, ...extra });

  const patchService = (diff: object[]) => {
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const prisma = {
      job: { updateMany, findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', diffVersion: 3, dryRunDiff: diff }) },
      createdItemMapping: { findUnique: jest.fn().mockResolvedValue(null) },
    };
    return { service: new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused'), updateMany };
  };

  it('accepts and withdraws a drafted impact', async () => {
    const { service } = patchService([drafted('n0')]);
    const accepted = await service.setImpact('job-1', 'n0', { accepted: true });
    expect(accepted[0]).toMatchObject({ impactAccepted: true, impact: { text: 'Lets the operator isolate the channel.' } });
    expect(accepted[0].impact?.edited).toBeUndefined();
  });

  it('marks an edit as edited, keeps it AI-drafted in origin, and an empty text removes the draft', async () => {
    const { service } = patchService([drafted('n0', { impactAccepted: true })]);
    const edited = await service.setImpact('job-1', 'n0', { text: '  Keeps the bus up.  ' });
    expect(edited[0]).toMatchObject({ impact: { text: 'Keeps the bus up.', edited: true }, impactAccepted: true });
    const removed = await patchService([drafted('n0', { impactAccepted: true })]).service.setImpact('job-1', 'n0', { text: '' });
    expect(removed[0]).toMatchObject({ impact: null, impactAccepted: false });
  });

  it('refuses an entry without an impact, a reuse entry, and an over-long text', async () => {
    await expect(patchService([create('n0')]).service.setImpact('job-1', 'n0', { accepted: true })).rejects.toThrow(BadRequestException);
    await expect(patchService([drafted('n0', { action: 'reuse' })]).service.setImpact('job-1', 'n0', { accepted: true })).rejects.toThrow(BadRequestException);
    await expect(patchService([drafted('n0')]).service.setImpact('job-1', 'n0', { text: 'x'.repeat(4001) })).rejects.toThrow(/at most 4000/);
  });

  const confirmService = (entries: object[], targetProfile: unknown, requirementFields: string[]) => {
    const createWorkItem = jest.fn().mockImplementation(async () => ({ id: 400 + createWorkItem.mock.calls.length }));
    const update = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project', targetProfile, dryRunDiff: entries,
        }),
        update,
      },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const discoverFieldsDetailed = jest.fn().mockResolvedValue(requirementFields.map((referenceName) => ({ referenceName, allowedValues: [], alwaysRequired: false })));
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild: jest.fn(), discoverFieldsDetailed, discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
    );
    return { service, createWorkItem, update };
  };

  it('writes an accepted impact to the field Start chose, as escaped HTML, and never into the description', async () => {
    const { service, createWorkItem } = confirmService(
      [drafted('n0', { impactAccepted: true, impact: { text: 'Keeps <the> bus up.', edited: true } }), drafted('n1')],
      { businessImpact: { options: [chosen], chosen } },
      ['System.Title', JUSTIFICATION],
    );
    await service.confirm('job-1');
    const [first, second] = createWorkItem.mock.calls.map((c) => c[1]);
    expect(first[JUSTIFICATION]).toBe('<p>Keeps &lt;the&gt; bus up.</p>');
    expect(first['System.Description']).not.toContain('bus up');
    expect(second).not.toHaveProperty(JUSTIFICATION); // drafted but not accepted: not written
  });

  it('writes nothing to the field, and warns once, when the type no longer has it', async () => {
    const { service, createWorkItem, update } = confirmService(
      [drafted('n0', { impactAccepted: true }), drafted('n1', { impactAccepted: true })],
      { businessImpact: { options: [chosen], chosen } },
      ['System.Title'],
    );
    await service.confirm('job-1');
    expect(createWorkItem.mock.calls.every((c) => !(JUSTIFICATION in c[1]))).toBe(true);
    const warnings = update.mock.calls.map((c) => c[0].data?.warnings).find(Boolean) as { kind: string; nodeIds: string[] }[];
    const missing = warnings.filter((w) => w.kind === 'business_impact_field_missing');
    expect(missing).toHaveLength(1);
    expect(missing[0].nodeIds).toEqual(['n0', 'n1']);
  });

  it('a job without a stored choice writes no impact field', async () => {
    const { service, createWorkItem } = confirmService([drafted('n0', { impactAccepted: true })], null, ['System.Title', JUSTIFICATION]);
    await service.confirm('job-1');
    expect(createWorkItem.mock.calls[0][1]).not.toHaveProperty(JUSTIFICATION);
  });
});

describe('queuePayloadOf: the business-impact framing', () => {
  const base = {
    id: 'job-1', attempt: 1, areaPath: 'P\\A', adoProject: 'P', parentWorkItemId: null, userId: 'u', dedupScope: 'area_path', mode: 'survey',
    originalFilename: 'f.docx', requestedModel: null, documentOverview: null, fileRulebook: null, fileRulebookHash: null,
  } as any;
  const chosen = { referenceName: 'Microsoft.VSTS.CMMI.Justification', name: 'Justification', framing: 'justification' };

  it('carries the framing Start stored, SURVEY only', () => {
    expect(queuePayloadOf({ ...base, targetProfile: { businessImpact: { chosen } } }, Buffer.from('x')).impactFraming).toBe('justification');
    expect(queuePayloadOf({ ...base, mode: 'baseline', targetProfile: { businessImpact: { chosen } } }, Buffer.from('x'))).not.toHaveProperty('impactFraming');
    expect(queuePayloadOf({ ...base, targetProfile: null }, Buffer.from('x'))).not.toHaveProperty('impactFraming');
  });
});

// Grading by KB conditions (plan step 4, 2026-12-16): a check-graded item's overall is the average of its graded categories, null when no
// category is graded; its failed categories travel with it. None of it is written to Azure DevOps (owner decision 2026-12-17).
describe('JobsService: check-graded items (KB conditions)', () => {
  const traceRows = [
    { category: 'Traceable?', kind: 'judgment', question: 'Refers to its source?', codeId: null, verdict: 'pass', evidence: 'SYS-1', conditionId: 'c1', condition: 'has an id', source: 'Traceability.pptx' },
    { category: 'Traceable?', kind: 'judgment', question: 'Unique?', codeId: null, verdict: 'pass', evidence: 'x', conditionId: 'c2', condition: 'is unique', source: 'Traceability.pptx' },
    { category: 'Traceable?', kind: 'judgment', question: 'Source?', codeId: null, verdict: 'fail', evidence: '', conditionId: 'c3', condition: 'refers to its source', source: 'Traceability.pptx' },
  ];
  const entry = {
    localId: 'n0', parentLocalId: null, type: 'Requirement', title: 'T', description: 'D', action: 'create', existingAdoId: null,
    sourceHash: 'h0', customerId: null, sourceRef: null, tags: [],
  };

  function diffJob(dryRunDiff: Record<string, unknown>[]) {
    return {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', state: 'Proposed', userId: 'user-1', model: 'm', diffVersion: 0, areaPath: 'Project\\Area1', adoProject: 'Project', dryRunDiff }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      createdItemMapping: { findUnique: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
      auditEntry: { create: jest.fn().mockResolvedValue(undefined) },
    };
  }

  it('a rescore that grades no category (null score, check results present) is stored, not refused, with its failed categories', async () => {
    const prisma = diffJob([{ ...entry, qualityScore: 67, qualityCategoryScores: { 'Traceable?': 67 }, qualityStale: true }]);
    const pending = [{ ...traceRows[0], verdict: 'not_applicable' }];
    const scoreItem = jest.fn().mockResolvedValue({
      qualityScore: null, qualityIssues: [], qualityCategoryScores: {}, qualityCategoryStatus: { 'Traceable?': 'not_applicable' },
      qualityChecks: pending, qualityFailedCategories: [], qualityConfidence: 'high',
    });
    const service = new JobsService(prisma as any, {} as any, {} as any, { scoreItem } as any, 'redis://unused');
    const result = await service.rescoreDiffEntry('job-1', 'n0');
    expect(result[0].qualityScore).toBeNull();
    expect(result[0].qualityChecks).toEqual(pending);
    expect(result[0].qualityFailedCategories).toEqual([]);
    expect(result[0].qualityStale).toBe(false);
  });

  it('a rescore stores the fresh failed categories with the average', async () => {
    const prisma = diffJob([{ ...entry, qualityScore: 100, qualityCategoryScores: { 'Traceable?': 100 }, qualityFailedCategories: [], qualityStale: true }]);
    const scoreItem = jest.fn().mockResolvedValue({
      qualityScore: 67, qualityIssues: [], qualityCategoryScores: { 'Traceable?': 67 }, qualityChecks: traceRows, qualityFailedCategories: ['Traceable?'],
    });
    const service = new JobsService(prisma as any, {} as any, {} as any, { scoreItem } as any, 'redis://unused');
    const result = await service.rescoreDiffEntry('job-1', 'n0');
    expect(result[0].qualityScore).toBe(67);
    expect(result[0].qualityFailedCategories).toEqual(['Traceable?']);
  });

  it('a description edit marks a check-graded item stale even when it has no overall number', async () => {
    const prisma = diffJob([{ ...entry, qualityScore: null, qualityChecks: [{ ...traceRows[0], verdict: 'not_applicable' }] }]);
    const service = new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');
    const result = await service.editDiffEntry('job-1', 'n0', { description: 'New desc' });
    expect(result[0].qualityStale).toBe(true);
  });

  function confirmService(dryRunDiff: Record<string, unknown>[], rejectHistory = false) {
    let nextId = 100;
    const createWorkItem = jest.fn(async (_type: string, fields: Record<string, string>) => {
      if (rejectHistory && 'System.History' in fields) throw new Error('TF401320: Rule Error for field History. Error code: InvalidNotEmpty, ReadOnly');
      return { id: nextId++ };
    });
    const prisma = diffJob(dryRunDiff);
    const service = new JobsService(
      prisma as any,
      { createWorkItem, linkParentChild: jest.fn(), discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
    );
    return { service, prisma, createWorkItem };
  }
  const failing = { qualityScore: 67, qualityCategoryScores: { 'Traceable?': 67 }, qualityChecks: traceRows, qualityFailedCategories: ['Traceable?'] };

  it('writes nothing of the grading to Azure DevOps: the Discussion holds only the reviewer\'s "To be discussed" entries, and no other field changes for it', async () => {
    const { service, createWorkItem } = confirmService([{ ...entry, ...failing, discussion: [{ id: 'a', proposedTitle: 'PT', proposedDescription: 'PD' }] }]);
    await service.confirm('job-1');
    const fields = createWorkItem.mock.calls[0][1] as Record<string, string>;
    expect(fields['System.History']).toContain('To be discussed');
    expect(fields['System.History']).not.toContain('req2ado review');
    expect(fields['System.Description']).toBe(written('D'));
    expect(fields['System.Tags']).toBeUndefined();
  });

  it('writes no Discussion at all for a graded item with nothing parked', async () => {
    const { service, createWorkItem } = confirmService([{ ...entry, ...failing }]);
    await service.confirm('job-1');
    expect('System.History' in (createWorkItem.mock.calls[0][1] as Record<string, string>)).toBe(false);
  });
});

describe('JobsService customer link choice', () => {
  const cand = (adoId: number) => ({ adoId, type: 'Requirement', title: `T${adoId}`, areaPath: 'Customer\\Shapes', parentId: null, customerId: 'X-ABC-124' });
  const pendingLink = { sourceLocalId: 'n1', referenceName: 'Microsoft.VSTS.Common.Affects-Forward', displayName: 'Affects', targetKind: 'crossJob', targetCustomerId: 'X-ABC-124', origin: 'customer_code', resolutionStatus: 'needs_choice', candidates: [cand(500), cand(731)] };
  const entry = { localId: 'n1', parentLocalId: null, type: 'Requirement', title: 'Pins', description: 'd', action: 'create', existingAdoId: null, sourceHash: 'h1', customerId: null, traceLinks: [pendingLink] };
  const build = (entries: Record<string, unknown>[]) => {
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const prisma = {
      createdItemMapping: { findUnique: jest.fn().mockResolvedValue(null) },
      job: { updateMany, findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', diffVersion: 0, dryRunDiff: entries }) },
    };
    return { service: new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused'), updateMany };
  };

  it('turns the choice into one resolved link per chosen item, on the item it belongs to', async () => {
    const { service } = build([entry]);
    const result = await service.chooseCustomerLink('job-1', 'n1', 'X-ABC-124', [500, 731]);
    expect(result[0].traceLinks?.map((l) => [l.resolutionStatus, l.resolvedAdoId])).toEqual([['resolved', 500], ['resolved', 731]]);
  });

  it('records "do not link" as skipped', async () => {
    const { service } = build([entry]);
    const result = await service.chooseCustomerLink('job-1', 'n1', 'X-ABC-124', []);
    expect(result[0].traceLinks?.map((l) => l.resolutionStatus)).toEqual(['skipped']);
  });

  it('refuses an item that is not a candidate, an unknown item, and a code with nothing to choose, changing nothing', async () => {
    const { service, updateMany } = build([entry]);
    await expect(service.chooseCustomerLink('job-1', 'n1', 'X-ABC-124', [999])).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.chooseCustomerLink('job-1', 'n1', 'Q-NONE-1', [])).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.chooseCustomerLink('job-1', 'nope', 'X-ABC-124', [500])).rejects.toBeInstanceOf(NotFoundException);
    expect(updateMany).not.toHaveBeenCalled();
  });
});


describe('JobsService customer ID fill (opt-in, existing items only)', () => {
  const existing = { localId: 'n1', parentLocalId: null, type: 'Requirement', title: 'Envelope', description: 'd', action: 'dedup_skip', existingAdoId: 612, sourceHash: 'h1', customerId: '004.2-02', customerIdField: 'Custom.CustomerId', traceLinks: [] };
  const build = (entries: Record<string, unknown>[]) => {
    const prisma = {
      createdItemMapping: { findUnique: jest.fn().mockResolvedValue(null) },
      job: { updateMany: jest.fn().mockResolvedValue({ count: 1 }), findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', diffVersion: 0, dryRunDiff: entries }) },
    };
    return new JobsService(prisma as any, {} as any, {} as any, {} as any, 'redis://unused');
  };

  it('records the value the reviewer chose, and takes it back with null', async () => {
    const result = await build([existing]).setCustomerIdFill('job-1', 'n1', '  004.2-02 ');
    expect(result[0].customerIdFill).toEqual({ value: '004.2-02' });
    const cleared = await build([{ ...existing, customerIdFill: { value: 'x' } }]).setCustomerIdFill('job-1', 'n1', null);
    expect(cleared[0].customerIdFill).toBeUndefined();
  });

  it('refuses an item this job creates, an unknown item, an empty or long value, and a project with no Customer ID field', async () => {
    await expect(build([{ ...existing, action: 'create', existingAdoId: null }]).setCustomerIdFill('job-1', 'n1', 'x')).rejects.toBeInstanceOf(BadRequestException);
    await expect(build([existing]).setCustomerIdFill('job-1', 'nope', 'x')).rejects.toBeInstanceOf(NotFoundException);
    await expect(build([existing]).setCustomerIdFill('job-1', 'n1', '   ')).rejects.toBeInstanceOf(BadRequestException);
    await expect(build([existing]).setCustomerIdFill('job-1', 'n1', 'x'.repeat(256))).rejects.toBeInstanceOf(BadRequestException);
    const { customerIdField: _field, ...noField } = existing;
    await expect(build([noField]).setCustomerIdFill('job-1', 'n1', 'x')).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('JobsService.confirm — filling an existing item\'s empty Customer ID', () => {
  const run = async (entries: Record<string, unknown>[], setFieldIfEmpty: jest.Mock) => {
    const auditCreate = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({ id: 'job-1', status: 'diff_ready', state: 'Proposed', areaPath: 'Project\\Area1', adoProject: 'Project', dryRunDiff: entries }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      auditEntry: { create: auditCreate },
      createdItemMapping: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn().mockResolvedValue(undefined), update: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new JobsService(
      prisma as any,
      { createWorkItem: jest.fn().mockResolvedValueOnce({ id: 100 }), linkParentChild: jest.fn(), linkWorkItems: jest.fn(), setFieldIfEmpty, discoverWorkItemTypeCategories: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }) } as any,
      { record: jest.fn() } as any,
      { upsertDedupEntriesBatch: jest.fn().mockResolvedValue(undefined) } as any,
      'redis://unused',
    );
    await service.confirm('job-1');
    return auditCreate;
  };
  const feature = { localId: 'n0', parentLocalId: null, type: 'Requirement', title: 'New', description: 'd0', action: 'create', existingAdoId: null, sourceHash: 'h0', customerId: null };
  const existing = (over: Record<string, unknown> = {}) => ({ localId: 'n1', parentLocalId: null, type: 'Requirement', title: 'Envelope', description: 'd1', action: 'dedup_skip', skipApproved: true, existingAdoId: 612, sourceHash: 'h1', customerId: '004.2-02', customerIdField: 'Custom.CustomerId', customerIdFill: { value: '004.2-02' }, ...over });

  it('fills the field the reviewer opted in for, once the items are written', async () => {
    const setFieldIfEmpty = jest.fn().mockResolvedValue('filled');
    await run([feature, existing()], setFieldIfEmpty);
    expect(setFieldIfEmpty).toHaveBeenCalledWith(612, 'Custom.CustomerId', '004.2-02', undefined);
  });

  it('does nothing for an item left out, or one the reviewer did not opt in for', async () => {
    const setFieldIfEmpty = jest.fn();
    await run([feature, existing({ excluded: true })], setFieldIfEmpty);
    await run([feature, existing({ customerIdFill: undefined })], setFieldIfEmpty);
    expect(setFieldIfEmpty).not.toHaveBeenCalled();
  });

  it('says in the audit when the field already had a value, and never fails the write over it', async () => {
    const audit = await run([feature, existing()], jest.fn().mockResolvedValue('already_set'));
    expect(JSON.stringify(audit.mock.calls)).toMatch(/#612.*already had a value/);
    const failing = await run([feature, existing()], jest.fn().mockRejectedValue(new Error('ADO down')));
    expect(JSON.stringify(failing.mock.calls)).toMatch(/#612.*could not be filled/);
  });
});

// The "With AI review" suggestion passes (owner, 2026-12-23: Retry enhancement for them too): the answer becomes the item's pending
// suggestion (the same slot the run fills), never its title or description.
describe('JobsService.retryEnhancement (summary_suggestions, wording_suggestions)', () => {
  const node = (localId: string, type: string, parentLocalId: string | null, extra: object = {}) => ({
    localId, parentLocalId, type, title: `title ${localId}`, description: `desc ${localId}`,
    action: 'create', existingAdoId: null, sourceHash: `h-${localId}`, customerId: null, tags: [], ...extra,
  });
  const warn = (pass: string, nodeIds: string[]) => ({ kind: 'enhancement_call_failed', severity: 'pipeline_issue', nodeIds, detail: { pass }, raw: 'old raw' });
  const tree = (extra: Record<string, object> = {}) => [
    node('f', 'Feature', null, { description: '', ...extra.f }),
    node('r1', 'Requirement', 'f', { description: 'The unit shall stop.\n\nTrace: §4.1', ...extra.r1 }),
  ];
  const makeService = (diff: object[], warnings: object[], enhanceItems: jest.Mock) => {
    const job = { id: 'job-1', status: 'diff_ready', diffVersion: 3, userId: 'u1', model: 'm1', dryRunDiff: diff, warnings };
    const prisma = { job: { updateMany: jest.fn().mockResolvedValue({ count: 1 }), findUnique: jest.fn().mockResolvedValue(job) }, createdItemMapping: { findMany: jest.fn().mockResolvedValue([]) } };
    return new JobsService(prisma as any, {} as any, {} as any, { enhanceItems } as any, 'redis://unused');
  };

  it('summary: sends the node title with its requirements first paragraphs, and offers the answer as a pending suggestion', async () => {
    const enhanceItems = jest.fn().mockResolvedValue({ results: { f: { descriptionSuggestion: 'Stops the unit.' } }, omitted: [] });
    const service = makeService(tree(), [warn('summary_suggestions', ['f'])], enhanceItems);
    const result = await service.retryEnhancement('job-1', { kind: 'enhancement_call_failed', pass: 'summary_suggestions', localIds: ['f'] });
    const [pass, items] = enhanceItems.mock.calls[0];
    expect(pass).toBe('summary_suggestions');
    expect(items[0]).toEqual(expect.objectContaining({ id: 'f', text: 'title f', type: 'Feature', requirement_titles: ['title r1'], requirement_descriptions: ['The unit shall stop.'] }));
    const f = result.dryRunDiff.find((e) => e.localId === 'f')!;
    expect(f.description).toBe('');
    expect(f.title).toBe('title f');
    expect(f.suggestion).toEqual(expect.objectContaining({ id: 'ai-review-f', proposedTitle: null, proposedDescription: 'Stops the unit.', decision: 'pending', origin: 'ai_review' }));
    expect(result.enhanced).toEqual(['f']);
    expect(result.warnings).toEqual([]);
  });

  it('wording: sends the statement (first paragraph) and keeps the trace after the rewrite in the suggestion', async () => {
    const enhanceItems = jest.fn().mockResolvedValue({ results: { r1: { descriptionSuggestion: 'The unit shall stop at once.' } }, omitted: [] });
    const service = makeService(tree(), [warn('wording_suggestions', ['r1'])], enhanceItems);
    const result = await service.retryEnhancement('job-1', { kind: 'enhancement_call_failed', pass: 'wording_suggestions', localIds: ['r1'] });
    expect(enhanceItems.mock.calls[0][1][0]).toEqual(expect.objectContaining({ id: 'r1', text: 'The unit shall stop.', context: 'title f' }));
    const r1 = result.dryRunDiff.find((e) => e.localId === 'r1')!;
    expect(r1.description).toBe('The unit shall stop.\n\nTrace: §4.1');
    expect(r1.suggestion?.proposedDescription).toBe('The unit shall stop at once.\n\nTrace: §4.1');
  });

  it('never overwrites a suggestion the reviewer has not decided yet, and leaves that item on the warning', async () => {
    const pending = { id: 's-1', proposedTitle: null, proposedDescription: 'from the assistant', decision: 'pending', createdAt: 'x' };
    const enhanceItems = jest.fn().mockResolvedValue({ results: { r1: { descriptionSuggestion: 'The unit shall stop at once.' } }, omitted: [] });
    const service = makeService(tree({ r1: { suggestion: pending } }), [warn('wording_suggestions', ['r1'])], enhanceItems);
    const result = await service.retryEnhancement('job-1', { kind: 'enhancement_call_failed', pass: 'wording_suggestions', localIds: ['r1'] });
    expect(result.dryRunDiff.find((e) => e.localId === 'r1')!.suggestion).toEqual(pending);
    expect(result.enhanced).toEqual([]);
    expect(result.warnings).toHaveLength(1);
  });

  it('summary: skips a node that already has a description or nothing underneath (the run offers none there either)', async () => {
    const enhanceItems = jest.fn();
    const service = makeService([node('f', 'Feature', null, { description: 'Has text' }), node('g', 'Feature', null, { description: '' })], [warn('summary_suggestions', ['f', 'g'])], enhanceItems);
    const result = await service.retryEnhancement('job-1', { kind: 'enhancement_call_failed', pass: 'summary_suggestions', localIds: ['f', 'g'] });
    expect(enhanceItems).not.toHaveBeenCalled();
    expect(result.skipped).toEqual(['f', 'g']);
  });
});
