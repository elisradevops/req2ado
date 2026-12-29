import { createHash } from 'node:crypto';
import { JobsController } from '../src/modules/pipeline/jobs.controller';
import { LlmProxyBearerGuard } from '../src/modules/llm/llm-proxy-bearer.guard';
import { BadRequestException } from '@nestjs/common';

// CanonicalDoc (ingestion/app/canonical/model.py) has no top-level `sections`
// field — only `document`, `blocks`, `tables`, `figures`. Each Block carries
// a `kind` (BlockKind str-enum, e.g. "heading", "paragraph", ...). Section
// count is therefore derived as the number of blocks whose kind is
// "heading", not a separate sections array.
// The explicit emergency rollback (STRUCTURE_ENGINE=legacy): submit tests about what both engines share (model freezing, the duplicate
// check's scope, hidden models) run on it; the SSE rules have their own tests below.
const legacyEngineIngestion = () => ({ structureStatus: jest.fn().mockResolvedValue({ engine: 'legacy', storageAuthorized: false, scope: [] }) });

describe('JobsController.preview', () => {
  it('returns block/section counts, file type, and the document map from the ingestion client response', async () => {
    const ingestionClient = {
      ingest: jest.fn().mockResolvedValue({
        blocks: [
          { kind: 'heading', heading_level: 1, number_label: '1', text: 'Introduction' },
          { kind: 'paragraph' },
          { kind: 'heading', heading_level: 2, number_label: '1.1', text: 'Scope' },
          { kind: 'paragraph' },
          { kind: 'figure' },
        ],
        figures: [{ id: 'fig-1' }, { id: 'fig-2' }],
        tables: [{ id: 'tbl-1', cells: [[{}, {}], [{}, {}]] }],
      }),
    };
    const jobsService = { submit: jest.fn() };
    const etaService = { estimate: jest.fn().mockResolvedValue({ mode: 'baseline', estimateMinutes: 1 }) };
    const controller = new JobsController(jobsService as any, ingestionClient as any, {} as any, {} as any, {} as any, etaService as any, 500 * 1024 * 1024);

    const file = { buffer: Buffer.from('x'), originalname: 'req.docx', size: 4 } as Express.Multer.File;
    const result = await controller.preview(file, undefined, undefined);

    // The document's size in tokens (headings 'Introduction' + 'Scope' only carry text here: 12 + 5 characters), for the cost forecast.
    expect(result.documentTokens).toBe(Math.round(17 * 0.25));
    // P5: the content hash the result cache keys on, so the wizard can ask GET /jobs/cached-result once mode and model are chosen.
    expect(result.fileHash).toBe(createHash('sha256').update(file.buffer).digest('hex'));

    // skipVision=true: preview only needs blockCount/sectionCount/fileType,
    // never figure captions -- must not pay the per-image vision-LLM cost
    // (confirmed live: 28s instead of ~30ms for one small embedded image).
    expect(ingestionClient.ingest).toHaveBeenCalledWith(file.buffer, 'req.docx', true);
    // DESIGN.md §11.2.3.d -- estimate() is called with the real parsed
    // counts and defaults mode to 'baseline' when the caller (here, and
    // NewJobWizard.tsx before the user picks anything) hasn't specified one.
    expect(etaService.estimate).toHaveBeenCalledWith({
      mode: 'baseline',
      blockCount: 5,
      figureCount: 2,
      model: undefined,
      tableCount: 1,
      cellCount: 4,
    });
    expect(result).toEqual({
      blockCount: 5,
      sectionCount: 2,
      figureCount: 2,
      depth: 2,
      fileType: 'docx',
      fileHash: expect.any(String),
      documentTokens: expect.any(Number),
      estimate: { mode: 'baseline', estimateMinutes: 1 },
      tableCount: 1,
      rowCount: 1,
      columnCount: 2,
      openTbdCount: 0,
      // Each section's heading block itself counts toward that section's
      // own blockCount (it's a real content block, not just a divider) --
      // "1" = its own heading + 1 paragraph = 2; "1.1" = its own heading + 1
      // paragraph + 1 figure block = 3.
      documentMap: [
        { number: '1', title: 'Introduction', blockCount: 2, figureCount: 0 },
        { number: '1.1', title: 'Scope', blockCount: 3, figureCount: 1 },
      ],
      // The overview is made from the parsed document alone, at once: no study of it, no model.
      overview: expect.objectContaining({ lines: expect.arrayContaining([expect.stringMatching(/^Structure: /)]), caveat: null }),
      leftOut: null,
    });
  });

  it('shows how the baseline parser would build the tree, and still answers when that cannot be had', async () => {
    const doc = { blocks: [{ kind: 'heading', heading_level: 1, number_label: '1', text: 'Scope' }, { kind: 'paragraph', text: 'It covers the unit.' }], figures: [], tables: [] };
    const make = (level: jest.Mock) =>
      new JobsController({ submit: jest.fn() } as any, { ingest: jest.fn().mockResolvedValue(doc), level } as any, {} as any, {} as any, {} as any, { estimate: jest.fn().mockResolvedValue({}) } as any, 500 * 1024 * 1024);
    const file = { buffer: Buffer.from('x'), originalname: 'req.docx', size: 4 } as Express.Multer.File;

    const level = jest.fn().mockResolvedValue({ nodes: [{ local_id: 'e', type: 'Epic', parent_local_id: null }, { local_id: 'f', type: 'Feature', parent_local_id: 'e' }] });
    const ok = await make(level).preview(file, undefined, undefined);
    expect(level).toHaveBeenCalledWith(doc, 'baseline', undefined, undefined, undefined, undefined, undefined, undefined, expect.any(AbortSignal)); // abortable: a slow ingestion is not left running
    expect(ok.overview.profile.baselineTree).toEqual({ epics: 1, features: 1, requirements: 0, depth: 2, roots: 1 });
    expect(ok.overview.structureHint).toMatch(/context only/i);
    expect(ok.overview.structureHint).toMatch(/1 Epic, 1 Feature and 0 Requirements/);

    // a hung ingestion: the preview answers after the short bound and cancels the call
    jest.useFakeTimers();
    let seen: AbortSignal | undefined;
    // like the real request, a hung call ends with an error once it is aborted
    const hung = jest.fn().mockImplementation(
      (...args: unknown[]) =>
        new Promise((_resolve, reject) => {
          seen = args[8] as AbortSignal;
          seen.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    );
    let slow: Awaited<ReturnType<JobsController['preview']>>;
    try {
      const pending = make(hung).preview(file, undefined, undefined);
      await jest.advanceTimersByTimeAsync(9_000);
      slow = await pending;
    } finally {
      jest.useRealTimers();
    }
    expect(slow.overview.profile.baselineTree).toBeUndefined();
    expect(seen?.aborted).toBe(true);

    const failed = await make(jest.fn().mockRejectedValue(new Error('down'))).preview(file, undefined, undefined);
    expect(failed.overview.profile.baselineTree).toBeUndefined();
    expect((failed.overview.lines ?? []).length).toBeGreaterThan(0);
  });

  it('returns figureCount 0 and depth 0 when the document has no figures or headings', async () => {
    const ingestionClient = {
      // figures/tables always present on a real CanonicalDoc (Field(default_factory=list)
      // on the pydantic side) -- this fixture previously omitted figures entirely,
      // which JobsController.preview's simplified (no longer defensive) field
      // access no longer tolerates, matching the real, always-populated contract.
      ingest: jest.fn().mockResolvedValue({ blocks: [{ kind: 'paragraph' }], figures: [], tables: [] }),
    };
    const jobsService = { submit: jest.fn() };
    const etaService = { estimate: jest.fn().mockResolvedValue({ mode: 'baseline', estimateMinutes: 1 }) };
    const controller = new JobsController(jobsService as any, ingestionClient as any, {} as any, {} as any, {} as any, etaService as any, 500 * 1024 * 1024);

    const file = { buffer: Buffer.from('x'), originalname: 'req.docx', size: 4 } as Express.Multer.File;
    const result = await controller.preview(file, undefined, undefined);

    expect(result).toEqual({
      blockCount: 1,
      sectionCount: 0,
      figureCount: 0,
      depth: 0,
      fileType: 'docx',
      fileHash: expect.any(String),
      documentTokens: expect.any(Number),
      estimate: { mode: 'baseline', estimateMinutes: 1 },
      tableCount: 0,
      rowCount: 0,
      columnCount: 0,
      openTbdCount: 0,
      documentMap: [],
      overview: expect.objectContaining({ lines: expect.any(Array) }),
      leftOut: null,
    });
  });

  it('throws BadRequestException when no file is provided', async () => {
    const jobsService = { submit: jest.fn() };
    const ingestionClient = { ingest: jest.fn() };
    const controller = new JobsController(jobsService as any, ingestionClient as any, {} as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024);

    await expect(controller.preview(undefined, undefined, undefined)).rejects.toThrow('file is required');
    expect(ingestionClient.ingest).not.toHaveBeenCalled();
  });

  it('throws PayloadTooLargeException when file exceeds maxUploadSizeBytes', async () => {
    const jobsService = { submit: jest.fn() };
    const ingestionClient = { ingest: jest.fn() };
    const maxUploadSize = 10 * 1024 * 1024; // 10MB
    const controller = new JobsController(jobsService as any, ingestionClient as any, {} as any, {} as any, {} as any, {} as any, maxUploadSize);

    const file = { buffer: Buffer.from('x'), originalname: 'req.docx', size: 20 * 1024 * 1024 } as Express.Multer.File;

    await expect(controller.preview(file, undefined, undefined)).rejects.toThrow('file exceeds the 10MB upload limit');
    expect(ingestionClient.ingest).not.toHaveBeenCalled();
  });

  it('throws BadRequestException when file has unsupported extension', async () => {
    const jobsService = { submit: jest.fn() };
    const ingestionClient = { ingest: jest.fn() };
    const controller = new JobsController(jobsService as any, ingestionClient as any, {} as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024);

    const file = { buffer: Buffer.from('x'), originalname: 'req.exe', size: 4 } as Express.Multer.File;

    await expect(controller.preview(file, undefined, undefined)).rejects.toThrow('unsupported file type: .exe');
    expect(ingestionClient.ingest).not.toHaveBeenCalled();
  });

  it.each(['.doc', '.xls', '.csv', '.DOC', '.Xls'])('accepts a %s file and hands it to ingestion, which reads it', async (extension) => {
    const ingestionClient = { ingest: jest.fn().mockResolvedValue({ blocks: [], tables: [], figures: [] }) };
    const etaService = { estimate: jest.fn().mockResolvedValue({ mode: 'baseline', estimateMinutes: 1 }) };
    const controller = new JobsController({} as any, ingestionClient as any, {} as any, {} as any, {} as any, etaService as any, 500 * 1024 * 1024);

    const file = { buffer: Buffer.from('x'), originalname: `req${extension}`, size: 4 } as Express.Multer.File;
    const result = await controller.preview(file, undefined, undefined);

    expect(ingestionClient.ingest).toHaveBeenCalledWith(file.buffer, `req${extension}`, true);
    expect(result.fileType).toBe(extension.slice(1).toLowerCase());
  });
});

describe('JobsController.getById', () => {
  const TEST_USER = { userId: 'user-descriptor-1', displayName: 'Jane Doe' } as any;
  const TEST_JOB = {
    id: 'job-1',
    userId: 'user-descriptor-1',
    status: 'diff_ready',
    mode: 'survey',
    dryRunDiff: [{ localId: 'n0', type: 'Requirement' }],
    warnings: [],
    kbCitations: [],
    createdAt: new Date('2026-01-01'),
    areaPath: 'Project\\Area1',
    originalFilename: 'req.docx',
  };

  it('starts the ADO-backed lookups together instead of one after another (the job fetch waited on their sum)', async () => {
    const jobsService = { getById: jest.fn().mockResolvedValue(TEST_JOB) };
    const adoCredentialResolver = { resolve: jest.fn().mockResolvedValue({ orgUrl: 'https://ado.example', pat: 'x' }) };
    let releaseCatalog: (value: Record<string, never>) => void = () => {};
    const workItemTypeCatalogService = {
      resolve: jest.fn(() => new Promise<Record<string, never>>((resolve) => { releaseCatalog = resolve; })),
      resolveCategoryLabels: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' }),
      resolveRequirementClassificationField: jest.fn().mockResolvedValue(null),
    };
    const controller = new JobsController(
      jobsService as any, {} as any, {} as any, adoCredentialResolver as any, workItemTypeCatalogService as any, {} as any, 500 * 1024 * 1024,
    );

    const pending = controller.getById('job-1', TEST_USER);
    await new Promise((resolve) => setImmediate(resolve)); // the catalog lookup is still in flight here
    expect(workItemTypeCatalogService.resolveCategoryLabels).toHaveBeenCalled();
    expect(workItemTypeCatalogService.resolveRequirementClassificationField).toHaveBeenCalled();
    releaseCatalog({});
    await pending;
  });

  it('keeps the other lookups when one of them fails', async () => {
    const jobsService = { getById: jest.fn().mockResolvedValue(TEST_JOB) };
    const adoCredentialResolver = { resolve: jest.fn().mockResolvedValue({ orgUrl: 'https://ado.example', pat: 'x' }) };
    const workItemTypeCatalogService = {
      resolve: jest.fn().mockRejectedValue(new Error('ADO down')),
      resolveCategoryLabels: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'User Story' }),
      resolveRequirementClassificationField: jest.fn().mockResolvedValue({ referenceName: 'X', allowedValues: ['A'] }),
    };
    const controller = new JobsController(
      jobsService as any, {} as any, {} as any, adoCredentialResolver as any, workItemTypeCatalogService as any, {} as any, 500 * 1024 * 1024,
    );

    const result = await controller.getById('job-1', TEST_USER);

    expect(result.workItemTypeCatalog).toEqual({});
    expect(result.workItemTypeCategoryLabels.Requirement).toBe('User Story');
    expect(result.requirementClassificationField).toEqual({ referenceName: 'X', allowedValues: ['A'] });
  });

  it('embeds the resolved work-item-type catalog directly in the response -- no separate frontend request needed', async () => {
    const jobsService = { getById: jest.fn().mockResolvedValue(TEST_JOB) };
    const adoCredentialResolver = { resolve: jest.fn().mockResolvedValue({ orgUrl: 'https://ado.example', pat: 'x' }) };
    const catalog = { Requirement: { color: '#009CCC', iconDataUrl: 'data:image/svg+xml;base64,AAA' } };
    const classificationField = { referenceName: 'Microsoft.VSTS.CMMI.RequirementType', allowedValues: ['Functional', 'Safety'] };
    const workItemTypeCatalogService = {
      resolve: jest.fn().mockResolvedValue(catalog),
      resolveCategoryLabels: jest.fn().mockResolvedValue({ Epic: 'Epic', Feature: 'Feature', Requirement: 'User Story' }),
      resolveRequirementClassificationField: jest.fn().mockResolvedValue(classificationField),
    };
    const controller = new JobsController(
      jobsService as any, {} as any, {} as any, adoCredentialResolver as any, workItemTypeCatalogService as any, {} as any, 500 * 1024 * 1024,
    );

    const result = await controller.getById('job-1', TEST_USER);

    // Derives the team project from the job's OWN areaPath (its first
    // path segment) -- the frontend never has to send this back.
    expect(workItemTypeCatalogService.resolve).toHaveBeenCalledWith('Project', { orgUrl: 'https://ado.example', pat: 'x' });
    expect(result.workItemTypeCatalog).toEqual(catalog);
    // CR: reparent -- the category->real-name label map used by
    // AddChildForm's type picker (label only, never the submitted value).
    expect(workItemTypeCatalogService.resolveCategoryLabels).toHaveBeenCalledWith('Project', { orgUrl: 'https://ado.example', pat: 'x' });
    expect(result.workItemTypeCategoryLabels).toEqual({ Epic: 'Epic', Feature: 'Feature', Requirement: 'User Story' });
    expect(workItemTypeCatalogService.resolveRequirementClassificationField).toHaveBeenCalledWith('Project', { orgUrl: 'https://ado.example', pat: 'x' });
    expect(result.requirementClassificationField).toEqual(classificationField);
    expect((result as any).userId).toBeUndefined(); // still stripped, same as before this field existed
  });

  it('falls back to the identity category-label map when there is no diff yet', async () => {
    const jobsService = { getById: jest.fn().mockResolvedValue({ ...TEST_JOB, dryRunDiff: null }) };
    const controller = new JobsController(
      jobsService as any, {} as any, {} as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024,
    );

    const result = await controller.getById('job-1', TEST_USER);

    expect(result.workItemTypeCategoryLabels).toEqual({ Epic: 'Epic', Feature: 'Feature', Requirement: 'Requirement' });
  });

  it('does not attempt catalog resolution when the job has no diff yet (still running)', async () => {
    const jobsService = { getById: jest.fn().mockResolvedValue({ ...TEST_JOB, dryRunDiff: null }) };
    const adoCredentialResolver = { resolve: jest.fn() };
    const workItemTypeCatalogService = { resolve: jest.fn() };
    const controller = new JobsController(
      jobsService as any, {} as any, {} as any, adoCredentialResolver as any, workItemTypeCatalogService as any, {} as any, 500 * 1024 * 1024,
    );

    const result = await controller.getById('job-1', TEST_USER);

    expect(adoCredentialResolver.resolve).not.toHaveBeenCalled();
    expect(workItemTypeCatalogService.resolve).not.toHaveBeenCalled();
    expect(result.workItemTypeCatalog).toEqual({});
  });

  it('falls back to an empty catalog when there is no vaulted ADO credential', async () => {
    const jobsService = { getById: jest.fn().mockResolvedValue(TEST_JOB) };
    const adoCredentialResolver = { resolve: jest.fn().mockResolvedValue(undefined) };
    const workItemTypeCatalogService = { resolve: jest.fn() };
    const controller = new JobsController(
      jobsService as any, {} as any, {} as any, adoCredentialResolver as any, workItemTypeCatalogService as any, {} as any, 500 * 1024 * 1024,
    );

    const result = await controller.getById('job-1', TEST_USER);

    expect(workItemTypeCatalogService.resolve).not.toHaveBeenCalled();
    expect(result.workItemTypeCatalog).toEqual({});
  });

  it('falls back to an empty catalog (never fails the job fetch) when catalog resolution throws', async () => {
    const jobsService = { getById: jest.fn().mockResolvedValue(TEST_JOB) };
    const adoCredentialResolver = { resolve: jest.fn().mockResolvedValue({ orgUrl: 'https://ado.example', pat: 'x' }) };
    const workItemTypeCatalogService = { resolve: jest.fn().mockRejectedValue(new Error('ADO unreachable')) };
    const controller = new JobsController(
      jobsService as any, {} as any, {} as any, adoCredentialResolver as any, workItemTypeCatalogService as any, {} as any, 500 * 1024 * 1024,
    );

    const result = await controller.getById('job-1', TEST_USER);

    expect(result.workItemTypeCatalog).toEqual({});
    expect(result.id).toBe('job-1'); // the job itself is still returned
  });

  it("returns each unattached figure's suggested item as assetSuggestions", async () => {
    const job = {
      ...TEST_JOB,
      areaPath: '',
      dryRunDiff: [
        { localId: 'n0', parentLocalId: null, type: 'Requirement', action: 'create', sourceRef: { blockId: 'b2', lastBlockId: 'b3' } },
        { localId: 'n1', parentLocalId: null, type: 'Requirement', action: 'create', sourceRef: { blockId: 'b9', lastBlockId: null } },
      ],
      warnings: [
        'a plain warning',
        { kind: 'assets_unattached', detail: { figure_ids: ['f0', 'f1'], table_ids: ['t0'], figure_blocks: { f0: 'b5', f1: null } } },
      ],
    };
    const controller = new JobsController(
      { getById: jest.fn().mockResolvedValue(job) } as any, {} as any, {} as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024,
    );

    const result = await controller.getById('job-1', TEST_USER);

    expect(result.assetSuggestions).toEqual({ f0: 'n0', f1: null, t0: null });
  });

  it('returns empty assetSuggestions when the job has no unattached-assets record', async () => {
    const controller = new JobsController(
      { getById: jest.fn().mockResolvedValue({ ...TEST_JOB, areaPath: '', warnings: ['a plain warning'] }) } as any,
      {} as any, {} as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024,
    );

    const result = await controller.getById('job-1', TEST_USER);

    expect(result.assetSuggestions).toEqual({});
  });
});

