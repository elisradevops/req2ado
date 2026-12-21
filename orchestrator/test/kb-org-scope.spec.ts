import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { AdminService } from '../src/modules/admins/admin.service';
import { KbAdminRequiredException, orgKbScope, orgScopeResolver, ownerOf } from '../src/modules/kb/kb-scope';
import { KbScopeService } from '../src/modules/kb/kb-scope.service';
import { KbService } from '../src/modules/kb/kb.service';
import { KbProfileScheduler, profileJobId } from '../src/modules/kb/kb-profile.scheduler';
import { KbIngestBatchService } from '../src/modules/kb/kb-ingest-batch.service';
import { KbIngestRunner } from '../src/modules/kb/kb-ingest-runner';
import { kbVersionFor } from '../src/modules/pipeline/result-cache';
import { IngestionHttpClient } from '../src/modules/pipeline/ingestion-http.client';
import { makeKbIngestPrismaFake } from './helpers/kbIngestPrismaFake';

// The organisation knowledge base beside each user's own (owner decisions 2026-12-15): keyed by the ADO organisation, read by everyone,
// changed only by administrators listed by email; stored under the organisation's scope, worked with the acting administrator's token
// and model connection.

const ORG_URL = 'https://dev.azure.com/Contoso/';
const ORG = orgKbScope(ORG_URL);
const ADMIN = { userId: 'admin-1', displayName: 'Admin', email: 'Admin@Contoso.com' };
const MEMBER = { userId: 'member-1', displayName: 'Member', email: 'member@contoso.com' };

// Nobody picked in the app: only the deployment's lists count (an empty database).
const noPicked = { appUser: { findUnique: jest.fn(async () => null), count: jest.fn(async () => 0) } };
const adminsOf = (cfg: unknown, prisma: unknown = noPicked) => new AdminService(prisma as never, cfg as never);

function config(values: Record<string, unknown>) {
  return { get: (key: string) => values[key] } as never;
}
const credentials = (orgUrl: string | null) => ({ resolve: jest.fn(async () => (orgUrl ? { orgUrl, pat: 'p' } : undefined)) });

describe('the organisation scope', () => {
  it('is one per ADO organisation, whatever the case or trailing slash of its URL', () => {
    expect(ORG).toMatch(/^org:[0-9a-f]{16}$/);
    expect(orgKbScope(' https://dev.azure.com/contoso ')).toBe(ORG);
    expect(orgKbScope('https://dev.azure.com/fabrikam')).not.toBe(ORG);
  });

  it('a user id alone is that user own knowledge base', () => {
    expect(ownerOf('u1')).toEqual({ scopeKey: 'u1', actorId: 'u1' });
    expect(ownerOf({ scopeKey: ORG, actorId: 'u1' })).toEqual({ scopeKey: ORG, actorId: 'u1' });
  });

  it('is resolved from the signed-in organisation only when switched on, and never for an organisation scope itself', async () => {
    expect(await orgScopeResolver(false, credentials(ORG_URL))('u1')).toBeNull();
    expect(await orgScopeResolver(true, credentials(null))('u1')).toBeNull();
    expect(await orgScopeResolver(true, credentials(ORG_URL))('u1')).toBe(ORG);
    expect(await orgScopeResolver(true, credentials(ORG_URL))(ORG)).toBeNull();
  });
});

