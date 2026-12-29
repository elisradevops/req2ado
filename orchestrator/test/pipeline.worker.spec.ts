import { StructureReadingError } from '../src/modules/pipeline/ingestion-http.client';
import crypto from 'node:crypto';
import { Prisma } from '@prisma/client';
import { runPipelineJob, DEDUP_INDEX_VERSION } from '../src/modules/pipeline/pipeline.worker';

import { JobResultCache } from '../src/modules/pipeline/result-cache';

describe('runPipelineJob', () => {
  const fakeIngestionClient = { ingest: jest.fn(), level: jest.fn(), checkDuplicate: jest.fn(), deleteDedupEntry: jest.fn(), cacheScope: jest.fn() };
  const fakeDryRunService = { diff: jest.fn() };
  const fakeIdempotencyService = { lookup: jest.fn(), record: jest.fn(), deleteByAdoWorkItemId: jest.fn() };
  const fakePrisma = {
    // findUnique backs assertNotCancelled's cooperative-cancellation
    // checkpoints -- defaults to 'running' (never cancelled) so every
    // existing test's happy/failure path is unaffected; the dedicated
    // cancellation describe block below overrides this per-test.
    // updateMany backs the final catch-all's cancellation-safe failure
    // write (SWEEP.md section 8a) -- defaults to "the row was not
    // cancelled" (count: 1) so every existing test's generic-failure path
    // is unaffected; the dedicated cancellation describe block below
    // overrides this to simulate a concurrent cancel().
    job: { update: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 1 }), findUnique: jest.fn().mockResolvedValue({ status: 'running' }) },
    auditEntry: { create: jest.fn() },
    dedupSkipAudit: { createMany: jest.fn() },
    dedupDecisionLog: { createMany: jest.fn().mockResolvedValue({ count: 0 }) },
    jobFigureFile: { deleteMany: jest.fn() },
    // Defaults to "recently backfilled" (findUnique resolves a fresh
    // lastBackfilledAt) so maybeBackfillAreaPath is a no-op for every
    // existing test's happy/failure path -- the dedicated area-path
    // backfill describe block below overrides this per-test.
    areaPathBackfill: {
      findUnique: jest.fn().mockResolvedValue({ areaPath: 'Project\\Area1', lastBackfilledAt: new Date(), indexVersion: DEDUP_INDEX_VERSION, embedModel: '' }),
      upsert: jest.fn(),
    },
  };
  const fakeJobEventsPublisher = { publish: jest.fn() };
  const fakeMcpClient = {
    discoverLinkTypes: jest.fn().mockResolvedValue([]),
    discoverFields: jest.fn().mockResolvedValue([]),
    queryIds: jest.fn().mockResolvedValue([]),
    getWorkItemsBatch: jest.fn().mockResolvedValue([]),
  };
  const fakeBackfillService = { backfillAreaPath: jest.fn().mockResolvedValue({ scanned: 0, seeded: 0, skipped: 0, skippedReasons: {} }) };
  const fakeAdoCredentialResolver = { resolve: jest.fn().mockResolvedValue(undefined) };
  // Phase 6c primer deps -- both optional on PipelineWorkerDeps, so every
  // existing test above/below that omits them entirely is unaffected
  // (primerContext just stays undefined, /level's exact pre-Phase-6c
  // behavior). Only the dedicated describe block below wires them in.
  const fakeOpenWebUiClient = {
    uploadFile: jest.fn(),
    pollFileProcessed: jest.fn(),
    chatWithFullFileContext: jest.fn(),
    deleteFile: jest.fn(),
    // resolveDefaultChatModel() reads this off the per-user resolved client
    // when job.model is unset -- matches the 'gemma4:12b' every fixture in
    // this file passes as defaultLlmModel, so existing assertions on the
    // level()/ingest() calls' model argument don't need to change.
    chatModel: 'gemma4:12b',
  };
  const fakePrimerCacheRedis = { get: jest.fn(), set: jest.fn() };

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('calls ingest, then level, then computes a dry-run diff', async () => {
    fakeIngestionClient.ingest.mockResolvedValue({ blocks: [{ id: 'b0' }] });
    fakeIngestionClient.level.mockResolvedValue({
      nodes: [{ local_id: 'n0', source_ref: {}, fidelity_hash: 'hash1', customer_id: 'CUST-1' }],
    });
    fakeDryRunService.diff.mockResolvedValue([{ localId: 'n0', action: 'create', existingAdoId: null }]);

    const result = await runPipelineJob(
      { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'baseline', fileBuffer: Buffer.from('text'), filename: 'x.txt' },
      {
        ingestionClient: fakeIngestionClient as any,
        dryRunService: fakeDryRunService as any,
        idempotencyService: fakeIdempotencyService as any,
        prisma: fakePrisma as any,
        jobEventsPublisher: fakeJobEventsPublisher as any,
        mcpClient: fakeMcpClient as any,
        backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
      },
    );

    // Trailing undefined is ocrLanguages (deps has no ocrLanguages set here)
    // -- see the dedicated NEW-04 test below for the real-value case.
    expect(fakeIngestionClient.ingest).toHaveBeenCalledWith(Buffer.from('text'), 'x.txt', false, 'baseline', 'job-1', undefined, undefined, undefined, undefined, undefined, expect.any(AbortSignal));
    expect(fakeIngestionClient.level).toHaveBeenCalledWith({ blocks: [{ id: 'b0' }] }, 'baseline', undefined, [], 'gemma4:12b', 'job-1', undefined, undefined, expect.any(AbortSignal));
    expect(result).toEqual([{ localId: 'n0', action: 'create', existingAdoId: null, proposal: null }]);
  });

  it('forwards deps.ocrLanguages to ingestionClient.ingest (NEW-04)', async () => {
    fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
    fakeIngestionClient.level.mockResolvedValue({ nodes: [] });
    fakeDryRunService.diff.mockResolvedValue([]);

    await runPipelineJob(
      { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'baseline', fileBuffer: Buffer.from('text'), filename: 'x.txt' },
      {
        ingestionClient: fakeIngestionClient as any,
        dryRunService: fakeDryRunService as any,
        idempotencyService: fakeIdempotencyService as any,
        prisma: fakePrisma as any,
        jobEventsPublisher: fakeJobEventsPublisher as any,
        mcpClient: fakeMcpClient as any,
        backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
        ocrLanguages: 'heb+eng',
      },
    );

    expect(fakeIngestionClient.ingest).toHaveBeenCalledWith(Buffer.from('text'), 'x.txt', false, 'baseline', 'job-1', undefined, 'heb+eng', undefined, undefined, undefined, expect.any(AbortSignal));
  });

  it("forwards job.userId to ingestionClient.ingest as the 8th argument, so figure-vision captioning during /ingest resolves the submitting user's own Open WebUI connection", async () => {
    fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
    fakeIngestionClient.level.mockResolvedValue({ nodes: [] });
    fakeDryRunService.diff.mockResolvedValue([]);

    await runPipelineJob(
      { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: 'user-1', mode: 'baseline', fileBuffer: Buffer.from('text'), filename: 'x.txt' },
      {
        ingestionClient: fakeIngestionClient as any,
        dryRunService: fakeDryRunService as any,
        idempotencyService: fakeIdempotencyService as any,
        prisma: fakePrisma as any,
        jobEventsPublisher: fakeJobEventsPublisher as any,
        mcpClient: fakeMcpClient as any,
        backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
      },
    );

    expect(fakeIngestionClient.ingest).toHaveBeenCalledWith(Buffer.from('text'), 'x.txt', false, 'baseline', 'job-1', undefined, undefined, 'user-1', undefined, undefined, expect.any(AbortSignal));
  });

  describe('document notices (SURVEY)', () => {
    const deps = () => ({
      ingestionClient: fakeIngestionClient as any,
      dryRunService: fakeDryRunService as any,
      idempotencyService: fakeIdempotencyService as any,
      prisma: fakePrisma as any,
      jobEventsPublisher: fakeJobEventsPublisher as any,
      mcpClient: fakeMcpClient as any,
      backfillService: fakeBackfillService as any,
      adoCredentialResolver: fakeAdoCredentialResolver as any,
      defaultLlmModel: 'gemma4:12b',
    });
    const entry = (localId: string, title: string, description: string) => ({
      localId, parentLocalId: null, type: 'Requirement', title, description, action: 'create', existingAdoId: null, sourceHash: localId, customerId: null, sourceRef: null, tags: [],
    });
    const diff = [entry('notice', 'Disclaimer', ''), entry('real', 'Logging', 'The unit shall log every fault.')];
    const storedData = () => fakePrisma.job.update.mock.calls.find(([arg]: any) => arg.data.status === 'diff_ready')![0].data;

    it('leaves a disclaimer out by default in SURVEY, and says so in an Info warning', async () => {
      fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
      fakeIngestionClient.level.mockResolvedValue({ nodes: [] });
      fakeDryRunService.diff.mockResolvedValue(diff);
      await runPipelineJob({ id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'survey', fileBuffer: Buffer.from(''), filename: 'x.txt' }, deps());

      const data = storedData();
      expect(data.dryRunDiff.map((e: any) => [e.localId, e.excluded ?? false])).toEqual([['notice', true], ['real', false]]);
      expect(data.warnings).toEqual([expect.objectContaining({ kind: 'boilerplate_excluded', nodeIds: ['notice'] })]);
    });

    it('does not ask for a Customer ID on a notice it left out, but still does for the other items', async () => {
      const missingId = (nodeIds: string[]) => ({ kind: 'missing_source_reference', severity: 'needs_review', node_ids: nodeIds, detail: {}, raw: 'no Customer ID' });
      fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
      fakeIngestionClient.level.mockResolvedValue({ nodes: [], warnings: [missingId(['notice']), missingId(['notice', 'real'])] });
      fakeDryRunService.diff.mockResolvedValue(diff);
      await runPipelineJob({ id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'survey', fileBuffer: Buffer.from(''), filename: 'x.txt' }, deps());

      const kinds = storedData().warnings.map((w: any) => [w.kind, w.nodeIds]);
      expect(kinds).toEqual([['missing_source_reference', ['real']], ['boilerplate_excluded', ['notice']]]);
    });

    it('keeps every block in BASELINE', async () => {
      fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
      fakeIngestionClient.level.mockResolvedValue({ nodes: [] });
      fakeDryRunService.diff.mockResolvedValue(diff);
      await runPipelineJob({ id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'baseline', fileBuffer: Buffer.from(''), filename: 'x.txt' }, deps());

      const data = storedData();
      expect(data.dryRunDiff.every((e: any) => e.excluded === undefined)).toBe(true);
      expect(data.warnings).toEqual([]);
    });
  });

  describe('figure vision plan (SURVEY)', () => {
    const surveyJob = {
      id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: 'user-1', mode: 'survey' as const,
      fileBuffer: Buffer.from('text'), filename: 'x.txt', model: 'claude-opus-4-8',
    };
    const depsWith = (listSelectableModels: jest.Mock) => ({
      ingestionClient: fakeIngestionClient as any,
      dryRunService: fakeDryRunService as any,
      idempotencyService: fakeIdempotencyService as any,
      prisma: fakePrisma as any,
      jobEventsPublisher: fakeJobEventsPublisher as any,
      mcpClient: fakeMcpClient as any,
      backfillService: fakeBackfillService as any,
      adoCredentialResolver: fakeAdoCredentialResolver as any,
      openWebUiClientFactory: { getClientFor: jest.fn().mockResolvedValue({ ...fakeOpenWebUiClient, listSelectableModels }) } as any,
      defaultLlmModel: 'gemma4:12b',
    });

    beforeEach(() => {
      fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
      fakeIngestionClient.level.mockResolvedValue({ nodes: [] });
      fakeDryRunService.diff.mockResolvedValue([]);
    });

    it("passes the job's model to ingest so figures are captioned by the same model", async () => {
      const list = jest.fn().mockResolvedValue([{ id: 'claude-opus-4-8', name: 'Opus', vision: true }]);
      await runPipelineJob(surveyJob, depsWith(list));
      expect(fakeIngestionClient.ingest).toHaveBeenCalledWith(
        Buffer.from('text'), 'x.txt', false, 'survey', 'job-1', undefined, undefined, 'user-1', 'claude-opus-4-8', undefined, expect.any(AbortSignal),
      );
    });

    it('skips vision with a stated reason when the job model is not vision capable', async () => {
      const list = jest.fn().mockResolvedValue([{ id: 'claude-opus-4-8', name: 'Opus', vision: false }]);
      await runPipelineJob(surveyJob, depsWith(list));
      expect(fakeIngestionClient.ingest).toHaveBeenCalledWith(
        Buffer.from('text'), 'x.txt', true, 'survey', 'job-1', undefined, undefined, 'user-1', 'claude-opus-4-8', 'model_not_vision_capable', expect.any(AbortSignal),
      );
    });

    it('fails open (still attempts vision) when the model catalog cannot be read', async () => {
      const list = jest.fn().mockRejectedValue(new Error('catalog down'));
      const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      await runPipelineJob(surveyJob, depsWith(list));
      consoleError.mockRestore();
      expect(fakeIngestionClient.ingest.mock.calls[0][2]).toBe(false);
    });

    it('fails open when the model is not listed in the catalog', async () => {
      const list = jest.fn().mockResolvedValue([{ id: 'something-else', name: 'x', vision: false }]);
      await runPipelineJob(surveyJob, depsWith(list));
      expect(fakeIngestionClient.ingest.mock.calls[0][2]).toBe(false);
    });
  });

  it('throws when a node has neither identity_hash nor fidelity_hash (cannot compute a stable sourceHash)', async () => {
    // Regression guard for a type-honesty bug found while wiring S10's
    // generated WorkItemTree type in: this code previously assumed
    // fidelity_hash was always a non-null string (the local LeveledNode
    // type said so), when the real contract (shared/schemas/work-item-tree.
    // schema.json) says it's null for every SURVEY node. In practice
    // identity_hash always backs SURVEY nodes, so this case shouldn't be
    // reachable today -- but if ingestion ever regresses and sends neither,
    // this must fail loudly rather than let `undefined` silently reach
    // DryRunTreeNode.sourceHash and corrupt the idempotency lookup.
    fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
    fakeIngestionClient.level.mockResolvedValue({
      nodes: [{ local_id: 'n0', fidelity_hash: null, customer_id: null }],
    });

    await expect(
      runPipelineJob(
        { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'survey', fileBuffer: Buffer.from(''), filename: 'x.txt' },
        {
          ingestionClient: fakeIngestionClient as any,
          dryRunService: fakeDryRunService as any,
          idempotencyService: fakeIdempotencyService as any,
          prisma: fakePrisma as any,
          jobEventsPublisher: fakeJobEventsPublisher as any,
          mcpClient: fakeMcpClient as any,
          backfillService: fakeBackfillService as any,
          adoCredentialResolver: fakeAdoCredentialResolver as any,
          defaultLlmModel: 'gemma4:12b',
        },
      ),
    ).rejects.toThrow(/n0.*neither identity_hash nor fidelity_hash/);
  });

  it('passes job.mode through to ingestionClient.level', async () => {
    fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
    fakeIngestionClient.level.mockResolvedValue({ nodes: [] });
    fakeDryRunService.diff.mockResolvedValue([]);

    await runPipelineJob(
      { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'survey', fileBuffer: Buffer.from(''), filename: 'x.txt' },
      {
        ingestionClient: fakeIngestionClient as any,
        dryRunService: fakeDryRunService as any,
        idempotencyService: fakeIdempotencyService as any,
        prisma: fakePrisma as any,
        jobEventsPublisher: fakeJobEventsPublisher as any,
        mcpClient: fakeMcpClient as any,
        backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
      },
    );

    expect(fakeIngestionClient.level).toHaveBeenCalledWith({ blocks: [] }, 'survey', undefined, [], 'gemma4:12b', 'job-1', undefined, undefined, expect.any(AbortSignal));
  });

  it('sends the rulebook stored for the file to /level on the document, in BASELINE too, and leaves the document alone when there is none', async () => {
    fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
    fakeIngestionClient.level.mockResolvedValue({ nodes: [] });
    fakeDryRunService.diff.mockResolvedValue([]);
    const deps = {
      ingestionClient: fakeIngestionClient as any,
      dryRunService: fakeDryRunService as any,
      idempotencyService: fakeIdempotencyService as any,
      prisma: fakePrisma as any,
      jobEventsPublisher: fakeJobEventsPublisher as any,
      mcpClient: fakeMcpClient as any,
      backfillService: fakeBackfillService as any,
      adoCredentialResolver: fakeAdoCredentialResolver as any,
      defaultLlmModel: 'gemma4:12b',
    };
    const job = { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'baseline' as const, fileBuffer: Buffer.from(''), filename: 'x.txt' };
    const rulebook = { version: 1, hash: 'h1', tables: { t0: { nesting: 'order' } }, document: null };

    await runPipelineJob({ ...job, fileRulebook: rulebook, fileRulebookHash: 'h1' }, deps);
    expect(fakeIngestionClient.level.mock.calls[0][0]).toEqual({ blocks: [], rulebook });

    fakeIngestionClient.level.mockClear();
    await runPipelineJob(job, deps);
    expect(fakeIngestionClient.level.mock.calls[0][0]).toEqual({ blocks: [] });
  });

  it('carries the claimed structure reading to /level on the document, so the job builds from exactly it (SSE)', async () => {
    fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
    fakeIngestionClient.level.mockResolvedValue({ nodes: [] });
    fakeDryRunService.diff.mockResolvedValue([]);
    const deps = {
      ingestionClient: fakeIngestionClient as any,
      dryRunService: fakeDryRunService as any,
      idempotencyService: fakeIdempotencyService as any,
      prisma: fakePrisma as any,
      jobEventsPublisher: fakeJobEventsPublisher as any,
      mcpClient: fakeMcpClient as any,
      backfillService: fakeBackfillService as any,
      adoCredentialResolver: fakeAdoCredentialResolver as any,
      defaultLlmModel: 'gemma4:12b',
    };
    const reading = { session_id: 's-1', model: 'claude-opus-5-5', contract: { requirements: [] } };
    const job = { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'baseline' as const, fileBuffer: Buffer.from(''), filename: 'x.txt' };
    await runPipelineJob({ ...job, structureReading: reading }, deps);
    expect(fakeIngestionClient.level.mock.calls[0][0]).toEqual({ blocks: [], structure_reading: reading });
  });

  // Plan S3: the structure reading inside the job (no reading session from New job).
  describe('the job reads the structure itself (SSE)', () => {
    const sseDeps = (readStructure: jest.Mock, prismaOver: Record<string, unknown> = {}) => ({
      ingestionClient: {
        ...fakeIngestionClient,
        structureStatus: jest.fn().mockResolvedValue({ engine: 'sse', storageAuthorized: true, scope: [] }),
        readStructure,
      } as any,
      dryRunService: fakeDryRunService as any,
      idempotencyService: fakeIdempotencyService as any,
      prisma: { ...fakePrisma, jobPhase: { upsert: jest.fn().mockResolvedValue({}) }, ...prismaOver } as any,
      jobEventsPublisher: { publish: jest.fn(), publishNarration: jest.fn().mockResolvedValue(undefined), setAttempt: jest.fn() } as any,
      mcpClient: fakeMcpClient as any,
      backfillService: fakeBackfillService as any,
      adoCredentialResolver: fakeAdoCredentialResolver as any,
      defaultLlmModel: 'gemma4:12b',
    });
    const job = { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: 'u', mode: 'baseline' as const, fileBuffer: Buffer.from('f'), filename: 'x.docx', attempt: 1 };

    it('reads after the parse, publishes its progress, marks the phase, and builds from exactly that reading', async () => {
      fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
      fakeIngestionClient.level.mockResolvedValue({ nodes: [] });
      fakeDryRunService.diff.mockResolvedValue([]);
      const reading = { session_id: null, model: 'gemma4:12b', contract: { requirements: [] } };
      const readStructure = jest.fn(async (_doc, _sha, _model, _user, options: { onProgress: (p: unknown) => void; jobId: string }) => {
        options.onProgress({ done: 1, total: 3, sectionsFound: 2, requirementsFound: 9 });
        return { contract: reading.contract, reading };
      });
      const deps = sseDeps(readStructure);
      await runPipelineJob(job, deps);
      expect(readStructure).toHaveBeenCalledWith({ blocks: [] }, expect.any(String), 'gemma4:12b', 'u', expect.objectContaining({ jobId: 'job-1' }));
      expect(deps.jobEventsPublisher.publish).toHaveBeenCalledWith('job-1', 'structure');
      expect(deps.jobEventsPublisher.publishNarration).toHaveBeenCalledWith('job-1', expect.objectContaining({ phase: 'structure', blocksDone: 1, blocksTotal: 3, requirementsFound: 9 }));
      expect(fakeIngestionClient.level.mock.calls.at(-1)[0]).toEqual({ blocks: [], structure_reading: reading });
      // The structure phase is marked when it starts (a reopened page knows the file is being read) and again when it is done.
      const phases = deps.prisma.jobPhase.upsert.mock.calls.map((c: any[]) => `${c[0].create.phase}:${c[0].create.status}`);
      expect(phases).toEqual(['parse:done', 'structure:running', 'structure:done', 'level:done', 'dedup:done']);
    });

    it('runs the same with reading storage not authorised: the job keeps no reading, so that switch does not apply (owner, 2026-12-14)', async () => {
      fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
      fakeIngestionClient.level.mockResolvedValue({ nodes: [] });
      fakeDryRunService.diff.mockResolvedValue([]);
      const reading = { session_id: null, model: 'gemma4:12b', contract: { requirements: [] } };
      const readStructure = jest.fn().mockResolvedValue({ contract: reading.contract, reading });
      const deps = sseDeps(readStructure);
      deps.ingestionClient.structureStatus.mockResolvedValue({ engine: 'sse', storageAuthorized: false, scope: [] });
      await runPipelineJob(job, deps);
      expect(readStructure).toHaveBeenCalledWith({ blocks: [] }, expect.any(String), 'gemma4:12b', 'u', expect.objectContaining({ jobId: 'job-1' }));
      expect(fakeIngestionClient.level.mock.calls.at(-1)[0]).toEqual({ blocks: [], structure_reading: reading });
      const phases = deps.prisma.jobPhase.upsert.mock.calls.map((c: any[]) => `${c[0].create.phase}:${c[0].create.status}`);
      expect(phases).toEqual(['parse:done', 'structure:running', 'structure:done', 'level:done', 'dedup:done']);
    });

    it('a part that cannot be read stops the job as Failed with the category and part, and builds no tree', async () => {
      fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
      fakeIngestionClient.level.mockClear();
      const readStructure = jest.fn().mockRejectedValue(new StructureReadingError(422, 'read_failed', 'x', undefined, undefined, 3));
      const updateMany = jest.fn().mockResolvedValue({ count: 1 });
      const deps = sseDeps(readStructure, { job: { ...fakePrisma.job, updateMany } });
      await expect(runPipelineJob(job, deps)).rejects.toBeInstanceOf(StructureReadingError);
      expect(fakeIngestionClient.level).not.toHaveBeenCalled();
      expect(updateMany).toHaveBeenCalledWith({
        where: { id: 'job-1', status: { not: 'cancelled' }, attempt: 1 },
        data: { status: 'failed', failedStage: 'structure', failureClass: 'structure_read_failed', failureMessage: "The model's answer for part 3 could not be used, even when asked again." },
      });
      expect(deps.jobEventsPublisher.publish).toHaveBeenCalledWith('job-1', 'failed');
    });

    it('a run whose attempt was superseded (Retry) stops without writing or publishing anything', async () => {
      fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
      fakeIngestionClient.level.mockClear();
      const readStructure = jest.fn().mockResolvedValue({ contract: {}, reading: { contract: {} } });
      const findUnique = jest.fn().mockResolvedValueOnce({ status: 'running', attempt: 1 }).mockResolvedValue({ status: 'pending', attempt: 2 });
      const update = jest.fn();
      const updateMany = jest.fn();
      const deps = sseDeps(readStructure, { job: { update, updateMany, findUnique } });
      await expect(runPipelineJob(job, deps)).resolves.toEqual([]);
      expect(fakeIngestionClient.level).not.toHaveBeenCalled();
      expect(updateMany).not.toHaveBeenCalled();
      expect(deps.jobEventsPublisher.publish).not.toHaveBeenCalledWith('job-1', 'failed');
      expect(deps.jobEventsPublisher.publish).not.toHaveBeenCalledWith('job-1', 'cancelled');
    });

    it('an area path changed while the job ran is used from the duplicate check on (plan S6), read in the post-analysis checkpoint', async () => {
      fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
      fakeIngestionClient.level.mockResolvedValue({ nodes: [{ local_id: 'n1', parent_local_id: null, type: 'Epic', title: 'Radar', description: '', identity_hash: 'h1' }] });
      fakeDryRunService.diff.mockClear();
      fakeDryRunService.diff.mockResolvedValue([]);
      const readStructure = jest.fn().mockResolvedValue({ contract: {}, reading: { contract: {} } });
      const findUnique = jest.fn().mockResolvedValue({ status: 'running', attempt: 1, areaPath: 'Project\\Moved' });
      const info = jest.spyOn(console, 'info').mockImplementation(() => undefined);
      const deps = sseDeps(readStructure, { job: { ...fakePrisma.job, findUnique } });
      await runPipelineJob({ ...job }, deps);
      expect(findUnique).toHaveBeenCalledWith({ where: { id: 'job-1' }, select: { status: true, attempt: true, areaPath: true } });
      expect(info).toHaveBeenCalledWith('Job job-1: the area path changed while it ran; the duplicate check uses the new one');
      expect(JSON.stringify(fakeDryRunService.diff.mock.calls)).toContain('Project\\\\Moved');
      expect(JSON.stringify(fakeDryRunService.diff.mock.calls)).not.toContain('Area1');
      info.mockRestore();
    });

    it('P0 race: an area path changed after the duplicate check read it fails the job safely instead of offering stale results for review', async () => {
      fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
      fakeIngestionClient.level.mockResolvedValue({ nodes: [{ local_id: 'n1', parent_local_id: null, type: 'Epic', title: 'Radar', description: '', identity_hash: 'h1' }] });
      fakeDryRunService.diff.mockResolvedValue([]);
      const readStructure = jest.fn().mockResolvedValue({ contract: {}, reading: { contract: {} } });
      // The checkpoint reads Area1; by the final write the row says Moved (a change that landed after the read).
      const findUnique = jest.fn().mockImplementation(({ select }: any) =>
        Promise.resolve(select?.areaPath && findUnique.mock.calls.length > 3 ? { status: 'running', attempt: 1, areaPath: 'Project\\Moved' } : { status: 'running', attempt: 1, areaPath: 'Project\\Area1' }),
      );
      const notFound = new Prisma.PrismaClientKnownRequestError('No record found', { code: 'P2025', clientVersion: 'test' });
      const update = jest.fn().mockImplementation(({ where, data }: any) => (data.status === 'diff_ready' ? Promise.reject(notFound) : Promise.resolve({ id: 'job-1', ...where })));
      const updateMany = jest.fn().mockResolvedValue({ count: 1 });
      const deps = sseDeps(readStructure, { job: { ...fakePrisma.job, findUnique, update, updateMany } });
      await expect(runPipelineJob({ ...job, areaPath: 'Project\\Area1' }, deps)).rejects.toThrow('the area path changed while the duplicate check ran');
      const finalWrite = update.mock.calls.find(([arg]: any) => arg.data.status === 'diff_ready')![0];
      expect(finalWrite.where).toMatchObject({ id: 'job-1', areaPath: 'Project\\Area1' });
      expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'failed', failureClass: 'destination_changed', failedStage: 'dedup_check' }) }));
    });

    it('a legacy area path never reads the structure', async () => {
      fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
      fakeIngestionClient.level.mockResolvedValue({ nodes: [] });
      fakeDryRunService.diff.mockResolvedValue([]);
      const readStructure = jest.fn();
      const deps = sseDeps(readStructure);
      deps.ingestionClient.structureStatus.mockResolvedValue({ engine: 'legacy', storageAuthorized: true, scope: [] });
      await runPipelineJob(job, deps);
      expect(readStructure).not.toHaveBeenCalled();
    });

    it('records with "running" whether this run reads the structure, before the parse, so the page never changes its steps (finding 2026-12-14)', async () => {
      fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
      fakeIngestionClient.level.mockResolvedValue({ nodes: [] });
      fakeDryRunService.diff.mockResolvedValue([]);
      const reading = { session_id: null, model: 'gemma4:12b', contract: { requirements: [] } };
      for (const [engine, reads] of [['sse', true], ['legacy', false]] as const) {
        const update = jest.fn().mockResolvedValue({});
        const deps = sseDeps(jest.fn().mockResolvedValue({ contract: reading.contract, reading }), { job: { ...fakePrisma.job, update } });
        deps.ingestionClient.structureStatus.mockResolvedValue({ engine, storageAuthorized: true, scope: [] });
        await runPipelineJob(job, deps);
        expect(update.mock.calls[0][0].data).toMatchObject({ status: 'running', readsStructure: reads });
        expect(update.mock.invocationCallOrder[0]).toBeLessThan(fakeIngestionClient.ingest.mock.invocationCallOrder.at(-1)!);
      }
    });
  });

  describe('the pre-study runs for every job that the wizard gave no rulebook', () => {
    const baseDeps = () => ({
      ingestionClient: fakeIngestionClient as any,
      dryRunService: fakeDryRunService as any,
      idempotencyService: fakeIdempotencyService as any,
      prisma: fakePrisma as any,
      jobEventsPublisher: fakeJobEventsPublisher as any,
      mcpClient: fakeMcpClient as any,
      backfillService: fakeBackfillService as any,
      adoCredentialResolver: fakeAdoCredentialResolver as any,
      defaultLlmModel: 'gemma4:12b',
    });
    const jobOf = (over: Record<string, unknown> = {}) => ({ id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: 'u1', mode: 'baseline' as const, fileBuffer: Buffer.from('f'), filename: 'x.xlsx', ...over });
    const rulebook = { version: 1, hash: 'h1', tables: { t0: { nesting: 'order' } }, document: null };

    beforeEach(() => {
      fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
      fakeIngestionClient.level.mockResolvedValue({ nodes: [] });
      fakeDryRunService.diff.mockResolvedValue([]);
    });

    it('learns or reuses the rulebook for a BASELINE job and builds from it', async () => {
      const forJob = jest.fn().mockResolvedValue({ rulebook, hash: 'h1' });
      await runPipelineJob(jobOf(), { ...baseDeps(), fileRulebooks: { forJob } });
      expect(forJob).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u1', filename: 'x.xlsx', model: 'gemma4:12b', signal: expect.any(AbortSignal) }));
      expect(fakeIngestionClient.level.mock.calls[0][0]).toEqual({ blocks: [], rulebook });
    });

    it('builds from the recognised conventions when the study is skipped (no connection)', async () => {
      const forJob = jest.fn().mockResolvedValue({ rulebook: null, hash: null });
      await runPipelineJob(jobOf(), { ...baseDeps(), fileRulebooks: { forJob } });
      expect(fakeIngestionClient.level.mock.calls[0][0]).toEqual({ blocks: [] });
    });

    it('passes {} on when the study learned nothing, so no later stage asks the model again', async () => {
      const forJob = jest.fn().mockResolvedValue({ rulebook: {}, hash: null });
      await runPipelineJob(jobOf(), { ...baseDeps(), fileRulebooks: { forJob } });
      expect(fakeIngestionClient.level.mock.calls[0][0]).toEqual({ blocks: [], rulebook: {} });
    });

    it('does not ask when the job already carries the wizard\'s rulebook', async () => {
      const forJob = jest.fn();
      await runPipelineJob(jobOf({ fileRulebook: rulebook, fileRulebookHash: 'h1' }), { ...baseDeps(), fileRulebooks: { forJob } });
      expect(forJob).not.toHaveBeenCalled();
      expect(fakeIngestionClient.level.mock.calls[0][0]).toEqual({ blocks: [], rulebook });
    });

    describe('the customer code the wizard chose', () => {
      const choice = {
        column: 'Status/owner',
        segments: [{ kind: 'letters', min: 1, max: 1, case: 'upper' }, { kind: 'separator', text: '-' }, { kind: 'digits', min: 1, max: 4 }],
        example: 'X-123',
        enabled: true,
      };
      const alone = { version: 1, tables: {}, document: null, customer_code: choice };

      it('is put on the rulebook the study learns, and the job still studies the file', async () => {
        const forJob = jest.fn().mockResolvedValue({ rulebook, hash: 'h1' });
        await runPipelineJob(jobOf({ fileRulebook: alone, fileRulebookHash: null }), { ...baseDeps(), fileRulebooks: { forJob } });
        expect(forJob).toHaveBeenCalled();
        expect(fakeIngestionClient.level.mock.calls[0][0]).toEqual({ blocks: [], rulebook: { ...rulebook, customer_code: choice } });
      });

      it('is still sent when the study is skipped, on a rulebook of its own', async () => {
        const forJob = jest.fn().mockResolvedValue({ rulebook: null, hash: null });
        await runPipelineJob(jobOf({ fileRulebook: alone }), { ...baseDeps(), fileRulebooks: { forJob } });
        expect(fakeIngestionClient.level.mock.calls[0][0]).toEqual({ blocks: [], rulebook: alone });
      });

      it('overrides a rule the learned rulebook proposed', async () => {
        const proposed = { ...rulebook, customer_code: { ...choice, column: 'Other' } };
        const forJob = jest.fn().mockResolvedValue({ rulebook: proposed, hash: 'h2' });
        await runPipelineJob(jobOf({ fileRulebook: { ...alone, customer_code: { ...choice, enabled: false } } }), { ...baseDeps(), fileRulebooks: { forJob } });
        expect(fakeIngestionClient.level.mock.calls[0][0].rulebook.customer_code).toEqual({ ...choice, enabled: false });
      });

      it('is not asked for again when the wizard stored a studied rulebook with the choice on it', async () => {
        const forJob = jest.fn();
        await runPipelineJob(jobOf({ fileRulebook: { ...rulebook, customer_code: choice }, fileRulebookHash: 'x' }), { ...baseDeps(), fileRulebooks: { forJob } });
        expect(forJob).not.toHaveBeenCalled();
      });
    });

    it('does not ask a job that has no user (no connection can exist)', async () => {
      const forJob = jest.fn();
      await runPipelineJob(jobOf({ userId: null }), { ...baseDeps(), fileRulebooks: { forJob } });
      expect(forJob).not.toHaveBeenCalled();
    });

    it('a study that fails never fails the job: it is built from the recognised conventions', async () => {
      const forJob = jest.fn().mockRejectedValue(new Error('ingestion down'));
      jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      await runPipelineJob(jobOf(), { ...baseDeps(), fileRulebooks: { forJob } });
      expect(fakeIngestionClient.level.mock.calls[0][0]).toEqual({ blocks: [] });
    });
  });

  it('filters Hierarchy-Forward/Reverse out of the trace-link catalog but keeps every other real link type', async () => {
    // Regression: Hierarchy-Forward/Reverse ("Child"/"Parent") are real ADO
    // work-item relation types (they pass discoverLinkTypes' own
    // isWorkItemRelationType filter), but trace-link inference exists to
    // find relationships the hierarchy doesn't already express -- the
    // model was redundantly proposing "Parent -> br0_n1" for nearly every
    // node since the hierarchy is already fully captured by
    // parent_local_id, cluttering the diff view with links that state
    // nothing new.
    fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
    fakeIngestionClient.level.mockResolvedValue({ nodes: [] });
    fakeDryRunService.diff.mockResolvedValue([]);
    fakeMcpClient.discoverLinkTypes.mockResolvedValueOnce([
      { referenceName: 'System.LinkTypes.Hierarchy-Forward', name: 'Child' },
      { referenceName: 'System.LinkTypes.Hierarchy-Reverse', name: 'Parent' },
      { referenceName: 'System.LinkTypes.Related', name: 'Related' },
      { referenceName: 'Microsoft.VSTS.Common.TestedBy-Forward', name: 'Tested By' },
    ]);

    await runPipelineJob(
      { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'survey', fileBuffer: Buffer.from(''), filename: 'x.txt' },
      {
        ingestionClient: fakeIngestionClient as any,
        dryRunService: fakeDryRunService as any,
        idempotencyService: fakeIdempotencyService as any,
        prisma: fakePrisma as any,
        jobEventsPublisher: fakeJobEventsPublisher as any,
        mcpClient: fakeMcpClient as any,
        backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
      },
    );

    expect(fakeIngestionClient.level).toHaveBeenCalledWith(
      { blocks: [] },
      'survey',
      undefined,
      [
        { referenceName: 'System.LinkTypes.Related', name: 'Related' },
        { referenceName: 'Microsoft.VSTS.Common.TestedBy-Forward', name: 'Tested By' },
      ],
      'gemma4:12b',
      'job-1',
      undefined, undefined, expect.any(AbortSignal),
    );
  });

  it('updates the Job row status to diff_ready and stores the diff on success', async () => {
    fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
    fakeIngestionClient.level.mockResolvedValue({ nodes: [] });
    fakeDryRunService.diff.mockResolvedValue([]);

    await runPipelineJob(
      { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'baseline', fileBuffer: Buffer.from(''), filename: 'x.txt' },
      {
        ingestionClient: fakeIngestionClient as any,
        dryRunService: fakeDryRunService as any,
        idempotencyService: fakeIdempotencyService as any,
        prisma: fakePrisma as any,
        jobEventsPublisher: fakeJobEventsPublisher as any,
        mcpClient: fakeMcpClient as any,
        backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
      },
    );

    expect(fakePrisma.job.update).toHaveBeenCalledWith({
      where: { id: 'job-1', status: { not: 'cancelled' }, areaPath: 'Project\\Area1' },
      data: {
        status: 'diff_ready',
        dryRunDiff: [],
        warnings: [],
        kbCitations: [],
        kbCoverage: Prisma.DbNull,
        figureDescriptions: [],
        tableDescriptions: [],
        // Backward-compat default: the mocked level() response has neither
        // `excluded_figure_ids` nor `excluded_table_ids` at all, same `?? []`
        // guard as figureDescriptions/kbCitations above.
        excludedFigureIds: [],
        excludedTableIds: [],
        // ETA telemetry write path (DESIGN.md §11.2.3.b) -- blockCount/
        // figureCount/tableCount/cellCount default to 0 here since the
        // mocked ingest() response has neither `blocks`, `figures` nor
        // `tables` populated (all fall through the `?? []` guard).
        blockCount: 0,
        figureCount: 0,
        tableCount: 0,
        cellCount: 0,
        diffReadyAt: expect.any(Date),
      },
    });
  });

  it('sets Job status to running before publishing the parse stage event', async () => {
    fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
    fakeIngestionClient.level.mockResolvedValue({ nodes: [] });
    fakeDryRunService.diff.mockResolvedValue([]);

    await runPipelineJob(
      { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'baseline', fileBuffer: Buffer.from(''), filename: 'x.txt' },
      {
        ingestionClient: fakeIngestionClient as any,
        dryRunService: fakeDryRunService as any,
        idempotencyService: fakeIdempotencyService as any,
        prisma: fakePrisma as any,
        jobEventsPublisher: fakeJobEventsPublisher as any,
        mcpClient: fakeMcpClient as any,
        backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
      },
    );

    // ETA telemetry write path (DESIGN.md §11.2.3.b) -- model is null here
    // because this job's mode is 'baseline', which never calls an LLM at
    // all; a SURVEY job would record the effective model instead.
    expect(fakePrisma.job.update).toHaveBeenNthCalledWith(1, {
      where: { id: 'job-1', status: { not: 'cancelled' } },
      data: { status: 'running', startedAt: expect.any(Date), model: null, readsStructure: false },
    });
    expect(fakeJobEventsPublisher.publish).toHaveBeenNthCalledWith(1, 'job-1', 'parse');
  });

  it('sets Job status to failed and rethrows if ingestion fails', async () => {
    fakeIngestionClient.ingest.mockRejectedValue(new Error('ingestion service down'));

    await expect(
      runPipelineJob(
        { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'baseline', fileBuffer: Buffer.from(''), filename: 'x.txt' },
        {
          ingestionClient: fakeIngestionClient as any,
          dryRunService: fakeDryRunService as any,
          idempotencyService: fakeIdempotencyService as any,
          prisma: fakePrisma as any,
          jobEventsPublisher: fakeJobEventsPublisher as any,
          mcpClient: fakeMcpClient as any,
          backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
        },
      ),
    ).rejects.toThrow('ingestion service down');

    expect(fakePrisma.job.updateMany).toHaveBeenCalledWith({
      where: { id: 'job-1', status: { not: 'cancelled' } },
      data: expect.objectContaining({ status: 'failed' }),
    });
  });

  it('stores the network cause of a failure, not only "fetch failed"', async () => {
    const cause = Object.assign(new Error('Headers Timeout Error'), { code: 'UND_ERR_HEADERS_TIMEOUT' });
    fakeIngestionClient.ingest.mockRejectedValue(Object.assign(new TypeError('fetch failed'), { cause }));

    await expect(
      runPipelineJob(
        { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'baseline', fileBuffer: Buffer.from(''), filename: 'x.txt' },
        {
          ingestionClient: fakeIngestionClient as any,
          dryRunService: fakeDryRunService as any,
          idempotencyService: fakeIdempotencyService as any,
          prisma: fakePrisma as any,
          jobEventsPublisher: fakeJobEventsPublisher as any,
          mcpClient: fakeMcpClient as any,
          backfillService: fakeBackfillService as any,
          adoCredentialResolver: fakeAdoCredentialResolver as any,
          defaultLlmModel: 'gemma4:12b',
        },
      ),
    ).rejects.toThrow('fetch failed');

    expect(fakePrisma.auditEntry.create).toHaveBeenCalledWith({
      data: { jobId: 'job-1', message: 'Pipeline failed: fetch failed (UND_ERR_HEADERS_TIMEOUT: Headers Timeout Error)' },
    });
  });

  describe('a failed job records why (S3)', () => {
    const run = (jobExtra: object = {}) =>
      runPipelineJob(
        { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'baseline', fileBuffer: Buffer.from(''), filename: 'x.txt', ...jobExtra } as any,
        {
          ingestionClient: fakeIngestionClient as any,
          dryRunService: fakeDryRunService as any,
          idempotencyService: fakeIdempotencyService as any,
          prisma: fakePrisma as any,
          jobEventsPublisher: fakeJobEventsPublisher as any,
          mcpClient: fakeMcpClient as any,
          backfillService: fakeBackfillService as any,
          adoCredentialResolver: fakeAdoCredentialResolver as any,
          defaultLlmModel: 'gemma4:12b',
        },
      );
    const failureWrite = () => fakePrisma.job.updateMany.mock.calls.map((c: any[]) => c[0]).find((c: any) => c?.data?.status === 'failed');

    it('stores the class, the one-line message and the last stage reached, in the same write that marks it failed', async () => {
      const cause = Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' });
      fakeIngestionClient.ingest.mockRejectedValue(Object.assign(new TypeError('terminated'), { cause }));
      await expect(run()).rejects.toThrow('terminated');
      const write = failureWrite();
      expect(write.data).toMatchObject({
        status: 'failed',
        failureClass: 'connection_reset',
        failedStage: 'parse',
        failureMessage: 'terminated (UND_ERR_SOCKET: other side closed)',
      });
      // Still guarded: a job that was cancelled meanwhile is never turned into a failure.
      expect(write.where).toEqual({ id: 'job-1', status: { not: 'cancelled' } });
    });

    it('says "unknown" for an error it does not recognise, rather than guessing', async () => {
      fakeIngestionClient.ingest.mockRejectedValue(new Error('something odd'));
      await expect(run()).rejects.toThrow('something odd');
      expect(failureWrite().data).toMatchObject({ failureClass: 'unknown', failedStage: 'parse', failureMessage: 'something odd' });
    });

    it('records the later stage when the failure happens after the structure step', async () => {
      fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
      fakeIngestionClient.level.mockRejectedValue(new Error('level exploded'));
      await expect(run({ mode: 'survey' })).rejects.toThrow('level exploded');
      expect(failureWrite().data.failedStage).toBe('infer_hierarchy_start');
    });
  });

  it("passes each node's source_hash/customer_id/areaPath to the dry-run diff, not the whole tree blindly", async () => {
    fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
    fakeIngestionClient.level.mockResolvedValue({
      nodes: [
        { local_id: 'n0', fidelity_hash: 'hashA', customer_id: 'CUST-1' },
        { local_id: 'n1', fidelity_hash: 'hashB', customer_id: 'CUST-1' },
      ],
    });
    fakeDryRunService.diff.mockResolvedValue([]);

    await runPipelineJob(
      { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'baseline', fileBuffer: Buffer.from(''), filename: 'x.txt' },
      {
        ingestionClient: fakeIngestionClient as any,
        dryRunService: fakeDryRunService as any,
        idempotencyService: fakeIdempotencyService as any,
        prisma: fakePrisma as any,
        jobEventsPublisher: fakeJobEventsPublisher as any,
        mcpClient: fakeMcpClient as any,
        backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
      },
    );

    expect(fakeDryRunService.diff).toHaveBeenCalledWith(
      [
        {
          localId: 'n0', sourceHash: 'hashA', legacySourceHash: 'hashA', customerId: 'CUST-1', seCoverageRef: null, areaPath: 'Project\\Area1',
          groundingScore: null, sourceRef: null, tags: [], traceLinks: [], figureIds: [],
          tableIds: [], uncaptionedFigureIds: [], insignificantFigureIds: [], qualityConfidence: null,
          fileTags: [], requirementType: null, derivedMarks: [], descriptionSuggestion: null,
        },
        {
          localId: 'n1', sourceHash: 'hashB', legacySourceHash: 'hashB', customerId: 'CUST-1', seCoverageRef: null, areaPath: 'Project\\Area1',
          groundingScore: null, sourceRef: null, tags: [], traceLinks: [], figureIds: [],
          tableIds: [], uncaptionedFigureIds: [], insignificantFigureIds: [], qualityConfidence: null,
          fileTags: [], requirementType: null, derivedMarks: [], descriptionSuggestion: null,
        },
      ],
      fakeIdempotencyService,
      expect.any(Function),
      expect.any(Function),
    );
  });

  it('falls back to null instead of passing through an unexpected quality_confidence value', async () => {
    // M3: LeveledNode only declares quality_confidence as the literal union
    // at compile time -- nothing narrows the parsed ingestion JSON at
    // runtime. An unexpected string (e.g. differently-cased) must map to
    // null rather than pass through as a false-typed literal, which
    // isFlaggedDiffEntry would then read as "not low" -- a silently
    // unflagged item.
    fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
    fakeIngestionClient.level.mockResolvedValue({
      nodes: [{ local_id: 'n0', fidelity_hash: 'hashA', customer_id: 'CUST-1', quality_confidence: 'bogus' }],
    });
    fakeDryRunService.diff.mockResolvedValue([]);

    await runPipelineJob(
      { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'baseline', fileBuffer: Buffer.from(''), filename: 'x.txt' },
      {
        ingestionClient: fakeIngestionClient as any,
        dryRunService: fakeDryRunService as any,
        idempotencyService: fakeIdempotencyService as any,
        prisma: fakePrisma as any,
        jobEventsPublisher: fakeJobEventsPublisher as any,
        mcpClient: fakeMcpClient as any,
        backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
      },
    );

    expect(fakeDryRunService.diff).toHaveBeenCalledWith(
      [expect.objectContaining({ localId: 'n0', qualityConfidence: null })],
      fakeIdempotencyService,
      expect.any(Function),
      expect.any(Function),
    );
  });

  it('carries the failed categories and the proposal\'s check results, and a proposal with no overall number still travels', async () => {
    const checks = [{ category: 'Traceable', kind: 'judgment', question: 'Source?', codeId: null, verdict: 'fail', evidence: '' }];
    fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
    fakeIngestionClient.level.mockResolvedValue({
      nodes: [
        {
          local_id: 'n0', fidelity_hash: 'hashA', customer_id: 'CUST-1', quality_score: null, quality_checks: checks, quality_failed_categories: ['Traceable'],
          proposed_quality_score: null, proposed_quality_category_scores: {}, proposed_quality_checks: checks, proposed_quality_failed_categories: ['Traceable'],
        },
      ],
    });
    fakeDryRunService.diff.mockResolvedValue([]);

    await runPipelineJob(
      { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'baseline', fileBuffer: Buffer.from(''), filename: 'x.txt' },
      {
        ingestionClient: fakeIngestionClient as any,
        dryRunService: fakeDryRunService as any,
        idempotencyService: fakeIdempotencyService as any,
        prisma: fakePrisma as any,
        jobEventsPublisher: fakeJobEventsPublisher as any,
        mcpClient: fakeMcpClient as any,
        backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
      },
    );

    expect(fakeDryRunService.diff).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          localId: 'n0', qualityScore: null, qualityFailedCategories: ['Traceable'],
          proposedQualityScore: null, proposedQualityChecks: checks, proposedQualityFailedCategories: ['Traceable'],
        }),
      ],
      fakeIdempotencyService,
      expect.any(Function),
      expect.any(Function),
    );
  });

  it('carries the check results and weights of grading by checks to the dry-run diff input', async () => {
    const checks = [{ category: 'Traceable', kind: 'code', question: 'Has an id?', codeId: 'has_identifier', verdict: 'pass', evidence: 'SRS-7' }];
    fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
    fakeIngestionClient.level.mockResolvedValue({
      nodes: [{ local_id: 'n0', fidelity_hash: 'hashA', customer_id: 'CUST-1', quality_checks: checks, quality_category_weights: { Traceable: 40 } }],
    });
    fakeDryRunService.diff.mockResolvedValue([]);

    await runPipelineJob(
      { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'baseline', fileBuffer: Buffer.from(''), filename: 'x.txt' },
      {
        ingestionClient: fakeIngestionClient as any,
        dryRunService: fakeDryRunService as any,
        idempotencyService: fakeIdempotencyService as any,
        prisma: fakePrisma as any,
        jobEventsPublisher: fakeJobEventsPublisher as any,
        mcpClient: fakeMcpClient as any,
        backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
      },
    );

    expect(fakeDryRunService.diff).toHaveBeenCalledWith(
      [expect.objectContaining({ localId: 'n0', qualityChecks: checks, qualityCategoryWeights: { Traceable: 40 } })],
      fakeIdempotencyService,
      expect.any(Function),
      expect.any(Function),
    );
  });

  it('carries parent_local_id/type/title/description from ingestion through to the dry-run diff input', async () => {
    fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
    fakeIngestionClient.level.mockResolvedValue({
      nodes: [
        {
          local_id: 'n0',
          parent_local_id: null,
          type: 'Feature',
          title: 'Parent Title',
          description: 'Parent Desc',
          fidelity_hash: 'hashA',
          customer_id: 'CUST-1',
        },
        {
          local_id: 'n1',
          parent_local_id: 'n0',
          type: 'Requirement',
          title: 'Child Title',
          description: 'Child Desc',
          fidelity_hash: 'hashB',
          customer_id: 'CUST-1',
        },
      ],
    });
    fakeDryRunService.diff.mockResolvedValue([]);

    await runPipelineJob(
      { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'baseline', fileBuffer: Buffer.from(''), filename: 'x.txt' },
      {
        ingestionClient: fakeIngestionClient as any,
        dryRunService: fakeDryRunService as any,
        idempotencyService: fakeIdempotencyService as any,
        prisma: fakePrisma as any,
        jobEventsPublisher: fakeJobEventsPublisher as any,
        mcpClient: fakeMcpClient as any,
        backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
      },
    );

    expect(fakeDryRunService.diff).toHaveBeenCalledWith(
      [
        {
          localId: 'n0',
          parentLocalId: null,
          type: 'Feature',
          title: 'Parent Title',
          description: 'Parent Desc',
          sourceHash: 'hashA',
          legacySourceHash: 'hashA',
          customerId: 'CUST-1',
          seCoverageRef: null,
          areaPath: 'Project\\Area1',
          groundingScore: null,
          sourceRef: null,
          tags: [],
          traceLinks: [],
          figureIds: [],
          tableIds: [], uncaptionedFigureIds: [], insignificantFigureIds: [], qualityConfidence: null,
          fileTags: [], requirementType: null, derivedMarks: [], descriptionSuggestion: null,
        },
        {
          localId: 'n1',
          parentLocalId: 'n0',
          type: 'Requirement',
          title: 'Child Title',
          description: 'Child Desc',
          sourceHash: 'hashB',
          legacySourceHash: 'hashB',
          customerId: 'CUST-1',
          seCoverageRef: null,
          areaPath: 'Project\\Area1',
          groundingScore: null,
          sourceRef: null,
          tags: [],
          traceLinks: [],
          figureIds: [],
          tableIds: [], uncaptionedFigureIds: [], insignificantFigureIds: [], qualityConfidence: null,
          fileTags: [], requirementType: null, derivedMarks: [], descriptionSuggestion: null,
        },
      ],
      fakeIdempotencyService,
      expect.any(Function),
      expect.any(Function),
    );
  });

  it('carries the prompts a node used into the dry-run diff, and leaves the key out when there are none', async () => {
    const prompt = { name: 'author_content', version: 4, sha256: 'abc' };
    fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
    fakeIngestionClient.level.mockResolvedValue({
      nodes: [
        { local_id: 'n0', fidelity_hash: 'hashA', prompts: [prompt] },
        { local_id: 'n1', fidelity_hash: 'hashB', prompts: [] },
      ],
    });
    fakeDryRunService.diff.mockResolvedValue([]);

    await runPipelineJob(
      { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'survey', fileBuffer: Buffer.from(''), filename: 'x.txt' },
      {
        ingestionClient: fakeIngestionClient as any,
        dryRunService: fakeDryRunService as any,
        idempotencyService: fakeIdempotencyService as any,
        prisma: fakePrisma as any,
        jobEventsPublisher: fakeJobEventsPublisher as any,
        mcpClient: fakeMcpClient as any,
        backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
      },
    );

    const [nodes] = fakeDryRunService.diff.mock.calls[0];
    expect(nodes[0].prompts).toEqual([prompt]);
    expect('prompts' in nodes[1]).toBe(false);
  });

  it('carries file_tags/requirement_type/derived_marks/description_suggestion from ingestion through to the dry-run diff input', async () => {
    fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
    fakeIngestionClient.level.mockResolvedValue({
      nodes: [
        {
          local_id: 'n0',
          fidelity_hash: 'hashA',
          customer_id: 'CUST-1',
          file_tags: ['customer-baseline'],
          requirement_type: 'Performance',
          derived_marks: ['TBD', 'Should'],
          description_suggestion: 'The receiver shall scan every channel within 4 min.',
        },
      ],
    });
    fakeDryRunService.diff.mockResolvedValue([]);

    await runPipelineJob(
      { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'survey', fileBuffer: Buffer.from(''), filename: 'x.txt' },
      {
        ingestionClient: fakeIngestionClient as any,
        dryRunService: fakeDryRunService as any,
        idempotencyService: fakeIdempotencyService as any,
        prisma: fakePrisma as any,
        jobEventsPublisher: fakeJobEventsPublisher as any,
        mcpClient: fakeMcpClient as any,
        backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
      },
    );

    const [nodes] = fakeDryRunService.diff.mock.calls[0];
    expect(nodes[0]).toMatchObject({
      fileTags: ['customer-baseline'],
      requirementType: 'Performance',
      derivedMarks: ['TBD', 'Should'],
      descriptionSuggestion: 'The receiver shall scan every channel within 4 min.',
    });
  });

  it('carries quality_score/quality_issues/child_type from ingestion through to the dry-run diff input', async () => {
    fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
    fakeIngestionClient.level.mockResolvedValue({
      nodes: [
        {
          local_id: 'n0',
          fidelity_hash: 'hashA',
          customer_id: 'CUST-1',
          quality_score: 72,
          quality_issues: ['vague_term'],
          quality_category_scores: { clarity: 40, testability: 80, atomicity: 90, style: 60, rationale: 20 },
          child_type: 'Requirement',
        },
        {
          local_id: 'n1',
          fidelity_hash: 'hashB',
          customer_id: 'CUST-1',
        },
      ],
    });
    fakeDryRunService.diff.mockResolvedValue([]);

    await runPipelineJob(
      { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'survey', fileBuffer: Buffer.from(''), filename: 'x.txt' },
      {
        ingestionClient: fakeIngestionClient as any,
        dryRunService: fakeDryRunService as any,
        idempotencyService: fakeIdempotencyService as any,
        prisma: fakePrisma as any,
        jobEventsPublisher: fakeJobEventsPublisher as any,
        mcpClient: fakeMcpClient as any,
        backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
      },
    );

    expect(fakeDryRunService.diff).toHaveBeenCalledWith(
      [
        {
          localId: 'n0', sourceHash: 'hashA', legacySourceHash: 'hashA', customerId: 'CUST-1', seCoverageRef: null, areaPath: 'Project\\Area1',
          groundingScore: null, sourceRef: null, tags: [],
          qualityScore: 72, qualityIssues: ['vague_term'],
          qualityCategoryScores: { clarity: 40, testability: 80, atomicity: 90, style: 60, rationale: 20 },
          childType: 'Requirement', traceLinks: [], figureIds: [],
          tableIds: [], uncaptionedFigureIds: [], insignificantFigureIds: [], qualityConfidence: null,
          fileTags: [], requirementType: null, derivedMarks: [], descriptionSuggestion: null,
        },
        {
          localId: 'n1', sourceHash: 'hashB', legacySourceHash: 'hashB', customerId: 'CUST-1', seCoverageRef: null, areaPath: 'Project\\Area1',
          groundingScore: null, sourceRef: null, tags: [],
          qualityScore: undefined, qualityIssues: undefined, qualityCategoryScores: undefined,
          childType: undefined, traceLinks: [], figureIds: [],
          tableIds: [], uncaptionedFigureIds: [], insignificantFigureIds: [], qualityConfidence: null,
          fileTags: [], requirementType: null, derivedMarks: [], descriptionSuggestion: null,
        },
      ],
      fakeIdempotencyService,
      expect.any(Function),
      expect.any(Function),
    );
  });

  // Regression guard for a stale type: quality_category_scores was once
  // declared as a fixed {clarity,testability,atomicity,style,rationale}
  // object here even though every other layer (dry-run.service.ts,
  // DiffTree.tsx, QualityGauge.tsx) already treats it as a dynamic
  // Record<string, number> -- an org's own ingested KB checklist can define
  // entirely different category names (e.g. "Necessary"/"Verifiable").
  // Compiled fine before the fix only because the fixed shape happened to
  // be structurally assignable; this proves a KB-derived key set survives
  // the mapping unchanged, not just the fixed 5-dimension fallback.
  it('carries a KB-derived (non-fixed-5-dimension) quality_category_scores key set through unchanged', async () => {
    fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
    fakeIngestionClient.level.mockResolvedValue({
      nodes: [
        {
          local_id: 'n0', fidelity_hash: 'hashA', customer_id: 'CUST-1',
          quality_score: 85, quality_issues: [],
          quality_category_scores: { Necessary: 90, Verifiable: 80 },
        },
      ],
    });
    fakeDryRunService.diff.mockResolvedValue([]);

    await runPipelineJob(
      { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'survey', fileBuffer: Buffer.from(''), filename: 'x.txt' },
      {
        ingestionClient: fakeIngestionClient as any,
        dryRunService: fakeDryRunService as any,
        idempotencyService: fakeIdempotencyService as any,
        prisma: fakePrisma as any,
        jobEventsPublisher: fakeJobEventsPublisher as any,
        mcpClient: fakeMcpClient as any,
        backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
      },
    );

    expect(fakeDryRunService.diff).toHaveBeenCalledWith(
      [
        expect.objectContaining({ qualityCategoryScores: { Necessary: 90, Verifiable: 80 } }),
      ],
      fakeIdempotencyService,
      expect.any(Function),
      expect.any(Function),
    );
  });

  it('carries quality_category_checklist from ingestion through to the dry-run diff input, mapped to camelCase', async () => {
    // Companion to quality_category_scores -- see ingestion's
    // quality_category_checklist docstring (app.workitem.model). Only a
    // SUBSET of the score keys is expected to have a matched definition
    // (Verifiable has none here), which is the real, common case, not a
    // partial-failure signal.
    fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
    fakeIngestionClient.level.mockResolvedValue({
      nodes: [
        {
          local_id: 'n0', fidelity_hash: 'hashA', customer_id: 'CUST-1',
          quality_score: 85, quality_issues: [],
          quality_category_scores: { Necessary: 90, Verifiable: 80 },
          quality_category_checklist: { Necessary: 'States something not already satisfied.' },
        },
      ],
    });
    fakeDryRunService.diff.mockResolvedValue([]);

    await runPipelineJob(
      { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'survey', fileBuffer: Buffer.from(''), filename: 'x.txt' },
      {
        ingestionClient: fakeIngestionClient as any,
        dryRunService: fakeDryRunService as any,
        idempotencyService: fakeIdempotencyService as any,
        prisma: fakePrisma as any,
        jobEventsPublisher: fakeJobEventsPublisher as any,
        mcpClient: fakeMcpClient as any,
        backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
      },
    );

    expect(fakeDryRunService.diff).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          qualityCategoryChecklist: { Necessary: 'States something not already satisfied.' },
        }),
      ],
      fakeIdempotencyService,
      expect.any(Function),
      expect.any(Function),
    );
  });

  it('carries figure_ids from ingestion through to the dry-run diff input', async () => {
    fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
    fakeIngestionClient.level.mockResolvedValue({
      nodes: [
        { local_id: 'n0', fidelity_hash: 'hashA', customer_id: 'CUST-1', figure_ids: ['f0', 'f2'] },
        { local_id: 'n1', fidelity_hash: 'hashB', customer_id: 'CUST-1' },
      ],
    });
    fakeDryRunService.diff.mockResolvedValue([]);

    await runPipelineJob(
      { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'survey', fileBuffer: Buffer.from(''), filename: 'x.txt' },
      {
        ingestionClient: fakeIngestionClient as any,
        dryRunService: fakeDryRunService as any,
        idempotencyService: fakeIdempotencyService as any,
        prisma: fakePrisma as any,
        jobEventsPublisher: fakeJobEventsPublisher as any,
        mcpClient: fakeMcpClient as any,
        backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
      },
    );

    expect(fakeDryRunService.diff).toHaveBeenCalledWith(
      [
        expect.objectContaining({ localId: 'n0', figureIds: ['f0', 'f2'] }),
        expect.objectContaining({ localId: 'n1', figureIds: [] }),
      ],
      fakeIdempotencyService,
      expect.any(Function),
      expect.any(Function),
    );
  });

  it('prunes JobFigureFile rows for figures no node references, once the real tree is known', async () => {
    fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
    fakeIngestionClient.level.mockResolvedValue({
      nodes: [
        { local_id: 'n0', fidelity_hash: 'hashA', customer_id: 'CUST-1', figure_ids: ['f0'] },
        { local_id: 'n1', fidelity_hash: 'hashB', customer_id: 'CUST-1', figure_ids: ['f2'] },
      ],
    });
    fakeDryRunService.diff.mockResolvedValue([]);

    await runPipelineJob(
      { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'survey', fileBuffer: Buffer.from(''), filename: 'x.txt' },
      {
        ingestionClient: fakeIngestionClient as any,
        dryRunService: fakeDryRunService as any,
        idempotencyService: fakeIdempotencyService as any,
        prisma: fakePrisma as any,
        jobEventsPublisher: fakeJobEventsPublisher as any,
        mcpClient: fakeMcpClient as any,
        backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
      },
    );

    expect(fakePrisma.jobFigureFile.deleteMany).toHaveBeenCalledWith({
      where: { jobId: 'job-1', figureId: { notIn: ['f0', 'f2'] } },
    });
  });

  it('keeps the stored bytes of a canonical reading\'s figures no item contains (assets_unattached): listed for review, never pruned', async () => {
    fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
    fakeIngestionClient.level.mockResolvedValue({
      nodes: [{ local_id: 'n0', fidelity_hash: 'hashA', customer_id: 'CUST-1', figure_ids: ['f0'] }],
      warnings: [{ kind: 'assets_unattached', severity: 'needs_review', node_ids: [], detail: { figure_ids: ['f7'], table_ids: [] }, raw: 'x' }],
    });
    fakeDryRunService.diff.mockResolvedValue([]);

    await runPipelineJob(
      { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'survey', fileBuffer: Buffer.from(''), filename: 'x.txt' },
      {
        ingestionClient: fakeIngestionClient as any,
        dryRunService: fakeDryRunService as any,
        idempotencyService: fakeIdempotencyService as any,
        prisma: fakePrisma as any,
        jobEventsPublisher: fakeJobEventsPublisher as any,
        mcpClient: fakeMcpClient as any,
        backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
      },
    );

    expect(fakePrisma.jobFigureFile.deleteMany).toHaveBeenCalledWith({ where: { jobId: 'job-1', figureId: { notIn: ['f0', 'f7'] } } });
  });

  it('a JobFigureFile prune failure never fails the job -- best-effort cleanup only', async () => {
    fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
    fakeIngestionClient.level.mockResolvedValue({
      nodes: [{ local_id: 'n0', fidelity_hash: 'hashA', customer_id: 'CUST-1', figure_ids: ['f0'] }],
    });
    fakeDryRunService.diff.mockResolvedValue([]);
    fakePrisma.jobFigureFile.deleteMany.mockRejectedValueOnce(new Error('connection lost'));

    await expect(
      runPipelineJob(
        { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'survey', fileBuffer: Buffer.from(''), filename: 'x.txt' },
        {
          ingestionClient: fakeIngestionClient as any,
          dryRunService: fakeDryRunService as any,
          idempotencyService: fakeIdempotencyService as any,
          prisma: fakePrisma as any,
          jobEventsPublisher: fakeJobEventsPublisher as any,
          mcpClient: fakeMcpClient as any,
          backfillService: fakeBackfillService as any,
          adoCredentialResolver: fakeAdoCredentialResolver as any,
          defaultLlmModel: 'gemma4:12b',
        },
      ),
    ).resolves.not.toThrow();
    expect(fakePrisma.job.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'diff_ready' }) }));
  });

  it('carries grounding_score from ingestion through when present', async () => {
    fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
    fakeIngestionClient.level.mockResolvedValue({
      nodes: [
        {
          local_id: 'n0',
          fidelity_hash: 'hashA',
          customer_id: 'CUST-1',
          grounding_score: 0.15,
          quality_score: 40,
          quality_issues: ['ambiguous', 'vague_term'],
        },
      ],
    });
    fakeDryRunService.diff.mockResolvedValue([]);

    await runPipelineJob(
      { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'survey', fileBuffer: Buffer.from(''), filename: 'x.txt' },
      {
        ingestionClient: fakeIngestionClient as any,
        dryRunService: fakeDryRunService as any,
        idempotencyService: fakeIdempotencyService as any,
        prisma: fakePrisma as any,
        jobEventsPublisher: fakeJobEventsPublisher as any,
        mcpClient: fakeMcpClient as any,
        backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
      },
    );

    expect(fakeDryRunService.diff).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          localId: 'n0',
          groundingScore: 0.15,
          qualityScore: 40,
          qualityIssues: ['ambiguous', 'vague_term'],
        }),
      ],
      fakeIdempotencyService,
      expect.any(Function),
      expect.any(Function),
    );
  });

  it('carries source_ref/tags from ingestion through to the dry-run diff input, and persists tree-level warnings onto the Job row', async () => {
    fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
    fakeIngestionClient.level.mockResolvedValue({
      nodes: [
        {
          local_id: 'n0',
          fidelity_hash: 'hashA',
          customer_id: 'CUST-1',
          source_ref: { document_path: '/tmp/doc.docx', start_offset: 10, end_offset: 20, page: null },
          tags: ['functional', 'safety'],
        },
      ],
      warnings: [
        {
          kind: 'zero_nodes',
          severity: 'pipeline_issue',
          node_ids: [],
          detail: { blockCount: 5 },
          raw: 'SURVEY node count (1) diverges from source block count (5) by more than 50%',
        },
      ],
      excluded_figure_ids: ['fig-1', 'fig-2'],
      excluded_table_ids: ['tbl-1'],
    });
    fakeDryRunService.diff.mockResolvedValue([]);

    await runPipelineJob(
      { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'survey', fileBuffer: Buffer.from(''), filename: 'x.txt' },
      {
        ingestionClient: fakeIngestionClient as any,
        dryRunService: fakeDryRunService as any,
        idempotencyService: fakeIdempotencyService as any,
        prisma: fakePrisma as any,
        jobEventsPublisher: fakeJobEventsPublisher as any,
        mcpClient: fakeMcpClient as any,
        backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
      },
    );

    expect(fakeDryRunService.diff).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          localId: 'n0',
          sourceRef: {
            documentPath: '/tmp/doc.docx', startOffset: 10, endOffset: 20, page: null,
            pageEnd: null, pageProvenance: null, sectionPath: [], blockId: null, lastBlockId: null,
          },
          tags: ['functional', 'safety'],
        }),
      ],
      fakeIdempotencyService,
      expect.any(Function),
      expect.any(Function),
    );
    expect(fakePrisma.job.update).toHaveBeenCalledWith({
      where: { id: 'job-1', status: { not: 'cancelled' }, areaPath: 'Project\\Area1' },
      data: {
        status: 'diff_ready',
        dryRunDiff: [],
        warnings: [
          {
            kind: 'zero_nodes',
            severity: 'pipeline_issue',
            nodeIds: [],
            detail: { blockCount: 5 },
            raw: 'SURVEY node count (1) diverges from source block count (5) by more than 50%',
          },
        ],
        kbCitations: [],
        kbCoverage: Prisma.DbNull,
        figureDescriptions: [],
        tableDescriptions: [],
        // Doc-wide ids the mapping stage judged decorative/irrelevant, or
        // that failed mapping (see Job.excludedTableIds' schema.prisma doc
        // comment) -- populated from the tree-level excluded_figure_ids/
        // excluded_table_ids fields above.
        excludedFigureIds: ['fig-1', 'fig-2'],
        excludedTableIds: ['tbl-1'],
        blockCount: 0,
        figureCount: 0,
        tableCount: 0,
        cellCount: 0,
        diffReadyAt: expect.any(Date),
      },
    });
  });

  // Phase 4 provenance fields: sectionPath/pageEnd/pageProvenance
  // (source_ref) and tableIds/uncaptionedFigureIds (top-level, siblings of
  // figure_ids) -- ingestion now populates real values for these on every
  // scored WorkItemNode, threaded through the exact same raw-to-diff-input
  // mapping figureIds/sourceRef already take (see LeveledSourceRef/
  // LeveledNode above).
  it('carries source_ref.page_end/page_provenance/section_path and table_ids/uncaptioned_figure_ids through to the dry-run diff input', async () => {
    fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
    fakeIngestionClient.level.mockResolvedValue({
      nodes: [
        {
          local_id: 'n0',
          fidelity_hash: 'hashA',
          customer_id: 'CUST-1',
          source_ref: {
            document_path: '/tmp/doc.pdf', start_offset: 10, end_offset: 20, page: 12,
            page_end: 14, page_provenance: 'rendered', section_path: ['3 Power', '3.2 Backplane'],
            block_id: 'b3', last_block_id: 'b9',
          },
          table_ids: ['t0', 't1'],
          uncaptioned_figure_ids: ['f9'],
        },
        // Omits every new field entirely -- must default exactly like
        // figure_ids does (page_end/page_provenance null, section_path/
        // table_ids/uncaptioned_figure_ids []), never crash the mapping.
        { local_id: 'n1', fidelity_hash: 'hashB', customer_id: 'CUST-1' },
      ],
    });
    fakeDryRunService.diff.mockResolvedValue([]);

    await runPipelineJob(
      { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'survey', fileBuffer: Buffer.from(''), filename: 'x.txt' },
      {
        ingestionClient: fakeIngestionClient as any,
        dryRunService: fakeDryRunService as any,
        idempotencyService: fakeIdempotencyService as any,
        prisma: fakePrisma as any,
        jobEventsPublisher: fakeJobEventsPublisher as any,
        mcpClient: fakeMcpClient as any,
        backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
      },
    );

    expect(fakeDryRunService.diff).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          localId: 'n0',
          sourceRef: {
            documentPath: '/tmp/doc.pdf', startOffset: 10, endOffset: 20, page: 12,
            pageEnd: 14, pageProvenance: 'rendered', sectionPath: ['3 Power', '3.2 Backplane'],
            // The item's own blocks (Wave A): the review's source panel shows exactly them (production probe 2026-11-30, F7).
            blockId: 'b3', lastBlockId: 'b9',
          },
          tableIds: ['t0', 't1'],
          uncaptionedFigureIds: ['f9'],
        }),
        expect.objectContaining({ localId: 'n1', tableIds: [], uncaptionedFigureIds: [] }),
      ],
      fakeIdempotencyService,
      expect.any(Function),
      expect.any(Function),
    );
  });

  // Task 4b sub-fix (ii): insignificant_figure_ids is a SUBSET of
  // uncaptioned_figure_ids -- carried through the same raw-node ->
  // DryRunTreeNode mapping figureIds/uncaptionedFigureIds already take (see
  // pipeline.worker.ts's diffInputs map).
  it('carries insignificant_figure_ids through to the dry-run diff input, as a subset of uncaptioned_figure_ids', async () => {
    fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
    fakeIngestionClient.level.mockResolvedValue({
      nodes: [
        {
          local_id: 'n0',
          fidelity_hash: 'hashA',
          customer_id: 'CUST-1',
          uncaptioned_figure_ids: ['f9', 'f10'],
          insignificant_figure_ids: ['f9'],
        },
        // Omits insignificant_figure_ids entirely -- must default to [],
        // same convention as every other optional array field here.
        { local_id: 'n1', fidelity_hash: 'hashB', customer_id: 'CUST-1', uncaptioned_figure_ids: ['f11'] },
      ],
    });
    fakeDryRunService.diff.mockResolvedValue([]);

    await runPipelineJob(
      { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'survey', fileBuffer: Buffer.from(''), filename: 'x.txt' },
      {
        ingestionClient: fakeIngestionClient as any,
        dryRunService: fakeDryRunService as any,
        idempotencyService: fakeIdempotencyService as any,
        prisma: fakePrisma as any,
        jobEventsPublisher: fakeJobEventsPublisher as any,
        mcpClient: fakeMcpClient as any,
        backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
      },
    );

    expect(fakeDryRunService.diff).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          localId: 'n0',
          uncaptionedFigureIds: ['f9', 'f10'],
          insignificantFigureIds: ['f9'],
        }),
        expect.objectContaining({ localId: 'n1', uncaptionedFigureIds: ['f11'], insignificantFigureIds: [] }),
      ],
      fakeIdempotencyService,
      expect.any(Function),
      expect.any(Function),
    );
  });

  it('prune-bug fix: an empty referenced-figures list (no node references any figure) results in ZERO deletions, not everything deleted', async () => {
    // Regression guard: Prisma's `notIn: []` matches EVERY row, so before
    // this fix a job where no node referenced any figure at all would wipe
    // every JobFigureFile row for the job instead of leaving them untouched.
    fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
    fakeIngestionClient.level.mockResolvedValue({
      nodes: [{ local_id: 'n0', fidelity_hash: 'hashA', customer_id: 'CUST-1' }],
    });
    fakeDryRunService.diff.mockResolvedValue([]);

    await runPipelineJob(
      { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'survey', fileBuffer: Buffer.from(''), filename: 'x.txt' },
      {
        ingestionClient: fakeIngestionClient as any,
        dryRunService: fakeDryRunService as any,
        idempotencyService: fakeIdempotencyService as any,
        prisma: fakePrisma as any,
        jobEventsPublisher: fakeJobEventsPublisher as any,
        mcpClient: fakeMcpClient as any,
        backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
      },
    );

    expect(fakePrisma.jobFigureFile.deleteMany).not.toHaveBeenCalled();
  });

  it('prune union: referencedFigureIds is the union of figureIds AND uncaptionedFigureIds across all nodes', async () => {
    fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
    fakeIngestionClient.level.mockResolvedValue({
      nodes: [
        { local_id: 'n0', fidelity_hash: 'hashA', customer_id: 'CUST-1', figure_ids: ['f0'], uncaptioned_figure_ids: ['f9'] },
        { local_id: 'n1', fidelity_hash: 'hashB', customer_id: 'CUST-1', figure_ids: ['f2'] },
      ],
    });
    fakeDryRunService.diff.mockResolvedValue([]);

    await runPipelineJob(
      { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'survey', fileBuffer: Buffer.from(''), filename: 'x.txt' },
      {
        ingestionClient: fakeIngestionClient as any,
        dryRunService: fakeDryRunService as any,
        idempotencyService: fakeIdempotencyService as any,
        prisma: fakePrisma as any,
        jobEventsPublisher: fakeJobEventsPublisher as any,
        mcpClient: fakeMcpClient as any,
        backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
      },
    );

    expect(fakePrisma.jobFigureFile.deleteMany).toHaveBeenCalledWith({
      where: { jobId: 'job-1', figureId: { notIn: ['f0', 'f9', 'f2'] } },
    });
  });

  it('prune union: a captioned figure excluded from every node (Stage-2 decorative mapping) is still kept, since figureDescriptions still promises an image for it', async () => {
    fakeIngestionClient.ingest.mockResolvedValue({
      blocks: [],
      figures: [
        { id: 'f0', caption: 'A block diagram showing power distribution.' },
        { id: 'f1', caption: null },
        { id: 'f2', caption: 'Excluded as decorative, but still captioned.' },
      ],
    });
    fakeIngestionClient.level.mockResolvedValue({
      nodes: [{ local_id: 'n0', fidelity_hash: 'hashA', customer_id: 'CUST-1', figure_ids: ['f0'] }],
    });
    fakeDryRunService.diff.mockResolvedValue([]);

    await runPipelineJob(
      { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'survey', fileBuffer: Buffer.from(''), filename: 'x.txt' },
      {
        ingestionClient: fakeIngestionClient as any,
        dryRunService: fakeDryRunService as any,
        idempotencyService: fakeIdempotencyService as any,
        prisma: fakePrisma as any,
        jobEventsPublisher: fakeJobEventsPublisher as any,
        mcpClient: fakeMcpClient as any,
        backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
      },
    );

    expect(fakePrisma.jobFigureFile.deleteMany).toHaveBeenCalledWith({
      where: { jobId: 'job-1', figureId: { notIn: ['f0', 'f2'] } },
    });
  });

  it('supplies a dedupCheck callback to dryRunService.diff that calls ingestionClient.checkDuplicate with (description, areaPath)', async () => {
    fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
    fakeIngestionClient.level.mockResolvedValue({
      nodes: [
        {
          local_id: 'n0',
          parent_local_id: null,
          type: 'Requirement',
          title: 'Title 0',
          description: 'Desc 0',
          fidelity_hash: 'hashA',
          customer_id: 'CUST-1',
        },
      ],
    });
    fakeDryRunService.diff.mockResolvedValue([]);
    fakeIngestionClient.checkDuplicate.mockResolvedValue({ isDuplicate: false, matchedItemId: null, similarity: null });

    await runPipelineJob(
      { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'baseline', fileBuffer: Buffer.from(''), filename: 'x.txt' },
      {
        ingestionClient: fakeIngestionClient as any,
        dryRunService: fakeDryRunService as any,
        idempotencyService: fakeIdempotencyService as any,
        prisma: fakePrisma as any,
        jobEventsPublisher: fakeJobEventsPublisher as any,
        mcpClient: fakeMcpClient as any,
        backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
      },
    );

    const dedupCheckArg = fakeDryRunService.diff.mock.calls[0][2];
    await dedupCheckArg('Desc 0', 'Title 0', 'Project\\Area1');
    // 4th arg (dedupThreshold) is undefined here since deps has no
    // settingsService -- see the dedicated Settings-threshold tests below.
    // 5th arg (userId) is undefined since this job's userId is null.
    expect(fakeIngestionClient.checkDuplicate).toHaveBeenCalledWith('Desc 0', 'Title 0', 'Project\\Area1', undefined, undefined, undefined, expect.objectContaining({ typeCategory: undefined, scope: 'area_path' }));
  });

  it('holds a generated acceptance-criteria section apart from the description (P9d): the diff sees the clean text, the entry carries the proposal unaccepted', async () => {
    const section = '<div data-r2a="criteria"><ul><li>Given X</li></ul></div>';
    fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
    fakeIngestionClient.level.mockResolvedValue({
      nodes: [
        { local_id: 'n0', parent_local_id: null, type: 'Requirement', title: 'T0', description: `Desc 0\n${section}`, fidelity_hash: null, identity_hash: 'idA', customer_id: null },
        { local_id: 'n1', parent_local_id: null, type: 'Requirement', title: 'T1', description: 'Desc 1', fidelity_hash: null, identity_hash: 'idB', customer_id: null },
      ],
    });
    fakeDryRunService.diff.mockImplementation(async (inputs: any[]) =>
      inputs.map((n) => ({ localId: n.localId, parentLocalId: null, type: n.type, title: n.title, description: n.description, action: 'create', existingAdoId: null, similarity: null, sourceHash: n.sourceHash, customerId: null, seCoverageRef: null, tags: [] })),
    );

    await runPipelineJob(
      { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'survey', fileBuffer: Buffer.from(''), filename: 'x.txt' },
      {
        ingestionClient: fakeIngestionClient as any,
        dryRunService: fakeDryRunService as any,
        idempotencyService: fakeIdempotencyService as any,
        prisma: fakePrisma as any,
        jobEventsPublisher: fakeJobEventsPublisher as any,
        mcpClient: fakeMcpClient as any,
        backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
      },
    );

    const inputs = fakeDryRunService.diff.mock.calls[0][0];
    expect(inputs.map((n: any) => n.description)).toEqual(['Desc 0', 'Desc 1']);
    expect(inputs.map((n: any) => n.sourceHash)).toEqual(['idA', 'idB']);
    const stored = fakePrisma.job.update.mock.calls.find((c: any[]) => c[0].data.status === 'diff_ready')[0].data.dryRunDiff;
    expect(stored[0].proposal).toEqual({ kind: 'criteria', html: section });
    expect(stored[0].description).toBe('Desc 0');
    expect(stored[0].proposalAccepted).toBeUndefined();
    expect(stored[1].proposal).toBeNull();
  });

  it('holds a drafted business impact apart (owner decision 2026-12-15): the diff sees the clean text, the entry carries the impact unaccepted, and the framing reaches /level', async () => {
    const impact = '<div data-r2a="impact"><p>Lets the operator act &amp; recover.</p></div>';
    fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
    fakeIngestionClient.level.mockResolvedValue({
      nodes: [
        { local_id: 'n0', parent_local_id: null, type: 'Requirement', title: 'T0', description: `Desc 0\n${impact}`, fidelity_hash: null, identity_hash: 'idA', customer_id: null },
        { local_id: 'n1', parent_local_id: null, type: 'Requirement', title: 'T1', description: 'Desc 1', fidelity_hash: null, identity_hash: 'idB', customer_id: null },
      ],
    });
    fakeDryRunService.diff.mockImplementation(async (inputs: any[]) =>
      inputs.map((n) => ({ localId: n.localId, parentLocalId: null, type: n.type, title: n.title, description: n.description, action: 'create', existingAdoId: null, similarity: null, sourceHash: n.sourceHash, customerId: null, seCoverageRef: null, tags: [] })),
    );

    await runPipelineJob(
      { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'survey', fileBuffer: Buffer.from(''), filename: 'x.txt', impactFraming: 'justification' },
      {
        ingestionClient: fakeIngestionClient as any,
        dryRunService: fakeDryRunService as any,
        idempotencyService: fakeIdempotencyService as any,
        prisma: fakePrisma as any,
        jobEventsPublisher: fakeJobEventsPublisher as any,
        mcpClient: fakeMcpClient as any,
        backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
      },
    );

    expect(fakeIngestionClient.level.mock.calls[0][9]).toBe('justification');
    const inputs = fakeDryRunService.diff.mock.calls[0][0];
    expect(inputs.map((n: any) => n.description)).toEqual(['Desc 0', 'Desc 1']);
    const stored = fakePrisma.job.update.mock.calls.find((c: any[]) => c[0].data.status === 'diff_ready')[0].data.dryRunDiff;
    expect(stored[0].impact).toEqual({ text: 'Lets the operator act & recover.' });
    expect(stored[0].impactAccepted).toBeUndefined();
    expect(stored[1]).not.toHaveProperty('impact');
  });

  it("forwards job.userId to ingestionClient.checkDuplicate as the 5th argument, so the dedup tie-break LLM judge resolves the submitting user's own Open WebUI connection", async () => {
    fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
    fakeIngestionClient.level.mockResolvedValue({
      nodes: [{ local_id: 'n0', fidelity_hash: 'hashA', customer_id: 'CUST-1' }],
    });
    fakeDryRunService.diff.mockResolvedValue([]);
    fakeIngestionClient.checkDuplicate.mockResolvedValue({ isDuplicate: false, matchedItemId: null, similarity: null });

    await runPipelineJob(
      { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: 'user-1', mode: 'baseline', fileBuffer: Buffer.from(''), filename: 'x.txt' },
      {
        ingestionClient: fakeIngestionClient as any,
        dryRunService: fakeDryRunService as any,
        idempotencyService: fakeIdempotencyService as any,
        prisma: fakePrisma as any,
        jobEventsPublisher: fakeJobEventsPublisher as any,
        mcpClient: fakeMcpClient as any,
        backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
      },
    );

    const dedupCheckArg = fakeDryRunService.diff.mock.calls[0][2];
    await dedupCheckArg('Desc 0', 'Title 0', 'Project\\Area1');
    expect(fakeIngestionClient.checkDuplicate).toHaveBeenCalledWith('Desc 0', 'Title 0', 'Project\\Area1', undefined, 'user-1', undefined, expect.objectContaining({ typeCategory: undefined, scope: 'area_path' }));
  });

  it('fetches the live dedup threshold from settingsService once per job and forwards it to checkDuplicate', async () => {
    fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
    fakeIngestionClient.level.mockResolvedValue({
      nodes: [{ local_id: 'n0', fidelity_hash: 'hashA', customer_id: 'CUST-1' }],
    });
    fakeDryRunService.diff.mockResolvedValue([]);
    fakeIngestionClient.checkDuplicate.mockResolvedValue({ isDuplicate: false, matchedItemId: null, similarity: null });
    const fakeSettingsService = { get: jest.fn().mockResolvedValue({ dedupThreshold: 0.75 }) };

    await runPipelineJob(
      { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'baseline', fileBuffer: Buffer.from(''), filename: 'x.txt' },
      {
        ingestionClient: fakeIngestionClient as any,
        dryRunService: fakeDryRunService as any,
        idempotencyService: fakeIdempotencyService as any,
        prisma: fakePrisma as any,
        jobEventsPublisher: fakeJobEventsPublisher as any,
        mcpClient: fakeMcpClient as any,
        backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
        settingsService: fakeSettingsService as any,
      },
    );

    expect(fakeSettingsService.get).toHaveBeenCalledTimes(1);
    const dedupCheckArg = fakeDryRunService.diff.mock.calls[0][2];
    await dedupCheckArg('Desc 0', 'Title 0', 'Project\\Area1');
    expect(fakeIngestionClient.checkDuplicate).toHaveBeenCalledWith('Desc 0', 'Title 0', 'Project\\Area1', 0.75, undefined, undefined, expect.objectContaining({ typeCategory: undefined, scope: 'area_path' }));
  });

  it('fails open (no dedup threshold override, no job failure) when settingsService.get() rejects', async () => {
    fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
    fakeIngestionClient.level.mockResolvedValue({
      nodes: [{ local_id: 'n0', fidelity_hash: 'hashA', customer_id: 'CUST-1' }],
    });
    fakeDryRunService.diff.mockResolvedValue([]);
    fakeIngestionClient.checkDuplicate.mockResolvedValue({ isDuplicate: false, matchedItemId: null, similarity: null });
    const fakeSettingsService = { get: jest.fn().mockRejectedValue(new Error('DB unreachable')) };

    await runPipelineJob(
      { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'baseline', fileBuffer: Buffer.from(''), filename: 'x.txt' },
      {
        ingestionClient: fakeIngestionClient as any,
        dryRunService: fakeDryRunService as any,
        idempotencyService: fakeIdempotencyService as any,
        prisma: fakePrisma as any,
        jobEventsPublisher: fakeJobEventsPublisher as any,
        mcpClient: fakeMcpClient as any,
        backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
        settingsService: fakeSettingsService as any,
      },
    );

    const dedupCheckArg = fakeDryRunService.diff.mock.calls[0][2];
    await dedupCheckArg('Desc 0', 'Title 0', 'Project\\Area1');
    expect(fakeIngestionClient.checkDuplicate).toHaveBeenCalledWith('Desc 0', 'Title 0', 'Project\\Area1', undefined, undefined, undefined, expect.objectContaining({ typeCategory: undefined, scope: 'area_path' }));
  });

  it('always supplies the dedupCheck callback -- deciding whether a work item already exists is a required step, not opt-in (WID 300567: the followUp flag itself was removed as dead)', async () => {
    fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
    fakeIngestionClient.level.mockResolvedValue({
      nodes: [{ local_id: 'n0', fidelity_hash: 'hashA', customer_id: 'CUST-1' }],
    });
    fakeDryRunService.diff.mockResolvedValue([]);

    await runPipelineJob(
      { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'baseline', fileBuffer: Buffer.from(''), filename: 'x.txt' },
      {
        ingestionClient: fakeIngestionClient as any,
        dryRunService: fakeDryRunService as any,
        idempotencyService: fakeIdempotencyService as any,
        prisma: fakePrisma as any,
        jobEventsPublisher: fakeJobEventsPublisher as any,
        mcpClient: fakeMcpClient as any,
        backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
      },
    );

    expect(fakeDryRunService.diff.mock.calls[0][2]).toBeDefined();
  });

  it('publishes parse, infer_hierarchy_start, generate_requirements_done, and diff_ready in order', async () => {
    fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
    fakeIngestionClient.level.mockResolvedValue({ nodes: [] });
    fakeDryRunService.diff.mockResolvedValue([]);

    await runPipelineJob(
      { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'baseline', fileBuffer: Buffer.from(''), filename: 'x.txt' },
      {
        ingestionClient: fakeIngestionClient as any,
        dryRunService: fakeDryRunService as any,
        idempotencyService: fakeIdempotencyService as any,
        prisma: fakePrisma as any,
        jobEventsPublisher: fakeJobEventsPublisher as any,
        mcpClient: fakeMcpClient as any,
        backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
      },
    );

    expect(fakeJobEventsPublisher.publish.mock.calls.map((call: unknown[]) => call[1])).toEqual([
      'parse',
      'infer_hierarchy_start',
      'generate_requirements_done',
      'dedup_check',
      'diff_ready',
    ]);
  });

  it('publishes failed if the pipeline throws', async () => {
    fakeIngestionClient.ingest.mockRejectedValue(new Error('ingestion service down'));

    await expect(
      runPipelineJob(
        { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'baseline', fileBuffer: Buffer.from(''), filename: 'x.txt' },
        {
          ingestionClient: fakeIngestionClient as any,
          dryRunService: fakeDryRunService as any,
          idempotencyService: fakeIdempotencyService as any,
          prisma: fakePrisma as any,
          jobEventsPublisher: fakeJobEventsPublisher as any,
          mcpClient: fakeMcpClient as any,
          backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
        },
      ),
    ).rejects.toThrow('ingestion service down');

    expect(fakeJobEventsPublisher.publish.mock.calls.map((call: unknown[]) => call[1])).toEqual(['parse', 'failed']);
  });

  it('passes job.userId (KB scope, NOT job.areaPath) through to ingestionClient.level as the 4th argument', async () => {
    fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
    fakeIngestionClient.level.mockResolvedValue({ nodes: [] });
    fakeDryRunService.diff.mockResolvedValue([]);

    await runPipelineJob(
      { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: 'user-descriptor-1', mode: 'survey', fileBuffer: Buffer.from(''), filename: 'x.txt' },
      {
        ingestionClient: fakeIngestionClient as any,
        dryRunService: fakeDryRunService as any,
        idempotencyService: fakeIdempotencyService as any,
        prisma: fakePrisma as any,
        jobEventsPublisher: fakeJobEventsPublisher as any,
        mcpClient: fakeMcpClient as any,
        backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
      },
    );

    expect(fakeIngestionClient.level).toHaveBeenCalledWith({ blocks: [] }, 'survey', 'user-descriptor-1', [], 'gemma4:12b', 'job-1', undefined, undefined, expect.any(AbortSignal));
  });

  it('passes undefined (not null) to ingestionClient.level when job.userId is null', async () => {
    fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
    fakeIngestionClient.level.mockResolvedValue({ nodes: [] });
    fakeDryRunService.diff.mockResolvedValue([]);

    await runPipelineJob(
      { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'survey', fileBuffer: Buffer.from(''), filename: 'x.txt' },
      {
        ingestionClient: fakeIngestionClient as any,
        dryRunService: fakeDryRunService as any,
        idempotencyService: fakeIdempotencyService as any,
        prisma: fakePrisma as any,
        jobEventsPublisher: fakeJobEventsPublisher as any,
        mcpClient: fakeMcpClient as any,
        backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
      },
    );

    expect(fakeIngestionClient.level).toHaveBeenCalledWith({ blocks: [] }, 'survey', undefined, [], 'gemma4:12b', 'job-1', undefined, undefined, expect.any(AbortSignal));
  });

  it("passes job.model through to ingestionClient.level as the 6th argument", async () => {
    fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
    fakeIngestionClient.level.mockResolvedValue({ nodes: [] });
    fakeDryRunService.diff.mockResolvedValue([]);

    await runPipelineJob(
      { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'survey', fileBuffer: Buffer.from(''), filename: 'x.txt', model: 'qwen2.5:1.5b' },
      {
        ingestionClient: fakeIngestionClient as any,
        dryRunService: fakeDryRunService as any,
        idempotencyService: fakeIdempotencyService as any,
        prisma: fakePrisma as any,
        jobEventsPublisher: fakeJobEventsPublisher as any,
        mcpClient: fakeMcpClient as any,
        backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
      },
    );

    expect(fakeIngestionClient.level).toHaveBeenCalledWith({ blocks: [] }, 'survey', undefined, [], 'qwen2.5:1.5b', 'job-1', undefined, undefined, expect.any(AbortSignal));
  });

  it("resolves an unset job.model to the SUBMITTING USER'S OWN default chat model, not deps.defaultLlmModel -- a stale global default here would size ingestion's /level caps budget for a different model than the one the real per-user chat() call actually uses", async () => {
    fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
    fakeIngestionClient.level.mockResolvedValue({ nodes: [] });
    fakeDryRunService.diff.mockResolvedValue([]);
    const getClientFor = jest.fn().mockResolvedValue({ chatModel: 'per-user-default-model' });

    await runPipelineJob(
      { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: 'user-1', mode: 'survey', fileBuffer: Buffer.from(''), filename: 'x.txt' },
      {
        ingestionClient: fakeIngestionClient as any,
        dryRunService: fakeDryRunService as any,
        idempotencyService: fakeIdempotencyService as any,
        prisma: fakePrisma as any,
        jobEventsPublisher: fakeJobEventsPublisher as any,
        mcpClient: fakeMcpClient as any,
        backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        openWebUiClientFactory: { getClientFor } as any,
        // A genuinely DIFFERENT value than the per-user client's chatModel
        // above -- proves resolution prefers the per-user profile, not
        // this stale global fallback.
        defaultLlmModel: 'stale-global-default',
      },
    );

    expect(getClientFor).toHaveBeenCalledWith('user-1');
    expect(fakeIngestionClient.level).toHaveBeenCalledWith(
      { blocks: [] }, 'survey', 'user-1', [], 'per-user-default-model', 'job-1', undefined, undefined, expect.any(AbortSignal),
    );
    expect(fakePrisma.job.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ model: 'per-user-default-model' }) }),
    );
  });

  it('falls open to deps.defaultLlmModel when the per-user client cannot be resolved for an unset job.model', async () => {
    fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
    fakeIngestionClient.level.mockResolvedValue({ nodes: [] });
    fakeDryRunService.diff.mockResolvedValue([]);
    const getClientFor = jest.fn().mockRejectedValue(new Error('no profile configured'));

    await runPipelineJob(
      { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: 'user-1', mode: 'survey', fileBuffer: Buffer.from(''), filename: 'x.txt' },
      {
        ingestionClient: fakeIngestionClient as any,
        dryRunService: fakeDryRunService as any,
        idempotencyService: fakeIdempotencyService as any,
        prisma: fakePrisma as any,
        jobEventsPublisher: fakeJobEventsPublisher as any,
        mcpClient: fakeMcpClient as any,
        backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        openWebUiClientFactory: { getClientFor } as any,
        defaultLlmModel: 'stale-global-default',
      },
    );

    expect(fakeIngestionClient.level).toHaveBeenCalledWith(
      { blocks: [] }, 'survey', 'user-1', [], 'stale-global-default', 'job-1', undefined, undefined, expect.any(AbortSignal),
    );
  });

  it('passes job.id through to ingestionClient.level as the 7th argument (SURVEY narration threading)', async () => {
    fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
    fakeIngestionClient.level.mockResolvedValue({ nodes: [] });
    fakeDryRunService.diff.mockResolvedValue([]);

    await runPipelineJob(
      { id: 'job-xyz', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'survey', fileBuffer: Buffer.from(''), filename: 'x.txt' },
      {
        ingestionClient: fakeIngestionClient as any,
        dryRunService: fakeDryRunService as any,
        idempotencyService: fakeIdempotencyService as any,
        prisma: fakePrisma as any,
        jobEventsPublisher: fakeJobEventsPublisher as any,
        mcpClient: fakeMcpClient as any,
        backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
      },
    );

    expect(fakeIngestionClient.level).toHaveBeenCalledWith({ blocks: [] }, 'survey', undefined, [], 'gemma4:12b', 'job-xyz', undefined, undefined, expect.any(AbortSignal));
  });

  it('keeps which knowledge base each citation came from, when the organisation\'s was read beside the user\'s own', async () => {
    fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
    fakeIngestionClient.level.mockResolvedValue({
      nodes: [],
      kb_citations: [
        { source_file: 'org.docx', similarity: 0.9, relevance: 'relevant', scope: 'organisation' },
        { source_file: 'mine.docx', similarity: 0.7, relevance: 'unknown', scope: null },
      ],
    });
    fakeDryRunService.diff.mockResolvedValue([]);

    await runPipelineJob(
      { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'survey', fileBuffer: Buffer.from(''), filename: 'x.txt' },
      {
        ingestionClient: fakeIngestionClient as any,
        dryRunService: fakeDryRunService as any,
        idempotencyService: fakeIdempotencyService as any,
        prisma: fakePrisma as any,
        jobEventsPublisher: fakeJobEventsPublisher as any,
        mcpClient: fakeMcpClient as any,
        backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
      },
    );

    expect(fakePrisma.job.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          kbCitations: [
            { sourceFile: 'org.docx', similarity: 0.9, relevance: 'relevant', inclusion: undefined, scope: 'organisation' },
            { sourceFile: 'mine.docx', similarity: 0.7, relevance: 'unknown', inclusion: undefined },
          ],
        }),
      }),
    );
  });

  it("persists the tree's kb_citations onto the Job row alongside dryRunDiff, mapped to camelCase", async () => {
    fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
    fakeIngestionClient.level.mockResolvedValue({
      nodes: [],
      kb_citations: [
        { source_file: 'doc-a.docx', similarity: 0.9, relevance: 'relevant', inclusion: 'always' },
        { source_file: 'doc-b.pdf', similarity: 0.7, relevance: 'unknown' },
      ],
    });
    fakeDryRunService.diff.mockResolvedValue([]);

    await runPipelineJob(
      { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'survey', fileBuffer: Buffer.from(''), filename: 'x.txt' },
      {
        ingestionClient: fakeIngestionClient as any,
        dryRunService: fakeDryRunService as any,
        idempotencyService: fakeIdempotencyService as any,
        prisma: fakePrisma as any,
        jobEventsPublisher: fakeJobEventsPublisher as any,
        mcpClient: fakeMcpClient as any,
        backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
      },
    );

    expect(fakePrisma.job.update).toHaveBeenCalledWith({
      where: { id: 'job-1', status: { not: 'cancelled' }, areaPath: 'Project\\Area1' },
      data: {
        status: 'diff_ready',
        dryRunDiff: [],
        warnings: [],
        kbCitations: [
          { sourceFile: 'doc-a.docx', similarity: 0.9, relevance: 'relevant', inclusion: 'always' },
          { sourceFile: 'doc-b.pdf', similarity: 0.7, relevance: 'unknown' },
        ],
        kbCoverage: Prisma.DbNull,
        figureDescriptions: [],
        tableDescriptions: [],
        excludedFigureIds: [],
        excludedTableIds: [],
        blockCount: 0,
        figureCount: 0,
        tableCount: 0,
        cellCount: 0,
        diffReadyAt: expect.any(Date),
      },
    });
  });

  it("persists the tree's kb_coverage as camelCase and clears the column (DbNull) when the tree has none", async () => {
    const deps = {
      ingestionClient: fakeIngestionClient as any,
      dryRunService: fakeDryRunService as any,
      idempotencyService: fakeIdempotencyService as any,
      prisma: fakePrisma as any,
      jobEventsPublisher: fakeJobEventsPublisher as any,
      mcpClient: fakeMcpClient as any,
      backfillService: fakeBackfillService as any,
      adoCredentialResolver: fakeAdoCredentialResolver as any,
      defaultLlmModel: 'gemma4:12b',
    };
    const job = { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'survey' as const, fileBuffer: Buffer.from(''), filename: 'x.txt' };
    fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
    fakeDryRunService.diff.mockResolvedValue([]);

    fakeIngestionClient.level.mockResolvedValue({ nodes: [], kb_coverage: { files_available: 3, files_cited: 1 } });
    await runPipelineJob(job, deps);
    expect(fakePrisma.job.update).toHaveBeenCalledWith({
      where: { id: 'job-1', status: { not: 'cancelled' }, areaPath: 'Project\\Area1' },
      data: expect.objectContaining({ status: 'diff_ready', kbCoverage: { filesAvailable: 3, filesCited: 1 } }),
    });

    fakePrisma.job.update.mockClear();
    fakeIngestionClient.level.mockResolvedValue({ nodes: [], kb_coverage: null });
    await runPipelineJob(job, deps);
    const data = fakePrisma.job.update.mock.calls.find((c: any[]) => c[0].data.status === 'diff_ready')[0].data;
    expect(data.kbCoverage).toBe(Prisma.DbNull);
  });

  it("extracts figures with a real caption or name from ingestion's /ingest response and persists them 1-based by array position", async () => {
    fakeIngestionClient.ingest.mockResolvedValue({
      blocks: [],
      figures: [
        { id: 'fig-a', caption: 'A block diagram showing power distribution.', name: null },
        { id: 'fig-b', caption: null, name: null },
        { id: 'fig-c', caption: 'A wiring harness cross-section.', name: 'Wiring Harness' },
        { id: 'fig-d', caption: null, name: 'Panel Layout Diagram' },
      ],
    });
    fakeIngestionClient.level.mockResolvedValue({ nodes: [] });
    fakeDryRunService.diff.mockResolvedValue([]);

    await runPipelineJob(
      { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'survey', fileBuffer: Buffer.from(''), filename: 'x.txt' },
      {
        ingestionClient: fakeIngestionClient as any,
        dryRunService: fakeDryRunService as any,
        idempotencyService: fakeIdempotencyService as any,
        prisma: fakePrisma as any,
        jobEventsPublisher: fakeJobEventsPublisher as any,
        mcpClient: fakeMcpClient as any,
        backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
      },
    );

    expect(fakePrisma.job.update).toHaveBeenCalledWith({
      where: { id: 'job-1', status: { not: 'cancelled' }, areaPath: 'Project\\Area1' },
      data: expect.objectContaining({
        // fig-b (no caption AND no name) is dropped -- nothing to show, same
        // rule live SSE narration already applies. fig-d (a name but no
        // caption -- Task 5's widened filter) is KEPT, proving the filter
        // is "caption OR name", not "caption only". Every kept entry keeps
        // its own array-position index (1/3/4), not re-numbered after
        // fig-b drops.
        figureDescriptions: [
          { figureIndex: 1, figureId: 'fig-a', name: null, caption: 'A block diagram showing power distribution.' },
          { figureIndex: 3, figureId: 'fig-c', name: 'Wiring Harness', caption: 'A wiring harness cross-section.' },
          { figureIndex: 4, figureId: 'fig-d', name: 'Panel Layout Diagram', caption: null },
        ],
      }),
    });
  });

  it('keeps the reason a named figure has no caption, so a failed vision call can be counted from the stored descriptions', async () => {
    fakeIngestionClient.ingest.mockResolvedValue({
      blocks: [],
      figures: [
        { id: 'fig-a', caption: 'A block diagram.', name: null },
        { id: 'fig-b', caption: null, name: 'Wiring', caption_status: 'vision_failed' },
        { id: 'fig-c', caption: null, name: 'Logo', caption_status: 'insignificant' },
      ],
    });
    fakeIngestionClient.level.mockResolvedValue({ nodes: [] });
    fakeDryRunService.diff.mockResolvedValue([]);

    await runPipelineJob(
      { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'survey', fileBuffer: Buffer.from(''), filename: 'x.txt' },
      {
        ingestionClient: fakeIngestionClient as any,
        dryRunService: fakeDryRunService as any,
        idempotencyService: fakeIdempotencyService as any,
        prisma: fakePrisma as any,
        jobEventsPublisher: fakeJobEventsPublisher as any,
        mcpClient: fakeMcpClient as any,
        backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
      },
    );

    expect(fakePrisma.job.update).toHaveBeenCalledWith({
      where: { id: 'job-1', status: { not: 'cancelled' }, areaPath: 'Project\\Area1' },
      data: expect.objectContaining({
        figureDescriptions: [
          { figureIndex: 1, figureId: 'fig-a', name: null, caption: 'A block diagram.' },
          { figureIndex: 2, figureId: 'fig-b', name: 'Wiring', caption: null, captionStatus: 'vision_failed' },
          { figureIndex: 3, figureId: 'fig-c', name: 'Logo', caption: null, captionStatus: 'insignificant' },
        ],
      }),
    });
  });

  it('keeps a figure that was judged not significant or failed even when the document gave it no name, with the model\'s reason, so a reload can still say what became of it', async () => {
    fakeIngestionClient.ingest.mockResolvedValue({
      blocks: [],
      figures: [
        { id: 'fig-a', caption: 'A block diagram.', name: null },
        { id: 'fig-b', caption: null, name: null, caption_status: 'insignificant', caption_reason: 'A company logo.' },
        { id: 'fig-c', caption: null, name: null, caption_status: 'vision_failed' },
        { id: 'fig-d', caption: null, name: null },
      ],
    });
    fakeIngestionClient.level.mockResolvedValue({ nodes: [] });
    fakeDryRunService.diff.mockResolvedValue([]);

    await runPipelineJob(
      { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'survey', fileBuffer: Buffer.from(''), filename: 'x.txt' },
      {
        ingestionClient: fakeIngestionClient as any,
        dryRunService: fakeDryRunService as any,
        idempotencyService: fakeIdempotencyService as any,
        prisma: fakePrisma as any,
        jobEventsPublisher: fakeJobEventsPublisher as any,
        mcpClient: fakeMcpClient as any,
        backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
      },
    );

    const stored = fakePrisma.job.update.mock.calls.map((c: any[]) => c[0].data.figureDescriptions).find(Boolean);
    expect(stored).toEqual([
      { figureIndex: 1, figureId: 'fig-a', name: null, caption: 'A block diagram.' },
      { figureIndex: 2, figureId: 'fig-b', name: null, caption: null, captionStatus: 'insignificant', captionReason: 'A company logo.' },
      { figureIndex: 3, figureId: 'fig-c', name: null, caption: null, captionStatus: 'vision_failed' },
    ]);
  });

  it("extracts tables with a real caption from ingestion's /ingest response, keyed by the table's own id", async () => {
    fakeIngestionClient.ingest.mockResolvedValue({
      blocks: [],
      tables: [
        { id: 't0', caption: 'Summary of CubeADCS Variants' },
        { id: 't1', caption: null },
        { id: 't2', caption: 'Harness Details' },
      ],
    });
    fakeIngestionClient.level.mockResolvedValue({ nodes: [] });
    fakeDryRunService.diff.mockResolvedValue([]);

    await runPipelineJob(
      { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'survey', fileBuffer: Buffer.from(''), filename: 'x.txt' },
      {
        ingestionClient: fakeIngestionClient as any,
        dryRunService: fakeDryRunService as any,
        idempotencyService: fakeIdempotencyService as any,
        prisma: fakePrisma as any,
        jobEventsPublisher: fakeJobEventsPublisher as any,
        mcpClient: fakeMcpClient as any,
        backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
      },
    );

    expect(fakePrisma.job.update).toHaveBeenCalledWith({
      where: { id: 'job-1', status: { not: 'cancelled' }, areaPath: 'Project\\Area1' },
      data: expect.objectContaining({
        // t1 (no real caption) is dropped -- nothing to show, same rule
        // figureDescriptions already applies. Keyed by tableId, not a
        // 1-based array position -- a table chip already has the real id.
        tableDescriptions: [
          { tableId: 't0', caption: 'Summary of CubeADCS Variants' },
          { tableId: 't2', caption: 'Harness Details' },
        ],
      }),
    });
  });

  it('writes one DedupSkipAudit row per dedup_skip diff entry', async () => {
    fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
    fakeIngestionClient.level.mockResolvedValue({ nodes: [] });
    fakeDryRunService.diff.mockResolvedValue([
      { localId: 'n0', action: 'create', existingAdoId: null, similarity: null },
      { localId: 'n1', action: 'dedup_skip', existingAdoId: 42, similarity: 0.95 },
      { localId: 'n2', action: 'dedup_skip', existingAdoId: 43, similarity: 0.91 },
    ]);
    // Both matched ids confirmed still real in ADO -- verifyExistingAdoIdsStillExist
    // must leave these two dedup_skip entries untouched, same as before that
    // verification step existed.
    fakeMcpClient.getWorkItemsBatch.mockResolvedValueOnce([{ id: 42 }, { id: 43 }]);

    await runPipelineJob(
      { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'baseline', fileBuffer: Buffer.from(''), filename: 'x.txt' },
      {
        ingestionClient: fakeIngestionClient as any,
        dryRunService: fakeDryRunService as any,
        idempotencyService: fakeIdempotencyService as any,
        prisma: fakePrisma as any,
        jobEventsPublisher: fakeJobEventsPublisher as any,
        mcpClient: fakeMcpClient as any,
        backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
      },
    );

    expect(fakePrisma.dedupSkipAudit.createMany).toHaveBeenCalledWith({
      data: [
        { jobId: 'job-1', localId: 'n1', similarity: 0.95, existingAdoId: 42 },
        { jobId: 'job-1', localId: 'n2', similarity: 0.91, existingAdoId: 43 },
      ],
    });
  });

  it('does not call dedupSkipAudit.createMany when there are no dedup_skip entries', async () => {
    fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
    fakeIngestionClient.level.mockResolvedValue({ nodes: [] });
    fakeDryRunService.diff.mockResolvedValue([{ localId: 'n0', action: 'create', existingAdoId: null, similarity: null }]);

    await runPipelineJob(
      { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'baseline', fileBuffer: Buffer.from(''), filename: 'x.txt' },
      {
        ingestionClient: fakeIngestionClient as any,
        dryRunService: fakeDryRunService as any,
        idempotencyService: fakeIdempotencyService as any,
        prisma: fakePrisma as any,
        jobEventsPublisher: fakeJobEventsPublisher as any,
        mcpClient: fakeMcpClient as any,
        backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
      },
    );

    expect(fakePrisma.dedupSkipAudit.createMany).not.toHaveBeenCalled();
  });

  it("downgrades a reuse/dedup_skip match to create when verifyExistingAdoIdsStillExist proves the ADO item was deleted, and cleans up the stale IdempotencyMapping row for the downgraded reuse entry", async () => {
    fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
    fakeIngestionClient.level.mockResolvedValue({ nodes: [] });
    fakeDryRunService.diff.mockResolvedValue([
      { localId: 'n0', action: 'reuse', existingAdoId: 533, similarity: null }, // WI-533: deleted in ADO
      { localId: 'n1', action: 'dedup_skip', existingAdoId: 999, similarity: 0.93 }, // also deleted
      { localId: 'n2', action: 'reuse', existingAdoId: 42, similarity: null }, // still real
    ]);
    // Only 42 comes back -- 533 and 999 are confirmed gone.
    fakeMcpClient.getWorkItemsBatch.mockResolvedValueOnce([{ id: 42 }]);

    const result = await runPipelineJob(
      { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'baseline', fileBuffer: Buffer.from(''), filename: 'x.txt' },
      {
        ingestionClient: fakeIngestionClient as any,
        dryRunService: fakeDryRunService as any,
        idempotencyService: fakeIdempotencyService as any,
        prisma: fakePrisma as any,
        jobEventsPublisher: fakeJobEventsPublisher as any,
        mcpClient: fakeMcpClient as any,
        backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
      },
    );

    expect(result).toEqual([
      { localId: 'n0', action: 'create', existingAdoId: null, similarity: null , proposal: null },
      { localId: 'n1', action: 'create', existingAdoId: null, similarity: null , proposal: null },
      { localId: 'n2', action: 'reuse', existingAdoId: 42, similarity: null , proposal: null },
    ]);
    // Both downgraded entries get their stale match cleaned up: the reuse
    // entry (n0/533) via IdempotencyMapping deletion, the dedup_skip entry
    // (n1/999) via its Chroma vector entry -- the still-real entry (n2/42)
    // was never touched.
    expect(fakeIdempotencyService.deleteByAdoWorkItemId).toHaveBeenCalledTimes(1);
    expect(fakeIdempotencyService.deleteByAdoWorkItemId).toHaveBeenCalledWith(533);
    expect(fakeIngestionClient.deleteDedupEntry).toHaveBeenCalledTimes(1);
    expect(fakeIngestionClient.deleteDedupEntry).toHaveBeenCalledWith('999', 'Project\\Area1');
  });

  it('persists a structured ado_verification_failed WarningRecord (not a bare string) when verifyExistingAdoIdsStillExist itself throws', async () => {
    fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
    fakeIngestionClient.level.mockResolvedValue({ nodes: [] });
    fakeDryRunService.diff.mockResolvedValue([
      { localId: 'n0', action: 'reuse', existingAdoId: 533, similarity: null },
    ]);
    fakeMcpClient.getWorkItemsBatch.mockRejectedValueOnce(new Error('ADO unreachable'));

    await runPipelineJob(
      { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'baseline', fileBuffer: Buffer.from(''), filename: 'x.txt' },
      {
        ingestionClient: fakeIngestionClient as any,
        dryRunService: fakeDryRunService as any,
        idempotencyService: fakeIdempotencyService as any,
        prisma: fakePrisma as any,
        jobEventsPublisher: fakeJobEventsPublisher as any,
        mcpClient: fakeMcpClient as any,
        backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
      },
    );

    expect(fakePrisma.job.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          warnings: [
            expect.objectContaining({
              kind: 'ado_verification_failed',
              severity: 'pipeline_issue',
              nodeIds: [],
              raw: expect.stringContaining('ADO unreachable'),
            }),
          ],
        }),
      }),
    );
  });

  it('persists a structured figure_storage_failed WarningRecord when /ingest reports failed_figure_storage_ids', async () => {
    // Storage happens during /ingest, not /level -- a failed figureId can
    // never come back as one of tree.warnings (those only ever originate
    // from /level's response), so this is the orchestrator's own synthesis,
    // mirroring ado_verification_failed's precedent above.
    fakeIngestionClient.ingest.mockResolvedValue({ blocks: [], failed_figure_storage_ids: ['f12', 'f45'] });
    fakeIngestionClient.level.mockResolvedValue({ nodes: [] });
    fakeDryRunService.diff.mockResolvedValue([]);

    await runPipelineJob(
      { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'baseline', fileBuffer: Buffer.from(''), filename: 'x.txt' },
      {
        ingestionClient: fakeIngestionClient as any,
        dryRunService: fakeDryRunService as any,
        idempotencyService: fakeIdempotencyService as any,
        prisma: fakePrisma as any,
        jobEventsPublisher: fakeJobEventsPublisher as any,
        mcpClient: fakeMcpClient as any,
        backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
      },
    );

    expect(fakePrisma.job.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          warnings: [
            expect.objectContaining({
              kind: 'figure_storage_failed',
              severity: 'pipeline_issue',
              nodeIds: [],
              detail: { figureIds: ['f12', 'f45'] },
              raw: expect.stringContaining('f12'),
            }),
          ],
        }),
      }),
    );
  });

  it('persists a figure_caption_failed warning naming the figures whose vision call failed', async () => {
    fakeIngestionClient.ingest.mockResolvedValue({
      blocks: [],
      figures: [
        { id: 'f1', caption: 'A diagram.', name: null, caption_status: null },
        { id: 'f2', caption: null, name: null, caption_status: 'vision_failed' },
        { id: 'f3', caption: null, name: null, caption_status: 'insignificant' },
        { id: 'f4', caption: null, name: null, caption_status: 'vision_failed' },
      ],
    });
    fakeIngestionClient.level.mockResolvedValue({ nodes: [] });
    fakeDryRunService.diff.mockResolvedValue([]);

    await runPipelineJob(
      { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'baseline', fileBuffer: Buffer.from(''), filename: 'x.txt' },
      {
        ingestionClient: fakeIngestionClient as any,
        dryRunService: fakeDryRunService as any,
        idempotencyService: fakeIdempotencyService as any,
        prisma: fakePrisma as any,
        jobEventsPublisher: fakeJobEventsPublisher as any,
        mcpClient: fakeMcpClient as any,
        backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
      },
    );

    expect(fakePrisma.job.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          warnings: [
            expect.objectContaining({
              kind: 'figure_caption_failed',
              severity: 'needs_review',
              detail: { figureIds: ['f2', 'f4'] },
            }),
          ],
        }),
      }),
    );
  });

  describe('job result cache: the same inputs give the identical stored result', () => {
    const cacheStore = () => {
      const data = new Map<string, string>();
      return { get: async (k: string) => data.get(k) ?? null, set: async (k: string, v: string) => { data.set(k, v); return 'OK'; } };
    };
    const survey = (id: string) => ({ id, areaPath: 'Project\\Area1', adoProject: 'Project', userId: 'user-1', mode: 'survey' as const, model: 'claude-opus-4-8', fileBuffer: Buffer.from('same file'), filename: 'x.txt' });
    const deps = (resultCache: JobResultCache, kbRows: { id: string; ingestedAt: Date }[] = []) => ({
      ingestionClient: fakeIngestionClient as any,
      dryRunService: fakeDryRunService as any,
      idempotencyService: fakeIdempotencyService as any,
      prisma: { ...fakePrisma, ingestedDocument: { findMany: jest.fn().mockResolvedValue(kbRows) } } as any,
      jobEventsPublisher: fakeJobEventsPublisher as any,
      mcpClient: fakeMcpClient as any,
      backfillService: fakeBackfillService as any,
      adoCredentialResolver: fakeAdoCredentialResolver as any,
      defaultLlmModel: 'gemma4:12b',
      resultCache,
    });
    beforeEach(() => {
      fakeIngestionClient.cacheScope.mockResolvedValue({ ingestion: '0.3.15', profile: 'p1' });
      fakeIngestionClient.ingest.mockResolvedValue({ blocks: [{ id: 'b0' }], figures: [] });
      fakeIngestionClient.level.mockResolvedValue({ nodes: [{ local_id: 'n0', source_ref: {}, fidelity_hash: 'h', customer_id: null }], warnings: [] });
      fakeDryRunService.diff.mockResolvedValue([{ localId: 'n0', action: 'create', existingAdoId: null }]);
    });

    it('a job built from a claimed structure reading never reads or stores the result cache (SSE)', async () => {
      const cache = new JobResultCache(cacheStore(), 'code-1');
      const reading = { structureReading: { session_id: 's', model: 'claude-opus-4-8', contract: { requirements: [] } } };
      await runPipelineJob(survey('job-1'), deps(cache)); // a legacy result of the same file is stored
      fakeIngestionClient.level.mockClear();
      await runPipelineJob({ ...survey('job-2'), ...reading }, deps(cache));
      await runPipelineJob({ ...survey('job-3'), ...reading }, deps(cache));
      expect(fakeIngestionClient.level).toHaveBeenCalledTimes(2); // neither the legacy result nor its own is served
    });

    it('a canonical job over a file imported before holds its uncoded unmatched items as identity_unreconciled; a legacy job never does', async () => {
      const reading = { structureReading: { session_id: 's', model: 'claude-opus-4-8', contract: { requirements: [] } } };
      const diff = [
        { localId: 'old', type: 'Requirement', action: 'reuse', existingAdoId: 9, customerId: null, statement: 'Written before.', title: 'Written before.', description: 'Written before.' },
        { localId: 'new', type: 'Requirement', action: 'create', existingAdoId: null, customerId: null, statement: 'Not matched.', title: 'Not matched.', description: 'The unit shall start.' },
      ];
      fakeDryRunService.diff.mockResolvedValue(diff);
      // A canonical tree: its requirements carry their statement.
      fakeIngestionClient.level.mockResolvedValue({ nodes: [{ local_id: 'new', source_ref: {}, fidelity_hash: 'h', customer_id: null, statement: 'Not matched.' }], warnings: [] });
      fakeMcpClient.getWorkItemsBatch.mockResolvedValue([{ id: 9, fields: {} }]); // the reused item still exists
      const savedWarnings = () => fakePrisma.job.update.mock.calls.map(([arg]: any[]) => arg?.data?.warnings).filter(Boolean).flat();

      const canonicalDeps = deps(new JobResultCache(cacheStore(), 'code-1'));
      canonicalDeps.mcpClient = { ...fakeMcpClient, discoverWorkItemTypeCategories: jest.fn().mockResolvedValue([]) } as any;
      await runPipelineJob({ ...survey('job-c'), ...reading }, canonicalDeps);
      expect(savedWarnings()).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'identity_unreconciled', nodeIds: ['new'] })]));

      fakePrisma.job.update.mockClear();
      fakeIngestionClient.level.mockResolvedValue({ nodes: [{ local_id: 'new', source_ref: {}, fidelity_hash: 'h', customer_id: null }], warnings: [] });
      fakeDryRunService.diff.mockResolvedValue(diff.map((e) => ({ ...e, statement: undefined })));
      await runPipelineJob(survey('job-l'), deps(new JobResultCache(cacheStore(), 'code-1')));
      expect(savedWarnings().some((w: any) => w.kind === 'identity_unreconciled')).toBe(false);
      fakeMcpClient.getWorkItemsBatch.mockResolvedValue([]);
    });

    it('a second identical job reuses the stored document and tree and calls neither ingest nor level', async () => {
      const cache = new JobResultCache(cacheStore(), 'code-1');
      const first = await runPipelineJob(survey('job-1'), deps(cache));
      expect(fakeIngestionClient.ingest).toHaveBeenCalledTimes(1);
      expect(fakeIngestionClient.level).toHaveBeenCalledTimes(1);

      fakeIngestionClient.level.mockResolvedValue({ nodes: [{ local_id: 'DIFFERENT', source_ref: {}, fidelity_hash: 'x', customer_id: null }] });
      const second = await runPipelineJob(survey('job-2'), deps(cache));
      expect(fakeIngestionClient.ingest).toHaveBeenCalledTimes(1);
      expect(fakeIngestionClient.level).toHaveBeenCalledTimes(1);
      expect(second).toEqual(first);
    });

    describe('figure images ride along with a cached result', () => {
      const figureDoc = { blocks: [{ id: 'b0' }], figures: [{ id: 'f0', caption: 'a caption', caption_status: 'ok' }, { id: 'f1', caption: 'another', caption_status: 'ok' }] };
      // An in-memory JobFigureFile table: /ingest of the first job wrote its rows, as ingestion's store call does.
      const figureTable = (seed: { jobId: string; figureId: string; bytes: Buffer; mimeType: string }[]) => {
        const rows = [...seed];
        return {
          rows,
          // The worker's prune step: delete this job's rows whose figure is not in `notIn`.
          deleteMany: jest.fn(async ({ where }: any) => {
            for (let i = rows.length - 1; i >= 0; i -= 1) {
              if (rows[i].jobId === where.jobId && !(where.figureId?.notIn ?? []).includes(rows[i].figureId)) rows.splice(i, 1);
            }
          }),
          findMany: jest.fn(async ({ where }: any) => rows.filter((r) => r.jobId === where.jobId && (!where.figureId?.in || where.figureId.in.includes(r.figureId)))),
          createMany: jest.fn(async ({ data }: any) => { rows.push(...data); return { count: data.length }; }),
          findUnique: jest.fn(async ({ where }: any) => rows.find((r) => r.jobId === where.jobId_figureId.jobId && r.figureId === where.jobId_figureId.figureId) ?? null),
        };
      };
      const withFigures = (cache: JobResultCache, table: ReturnType<typeof figureTable>) => {
        const d = deps(cache);
        return { ...d, prisma: { ...d.prisma, jobFigureFile: table } as any };
      };
      const seed = [
        { jobId: 'job-1', figureId: 'f0', bytes: Buffer.from([1, 2, 3]), mimeType: 'image/png' },
        { jobId: 'job-1', figureId: 'f1', bytes: Buffer.from([4, 5]), mimeType: 'image/jpeg' },
      ];
      beforeEach(() => fakeIngestionClient.ingest.mockResolvedValue(figureDoc));

      it('a hit copies the source job figure rows to the new job, bytes and types intact, and the figure is then readable there', async () => {
        const table = figureTable(seed);
        const cache = new JobResultCache(cacheStore(), 'code-1');
        await runPipelineJob(survey('job-1'), withFigures(cache, table));
        await runPipelineJob(survey('job-2'), withFigures(cache, table));
        expect(fakeIngestionClient.ingest).toHaveBeenCalledTimes(1);
        const copied = table.rows.filter((r) => r.jobId === 'job-2');
        expect(copied.map((r) => [r.figureId, [...r.bytes], r.mimeType])).toEqual([['f0', [1, 2, 3], 'image/png'], ['f1', [4, 5], 'image/jpeg']]);
        expect(await table.findUnique({ where: { jobId_figureId: { jobId: 'job-2', figureId: 'f1' } } })).not.toBeNull();
      });

      it('a hit whose source job no longer has figure rows runs fully instead of serving a result with no images', async () => {
        const table = figureTable(seed);
        const cache = new JobResultCache(cacheStore(), 'code-1');
        await runPipelineJob(survey('job-1'), withFigures(cache, table));
        table.rows.length = 0; // retention removed the source job's figures
        await runPipelineJob(survey('job-2'), withFigures(cache, table));
        expect(fakeIngestionClient.ingest).toHaveBeenCalledTimes(2);
        expect(fakeIngestionClient.level).toHaveBeenCalledTimes(2);
      });

      it('an entry stored before sourceJobId existed counts as a miss when its document has figures', async () => {
        const table = figureTable(seed);
        const store = cacheStore();
        const cache = new JobResultCache(store, 'code-1');
        await runPipelineJob(survey('job-1'), withFigures(cache, table));
        const key = cache.keyFor({ fileHash: crypto.createHash('sha256').update('same file').digest('hex'), userId: 'user-1', model: 'claude-opus-4-8', mode: 'survey', kbVersion: 'no-kb', ingestionVersion: '0.3.15', profileVersion: 'p1' });
        const stored = await cache.lookup(key);
        expect(stored?.sourceJobId).toBe('job-1');
        await cache.save(key, { ...stored!, sourceJobId: undefined });
        await runPipelineJob(survey('job-2'), withFigures(cache, table));
        expect(fakeIngestionClient.ingest).toHaveBeenCalledTimes(2);
      });

      it('only the figures the stored result needs are read from the source job, not every row with its bytes', async () => {
        const table = figureTable([...seed, { jobId: 'job-1', figureId: 'f9', bytes: Buffer.alloc(1000), mimeType: 'image/png' }]);
        const cache = new JobResultCache(cacheStore(), 'code-1');
        await runPipelineJob(survey('job-1'), withFigures(cache, table));
        table.findMany.mockClear();
        await runPipelineJob(survey('job-2'), withFigures(cache, table));
        expect(table.findMany).toHaveBeenCalledWith({ where: { jobId: 'job-1', figureId: { in: ['f0', 'f1'] } } });
        expect(table.rows.filter((r) => r.jobId === 'job-2').map((r) => r.figureId)).toEqual(['f0', 'f1']);
      });

      it('a source job that lost some of the figures its tree needs (attached and deleted by confirm) is a miss, not a partial copy', async () => {
        const table = figureTable(seed);
        const cache = new JobResultCache(cacheStore(), 'code-1');
        await runPipelineJob(survey('job-1'), withFigures(cache, table));
        table.rows.splice(table.rows.findIndex((r) => r.jobId === 'job-1' && r.figureId === 'f1'), 1);
        await runPipelineJob(survey('job-2'), withFigures(cache, table));
        expect(fakeIngestionClient.ingest).toHaveBeenCalledTimes(2);
        expect(fakeIngestionClient.level).toHaveBeenCalledTimes(2);
      });

      it('figures the first job pruned as unreferenced are not needed: the hit copies what the tree uses and still hits', async () => {
        fakeIngestionClient.ingest.mockResolvedValue({ blocks: [], figures: [{ id: 'f0', caption: 'c', caption_status: 'ok' }, { id: 'f1', caption: null, caption_status: 'insignificant' }] });
        const table = figureTable(seed);
        const cache = new JobResultCache(cacheStore(), 'code-1');
        await runPipelineJob(survey('job-1'), withFigures(cache, table));
        expect(table.rows.filter((r) => r.jobId === 'job-1').map((r) => r.figureId)).toEqual(['f0']);
        await runPipelineJob(survey('job-2'), withFigures(cache, table));
        expect(fakeIngestionClient.ingest).toHaveBeenCalledTimes(1);
        expect(table.rows.filter((r) => r.jobId === 'job-2').map((r) => r.figureId)).toEqual(['f0']);
      });

      it('a document whose figures never stored a row (nothing to serve) still hits the cache', async () => {
        fakeIngestionClient.ingest.mockResolvedValue({ blocks: [], figures: [{ id: 'f0', caption: null, caption_status: 'insignificant' }], failed_figure_storage_ids: ['f0'] });
        const table = figureTable([]);
        const cache = new JobResultCache(cacheStore(), 'code-1');
        await runPipelineJob(survey('job-1'), withFigures(cache, table));
        await runPipelineJob(survey('job-2'), withFigures(cache, table));
        expect(fakeIngestionClient.ingest).toHaveBeenCalledTimes(1);
        expect(fakeIngestionClient.level).toHaveBeenCalledTimes(1);
      });

      it('an entry that does not say which figures it needs counts as a miss when its document has figures', async () => {
        const table = figureTable(seed);
        const store = cacheStore();
        const cache = new JobResultCache(store, 'code-1');
        await runPipelineJob(survey('job-1'), withFigures(cache, table));
        const key = cache.keyFor({ fileHash: crypto.createHash('sha256').update('same file').digest('hex'), userId: 'user-1', model: 'claude-opus-4-8', mode: 'survey', kbVersion: 'no-kb', ingestionVersion: '0.3.15', profileVersion: 'p1' });
        const stored = await cache.lookup(key);
        expect(stored?.figureIds).toEqual(['f0', 'f1']);
        await cache.save(key, { ...stored!, figureIds: undefined });
        await runPipelineJob(survey('job-2'), withFigures(cache, table));
        expect(fakeIngestionClient.ingest).toHaveBeenCalledTimes(2);
      });

      it('a document without figures never touches the figure table', async () => {
        fakeIngestionClient.ingest.mockResolvedValue({ blocks: [{ id: 'b0' }], figures: [] });
        const table = figureTable([]);
        const cache = new JobResultCache(cacheStore(), 'code-1');
        await runPipelineJob(survey('job-1'), withFigures(cache, table));
        await runPipelineJob(survey('job-2'), withFigures(cache, table));
        expect(fakeIngestionClient.ingest).toHaveBeenCalledTimes(1);
        expect(table.findMany).not.toHaveBeenCalled();
        expect(table.createMany).not.toHaveBeenCalled();
      });
    });

    describe('the worker leaves a trace in the log', () => {
      let info: jest.SpyInstance;
      beforeEach(() => { info = jest.spyOn(console, 'info').mockImplementation(() => undefined); });
      afterEach(() => info.mockRestore());
      const lines = () => info.mock.calls.map((c) => String(c[0]));
      const figureTable = (rows: any[]) => ({
        deleteMany: jest.fn(),
        findMany: jest.fn(async ({ where }: any) => rows.filter((r) => r.jobId === where.jobId)),
        createMany: jest.fn(async ({ data }: any) => { rows.push(...data); return { count: data.length }; }),
      });

      it('logs the job start with its mode and model, and the /level start and finish with duration and node count', async () => {
        const cache = new JobResultCache(cacheStore(), 'code-1');
        await runPipelineJob(survey('job-1'), deps(cache));
        expect(lines()).toContain('Job job-1: started (mode survey, model claude-opus-4-8)');
        expect(lines()).toContain('Job job-1: /level started');
        expect(lines().find((l) => l.startsWith('Job job-1: /level finished'))).toMatch(/^Job job-1: \/level finished in \d+ ms, 1 nodes$/);
      });

      it('logs why a job missed the cache, and that it hit it', async () => {
        const cache = new JobResultCache(cacheStore(), 'code-1');
        await runPipelineJob(survey('job-1'), deps(cache));
        expect(lines()).toContain('Job job-1: no stored result for these inputs, running in full');
        await runPipelineJob(survey('job-2'), deps(cache));
        expect(lines()).toContain('Job job-2: reusing the stored result of an identical earlier job');
        expect(lines().some((l) => l.startsWith('Job job-2: /level'))).toBe(false);
      });

      it.each([
        ['no_user', { userId: null }, {}],
        ['no_factory', {}, {}],
        ['resolve_failed', {}, { openWebUiClientFactory: { getClientFor: jest.fn().mockRejectedValue(new Error('vault down')) } }],
      ])('logs why the job ran on the default chat model: %s', async (reason, jobExtra, depsExtra) => {
        const cache = new JobResultCache(cacheStore(), 'code-1');
        await runPipelineJob({ ...survey('job-fb'), model: undefined, ...jobExtra } as any, { ...deps(cache), ...depsExtra } as any);
        expect(lines()).toContain(`Job job-fb: no model chosen, using the default chat model gemma4:12b (reason ${reason})`);
      });

      it('summarizes the dedup checks of a job: how many, how long they took, and what they decided', async () => {
        fakeIngestionClient.checkDuplicate.mockResolvedValue({ isDuplicate: false, matchedItemId: null, similarity: null });
        fakeDryRunService.diff.mockImplementation(async (_inputs: unknown, _idem: unknown, dedupCheck: (t: string, ti: string, a: string) => Promise<unknown>) => {
          await Promise.all([dedupCheck('a', 'a', 'P'), dedupCheck('b', 'b', 'P'), dedupCheck('c', 'c', 'P')]);
          return [{ localId: 'n0', action: 'create' }, { localId: 'n1', action: 'create' }, { localId: 'n2', action: 'reuse' }];
        });
        await runPipelineJob(survey('job-dd'), deps(new JobResultCache(cacheStore(), 'code-1')));
        const line = lines().find((l) => l.startsWith('Job job-dd: dedup check'));
        expect(line).toMatch(/^Job job-dd: dedup check n=3 p50=\d+ p90=\d+ max=\d+ ms, total=\d+ ms, actions create=2 reuse=1$/);
      });

      it('logs that the cache was not consulted when the ingestion scope cannot be read', async () => {
        fakeIngestionClient.cacheScope.mockResolvedValue(null);
        await runPipelineJob(survey('job-1'), deps(new JobResultCache(cacheStore(), 'code-1')));
        expect(lines()).toContain('Job job-1: result cache not consulted (knowledge base or ingestion scope unreadable), running in full');
      });

      it('logs the figure rows copied on a hit, and a hit turned into a miss because the source figures are gone', async () => {
        const rows: any[] = [{ jobId: 'job-1', figureId: 'f0', bytes: Buffer.from([1]), mimeType: 'image/png' }];
        fakeIngestionClient.ingest.mockResolvedValue({ blocks: [], figures: [{ id: 'f0', caption: 'c', caption_status: 'ok' }] });
        const cache = new JobResultCache(cacheStore(), 'code-1');
        const d = deps(cache);
        const withTable = { ...d, prisma: { ...d.prisma, jobFigureFile: figureTable(rows) } as any };
        await runPipelineJob(survey('job-1'), withTable);
        await runPipelineJob(survey('job-2'), withTable);
        expect(lines().find((l) => l.startsWith('Job job-2: copied 1 figure rows from job job-1 in '))).toMatch(/ in \d+ ms$/);
        rows.length = 0;
        await runPipelineJob(survey('job-3'), withTable);
        expect(lines()).toContain('Job job-3: the figure rows the stored result needs are no longer available, running in full');
      });
    });

    describe('the run map of a job served from the cache', () => {
      const progressService = { track: jest.fn().mockResolvedValue(undefined), record: jest.fn(), finish: jest.fn() };
      const withMap = (cache: JobResultCache, publishDocumentMap: jest.Mock, extra: object = { progressService }) => ({
        ...deps(cache),
        ...extra,
        ingestionClient: { ...fakeIngestionClient, publishDocumentMap } as any,
      });

      it('a hit asks ingestion to publish the map from the cached document, for the new job', async () => {
        const publish = jest.fn().mockResolvedValue(true);
        const cache = new JobResultCache(cacheStore(), 'code-1');
        await runPipelineJob(survey('job-1'), withMap(cache, publish));
        expect(publish).not.toHaveBeenCalled(); // a full run: /ingest publishes it itself
        await runPipelineJob(survey('job-2'), withMap(cache, publish));
        expect(publish).toHaveBeenCalledTimes(1);
        expect(publish).toHaveBeenCalledWith(expect.objectContaining({ blocks: [{ id: 'b0' }] }), 'job-2');
      });

      it('without live progress configured, nothing is published', async () => {
        const publish = jest.fn().mockResolvedValue(true);
        const cache = new JobResultCache(cacheStore(), 'code-1');
        await runPipelineJob(survey('job-1'), withMap(cache, publish, {}));
        await runPipelineJob(survey('job-2'), withMap(cache, publish, {}));
        expect(publish).not.toHaveBeenCalled();
      });

      it('a failing publish never fails the job', async () => {
        const publish = jest.fn().mockRejectedValue(new Error('ingestion down'));
        const cache = new JobResultCache(cacheStore(), 'code-1');
        await runPipelineJob(survey('job-1'), withMap(cache, publish));
        await expect(runPipelineJob(survey('job-2'), withMap(cache, publish))).resolves.toBeDefined();
      });
    });

    it('a changed knowledge base, model or file runs the pipeline again', async () => {
      const cache = new JobResultCache(cacheStore(), 'code-1');
      await runPipelineJob(survey('job-1'), deps(cache, [{ id: 'd1', ingestedAt: new Date('2026-10-01') }]));
      await runPipelineJob(survey('job-2'), deps(cache, [{ id: 'd1', ingestedAt: new Date('2026-10-01') }, { id: 'd2', ingestedAt: new Date('2026-10-02') }]));
      await runPipelineJob({ ...survey('job-3'), model: 'OpenAI/gpt-5.6-terra' }, deps(cache, [{ id: 'd1', ingestedAt: new Date('2026-10-01') }]));
      await runPipelineJob({ ...survey('job-4'), fileBuffer: Buffer.from('another file') }, deps(cache, [{ id: 'd1', ingestedAt: new Date('2026-10-01') }]));
      expect(fakeIngestionClient.level).toHaveBeenCalledTimes(4);
    });

    it('a different link-type catalog is a full miss: the cached tree has links for another catalog and the document may need images its source job pruned', async () => {
      const cache = new JobResultCache(cacheStore(), 'code-1');
      await runPipelineJob(survey('job-1'), deps(cache));
      fakeMcpClient.discoverLinkTypes.mockResolvedValueOnce([{ referenceName: 'Custom.Covers', name: 'Covers' }]);
      await runPipelineJob(survey('job-2'), deps(cache));
      expect(fakeIngestionClient.ingest).toHaveBeenCalledTimes(2);
      expect(fakeIngestionClient.level).toHaveBeenCalledTimes(2);
    });

    it.each(['scoring_failed', 'trace_links_partial', 'items_lost', 'conflict_judgment_skipped'])(
      'does not store a result that carries a %s warning, so a rerun can do better',
      async (kind) => {
        const cache = new JobResultCache(cacheStore(), 'code-1');
        fakeIngestionClient.level.mockResolvedValue({
          nodes: [{ local_id: 'n0', source_ref: {}, fidelity_hash: 'h', customer_id: null }],
          warnings: [{ kind, severity: 'needs_review', node_ids: [], detail: {}, raw: 'x' }],
        });
        await runPipelineJob(survey('job-1'), deps(cache));
        await runPipelineJob(survey('job-2'), deps(cache));
        expect(fakeIngestionClient.level).toHaveBeenCalledTimes(2);
      },
    );

    it('does not store a result whose document has a figure without a caption', async () => {
      const cache = new JobResultCache(cacheStore(), 'code-1');
      fakeIngestionClient.ingest.mockResolvedValue({ blocks: [{ id: 'b0' }], figures: [{ id: 'f1', caption_status: 'vision_failed' }] });
      await runPipelineJob(survey('job-1'), deps(cache));
      await runPipelineJob(survey('job-2'), deps(cache));
      expect(fakeIngestionClient.level).toHaveBeenCalledTimes(2);
    });

    it('a new ingestion build or a rebuilt KB profile runs the pipeline again instead of serving the old tree', async () => {
      const cache = new JobResultCache(cacheStore(), 'code-1');
      await runPipelineJob(survey('job-1'), deps(cache));
      fakeIngestionClient.cacheScope.mockResolvedValue({ ingestion: '0.3.16', profile: 'p1' });
      await runPipelineJob(survey('job-2'), deps(cache));
      expect(fakeIngestionClient.level).toHaveBeenCalledTimes(2);
      fakeIngestionClient.cacheScope.mockResolvedValue({ ingestion: '0.3.16', profile: 'p2' });
      await runPipelineJob(survey('job-3'), deps(cache));
      expect(fakeIngestionClient.level).toHaveBeenCalledTimes(3);
      await runPipelineJob(survey('job-4'), deps(cache)); // the same scope as job-3: now it is served
      expect(fakeIngestionClient.level).toHaveBeenCalledTimes(3);
    });

    // /level reports (through the out parameter of ingestionClient.level) which rubric it scored with.
    const levelScoredWith = (info: { rubricVersion?: string | null; degraded?: boolean }) =>
      fakeIngestionClient.level.mockImplementation(async (...args: unknown[]) => {
        Object.assign(args[7] as object, info);
        return { nodes: [{ local_id: 'n0', source_ref: {}, fidelity_hash: 'h', customer_id: null }], warnings: [] };
      });

    it('a profile built DURING the first job is the rubric the result is stored under, so the second identical job is served', async () => {
      const cache = new JobResultCache(cacheStore(), 'code-1');
      fakeIngestionClient.cacheScope.mockResolvedValueOnce({ ingestion: '0.3.15', profile: 'default-rubric-1' }); // before: no profile yet
      levelScoredWith({ rubricVersion: 'p-built-by-job-1' });
      await runPipelineJob(survey('job-1'), deps(cache));
      fakeIngestionClient.cacheScope.mockResolvedValue({ ingestion: '0.3.15', profile: 'p-built-by-job-1' }); // now it exists
      await runPipelineJob(survey('job-2'), deps(cache));
      expect(fakeIngestionClient.level).toHaveBeenCalledTimes(1);
    });

    it('a result is stored under the rubric it was scored with, not the one the user has by the time the job ends', async () => {
      const cache = new JobResultCache(cacheStore(), 'code-1');
      fakeIngestionClient.cacheScope.mockResolvedValue({ ingestion: '0.3.15', profile: 'p1' });
      levelScoredWith({ rubricVersion: 'p1' });
      await runPipelineJob(survey('job-1'), deps(cache));
      // while job-1 ran the user pinned a category: the rubric is now p2 and the next job must not be served the p1 result
      fakeIngestionClient.cacheScope.mockResolvedValue({ ingestion: '0.3.15', profile: 'p2' });
      levelScoredWith({ rubricVersion: 'p2' });
      await runPipelineJob(survey('job-2'), deps(cache));
      expect(fakeIngestionClient.level).toHaveBeenCalledTimes(2);
    });

    it('a job that did not get its rubric (the build failed) is not stored, so the next identical job tries again', async () => {
      const cache = new JobResultCache(cacheStore(), 'code-1');
      levelScoredWith({ rubricVersion: 'default-rubric-1', degraded: true });
      await runPipelineJob(survey('job-1'), deps(cache));
      await runPipelineJob(survey('job-2'), deps(cache));
      expect(fakeIngestionClient.level).toHaveBeenCalledTimes(2);
    });

    it('an ingestion that does not report the rubric (older build) is stored under the scope read before the job', async () => {
      const cache = new JobResultCache(cacheStore(), 'code-1');
      await runPipelineJob(survey('job-1'), deps(cache));
      await runPipelineJob(survey('job-2'), deps(cache));
      expect(fakeIngestionClient.level).toHaveBeenCalledTimes(1);
    });

    it('caches nothing when the scope cannot be read, and the job still runs', async () => {
      const cache = new JobResultCache(cacheStore(), 'code-1');
      fakeIngestionClient.cacheScope.mockResolvedValue(null);
      await runPipelineJob(survey('job-1'), deps(cache));
      await runPipelineJob(survey('job-2'), deps(cache));
      expect(fakeIngestionClient.level).toHaveBeenCalledTimes(2);
    });

    it('a run that reused a saved overview still stores its own result, so reusing an overview is never mistaken for a degraded run', async () => {
      const cache = new JobResultCache(cacheStore(), 'code-1');
      fakePrimerCacheRedis.get.mockResolvedValue('saved overview');
      const withPrimer = () => ({
        ...deps(cache),
        openWebUiClientFactory: { getClientFor: jest.fn().mockResolvedValue(fakeOpenWebUiClient) } as any,
        primerCacheRedis: fakePrimerCacheRedis as any,
      });
      await runPipelineJob(survey('job-1'), withPrimer());
      // The overview was reused (the informational warning is on the job)...
      const written = fakePrisma.job.update.mock.calls.map((c: any[]) => c[0]?.data?.warnings).filter(Boolean).flat();
      expect(written.some((w: any) => w.kind === 'overview_reused')).toBe(true);
      // ...and that did not stop the result being stored: an identical job is served without ingesting or levelling again.
      await runPipelineJob(survey('job-2'), withPrimer());
      expect(fakeIngestionClient.level).toHaveBeenCalledTimes(1);
    });

    it('does not cache or reuse a BASELINE job (it has no model variance to remove)', async () => {
      const cache = new JobResultCache(cacheStore(), 'code-1');
      await runPipelineJob({ ...survey('job-1'), mode: 'baseline' as const }, deps(cache));
      await runPipelineJob({ ...survey('job-2'), mode: 'baseline' as const }, deps(cache));
      expect(fakeIngestionClient.level).toHaveBeenCalledTimes(2);
    });
  });

  it('never fails the job when the stale-mapping cleanup call itself throws', async () => {
    fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
    fakeIngestionClient.level.mockResolvedValue({ nodes: [] });
    fakeDryRunService.diff.mockResolvedValue([
      { localId: 'n0', action: 'reuse', existingAdoId: 533, similarity: null },
      { localId: 'n1', action: 'dedup_skip', existingAdoId: 999, similarity: 0.93 },
    ]);
    fakeMcpClient.getWorkItemsBatch.mockResolvedValueOnce([]);
    fakeIdempotencyService.deleteByAdoWorkItemId.mockRejectedValueOnce(new Error('DB unreachable'));
    fakeIngestionClient.deleteDedupEntry.mockRejectedValueOnce(new Error('Ingestion unreachable'));

    const result = await runPipelineJob(
      { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'baseline', fileBuffer: Buffer.from(''), filename: 'x.txt' },
      {
        ingestionClient: fakeIngestionClient as any,
        dryRunService: fakeDryRunService as any,
        idempotencyService: fakeIdempotencyService as any,
        prisma: fakePrisma as any,
        jobEventsPublisher: fakeJobEventsPublisher as any,
        mcpClient: fakeMcpClient as any,
        backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
      },
    );

    expect(result).toEqual([
      { localId: 'n0', action: 'create', existingAdoId: null, similarity: null , proposal: null },
      { localId: 'n1', action: 'create', existingAdoId: null, similarity: null , proposal: null },
    ]);
    expect(fakePrisma.job.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'diff_ready' }) }),
    );
  });

  describe('cooperative cancellation', () => {
    it('stops right after level() resolves when the job was cancelled while running, without persisting a diff or setting status to failed', async () => {
      fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
      fakeIngestionClient.level.mockResolvedValue({ nodes: [{ local_id: 'n0', fidelity_hash: 'h', customer_id: null }] });
      fakePrisma.job.findUnique.mockResolvedValue({ status: 'cancelled' });

      const result = await runPipelineJob(
        { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'baseline', fileBuffer: Buffer.from(''), filename: 'x.txt' },
        {
          ingestionClient: fakeIngestionClient as any,
          dryRunService: fakeDryRunService as any,
          idempotencyService: fakeIdempotencyService as any,
          prisma: fakePrisma as any,
          jobEventsPublisher: fakeJobEventsPublisher as any,
          mcpClient: fakeMcpClient as any,
          backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
        },
      );

      expect(result).toEqual([]);
      expect(fakeDryRunService.diff).not.toHaveBeenCalled();
      // The only job.update call is the earlier 'running' transition --
      // status must never be forced back to 'failed' for a cancellation.
      expect(fakePrisma.job.update).not.toHaveBeenCalledWith(expect.objectContaining({ data: { status: 'failed' } }));
      expect(fakeJobEventsPublisher.publish).toHaveBeenCalledWith('job-1', 'cancelled');
      expect(fakePrisma.auditEntry.create).toHaveBeenCalledWith({
        data: { jobId: 'job-1', message: 'Pipeline stopped: job was cancelled' },
      });
    });

    it('aborts an in-flight ingest as soon as the job is cancelled and ends as cancelled, not failed', async () => {
      let ingestSignal: AbortSignal | undefined;
      let ingestStarted = false;
      fakeIngestionClient.ingest.mockImplementation(
        (...args: unknown[]) =>
          new Promise((_resolve, reject) => {
            ingestStarted = true;
            ingestSignal = args[10] as AbortSignal;
            ingestSignal.addEventListener('abort', () => reject(new Error('This operation was aborted')));
          }),
      );
      fakePrisma.job.findUnique.mockImplementation(async () => ({ status: ingestStarted ? 'cancelled' : 'running' }));

      const result = await runPipelineJob(
        { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'baseline', fileBuffer: Buffer.from(''), filename: 'x.txt' },
        {
          ingestionClient: fakeIngestionClient as any,
          dryRunService: fakeDryRunService as any,
          idempotencyService: fakeIdempotencyService as any,
          prisma: fakePrisma as any,
          jobEventsPublisher: fakeJobEventsPublisher as any,
          mcpClient: fakeMcpClient as any,
          backfillService: fakeBackfillService as any,
          adoCredentialResolver: fakeAdoCredentialResolver as any,
          defaultLlmModel: 'gemma4:12b',
          cancelPollMs: 20,
        },
      );

      expect(result).toEqual([]);
      expect(ingestSignal?.aborted).toBe(true);
      expect(fakeIngestionClient.level).not.toHaveBeenCalled();
      expect(fakePrisma.job.update).not.toHaveBeenCalledWith(expect.objectContaining({ data: { status: 'failed' } }));
      expect(fakeJobEventsPublisher.publish).toHaveBeenCalledWith('job-1', 'cancelled');
    });

    it('aborts an in-flight level call as soon as the job is cancelled, so ingestion stops calling the model', async () => {
      // The /level call is the long one (a SURVEY run's scoring): a cancel that waited for it to return kept the model busy for its whole length.
      let levelSignal: AbortSignal | undefined;
      let levelStarted = false;
      fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
      fakeIngestionClient.level.mockImplementation(
        (...args: unknown[]) =>
          new Promise((_resolve, reject) => {
            levelStarted = true;
            levelSignal = args[8] as AbortSignal;
            levelSignal.addEventListener('abort', () => reject(new Error('This operation was aborted')));
          }),
      );
      fakePrisma.job.findUnique.mockImplementation(async () => ({ status: levelStarted ? 'cancelled' : 'running' }));

      const result = await runPipelineJob(
        { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'survey', fileBuffer: Buffer.from(''), filename: 'x.txt' },
        {
          ingestionClient: fakeIngestionClient as any,
          dryRunService: fakeDryRunService as any,
          idempotencyService: fakeIdempotencyService as any,
          prisma: fakePrisma as any,
          jobEventsPublisher: fakeJobEventsPublisher as any,
          mcpClient: fakeMcpClient as any,
          backfillService: fakeBackfillService as any,
          adoCredentialResolver: fakeAdoCredentialResolver as any,
          defaultLlmModel: 'gemma4:12b',
          cancelPollMs: 20,
        },
      );

      expect(result).toEqual([]);
      expect(levelSignal?.aborted).toBe(true);
      expect(fakeDryRunService.diff).not.toHaveBeenCalled();
      expect(fakePrisma.job.update).not.toHaveBeenCalledWith(expect.objectContaining({ data: { status: 'failed' } }));
      expect(fakeJobEventsPublisher.publish).toHaveBeenCalledWith('job-1', 'cancelled');
    });

    it('stops watching for a cancel once the ingest has finished', async () => {
      fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
      fakeIngestionClient.level.mockResolvedValue({ nodes: [{ local_id: 'n0', fidelity_hash: 'h', customer_id: null }] });
      fakeDryRunService.diff.mockResolvedValue([{ localId: 'n0', action: 'create', existingAdoId: null }]);
      fakePrisma.job.findUnique.mockResolvedValue({ status: 'running' });

      await runPipelineJob(
        { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'baseline', fileBuffer: Buffer.from(''), filename: 'x.txt' },
        {
          ingestionClient: fakeIngestionClient as any,
          dryRunService: fakeDryRunService as any,
          idempotencyService: fakeIdempotencyService as any,
          prisma: fakePrisma as any,
          jobEventsPublisher: fakeJobEventsPublisher as any,
          mcpClient: fakeMcpClient as any,
          backfillService: fakeBackfillService as any,
          adoCredentialResolver: fakeAdoCredentialResolver as any,
          defaultLlmModel: 'gemma4:12b',
          cancelPollMs: 10,
        },
      );
      const callsAtEnd = fakePrisma.job.findUnique.mock.calls.length;
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(fakePrisma.job.findUnique.mock.calls.length).toBe(callsAtEnd);
    });

    it('never overwrites status to running when the job was already cancelled the instant the worker picked it up', async () => {
      fakePrisma.job.findUnique.mockResolvedValue({ status: 'cancelled' });

      await runPipelineJob(
        { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'baseline', fileBuffer: Buffer.from(''), filename: 'x.txt' },
        {
          ingestionClient: fakeIngestionClient as any,
          dryRunService: fakeDryRunService as any,
          idempotencyService: fakeIdempotencyService as any,
          prisma: fakePrisma as any,
          jobEventsPublisher: fakeJobEventsPublisher as any,
          mcpClient: fakeMcpClient as any,
          backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
        },
      );

      expect(fakePrisma.job.update).not.toHaveBeenCalled();
      expect(fakeIngestionClient.ingest).not.toHaveBeenCalled();
      expect(fakeJobEventsPublisher.publish).toHaveBeenCalledWith('job-1', 'cancelled');
    });

    it('re-checks cancellation immediately before the final diff_ready write -- a cancel() landing during the dedup/verification/trace-link tail must not be silently overwritten', async () => {
      // Three cooperative-cancellation checkpoints exist in a full run today:
      // (1) before ingest() even starts, (2) right after level() resolves,
      // (3) THIS ONE -- immediately before the final status write. The first
      // two must see 'running' so the run actually reaches the tail this
      // test targets; only the third (new) checkpoint sees 'cancelled'.
      fakePrisma.job.findUnique
        .mockResolvedValueOnce({ status: 'running' })
        .mockResolvedValueOnce({ status: 'running' })
        .mockResolvedValueOnce({ status: 'cancelled' });
      fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
      fakeIngestionClient.level.mockResolvedValue({ nodes: [] });
      fakeDryRunService.diff.mockResolvedValue([]);

      const result = await runPipelineJob(
        { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'baseline', fileBuffer: Buffer.from(''), filename: 'x.txt' },
        {
          ingestionClient: fakeIngestionClient as any,
          dryRunService: fakeDryRunService as any,
          idempotencyService: fakeIdempotencyService as any,
          prisma: fakePrisma as any,
          jobEventsPublisher: fakeJobEventsPublisher as any,
          mcpClient: fakeMcpClient as any,
          backfillService: fakeBackfillService as any,
          adoCredentialResolver: fakeAdoCredentialResolver as any,
          defaultLlmModel: 'gemma4:12b',
        },
      );

      expect(result).toEqual([]);
      // The diff was actually computed (proves the tail ran and the new
      // checkpoint sits AFTER it, not as an earlier short-circuit that
      // would make this test pass for the wrong reason).
      expect(fakeDryRunService.diff).toHaveBeenCalled();
      // Pin the exact 3-checkpoint consumption of the mock so a future
      // change that removes/reorders a checkpoint, or a run that
      // short-circuits earlier than expected, fails here with a direct
      // count mismatch instead of relying only on the indirect
      // not.toHaveBeenCalledWith assertion below.
      expect(fakePrisma.job.findUnique).toHaveBeenCalledTimes(3);
      // Status must never be forced to 'diff_ready' -- the whole point of
      // this fix. No job.update call at all should carry status: 'diff_ready'
      // for this run.
      expect(fakePrisma.job.update).not.toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: 'diff_ready' }) }),
      );
      expect(fakeJobEventsPublisher.publish).toHaveBeenCalledWith('job-1', 'cancelled');
      expect(fakePrisma.auditEntry.create).toHaveBeenCalledWith({
        data: { jobId: 'job-1', message: 'Pipeline stopped: job was cancelled' },
      });
    });

    const baselineDeps = () => ({
      ingestionClient: fakeIngestionClient as any,
      dryRunService: fakeDryRunService as any,
      idempotencyService: fakeIdempotencyService as any,
      prisma: fakePrisma as any,
      jobEventsPublisher: fakeJobEventsPublisher as any,
      mcpClient: fakeMcpClient as any,
      backfillService: fakeBackfillService as any,
      adoCredentialResolver: fakeAdoCredentialResolver as any,
      defaultLlmModel: 'gemma4:12b',
    });
    const baselineJob = { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'baseline', fileBuffer: Buffer.from(''), filename: 'x.txt' } as any;
    const notFound = () => new Prisma.PrismaClientKnownRequestError('Record not found', { code: 'P2025', clientVersion: 'x' });
    // these tests script findUnique/update; put the defaults back so no later test inherits them
    afterEach(() => {
      fakePrisma.job.update.mockReset();
      fakePrisma.job.findUnique.mockReset().mockResolvedValue({ status: 'running' });
    });

    it('a cancel() landing between the start check and the "running" write is not overwritten: the write only matches a row that is not cancelled', async () => {
      fakePrisma.job.findUnique.mockResolvedValueOnce({ status: 'running' }).mockResolvedValue({ status: 'cancelled' });
      fakePrisma.job.update.mockRejectedValueOnce(notFound());
      const result = await runPipelineJob(baselineJob, baselineDeps());
      expect(result).toEqual([]);
      expect(fakePrisma.job.update).toHaveBeenNthCalledWith(1, expect.objectContaining({ where: { id: 'job-1', status: { not: 'cancelled' } } }));
      expect(fakeIngestionClient.ingest).not.toHaveBeenCalled();
      expect(fakeJobEventsPublisher.publish).toHaveBeenCalledWith('job-1', 'cancelled');
    });

    it('a cancel() landing between the last check and the "diff_ready" write is not overwritten either', async () => {
      fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
      fakeIngestionClient.level.mockResolvedValue({ nodes: [] });
      fakeDryRunService.diff.mockResolvedValue([]);
      fakePrisma.job.update.mockImplementation(async (args: any) => {
        if (args.data.status === 'diff_ready') {
          fakePrisma.job.findUnique.mockResolvedValue({ status: 'cancelled' });
          throw notFound();
        }
        return undefined;
      });
      const result = await runPipelineJob(baselineJob, baselineDeps());
      expect(result).toEqual([]);
      expect(fakePrisma.job.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'job-1', status: { not: 'cancelled' }, areaPath: 'Project\\Area1' }, data: expect.objectContaining({ status: 'diff_ready' }) }));
      expect(fakeJobEventsPublisher.publish).toHaveBeenCalledWith('job-1', 'cancelled');
      expect(fakeJobEventsPublisher.publish).not.toHaveBeenCalledWith('job-1', 'diff_ready');
    });

    it('a missing row that is not a cancel is still an error, not a silent stop', async () => {
      fakePrisma.job.update.mockRejectedValueOnce(notFound());
      fakePrisma.job.findUnique.mockResolvedValue({ status: 'running' });
      await expect(runPipelineJob(baselineJob, baselineDeps())).rejects.toBeDefined();
    });

    it('does not resurrect a job to "failed" when a different error throws from the tail after a concurrent cancel() already landed', async () => {
      // A DIFFERENT (non-JobCancelledError) error throws from inside the
      // tail -- e.g. dryRunService.diff's own internals -- while, in real
      // life, a concurrent cancel() call has already written status:
      // 'cancelled' to the DB. All three assertNotCancelled checkpoints see
      // 'running' here (the point of this test is the RACE the checkpoints
      // don't cover, not a checkpoint catching it) -- the guard under test
      // is the final catch-all's own write, not assertNotCancelled. An
      // earlier test in this describe block leaves findUnique's base
      // implementation permanently resolving 'cancelled' (mockResolvedValue,
      // not clearAllMocks-safe) -- reset it here, same as the area-path
      // backfill describe block's own beforeEach does for the same reason.
      fakePrisma.job.findUnique.mockResolvedValue({ status: 'running' });
      fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
      fakeIngestionClient.level.mockResolvedValue({ nodes: [] });
      fakeDryRunService.diff.mockRejectedValue(new Error('embed service unreachable'));
      // Simulates the real row already being 'cancelled' by the time the
      // final catch-all's conditional write runs: a `status: { not:
      // 'cancelled' }` filter matches zero rows.
      fakePrisma.job.updateMany.mockResolvedValue({ count: 0 });

      const result = await runPipelineJob(
        { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'baseline', fileBuffer: Buffer.from(''), filename: 'x.txt' },
        {
          ingestionClient: fakeIngestionClient as any,
          dryRunService: fakeDryRunService as any,
          idempotencyService: fakeIdempotencyService as any,
          prisma: fakePrisma as any,
          jobEventsPublisher: fakeJobEventsPublisher as any,
          mcpClient: fakeMcpClient as any,
          backfillService: fakeBackfillService as any,
          adoCredentialResolver: fakeAdoCredentialResolver as any,
          defaultLlmModel: 'gemma4:12b',
        },
      );

      // Must NOT throw/reject -- this runs inside a BullMQ sandboxed
      // processor (pipeline.processor.ts); throwing here would trigger a
      // retry that re-runs an already-cancelled job.
      expect(result).toEqual([]);
      expect(fakePrisma.job.updateMany).toHaveBeenCalledWith({
        where: { id: 'job-1', status: { not: 'cancelled' } },
        data: expect.objectContaining({ status: 'failed' }),
      });
      // The status must never be force-set to 'failed' via the unconditional
      // job.update -- only the conditional updateMany above is allowed to
      // attempt it.
      expect(fakePrisma.job.update).not.toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: 'failed' }) }),
      );
      expect(fakeJobEventsPublisher.publish).not.toHaveBeenCalledWith('job-1', 'failed');
      expect(fakePrisma.auditEntry.create).toHaveBeenCalledWith({
        data: {
          jobId: 'job-1',
          message: 'Pipeline error occurred after cancellation, job remains cancelled: embed service unreachable',
        },
      });
    });
  });

  describe('area-path backfill', () => {
    beforeEach(() => {
      // The cancellation describe block above persistently overrides
      // job.findUnique to {status: 'cancelled'} from an earlier test in
      // that block, and
      // clearAllMocks does NOT reset a mock's implementation -- restore
      // the "not cancelled" default so assertNotCancelled's checkpoint at
      // the very top of runPipelineJob doesn't short-circuit every test
      // in THIS block before it ever reaches ingest/backfill.
      fakePrisma.job.findUnique.mockResolvedValue({ status: 'running' });
      fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
      fakeIngestionClient.level.mockResolvedValue({ nodes: [] });
      fakeDryRunService.diff.mockResolvedValue([]);
    });

    it("closes the manually-created-ADO-item gap by backfilling a fresh area path (no AreaPathBackfill row yet)", async () => {
      fakePrisma.areaPathBackfill.findUnique.mockResolvedValue(null);

      await runPipelineJob(
        { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: 'user-1', mode: 'baseline', fileBuffer: Buffer.from(''), filename: 'x.txt' },
        {
          ingestionClient: fakeIngestionClient as any,
          dryRunService: fakeDryRunService as any,
          idempotencyService: fakeIdempotencyService as any,
          prisma: fakePrisma as any,
          jobEventsPublisher: fakeJobEventsPublisher as any,
          mcpClient: fakeMcpClient as any,
          backfillService: fakeBackfillService as any,
          adoCredentialResolver: fakeAdoCredentialResolver as any,
          defaultLlmModel: 'gemma4:12b',
        },
      );

      expect(fakeBackfillService.backfillAreaPath).toHaveBeenCalledWith('Project\\Area1', undefined, 'user-1');
      expect(fakePrisma.areaPathBackfill.upsert).toHaveBeenCalledWith(
        expect.objectContaining({ where: { areaPath: 'Project\\Area1' } }),
      );
    });

    describe('the decision log', () => {
      const run = async (checks: { localId: string; result: Record<string, unknown> }[], extra: Record<string, unknown> = {}) => {
        fakePrisma.areaPathBackfill.findUnique.mockResolvedValue({ areaPath: 'Project\\Area1', lastBackfilledAt: new Date(), indexVersion: DEDUP_INDEX_VERSION, embedModel: '' });
        fakeIngestionClient.checkDuplicate = jest.fn().mockImplementation(async (text: string) => checks.find((c) => c.result.text === text)!.result);
        fakeDryRunService.diff.mockImplementation(async (_inputs: unknown, _idem: unknown, check: (...args: unknown[]) => Promise<unknown>) => {
          for (const c of checks) await check(c.result.text, `Title ${c.localId}`, 'Project\\Area1', 'Requirement', c.localId);
          return checks.map((c) => ({ localId: c.localId, action: 'create', existingAdoId: null }));
        });
        await runPipelineJob(
          { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: 'user-1', mode: 'baseline', dedupScope: 'project', fileBuffer: Buffer.from(''), filename: 'x.txt', ...extra },
          {
            ingestionClient: fakeIngestionClient as any, dryRunService: fakeDryRunService as any, idempotencyService: fakeIdempotencyService as any, prisma: fakePrisma as any,
            jobEventsPublisher: fakeJobEventsPublisher as any, mcpClient: fakeMcpClient as any, backfillService: fakeBackfillService as any,
            adoCredentialResolver: fakeAdoCredentialResolver as any, defaultLlmModel: 'gemma4:12b',
            settingsService: { get: jest.fn().mockResolvedValue({ dedupThreshold: 0.9 }) } as any,
          },
        );
      };
      const result = (text: string, overrides: Record<string, unknown> = {}) => ({
        text, isDuplicate: true, matchedItemId: '321', similarity: 0.95, judgeVerdict: 'redundant', matchedText: `Existing: ${text}`, ...overrides,
      });

      it('writes a row for each check whose closest match reached the threshold, and none for the rest', async () => {
        fakePrisma.dedupDecisionLog.createMany.mockClear();

        await run([
          { localId: 'n1', result: result('skipped one') },
          { localId: 'n2', result: result('close but distinct', { isDuplicate: false, similarity: 0.92, judgeVerdict: 'distinct' }) },
          { localId: 'n3', result: result('far away', { isDuplicate: false, similarity: 0.4, judgeVerdict: null }) },
        ]);

        const { data } = fakePrisma.dedupDecisionLog.createMany.mock.calls[0][0];
        expect(data.map((r: any) => [r.localId, r.decision, r.judgeVerdict])).toEqual([
          ['n1', 'skipped', 'redundant'],
          ['n2', 'not_skipped', 'distinct'],
        ]);
        expect(data[0]).toMatchObject({ jobId: 'job-1', scope: 'project', itemType: 'Requirement', matchedAdoId: 321, matchedText: 'Existing: skipped one', threshold: 0.9, candidateTitle: 'Title n1' });
      });

      it('writes nothing, and does not fail, when no check reached the threshold', async () => {
        fakePrisma.dedupDecisionLog.createMany.mockClear();

        await run([{ localId: 'n1', result: result('far away', { isDuplicate: false, similarity: 0.4, judgeVerdict: null }) }]);

        expect(fakePrisma.dedupDecisionLog.createMany).not.toHaveBeenCalled();
      });

      it('does not fail the job when the log cannot be written', async () => {
        const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
        fakePrisma.dedupDecisionLog.createMany.mockRejectedValueOnce(new Error('db down'));

        await expect(run([{ localId: 'n1', result: result('skipped one') }])).resolves.toBeUndefined();
        error.mockRestore();
      });
    });

    describe('what the backfill reports', () => {
      const run = async () => {
        fakePrisma.areaPathBackfill.findUnique.mockResolvedValue(null);
        await runPipelineJob(
          { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: 'user-1', mode: 'baseline', fileBuffer: Buffer.from(''), filename: 'x.txt' },
          {
            ingestionClient: fakeIngestionClient as any,
            dryRunService: fakeDryRunService as any,
            idempotencyService: fakeIdempotencyService as any,
            prisma: fakePrisma as any,
            jobEventsPublisher: fakeJobEventsPublisher as any,
            mcpClient: fakeMcpClient as any,
            backfillService: fakeBackfillService as any,
            adoCredentialResolver: fakeAdoCredentialResolver as any,
            defaultLlmModel: 'gemma4:12b',
          },
        );
      };

      it('logs how many items it scanned, seeded and skipped, so an empty or wrong area path can be told from "no duplicates"', async () => {
        const info = jest.spyOn(console, 'info').mockImplementation(() => undefined);
        fakeBackfillService.backfillAreaPath.mockResolvedValueOnce({ scanned: 322, seeded: 16, skipped: 306, skippedReasons: { 'unsupported type': 306 } });

        await run();

        expect(info).toHaveBeenCalledWith(expect.stringMatching(/Area-path backfill for Project\\Area1: scanned 322, seeded 16, skipped 306/));
        info.mockRestore();
      });

      it('says so when it found nothing in the area path', async () => {
        const info = jest.spyOn(console, 'info').mockImplementation(() => undefined);
        fakeBackfillService.backfillAreaPath.mockResolvedValueOnce({ scanned: 0, seeded: 0, skipped: 0, skippedReasons: {} });

        await run();

        expect(info).toHaveBeenCalledWith(expect.stringMatching(/scanned 0.*no work items were found in this area path/i));
        info.mockRestore();
      });
    });

    it('does not re-scan an area path backfilled less than 24h ago', async () => {
      fakePrisma.areaPathBackfill.findUnique.mockResolvedValue({
        areaPath: 'Project\\Area1',
        lastBackfilledAt: new Date(Date.now() - 60 * 60 * 1000), // 1h ago
        indexVersion: DEDUP_INDEX_VERSION,
        embedModel: '',
      });

      await runPipelineJob(
        { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: 'user-1', mode: 'baseline', fileBuffer: Buffer.from(''), filename: 'x.txt' },
        {
          ingestionClient: fakeIngestionClient as any,
          dryRunService: fakeDryRunService as any,
          idempotencyService: fakeIdempotencyService as any,
          prisma: fakePrisma as any,
          jobEventsPublisher: fakeJobEventsPublisher as any,
          mcpClient: fakeMcpClient as any,
          backfillService: fakeBackfillService as any,
          adoCredentialResolver: fakeAdoCredentialResolver as any,
          defaultLlmModel: 'gemma4:12b',
        },
      );

      expect(fakeBackfillService.backfillAreaPath).not.toHaveBeenCalled();
      expect(fakePrisma.areaPathBackfill.upsert).not.toHaveBeenCalled();
    });

    const job = { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: 'user-1', mode: 'baseline' as const, fileBuffer: Buffer.from(''), filename: 'x.txt' };
    const deps = (extra: Record<string, unknown> = {}) => ({
      ingestionClient: fakeIngestionClient as any,
      dryRunService: fakeDryRunService as any,
      idempotencyService: fakeIdempotencyService as any,
      prisma: fakePrisma as any,
      jobEventsPublisher: fakeJobEventsPublisher as any,
      mcpClient: fakeMcpClient as any,
      backfillService: fakeBackfillService as any,
      adoCredentialResolver: fakeAdoCredentialResolver as any,
      defaultLlmModel: 'gemma4:12b',
      ...extra,
    });

    it('scans again when the stored scan was made for an older layout of the index, however recent it is', async () => {
      fakePrisma.areaPathBackfill.findUnique.mockResolvedValue({ areaPath: 'Project\\Area1', lastBackfilledAt: new Date(), indexVersion: 0, embedModel: '' });

      await runPipelineJob(job, deps());

      expect(fakeBackfillService.backfillAreaPath).toHaveBeenCalled();
    });

    it('scans again when the embedding model has changed since the last scan, because the new model starts with an empty index', async () => {
      fakePrisma.areaPathBackfill.findUnique.mockResolvedValue({ areaPath: 'Project\\Area1', lastBackfilledAt: new Date(), indexVersion: DEDUP_INDEX_VERSION, embedModel: 'old-model' });

      await runPipelineJob(job, deps({ embedModel: 'new-model' }));

      expect(fakeBackfillService.backfillAreaPath).toHaveBeenCalled();
    });

    it('scans the whole project, not just the area path, for a job that searches the whole project', async () => {
      fakePrisma.areaPathBackfill.findUnique.mockResolvedValue(null);

      await runPipelineJob({ ...job, areaPath: 'Project\\Area1\\Child', dedupScope: 'project' }, deps());

      const scanned = fakeBackfillService.backfillAreaPath.mock.calls.map((call: unknown[]) => call[0]);
      expect(scanned).toEqual(expect.arrayContaining(['Project\\Area1\\Child', 'Project']));
    });

    it('scans only the area path for a job that searches the area path and what is under it', async () => {
      fakePrisma.areaPathBackfill.findUnique.mockResolvedValue(null);

      await runPipelineJob({ ...job, areaPath: 'Project\\Area1\\Child' }, deps());

      expect(fakeBackfillService.backfillAreaPath.mock.calls.map((call: unknown[]) => call[0])).toEqual(['Project\\Area1\\Child']);
    });

    it('does not scan the project twice when the job is already at the project root', async () => {
      fakePrisma.areaPathBackfill.findUnique.mockResolvedValue(null);

      await runPipelineJob({ ...job, areaPath: 'Project', dedupScope: 'project' }, deps());

      expect(fakeBackfillService.backfillAreaPath).toHaveBeenCalledTimes(1);
    });

    it('records the layout and the model with the scan, so the next job knows whether it still holds', async () => {
      fakePrisma.areaPathBackfill.findUnique.mockResolvedValue(null);

      await runPipelineJob(job, deps({ embedModel: 'text-embedding-3-small' }));

      expect(fakePrisma.areaPathBackfill.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({ indexVersion: DEDUP_INDEX_VERSION, embedModel: 'text-embedding-3-small' }),
          update: expect.objectContaining({ indexVersion: DEDUP_INDEX_VERSION, embedModel: 'text-embedding-3-small' }),
        }),
      );
    });

    it('does not record a scan as done when the embedding service refused the index update', async () => {
      fakePrisma.areaPathBackfill.findUnique.mockResolvedValue(null);
      fakeBackfillService.backfillAreaPath.mockResolvedValueOnce({ scanned: 3, seeded: 3, skipped: 0, skippedReasons: {}, dedupUpsertRefused: true });

      await runPipelineJob(job, deps());

      expect(fakePrisma.areaPathBackfill.upsert).not.toHaveBeenCalled();
    });

    it('re-scans an area path backfilled more than 24h ago', async () => {
      fakePrisma.areaPathBackfill.findUnique.mockResolvedValue({
        areaPath: 'Project\\Area1',
        lastBackfilledAt: new Date(Date.now() - 25 * 60 * 60 * 1000), // 25h ago
      });

      await runPipelineJob(
        { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: 'user-1', mode: 'baseline', fileBuffer: Buffer.from(''), filename: 'x.txt' },
        {
          ingestionClient: fakeIngestionClient as any,
          dryRunService: fakeDryRunService as any,
          idempotencyService: fakeIdempotencyService as any,
          prisma: fakePrisma as any,
          jobEventsPublisher: fakeJobEventsPublisher as any,
          mcpClient: fakeMcpClient as any,
          backfillService: fakeBackfillService as any,
          adoCredentialResolver: fakeAdoCredentialResolver as any,
          defaultLlmModel: 'gemma4:12b',
        },
      );

      expect(fakeBackfillService.backfillAreaPath).toHaveBeenCalledWith('Project\\Area1', undefined, 'user-1');
    });

    it('does not mark the area path as backfilled when the dedup index could not be updated, so the next job tries again', async () => {
      fakePrisma.areaPathBackfill.findUnique.mockResolvedValue(null);
      fakeBackfillService.backfillAreaPath.mockResolvedValueOnce({ scanned: 3, seeded: 3, skipped: 0, skippedReasons: {}, dedupUpsertFailed: true });
      jest.spyOn(console, 'error').mockImplementation(() => undefined);

      await runPipelineJob(
        { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: 'user-1', mode: 'baseline', fileBuffer: Buffer.from(''), filename: 'x.txt' },
        {
          ingestionClient: fakeIngestionClient as any,
          dryRunService: fakeDryRunService as any,
          idempotencyService: fakeIdempotencyService as any,
          prisma: fakePrisma as any,
          jobEventsPublisher: fakeJobEventsPublisher as any,
          mcpClient: fakeMcpClient as any,
          backfillService: fakeBackfillService as any,
          adoCredentialResolver: fakeAdoCredentialResolver as any,
          defaultLlmModel: 'gemma4:12b',
        },
      );

      expect(fakePrisma.areaPathBackfill.upsert).not.toHaveBeenCalled();
    });

    it("never fails the job when the backfill call throws -- fail-open, same philosophy as every other optional enrichment", async () => {
      fakePrisma.areaPathBackfill.findUnique.mockResolvedValue(null);
      fakeBackfillService.backfillAreaPath.mockRejectedValueOnce(new Error('ADO unreachable'));

      const result = await runPipelineJob(
        { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: 'user-1', mode: 'baseline', fileBuffer: Buffer.from(''), filename: 'x.txt' },
        {
          ingestionClient: fakeIngestionClient as any,
          dryRunService: fakeDryRunService as any,
          idempotencyService: fakeIdempotencyService as any,
          prisma: fakePrisma as any,
          jobEventsPublisher: fakeJobEventsPublisher as any,
          mcpClient: fakeMcpClient as any,
          backfillService: fakeBackfillService as any,
          adoCredentialResolver: fakeAdoCredentialResolver as any,
          defaultLlmModel: 'gemma4:12b',
        },
      );

      expect(result).toEqual([]);
      expect(fakePrisma.job.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: 'diff_ready' }) }),
      );
      expect(fakePrisma.areaPathBackfill.upsert).not.toHaveBeenCalled();
    });
  });

  describe('the Study phase (STUDY_PHASE)', () => {
    const parsed = { blocks: [{ id: 'b0' }], figures: [{ id: 'f0', caption: null, name: null }], vision_active: true };
    const captioned = { ...parsed, figures: [{ id: 'f0', caption: 'a wiring diagram', name: null }] };
    const theStudy = { version: 'v1', orientation: { document_type: 'An ICD', purpose: '', system: '', conventions: '' } };
    const job = { id: 'job-s', areaPath: 'Project\\Area1', adoProject: 'Project', userId: 'user-1', mode: 'survey' as const, fileBuffer: Buffer.from('text'), filename: 'x.docx' };

    function run(client: Record<string, jest.Mock>, studyPhase: boolean | undefined) {
      return runPipelineJob(job, {
        ingestionClient: client as any,
        dryRunService: fakeDryRunService as any,
        idempotencyService: fakeIdempotencyService as any,
        prisma: fakePrisma as any,
        jobEventsPublisher: fakeJobEventsPublisher as any,
        mcpClient: fakeMcpClient as any,
        backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
        openWebUiClientFactory: { getClientFor: jest.fn().mockResolvedValue(fakeOpenWebUiClient) } as any,
        primerCacheRedis: fakePrimerCacheRedis as any,
        ...(studyPhase === undefined ? {} : { studyPhase }),
      });
    }

    function client(overrides: Record<string, jest.Mock> = {}) {
      return {
        ...fakeIngestionClient,
        ingest: jest.fn().mockResolvedValue(parsed),
        level: jest.fn().mockResolvedValue({ nodes: [] }),
        study: jest.fn().mockResolvedValue(theStudy),
        captions: jest.fn().mockResolvedValue(captioned),
        ...overrides,
      };
    }

    beforeEach(() => {
      fakeDryRunService.diff.mockResolvedValue([]);
      fakePrimerCacheRedis.get.mockResolvedValue(null);
    });

    it('reads the document once, captions its figures with the Study, and gives /level the Study instead of a primer', async () => {
      const ingestion = client();
      await run(ingestion, true);

      expect(fakeOpenWebUiClient.uploadFile).not.toHaveBeenCalled(); // no primer
      expect(ingestion.ingest.mock.calls[0].at(-1)).toBe(true); // captions deferred
      expect(ingestion.study).toHaveBeenCalledWith(parsed, { userId: 'user-1', model: 'gemma4:12b', jobId: 'job-s', signal: expect.any(AbortSignal), fileContext: true });
      expect(ingestion.captions).toHaveBeenCalledWith(parsed, 'job-s', expect.objectContaining({ study: theStudy, userId: 'user-1' }));
      expect(ingestion.level).toHaveBeenCalledWith(
        { ...captioned, study: theStudy }, 'survey', 'user-1', [], 'gemma4:12b', 'job-s', undefined, undefined, expect.any(AbortSignal),
      );
    });

    it('finishes reading the file, the AI\'s reading included, before it marks the file read', async () => {
      const order: string[] = [];
      const before = (fakePrisma as any).jobPhase;
      (fakePrisma as any).jobPhase = { upsert: jest.fn(async ({ create }: any) => void order.push(`${create.phase}:${create.status}`)) };
      (job as any).attempt = 1;
      try {
        await run(client({ study: jest.fn().mockImplementation(async () => (order.push('study'), theStudy)) }), true);
      } finally {
        (fakePrisma as any).jobPhase = before;
        delete (job as any).attempt;
      }
      expect(order.slice(0, 2)).toEqual(['study', 'parse:done']);
    });

    it('saves what the AI was told about the file with the job, when the Study describes one', async () => {
      const fileContext = { version: 1, text: 'DOCUMENT' };
      await run(client({ study: jest.fn().mockResolvedValue({ ...theStudy, file_context: fileContext }) }), true);
      expect(fakePrisma.job.update).toHaveBeenCalledWith(expect.objectContaining({ data: { fileContext } }));
    });

    it('writes no captions when vision did not run for the document', async () => {
      const ingestion = client({ ingest: jest.fn().mockResolvedValue({ ...parsed, vision_active: false }) });
      await run(ingestion, true);
      expect(ingestion.captions).not.toHaveBeenCalled();
      expect(ingestion.level.mock.calls[0][0]).toEqual({ ...parsed, vision_active: false, study: theStudy });
    });

    it('carries on without a Study when it cannot be read: /level then studies the document itself', async () => {
      const ingestion = client({ study: jest.fn().mockRejectedValue(new Error('ingestion down')) });
      await run(ingestion, true);
      expect(ingestion.captions).toHaveBeenCalledWith(parsed, 'job-s', expect.objectContaining({ study: null }));
      expect(ingestion.level.mock.calls[0][0]).toEqual(captioned); // no study on the document
    });

    it('marks every figure as not described when the captions cannot be written', async () => {
      const ingestion = client({ captions: jest.fn().mockRejectedValue(new Error('vision down')) });
      await run(ingestion, true);
      const leveled = ingestion.level.mock.calls[0][0];
      expect(leveled.figures).toEqual([{ id: 'f0', caption: null, name: null, caption_status: 'vision_failed' }]);
      expect(leveled.study).toEqual(theStudy);
    });

    it('follows the progress from before the Study through /level, and stops following it once', async () => {
      const order: string[] = [];
      const stop = jest.fn().mockImplementation(async () => void order.push('stop'));
      const progressService = { track: jest.fn().mockImplementation(async () => (order.push('track'), stop)), record: jest.fn(), finish: jest.fn() };
      const ingestion = client({
        study: jest.fn().mockImplementation(async () => (order.push('study'), theStudy)),
        level: jest.fn().mockImplementation(async () => (order.push('level'), { nodes: [] })),
      });
      await runPipelineJob(job, {
        ingestionClient: ingestion as any,
        dryRunService: fakeDryRunService as any,
        idempotencyService: fakeIdempotencyService as any,
        prisma: fakePrisma as any,
        jobEventsPublisher: fakeJobEventsPublisher as any,
        mcpClient: fakeMcpClient as any,
        backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
        progressService: progressService as any,
        studyPhase: true,
      });
      expect(order).toEqual(['track', 'study', 'level', 'stop']);
    });

    it('reads the Study for a BASELINE job of a connected user and captions its figures, but not for one with no connection', async () => {
      const baselineParsed = { ...parsed, vision_active: false, vision_skip_reason: 'baseline_mode' };
      const runBaseline = (connected: boolean) => {
        const ingestion = client({ ingest: jest.fn().mockResolvedValue(baselineParsed) });
        const getClientFor = connected ? jest.fn().mockResolvedValue(fakeOpenWebUiClient) : jest.fn().mockRejectedValue(new Error('no connection'));
        return runPipelineJob({ ...job, mode: 'baseline' }, {
          ingestionClient: ingestion as any,
          dryRunService: fakeDryRunService as any,
          idempotencyService: fakeIdempotencyService as any,
          prisma: fakePrisma as any,
          jobEventsPublisher: fakeJobEventsPublisher as any,
          mcpClient: fakeMcpClient as any,
          backfillService: fakeBackfillService as any,
          adoCredentialResolver: fakeAdoCredentialResolver as any,
          defaultLlmModel: 'gemma4:12b',
          openWebUiClientFactory: { getClientFor } as any,
          studyPhase: true,
        }).then(() => ingestion);
      };
      const connected = await runBaseline(true);
      expect(connected.study).toHaveBeenCalled();
      expect(connected.captions).toHaveBeenCalledWith(baselineParsed, 'job-s', expect.objectContaining({ study: theStudy }));
      const unconnected = await runBaseline(false);
      expect(unconnected.study).not.toHaveBeenCalled();
      expect(unconnected.captions).not.toHaveBeenCalled();
    });

    it('says once, for the job, when the Study could not be read or read only part of the document', async () => {
      const warningsOf = async (study: jest.Mock) => {
        fakePrisma.job.update.mockClear();
        await run(client({ study }), true);
        const saved = fakePrisma.job.update.mock.calls.map(([arg]: any[]) => arg?.data?.warnings).find(Boolean) ?? [];
        return (saved as { kind: string; raw: string }[]).filter((w) => w.kind === 'document_study_incomplete');
      };
      expect(await warningsOf(jest.fn().mockRejectedValue(new Error('down')))).toEqual([
        expect.objectContaining({ raw: 'The document could not be studied, so this job ran without the context it gives.' }),
      ]);
      const partial = { ...theStudy, stats: { windows_studied: 3, windows_total: 10, orientation_failed: false } };
      expect(await warningsOf(jest.fn().mockResolvedValue(partial))).toEqual([
        expect.objectContaining({ raw: 'The document study read 3 of 10 parts of the document.' }),
      ]);
      const whole = { ...theStudy, stats: { windows_studied: 10, windows_total: 10, orientation_failed: false } };
      expect(await warningsOf(jest.fn().mockResolvedValue(whole))).toEqual([]);
    });

    it('reads the Study with the rulebook /level builds from', async () => {
      const ingestion = client();
      await runPipelineJob({ ...job, fileRulebook: { tables: { t0: {} } }, fileRulebookHash: 'h' } as any, {
        ingestionClient: ingestion as any,
        dryRunService: fakeDryRunService as any,
        idempotencyService: fakeIdempotencyService as any,
        prisma: fakePrisma as any,
        jobEventsPublisher: fakeJobEventsPublisher as any,
        mcpClient: fakeMcpClient as any,
        backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
        studyPhase: true,
      });
      expect(ingestion.study.mock.calls[0][0]).toEqual({ ...parsed, rulebook: { tables: { t0: {} } } });
    });

    it('is off unless switched on: a SURVEY job runs the primer path exactly as before', async () => {
      const ingestion = client();
      await run(ingestion, undefined);
      expect(ingestion.study).not.toHaveBeenCalled();
      expect(ingestion.captions).not.toHaveBeenCalled();
      expect(ingestion.ingest.mock.calls[0]).toHaveLength(11); // no defer flag
      expect(ingestion.level.mock.calls[0][0]).toEqual(parsed);
    });
  });

  describe('whole-document primer (Phase 6c)', () => {
    // No document-size gate any more (Task 4) -- bigDoc/bigFileBuffer are
    // kept only as a realistic fixture for tests that don't care about
    // size, and because the upload call and the cache key are still keyed
    // on the real file.
    const bigDoc = { blocks: [{ id: 'b0', text: 'a'.repeat(30_000) }] };
    const bigFileBuffer = Buffer.alloc(30_000, 'a');

    beforeEach(() => {
      fakeIngestionClient.ingest.mockResolvedValue(bigDoc);
      fakeIngestionClient.level.mockResolvedValue({ nodes: [] });
      fakeDryRunService.diff.mockResolvedValue([]);
    });

    it('threads primerContext from a successful upload+chat into the level() call', async () => {
      fakeOpenWebUiClient.uploadFile.mockResolvedValue('file-1');
      fakeOpenWebUiClient.pollFileProcessed.mockResolvedValue(true);
      fakeOpenWebUiClient.chatWithFullFileContext.mockResolvedValue({ content: 'This is an avionics ICD.' });
      fakePrimerCacheRedis.get.mockResolvedValue(null);

      await runPipelineJob(
        { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: 'user-1', mode: 'survey', fileBuffer: bigFileBuffer, filename: 'x.pdf' },
        {
          ingestionClient: fakeIngestionClient as any,
          dryRunService: fakeDryRunService as any,
          idempotencyService: fakeIdempotencyService as any,
          prisma: fakePrisma as any,
          jobEventsPublisher: fakeJobEventsPublisher as any,
          mcpClient: fakeMcpClient as any,
          backfillService: fakeBackfillService as any,
          adoCredentialResolver: fakeAdoCredentialResolver as any,
          defaultLlmModel: 'gemma4:12b',
          openWebUiClientFactory: { getClientFor: jest.fn().mockResolvedValue(fakeOpenWebUiClient) } as any,
          primerCacheRedis: fakePrimerCacheRedis as any,
        },
      );

      expect(fakeIngestionClient.level).toHaveBeenCalledWith(
        bigDoc, 'survey', 'user-1', [], 'gemma4:12b', 'job-1', 'This is an avionics ICD.', undefined, expect.any(AbortSignal),
      );
      expect(fakeOpenWebUiClient.uploadFile).toHaveBeenCalledWith(bigFileBuffer, 'x.pdf', expect.any(AbortSignal)); // abortable: a cancel or the budget stops it
      // chatWithFullFileContext, NOT chat() -- chat() goes through the
      // OpenAI SDK, which can never reach Open WebUI's native file-context
      // endpoint (see chatWithFullFileContext's own doc comment,
      // openwebui.client.ts). temperature/seed determinism pinning now
      // lives INSIDE that method (hardcoded, not passed as opts) since it
      // has exactly one caller with exactly one determinism requirement.
      expect(fakeOpenWebUiClient.chatWithFullFileContext).toHaveBeenCalledWith(
        expect.any(String),
        'file-1',
        expect.objectContaining({ maxTokens: 300 }),
      );
      expect(fakeOpenWebUiClient.deleteFile).toHaveBeenCalledWith('file-1');
      expect(fakePrimerCacheRedis.set).toHaveBeenCalledWith(
        expect.stringContaining('primer:gemma4:12b:'), expect.any(String), 'EX', 86_400,
      );
      const savedOverview = JSON.parse(fakePrimerCacheRedis.set.mock.calls.find(([key]: [string]) => key.startsWith('primer:'))![1]);
      expect(savedOverview).toMatchObject({ text: 'This is an avionics ICD.', jobId: expect.any(String) });
    });

    it('fails open to undefined primerContext when upload throws', async () => {
      fakeOpenWebUiClient.uploadFile.mockRejectedValue(new Error('network error'));
      fakePrimerCacheRedis.get.mockResolvedValue(null);

      await runPipelineJob(
        { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: 'user-1', mode: 'survey', fileBuffer: bigFileBuffer, filename: 'x.pdf' },
        {
          ingestionClient: fakeIngestionClient as any,
          dryRunService: fakeDryRunService as any,
          idempotencyService: fakeIdempotencyService as any,
          prisma: fakePrisma as any,
          jobEventsPublisher: fakeJobEventsPublisher as any,
          mcpClient: fakeMcpClient as any,
          backfillService: fakeBackfillService as any,
          adoCredentialResolver: fakeAdoCredentialResolver as any,
          defaultLlmModel: 'gemma4:12b',
          openWebUiClientFactory: { getClientFor: jest.fn().mockResolvedValue(fakeOpenWebUiClient) } as any,
          primerCacheRedis: fakePrimerCacheRedis as any,
        },
      );

      expect(fakeIngestionClient.level).toHaveBeenCalledWith(
        bigDoc, 'survey', 'user-1', [], 'gemma4:12b', 'job-1', undefined, undefined, expect.any(AbortSignal),
      );
    });

    it('reads from the primer cache instead of re-uploading on a cache hit', async () => {
      fakePrimerCacheRedis.get.mockResolvedValue('cached primer text');

      await runPipelineJob(
        { id: 'job-1', areaPath: 'Project\\Area1', adoProject: null, userId: 'user-1', mode: 'survey', fileBuffer: bigFileBuffer, filename: 'x.pdf' },
        {
          ingestionClient: fakeIngestionClient as any,
          dryRunService: fakeDryRunService as any,
          idempotencyService: fakeIdempotencyService as any,
          prisma: fakePrisma as any,
          jobEventsPublisher: fakeJobEventsPublisher as any,
          mcpClient: fakeMcpClient as any,
          backfillService: fakeBackfillService as any,
          adoCredentialResolver: fakeAdoCredentialResolver as any,
          defaultLlmModel: 'gemma4:12b',
          openWebUiClientFactory: { getClientFor: jest.fn().mockResolvedValue(fakeOpenWebUiClient) } as any,
          primerCacheRedis: fakePrimerCacheRedis as any,
        },
      );

      expect(fakeOpenWebUiClient.uploadFile).not.toHaveBeenCalled();
      expect(fakeIngestionClient.level).toHaveBeenCalledWith(
        bigDoc, 'survey', 'user-1', [], 'gemma4:12b', 'job-1', 'cached primer text', undefined, expect.any(AbortSignal),
      );
    });

    it('gives the AI stage the structure hint from the wizard overview, after the primer text, and without any primer at all', async () => {
      const deps = {
        ingestionClient: fakeIngestionClient as any,
        dryRunService: fakeDryRunService as any,
        idempotencyService: fakeIdempotencyService as any,
        prisma: fakePrisma as any,
        jobEventsPublisher: fakeJobEventsPublisher as any,
        mcpClient: fakeMcpClient as any,
        backfillService: fakeBackfillService as any,
        adoCredentialResolver: fakeAdoCredentialResolver as any,
        defaultLlmModel: 'gemma4:12b',
      };
      const job = { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: 'user-1', mode: 'survey', fileBuffer: bigFileBuffer, filename: 'x.pdf', structureHint: 'HINT: 4 sections, baseline builds 1 Epics.' };

      await runPipelineJob(job as any, deps as any); // no primer wired
      expect(fakeIngestionClient.level).toHaveBeenLastCalledWith(bigDoc, 'survey', 'user-1', [], 'gemma4:12b', 'job-1', 'HINT: 4 sections, baseline builds 1 Epics.', undefined, expect.any(AbortSignal));

      fakeOpenWebUiClient.uploadFile.mockResolvedValue('file-1');
      fakeOpenWebUiClient.pollFileProcessed.mockResolvedValue(true);
      fakeOpenWebUiClient.chatWithFullFileContext.mockResolvedValue({ content: 'This is an avionics ICD.' });
      fakePrimerCacheRedis.get.mockResolvedValue(null);
      await runPipelineJob(job as any, { ...deps, openWebUiClientFactory: { getClientFor: jest.fn().mockResolvedValue(fakeOpenWebUiClient) } as any, primerCacheRedis: fakePrimerCacheRedis as any } as any);
      expect(fakeIngestionClient.level).toHaveBeenLastCalledWith(
        bigDoc, 'survey', 'user-1', [], 'gemma4:12b', 'job-1', 'This is an avionics ICD.\n\nHINT: 4 sections, baseline builds 1 Epics.', undefined, expect.any(AbortSignal),
      );
    });

    it('never gives a BASELINE job the structure hint: it makes no model call', async () => {
      await runPipelineJob(
        { id: 'job-1', areaPath: 'Project\\Area1', adoProject: null, userId: null, mode: 'baseline', fileBuffer: bigFileBuffer, filename: 'x.pdf', structureHint: 'HINT' } as any,
        {
          ingestionClient: fakeIngestionClient as any, dryRunService: fakeDryRunService as any, idempotencyService: fakeIdempotencyService as any, prisma: fakePrisma as any,
          jobEventsPublisher: fakeJobEventsPublisher as any, mcpClient: fakeMcpClient as any, backfillService: fakeBackfillService as any,
          adoCredentialResolver: fakeAdoCredentialResolver as any, defaultLlmModel: 'gemma4:12b',
        } as any,
      );
      expect(fakeIngestionClient.level).toHaveBeenLastCalledWith(bigDoc, 'baseline', undefined, [], 'gemma4:12b', 'job-1', undefined, undefined, expect.any(AbortSignal));
    });

    it('never attempts the primer for a BASELINE job, even with primer deps wired and a large document -- BASELINE never calls an LLM', async () => {
      await runPipelineJob(
        { id: 'job-1', areaPath: 'Project\\Area1', adoProject: null, userId: null, mode: 'baseline', fileBuffer: bigFileBuffer, filename: 'x.pdf' },
        {
          ingestionClient: fakeIngestionClient as any,
          dryRunService: fakeDryRunService as any,
          idempotencyService: fakeIdempotencyService as any,
          prisma: fakePrisma as any,
          jobEventsPublisher: fakeJobEventsPublisher as any,
          mcpClient: fakeMcpClient as any,
          backfillService: fakeBackfillService as any,
          adoCredentialResolver: fakeAdoCredentialResolver as any,
          defaultLlmModel: 'gemma4:12b',
          openWebUiClientFactory: { getClientFor: jest.fn().mockResolvedValue(fakeOpenWebUiClient) } as any,
          primerCacheRedis: fakePrimerCacheRedis as any,
        },
      );

      expect(fakePrimerCacheRedis.get).not.toHaveBeenCalled();
      expect(fakeOpenWebUiClient.uploadFile).not.toHaveBeenCalled();
      expect(fakeIngestionClient.level).toHaveBeenCalledWith(
        bigDoc, 'baseline', undefined, [], 'gemma4:12b', 'job-1', undefined, undefined, expect.any(AbortSignal),
      );
    });

    it('clamps an overly long chat reply to PRIMER_CONTEXT_MAX_CHARS before threading it into level() -- a verbose reply must never blow past /level\'s own query-string size limit', async () => {
      // Regression guard: primerContext is threaded into /level as a URL
      // query param (ingestion-http.client.ts) -- an unclamped reply here
      // risks exceeding uvicorn/h11's request-line size limit, throwing a
      // 400/431 from the /level call itself (OUTSIDE this primer block's
      // own try/catch), failing the whole job over exactly the kind of soft
      // LLM misbehavior (ignoring "2-3 short sentences") the primer's
      // fail-open design exists to absorb.
      const overlyLongReply = 'x'.repeat(5000);
      fakeOpenWebUiClient.uploadFile.mockResolvedValue('file-1');
      fakeOpenWebUiClient.pollFileProcessed.mockResolvedValue(true);
      fakeOpenWebUiClient.chatWithFullFileContext.mockResolvedValue({ content: overlyLongReply });
      fakePrimerCacheRedis.get.mockResolvedValue(null);

      await runPipelineJob(
        { id: 'job-1', areaPath: 'Project\\Area1', adoProject: null, userId: 'user-1', mode: 'survey', fileBuffer: bigFileBuffer, filename: 'x.pdf' },
        {
          ingestionClient: fakeIngestionClient as any,
          dryRunService: fakeDryRunService as any,
          idempotencyService: fakeIdempotencyService as any,
          prisma: fakePrisma as any,
          jobEventsPublisher: fakeJobEventsPublisher as any,
          mcpClient: fakeMcpClient as any,
          backfillService: fakeBackfillService as any,
          adoCredentialResolver: fakeAdoCredentialResolver as any,
          defaultLlmModel: 'gemma4:12b',
          openWebUiClientFactory: { getClientFor: jest.fn().mockResolvedValue(fakeOpenWebUiClient) } as any,
          primerCacheRedis: fakePrimerCacheRedis as any,
        },
      );

      const clampedPrimerContext = fakeIngestionClient.level.mock.calls[0][6];
      expect(clampedPrimerContext).toHaveLength(1000);
      expect(clampedPrimerContext).toBe(overlyLongReply.slice(0, 1000));
      expect(fakePrimerCacheRedis.set).toHaveBeenCalledWith(expect.any(String), expect.any(String), 'EX', 86_400);
      expect(JSON.parse(fakePrimerCacheRedis.set.mock.calls[0][1]).text).toBe(clampedPrimerContext);
    });

    it('passes maxTokens on the primer chat call -- bounds worst-case latency/output, same precedent as vision()\'s own caption cap', async () => {
      fakeOpenWebUiClient.uploadFile.mockResolvedValue('file-1');
      fakeOpenWebUiClient.pollFileProcessed.mockResolvedValue(true);
      fakeOpenWebUiClient.chatWithFullFileContext.mockResolvedValue({ content: 'A short primer.' });
      fakePrimerCacheRedis.get.mockResolvedValue(null);

      await runPipelineJob(
        { id: 'job-1', areaPath: 'Project\\Area1', adoProject: null, userId: 'user-1', mode: 'survey', fileBuffer: bigFileBuffer, filename: 'x.pdf' },
        {
          ingestionClient: fakeIngestionClient as any,
          dryRunService: fakeDryRunService as any,
          idempotencyService: fakeIdempotencyService as any,
          prisma: fakePrisma as any,
          jobEventsPublisher: fakeJobEventsPublisher as any,
          mcpClient: fakeMcpClient as any,
          backfillService: fakeBackfillService as any,
          adoCredentialResolver: fakeAdoCredentialResolver as any,
          defaultLlmModel: 'gemma4:12b',
          openWebUiClientFactory: { getClientFor: jest.fn().mockResolvedValue(fakeOpenWebUiClient) } as any,
          primerCacheRedis: fakePrimerCacheRedis as any,
        },
      );

      expect(fakeOpenWebUiClient.chatWithFullFileContext).toHaveBeenCalledWith(
        expect.any(String),
        'file-1',
        expect.objectContaining({ maxTokens: 300 }),
      );
    });

    it('logs the primer failure (with the job id) instead of swallowing it silently', async () => {
      // Whole-branch review Finding 6: this repo's own k8s default points
      // LLM_BASE_URL at raw Ollama, which has no /api/v1/files/ endpoint at
      // all -- so in that documented default deployment the primer fails on
      // EVERY job, forever. Failing open is correct; failing open silently
      // is not.
      const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      // The log carries the error's kind and HTTP status only: an upstream error object can hold headers, the base URL or a fragment of the
      // request body (which is the customer's document).
      fakeOpenWebUiClient.uploadFile.mockRejectedValue(Object.assign(new Error('404 Not Found: /api/v1/files/ secret-document-text'), { status: 404 }));
      fakePrimerCacheRedis.get.mockResolvedValue(null);

      try {
        await runPipelineJob(
          { id: 'job-1', areaPath: 'Project\\Area1', adoProject: null, userId: 'user-1', mode: 'survey', fileBuffer: bigFileBuffer, filename: 'x.pdf' },
          {
            ingestionClient: fakeIngestionClient as any,
            dryRunService: fakeDryRunService as any,
            idempotencyService: fakeIdempotencyService as any,
            prisma: fakePrisma as any,
            jobEventsPublisher: fakeJobEventsPublisher as any,
            mcpClient: fakeMcpClient as any,
            backfillService: fakeBackfillService as any,
            adoCredentialResolver: fakeAdoCredentialResolver as any,
            defaultLlmModel: 'gemma4:12b',
            openWebUiClientFactory: { getClientFor: jest.fn().mockResolvedValue(fakeOpenWebUiClient) } as any,
            primerCacheRedis: fakePrimerCacheRedis as any,
          },
        );

        // Asserted BEFORE mockRestore() below -- mockRestore also resets the
        // spy's recorded calls, so asserting after it always sees zero.
        expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringMatching(/job-1.*Error.*404/));
        expect(JSON.stringify(consoleErrorSpy.mock.calls)).not.toContain('secret-document-text');
      } finally {
        consoleErrorSpy.mockRestore();
      }

      // Still fails open -- the job itself is unaffected.
      expect(fakeIngestionClient.level).toHaveBeenCalledWith(
        bigDoc, 'survey', 'user-1', [], 'gemma4:12b', 'job-1', undefined, undefined, expect.any(AbortSignal),
      );
    });

    it('attempts the primer unconditionally for a SURVEY job -- no document-size gate anymore', async () => {
      // A TINY doc -- the old gate would have skipped the primer for this
      // (well under PRIMER_CONTEXT_MIN_DOCUMENT_TEXT_CHARS). Deliberately NOT
      // using this block's own bigDoc/bigFileBuffer fixtures -- the whole
      // point of this test is that document/file size no longer matters at
      // all.
      fakeIngestionClient.ingest.mockResolvedValue({ blocks: [{ id: 'b0', text: 'x' }] });
      fakeIngestionClient.level.mockResolvedValue({ nodes: [] });
      fakeDryRunService.diff.mockResolvedValue([]);
      fakeOpenWebUiClient.uploadFile.mockResolvedValue('file-1');
      fakeOpenWebUiClient.pollFileProcessed.mockResolvedValue(true);
      fakeOpenWebUiClient.chatWithFullFileContext.mockResolvedValue({ content: 'This is an avionics ICD.' });
      fakePrimerCacheRedis.get.mockResolvedValue(null);

      await runPipelineJob(
        { id: 'job-1', areaPath: 'Project\\Area1', adoProject: null, userId: 'user-1', mode: 'survey', fileBuffer: Buffer.from('x'), filename: 'x.pdf' },
        {
          ingestionClient: fakeIngestionClient as any,
          dryRunService: fakeDryRunService as any,
          idempotencyService: fakeIdempotencyService as any,
          prisma: fakePrisma as any,
          jobEventsPublisher: fakeJobEventsPublisher as any,
          mcpClient: fakeMcpClient as any,
          backfillService: fakeBackfillService as any,
          adoCredentialResolver: fakeAdoCredentialResolver as any,
          defaultLlmModel: 'gemma4:12b',
          openWebUiClientFactory: { getClientFor: jest.fn().mockResolvedValue(fakeOpenWebUiClient) } as any,
          primerCacheRedis: fakePrimerCacheRedis as any,
        },
      );

      expect(fakeOpenWebUiClient.uploadFile).toHaveBeenCalled();
      expect(fakeIngestionClient.level).toHaveBeenCalledWith(
        { blocks: [{ id: 'b0', text: 'x' }] }, 'survey', 'user-1', [], 'gemma4:12b', 'job-1', 'This is an avionics ICD.', undefined, expect.any(AbortSignal),
      );
    });

    it('computes the primer BEFORE calling ingestionClient.ingest -- figures need it during parsing', async () => {
      fakeIngestionClient.level.mockResolvedValue({ nodes: [] });
      fakeDryRunService.diff.mockResolvedValue([]);
      fakeOpenWebUiClient.pollFileProcessed.mockResolvedValue(true);
      fakeOpenWebUiClient.chatWithFullFileContext.mockResolvedValue({ content: 'Primer text.' });
      fakePrimerCacheRedis.get.mockResolvedValue(null);

      const callOrder: string[] = [];
      fakeOpenWebUiClient.uploadFile.mockImplementation(async () => {
        callOrder.push('primer-upload');
        return 'file-1';
      });
      fakeIngestionClient.ingest.mockImplementation(async () => {
        callOrder.push('ingest');
        return { blocks: [] };
      });

      await runPipelineJob(
        { id: 'job-1', areaPath: 'Project\\Area1', adoProject: null, userId: 'user-1', mode: 'survey', fileBuffer: Buffer.from('x'), filename: 'x.pdf' },
        {
          ingestionClient: fakeIngestionClient as any,
          dryRunService: fakeDryRunService as any,
          idempotencyService: fakeIdempotencyService as any,
          prisma: fakePrisma as any,
          jobEventsPublisher: fakeJobEventsPublisher as any,
          mcpClient: fakeMcpClient as any,
          backfillService: fakeBackfillService as any,
          adoCredentialResolver: fakeAdoCredentialResolver as any,
          defaultLlmModel: 'gemma4:12b',
          openWebUiClientFactory: { getClientFor: jest.fn().mockResolvedValue(fakeOpenWebUiClient) } as any,
          primerCacheRedis: fakePrimerCacheRedis as any,
        },
      );

      expect(callOrder).toEqual(['primer-upload', 'ingest']);
    });

    it('passes the SAME primerContext value to both ingestionClient.ingest and ingestionClient.level -- computed once, not twice', async () => {
      fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
      fakeIngestionClient.level.mockResolvedValue({ nodes: [] });
      fakeDryRunService.diff.mockResolvedValue([]);
      fakeOpenWebUiClient.uploadFile.mockResolvedValue('file-1');
      fakeOpenWebUiClient.pollFileProcessed.mockResolvedValue(true);
      fakeOpenWebUiClient.chatWithFullFileContext.mockResolvedValue({ content: 'Primer text.' });
      fakePrimerCacheRedis.get.mockResolvedValue(null);

      await runPipelineJob(
        { id: 'job-1', areaPath: 'Project\\Area1', adoProject: null, userId: 'user-1', mode: 'survey', fileBuffer: Buffer.from('x'), filename: 'x.pdf' },
        {
          ingestionClient: fakeIngestionClient as any,
          dryRunService: fakeDryRunService as any,
          idempotencyService: fakeIdempotencyService as any,
          prisma: fakePrisma as any,
          jobEventsPublisher: fakeJobEventsPublisher as any,
          mcpClient: fakeMcpClient as any,
          backfillService: fakeBackfillService as any,
          adoCredentialResolver: fakeAdoCredentialResolver as any,
          defaultLlmModel: 'gemma4:12b',
          openWebUiClientFactory: { getClientFor: jest.fn().mockResolvedValue(fakeOpenWebUiClient) } as any,
          primerCacheRedis: fakePrimerCacheRedis as any,
        },
      );

      const ingestPrimerArg = fakeIngestionClient.ingest.mock.calls[0][5];
      const levelPrimerArg = fakeIngestionClient.level.mock.calls[0][6];
      expect(ingestPrimerArg).toBe('Primer text.');
      expect(levelPrimerArg).toBe('Primer text.');
    });

    it('passes a fixed, generous numCtx on the primer chat call -- no per-document sizing is possible before /ingest has run', async () => {
      fakeIngestionClient.ingest.mockResolvedValue({ blocks: [] });
      fakeIngestionClient.level.mockResolvedValue({ nodes: [] });
      fakeDryRunService.diff.mockResolvedValue([]);
      fakeOpenWebUiClient.uploadFile.mockResolvedValue('file-1');
      fakeOpenWebUiClient.pollFileProcessed.mockResolvedValue(true);
      fakeOpenWebUiClient.chatWithFullFileContext.mockResolvedValue({ content: 'Primer text.' });
      fakePrimerCacheRedis.get.mockResolvedValue(null);

      await runPipelineJob(
        { id: 'job-1', areaPath: 'Project\\Area1', adoProject: null, userId: 'user-1', mode: 'survey', fileBuffer: Buffer.from('x'), filename: 'x.pdf' },
        {
          ingestionClient: fakeIngestionClient as any,
          dryRunService: fakeDryRunService as any,
          idempotencyService: fakeIdempotencyService as any,
          prisma: fakePrisma as any,
          jobEventsPublisher: fakeJobEventsPublisher as any,
          mcpClient: fakeMcpClient as any,
          backfillService: fakeBackfillService as any,
          adoCredentialResolver: fakeAdoCredentialResolver as any,
          defaultLlmModel: 'gemma4:12b',
          openWebUiClientFactory: { getClientFor: jest.fn().mockResolvedValue(fakeOpenWebUiClient) } as any,
          primerCacheRedis: fakePrimerCacheRedis as any,
        },
      );

      expect(fakeOpenWebUiClient.chatWithFullFileContext.mock.calls[0][2]).toEqual(expect.objectContaining({ numCtx: 32_768 }));
    });
  });
});