describe('JobsController.editDiffEntry', () => {
  const TEST_USER = { userId: 'user-descriptor-1', displayName: 'Jane Doe' } as any;
  const TEST_JOB = { id: 'job-1', userId: 'user-descriptor-1', status: 'diff_ready' };

  it('passes title/description/customerId through to jobsService.editDiffEntry', async () => {
    const jobsService = {
      getById: jest.fn().mockResolvedValue(TEST_JOB),
      editDiffEntry: jest.fn().mockResolvedValue([{ localId: 'n0' }]),
    };
    const controller = new JobsController(jobsService as any, {} as any, {} as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024);

    await controller.editDiffEntry('job-1', 'n0', TEST_USER, 'New Title', 'New desc', '1.1.2.2', undefined, undefined);

    expect(jobsService.editDiffEntry).toHaveBeenCalledWith('job-1', 'n0', {
      title: 'New Title',
      description: 'New desc',
      customerId: '1.1.2.2',
    });
  });

  it('trims a real customerId and treats whitespace-only as clearing it to null', async () => {
    const jobsService = {
      getById: jest.fn().mockResolvedValue(TEST_JOB),
      editDiffEntry: jest.fn().mockResolvedValue([]),
    };
    const controller = new JobsController(jobsService as any, {} as any, {} as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024);

    await controller.editDiffEntry('job-1', 'n0', TEST_USER, undefined, undefined, '  1.1.2.2  ', undefined, undefined);
    expect(jobsService.editDiffEntry).toHaveBeenLastCalledWith('job-1', 'n0', expect.objectContaining({ customerId: '1.1.2.2' }));

    await controller.editDiffEntry('job-1', 'n0', TEST_USER, undefined, undefined, '   ', undefined, undefined);
    expect(jobsService.editDiffEntry).toHaveBeenLastCalledWith('job-1', 'n0', expect.objectContaining({ customerId: null }));
  });

  // The review UI sends null (not undefined) for a field the reviewer left blank: that clears it. It used to throw
  // "Cannot read properties of null (reading 'trim')" and answer 500, so no Requirement with an empty SE coverage reference could be saved.
  it('treats an explicit null customerId or seCoverageRef as clearing it, not as a crash', async () => {
    const jobsService = {
      getById: jest.fn().mockResolvedValue(TEST_JOB),
      editDiffEntry: jest.fn().mockResolvedValue([]),
    };
    const controller = new JobsController(jobsService as any, {} as any, {} as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024);

    await controller.editDiffEntry('job-1', 'n0', TEST_USER, 'T', 'D', null as any, undefined, null as any);

    expect(jobsService.editDiffEntry).toHaveBeenCalledWith('job-1', 'n0', expect.objectContaining({ customerId: null, seCoverageRef: null }));
  });

  it('rejects a customerId or seCoverageRef that is neither a string nor null', async () => {
    const jobsService = { getById: jest.fn().mockResolvedValue(TEST_JOB), editDiffEntry: jest.fn() };
    const controller = new JobsController(jobsService as any, {} as any, {} as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024);

    await expect(controller.editDiffEntry('job-1', 'n0', TEST_USER, undefined, undefined, 5 as any, undefined, undefined)).rejects.toThrow('customerId must be a string');
    await expect(controller.editDiffEntry('job-1', 'n0', TEST_USER, undefined, undefined, undefined, undefined, {} as any)).rejects.toThrow('seCoverageRef must be a string');
    expect(jobsService.editDiffEntry).not.toHaveBeenCalled();
  });

  it('leaves customerId untouched (undefined in the patch) when the caller omits it entirely', async () => {
    const jobsService = {
      getById: jest.fn().mockResolvedValue(TEST_JOB),
      editDiffEntry: jest.fn().mockResolvedValue([]),
    };
    const controller = new JobsController(jobsService as any, {} as any, {} as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024);

    await controller.editDiffEntry('job-1', 'n0', TEST_USER, 'New Title', undefined, undefined, undefined, undefined);

    expect(jobsService.editDiffEntry).toHaveBeenCalledWith('job-1', 'n0', {
      title: 'New Title',
      description: undefined,
      customerId: undefined,
    });
  });

  it('rejects a customerId over the length limit', async () => {
    const jobsService = {
      getById: jest.fn().mockResolvedValue(TEST_JOB),
      editDiffEntry: jest.fn(),
    };
    const controller = new JobsController(jobsService as any, {} as any, {} as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024);

    await expect(
      controller.editDiffEntry('job-1', 'n0', TEST_USER, undefined, undefined, 'x'.repeat(129), undefined, undefined),
    ).rejects.toThrow(/exceeds the 128-character limit/i);
    expect(jobsService.editDiffEntry).not.toHaveBeenCalled();
  });

  it('passes valid tags through to jobsService.editDiffEntry', async () => {
    const jobsService = {
      getById: jest.fn().mockResolvedValue(TEST_JOB),
      editDiffEntry: jest.fn().mockResolvedValue([]),
    };
    const controller = new JobsController(jobsService as any, {} as any, {} as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024);

    await controller.editDiffEntry('job-1', 'n0', TEST_USER, undefined, undefined, undefined, ['functional', 'safety'], undefined);

    expect(jobsService.editDiffEntry).toHaveBeenCalledWith(
      'job-1', 'n0',
      expect.objectContaining({ tags: ['functional', 'safety'] }),
    );
  });

  it('rejects a tag outside the closed vocabulary', async () => {
    const jobsService = {
      getById: jest.fn().mockResolvedValue(TEST_JOB),
      editDiffEntry: jest.fn(),
    };
    const controller = new JobsController(jobsService as any, {} as any, {} as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024);

    await expect(
      controller.editDiffEntry('job-1', 'n0', TEST_USER, undefined, undefined, undefined, ['not_a_real_tag'], undefined),
    ).rejects.toThrow(/unknown classification tag/i);
    expect(jobsService.editDiffEntry).not.toHaveBeenCalled();
  });

  it('leaves tags untouched (undefined in the patch) when the caller omits it entirely', async () => {
    const jobsService = {
      getById: jest.fn().mockResolvedValue(TEST_JOB),
      editDiffEntry: jest.fn().mockResolvedValue([]),
    };
    const controller = new JobsController(jobsService as any, {} as any, {} as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024);

    await controller.editDiffEntry('job-1', 'n0', TEST_USER, 'New Title', undefined, undefined, undefined, undefined);

    expect(jobsService.editDiffEntry).toHaveBeenCalledWith('job-1', 'n0', expect.objectContaining({ tags: undefined }));
  });
});

describe('JobsController.moveDiffEntry', () => {
  const TEST_USER = { userId: 'user-descriptor-1', displayName: 'Jane Doe' } as any;
  const TEST_JOB = { id: 'job-1', userId: 'user-descriptor-1', status: 'diff_ready' };

  it('delegates to jobsService.moveDiffEntry with parentLocalId/anchorLocalId/placement', async () => {
    const jobsService = {
      getById: jest.fn().mockResolvedValue(TEST_JOB),
      moveDiffEntry: jest.fn().mockResolvedValue([{ localId: 'n0', parentLocalId: 'n1' }]),
    };
    const controller = new JobsController(jobsService as any, {} as any, {} as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024);

    const result = await controller.moveDiffEntry('job-1', 'n0', TEST_USER, 'n1', 'n2', 'before');

    expect(jobsService.moveDiffEntry).toHaveBeenCalledWith('job-1', 'n0', {
      parentLocalId: 'n1',
      anchorLocalId: 'n2',
      placement: 'before',
    });
    expect(result).toEqual({ dryRunDiff: [{ localId: 'n0', parentLocalId: 'n1', attachFigureIds: [] }] });
  });

  it('accepts an explicit null parentLocalId (root placement)', async () => {
    const jobsService = {
      getById: jest.fn().mockResolvedValue(TEST_JOB),
      moveDiffEntry: jest.fn().mockResolvedValue([]),
    };
    const controller = new JobsController(jobsService as any, {} as any, {} as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024);

    await controller.moveDiffEntry('job-1', 'n0', TEST_USER, null, undefined, undefined);

    expect(jobsService.moveDiffEntry).toHaveBeenCalledWith('job-1', 'n0', {
      parentLocalId: null,
      anchorLocalId: undefined,
      placement: undefined,
    });
  });

  it('rejects a missing parentLocalId (undefined is not the same as null)', async () => {
    const jobsService = { getById: jest.fn(), moveDiffEntry: jest.fn() };
    const controller = new JobsController(jobsService as any, {} as any, {} as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024);

    await expect(controller.moveDiffEntry('job-1', 'n0', TEST_USER, undefined, undefined, undefined)).rejects.toThrow(
      'parentLocalId is required',
    );
    expect(jobsService.getById).not.toHaveBeenCalled();
  });

  it('rejects an invalid placement value', async () => {
    const jobsService = { getById: jest.fn(), moveDiffEntry: jest.fn() };
    const controller = new JobsController(jobsService as any, {} as any, {} as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024);

    await expect(controller.moveDiffEntry('job-1', 'n0', TEST_USER, 'n1', undefined, 'sideways' as any)).rejects.toThrow(
      "placement must be 'before' or 'after'",
    );
  });

  it('404s for a job that does not belong to the caller', async () => {
    const jobsService = { getById: jest.fn().mockResolvedValue({ ...TEST_JOB, userId: 'someone-else' }), moveDiffEntry: jest.fn() };
    const controller = new JobsController(jobsService as any, {} as any, {} as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024);

    await expect(controller.moveDiffEntry('job-1', 'n0', TEST_USER, 'n1', undefined, undefined)).rejects.toThrow('not found');
    expect(jobsService.moveDiffEntry).not.toHaveBeenCalled();
  });
});

describe('JobsController.setDiffEntriesReviewed', () => {
  const TEST_USER = { userId: 'user-descriptor-1', displayName: 'Jane Doe' } as any;
  const TEST_JOB = { id: 'job-1', userId: 'user-descriptor-1', status: 'diff_ready' };
  const make = (jobsService: any) =>
    new JobsController(jobsService, {} as any, {} as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024);

  it('delegates to jobsService.setDiffEntriesReviewed and returns the new diff', async () => {
    const jobsService = {
      getById: jest.fn().mockResolvedValue(TEST_JOB),
      setDiffEntriesReviewed: jest.fn().mockResolvedValue([{ localId: 'n0', reviewed: true }]),
    };

    const result = await make(jobsService).setDiffEntriesReviewed('job-1', TEST_USER, ['n0', 'n1'], true);

    expect(jobsService.setDiffEntriesReviewed).toHaveBeenCalledWith('job-1', ['n0', 'n1'], true);
    expect(result).toEqual({ dryRunDiff: [{ localId: 'n0', reviewed: true, attachFigureIds: [] }] });
  });

  it.each([
    ['a non-boolean reviewed', ['n0'], 'yes', 'reviewed must be a boolean'],
    ['a missing localIds', undefined, true, 'localIds must be a non-empty array'],
    ['an empty localIds', [], true, 'localIds must be a non-empty array'],
    ['non-string ids', ['n0', 7], true, 'localIds must be a non-empty array'],
    ['an empty-string id', ['n0', ''], true, 'localIds must be a non-empty array'],
  ])('rejects %s before touching the job', async (_label, localIds, reviewed, message) => {
    const jobsService = { getById: jest.fn(), setDiffEntriesReviewed: jest.fn() };

    await expect(make(jobsService).setDiffEntriesReviewed('job-1', TEST_USER, localIds as any, reviewed as any)).rejects.toThrow(message);
    expect(jobsService.getById).not.toHaveBeenCalled();
    expect(jobsService.setDiffEntriesReviewed).not.toHaveBeenCalled();
  });

  it('404s for a job that does not belong to the caller', async () => {
    const jobsService = { getById: jest.fn().mockResolvedValue({ ...TEST_JOB, userId: 'someone-else' }), setDiffEntriesReviewed: jest.fn() };

    await expect(make(jobsService).setDiffEntriesReviewed('job-1', TEST_USER, ['n0'], true)).rejects.toThrow('not found');
    expect(jobsService.setDiffEntriesReviewed).not.toHaveBeenCalled();
  });

  it("is declared before ':id/diff/:localId' so 'reviewed' is not captured as a localId", () => {
    // Express matches in declaration order; the parametric PATCH route would
    // swallow PATCH /jobs/:id/diff/reviewed if it came first.
    const names = Object.getOwnPropertyNames(JobsController.prototype);
    expect(names.indexOf('setDiffEntriesReviewed')).toBeLessThan(names.indexOf('editDiffEntry'));
  });
});

describe('JobsController.setWarningsAcknowledged', () => {
  const TEST_USER = { userId: 'user-descriptor-1', displayName: 'Jane Doe' } as any;
  const TEST_JOB = { id: 'job-1', userId: 'user-descriptor-1', status: 'diff_ready' };
  const make = (jobsService: any) =>
    new JobsController(jobsService, {} as any, {} as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024);

  it('delegates by kind, with optional raws, and returns the warnings', async () => {
    const jobsService = {
      getById: jest.fn().mockResolvedValue(TEST_JOB),
      setWarningsAcknowledged: jest.fn().mockResolvedValue([{ kind: 'zero_nodes', acknowledged: true }]),
    };

    const result = await make(jobsService).setWarningsAcknowledged('job-1', TEST_USER, 'zero_nodes', ['raw one'], true);

    expect(jobsService.setWarningsAcknowledged).toHaveBeenCalledWith('job-1', { kind: 'zero_nodes', raws: ['raw one'], acknowledged: true });
    expect(result).toEqual({ warnings: [{ kind: 'zero_nodes', acknowledged: true }] });
  });

  it('allows omitting raws to acknowledge the whole kind', async () => {
    const jobsService = { getById: jest.fn().mockResolvedValue(TEST_JOB), setWarningsAcknowledged: jest.fn().mockResolvedValue([]) };

    await make(jobsService).setWarningsAcknowledged('job-1', TEST_USER, 'zero_nodes', undefined, false);

    expect(jobsService.setWarningsAcknowledged).toHaveBeenCalledWith('job-1', { kind: 'zero_nodes', raws: undefined, acknowledged: false });
  });

  it.each([
    ['a non-boolean acknowledged', 'zero_nodes', undefined, 1, 'acknowledged must be a boolean'],
    ['a missing kind', undefined, undefined, true, 'kind must be a non-empty string'],
    ['an empty kind', '', undefined, true, 'kind must be a non-empty string'],
    ['an empty raws list', 'zero_nodes', [], true, 'raws, when given'],
    ['non-string raws', 'zero_nodes', [1], true, 'raws, when given'],
  ])('rejects %s before touching the job', async (_label, kind, raws, acknowledged, message) => {
    const jobsService = { getById: jest.fn(), setWarningsAcknowledged: jest.fn() };

    await expect(make(jobsService).setWarningsAcknowledged('job-1', TEST_USER, kind as any, raws as any, acknowledged as any)).rejects.toThrow(message);
    expect(jobsService.getById).not.toHaveBeenCalled();
  });

  it('404s for a job that does not belong to the caller', async () => {
    const jobsService = { getById: jest.fn().mockResolvedValue({ ...TEST_JOB, userId: 'someone-else' }), setWarningsAcknowledged: jest.fn() };

    await expect(make(jobsService).setWarningsAcknowledged('job-1', TEST_USER, 'zero_nodes', undefined, true)).rejects.toThrow('not found');
    expect(jobsService.setWarningsAcknowledged).not.toHaveBeenCalled();
  });
});

describe('JobsController.retryEnhancement', () => {
  const TEST_USER = { userId: 'user-descriptor-1', displayName: 'Jane Doe' } as any;
  const TEST_JOB = { id: 'job-1', userId: 'user-descriptor-1', status: 'diff_ready' };
  const make = (jobsService: any) =>
    new JobsController(jobsService, {} as any, {} as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024);

  it('delegates with de-duplicated ids and returns the service result', async () => {
    const jobsService = { getById: jest.fn().mockResolvedValue(TEST_JOB), modelOf: jest.fn().mockResolvedValue(null), retryEnhancement: jest.fn().mockResolvedValue({ enhanced: ['a'] }) };

    const result = await make(jobsService).retryEnhancement('job-1', TEST_USER, 'enhancement_call_failed', 'synthesis', ['a', 'a', 'b']);

    expect(jobsService.retryEnhancement).toHaveBeenCalledWith('job-1', { kind: 'enhancement_call_failed', pass: 'synthesis', localIds: ['a', 'b'] });
    expect(result).toEqual({ enhanced: ['a'] });
  });

  it('accepts the parent_summary pass (batches of up to 25)', async () => {
    const jobsService = { getById: jest.fn().mockResolvedValue(TEST_JOB), modelOf: jest.fn().mockResolvedValue(null), retryEnhancement: jest.fn().mockResolvedValue({ enhanced: ['p'] }) };

    await make(jobsService).retryEnhancement('job-1', TEST_USER, 'enhancement_call_failed', 'parent_summary', ['p']);

    expect(jobsService.retryEnhancement).toHaveBeenCalledWith('job-1', { kind: 'enhancement_call_failed', pass: 'parent_summary', localIds: ['p'] });
  });

  it.each(['summary_suggestions', 'wording_suggestions'])('accepts the %s pass (the With AI review suggestions)', async (pass) => {
    const jobsService = { getById: jest.fn().mockResolvedValue(TEST_JOB), modelOf: jest.fn().mockResolvedValue(null), retryEnhancement: jest.fn().mockResolvedValue({ enhanced: ['p'] }) };
    await make(jobsService).retryEnhancement('job-1', TEST_USER, 'enhancement_call_failed', pass, ['p']);
    expect(jobsService.retryEnhancement).toHaveBeenCalledWith('job-1', { kind: 'enhancement_call_failed', pass, localIds: ['p'] });
  });

  it.each([
    ['another kind', 'low_grounding', 'synthesis', ['a'], 'kind must be'],
    ['an unknown pass', 'enhancement_call_failed', 'scoring', ['a'], 'pass must be'],
    ['more than 25 parent_summary ids', 'enhancement_call_failed', 'parent_summary', Array.from({ length: 26 }, (_, i) => `p${i}`), 'at most 25'],
    ['more than 25 summary_suggestions ids', 'enhancement_call_failed', 'summary_suggestions', Array.from({ length: 26 }, (_, i) => `p${i}`), 'at most 25'],
    ['more than 100 wording_suggestions ids', 'enhancement_call_failed', 'wording_suggestions', Array.from({ length: 101 }, (_, i) => `n${i}`), 'at most 100'],
    ['no ids', 'enhancement_call_failed', 'synthesis', [], 'localIds must be'],
    ['more than 100 ids', 'enhancement_call_failed', 'synthesis', Array.from({ length: 101 }, (_, i) => `n${i}`), 'at most 100'],
    ['non-string ids', 'enhancement_call_failed', 'synthesis', ['a', 3], 'localIds must be'],
  ])('rejects %s before touching the job', async (_label, kind, pass, localIds, message) => {
    const jobsService = { getById: jest.fn(), retryEnhancement: jest.fn() };

    await expect(make(jobsService).retryEnhancement('job-1', TEST_USER, kind as any, pass as any, localIds as any)).rejects.toThrow(message);
    expect(jobsService.getById).not.toHaveBeenCalled();
  });

  it('404s for a job that does not belong to the caller', async () => {
    const jobsService = { getById: jest.fn().mockResolvedValue({ ...TEST_JOB, userId: 'someone-else' }), retryEnhancement: jest.fn() };

    await expect(make(jobsService).retryEnhancement('job-1', TEST_USER, 'enhancement_call_failed', 'synthesis', ['a'])).rejects.toThrow('not found');
    expect(jobsService.retryEnhancement).not.toHaveBeenCalled();
  });
});