describe('KbScopeService', () => {
  const service = (values: Record<string, unknown>, orgUrl: string | null = ORG_URL) =>
    new KbScopeService(credentials(orgUrl) as never, config(values), adminsOf(config(values)));
  const on = { ORG_KB_ENABLED: true, REQ2ADO_KB_ADMIN_EMAILS: 'admin@contoso.com' };

  it("is the user's own knowledge base without a scope, exactly as before", async () => {
    expect(await service({}).owner(MEMBER, undefined, 'write')).toBe('member-1');
    expect(await service({}).owner(MEMBER, 'own', 'write')).toBe('member-1');
  });

  it('lets everyone read the organisation knowledge base and only administrators change it', async () => {
    expect(await service(on).owner(MEMBER, 'organisation', 'read')).toEqual({ scopeKey: ORG, actorId: 'member-1' });
    await expect(service(on).owner(MEMBER, 'organisation', 'write')).rejects.toBeInstanceOf(KbAdminRequiredException);
    await expect(service(on).owner(MEMBER, 'organisation', 'write')).rejects.toBeInstanceOf(ForbiddenException);
    expect(await service(on).owner(ADMIN, 'organisation', 'write')).toEqual({ scopeKey: ORG, actorId: 'admin-1' });
  });

  it('lets someone picked as administrator in the app change it (owner 2026-12-18)', async () => {
    const picked = { appUser: { findUnique: jest.fn(async ({ where }: any) => (where.userId === 'member-1' ? { isAdmin: true } : null)), count: jest.fn(async () => 1) } };
    const scopes = new KbScopeService(credentials(ORG_URL) as never, config({ ORG_KB_ENABLED: true }), adminsOf(config({ ORG_KB_ENABLED: true }), picked));
    expect(await scopes.owner(MEMBER, 'organisation', 'write')).toEqual({ scopeKey: ORG, actorId: 'member-1' });
    expect(await scopes.view(MEMBER)).toEqual({ organisationEnabled: true, isAdmin: true });
  });

  it('refuses every change with no administrators listed (fail-closed)', async () => {
    await expect(service({ ORG_KB_ENABLED: true }).owner(ADMIN, 'organisation', 'write')).rejects.toBeInstanceOf(KbAdminRequiredException);
  });

  it('answers 404 when switched off, 409 when the organisation is unknown, 400 for a scope that does not exist', async () => {
    await expect(service({}).owner(ADMIN, 'organisation', 'read')).rejects.toBeInstanceOf(NotFoundException);
    await expect(service(on, null).owner(ADMIN, 'organisation', 'read')).rejects.toBeInstanceOf(ConflictException);
    await expect(service(on).owner(ADMIN, 'everyone', 'read')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('tells the page whether to offer the organisation tab and whether the user may change it', async () => {
    expect(await service(on).view(ADMIN)).toEqual({ organisationEnabled: true, isAdmin: true });
    expect(await service(on).view(MEMBER)).toEqual({ organisationEnabled: true, isAdmin: false });
    expect(await service({}).view(ADMIN)).toEqual({ organisationEnabled: false, isAdmin: false });
    expect(await service(on, null).view(ADMIN)).toEqual({ organisationEnabled: false, isAdmin: false });
  });
});

describe("the user's own folder browser beside the organisation knowledge base", () => {
  const on = { ORG_KB_ENABLED: true, REQ2ADO_KB_ADMIN_EMAILS: 'admin@contoso.com' };

  it("names the user's organisation scope only when it is on and known", async () => {
    expect(await new KbScopeService(credentials(ORG_URL) as never, config(on), adminsOf(config(on))).organisationOf(MEMBER)).toBe(ORG);
    expect(await new KbScopeService(credentials(ORG_URL) as never, config({}), adminsOf(config({}))).organisationOf(MEMBER)).toBeNull();
    expect(await new KbScopeService(credentials(null) as never, config(on), adminsOf(config(on))).organisationOf(MEMBER)).toBeNull();
  });

  it("marks each file the organisation's knowledge base holds, by its SharePoint identity", async () => {
    const children = [
      { id: 'item-1', name: 'std.pdf', isFolder: false },
      { id: 'item-2', name: 'mine.pdf', isFolder: false },
      { id: 'folder-1', name: 'Sub', isFolder: true },
    ];
    const ingestion = { browseFolder: jest.fn(async () => children), browseChildren: jest.fn(async () => children) };
    const rows: Record<string, { id: string; driveItemId: string; chunkCount: number; retrievalMode: null }[]> = {
      'member-1': [{ id: 'd2', driveItemId: 'item-2', chunkCount: 3, retrievalMode: null }],
      [ORG]: [{ id: 'o1', driveItemId: 'item-1', chunkCount: 38, retrievalMode: null }],
    };
    const prisma = { ingestedDocument: { findMany: jest.fn(async ({ where }: { where: { scopeKey: string } }) => rows[where.scopeKey] ?? []) } };
    const vault = { get: jest.fn(async () => JSON.stringify({ token: 'member-token' })) };
    const service = new KbService(prisma as never, ingestion as never, vault as never);

    const beside = { kind: 'organisation' as const, scopeKey: ORG };
    const listed = await service.browseFolder('https://contoso.sharepoint.com/f', 'member-1', '', beside);
    expect(listed.map((e) => [e.id, e.alreadyIngested, e.inOrganisation, e.inOwn])).toEqual([
      ['item-1', false, true, false],
      ['item-2', true, false, false],
      ['folder-1', false, false, false],
    ]);
    const below = await service.browseChildren('drive-1', 'folder-1', 'member-1', 'Sub', beside);
    expect(below.find((e) => e.id === 'item-1')?.inOrganisation).toBe(true);
    // Without the organisation (switched off), nothing is marked.
    expect((await service.browseFolder('https://contoso.sharepoint.com/f', 'member-1', '')).every((e) => !e.inOrganisation && !e.inOwn)).toBe(true);

    // On the organisation's tab: the acting administrator's own files are marked, so they know the organisation's copy will replace theirs.
    const onOrganisation = await service.browseFolder('https://contoso.sharepoint.com/f', { scopeKey: ORG, actorId: 'member-1' }, '', {
      kind: 'own',
      scopeKey: 'member-1',
    });
    expect(onOrganisation.map((e) => [e.id, e.alreadyIngested, e.inOrganisation, e.inOwn])).toEqual([
      ['item-1', true, false, false],
      ['item-2', false, false, true],
      ['folder-1', false, false, false],
    ]);
  });
});

describe('KbService with the organisation knowledge base', () => {
  const owner = { scopeKey: ORG, actorId: 'admin-1' };
  const result = { documentName: 'std.docx', driveitemId: 'item-1', mimeType: null, sizeBytes: 10, chunksStored: 2, chunksInStore: 2, skippedUnchanged: false };
  const vault = { get: jest.fn(async () => JSON.stringify({ token: 'admin-token' })) };

  it("stores under the organisation's scope, with the administrator's token, recorded as theirs", async () => {
    const ingestion = { ingestUrl: jest.fn(async () => result) };
    const prisma = { ingestedDocument: { upsert: jest.fn(async () => ({ id: 'd1' })) } };
    const scheduler = { schedule: jest.fn(async () => undefined) };
    const service = new KbService(prisma as never, ingestion as never, vault as never, scheduler);
    await service.ingestUrl('https://contoso.sharepoint.com/x', owner, null);
    expect(ingestion.ingestUrl).toHaveBeenCalledWith('https://contoso.sharepoint.com/x', 'admin-1', null, 'admin-token', null, ORG);
    expect(prisma.ingestedDocument.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { scopeKey_driveItemId: { scopeKey: ORG, driveItemId: 'item-1' } },
        create: expect.objectContaining({ userId: 'admin-1', scopeKey: ORG }),
      }),
    );
    expect(scheduler.schedule).toHaveBeenCalledWith(owner);
  });

  it("removes only the organisation's own rows, from the organisation's store", async () => {
    const row = { id: 'd1', userId: 'admin-1', scopeKey: ORG, name: 'std.docx', driveItemId: 'item-1' };
    const ingestion = { deleteDocument: jest.fn(async () => undefined) };
    const prisma = { ingestedDocument: { findUnique: jest.fn(async () => row), delete: jest.fn(async () => row) } };
    const service = new KbService(prisma as never, ingestion as never, vault as never);
    expect(await service.deleteDocument('d1', 'admin-1')).toBeNull(); // the administrator's own knowledge base does not hold it
    expect(await service.deleteDocument('d1', { scopeKey: ORG, actorId: 'other-admin' })).not.toBeNull();
    expect(ingestion.deleteDocument).toHaveBeenCalledWith(ORG, 'std.docx', 'item-1');
  });

  it("a user's own list never shows the files they added to the organisation's", async () => {
    const prisma = { ingestedDocument: { findMany: jest.fn(async () => []) } };
    const service = new KbService(prisma as never, {} as never, vault as never);
    await service.listDocuments('admin-1');
    await service.listDocuments(ORG);
    expect(prisma.ingestedDocument.findMany.mock.calls.map((call) => (call as unknown as [{ where: unknown }])[0].where)).toEqual([
      { scopeKey: 'admin-1' },
      { scopeKey: ORG },
    ]);
  });

  it("reads the organisation's own rubric and profile under its scope", async () => {
    const ingestion = { getRubric: jest.fn(async () => ({})), getKbProfile: jest.fn(async () => null) };
    const service = new KbService({} as never, ingestion as never, vault as never);
    await service.getRubric(owner);
    await service.getProfile(owner);
    expect(ingestion.getRubric).toHaveBeenCalledWith(ORG);
    expect(ingestion.getKbProfile).toHaveBeenCalledWith(ORG);
  });
});

describe("the organisation's batches", () => {
  it("are stored under the organisation's scope, started by the administrator, and listed only there", async () => {
    const prisma = makeKbIngestPrismaFake();
    const batches = new KbIngestBatchService(prisma as never);
    const body = { driveId: 'drive-1', folderItemId: null, folderPath: '', docType: null, items: [{ itemId: 'i1', name: 'a.docx', relativePath: 'a.docx', sizeBytes: 1, retrievalMode: 'retrieve' }] };
    const view = await batches.create({ scopeKey: ORG, actorId: 'admin-1' }, body);
    expect(prisma.batches()[0]).toMatchObject({ userId: 'admin-1', scopeKey: ORG });
    expect(await batches.list('admin-1', {})).toEqual([]);
    expect((await batches.list({ scopeKey: ORG, actorId: 'admin-2' }, {})).map((b) => b.id)).toEqual([view.id]);
    expect(await batches.get('admin-1', view.id)).toBeNull();
  });

  it("are ingested into the organisation's scope and build its profile with the starter's model", async () => {
    const prisma = makeKbIngestPrismaFake({
      batches: [{ id: 'b1', userId: 'admin-1', scopeKey: ORG, driveId: 'drive-1', folderPath: '', status: 'queued' }],
      items: [{ id: 'i1', batchId: 'b1', ordinal: 0, driveId: 'drive-1', itemId: 'x', name: 'x.pdf', relativePath: 'x.pdf', sizeBytes: 1, retrievalMode: 'retrieve', state: 'queued' }],
    });
    const kb = { ingestDriveItem: jest.fn(async () => ({ documentName: 'x.pdf', driveitemId: 'x', mimeType: null, sizeBytes: 1, chunksStored: 1, chunksInStore: 1, skippedUnchanged: false, ingestedDocumentId: 'd1' })) };
    const scheduler = { schedule: jest.fn(async () => undefined) };
    const runner = new KbIngestRunner(prisma as never, kb as never, scheduler, { itemTimeoutMs: 1000, maxAttempts: 3, backoffMs: [1, 1, 1] });
    while (await runner.pumpOnce()) {
      // one file per pump, then the batch's end (its profile build)
    }
    expect(kb.ingestDriveItem).toHaveBeenCalledWith(expect.objectContaining({ userId: 'admin-1', scopeKey: ORG }));
    expect(scheduler.schedule).toHaveBeenCalledWith({ scopeKey: ORG, actorId: 'admin-1' });
  });
});

describe("the organisation's profile build", () => {
  it('is queued under the organisation and built with the model connection of the administrator who changed it', async () => {
    const add = jest.fn(async () => undefined);
    const ingestion = { buildKbProfile: jest.fn(async () => null) };
    const resolver = { resolve: jest.fn(async (userId: string) => ({ chatModel: `model-of-${userId}` })) };
    const scheduler = new KbProfileScheduler({ queue: { add }, ingestion: ingestion as never, resolver, profileModel: '' });
    await scheduler.schedule({ scopeKey: ORG, actorId: 'admin-1' });
    expect(add).toHaveBeenCalledWith('build', { userId: ORG, actorId: 'admin-1' }, expect.objectContaining({ jobId: profileJobId(ORG) }));
    await scheduler.run({ userId: ORG, actorId: 'admin-1' });
    expect(resolver.resolve).toHaveBeenCalledWith('admin-1');
    expect(ingestion.buildKbProfile).toHaveBeenCalledWith('admin-1', 'model-of-admin-1', ORG);
  });

  it('is never built without an administrator', async () => {
    const ingestion = { buildKbProfile: jest.fn(async () => null) };
    const scheduler = new KbProfileScheduler({ queue: { add: jest.fn() }, ingestion: ingestion as never, resolver: { resolve: jest.fn() }, profileModel: 'm' });
    await scheduler.run({ userId: ORG });
    expect(ingestion.buildKbProfile).not.toHaveBeenCalled();
  });
});

describe('the result cache with the organisation knowledge base', () => {
  const prisma = (rows: { scopeKey: string; id: string; ingestedAt: Date }[]) =>
    ({ ingestedDocument: { findMany: jest.fn(async (args: { where: { scopeKey: string } }) => rows.filter((r) => r.scopeKey === args.where.scopeKey)) } }) as never;
  const at = new Date('2026-12-15T00:00:00Z');

  it("changes when the organisation's knowledge base changes, and is the same as before without one", async () => {
    const own = { scopeKey: 'u1', id: 'd1', ingestedAt: at };
    const base = await kbVersionFor(prisma([own]), 'u1');
    expect(base).not.toContain('org');
    const withOrg = await kbVersionFor(prisma([own, { scopeKey: ORG, id: 'o1', ingestedAt: at }]), 'u1', ORG);
    const orgChanged = await kbVersionFor(prisma([own, { scopeKey: ORG, id: 'o2', ingestedAt: at }]), 'u1', ORG);
    expect(withOrg).not.toBe(base);
    expect(orgChanged).not.toBe(withOrg);
  });

  it("does not count the files a user added to the organisation's as their own", async () => {
    const rows = [{ scopeKey: ORG, id: 'o1', ingestedAt: at }];
    expect(await kbVersionFor(prisma(rows), 'u1')).toBe('no-kb');
  });
});

describe('the ingestion client', () => {
  const fetchMock = jest.fn();
  beforeEach(() => {
    fetchMock.mockReset().mockResolvedValue({ ok: true, json: async () => ({ ingestion: 'v', profile: 'p' }), headers: { get: () => null } });
    global.fetch = fetchMock as never;
  });

  it("sends the user's organisation with the calls that read a knowledge base or rubric", async () => {
    const client = new IngestionHttpClient('http://ingestion').useOrgScope(async (userId) => (userId === 'u1' ? ORG : null));
    await client.cacheScope('u1');
    await client.getRubric('u1');
    for (const [, options] of fetchMock.mock.calls) expect(options.headers['X-Req2Ado-Kb-Org-Scope']).toBe(ORG);
  });

  it('sends none without a resolver, for a user with no organisation, or when it cannot be read', async () => {
    await new IngestionHttpClient('http://ingestion').cacheScope('u1');
    await new IngestionHttpClient('http://ingestion').useOrgScope(async () => null).cacheScope('u1');
    await new IngestionHttpClient('http://ingestion').useOrgScope(async () => { throw new Error('vault down'); }).cacheScope('u1');
    for (const [, options] of fetchMock.mock.calls) expect(options.headers['X-Req2Ado-Kb-Org-Scope']).toBeUndefined();
  });
});

// Built by Nest, as the published image does (the cases above construct the service by hand, which skips the injection that broke): the
// `ConfigService | undefined` parameter emitted `Object` as its design type, so it was injected as undefined and the tab stayed hidden.
describe('KbScopeService, built by Nest', () => {
  it('receives the ConfigService, so ORG_KB_ENABLED switches the organisation tab on', async () => {
    const { Test } = await import('@nestjs/testing');
    const { ConfigModule } = await import('@nestjs/config');
    const { AdoCredentialResolver } = await import('../src/modules/auth/ado-credential.resolver');
    const module = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ ignoreEnvFile: true, load: [() => ({ ORG_KB_ENABLED: 'true' })] })],
      providers: [
        KbScopeService,
        { provide: AdoCredentialResolver, useValue: credentials(ORG_URL) },
        { provide: AdminService, useValue: { isAdmin: jest.fn(async () => false) } },
      ],
    }).compile();
    expect(await module.get(KbScopeService).view(MEMBER)).toEqual({ organisationEnabled: true, isAdmin: false });
  });
});