describe('runPipelineJob progress service wiring (job transparency B4)', () => {
  const ingestion = { ingest: jest.fn(), level: jest.fn(), checkDuplicate: jest.fn(), deleteDedupEntry: jest.fn() };
  const dryRun = { diff: jest.fn() };
  const prisma = {
    job: { update: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 1 }), findUnique: jest.fn().mockResolvedValue({ status: 'running' }) },
    auditEntry: { create: jest.fn() },
    dedupSkipAudit: { createMany: jest.fn() },
    jobFigureFile: { deleteMany: jest.fn() },
    areaPathBackfill: {
      findUnique: jest.fn().mockResolvedValue({ areaPath: 'Project\\Area1', lastBackfilledAt: new Date(), indexVersion: DEDUP_INDEX_VERSION, embedModel: '' }),
      upsert: jest.fn(),
    },
  };
  const publisher = { publish: jest.fn(), publishNarration: jest.fn() };
  const mcp = {
    discoverLinkTypes: jest.fn().mockResolvedValue([]),
    discoverFields: jest.fn().mockResolvedValue([]),
    queryIds: jest.fn().mockResolvedValue([]),
    getWorkItemsBatch: jest.fn().mockResolvedValue([]),
  };
  const baseDeps = () => ({
    ingestionClient: ingestion as any,
    dryRunService: dryRun as any,
    idempotencyService: { lookup: jest.fn(), record: jest.fn(), deleteByAdoWorkItemId: jest.fn() } as any,
    prisma: prisma as any,
    jobEventsPublisher: publisher as any,
    mcpClient: mcp as any,
    backfillService: { backfillAreaPath: jest.fn().mockResolvedValue({ scanned: 0, seeded: 0, skipped: 0, skippedReasons: {} }) } as any,
    adoCredentialResolver: { resolve: jest.fn().mockResolvedValue(undefined) } as any,
    defaultLlmModel: 'gemma4:12b',
  });
  const job = { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: null, mode: 'survey' as const, fileBuffer: Buffer.from(''), filename: 'x.txt' };

  afterEach(() => jest.clearAllMocks());

  it('tracks the leveling call, records duplicate-check units and finishes at diff_ready', async () => {
    ingestion.ingest.mockResolvedValue({ blocks: [] });
    ingestion.level.mockResolvedValue({ nodes: [] });
    dryRun.diff.mockImplementation(async (_inputs: unknown, _idem: unknown, _check: unknown, onProgress: (c: number, t: number, title: string) => void) => {
      onProgress(1, 2, 'Item');
      return [];
    });
    const stop = jest.fn().mockResolvedValue(undefined);
    const progressService = { track: jest.fn().mockResolvedValue(stop), record: jest.fn().mockResolvedValue(undefined), finish: jest.fn().mockResolvedValue(undefined) };

    await runPipelineJob(job, { ...baseDeps(), progressService: progressService as any });

    expect(progressService.track).toHaveBeenCalledWith('job-1');
    expect(stop).toHaveBeenCalledTimes(1);
    expect(progressService.record).toHaveBeenCalledWith('job-1', { stage: 'dedup', unit: 'items', done: 1, total: 2 });
    expect(progressService.finish).toHaveBeenCalledWith('job-1');
    // 100% must be published before diff_ready, which closes the browser's event stream.
    const diffReadyCall = publisher.publish.mock.calls.findIndex((c: unknown[]) => c[1] === 'diff_ready');
    expect(progressService.finish.mock.invocationCallOrder[0]).toBeLessThan(
      publisher.publish.mock.invocationCallOrder[diffReadyCall],
    );
    // Tracking started before the leveling call and stopped only after it.
    expect(progressService.track.mock.invocationCallOrder[0]).toBeLessThan(ingestion.level.mock.invocationCallOrder[0]);
    expect(ingestion.level.mock.invocationCallOrder[0]).toBeLessThan(stop.mock.invocationCallOrder[0]);
  });

  it('passes the job id to the duplicate check only when a progress service is configured (B9b)', async () => {
    ingestion.ingest.mockResolvedValue({ blocks: [] });
    ingestion.level.mockResolvedValue({ nodes: [] });
    ingestion.checkDuplicate.mockResolvedValue({ isDuplicate: false, matchedItemId: null, similarity: null });
    dryRun.diff.mockImplementation(async (_inputs: unknown, _idem: unknown, check: (t: string, ti: string, a: string) => Promise<unknown>) => {
      await check('Desc', 'Title', 'Project\\Area1');
      return [];
    });
    const stop = jest.fn().mockResolvedValue(undefined);
    const progressService = { track: jest.fn().mockResolvedValue(stop), record: jest.fn(), finish: jest.fn() };

    await runPipelineJob(job, { ...baseDeps(), progressService: progressService as any });
    expect(ingestion.checkDuplicate).toHaveBeenLastCalledWith('Desc', 'Title', 'Project\\Area1', undefined, undefined, 'job-1', expect.objectContaining({ typeCategory: undefined, scope: 'area_path' }));

    await runPipelineJob(job, baseDeps());
    expect(ingestion.checkDuplicate).toHaveBeenLastCalledWith('Desc', 'Title', 'Project\\Area1', undefined, undefined, undefined, expect.objectContaining({ typeCategory: undefined, scope: 'area_path' }));
  });

  it('stops tracking even when the leveling call fails', async () => {
    ingestion.ingest.mockResolvedValue({ blocks: [] });
    ingestion.level.mockRejectedValue(new Error('ingestion exploded'));
    const stop = jest.fn().mockResolvedValue(undefined);
    const progressService = { track: jest.fn().mockResolvedValue(stop), record: jest.fn(), finish: jest.fn() };

    await runPipelineJob(job, { ...baseDeps(), progressService: progressService as any }).catch(() => undefined);

    expect(stop).toHaveBeenCalledTimes(1);
    expect(progressService.finish).not.toHaveBeenCalled();
  });

  it('behaves exactly as before when no progress service is configured', async () => {
    ingestion.ingest.mockResolvedValue({ blocks: [] });
    ingestion.level.mockResolvedValue({ nodes: [] });
    dryRun.diff.mockResolvedValue([]);
    await expect(runPipelineJob(job, baseDeps())).resolves.toEqual([]);
  });
});