describe('JobsController.addDiffEntry', () => {
  const TEST_USER = { userId: 'user-descriptor-1', displayName: 'Jane Doe' } as any;
  const TEST_JOB = { id: 'job-1', userId: 'user-descriptor-1', status: 'diff_ready' };

  it('delegates to jobsService.addDiffEntry with a real parentLocalId', async () => {
    const jobsService = {
      getById: jest.fn().mockResolvedValue(TEST_JOB),
      addDiffEntry: jest.fn().mockResolvedValue([{ localId: 'n1' }]),
    };
    const controller = new JobsController(jobsService as any, {} as any, {} as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024);

    const result = await controller.addDiffEntry('job-1', TEST_USER, 'n0', 'Requirement', 'Title', 'Desc');

    expect(jobsService.addDiffEntry).toHaveBeenCalledWith('job-1', { parentLocalId: 'n0', type: 'Requirement', title: 'Title', description: 'Desc' });
    expect(result).toEqual({ dryRunDiff: [{ localId: 'n1', attachFigureIds: [] }] });
  });

  // CR: reparent -- explicit null (root placement) must be accepted, not
  // treated the same as a missing field the way `!parentLocalId` would.
  it('accepts an explicit null parentLocalId (root placement)', async () => {
    const jobsService = {
      getById: jest.fn().mockResolvedValue(TEST_JOB),
      addDiffEntry: jest.fn().mockResolvedValue([]),
    };
    const controller = new JobsController(jobsService as any, {} as any, {} as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024);

    await controller.addDiffEntry('job-1', TEST_USER, null, 'Epic', 'Title', 'Desc');

    expect(jobsService.addDiffEntry).toHaveBeenCalledWith('job-1', { parentLocalId: null, type: 'Epic', title: 'Title', description: 'Desc' });
  });

  it('rejects a missing (undefined) parentLocalId', async () => {
    const jobsService = { getById: jest.fn(), addDiffEntry: jest.fn() };
    const controller = new JobsController(jobsService as any, {} as any, {} as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024);

    await expect(controller.addDiffEntry('job-1', TEST_USER, undefined, 'Epic', 'Title', 'Desc')).rejects.toThrow(
      'parentLocalId (or null for the top level)',
    );
    expect(jobsService.getById).not.toHaveBeenCalled();
  });

  it('rejects a missing type/title/description', async () => {
    const jobsService = { getById: jest.fn(), addDiffEntry: jest.fn() };
    const controller = new JobsController(jobsService as any, {} as any, {} as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024);

    await expect(controller.addDiffEntry('job-1', TEST_USER, 'n0', undefined, 'Title', 'Desc')).rejects.toThrow(
      'parentLocalId (or null for the top level)',
    );
  });
});

describe('JobsController.listModels', () => {
  it("returns the caller's filtered, selectable model list (session-authenticated, unlike /llm/models)", async () => {
    const jobsService = { submit: jest.fn() };
    const ingestionClient = { ingest: jest.fn() };
    const listSelectableModels = jest.fn().mockResolvedValue([
      { id: 'qwen2.5:1.5b', name: 'qwen2.5:1.5b', vision: false },
      { id: 'gemma4:e4b', name: 'gemma4:e4b', vision: true },
    ]);
    const clientFactory = { getClientFor: jest.fn().mockResolvedValue({ listSelectableModels }) };
    const controller = new JobsController(jobsService as any, ingestionClient as any, clientFactory as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024);

    const user = { userId: 'user-1', displayName: 'User One' } as any;
    const result = await controller.listModels(user);

    expect(clientFactory.getClientFor).toHaveBeenCalledWith('user-1');
    expect(result.models).toEqual(['qwen2.5:1.5b', 'gemma4:e4b']);
  });

  describe('model details', () => {
    const user = { userId: 'user-1', displayName: 'User One' } as any;
    const listed = [
      { id: 'qwen2.5:1.5b', name: 'Qwen', vision: false },
      { id: 'gemma4:e4b', name: 'Gemma', vision: true },
    ];
    const make = (etaService: any, modelHealth?: any) =>
      new JobsController(
        {} as any, {} as any, { getClientFor: jest.fn().mockResolvedValue({ listSelectableModels: jest.fn().mockResolvedValue(listed) }) } as any,
        {} as any, {} as any, etaService, 500 * 1024 * 1024, modelHealth,
      );

    it('recommends the admin default when it is among the visible models, and says what the app does with figures', async () => {
      const stats = new Map([['gemma4:e4b', { runs: 12, speedVsTypical: 0.8, finishedShare: 0.9 }]]);
      const eta = { getDefaultModel: () => 'gemma4:e4b', modelStats: jest.fn().mockResolvedValue(stats) };

      const result = await make(eta).listModels(user);

      expect(result.recommended).toBe('gemma4:e4b');
      expect(result.details).toEqual([
        { id: 'qwen2.5:1.5b', name: 'Qwen', describesFigures: false, runs: 0, speedVsTypical: null, finishedShare: null },
        { id: 'gemma4:e4b', name: 'Gemma', describesFigures: true, runs: 12, speedVsTypical: 0.8, finishedShare: 0.9 },
      ]);
      expect(eta.modelStats).toHaveBeenCalledWith(['qwen2.5:1.5b', 'gemma4:e4b']);
    });

    it('recommends nothing when the default is not offered (hidden or failing)', async () => {
      const eta = { getDefaultModel: () => 'gemma4:e4b', modelStats: jest.fn().mockResolvedValue(new Map()) };
      const modelHealth = { filterVisible: jest.fn(async (_u: string, m: { id: string }[]) => m.filter((x) => x.id !== 'gemma4:e4b')) };

      const result = await make(eta, modelHealth).listModels(user);

      expect(result.models).toEqual(['qwen2.5:1.5b']);
      expect(result.recommended).toBeNull();
    });

    it('still returns the plain list with empty stats when the statistics fail', async () => {
      const eta = { getDefaultModel: () => 'gemma4:e4b', modelStats: jest.fn().mockRejectedValue(new Error('db down')) };

      const result = await make(eta).listModels(user);

      expect(result.models).toEqual(['qwen2.5:1.5b', 'gemma4:e4b']);
      expect(result.recommended).toBe('gemma4:e4b');
      expect(result.details.every((d) => d.runs === 0 && d.speedVsTypical === null && d.finishedShare === null)).toBe(true);
    });
  });
});

describe('JobsController.uploadFigureFile', () => {
  it('stores compressed figure bytes via jobsService.storeFigureFile', async () => {
    const jobsService = { getById: jest.fn().mockResolvedValue({ id: 'job-1' }), storeFigureFile: jest.fn().mockResolvedValue(undefined) };
    const controller = new JobsController(jobsService as any, {} as any, {} as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024);

    const bytes = Buffer.from('png bytes');
    const result = await controller.uploadFigureFile('job-1', 'f3', { bytes: bytes.toString('base64'), mimeType: 'image/png' });

    expect(jobsService.storeFigureFile).toHaveBeenCalledWith('job-1', 'f3', bytes, 'image/png');
    expect(result).toEqual({ stored: true });
  });

  it('404s for an unknown job -- never even parses the body', async () => {
    const jobsService = { getById: jest.fn().mockResolvedValue(null), storeFigureFile: jest.fn() };
    const controller = new JobsController(jobsService as any, {} as any, {} as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024);

    await expect(controller.uploadFigureFile('missing', 'f3', { bytes: 'YQ==', mimeType: 'image/png' })).rejects.toThrow('not found');
    expect(jobsService.storeFigureFile).not.toHaveBeenCalled();
  });

  it('rejects a body missing bytes/mimeType', async () => {
    const jobsService = { getById: jest.fn().mockResolvedValue({ id: 'job-1' }), storeFigureFile: jest.fn() };
    const controller = new JobsController(jobsService as any, {} as any, {} as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024);

    await expect(controller.uploadFigureFile('job-1', 'f3', { bytes: '' } as any)).rejects.toThrow('Invalid request body');
    expect(jobsService.storeFigureFile).not.toHaveBeenCalled();
  });

  it('rejects a figure over the 8MB per-figure cap', async () => {
    const jobsService = { getById: jest.fn().mockResolvedValue({ id: 'job-1' }), storeFigureFile: jest.fn() };
    const controller = new JobsController(jobsService as any, {} as any, {} as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024);

    const oversized = Buffer.alloc(9 * 1024 * 1024, 1).toString('base64');
    await expect(controller.uploadFigureFile('job-1', 'f3', { bytes: oversized, mimeType: 'image/png' })).rejects.toThrow('exceeds');
    expect(jobsService.storeFigureFile).not.toHaveBeenCalled();
  });
});

describe('JobsController.previewStudy', () => {
  const user = { userId: 'u1' } as any;
  const upload = { buffer: Buffer.from('doc'), originalname: 'x.docx', size: 3 } as any;
  function res() {
    const handlers: Record<string, () => void> = {};
    const r: any = { writableEnded: false, written: [] as string[] };
    r.on = jest.fn((event: string, fn: () => void) => (handlers[event] = fn));
    r.status = jest.fn(() => r);
    r.set = jest.fn(() => r);
    r.write = jest.fn((chunk: Uint8Array | string) => r.written.push(Buffer.from(chunk).toString()));
    r.end = jest.fn((chunk?: string) => {
      if (chunk) r.written.push(chunk);
      r.writableEnded = true;
    });
    return r;
  }
  const make = (studyPreview?: object) =>
    new JobsController({} as any, {} as any, { isModelHidden: () => false } as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024, undefined, undefined, undefined, undefined, undefined, undefined, studyPreview as any);

  it('answers one skipped line when the job would read no Study', async () => {
    const r = res();
    await make({ open: jest.fn().mockResolvedValue(null) }).previewStudy(upload, user, 'baseline', undefined, undefined, r);
    expect(r.set).toHaveBeenCalledWith('Content-Type', 'application/x-ndjson');
    expect(r.written.join('')).toBe('{"type":"skipped"}\n');
  });

  it('relays the reading as it streams, with the file, mode, model and rulebook the wizard gave', async () => {
    const lines = ['{"type":"heartbeat","windowsDone":1,"windowsTotal":3}\n', '{"type":"result","study":{}}\n'];
    const open = jest.fn().mockResolvedValue((async function* () {
      for (const l of lines) yield Buffer.from(l);
    })());
    const r = res();
    await make({ open }).previewStudy(upload, user, 'survey', 'm1', 'rb1', r);
    expect(open).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'u1', mode: 'survey', model: 'm1', rulebookId: 'rb1', filename: 'x.docx', signal: expect.any(AbortSignal) }),
      expect.stringMatching(/^[0-9a-f]{64}$/),
    );
    expect(r.written.join('')).toBe(lines.join(''));
    expect(r.end).toHaveBeenCalled();
  });

  it('refuses a mode that is not baseline or survey', async () => {
    await expect(make({ open: jest.fn() }).previewStudy(upload, user, 'other', undefined, undefined, res())).rejects.toThrow('mode must be');
  });
});

describe('JobsController.previewCustomerCode', () => {
  const upload = { buffer: Buffer.from('x'), originalname: 'x.docx', size: 1 } as Express.Multer.File;
  const make = (fileRulebooks?: object) =>
    new JobsController({} as any, {} as any, { isModelHidden: () => false } as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024, undefined, undefined, undefined, undefined, undefined, fileRulebooks as any);

  it('answers the study of the file, read by code with no model asked', async () => {
    const answer = { rule: null, details: { columns: [], selected: null } };
    const customerCode = jest.fn().mockResolvedValue(answer);
    await expect(make({ customerCode }).previewCustomerCode(upload)).resolves.toEqual(answer);
    expect(customerCode).toHaveBeenCalledWith(expect.objectContaining({ filename: 'x.docx', signal: expect.any(AbortSignal) }));
  });

  it('is refused with a reason when the study is not wired', async () => {
    await expect(make().previewCustomerCode(upload)).rejects.toThrow(/not available/);
  });
});

describe('JobsController.readFigureFileInternal', () => {
  const make = (jobsService: object) => new JobsController(jobsService as any, {} as any, {} as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024);

  it('streams the stored figure bytes with their Content-Type, with no session user', async () => {
    const jobsService = {
      getById: jest.fn().mockResolvedValue({ id: 'job-1', userId: 'someone' }),
      getFigureFile: jest.fn().mockResolvedValue({ bytes: Buffer.from('png bytes'), mimeType: 'image/png' }),
    };
    const res = { set: jest.fn(), send: jest.fn() };

    await make(jobsService).readFigureFileInternal('job-1', 'f2', res as any);

    expect(jobsService.getFigureFile).toHaveBeenCalledWith('job-1', 'f2');
    expect(res.set).toHaveBeenCalledWith('Content-Type', 'image/png');
    expect(res.send).toHaveBeenCalledWith(Buffer.from('png bytes'));
  });

  it('404s for an unknown job without reading any figure, and for a figure never stored', async () => {
    const res = { set: jest.fn(), send: jest.fn() };
    const noJob = { getById: jest.fn().mockResolvedValue(null), getFigureFile: jest.fn() };
    await expect(make(noJob).readFigureFileInternal('missing', 'f0', res as any)).rejects.toThrow('not found');
    expect(noJob.getFigureFile).not.toHaveBeenCalled();

    const noFigure = { getById: jest.fn().mockResolvedValue({ id: 'job-1' }), getFigureFile: jest.fn().mockResolvedValue(null) };
    await expect(make(noFigure).readFigureFileInternal('job-1', 'f9', res as any)).rejects.toThrow('not found');
    expect(res.send).not.toHaveBeenCalled();
  });

  it('is guarded by the service bearer, like the upload route', () => {
    const guards = Reflect.getMetadata('__guards__', JobsController.prototype.readFigureFileInternal) ?? [];
    expect(guards).toContain(LlmProxyBearerGuard);
    expect(Reflect.getMetadata('__guards__', JobsController.prototype.readFigureFileInternal)).toEqual(
      Reflect.getMetadata('__guards__', JobsController.prototype.uploadFigureFile),
    );
  });
});

describe('JobsController.getFigureFile', () => {
  const TEST_USER = { userId: 'user-descriptor-1', displayName: 'Jane Doe' } as any;

  it('streams the figure bytes with the stored Content-Type', async () => {
    const jobsService = {
      getById: jest.fn().mockResolvedValue({ id: 'job-1', userId: 'user-descriptor-1' }),
      getFigureFile: jest.fn().mockResolvedValue({ bytes: Buffer.from('png bytes'), mimeType: 'image/png' }),
    };
    const controller = new JobsController(jobsService as any, {} as any, {} as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024);
    const res = { set: jest.fn(), send: jest.fn() };

    await controller.getFigureFile('job-1', 'f0', TEST_USER, res as any);

    expect(jobsService.getFigureFile).toHaveBeenCalledWith('job-1', 'f0');
    expect(res.set).toHaveBeenCalledWith('Content-Type', 'image/png');
    expect(res.send).toHaveBeenCalledWith(Buffer.from('png bytes'));
  });

  it('404s when the figure was never stored or already attached to ADO', async () => {
    const jobsService = {
      getById: jest.fn().mockResolvedValue({ id: 'job-1', userId: 'user-descriptor-1' }),
      getFigureFile: jest.fn().mockResolvedValue(null),
    };
    const controller = new JobsController(jobsService as any, {} as any, {} as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024);
    const res = { set: jest.fn(), send: jest.fn() };

    await expect(controller.getFigureFile('job-1', 'f0', TEST_USER, res as any)).rejects.toThrow('not found');
    expect(res.send).not.toHaveBeenCalled();
  });

  it('404s for a job that does not belong to the caller -- same not-403 convention as every other per-job route', async () => {
    const jobsService = { getById: jest.fn().mockResolvedValue({ id: 'job-1', userId: 'someone-else' }), getFigureFile: jest.fn() };
    const controller = new JobsController(jobsService as any, {} as any, {} as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024);
    const res = { set: jest.fn(), send: jest.fn() };

    await expect(controller.getFigureFile('job-1', 'f0', TEST_USER, res as any)).rejects.toThrow('not found');
    expect(jobsService.getFigureFile).not.toHaveBeenCalled();
  });
});

