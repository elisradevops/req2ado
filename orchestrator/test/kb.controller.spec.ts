import 'reflect-metadata';
import { HttpException, RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA, ROUTE_ARGS_METADATA } from '@nestjs/common/constants';
import { RouteParamtypes } from '@nestjs/common/enums/route-paramtypes.enum';
import { KbController } from '../src/modules/kb/kb.controller';
import { IngestionHttpError } from '../src/modules/pipeline/ingestion-http.client';
import type { SessionUser } from '../src/modules/auth/session.service';

const TEST_USER: SessionUser = { userId: 'Project\\Area1', displayName: 'Test User' };

describe('KbController', () => {
  it('ingestUrl() 400s when url is missing', async () => {
    const controller = new KbController({} as any);
    await expect(controller.ingestUrl(TEST_USER, undefined, undefined)).rejects.toThrow(/url/i);
  });

  it('ingestUrl() 400s on a bad host without calling the service', async () => {
    const kbService = { ingestUrl: jest.fn() };
    const controller = new KbController(kbService as any);

    await expect(controller.ingestUrl(TEST_USER, 'https://evil.com/x', undefined)).rejects.toThrow();
    expect(kbService.ingestUrl).not.toHaveBeenCalled();
  });

  it('ingestUrl() 400s on a lookalike host without calling the service', async () => {
    const kbService = { ingestUrl: jest.fn() };
    const controller = new KbController(kbService as any);

    await expect(controller.ingestUrl(TEST_USER, 'https://fakeonedrive.com/x', undefined)).rejects.toThrow();
    expect(kbService.ingestUrl).not.toHaveBeenCalled();
  });

  it('ingestUrl() delegates to the service on a valid sharepoint url, using the session userId', async () => {
    const ingestResult = { documentName: 'doc.pdf', driveitemId: 'drive-1', mimeType: null, sizeBytes: 10, chunksStored: 1, skippedUnchanged: false };
    const kbService = { ingestUrl: jest.fn().mockResolvedValue(ingestResult) };
    const controller = new KbController(kbService as any);

    const result = await controller.ingestUrl(TEST_USER, 'https://contoso.sharepoint.com/sites/s/doc.pdf', 'SRD');

    expect(kbService.ingestUrl).toHaveBeenCalledWith('https://contoso.sharepoint.com/sites/s/doc.pdf', TEST_USER.userId, 'SRD', null);
    expect(result).toBe(ingestResult);
  });

  it('ingestUrl() forwards retrievalMode to the service', async () => {
    const ingestResult = { documentName: 'standards.docx', driveitemId: 'drive-2', mimeType: null, sizeBytes: 10, chunksStored: 1, skippedUnchanged: false };
    const kbService = { ingestUrl: jest.fn().mockResolvedValue(ingestResult) };
    const controller = new KbController(kbService as any);

    await controller.ingestUrl(TEST_USER, 'https://contoso.sharepoint.com/sites/s/standards.docx', undefined, 'always_include');

    expect(kbService.ingestUrl).toHaveBeenCalledWith(
      'https://contoso.sharepoint.com/sites/s/standards.docx', TEST_USER.userId, null, 'always_include',
    );
  });

  it('ingestItem() forwards retrievalMode to the service', async () => {
    const ingestResult = { documentName: 'standards.docx', driveitemId: 'drive-3', mimeType: null, sizeBytes: 10, chunksStored: 1, skippedUnchanged: false, ingestedDocumentId: 'doc-1' };
    const kbService = { ingestDriveItem: jest.fn().mockResolvedValue(ingestResult) };
    const controller = new KbController(kbService as any);

    await controller.ingestItem(TEST_USER, 'standards.docx', 'item-1', 'https://download.example/x', undefined, undefined, 'always_include', 'drive-1');

    expect(kbService.ingestDriveItem).toHaveBeenCalledWith({
      userId: TEST_USER.userId, driveId: 'drive-1', itemId: 'item-1', relativePath: 'standards.docx', docType: null, retrievalMode: 'always_include',
    });
  });

  it('ingestUrl() accepts a 1drv.ms short link', async () => {
    const ingestResult = { documentName: 'doc.pdf', driveitemId: 'drive-1', mimeType: null, sizeBytes: 10, chunksStored: 1, skippedUnchanged: false };
    const kbService = { ingestUrl: jest.fn().mockResolvedValue(ingestResult) };
    const controller = new KbController(kbService as any);

    const result = await controller.ingestUrl(TEST_USER, 'https://1drv.ms/w/s!AbCdEf', undefined);

    expect(kbService.ingestUrl).toHaveBeenCalledWith('https://1drv.ms/w/s!AbCdEf', TEST_USER.userId, null, null);
    expect(result).toBe(ingestResult);
  });

  it('ingestUrl() re-maps an IngestionHttpError from the service to an HttpException with the same status', async () => {
    const kbService = { ingestUrl: jest.fn().mockRejectedValue(new IngestionHttpError(404, 'not found')) };
    const controller = new KbController(kbService as any);

    await expect(controller.ingestUrl(TEST_USER, 'https://contoso.sharepoint.com/x', undefined)).rejects.toThrow(HttpException);
    try {
      await controller.ingestUrl(TEST_USER, 'https://contoso.sharepoint.com/x', undefined);
      fail('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(HttpException);
      expect((err as HttpException).getStatus()).toBe(404);
    }
  });

  it('ingestFolderUrl() 400s on a bad host without calling the service', async () => {
    const kbService = { ingestFolderUrl: jest.fn() };
    const controller = new KbController(kbService as any);

    await expect(controller.ingestFolderUrl(TEST_USER, 'https://evil.com/folder', undefined)).rejects.toThrow();
    expect(kbService.ingestFolderUrl).not.toHaveBeenCalled();
  });

  it('ingestFolderUrl() delegates to the service on a valid sharepoint folder url', async () => {
    const folderResult = { files: [{ file: 'a.docx', status: 'ingested', chunksStored: 1, driveitemId: 'drive-a', mimeType: null, sizeBytes: 10, reason: null }] };
    const kbService = { ingestFolderUrl: jest.fn().mockResolvedValue(folderResult) };
    const controller = new KbController(kbService as any);

    const result = await controller.ingestFolderUrl(TEST_USER, 'https://contoso.sharepoint.com/sites/s/folder', 'SRD', undefined);

    expect(kbService.ingestFolderUrl).toHaveBeenCalledWith('https://contoso.sharepoint.com/sites/s/folder', TEST_USER.userId, 'SRD', false);
    expect(result).toBe(folderResult);
  });

  it('ingestFolderUrl() forwards the recursive flag to the service, defaulting to false', async () => {
    const kbService = { ingestFolderUrl: jest.fn().mockResolvedValue({ files: [] }) };
    const controller = new KbController(kbService as any);

    await controller.ingestFolderUrl(TEST_USER, 'https://contoso.sharepoint.com/folder', undefined, true);
    expect(kbService.ingestFolderUrl).toHaveBeenCalledWith('https://contoso.sharepoint.com/folder', TEST_USER.userId, null, true);

    await controller.ingestFolderUrl(TEST_USER, 'https://contoso.sharepoint.com/folder', undefined, undefined);
    expect(kbService.ingestFolderUrl).toHaveBeenCalledWith('https://contoso.sharepoint.com/folder', TEST_USER.userId, null, false);
  });

  it('ingestFolderUrl() re-maps an IngestionHttpError from the service to an HttpException with the same status', async () => {
    const kbService = { ingestFolderUrl: jest.fn().mockRejectedValue(new IngestionHttpError(403, 'forbidden')) };
    const controller = new KbController(kbService as any);

    try {
      await controller.ingestFolderUrl(TEST_USER, 'https://contoso.sharepoint.com/folder', undefined);
      fail('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(HttpException);
      expect((err as HttpException).getStatus()).toBe(403);
    }
  });

  it('re-maps a downstream 401 (SharePoint/Graph token expired) to 424, never a bare 401', async () => {
    // Regression guard for a confirmed real bug (user-reported: "why am I
    // getting logged out when I try to access the Knowledge Base page?"):
    // a real, expected SharePoint-token expiry (~1h TTL) previously reached
    // the frontend as a bare 401 -- indistinguishable from the
    // orchestrator's OWN session guard rejecting the request, which
    // httpClient.ts's global interceptor treats as "log the user out of
    // the whole app." A 401 from THIS controller must always mean "a
    // downstream dependency's token expired," never "your session died" --
    // only the global AuthGuard's own 401 may mean that. Exercised across
    // every route that proxies a real SharePoint/Graph call.
    const routes: [string, any][] = [
      ['ingestUrl', { ingestUrl: jest.fn().mockRejectedValue(new IngestionHttpError(401, 'unauthorized')) }],
      ['ingestFolderUrl', { ingestFolderUrl: jest.fn().mockRejectedValue(new IngestionHttpError(401, 'unauthorized')) }],
      ['browseFolder', { browseFolder: jest.fn().mockRejectedValue(new IngestionHttpError(401, 'unauthorized')) }],
    ];
    for (const [method, kbService] of routes) {
      const controller = new KbController(kbService);
      try {
        if (method === 'ingestUrl') await controller.ingestUrl(TEST_USER, 'https://contoso.sharepoint.com/x', undefined);
        else if (method === 'ingestFolderUrl') await controller.ingestFolderUrl(TEST_USER, 'https://contoso.sharepoint.com/folder', undefined);
        else await controller.browseFolder(TEST_USER, 'https://contoso.sharepoint.com/folder', undefined);
        fail(`expected ${method} to throw`);
      } catch (err) {
        expect(err).toBeInstanceOf(HttpException);
        expect((err as HttpException).getStatus()).toBe(424);
      }
    }
  });

  it('listDocuments() delegates to the service using the session userId, never a client-supplied one', async () => {
    const documents = [{ id: 'doc-1' }];
    const kbService = { listDocuments: jest.fn().mockResolvedValue(documents) };
    const controller = new KbController(kbService as any);

    const result = await controller.listDocuments(TEST_USER);

    expect(kbService.listDocuments).toHaveBeenCalledWith(TEST_USER.userId);
    expect(result).toBe(documents);
  });

  it('sharePointStatus() reports the signed-in user own connection', async () => {
    const status = { status: 'valid', expiresInSeconds: 2820 };
    const kbService = { getSharePointStatus: jest.fn().mockResolvedValue(status) };
    const controller = new KbController(kbService as any);

    const result = await controller.sharePointStatus(TEST_USER);

    expect(kbService.getSharePointStatus).toHaveBeenCalledWith(TEST_USER.userId);
    expect(result).toBe(status);
  });

  it('reconnectSharePoint() 400s when token is missing', async () => {
    const controller = new KbController({} as any);
    await expect(controller.reconnectSharePoint(TEST_USER, undefined)).rejects.toThrow(/token/i);
  });

  it('reconnectSharePoint() delegates to the service with the pasted token and the session userId', async () => {
    const status = { status: 'valid', expiresInSeconds: 3600 };
    const kbService = { reconnectSharePointToken: jest.fn().mockResolvedValue(status) };
    const controller = new KbController(kbService as any);

    const result = await controller.reconnectSharePoint(TEST_USER, 'new-token');

    expect(kbService.reconnectSharePointToken).toHaveBeenCalledWith('new-token', TEST_USER.userId);
    expect(result).toBe(status);
  });
  describe('setRetrievalMode()', () => {
    it('400s on an unknown mode without calling the service', async () => {
      const kbService = { setRetrievalMode: jest.fn() };
      const controller = new KbController(kbService as any);

      await expect(controller.setRetrievalMode('doc-1', TEST_USER, { retrievalMode: 'everything' })).rejects.toThrow(/retrievalMode/);
      expect(kbService.setRetrievalMode).not.toHaveBeenCalled();
    });

    it('404s when the service finds no such document for the session user', async () => {
      const kbService = { setRetrievalMode: jest.fn().mockResolvedValue(null) };
      const controller = new KbController(kbService as any);

      await expect(controller.setRetrievalMode('doc-1', TEST_USER, { retrievalMode: 'always_include' })).rejects.toThrow(/not found/i);
    });

    it('delegates with the session userId', async () => {
      const kbService = { setRetrievalMode: jest.fn().mockResolvedValue({ id: 'doc-1' }) };
      const controller = new KbController(kbService as any);

      expect(await controller.setRetrievalMode('doc-1', TEST_USER, { retrievalMode: 'always_include' })).toEqual({ ok: true });
      expect(kbService.setRetrievalMode).toHaveBeenCalledWith('doc-1', TEST_USER.userId, 'always_include');
    });
  });

  describe('profile()', () => {
    it('returns the profile view for the session user, never one named in the request', async () => {
      const view = { state: 'ready' };
      const kbService = { getProfile: jest.fn().mockResolvedValue(view) };
      const controller = new KbController(kbService as any);

      expect(await controller.profile(TEST_USER)).toBe(view);
      expect(kbService.getProfile).toHaveBeenCalledWith(TEST_USER.userId);
    });
  });
  it('ingestItem() requires the library (driveId) and passes it on', async () => {
    const kbService = { ingestDriveItem: jest.fn().mockResolvedValue({}) };
    const controller = new KbController(kbService as any);

    await expect(controller.ingestItem(TEST_USER, 'a.pdf', 'item-1', 'https://dl', undefined, undefined, undefined, undefined)).rejects.toThrow(/driveId/);
    expect(kbService.ingestDriveItem).not.toHaveBeenCalled();

    await controller.ingestItem(TEST_USER, 'a.pdf', 'item-1', 'https://dl', undefined, undefined, undefined, 'drive-1');
    expect(kbService.ingestDriveItem).toHaveBeenCalledWith({
      userId: TEST_USER.userId, driveId: 'drive-1', itemId: 'item-1', relativePath: 'a.pdf', docType: null, retrievalMode: null,
    });
  });

  it('switchSource() removes the other libraries\' documents for the session user', async () => {
    const kbService = { switchDrive: jest.fn().mockResolvedValue({ removed: 2, failed: [] }) };
    const controller = new KbController(kbService as any);

    await expect(controller.switchSource(TEST_USER, undefined)).rejects.toThrow(/driveId/);
    const result = await controller.switchSource(TEST_USER, 'drive-NEW');

    expect(kbService.switchDrive).toHaveBeenCalledWith(TEST_USER.userId, 'drive-NEW');
    expect(result).toEqual({ removed: 2, failed: [] });
  });

  it('reconcileOrphans() only lists unless dryRun=false is given, for the session user', async () => {
    const kbService = { reconcileOrphans: jest.fn().mockResolvedValue({ dryRun: true, orphans: [], removed: 0, failed: [] }) };
    const controller = new KbController(kbService as any);

    await controller.reconcileOrphans(TEST_USER, undefined);
    await controller.reconcileOrphans(TEST_USER, 'true');
    await controller.reconcileOrphans(TEST_USER, 'false');

    expect(kbService.reconcileOrphans.mock.calls).toEqual([
      [TEST_USER.userId, true],
      [TEST_USER.userId, true],
      [TEST_USER.userId, false],
    ]);
  });

  describe('browseFolder() -- the sharing link travels in a POST body, never a query string', () => {
    it('is routed as POST /kb/browse-folder, so the link never lands in proxy or access logs', () => {
      const handler = KbController.prototype.browseFolder;
      expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe('browse-folder');
      expect(Reflect.getMetadata(METHOD_METADATA, handler)).toBe(RequestMethod.POST);
    });

    it('takes url and path from the body (route params bound with @Body, not @Query)', () => {
      const args = Reflect.getMetadata(ROUTE_ARGS_METADATA, KbController, 'browseFolder') as Record<string, { index: number; data?: string }>;
      const bound = Object.entries(args).map(([key, v]) => ({ type: Number(key.split(':')[0]), index: v.index, data: v.data }));
      const bodyFields = bound.filter((b) => b.type === RouteParamtypes.BODY).map((b) => b.data).sort();
      // scope: which knowledge base (own / organisation), also in the body.
      expect(bodyFields).toEqual(['path', 'scope', 'url']);
      expect(bound.some((b) => b.type === RouteParamtypes.QUERY)).toBe(false);
    });

    it("marks the other knowledge base's files: the organisation's on the user's own tab, the administrator's own on the organisation's", async () => {
      const kbService = { browseFolder: jest.fn().mockResolvedValue([]), browseChildren: jest.fn().mockResolvedValue([]) };
      const scopes = {
        owner: jest.fn(async (_user: unknown, scope?: string) => (scope === 'organisation' ? { scopeKey: 'org:abc', actorId: TEST_USER.userId } : TEST_USER.userId)),
        organisationOf: jest.fn(async () => 'org:abc'),
      };
      const controller = new KbController(kbService as any, scopes as any);
      const url = 'https://contoso.sharepoint.com/:f:/s/x/abc';

      await controller.browseFolder(TEST_USER, url, undefined);
      expect(kbService.browseFolder).toHaveBeenLastCalledWith(url, TEST_USER.userId, '', { kind: 'organisation', scopeKey: 'org:abc' });
      await controller.browseFolder(TEST_USER, url, undefined, 'organisation');
      expect(kbService.browseFolder).toHaveBeenLastCalledWith(url, { scopeKey: 'org:abc', actorId: TEST_USER.userId }, '', { kind: 'own', scopeKey: TEST_USER.userId });
      await controller.browseChildren(TEST_USER, 'drive-1', 'item-1', 'Sub', 'organisation');
      expect(kbService.browseChildren).toHaveBeenLastCalledWith('drive-1', 'item-1', { scopeKey: 'org:abc', actorId: TEST_USER.userId }, 'Sub', {
        kind: 'own',
        scopeKey: TEST_USER.userId,
      });

      // With the organisation knowledge base off, the own tab marks nothing.
      scopes.organisationOf.mockResolvedValue(null as never);
      await controller.browseFolder(TEST_USER, url, undefined);
      expect(kbService.browseFolder).toHaveBeenLastCalledWith(url, TEST_USER.userId, '');
    });

    it('delegates with the session userId, never one the client put in the body', async () => {
      const entries = [{ id: 'f1', name: 'a.docx' }];
      const kbService = { browseFolder: jest.fn().mockResolvedValue(entries) };
      const controller = new KbController(kbService as any);

      const result = await controller.browseFolder(TEST_USER, 'https://contoso.sharepoint.com/:f:/s/x/abc', undefined);

      expect(kbService.browseFolder).toHaveBeenCalledWith('https://contoso.sharepoint.com/:f:/s/x/abc', TEST_USER.userId, '');
      expect(result).toBe(entries);
    });

    it('400s when url is missing, and on a host that is not SharePoint/OneDrive, without calling the service', async () => {
      const kbService = { browseFolder: jest.fn() };
      const controller = new KbController(kbService as any);

      await expect(controller.browseFolder(TEST_USER, undefined, undefined)).rejects.toThrow(/url/i);
      await expect(controller.browseFolder(TEST_USER, 'https://evil.com/x', undefined)).rejects.toThrow(/SharePoint/);
      expect(kbService.browseFolder).not.toHaveBeenCalled();
    });
  });
});

// #10: the KB page's Rebuild button. The organisation's rebuild is an administrator's change of it (scope 'write'), built with their model.
describe('KbController POST kb/profile/rebuild', () => {
  it('is routed as POST profile/rebuild', () => {
    expect(Reflect.getMetadata(PATH_METADATA, KbController.prototype.rebuildProfile)).toBe('profile/rebuild');
    expect(Reflect.getMetadata(METHOD_METADATA, KbController.prototype.rebuildProfile)).toBe(RequestMethod.POST);
  });

  it('rebuilds the knowledge base the scope names, asking for write access (an administrator for the organisation)', async () => {
    const owner = { scopeKey: 'org:abc', actorId: TEST_USER.userId };
    const kbService = { rebuildProfile: jest.fn().mockResolvedValue({ requestedAt: 'now' }) };
    const scopes = { owner: jest.fn().mockResolvedValue(owner) };
    const controller = new KbController(kbService as any, scopes as any);
    await expect(controller.rebuildProfile(TEST_USER, 'organisation')).resolves.toEqual({ requestedAt: 'now' });
    expect(scopes.owner).toHaveBeenCalledWith(TEST_USER, 'organisation', 'write');
    expect(kbService.rebuildProfile).toHaveBeenCalledWith(owner);
  });

  it('refuses a non-administrator on the organisation scope before anything is scheduled', async () => {
    const kbService = { rebuildProfile: jest.fn() };
    const scopes = { owner: jest.fn().mockRejectedValue(new HttpException({ code: 'kb_admin_required' }, 403)) };
    const controller = new KbController(kbService as any, scopes as any);
    await expect(controller.rebuildProfile(TEST_USER, 'organisation')).rejects.toMatchObject({ status: 403 });
    expect(kbService.rebuildProfile).not.toHaveBeenCalled();
  });
});