describe('runPipelineJob: what the duplicate check compares against', () => {
  function build(overrides: { job?: Record<string, unknown> } = {}) {
    const mcpClient = { discoverLinkTypes: jest.fn().mockResolvedValue([]), discoverFields: jest.fn().mockResolvedValue([]), queryIds: jest.fn().mockResolvedValue([]), getWorkItemsBatch: jest.fn().mockResolvedValue([]) };
    const prisma = {
      job: { update: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 1 }), findUnique: jest.fn().mockResolvedValue({ status: 'running' }) },
      auditEntry: { create: jest.fn() },
      dedupSkipAudit: { createMany: jest.fn() },
      jobFigureFile: { deleteMany: jest.fn() },
      areaPathBackfill: { findUnique: jest.fn().mockResolvedValue({ areaPath: 'Project\\Area1', lastBackfilledAt: new Date(), indexVersion: DEDUP_INDEX_VERSION, embedModel: '' }), upsert: jest.fn() },
    };
    const ingestion = {
      ingest: jest.fn().mockResolvedValue({ blocks: [] }),
      level: jest.fn().mockResolvedValue({ nodes: [] }),
      checkDuplicate: jest.fn().mockResolvedValue({ isDuplicate: false, matchedItemId: null, similarity: null }),
      deleteDedupEntry: jest.fn(),
    };
    const dryRun = { diff: jest.fn().mockResolvedValue([]) };
    const run = () =>
      runPipelineJob(
        { id: 'job-1', areaPath: 'Project\\Area1', adoProject: 'Project', userId: 'user-1', mode: 'baseline', fileBuffer: Buffer.from(''), filename: 'x.txt', ...overrides.job },
        {
          ingestionClient: ingestion as any,
          dryRunService: dryRun as any,
          idempotencyService: { deleteByAdoWorkItemId: jest.fn() } as any,
          prisma: prisma as any,
          jobEventsPublisher: { publish: jest.fn(), publishNarration: jest.fn() } as any,
          mcpClient: mcpClient as any,
          backfillService: { backfillAreaPath: jest.fn() } as any,
          adoCredentialResolver: { resolve: jest.fn().mockResolvedValue(undefined) } as any,
          defaultLlmModel: 'gemma4:12b',
        },
      );
    return { prisma, ingestion, dryRun, mcpClient, run };
  }

  it('asks for items of the same kind, searched in the area path and the ones under it unless the job says otherwise', async () => {
    const { ingestion, dryRun, run } = build();
    await run();

    await dryRun.diff.mock.calls[0][2]('text', 'title', 'Project\\Area1', 'Feature');

    expect(ingestion.checkDuplicate).toHaveBeenCalledWith('text', 'title', 'Project\\Area1', undefined, 'user-1', undefined, expect.objectContaining({ typeCategory: 'Feature', scope: 'area_path' }));
  });

  it('searches the whole project when the job was submitted that way', async () => {
    const { ingestion, dryRun, run } = build({ job: { dedupScope: 'project' } });
    await run();

    await dryRun.diff.mock.calls[0][2]('text', 'title', 'Project\\Area1', 'Requirement');

    expect(ingestion.checkDuplicate).toHaveBeenCalledWith('text', 'title', 'Project\\Area1', undefined, 'user-1', undefined, expect.objectContaining({ typeCategory: 'Requirement', scope: 'project' }));
  });

  it('says on the job that the duplicate check could not run, instead of quietly creating everything', async () => {
    const { ingestion, dryRun, prisma, run } = build();
    ingestion.checkDuplicate.mockRejectedValue(new Error('embedding service down'));
    dryRun.diff.mockImplementation(async (_inputs: unknown, _idem: unknown, check: (...args: string[]) => Promise<unknown>) => {
      for (const id of ['a', 'b']) await check('t', id, 'Project\\Area1', 'Requirement').catch(() => undefined);
      return [];
    });

    await run();

    expect(prisma.job.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          warnings: expect.arrayContaining([expect.objectContaining({ kind: 'dedup_check_failed', severity: 'pipeline_issue', detail: expect.objectContaining({ failed: 2 }) })]),
        }),
      }),
    );
  });

  it('adds no warning when every check ran', async () => {
    const { dryRun, prisma, run } = build();
    dryRun.diff.mockImplementation(async (_i: unknown, _d: unknown, check: (...args: string[]) => Promise<unknown>) => {
      await check('t', 'a', 'Project\\Area1', 'Requirement');
      return [];
    });

    await run();

    const warnings = (prisma.job.update.mock.calls.at(-1)?.[0]?.data?.warnings ?? []) as { kind: string }[];
    expect(warnings.some((w) => w.kind === 'dedup_check_failed')).toBe(false);
  });

  it('lists items whose skip was withheld (different Customer IDs or sections) in one Check notice, keeping them as creates', async () => {
    const { ingestion, dryRun, prisma, run } = build();
    ingestion.checkDuplicate.mockResolvedValue({
      isDuplicate: false, matchedItemId: '9', similarity: 0.95, judgeVerdict: 'equivalent', skipWithheldReason: 'different_section_paths',
    });
    dryRun.diff.mockImplementation(async (_i: unknown, _d: unknown, check: (...args: string[]) => Promise<unknown>) => {
      await check('t', 'a', 'Project\\Area1', 'Requirement', 'r1');
      return [];
    });

    await run();

    const warnings = (prisma.job.update.mock.calls.at(-1)?.[0]?.data?.warnings ?? []) as { kind: string; nodeIds: string[]; detail: any }[];
    const kept = warnings.find((w) => w.kind === 'near_duplicate_kept');
    expect(kept?.nodeIds).toEqual(['r1']);
    expect(kept?.detail.items).toEqual([{ localId: 'r1', existingAdoId: 9, reason: 'different_section_paths' }]);
  });

  it('does not say nothing was skipped about an item that a later check did skip', async () => {
    const { ingestion, dryRun, mcpClient, prisma, run } = build();
    mcpClient.getWorkItemsBatch.mockResolvedValue([{ id: 12, fields: {} }]); // the matched item still exists
    ingestion.checkDuplicate.mockResolvedValue({
      isDuplicate: false, matchedItemId: '9', similarity: 0.95, judgeVerdict: 'equivalent', skipWithheldReason: 'different_section_paths',
    });
    dryRun.diff.mockImplementation(async (_i: unknown, _d: unknown, check: (...args: string[]) => Promise<unknown>) => {
      await check('t', 'a', 'Project\\Area1', 'Requirement', 'r1');
      await check('t', 'a', 'Project\\Area1', 'Requirement', 'r2');
      return [
        { localId: 'r1', type: 'Requirement', title: 't', action: 'reuse', existingAdoId: 12 },
        { localId: 'r2', type: 'Requirement', title: 't', action: 'create', existingAdoId: null },
      ];
    });

    await run();

    const warnings = (prisma.job.update.mock.calls.at(-1)?.[0]?.data?.warnings ?? []) as { kind: string; nodeIds: string[] }[];
    expect(warnings.find((w) => w.kind === 'near_duplicate_kept')?.nodeIds).toEqual(['r2']);
  });
});