describe('JobsController.attachFigureToAdo', () => {
  const TEST_USER = { userId: 'user-descriptor-1', displayName: 'Jane Doe' } as any;

  it('resolves an ADO credential and delegates to jobsService.attachFigureToAdo', async () => {
    const jobsService = {
      getById: jest.fn().mockResolvedValue({ id: 'job-1', userId: 'user-descriptor-1' }),
      attachFigureToAdo: jest.fn().mockResolvedValue({ attached: true, adoId: 555 }),
    };
    const adoCredentialResolver = { resolve: jest.fn().mockResolvedValue({ orgUrl: 'https://ado.example', pat: 'x' }) };
    const controller = new JobsController(jobsService as any, {} as any, {} as any, adoCredentialResolver as any, {} as any, {} as any, 500 * 1024 * 1024);

    const result = await controller.attachFigureToAdo('job-1', 'n0', 'f0', TEST_USER);

    expect(adoCredentialResolver.resolve).toHaveBeenCalledWith('user-descriptor-1');
    expect(jobsService.attachFigureToAdo).toHaveBeenCalledWith('job-1', 'n0', 'f0', { orgUrl: 'https://ado.example', pat: 'x' });
    expect(result).toEqual({ attached: true, adoId: 555 });
  });

  it('404s for a job that does not belong to the caller before resolving any credential', async () => {
    const jobsService = { getById: jest.fn().mockResolvedValue({ id: 'job-1', userId: 'someone-else' }), attachFigureToAdo: jest.fn() };
    const adoCredentialResolver = { resolve: jest.fn() };
    const controller = new JobsController(jobsService as any, {} as any, {} as any, adoCredentialResolver as any, {} as any, {} as any, 500 * 1024 * 1024);

    await expect(controller.attachFigureToAdo('job-1', 'n0', 'f0', TEST_USER)).rejects.toThrow('not found');
    expect(adoCredentialResolver.resolve).not.toHaveBeenCalled();
    expect(jobsService.attachFigureToAdo).not.toHaveBeenCalled();
  });
});

describe('JobsController.retryTraceLinkWrite', () => {
  const TEST_USER = { userId: 'user-descriptor-1', displayName: 'Jane Doe' } as any;

  it('resolves an ADO credential and delegates to jobsService.retryTraceLinkWrite', async () => {
    const jobsService = {
      getById: jest.fn().mockResolvedValue({ id: 'job-1', userId: 'user-descriptor-1' }),
      retryTraceLinkWrite: jest.fn().mockResolvedValue({ written: true, sourceAdoId: 101, targetAdoId: 100 }),
    };
    const adoCredentialResolver = { resolve: jest.fn().mockResolvedValue({ orgUrl: 'https://ado.example', pat: 'x' }) };
    const controller = new JobsController(jobsService as any, {} as any, {} as any, adoCredentialResolver as any, {} as any, {} as any, 500 * 1024 * 1024);

    const result = await controller.retryTraceLinkWrite('job-1', 'failure-1', TEST_USER);

    expect(adoCredentialResolver.resolve).toHaveBeenCalledWith('user-descriptor-1');
    expect(jobsService.retryTraceLinkWrite).toHaveBeenCalledWith('job-1', 'failure-1', { orgUrl: 'https://ado.example', pat: 'x' });
    expect(result).toEqual({ written: true, sourceAdoId: 101, targetAdoId: 100 });
  });

  it('404s for a job that does not belong to the caller before resolving any credential', async () => {
    const jobsService = { getById: jest.fn().mockResolvedValue({ id: 'job-1', userId: 'someone-else' }), retryTraceLinkWrite: jest.fn() };
    const adoCredentialResolver = { resolve: jest.fn() };
    const controller = new JobsController(jobsService as any, {} as any, {} as any, adoCredentialResolver as any, {} as any, {} as any, 500 * 1024 * 1024);

    await expect(controller.retryTraceLinkWrite('job-1', 'failure-1', TEST_USER)).rejects.toThrow('not found');
    expect(adoCredentialResolver.resolve).not.toHaveBeenCalled();
    expect(jobsService.retryTraceLinkWrite).not.toHaveBeenCalled();
  });
});

// DESIGN.md §11.2.3.d -- re-pricing without re-uploading. Route ORDERING
// (declared before @Get(':id') in jobs.controller.ts) is a source-level
// concern verified by reading the decorator order, not something a unit
// test on the bare method can exercise directly (that needs a real Nest
// router, i.e. the e2e spec) -- these tests cover what a plain method call
// CAN verify: validation and the BASELINE short-circuit reaching EtaService
// correctly.
describe('JobsController.getEstimate', () => {
  it('validates the query and calls EtaService.estimate with coerced numbers', async () => {
    const etaService = { estimate: jest.fn().mockResolvedValue({ mode: 'survey', estimateMinutes: 42 }) };
    const controller = new JobsController({} as any, {} as any, {} as any, {} as any, {} as any, etaService as any, 500 * 1024 * 1024);

    const result = await controller.getEstimate({ blockCount: '682', figureCount: '39', mode: 'survey', model: 'qwen2.5:32b' });

    // Query params arrive as strings -- must be coerced to real numbers
    // before reaching the arithmetic, not passed through as-is (DESIGN.md
    // §11.2.3.d: an uncoerced string would silently produce
    // string-concatenation garbage rather than a validation error).
    expect(etaService.estimate).toHaveBeenCalledWith({ blockCount: 682, figureCount: 39, mode: 'survey', model: 'qwen2.5:32b' });
    expect(result).toEqual({ mode: 'survey', estimateMinutes: 42 });
  });

  it('rejects a missing/invalid mode with a 400, never a silent default', async () => {
    const etaService = { estimate: jest.fn() };
    const controller = new JobsController({} as any, {} as any, {} as any, {} as any, {} as any, etaService as any, 500 * 1024 * 1024);

    await expect(controller.getEstimate({ blockCount: '10', figureCount: '2', mode: 'not-a-real-mode' })).rejects.toThrow('Invalid query');
    expect(etaService.estimate).not.toHaveBeenCalled();
  });

  it('rejects a negative blockCount/figureCount', async () => {
    const etaService = { estimate: jest.fn() };
    const controller = new JobsController({} as any, {} as any, {} as any, {} as any, {} as any, etaService as any, 500 * 1024 * 1024);

    await expect(controller.getEstimate({ blockCount: '-1', figureCount: '2', mode: 'survey' })).rejects.toThrow('Invalid query');
    expect(etaService.estimate).not.toHaveBeenCalled();
  });

  it('BASELINE mode reaches EtaService, which short-circuits with no DB query of its own', async () => {
    // The short-circuit itself lives in EtaService.estimate (see
    // eta.service.spec.ts's own "no DB query" assertion) -- this test only
    // confirms the controller passes BASELINE through faithfully rather
    // than defaulting it to survey or dropping it.
    const etaService = { estimate: jest.fn().mockResolvedValue({ mode: 'baseline', estimateMinutes: 1 }) };
    const controller = new JobsController({} as any, {} as any, {} as any, {} as any, {} as any, etaService as any, 500 * 1024 * 1024);

    const result = await controller.getEstimate({ blockCount: '10', figureCount: '2', mode: 'baseline' });

    expect(etaService.estimate).toHaveBeenCalledWith(expect.objectContaining({ mode: 'baseline' }));
    expect(result.mode).toBe('baseline');
  });
});

describe('JobsController.getEstimate token forecast', () => {
  const build = (costEstimator?: unknown) => {
    const etaService = { estimate: jest.fn().mockResolvedValue({ mode: 'survey', estimateMinutes: 42 }) };
    const controller = new JobsController(
      {} as any, {} as any, {} as any, {} as any, {} as any, etaService as any, 500 * 1024 * 1024,
      undefined, undefined, undefined, undefined, costEstimator as any,
    );
    return { controller, etaService };
  };
  const forecast = { documentTokens: 100, requiresConfirmation: false };

  it('adds the forecast to a SURVEY estimate when the document size is given, for the requested model and figure count', async () => {
    const costEstimator = { estimate: jest.fn().mockReturnValue(forecast) };
    const { controller, etaService } = build(costEstimator);

    const result = await controller.getEstimate({ blockCount: '10', figureCount: '39', mode: 'survey', model: 'm1', documentTokens: '100' });

    expect(costEstimator.estimate).toHaveBeenCalledWith({ documentTokens: 100, figureCount: 39, model: 'm1' });
    expect(result).toEqual({ mode: 'survey', estimateMinutes: 42, tokens: forecast });
    // The time estimate is asked exactly as before: the document size is not part of it.
    expect(etaService.estimate).toHaveBeenCalledWith({ blockCount: 10, figureCount: 39, mode: 'survey', model: 'm1' });
  });

  it.each([
    ['BASELINE, which calls no model', { mode: 'baseline', documentTokens: '100' }],
    ['a request that gives no document size', { mode: 'survey' }],
  ])('adds no forecast for %s', async (_label, extra) => {
    const costEstimator = { estimate: jest.fn() };
    const { controller } = build(costEstimator);

    const result = await controller.getEstimate({ blockCount: '10', figureCount: '2', ...extra });

    expect(result).not.toHaveProperty('tokens');
    expect(costEstimator.estimate).not.toHaveBeenCalled();
  });

  it('adds no forecast when no estimator is wired (older callers)', async () => {
    const { controller } = build(undefined);
    expect(await controller.getEstimate({ blockCount: '10', figureCount: '2', mode: 'survey', documentTokens: '100' })).not.toHaveProperty('tokens');
  });

  it('rejects a negative document size', async () => {
    const { controller } = build({ estimate: jest.fn() });
    await expect(controller.getEstimate({ blockCount: '10', figureCount: '2', mode: 'survey', documentTokens: '-1' })).rejects.toThrow('Invalid query');
  });
});

describe('JobsController.list', () => {
  it('parses skip/take from the query string and forwards them to JobsService.list', async () => {
    const jobsService = { list: jest.fn().mockResolvedValue([]) };
    const controller = new JobsController(jobsService as any, {} as any, {} as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024);

    await controller.list({ userId: 'user-1' } as any, { skip: '20', take: '10' });

    expect(jobsService.list).toHaveBeenCalledWith('user-1', { skip: 20, take: 10 });
  });

  it('forwards an empty pagination object when the query string omits skip/take -- byte-identical to before this fix', async () => {
    const jobsService = { list: jest.fn().mockResolvedValue([]) };
    const controller = new JobsController(jobsService as any, {} as any, {} as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024);

    await controller.list({ userId: 'user-1' } as any, {});

    expect(jobsService.list).toHaveBeenCalledWith('user-1', {});
  });

  it('rejects an out-of-range take with 400 and never calls the service', async () => {
    const jobsService = { list: jest.fn() };
    const controller = new JobsController(jobsService as any, {} as any, {} as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024);

    await expect(controller.list({ userId: 'user-1' } as any, { take: '9999' })).rejects.toThrow(BadRequestException);
    expect(jobsService.list).not.toHaveBeenCalled();
  });
});

describe('JobsController hidden models (LLM_MODEL_HIDE_PATTERNS)', () => {
  const TEST_USER = { userId: 'user-descriptor-1', displayName: 'Jane Doe' } as any;
  const OWN_JOB = { id: 'job-1', userId: 'user-descriptor-1', status: 'diff_ready' };
  const hidden = (name: string) => name.startsWith('contracts-ai-') || name === 'fai-checker';
  const factory = { isModelHidden: jest.fn(hidden) };
  const make = (jobsService: any) =>
    new JobsController(jobsService, legacyEngineIngestion() as any, factory as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024);
  const file = { buffer: Buffer.from('x'), originalname: 'a.docx', size: 1 } as any;

  it('refuses a submit that names a hidden model, before reading the file', async () => {
    const jobsService = { submit: jest.fn() };

    await expect(
      make(jobsService).submit(file, TEST_USER, 'Project', 'P', 'survey', undefined, undefined, 'fai-checker', undefined),
    ).rejects.toThrow(/not available for requirement extraction/);
    expect(jobsService.submit).not.toHaveBeenCalled();
  });

  it('refuses a model that automatic model health has found failing, and lets an unknown or healthy one through', async () => {
    const modelHealth = { isFailed: jest.fn(async (model: string) => model === 'persona-bot') };
    const controller = new JobsController(
      { submit: jest.fn().mockResolvedValue({ jobId: 'j' }) } as any, { ingest: jest.fn() } as any, { isModelHidden: () => false } as any,
      {} as any, {} as any, {} as any, 500 * 1024 * 1024, modelHealth as any,
    );

    await expect(
      controller.submit(undefined, TEST_USER, 'Project', 'P', 'survey', undefined, undefined, 'persona-bot', undefined),
    ).rejects.toThrow(/not available for requirement extraction/);
    // a healthy model gets past the model guard (and fails later, on the missing file)
    await expect(
      controller.submit(undefined, TEST_USER, 'Project', 'P', 'survey', undefined, undefined, 'claude-opus-4-8', undefined),
    ).rejects.toThrow('file is required');
  });

  it('lists only the models health has not found failing', async () => {
    const listSelectableModels = jest.fn().mockResolvedValue([{ id: 'good', name: 'good', vision: false }, { id: 'persona-bot', name: 'p', vision: false }]);
    const modelHealth = { filterVisible: jest.fn(async (_u: string, models: { id: string }[]) => models.filter((m) => m.id !== 'persona-bot')) };
    const controller = new JobsController(
      {} as any, {} as any, { getClientFor: jest.fn().mockResolvedValue({ listSelectableModels }) } as any,
      {} as any, {} as any, {} as any, 500 * 1024 * 1024, modelHealth as any,
    );
    expect((await controller.listModels(TEST_USER)).models).toEqual(['good']);
  });

  it('does not touch the factory when no model is named', async () => {
    factory.isModelHidden.mockClear();
    const jobsService = { submit: jest.fn() };

    await expect(make(jobsService).submit(undefined, TEST_USER, 'Project', 'P', 'survey', undefined, undefined, undefined, undefined)).rejects.toThrow('file is required');
    expect(factory.isModelHidden).not.toHaveBeenCalled();
  });

  it('refuses a resubmit and an enhancement retry of a job whose model has since been hidden', async () => {
    const jobsService = {
      getById: jest.fn().mockResolvedValue(OWN_JOB),
      modelOf: jest.fn().mockResolvedValue('contracts-ai-poc'),
      resubmit: jest.fn(),
      retryEnhancement: jest.fn(),
    };

    await expect(make(jobsService).resubmit('job-1', TEST_USER)).rejects.toThrow(/not available/);
    await expect(
      make(jobsService).retryEnhancement('job-1', TEST_USER, 'enhancement_call_failed', 'synthesis', ['a']),
    ).rejects.toThrow(/not available/);
    expect(jobsService.resubmit).not.toHaveBeenCalled();
    expect(jobsService.retryEnhancement).not.toHaveBeenCalled();
  });

  it('lets a visible model through', async () => {
    const jobsService = {
      getById: jest.fn().mockResolvedValue(OWN_JOB),
      modelOf: jest.fn().mockResolvedValue('claude-opus-4-8'),
      resubmit: jest.fn().mockResolvedValue({ jobId: 'job-2' }),
    };

    await expect(make(jobsService).resubmit('job-1', TEST_USER)).resolves.toEqual({ jobId: 'job-2' });
  });
});

describe('JobsController.setProposalAccepted (P9d)', () => {
  const TEST_USER = { userId: 'user-descriptor-1', displayName: 'Jane Doe' } as any;
  const TEST_JOB = { id: 'job-1', userId: 'user-descriptor-1', status: 'diff_ready' };
  const make = (jobsService: any) =>
    new JobsController(jobsService, {} as any, {} as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024);

  it('delegates to jobsService.setProposalAccepted and returns the new diff', async () => {
    const jobsService = {
      getById: jest.fn().mockResolvedValue(TEST_JOB),
      setProposalAccepted: jest.fn().mockResolvedValue([{ localId: 'n0', proposalAccepted: true }]),
    };

    const result = await make(jobsService).setProposalAccepted('job-1', 'n0', TEST_USER, true);

    expect(jobsService.setProposalAccepted).toHaveBeenCalledWith('job-1', 'n0', true);
    expect(result).toEqual({ dryRunDiff: [{ localId: 'n0', proposalAccepted: true, attachFigureIds: [] }] });
  });

  it('rejects a non-boolean accepted before touching the job', async () => {
    const jobsService = { getById: jest.fn(), setProposalAccepted: jest.fn() };

    await expect(make(jobsService).setProposalAccepted('job-1', 'n0', TEST_USER, 'yes' as any)).rejects.toThrow('accepted must be a boolean');
    expect(jobsService.getById).not.toHaveBeenCalled();
  });

  it('404s for a job that does not belong to the caller', async () => {
    const jobsService = { getById: jest.fn().mockResolvedValue({ ...TEST_JOB, userId: 'someone-else' }), setProposalAccepted: jest.fn() };

    await expect(make(jobsService).setProposalAccepted('job-1', 'n0', TEST_USER, true)).rejects.toThrow('not found');
    expect(jobsService.setProposalAccepted).not.toHaveBeenCalled();
  });
});


describe('JobsController.previewSummary', () => {
  const INPUT = ['§1 Scope: This ICD defines the electrical interfaces of the SOSA backplane for the AirPro LRU.', 'Sections: 1 Scope; 2 Power; 3 Thermal', 'Cited: VITA 46.0, MIL-STD-704'].join('\n');
  const GOOD = 'This document defines the electrical interfaces of the SOSA backplane for the AirPro unit, covering power and thermal limits, and cites VITA 46.0 and MIL-STD-704 as its references.';
  const USER = { userId: 'user-1', displayName: 'U' } as any;
  const make = (chat: jest.Mock, hidden = false, maxTokens?: number) => {
    const getClientFor = jest.fn().mockResolvedValue({ chat });
    const controller = new JobsController({} as any, {} as any, { isModelHidden: () => hidden, getClientFor } as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024, undefined, maxTokens);
    return { controller, getClientFor };
  };

  it('returns the summary the model wrote from the posted input, for the calling user', async () => {
    const chat = jest.fn().mockResolvedValue({ content: GOOD });
    const { controller, getClientFor } = make(chat, false, 1500);
    expect(await controller.previewSummary(USER, { summaryInput: INPUT, model: 'm1' })).toEqual({ summary: GOOD });
    expect(getClientFor).toHaveBeenCalledWith('user-1');
    expect((chat.mock.calls[0] as unknown[])[1]).toMatchObject({ maxTokens: 1500, model: 'm1' });
  });

  it('answers null, never an error, when the model fails or its answer is not grounded', async () => {
    expect(await make(jest.fn().mockRejectedValue(new Error('down'))).controller.previewSummary(USER, { summaryInput: INPUT })).toEqual({ summary: null });
    expect(await make(jest.fn().mockResolvedValue({ content: 'Unrelated words about 99 widgets and a CAN bus, long enough to pass the length check but not the input.' })).controller.previewSummary(USER, { summaryInput: INPUT })).toEqual({ summary: null });
  });

  it.each([[undefined], [''], ['   '], [5], ['x'.repeat(8001)]])('rejects an input that is not usable text within the bound (%p)', async (summaryInput) => {
    const chat = jest.fn();
    await expect(make(chat).controller.previewSummary(USER, { summaryInput } as any)).rejects.toBeInstanceOf(BadRequestException);
    expect(chat).not.toHaveBeenCalled();
  });

  it('refuses a model that is not available', async () => {
    const chat = jest.fn();
    await expect(make(chat, true).controller.previewSummary(USER, { summaryInput: INPUT, model: 'hidden' })).rejects.toBeInstanceOf(BadRequestException);
    expect(chat).not.toHaveBeenCalled();
  });

  it('cancels the model call when the browser goes away', async () => {
    let signal: AbortSignal | undefined;
    const chat = jest.fn().mockImplementation(async (_m: unknown, opts: { signal: AbortSignal }) => {
      signal = opts.signal;
      return { content: GOOD };
    });
    const listeners: Record<string, () => void> = {};
    const res = { on: (event: string, fn: () => void) => { listeners[event] = fn; }, writableEnded: false } as any;
    const { controller } = make(chat);
    await controller.previewSummary(USER, { summaryInput: INPUT }, res);
    listeners.close();
    expect(signal?.aborted).toBe(true);
  });
});

describe('JobsController.previewSummary cache (P6)', () => {
  const INPUT = ['§1 Scope: This ICD defines the electrical interfaces of the SOSA backplane for the AirPro LRU.', 'Sections: 1 Scope; 2 Power; 3 Thermal', 'Cited: VITA 46.0, MIL-STD-704'].join('\n');
  const GOOD = 'This document defines the electrical interfaces of the SOSA backplane for the AirPro unit, covering power and thermal limits, and cites VITA 46.0 and MIL-STD-704 as its references.';
  const USER = { userId: 'user-1', displayName: 'U' } as any;
  const make = (chat: jest.Mock) =>
    new JobsController({} as any, {} as any, { isModelHidden: () => false, getClientFor: jest.fn().mockResolvedValue({ chat, chatModel: 'default-m' }) } as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024);

  it('answers a second identical request without calling the model again', async () => {
    const chat = jest.fn().mockResolvedValue({ content: GOOD });
    const controller = make(chat);
    expect(await controller.previewSummary(USER, { summaryInput: INPUT, model: 'm1' })).toEqual({ summary: GOOD });
    expect(await controller.previewSummary(USER, { summaryInput: INPUT, model: 'm1' })).toEqual({ summary: GOOD });
    expect(chat).toHaveBeenCalledTimes(1);
  });

  it('asks the model again for a different input or a different model', async () => {
    const chat = jest.fn().mockResolvedValue({ content: GOOD });
    const controller = make(chat);
    await controller.previewSummary(USER, { summaryInput: INPUT, model: 'm1' });
    await controller.previewSummary(USER, { summaryInput: `${INPUT}\nSections: 4 EMC`, model: 'm1' });
    await controller.previewSummary(USER, { summaryInput: INPUT, model: 'm2' });
    expect(chat).toHaveBeenCalledTimes(3);
  });

  it('asks the model again once the entry has expired', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      const chat = jest.fn().mockResolvedValue({ content: GOOD });
      const controller = make(chat);
      await controller.previewSummary(USER, { summaryInput: INPUT });
      now.mockReturnValue(1_000_000 + 24 * 60 * 60 * 1000);
      await controller.previewSummary(USER, { summaryInput: INPUT });
      expect(chat).toHaveBeenCalledTimes(2);
    } finally {
      now.mockRestore();
    }
  });

  it('does not keep a failure: the next request asks the model again', async () => {
    const chat = jest.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValue({ content: GOOD });
    const controller = make(chat);
    expect(await controller.previewSummary(USER, { summaryInput: INPUT })).toEqual({ summary: null });
    expect(await controller.previewSummary(USER, { summaryInput: INPUT })).toEqual({ summary: GOOD });
    expect(chat).toHaveBeenCalledTimes(2);
  });

  it('"Write it again" (fresh) asks the model even when a summary is kept, and keeps the new one', async () => {
    const OTHER = GOOD.replace('covering power and thermal limits', 'covering its power and thermal limits');
    const chat = jest.fn().mockResolvedValueOnce({ content: GOOD }).mockResolvedValue({ content: OTHER });
    const controller = make(chat);
    await controller.previewSummary(USER, { summaryInput: INPUT });
    expect(await controller.previewSummary(USER, { summaryInput: INPUT, fresh: true })).toEqual({ summary: OTHER });
    expect(await controller.previewSummary(USER, { summaryInput: INPUT })).toEqual({ summary: OTHER });
    expect(chat).toHaveBeenCalledTimes(2);
  });
});

describe('JobsController.cachedResult (P5)', () => {
  const USER = { userId: 'user-1', displayName: 'U' } as any;
  const HASH = 'a'.repeat(64);
  const make = (probe?: { has: jest.Mock }, hidden = false, chatModel = 'default-m') => {
    const getClientFor = jest.fn().mockResolvedValue({ chatModel });
    const controller = new JobsController({} as any, {} as any, { isModelHidden: () => hidden, getClientFor } as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024, undefined, undefined, probe as any);
    return { controller, getClientFor };
  };

  it('asks the probe with the file hash, the caller, the mode and the chosen model', async () => {
    const probe = { has: jest.fn().mockResolvedValue(true) };
    expect(await make(probe).controller.cachedResult(USER, { fileHash: HASH, mode: 'survey', model: 'm1' })).toEqual({ cachedResult: true });
    expect(probe.has).toHaveBeenCalledWith({ fileHash: HASH, userId: 'user-1', mode: 'survey', model: 'm1' });
  });

  it('resolves "Default" to the model the job would run on (the user\'s connection), as the worker does', async () => {
    const probe = { has: jest.fn().mockResolvedValue(false) };
    const { controller, getClientFor } = make(probe, false, 'conn-model');
    expect(await controller.cachedResult(USER, { fileHash: HASH, mode: 'survey' })).toEqual({ cachedResult: false });
    expect(getClientFor).toHaveBeenCalledWith('user-1');
    expect(probe.has).toHaveBeenCalledWith(expect.objectContaining({ model: 'conn-model' }));
  });

  it('is false for BASELINE (never cached) and when no probe is wired, without asking anything', async () => {
    const probe = { has: jest.fn().mockResolvedValue(true) };
    expect(await make(probe).controller.cachedResult(USER, { fileHash: HASH, mode: 'baseline' })).toEqual({ cachedResult: false });
    expect(probe.has).not.toHaveBeenCalled();
    expect(await make(undefined).controller.cachedResult(USER, { fileHash: HASH, mode: 'survey', model: 'm1' })).toEqual({ cachedResult: false });
  });

  it('is false, never an error, when the probe or the model lookup fails', async () => {
    const probe = { has: jest.fn().mockRejectedValue(new Error('redis down')) };
    expect(await make(probe).controller.cachedResult(USER, { fileHash: HASH, mode: 'survey', model: 'm1' })).toEqual({ cachedResult: false });
    const controller = new JobsController({} as any, {} as any, { isModelHidden: () => false, getClientFor: jest.fn().mockRejectedValue(new Error('no conn')) } as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024, undefined, undefined, { has: jest.fn() } as any);
    expect(await controller.cachedResult(USER, { fileHash: HASH, mode: 'survey' })).toEqual({ cachedResult: false });
  });

  it.each([
    ['a missing hash', { mode: 'survey' }],
    ['a hash that is not sha256 hex', { fileHash: 'xyz', mode: 'survey' }],
    ['an unknown mode', { fileHash: HASH, mode: 'other' }],
  ])('rejects %s', async (_label, query) => {
    const probe = { has: jest.fn() };
    await expect(make(probe).controller.cachedResult(USER, query as any)).rejects.toBeInstanceOf(BadRequestException);
    expect(probe.has).not.toHaveBeenCalled();
  });

  it('refuses a model that is not available', async () => {
    const probe = { has: jest.fn() };
    await expect(make(probe, true).controller.cachedResult(USER, { fileHash: HASH, mode: 'survey', model: 'hidden' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('is routed as GET /jobs/cached-result, declared before GET /jobs/:id', () => {
    const names = Object.getOwnPropertyNames(JobsController.prototype);
    expect(Reflect.getMetadata('path', JobsController.prototype.cachedResult)).toBe('cached-result');
    expect(names.indexOf('cachedResult')).toBeLessThan(names.indexOf('getById'));
  });
});

describe('POST /jobs/preview/summary limits', () => {
  it('is throttled well below the global limit, because it is a model call on caller-chosen text', () => {
    const handler = JobsController.prototype.previewSummary;
    expect(Reflect.getMetadata('THROTTLER:LIMITdefault', handler)).toBeLessThanOrEqual(20);
    expect(Reflect.getMetadata('THROTTLER:TTLdefault', handler)).toBe(60_000);
  });
});

describe('JobsController diff-mutating routes return decorated entries', () => {
  const TEST_USER = { userId: 'user-descriptor-1', displayName: 'Jane Doe' } as any;
  const TEST_JOB = { id: 'job-1', userId: 'user-descriptor-1', status: 'diff_ready', writtenLocalIds: [] };
  const created = { localId: 'n0', parentLocalId: null, type: 'Requirement', action: 'create', existingAdoId: null, figureIds: ['f1'] };
  const reused = { localId: 'n1', parentLocalId: null, type: 'Requirement', action: 'reuse', existingAdoId: 4, figureIds: ['f2'] };
  const expected = [{ ...created, attachFigureIds: ['f1'] }, { ...reused, attachFigureIds: [] }];
  const build = (methods: Record<string, jest.Mock>) => {
    const jobsService = { getById: jest.fn().mockResolvedValue(TEST_JOB), modelOf: jest.fn().mockResolvedValue(null), ...methods };
    return new JobsController(jobsService as any, {} as any, {} as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024);
  };
  const diff = () => jest.fn().mockResolvedValue([created, reused]);

  it('setDiffEntriesReviewed', async () => {
    expect(await build({ setDiffEntriesReviewed: diff() }).setDiffEntriesReviewed('job-1', TEST_USER, ['n0'], true)).toEqual({ dryRunDiff: expected });
  });
  it('editDiffEntry', async () => {
    expect(await build({ editDiffEntry: diff() }).editDiffEntry('job-1', 'n0', TEST_USER, 'T', undefined, undefined, undefined, undefined)).toEqual({ dryRunDiff: expected });
  });
  it('setDiffEntryExcluded', async () => {
    expect(await build({ setDiffEntryExcluded: diff() }).setDiffEntryExcluded('job-1', 'n0', TEST_USER, false)).toEqual({ dryRunDiff: expected });
  });
  it('setProposalAccepted', async () => {
    expect(await build({ setProposalAccepted: diff() }).setProposalAccepted('job-1', 'n0', TEST_USER, true)).toEqual({ dryRunDiff: expected });
  });
  it('moveDiffEntry', async () => {
    expect(await build({ moveDiffEntry: diff() }).moveDiffEntry('job-1', 'n0', TEST_USER, null, undefined, undefined)).toEqual({ dryRunDiff: expected });
  });
  it('addDiffEntry', async () => {
    expect(await build({ addDiffEntry: diff() }).addDiffEntry('job-1', TEST_USER, null, 'Requirement', 't', 'd')).toEqual({ dryRunDiff: expected });
  });
  it('rescoreDiffEntry', async () => {
    expect(await build({ rescoreDiffEntry: diff() }).rescoreDiffEntry('job-1', 'n0', TEST_USER)).toEqual({ dryRunDiff: expected });
  });
  it('retryEnhancement decorates the dryRunDiff it returns and keeps the other fields', async () => {
    const retryEnhancement = jest.fn().mockResolvedValue({ dryRunDiff: [created, reused], warnings: [], enhanced: ['n0'], failed: [], skipped: [] });
    const result: any = await build({ retryEnhancement }).retryEnhancement('job-1', TEST_USER, 'enhancement_call_failed', 'title_tag', ['n0']);
    expect(result.dryRunDiff).toEqual(expected);
    expect(result.enhanced).toEqual(['n0']);
  });
  it('an entry the job already wrote is decorated even when it was a reuse', async () => {
    const jobsService = { getById: jest.fn().mockResolvedValue({ ...TEST_JOB, writtenLocalIds: ['n1'] }), setDiffEntryExcluded: diff() };
    const controller = new JobsController(jobsService as any, {} as any, {} as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024);
    const result: any = await controller.setDiffEntryExcluded('job-1', 'n0', TEST_USER, false);
    expect(result.dryRunDiff[1].attachFigureIds).toEqual(['f2']);
  });
});

describe('JobsController discussion routes', () => {
  const TEST_USER = { userId: 'user-descriptor-1', displayName: 'Jane Doe' } as any;
  const TEST_JOB = { id: 'job-1', userId: 'user-descriptor-1', status: 'diff_ready' };
  const make = (jobsService: any) =>
    new JobsController(jobsService, {} as any, {} as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024);
  const svc = () => ({
    getById: jest.fn().mockResolvedValue(TEST_JOB),
    addDiscussionEntry: jest.fn().mockResolvedValue([{ localId: 'n0' }]),
    removeDiscussionEntry: jest.fn().mockResolvedValue([{ localId: 'n0' }]),
  });

  it('adds an entry, trimming nothing the caller did not blank', async () => {
    const jobsService = svc();
    const result = await make(jobsService).addDiscussionEntry('job-1', 'n0', TEST_USER, 'P', undefined);
    expect(jobsService.addDiscussionEntry).toHaveBeenCalledWith('job-1', 'n0', { proposedTitle: 'P', proposedDescription: undefined });
    expect(result).toEqual({ dryRunDiff: [{ localId: 'n0', attachFigureIds: [] }] });
  });

  it('rejects non-strings, all-blank bodies and over-long text', async () => {
    const jobsService = svc();
    const c = make(jobsService);
    await expect(c.addDiscussionEntry('job-1', 'n0', TEST_USER, 5 as any, undefined)).rejects.toThrow(BadRequestException);
    await expect(c.addDiscussionEntry('job-1', 'n0', TEST_USER, '  ', '')).rejects.toThrow(BadRequestException);
    await expect(c.addDiscussionEntry('job-1', 'n0', TEST_USER, undefined, undefined)).rejects.toThrow(BadRequestException);
    await expect(c.addDiscussionEntry('job-1', 'n0', TEST_USER, 'x'.repeat(1000), undefined)).rejects.toThrow(/limit/);
    await expect(c.addDiscussionEntry('job-1', 'n0', TEST_USER, undefined, 'x'.repeat(100000))).rejects.toThrow(/limit/);
    expect(jobsService.addDiscussionEntry).not.toHaveBeenCalled();
  });

  it('is not reachable on another user\'s job', async () => {
    const jobsService = { ...svc(), getById: jest.fn().mockResolvedValue({ ...TEST_JOB, userId: 'someone-else' }) };
    await expect(make(jobsService).addDiscussionEntry('job-1', 'n0', TEST_USER, 'P', undefined)).rejects.toThrow('not found');
    await expect(make(jobsService).removeDiscussionEntry('job-1', 'n0', 'e1', TEST_USER)).rejects.toThrow('not found');
  });

  it('removes an entry', async () => {
    const jobsService = svc();
    await make(jobsService).removeDiscussionEntry('job-1', 'n0', 'e1', TEST_USER);
    expect(jobsService.removeDiscussionEntry).toHaveBeenCalledWith('job-1', 'n0', 'e1');
  });
});

describe('JobsController.submit: the scope of the duplicate check', () => {
  const TEST_USER = { userId: 'user-1', displayName: 'User One' } as any;
  const file = { buffer: Buffer.from('x'), originalname: 'req.docx', size: 4 } as Express.Multer.File;
  const build = () => {
    const jobsService = { submit: jest.fn().mockResolvedValue({ jobId: 'job-1' }) };
    const controller = new JobsController(jobsService as any, legacyEngineIngestion() as any, {} as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024);
    return { controller, jobsService };
  };

  it('passes the scope the form chose on to the job', async () => {
    const { controller, jobsService } = build();

    await controller.submit(file, TEST_USER, 'Project\\A', 'Project', 'baseline', undefined, undefined, undefined, undefined, 'project');

    expect(jobsService.submit).toHaveBeenCalledWith(expect.objectContaining({ dedupScope: 'project' }));
  });

  it('leaves it out when the form did not say, so the default applies', async () => {
    const { controller, jobsService } = build();

    await controller.submit(file, TEST_USER, 'Project\\A', 'Project', 'baseline', undefined, undefined, undefined, undefined, undefined);

    expect(jobsService.submit.mock.calls[0][0].dedupScope).toBeUndefined();
  });

  it('refuses a scope it does not know', async () => {
    const { controller, jobsService } = build();

    await expect(controller.submit(file, TEST_USER, 'Project\\A', 'Project', 'baseline', undefined, undefined, undefined, undefined, 'galaxy')).rejects.toThrow(/dedupScope/);
    expect(jobsService.submit).not.toHaveBeenCalled();
  });
});

describe('JobsController duplicate override routes', () => {
  const USER = { userId: 'user-1', displayName: 'User One' } as any;
  const build = () => {
    const jobsService = {
      overrideDuplicate: jest.fn().mockResolvedValue([{ localId: 'n1', action: 'create' }]),
      undoDuplicateOverride: jest.fn().mockResolvedValue([{ localId: 'n1', action: 'dedup_skip' }]),
      getJobOrThrow: jest.fn(),
    };
    const controller = new JobsController(jobsService as any, {} as any, {} as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024);
    jest.spyOn(controller as any, 'ownedJob').mockResolvedValue({ writtenLocalIds: new Set<string>() });
    return { controller, jobsService };
  };

  it('creates the item anyway, with the tree links on and no Related link unless asked', async () => {
    const { controller, jobsService } = build();

    await controller.overrideDuplicate('job-1', 'n1', USER, undefined, undefined);

    expect(jobsService.overrideDuplicate).toHaveBeenCalledWith('job-1', 'n1', { linkTree: true, relateToExisting: false });
  });

  it('passes the reviewer\'s choices on', async () => {
    const { controller, jobsService } = build();

    await controller.overrideDuplicate('job-1', 'n1', USER, false, true);

    expect(jobsService.overrideDuplicate).toHaveBeenCalledWith('job-1', 'n1', { linkTree: false, relateToExisting: true });
  });

  it('refuses a choice that is not true or false', async () => {
    const { controller, jobsService } = build();

    await expect(controller.overrideDuplicate('job-1', 'n1', USER, 'yes' as any, undefined)).rejects.toThrow(/linkTree/);
    expect(jobsService.overrideDuplicate).not.toHaveBeenCalled();
  });

  it('undoes it', async () => {
    const { controller, jobsService } = build();

    const result = await controller.undoDuplicateOverride('job-1', 'n1', USER);

    expect(jobsService.undoDuplicateOverride).toHaveBeenCalledWith('job-1', 'n1');
    expect(result).toEqual({ dryRunDiff: expect.anything() });
  });
});


describe('JobsController.getEntrySource', () => {
  const TEST_USER = { userId: 'user-descriptor-1', displayName: 'Jane Doe' } as any;
  const STORED_JOB = {
    id: 'job-1',
    userId: 'user-descriptor-1',
    mode: 'baseline',
    originalFilename: 'spec.docx',
    dryRunDiff: [{ localId: 'n4', customerId: null, sourceRef: { documentPath: 'spec.docx', startOffset: 108, endOffset: 151, page: null } }],
  };

  it("returns the item's original wording from the stored source file, read again through ingestion", async () => {
    const jobsService = { getById: jest.fn().mockResolvedValue(STORED_JOB), getSourceFileBytes: jest.fn().mockResolvedValue(Buffer.from('docx bytes')) };
    const ingestionClient = { sourceExcerpt: jest.fn().mockResolvedValue({ text: 'The unit must report an undervoltage fault.', truncated: false, kind: 'text' }) };
    const controller = new JobsController(jobsService as any, ingestionClient as any, {} as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024);

    await expect(controller.getEntrySource('job-1', 'n4', TEST_USER)).resolves.toEqual({
      text: 'The unit must report an undervoltage fault.',
      truncated: false,
      kind: 'text',
    });
    expect(jobsService.getSourceFileBytes).toHaveBeenCalledWith('job-1');
    expect(ingestionClient.sourceExcerpt).toHaveBeenCalledWith(
      Buffer.from('docx bytes'),
      'spec.docx',
      expect.objectContaining({ startOffset: 108, endOffset: 151, extent: 'span' }),
      expect.any(AbortSignal),
    );
  });

  it('answers unavailable (not an error) for a job whose original was not kept', async () => {
    const jobsService = { getById: jest.fn().mockResolvedValue(STORED_JOB), getSourceFileBytes: jest.fn().mockResolvedValue(null) };
    const ingestionClient = { sourceExcerpt: jest.fn() };
    const controller = new JobsController(jobsService as any, ingestionClient as any, {} as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024);

    await expect(controller.getEntrySource('job-1', 'n4', TEST_USER)).resolves.toEqual({ kind: 'unavailable', reason: 'no_original' });
    expect(ingestionClient.sourceExcerpt).not.toHaveBeenCalled();
  });

  it('sends the deployment OCR languages, so a scanned PDF reads back the same text it was cut from', async () => {
    const jobsService = { getById: jest.fn().mockResolvedValue(STORED_JOB), getSourceFileBytes: jest.fn().mockResolvedValue(Buffer.from('pdf')) };
    const ingestionClient = { sourceExcerpt: jest.fn().mockResolvedValue({ text: 'x', truncated: false, kind: 'text' }) };
    const controller = new JobsController(
      jobsService as any, ingestionClient as any, {} as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024,
      undefined, undefined, undefined, 'heb+eng',
    );

    await controller.getEntrySource('job-1', 'n4', TEST_USER);

    expect(ingestionClient.sourceExcerpt.mock.calls[0][2]).toMatchObject({ languages: 'heb+eng' });
  });

  it('404s for an item the job does not have', async () => {
    const jobsService = { getById: jest.fn().mockResolvedValue(STORED_JOB), getSourceFileBytes: jest.fn() };
    const controller = new JobsController(jobsService as any, { sourceExcerpt: jest.fn() } as any, {} as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024);

    await expect(controller.getEntrySource('job-1', 'n99', TEST_USER)).rejects.toThrow('not found');
  });

  it('404s for a job that does not belong to the caller, before reading any file', async () => {
    const jobsService = { getById: jest.fn().mockResolvedValue({ ...STORED_JOB, userId: 'someone-else' }), getSourceFileBytes: jest.fn() };
    const controller = new JobsController(jobsService as any, { sourceExcerpt: jest.fn() } as any, {} as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024);

    await expect(controller.getEntrySource('job-1', 'n4', TEST_USER)).rejects.toThrow('not found');
    expect(jobsService.getSourceFileBytes).not.toHaveBeenCalled();
  });
});

describe('JobsController suggestion routes (DESIGN.md §11.4.6)', () => {
  const TEST_USER = { userId: 'user-descriptor-1', displayName: 'Jane Doe' } as any;
  const TEST_JOB = { id: 'job-1', userId: 'user-descriptor-1', status: 'diff_ready' };
  const make = (jobsService: any) =>
    new JobsController(jobsService, {} as any, {} as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024);
  const svc = () => ({
    getById: jest.fn().mockResolvedValue(TEST_JOB),
    setSuggestion: jest.fn().mockResolvedValue([{ localId: 'n0' }]),
    decideSuggestion: jest.fn().mockResolvedValue([{ localId: 'n0' }]),
    revertDiffEntry: jest.fn().mockResolvedValue([{ localId: 'n0' }]),
    editDiffEntry: jest.fn().mockResolvedValue([{ localId: 'n0' }]),
  });

  it('keeps a suggestion, allowing a long description but not a long title, and refuses non-strings', async () => {
    const jobsService = svc();
    const c = make(jobsService);
    await c.setSuggestion('job-1', 'n0', TEST_USER, 'T', 'x'.repeat(100_000));
    expect(jobsService.setSuggestion).toHaveBeenCalledWith('job-1', 'n0', { proposedTitle: 'T', proposedDescription: 'x'.repeat(100_000) });
    await expect(c.setSuggestion('job-1', 'n0', TEST_USER, 5 as any, 'x')).rejects.toThrow(BadRequestException);
    await expect(c.setSuggestion('job-1', 'n0', TEST_USER, 'x'.repeat(1000), 'x')).rejects.toThrow(/limit/);
    await expect(c.setSuggestion('job-1', 'n0', TEST_USER, 'T', 'x'.repeat(300_000))).rejects.toThrow(/limit/);
  });

  it('records only a rejection or a parking, never an accept (that is recorded by the edit that applies it)', async () => {
    const jobsService = svc();
    const c = make(jobsService);
    await c.decideSuggestion('job-1', 'n0', TEST_USER, 'rejected', 's1');
    expect(jobsService.decideSuggestion).toHaveBeenCalledWith('job-1', 'n0', 'rejected', 's1');
    await expect(c.decideSuggestion('job-1', 'n0', TEST_USER, 'accepted', undefined)).rejects.toThrow(BadRequestException);
    await expect(c.decideSuggestion('job-1', 'n0', TEST_USER, undefined, undefined)).rejects.toThrow(BadRequestException);
    await expect(c.decideSuggestion('job-1', 'n0', TEST_USER, 'rejected', 5 as any)).rejects.toThrow(BadRequestException);
  });

  it('passes the snapshot flag and the suggestion id through the edit, and rejects wrong types', async () => {
    const jobsService = svc();
    const c = make(jobsService);
    await c.editDiffEntry('job-1', 'n0', TEST_USER, 'T', 'D', undefined, undefined, undefined, true, 's1');
    expect(jobsService.editDiffEntry).toHaveBeenCalledWith('job-1', 'n0', expect.objectContaining({ title: 'T', description: 'D', snapshot: true, suggestionId: 's1' }));
    await c.editDiffEntry('job-1', 'n0', TEST_USER, 'T', 'D', undefined, undefined, undefined);
    expect(jobsService.editDiffEntry).toHaveBeenLastCalledWith('job-1', 'n0', expect.not.objectContaining({ snapshot: true }));
    await expect(c.editDiffEntry('job-1', 'n0', TEST_USER, 'T', 'D', undefined, undefined, undefined, 'yes' as any)).rejects.toThrow(BadRequestException);
    await expect(c.editDiffEntry('job-1', 'n0', TEST_USER, 'T', 'D', undefined, undefined, undefined, true, 5 as any)).rejects.toThrow(BadRequestException);
  });

  it('reverts through the service and is not reachable on another user\'s job', async () => {
    const jobsService = svc();
    await make(jobsService).revertDiffEntry('job-1', 'n0', TEST_USER);
    expect(jobsService.revertDiffEntry).toHaveBeenCalledWith('job-1', 'n0');
    const other = { ...svc(), getById: jest.fn().mockResolvedValue({ ...TEST_JOB, userId: 'someone-else' }) };
    await expect(make(other).revertDiffEntry('job-1', 'n0', TEST_USER)).rejects.toThrow();
    await expect(make(other).setSuggestion('job-1', 'n0', TEST_USER, 'T', 'D')).rejects.toThrow();
    expect(other.revertDiffEntry).not.toHaveBeenCalled();
    expect(other.setSuggestion).not.toHaveBeenCalled();
  });
});

describe('JobsController.changeDiffEntryType', () => {
  const TEST_USER = { userId: 'user-descriptor-1', displayName: 'Jane Doe' } as any;
  const TEST_JOB = { id: 'job-1', userId: 'user-descriptor-1', status: 'diff_ready' };

  it('delegates the new type to jobsService.changeDiffEntryType for the owner of the job', async () => {
    const jobsService = {
      getById: jest.fn().mockResolvedValue(TEST_JOB),
      changeDiffEntryType: jest.fn().mockResolvedValue([{ localId: 'n0', type: 'Epic', retypedFrom: 'Feature' }]),
    };
    const controller = new JobsController(jobsService as any, {} as any, {} as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024);
    const result = await controller.changeDiffEntryType('job-1', 'n0', TEST_USER, 'Epic');
    expect(jobsService.changeDiffEntryType).toHaveBeenCalledWith('job-1', 'n0', 'Epic');
    expect((result.dryRunDiff as { type: string }[])[0].type).toBe('Epic');
  });

  it('refuses a request without a type, before touching the job', async () => {
    const jobsService = { getById: jest.fn(), changeDiffEntryType: jest.fn() };
    const controller = new JobsController(jobsService as any, {} as any, {} as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024);
    await expect(controller.changeDiffEntryType('job-1', 'n0', TEST_USER, undefined)).rejects.toThrow('type is required');
    expect(jobsService.changeDiffEntryType).not.toHaveBeenCalled();
  });
});

describe('JobsController.getFileReading', () => {
  const TEST_USER = { userId: 'user-descriptor-1', displayName: 'Jane Doe' } as any;

  it('returns the reading of the file the job was built from, to the owner only', async () => {
    const answer = { reading: { kind: 'requirements_spec' }, codes: ['PWR-1'] };
    const jobsService = { getById: jest.fn().mockResolvedValue({ id: 'job-1', userId: 'user-descriptor-1' }), getFileReading: jest.fn().mockResolvedValue(answer) };
    const controller = new JobsController(jobsService as any, {} as any, {} as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024);
    await expect(controller.getFileReading('job-1', TEST_USER)).resolves.toEqual(answer);
    jobsService.getById.mockResolvedValue({ id: 'job-1', userId: 'someone-else' });
    await expect(controller.getFileReading('job-1', TEST_USER)).rejects.toThrow('not found');
    expect(jobsService.getFileReading).toHaveBeenCalledTimes(1);
  });
});

describe('JobsController duplicate skip approval', () => {
  const USER = { userId: 'user-1', displayName: 'User One' } as any;
  const build = () => {
    const jobsService = {
      setDuplicateSkipApproval: jest.fn().mockResolvedValue({ dryRunDiff: [{ localId: 'n1', action: 'dedup_skip', skipApproved: true }], changed: 1 }),
    };
    const controller = new JobsController(jobsService as any, {} as any, {} as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024);
    jest.spyOn(controller as any, 'ownedJob').mockResolvedValue({ writtenLocalIds: new Set<string>() });
    return { controller, jobsService };
  };

  it('approves or takes back one skip', async () => {
    const { controller, jobsService } = build();
    await controller.setDuplicateSkipApproval('job-1', 'n1', USER, true);
    await controller.setDuplicateSkipApproval('job-1', 'n1', USER, false);
    expect(jobsService.setDuplicateSkipApproval).toHaveBeenNthCalledWith(1, 'job-1', ['n1'], true);
    expect(jobsService.setDuplicateSkipApproval).toHaveBeenNthCalledWith(2, 'job-1', ['n1'], false);
  });

  it('refuses an approval that is not true or false', async () => {
    const { controller, jobsService } = build();
    await expect(controller.setDuplicateSkipApproval('job-1', 'n1', USER, undefined)).rejects.toThrow(/approved/);
    expect(jobsService.setDuplicateSkipApproval).not.toHaveBeenCalled();
  });

  it('approves exactly the listed skips when the count the reviewer confirmed matches them', async () => {
    const { controller, jobsService } = build();
    const result = await controller.approveDuplicateSkips('job-1', USER, ['a', 'b'], 2);
    expect(jobsService.setDuplicateSkipApproval).toHaveBeenCalledWith('job-1', ['a', 'b'], true);
    expect(result.changed).toBe(1);
  });

  it.each([
    ['a count that does not match the items sent', ['a', 'b'], 3],
    ['a missing count', ['a'], undefined],
    ['no items', [], 0],
    ['a list that is not of item ids', [1, 2], 2],
  ])('refuses %s, changing nothing', async (_label, localIds, expectedCount) => {
    const { controller, jobsService } = build();
    await expect(controller.approveDuplicateSkips('job-1', USER, localIds, expectedCount)).rejects.toThrow(BadRequestException);
    expect(jobsService.setDuplicateSkipApproval).not.toHaveBeenCalled();
  });
});

describe('JobsController.submit: one model, frozen at submit, in both modes', () => {
  const TEST_USER = { userId: 'user-1', displayName: 'User One' } as any;
  const file = { buffer: Buffer.from('x'), originalname: 'req.docx', size: 4 } as Express.Multer.File;
  const build = (clientFactory: unknown) => {
    const jobsService = { submit: jest.fn().mockResolvedValue({ jobId: 'job-1' }) };
    const controller = new JobsController(jobsService as any, legacyEngineIngestion() as any, clientFactory as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024);
    return { controller, jobsService };
  };
  const factory = { isModelHidden: () => false, getClientFor: jest.fn().mockResolvedValue({ chatModel: 'connection-model' }) };

  it.each(['baseline', 'survey'])('freezes the user\'s connection model on a %s job submitted with "Default"', async (mode) => {
    const { controller, jobsService } = build(factory);
    await controller.submit(file, TEST_USER, 'Project\\A', 'Project', mode, undefined, undefined, undefined, undefined);
    expect(jobsService.submit).toHaveBeenCalledWith(expect.objectContaining({ model: 'connection-model', mode }));
    expect(factory.getClientFor).toHaveBeenCalledWith('user-1');
  });

  it('keeps the model the reviewer chose, in Standard mode too', async () => {
    const { controller, jobsService } = build(factory);
    await controller.submit(file, TEST_USER, 'Project\\A', 'Project', 'baseline', undefined, undefined, 'chosen-model', undefined);
    expect(jobsService.submit).toHaveBeenCalledWith(expect.objectContaining({ model: 'chosen-model' }));
  });

  it('leaves the model to the job\'s start when the connection cannot be resolved now, as before', async () => {
    const { controller, jobsService } = build({ isModelHidden: () => false, getClientFor: jest.fn().mockRejectedValue(new Error('no connection')) });
    await controller.submit(file, TEST_USER, 'Project\\A', 'Project', 'baseline', undefined, undefined, undefined, undefined);
    expect(jobsService.submit).toHaveBeenCalledWith(expect.objectContaining({ model: undefined }));
  });
});

describe('JobsController.submit: the job takes exactly the previewed structure reading (SSE)', () => {
  const TEST_USER = { userId: 'user-1', displayName: 'User One' } as any;
  const file = { buffer: Buffer.from('synthetic'), originalname: 'synthetic.md', size: 9 } as Express.Multer.File;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { StructureReadingError } = require('../src/modules/pipeline/ingestion-http.client');
  const reading = { session_id: 's-1', model: 'claude-opus-5-5', contract: { requirements: [] } };
  const build = (ingestion: Record<string, jest.Mock>, submit = jest.fn().mockResolvedValue({ jobId: 'from-service' })) => {
    const jobsService = { submit };
    const factory = {
      isModelHidden: () => false,
      getClientFor: jest.fn().mockResolvedValue({ chatModel: 'claude-opus-5-5', listSelectableModels: offered }),
    };
    const controller = new JobsController(jobsService as any, ingestion as any, factory as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024);
    return { controller, jobsService };
  };
  // The models this user is offered now (the picker's list).
  let offered: jest.Mock;
  beforeEach(() => {
    offered = jest.fn().mockResolvedValue([{ id: 'claude-opus-5-5', name: 'Opus', vision: true }]);
  });
  const submitWith = (controller: JobsController, sessionId?: string) =>
    controller.submit(file, TEST_USER, 'Project\\A', 'Project', 'baseline', undefined, undefined, undefined, undefined, undefined, undefined, sessionId);
  // SSE, the default engine, with reading storage authorised and no activation scope.
  const ingestionMocks = () => ({
    structureStatus: jest.fn().mockResolvedValue({ engine: 'sse', storageAuthorized: true, scope: [] }),
    claimReading: jest.fn().mockResolvedValue(reading),
    completeReading: jest.fn().mockResolvedValue(undefined),
    releaseReading: jest.fn().mockResolvedValue(undefined),
  });

  it('claims the reading for the new job id, creates the job with it, then deletes the temporary copy', async () => {
    const ingestion = ingestionMocks();
    const { controller, jobsService } = build(ingestion);
    await submitWith(controller, 's-1');
    const [sessionId, userId, sha, model, jobId] = ingestion.claimReading.mock.calls[0];
    expect([sessionId, userId, model]).toEqual(['s-1', 'user-1', 'claude-opus-5-5']); // the frozen model, bound to the reading
    expect(sha).toMatch(/^[0-9a-f]{64}$/);
    expect(jobsService.submit).toHaveBeenCalledWith(expect.objectContaining({ jobId, structureReading: reading, model: 'claude-opus-5-5' }));
    expect(ingestion.completeReading).toHaveBeenCalledWith('s-1', 'user-1', jobId);
    expect(ingestion.releaseReading).not.toHaveBeenCalled();
  });

  it('releases the claim when the job cannot be created, so the reviewer can submit again', async () => {
    const ingestion = ingestionMocks();
    const { controller } = build(ingestion, jest.fn().mockRejectedValue(new Error('database down')));
    await expect(submitWith(controller, 's-1')).rejects.toThrow('database down');
    expect(ingestion.releaseReading).toHaveBeenCalledWith('s-1', 'user-1', ingestion.claimReading.mock.calls[0][4]);
    expect(ingestion.completeReading).not.toHaveBeenCalled();
  });

  it.each([
    ['expired', 410, 'reading_expired'],
    ['mismatch', 409, 'reading_mismatch'],
    ['claimed', 409, 'reading_claimed'],
  ])('refuses a %s reading with %i, creating no job', async (code, status, apiCode) => {
    const ingestion = { ...ingestionMocks(), claimReading: jest.fn().mockRejectedValue(new StructureReadingError(status, code, 'refused', 'model', 'job-0')) };
    const { controller, jobsService } = build(ingestion);
    await expect(submitWith(controller, 's-1')).rejects.toMatchObject({ status, response: expect.objectContaining({ code: apiCode }) });
    expect(jobsService.submit).not.toHaveBeenCalled();
  });

  it('refuses the claim when access to the reading model was revoked after the preview: no claim, no job', async () => {
    offered.mockResolvedValue([{ id: 'other-model', name: 'Other', vision: false }]);
    const ingestion = ingestionMocks();
    const { controller, jobsService } = build(ingestion);
    await expect(submitWith(controller, 's-1')).rejects.toMatchObject({ status: 403, response: expect.objectContaining({ code: 'model_not_offered' }) });
    expect(ingestion.claimReading).not.toHaveBeenCalled();
    expect(jobsService.submit).not.toHaveBeenCalled();
  });

  it('fails closed when the model list cannot be read', async () => {
    offered.mockRejectedValue(new Error('connection down'));
    const ingestion = ingestionMocks();
    const { controller } = build(ingestion);
    await expect(submitWith(controller, 's-1')).rejects.toMatchObject({ status: 503 });
    expect(ingestion.claimReading).not.toHaveBeenCalled();
  });

  it('reads the structure only with a model the user is offered now', async () => {
    offered.mockResolvedValue([]);
    const ingestion = { ...ingestionMocks(), ingest: jest.fn().mockResolvedValue({ blocks: [] }), readStructure: jest.fn() };
    const { controller } = build(ingestion);
    await expect(controller.previewStructure(file, TEST_USER, 'claude-opus-5-5')).rejects.toMatchObject({ status: 403 });
    expect(ingestion.ingest).not.toHaveBeenCalled();
    expect(ingestion.readStructure).not.toHaveBeenCalled();
  });

  // Owner finding 2026-12-13: the page's "What it will build" tree is drawn from the reading's outline, so the preview passes it on.
  it('passes the reading\'s outline (the tree the job builds) to the page', async () => {
    offered.mockResolvedValue([{ id: 'claude-opus-5-5', name: 'Opus', vision: false }]);
    const outline = { rows: [{ title: 'Scope', type: 'Epic', depth: 0, requirements: 1, bridge: false }], more: 0, epics: 1, features: 0, requirements: 1 };
    const ingestion = {
      ...ingestionMocks(),
      ingest: jest.fn().mockResolvedValue({ blocks: [] }),
      readStructure: jest.fn().mockResolvedValue({ sessionId: 's-1', expiresAt: 1, model: 'claude-opus-5-5', contract: {}, outline }),
    };
    const { controller } = build(ingestion);
    await expect(controller.previewStructure(file, TEST_USER, 'claude-opus-5-5')).resolves.toMatchObject({ readingSessionId: 's-1', outline });
  });

  // Owner finding 2026-12-13: a long reading showed only a spinner, then failed at 5 minutes. Streamed, the page sees each part read.
  function streamRes() {
    const handlers: Record<string, () => void> = {};
    const r: any = { writableEnded: false, written: [] as string[], handlers };
    r.on = jest.fn((event: string, fn: () => void) => (handlers[event] = fn));
    r.status = jest.fn(() => r);
    r.set = jest.fn(() => r);
    r.flushHeaders = jest.fn();
    r.write = jest.fn((chunk: string) => r.written.push(chunk));
    r.end = jest.fn(() => (r.writableEnded = true));
    return r;
  }
  const lines = (r: any) => r.written.join('').trim().split('\n').map((l: string) => JSON.parse(l));

  it('streams each part of the reading as it is read, then the same answer as the plain preview', async () => {
    offered.mockResolvedValue([{ id: 'claude-opus-5-5', name: 'Opus', vision: false }]);
    const readStructure = jest.fn(async (_d, _s, _m, _u, options: { onProgress: (p: object) => void; signal?: AbortSignal }) => {
      options.onProgress({ done: 0, total: 3 });
      options.onProgress({ done: 1, total: 3, secondsLeft: 120, sectionsFound: 4, requirementsFound: 9 });
      return { sessionId: 's-1', expiresAt: 1, model: 'claude-opus-5-5', contract: {} };
    });
    const { controller } = build({ ...ingestionMocks(), ingest: jest.fn().mockResolvedValue({ blocks: [] }), readStructure });
    const r = streamRes();
    await controller.previewStructureStream(file, TEST_USER, 'claude-opus-5-5', r);
    expect(r.set).toHaveBeenCalledWith('Content-Type', 'application/x-ndjson');
    expect(lines(r)).toEqual([
      { type: 'progress', done: 0, total: 3 },
      { type: 'progress', done: 1, total: 3, secondsLeft: 120, sectionsFound: 4, requirementsFound: 9 },
      { type: 'result', readingSessionId: 's-1', expiresAt: 1, model: 'claude-opus-5-5', contract: {} },
    ]);
    expect(readStructure.mock.calls[0][4].signal).toBeInstanceOf(AbortSignal);
  });

  it('ends a reading that fails with a line that says why in words', async () => {
    offered.mockResolvedValue([{ id: 'claude-opus-5-5', name: 'Opus', vision: false }]);
    const failed = jest.fn().mockRejectedValue(new StructureReadingError(422, 'read_failed', 'x'));
    const stopped = jest.fn().mockRejectedValue(new Error('fetch failed'));
    for (const [readStructure, expected] of [
      [failed, { type: 'error', status: 422, code: 'structure_read_failed', message: expect.stringMatching(/could not be used.*Nothing was kept/) }],
      [stopped, { type: 'error', status: 502, message: 'The reading stopped: fetch failed.' }],
      [
        jest.fn().mockRejectedValue(new StructureReadingError(422, 'part_too_slow', 'x')),
        { type: 'error', status: 422, code: 'structure_part_too_slow', message: expect.stringMatching(/longer than a model call may run.*faster model/) },
      ],
      [
        // Owner finding 2026-12-14: the model placed the same text twice in part 3, even when asked again naming the conflict.
        jest.fn().mockRejectedValue(new StructureReadingError(422, 'overlap_unresolved', 'x', undefined, undefined, 3)),
        { type: 'error', status: 422, code: 'structure_overlap_unresolved', message: 'The model placed the same text twice in part 3 of the file, even when asked again. Nothing was kept. Read again, or choose another model.' },
      ],
    ] as const) {
      const { controller } = build({ ...ingestionMocks(), ingest: jest.fn().mockResolvedValue({ blocks: [] }), readStructure });
      const r = streamRes();
      await controller.previewStructureStream(file, TEST_USER, 'claude-opus-5-5', r);
      expect(lines(r)).toEqual([expected]);
    }
  });

  it('stops the reading when the page leaves', async () => {
    offered.mockResolvedValue([{ id: 'claude-opus-5-5', name: 'Opus', vision: false }]);
    let signal: AbortSignal | undefined;
    const r = streamRes();
    const readStructure = jest.fn((_d, _s, _m, _u, options: { signal: AbortSignal }) => {
      signal = options.signal;
      r.handlers.close(); // the browser closed the stream
      return Promise.reject(new Error('aborted'));
    });
    const { controller } = build({ ...ingestionMocks(), ingest: jest.fn().mockResolvedValue({ blocks: [] }), readStructure });
    await controller.previewStructureStream(file, TEST_USER, 'claude-opus-5-5', r);
    expect(signal?.aborted).toBe(true);
    expect(r.written).toEqual([]); // nobody to tell
  });

  // Plan S3: Start no longer waits for a reading made in New job; the job reads the structure itself (never a silent legacy job: the
  // worker decides the engine from the same status).
  it('accepts an SSE submit without a reading: the job reads the structure itself', async () => {
    const ingestion = ingestionMocks();
    const { controller, jobsService } = build(ingestion);
    await submitWith(controller);
    expect(ingestion.claimReading).not.toHaveBeenCalled();
    expect(jobsService.submit).toHaveBeenCalledTimes(1);
    expect(jobsService.submit.mock.calls[0][0]).not.toHaveProperty('structureReading');
  });

  // Owner, 2026-12-14: the storage authorisation covers stored readings only. A job that reads the structure itself keeps nothing.
  it('accepts an SSE submit without a stored reading while reading storage is not authorised', async () => {
    const ingestion = { ...ingestionMocks(), structureStatus: jest.fn().mockResolvedValue({ engine: 'sse', storageAuthorized: false, scope: [] }) };
    const { controller, jobsService } = build(ingestion);
    await submitWith(controller);
    expect(ingestion.claimReading).not.toHaveBeenCalled();
    expect(jobsService.submit).toHaveBeenCalledTimes(1);
    expect(jobsService.submit.mock.calls[0][0]).not.toHaveProperty('structureReading');
  });

  it('refuses an SSE submit that takes a stored reading while reading storage is not authorised, saying what to do', async () => {
    const ingestion = { ...ingestionMocks(), structureStatus: jest.fn().mockResolvedValue({ engine: 'sse', storageAuthorized: false, scope: [] }) };
    const { controller, jobsService } = build(ingestion);
    const refused = submitWith(controller, 's-1');
    await expect(refused).rejects.toMatchObject({ status: 409, response: expect.objectContaining({ code: 'reading_storage_not_authorized' }) });
    await expect(submitWith(controller, 's-1')).rejects.toThrow(/STRUCTURE_READING_STORAGE_AUTHORIZED/);
    expect(ingestion.claimReading).not.toHaveBeenCalled();
    expect(jobsService.submit).not.toHaveBeenCalled();
  });

  it('stores the engine it decided on the job, so the page draws the right steps while the job waits (finding 2026-12-14)', async () => {
    for (const [engine, reads] of [['sse', true], ['legacy', false]] as const) {
      const ingestion = { ...ingestionMocks(), structureStatus: jest.fn().mockResolvedValue({ engine, storageAuthorized: true, scope: [] }) };
      const { controller, jobsService } = build(ingestion);
      await submitWith(controller);
      expect(jobsService.submit.mock.calls[0][0]).toMatchObject({ readsStructure: reads });
    }
  });

  it('builds a job without a reading only on the explicit legacy rollback, exactly as before', async () => {
    const ingestion = { ...ingestionMocks(), structureStatus: jest.fn().mockResolvedValue({ engine: 'legacy', storageAuthorized: true, scope: [] }) };
    const { controller, jobsService } = build(ingestion);
    await submitWith(controller);
    expect(ingestion.claimReading).not.toHaveBeenCalled();
    expect(jobsService.submit.mock.calls[0][0]).not.toHaveProperty('structureReading');
    // ... and a reading is never taken into a legacy job.
    await expect(submitWith(controller, 's-1')).rejects.toMatchObject({ response: expect.objectContaining({ code: 'structure_engine_disabled' }) });
  });

  it('applies SSE inside the activation scope only; outside it the job is built by the legacy engine, without the reading', async () => {
    const scoped = { engine: 'sse', storageAuthorized: true, scope: ['Project\\Test'] };
    const ingestion = { ...ingestionMocks(), structureStatus: jest.fn().mockResolvedValue(scoped) };
    const { controller, jobsService } = build(ingestion);
    const submitTo = (area: string, sessionId?: string) =>
      controller.submit(file, TEST_USER, area, 'Project', 'baseline', undefined, undefined, undefined, undefined, undefined, undefined, sessionId);
    await submitTo('Project\\Test\\Sub', 's-1');
    expect(jobsService.submit.mock.calls[0][0]).toMatchObject({ structureReading: reading });
    await expect(submitTo('Project\\Other', 's-1')).rejects.toMatchObject({ response: expect.objectContaining({ code: 'outside_activation_scope' }) });
    await submitTo('Project\\Testing'); // a sibling that only starts with the same letters is outside
    expect(jobsService.submit.mock.calls[1][0]).not.toHaveProperty('structureReading');
  });

  describe('the customer code the wizard chose', () => {
    const choice = JSON.stringify({
      column: 'Status/owner',
      segments: [{ kind: 'letters', min: 1, max: 1, case: 'upper' }, { kind: 'separator', text: '-' }, { kind: 'digits', min: 1, max: 4 }],
      example: 'X-1',
      enabled: true,
    });
    const submitChoice = (controller: JobsController, raw: string | undefined) =>
      controller.submit(file, TEST_USER, 'Project\\A', 'Project', 'baseline', undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, raw);

    it('rides on an SSE job alone, which still studies the file when it runs', async () => {
      const { controller, jobsService } = build(ingestionMocks());
      await submitChoice(controller, choice);
      const sent = jobsService.submit.mock.calls[0][0];
      expect(sent.fileRulebook).toEqual({ version: 1, tables: {}, document: null, customer_code: JSON.parse(choice) });
      expect(sent.fileRulebookHash).toBeNull();
    });

    it('is not on a job that was not given one', async () => {
      const { controller, jobsService } = build(ingestionMocks());
      await submitChoice(controller, undefined);
      expect(jobsService.submit.mock.calls[0][0]).not.toHaveProperty('fileRulebook');
    });

    it('refuses a rule that does not fit, saying why, before any job exists', async () => {
      const { controller, jobsService } = build(ingestionMocks());
      await expect(submitChoice(controller, JSON.stringify({ ...JSON.parse(choice), pattern: '.*' }))).rejects.toMatchObject({ status: 400 });
      expect(jobsService.submit).not.toHaveBeenCalled();
    });
  });

  it('never takes the legacy pre-study rulebook into an SSE job', async () => {
    const ingestion = ingestionMocks();
    const { controller, jobsService } = build(ingestion);
    await controller.submit(file, TEST_USER, 'Project\\A', 'Project', 'baseline', undefined, undefined, undefined, undefined, undefined, 'rulebook-1', 's-1');
    expect(jobsService.submit.mock.calls[0][0]).not.toHaveProperty('fileRulebook');
  });

  it('refuses to create a job when the engine cannot be checked (fail closed)', async () => {
    const ingestion = { ...ingestionMocks(), structureStatus: jest.fn().mockRejectedValue(new Error('ingestion down')) };
    const { controller, jobsService } = build(ingestion);
    await expect(submitWith(controller, 's-1')).rejects.toMatchObject({ status: 503 });
    expect(jobsService.submit).not.toHaveBeenCalled();
  });
});

describe('SSE as the default engine: resubmit, the wizard status line and the activation scope', () => {
  const TEST_USER = { userId: 'user-1', displayName: 'User One' } as any;
  const status = (engine: 'sse' | 'legacy', scope: string[] = []) => ({
    structureStatus: jest.fn().mockResolvedValue({ engine, storageAuthorized: true, scope }),
  });
  const ownJob = (dryRunDiff: unknown[] = []) => ({ id: 'job-1', userId: 'user-1', areaPath: 'Project\\Area', dryRunDiff });
  const make = (ingestion: unknown, job = ownJob()) => {
    const jobsService = { getById: jest.fn().mockResolvedValue(job), modelOf: jest.fn().mockResolvedValue(null), resubmit: jest.fn().mockResolvedValue({ jobId: 'job-2' }) };
    const factory = { isModelHidden: () => false };
    return { controller: new JobsController(jobsService as any, ingestion as any, factory as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024), jobsService };
  };

  it('resubmits where SSE applies: the new job reads the structure itself, so no New job is needed (finding 2026-12-17)', async () => {
    const { controller, jobsService } = make(status('sse'));
    await expect(controller.resubmit('job-1', TEST_USER)).resolves.toEqual({ jobId: 'job-2' });
    expect(jobsService.resubmit).toHaveBeenCalledWith('job-1', { readsStructure: true });
  });

  it('never rebuilds an SSE job through the legacy engine, even on the rollback', async () => {
    const { controller, jobsService } = make(status('legacy'), ownJob([{ localId: 'r', statement: 'The unit shall do x.' }]));
    await expect(controller.resubmit('job-1', TEST_USER)).rejects.toMatchObject({ response: expect.objectContaining({ code: 'canonical_job_not_rebuildable' }) });
    expect(jobsService.resubmit).not.toHaveBeenCalled();
  });

  it('resubmits a legacy job on the rollback, as before', async () => {
    const { controller } = make(status('legacy'), ownJob([{ localId: 'r' }]));
    await expect(controller.resubmit('job-1', TEST_USER)).resolves.toEqual({ jobId: 'job-2' });
  });

  it('tells the wizard which engine the chosen area path gets, from the same rule as submit', async () => {
    const { controller } = make(status('sse', ['Project\\Test']));
    await expect(controller.structureEngineStatus('Project\\Test\\Sub')).resolves.toEqual({ engine: 'sse', reason: 'default', storageAuthorized: true, scoped: true });
    await expect(controller.structureEngineStatus('Project\\Other')).resolves.toEqual({ engine: 'legacy', reason: 'outside_scope', storageAuthorized: true, scoped: true });
    // No area path yet: the answer says it depends on the area path, so the wizard does not take "legacy" as settled (owner, 2026-12-14).
    await expect(controller.structureEngineStatus(undefined)).resolves.toMatchObject({ engine: 'legacy', scoped: true });
    const { controller: everywhere } = make(status('sse'));
    await expect(everywhere.structureEngineStatus(undefined)).resolves.toEqual({ engine: 'sse', reason: 'default', storageAuthorized: true });
    const { controller: rolledBack } = make(status('legacy'));
    await expect(rolledBack.structureEngineStatus('Project\\Test')).resolves.toMatchObject({ engine: 'legacy', reason: 'rollback' });
  });
});

describe('structure-engine: the activation scope is matched by area-path segments', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { engineFor, inActivationScope } = require('../src/modules/pipeline/structure-engine');

  it.each([
    ['Project\\Test', true],
    ['project\\test\\Sub', true], // not case sensitive, and areas under it
    ['Project\\Test\\', true],
    ['Project\\Testing', false], // a sibling with the same letters is outside
    ['Project', false], // the project above it is outside
    ['Other\\Test', false],
  ])('%s in scope ["Project\\Test"]: %s', (area, expected) => {
    expect(inActivationScope(area, ['Project\\Test'])).toBe(expected);
  });

  it('applies SSE everywhere when no scope is set, and never when the legacy rollback is selected', () => {
    expect(engineFor({ engine: 'sse', storageAuthorized: false, scope: [] }, 'Any\\Area')).toEqual({ engine: 'sse', reason: 'default', storageAuthorized: false });
    expect(engineFor({ engine: 'legacy', storageAuthorized: true, scope: ['Any'] }, 'Any\\Area').engine).toBe('legacy');
  });
});

// Plan S6: PATCH /jobs/:id/destination checks the parent in the new destination (as at Start) and restarts only across engines.
describe('JobsController.changeDestination', () => {
  const user = { userId: 'u' } as any;
  const job = { id: 'j', userId: 'u', status: 'running', areaPath: 'P\\A', adoProject: 'P', parentWorkItemId: null };
  const make = (engineScope: string[], parentEligible = true) => {
    const jobsService = { getById: jest.fn().mockResolvedValue(job), changeDestination: jest.fn().mockResolvedValue({ destinationVersion: 3, attempt: 1, restarted: false }) };
    const ingestionClient = { structureStatus: jest.fn().mockResolvedValue({ engine: 'sse', storageAuthorized: true, scope: engineScope }) };
    const mcpClient = {
      callTool: jest.fn().mockResolvedValue({ content: [{ type: 'text', text: JSON.stringify({ id: 4210, fields: { 'System.WorkItemType': parentEligible ? 'Epic' : 'Task', 'System.Title': 'Radar', 'System.AreaPath': 'P\\A', 'System.TeamProject': 'P', 'System.State': 'New' } }) }] }),
    };
    const controller = new JobsController(
      jobsService as any, ingestionClient as any, {} as any, { resolve: jest.fn().mockResolvedValue({ kind: 'pat' }) } as any, {} as any, {} as any, 1,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, mcpClient as any,
    );
    return { controller, jobsService };
  };

  it('needs the destination version the page showed', async () => {
    await expect(make([]).controller.changeDestination('j', user, { parentWorkItemId: 1 })).rejects.toMatchObject({ response: expect.objectContaining({ code: 'destination_version_required' }) });
  });

  it('an area path inside the same engine does not restart; one across the activation scope does', async () => {
    const same = make([]);
    await same.controller.changeDestination('j', user, { areaPath: 'P\\B', destinationVersion: 2 });
    expect(same.jobsService.changeDestination).toHaveBeenCalledWith('j', { parentWorkItemId: undefined, areaPath: 'P\\B', expectedVersion: 2, restart: false });
    const across = make(['P\\A']);
    await across.controller.changeDestination('j', user, { areaPath: 'P\\B', destinationVersion: 2 });
    expect(across.jobsService.changeDestination).toHaveBeenCalledWith('j', { parentWorkItemId: undefined, areaPath: 'P\\B', expectedVersion: 2, restart: true });
  });

  it('refuses a malformed parent before anything changes', async () => {
    const { controller, jobsService } = make([]);
    await expect(controller.changeDestination('j', user, { parentWorkItemId: -3, destinationVersion: 2 })).rejects.toMatchObject({ status: 400 });
    expect(jobsService.changeDestination).not.toHaveBeenCalled();
  });
});

describe('JobsController.getUploadConfig (plan S7, D5)', () => {
  it('serves the one configured upload limit', () => {
    const controller = new JobsController({} as any, {} as any, {} as any, {} as any, {} as any, {} as any, 25 * 1024 * 1024);
    expect(controller.getUploadConfig()).toEqual({ maxUploadBytes: 25 * 1024 * 1024 });
  });
});

describe('JobsController.submit: the target profile and the business-impact field (owner decisions 2026-12-15)', () => {
  const TEST_USER = { userId: 'user-1', displayName: 'User One' } as any;
  const file = { buffer: Buffer.from('x'), originalname: 'req.docx', size: 4 } as Express.Multer.File;
  const JUSTIFICATION = { referenceName: 'Microsoft.VSTS.CMMI.Justification', name: 'Justification', framing: 'justification' };
  const IMPACT = { referenceName: 'Microsoft.VSTS.CMMI.ImpactAssessmentHtml', name: 'Impact Assessment', framing: 'impact_assessment' };
  const profile = (options: object[]) => ({ version: 1, project: 'Project', types: {}, fields: {}, businessImpact: { options, chosen: null }, requiredGaps: [] });
  const factory = { isModelHidden: () => false, getClientFor: jest.fn().mockResolvedValue({ chatModel: 'm' }) };
  const build = (resolveTargetProfile: jest.Mock) => {
    const jobsService = { submit: jest.fn().mockResolvedValue({ jobId: 'job-1' }) };
    const controller = new JobsController(
      jobsService as any, legacyEngineIngestion() as any, factory as any, { resolve: jest.fn().mockResolvedValue({ orgUrl: 'u', pat: 'p' }) } as any,
      { resolveTargetProfile } as any, {} as any, 500 * 1024 * 1024,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, {} as any,
    );
    return { controller, jobsService };
  };
  const submit = (controller: JobsController, mode: string, field?: string) =>
    controller.submit(file, TEST_USER, 'Project\\A', 'Project', mode, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, field);

  it('stores the profile with the only field the project offers, unasked', async () => {
    const { controller, jobsService } = build(jest.fn().mockResolvedValue(profile([JUSTIFICATION])));
    await submit(controller, 'survey');
    expect(jobsService.submit.mock.calls[0][0].targetProfile.businessImpact.chosen).toEqual(JUSTIFICATION);
  });

  it('refuses a Start that does not say which of two fields to use, and takes the one named', async () => {
    const both = jest.fn().mockResolvedValue(profile([JUSTIFICATION, IMPACT]));
    const { controller, jobsService } = build(both);
    await expect(submit(controller, 'survey')).rejects.toThrow(BadRequestException);
    expect(jobsService.submit).not.toHaveBeenCalled();
    await submit(controller, 'survey', IMPACT.referenceName);
    expect(jobsService.submit.mock.calls[0][0].targetProfile.businessImpact.chosen).toEqual(IMPACT);
  });

  it('starts the job without a profile (so without drafts) when the project cannot be read', async () => {
    const { controller, jobsService } = build(jest.fn().mockRejectedValue(new Error('ADO down')));
    await submit(controller, 'survey');
    expect(jobsService.submit.mock.calls[0][0]).not.toHaveProperty('targetProfile');
  });

  it('takes no profile for a Standard (BASELINE) job', async () => {
    const resolve = jest.fn();
    const { controller, jobsService } = build(resolve);
    await submit(controller, 'baseline');
    expect(resolve).not.toHaveBeenCalled();
    expect(jobsService.submit.mock.calls[0][0]).not.toHaveProperty('targetProfile');
  });
});

describe('JobsController customer link choice route', () => {
  const USER = { userId: 'user-1', displayName: 'User One' } as any;
  const build = () => {
    const jobsService = { chooseCustomerLink: jest.fn().mockResolvedValue([{ localId: 'n1' }]), getJobOrThrow: jest.fn() };
    const controller = new JobsController(jobsService as any, {} as any, {} as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024);
    jest.spyOn(controller as any, 'ownedJob').mockResolvedValue({ writtenLocalIds: new Set<string>() });
    return { controller, jobsService };
  };

  it('passes the code and the chosen items on', async () => {
    const { controller, jobsService } = build();
    await controller.chooseCustomerLink('job-1', 'n1', USER, 'X-ABC-124', [500, 731]);
    expect(jobsService.chooseCustomerLink).toHaveBeenCalledWith('job-1', 'n1', 'X-ABC-124', [500, 731]);
  });

  it('refuses a body that is not a code and a list of whole numbers (an empty list means do not link)', async () => {
    const { controller, jobsService } = build();
    await expect(controller.chooseCustomerLink('job-1', 'n1', USER, '', [])).rejects.toThrow(/code/);
    await expect(controller.chooseCustomerLink('job-1', 'n1', USER, 'X-ABC-124', 'all' as any)).rejects.toThrow(/adoIds/);
    await expect(controller.chooseCustomerLink('job-1', 'n1', USER, 'X-ABC-124', [1.5] as any)).rejects.toThrow(/adoIds/);
    expect(jobsService.chooseCustomerLink).not.toHaveBeenCalled();
  });
});


describe('JobsController customer ID fill route', () => {
  const USER = { userId: 'user-1', displayName: 'User One' } as any;
  const build = () => {
    const jobsService = { setCustomerIdFill: jest.fn().mockResolvedValue([{ localId: 'n1' }]), getJobOrThrow: jest.fn() };
    const controller = new JobsController(jobsService as any, {} as any, {} as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024);
    jest.spyOn(controller as any, 'ownedJob').mockResolvedValue({ writtenLocalIds: new Set<string>() });
    return { controller, jobsService };
  };

  it('passes the value, and null to take the choice back', async () => {
    const { controller, jobsService } = build();
    await controller.setCustomerIdFill('job-1', 'n1', USER, '004.2-02');
    await controller.setCustomerIdFill('job-1', 'n1', USER, null);
    expect(jobsService.setCustomerIdFill).toHaveBeenNthCalledWith(1, 'job-1', 'n1', '004.2-02');
    expect(jobsService.setCustomerIdFill).toHaveBeenNthCalledWith(2, 'job-1', 'n1', null);
  });

  it('refuses a value that is neither text nor null', async () => {
    const { controller, jobsService } = build();
    await expect(controller.setCustomerIdFill('job-1', 'n1', USER, 5 as any)).rejects.toThrow(/value/);
    await expect(controller.setCustomerIdFill('job-1', 'n1', USER, undefined as any)).rejects.toThrow(/value/);
    expect(jobsService.setCustomerIdFill).not.toHaveBeenCalled();
  });
});

describe('JobsController.applyReviewDecision (POST :id/review-decisions)', () => {
  const USER = { userId: 'user-1', displayName: 'User One' } as any;
  const JOB = { id: 'job-1', userId: 'user-1', status: 'diff_ready', writtenLocalIds: [] };
  const RESULT = { decision: 'exclude', applied: 2, entries: [] };
  const build = (job: unknown = JOB) => {
    const jobsService = { getById: jest.fn().mockResolvedValue(job) };
    const reviewDecisions = { applyReviewDecision: jest.fn().mockResolvedValue(RESULT) };
    // reviewDecisions is the last (16th) constructor argument; the optional ones before it are absent.
    const controller = new JobsController(jobsService as any, {} as any, {} as any, {} as any, {} as any, {} as any, 500 * 1024 * 1024,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, reviewDecisions as any);
    return { controller, jobsService, reviewDecisions };
  };

  it.each([
    ['exclude', { localIds: ['a', 'b'] }],
    ['include', { localIds: ['a'] }],
    ['reviewed', { localIds: ['a'] }],
    ['unreviewed', { localIds: ['a'] }],
    ['approve_skip', { localIds: ['a'] }],
    ['unapprove_skip', { localIds: ['a'] }],
    ['undo_create_as_new', { localIds: ['a'] }],
    ['create_as_new', { localIds: ['a'], params: { linkTree: false, relateToExisting: true } }],
    ['customer_link', { items: [{ localId: 'a', code: 'C-1', adoIds: [7] }, { localId: 'b', code: 'C-2', adoIds: [] }] }],
    ['attach_asset', { items: [{ assetId: 'fig1', targetLocalId: 'a' }] }],
    ['asset_not_needed', { assetIds: ['fig1'] }],
    ['asset_undo', { assetIds: ['fig1', 'tbl2'] }],
    ['acknowledge', { kind: 'near_duplicate_conflict', raws: ['r1'] }],
  ])('%s: checks the job is the caller\'s, passes the request on and returns the result', async (decision, fields) => {
    const { controller, jobsService, reviewDecisions } = build();
    const body = { decision, expectedCount: 1, ...fields };

    const result = await controller.applyReviewDecision('job-1', USER, body);

    expect(jobsService.getById).toHaveBeenCalledWith('job-1');
    expect(reviewDecisions.applyReviewDecision).toHaveBeenCalledWith('job-1', body);
    expect(result).toBe(RESULT);
  });

  it('passes on only the fields of the decision, never anything else sent', async () => {
    const { controller, reviewDecisions } = build();

    await controller.applyReviewDecision('job-1', USER, {
      decision: 'customer_link', expectedCount: 1, extra: 'x', localIds: ['z'],
      items: [{ localId: 'a', code: 'C-1', adoIds: [7], note: 'y' }],
    });

    expect(reviewDecisions.applyReviewDecision).toHaveBeenCalledWith('job-1', { decision: 'customer_link', expectedCount: 1, items: [{ localId: 'a', code: 'C-1', adoIds: [7] }] });
  });

  it.each([
    ['a body that is not an object', [1], 'the request must be a JSON object'],
    ['no body', undefined, 'the request must be a JSON object'],
    ['an unknown decision', { decision: 'delete', expectedCount: 1, localIds: ['a'] }, 'decision must be one of'],
    ['a missing expectedCount', { decision: 'exclude', localIds: ['a'] }, 'expectedCount must be a whole number'],
    ['a fractional expectedCount', { decision: 'exclude', expectedCount: 1.5, localIds: ['a'] }, 'expectedCount must be a whole number'],
    ['a negative expectedCount', { decision: 'exclude', expectedCount: -1, localIds: ['a'] }, 'expectedCount must be a whole number'],
    ['a text expectedCount', { decision: 'exclude', expectedCount: '1', localIds: ['a'] }, 'expectedCount must be a whole number'],
    ['missing localIds', { decision: 'exclude', expectedCount: 1 }, 'localIds must be a non-empty list of item ids'],
    ['empty localIds', { decision: 'reviewed', expectedCount: 0, localIds: [] }, 'localIds must be a non-empty list of item ids'],
    ['an empty localId', { decision: 'approve_skip', expectedCount: 1, localIds: [''] }, 'localIds must be a non-empty list of item ids'],
    ['a numeric localId', { decision: 'include', expectedCount: 1, localIds: [3] }, 'localIds must be a non-empty list of item ids'],
    ['create_as_new without params', { decision: 'create_as_new', expectedCount: 1, localIds: ['a'] }, 'params.linkTree and params.relateToExisting must be true or false'],
    ['create_as_new with a non-boolean param', { decision: 'create_as_new', expectedCount: 1, localIds: ['a'], params: { linkTree: 'yes', relateToExisting: false } }, 'params.linkTree and params.relateToExisting must be true or false'],
    ['customer_link without items', { decision: 'customer_link', expectedCount: 0, items: [] }, 'items must be a non-empty list'],
    ['customer_link with an item that is not an object', { decision: 'customer_link', expectedCount: 1, items: ['a'] }, 'each item must name its localId'],
    ['customer_link without a localId', { decision: 'customer_link', expectedCount: 1, items: [{ code: 'C', adoIds: [] }] }, 'each item must name its localId'],
    ['customer_link without a code', { decision: 'customer_link', expectedCount: 1, items: [{ localId: 'a', code: ' ', adoIds: [] }] }, 'code must be the customer code'],
    ['customer_link without adoIds', { decision: 'customer_link', expectedCount: 1, items: [{ localId: 'a', code: 'C' }] }, 'adoIds must be a list of work item ids (empty to link none)'],
    ['customer_link with a bad adoId', { decision: 'customer_link', expectedCount: 1, items: [{ localId: 'a', code: 'C', adoIds: [0] }] }, 'adoIds must be a list of work item ids (empty to link none)'],
    ['customer_link with a fractional adoId', { decision: 'customer_link', expectedCount: 1, items: [{ localId: 'a', code: 'C', adoIds: [1.5] }] }, 'adoIds must be a list of work item ids (empty to link none)'],
    ['attach_asset without items', { decision: 'attach_asset', expectedCount: 1 }, 'items must be a non-empty list'],
    ['attach_asset without an assetId', { decision: 'attach_asset', expectedCount: 1, items: [{ targetLocalId: 'a' }] }, 'each item must name its assetId'],
    ['attach_asset without a target', { decision: 'attach_asset', expectedCount: 1, items: [{ assetId: 'fig1', targetLocalId: '' }] }, 'targetLocalId must be an entry id to attach the asset to'],
    ['asset_not_needed without assetIds', { decision: 'asset_not_needed', expectedCount: 1 }, 'assetIds must be a non-empty list of figure or table ids'],
    ['asset_undo with an empty assetId', { decision: 'asset_undo', expectedCount: 1, assetIds: [''] }, 'assetIds must be a non-empty list of figure or table ids'],
    ['acknowledge without a kind', { decision: 'acknowledge', expectedCount: 1, raws: ['r'] }, 'kind must be a non-empty string'],
    ['acknowledge without raws', { decision: 'acknowledge', expectedCount: 1, kind: 'k' }, 'raws must be a non-empty list of strings'],
    ['acknowledge with a numeric raw', { decision: 'acknowledge', expectedCount: 1, kind: 'k', raws: [1] }, 'raws must be a non-empty list of strings'],
  ])('refuses %s with a 400 before touching the job', async (_label, body, message) => {
    const { controller, jobsService, reviewDecisions } = build();

    const error = await controller.applyReviewDecision('job-1', USER, body).catch((e: Error) => e);

    expect(error).toBeInstanceOf(BadRequestException);
    expect((error as Error).message).toContain(message);
    expect(jobsService.getById).not.toHaveBeenCalled();
    expect(reviewDecisions.applyReviewDecision).not.toHaveBeenCalled();
  });

  it('404s for a job that does not belong to the caller, deciding nothing', async () => {
    const { controller, reviewDecisions } = build({ ...JOB, userId: 'someone-else' });

    await expect(controller.applyReviewDecision('job-1', USER, { decision: 'exclude', expectedCount: 1, localIds: ['a'] })).rejects.toThrow('Job job-1 not found');
    expect(reviewDecisions.applyReviewDecision).not.toHaveBeenCalled();
  });
});

describe('JobsController.readExistingItems (POST :id/existing-items/read)', () => {
  const USER = { userId: 'user-1', displayName: 'User One' } as any;
  const JOB = { id: 'job-1', userId: 'user-1', status: 'diff_ready', writtenLocalIds: [] };
  const RESULT = { items: [], missing: [7] };
  const build = (credential: unknown, job: unknown = JOB) => {
    const jobsService = { getById: jest.fn().mockResolvedValue(job), readExistingItems: jest.fn().mockResolvedValue(RESULT) };
    const resolver = { resolve: jest.fn().mockResolvedValue(credential) };
    const controller = new JobsController(jobsService as any, {} as any, {} as any, resolver as any, {} as any, {} as any, 500 * 1024 * 1024);
    return { controller, jobsService, resolver };
  };

  it('reads with the caller\'s credential and returns the answer', async () => {
    const credential = { orgUrl: 'https://ado.example/org', pat: 'p' };
    const { controller, jobsService, resolver } = build(credential);

    const result = await controller.readExistingItems('job-1', USER, [7, 8]);

    expect(resolver.resolve).toHaveBeenCalledWith('user-1');
    expect(jobsService.readExistingItems).toHaveBeenCalledWith('job-1', [7, 8], credential);
    expect(result).toBe(RESULT);
  });

  it('with no stored credential, reads with the server default (no refusal), as every route does', async () => {
    const { controller, jobsService } = build(undefined);

    await controller.readExistingItems('job-1', USER, [7]);

    expect(jobsService.readExistingItems).toHaveBeenCalledWith('job-1', [7], undefined);
  });

  it('accepts 200 ids', async () => {
    const { controller, jobsService } = build(undefined);
    const ids = Array.from({ length: 200 }, (_, i) => i + 1);

    await controller.readExistingItems('job-1', USER, ids);

    expect(jobsService.readExistingItems).toHaveBeenCalledWith('job-1', ids, undefined);
  });

  it.each([
    ['no adoIds', undefined, 'adoIds must be a non-empty list of work item ids'],
    ['an empty list', [], 'adoIds must be a non-empty list of work item ids'],
    ['a zero id', [0], 'adoIds must be a non-empty list of work item ids'],
    ['a negative id', [-3], 'adoIds must be a non-empty list of work item ids'],
    ['a fractional id', [1.5], 'adoIds must be a non-empty list of work item ids'],
    ['a text id', ['7'], 'adoIds must be a non-empty list of work item ids'],
    ['201 ids', Array.from({ length: 201 }, (_, i) => i + 1), 'at most 200 work items can be read at once'],
  ])('refuses %s with a 400 before touching the job', async (_label, adoIds, message) => {
    const { controller, jobsService, resolver } = build(undefined);

    const error = await controller.readExistingItems('job-1', USER, adoIds).catch((e: Error) => e);

    expect(error).toBeInstanceOf(BadRequestException);
    expect((error as Error).message).toBe(message);
    expect(jobsService.getById).not.toHaveBeenCalled();
    expect(resolver.resolve).not.toHaveBeenCalled();
  });

  it('404s for a job that does not belong to the caller, reading nothing', async () => {
    const { controller, jobsService } = build(undefined, { ...JOB, userId: 'someone-else' });

    await expect(controller.readExistingItems('job-1', USER, [7])).rejects.toThrow('Job job-1 not found');
    expect(jobsService.readExistingItems).not.toHaveBeenCalled();
  });
});
