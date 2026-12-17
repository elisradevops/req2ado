import { describe, it, expect, vi, afterEach } from 'vitest';
import { httpClient } from './httpClient';
import {
  browseSharedFolder,
  browseSubfolder,
  cancelKbIngestBatch,
  createKbIngestBatch,
  deleteIngestedDocument,
  getKbIngestBatch,
  getKbProfile,
  ingestFolderItem,
  ingestFolderUrl,
  ingestUrl,
  listIngestedDocuments,
  listKbIngestBatches,
  resumeKbIngestBatch,
  retryFailedKbIngestBatch,
  switchKbSource,
} from './kb';
import * as kbApiScope from './kb';

vi.mock('./httpClient');

describe('kb api', () => {
  it('ingestUrl POSTs the url, userId, and docType to /kb/ingest-url', async () => {
    const result = {
      documentName: 'spec.docx',
      driveitemId: 'drive-1',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      sizeBytes: 1024,
      chunksStored: 3,
      skippedUnchanged: false,
    };
    (httpClient.post as any).mockResolvedValue({ data: result });

    const response = await ingestUrl('https://share.example/spec.docx', 'Project\\Area1', 'spec');

    expect(httpClient.post).toHaveBeenCalledWith('/kb/ingest-url', {
      url: 'https://share.example/spec.docx',
      userId: 'Project\\Area1',
      docType: 'spec',
    });
    expect(response).toEqual(result);
  });

  it('listIngestedDocuments() GETs /kb/documents with no params', async () => {
    const docs = [{ id: 'doc-1', userId: 'Project\\Area1', driveItemId: 'drive-1', name: 'spec.docx', sizeBytes: 1024, mimeType: null, docType: null, ingestedAt: '2026-07-12T00:00:00Z' }];
    (httpClient.get as any).mockResolvedValue({ data: docs });

    const result = await listIngestedDocuments();

    expect(httpClient.get).toHaveBeenCalledWith('/kb/documents', { params: {} });
    expect(result).toEqual(docs);
  });

  it('listIngestedDocuments() sends no userId: the session already says whose documents these are', async () => {
    (httpClient.get as any).mockResolvedValue({ data: [] });

    await listIngestedDocuments();

    expect(httpClient.get).toHaveBeenCalledWith('/kb/documents', { params: {} });
  });

  it('deleteIngestedDocument(id) sends no userId in the query string', async () => {
    (httpClient.delete as any).mockResolvedValue({ data: { ok: true } });

    await deleteIngestedDocument('doc-1');

    expect(httpClient.delete).toHaveBeenCalledWith('/kb/documents/doc-1');
  });

  it('ingestFolderUrl POSTs the url, userId, and docType to /kb/ingest-folder-url', async () => {
    const result = { files: [{ file: 'a.docx', status: 'ingested', chunksStored: 2, driveitemId: 'd1', mimeType: null, sizeBytes: 100, reason: null }] };
    (httpClient.post as any).mockResolvedValue({ data: result });

    const response = await ingestFolderUrl('https://share.example/folder', 'Project\\Area1', 'spec');

    expect(httpClient.post).toHaveBeenCalledWith('/kb/ingest-folder-url', {
      url: 'https://share.example/folder',
      userId: 'Project\\Area1',
      docType: 'spec',
    });
    expect(response).toEqual(result);
  });
});


describe('the rubric', () => {
  const rubric = { version: 'v1', source: 'kb', builtAt: null, categories: [], removed: [] };

  it('getRubric reads the rubric of the session user', async () => {
    const { httpClient } = await import('./httpClient');
    (httpClient.get as any).mockResolvedValue({ data: rubric });
    const { getRubric } = await import('./kb');
    expect(await getRubric()).toEqual(rubric);
    expect(httpClient.get).toHaveBeenCalledWith('/kb/rubric');
  });

  it('putRubric stores the pins and removals and returns the rubric that results', async () => {
    const { httpClient } = await import('./httpClient');
    (httpClient.put as any).mockResolvedValue({ data: rubric });
    const { putRubric } = await import('./kb');
    const input = { pinned: [{ name: 'Testable', passCondition: 'Pinned' }], removed: ['Essential'] };
    expect(await putRubric(input)).toEqual(rubric);
    expect(httpClient.put).toHaveBeenCalledWith('/kb/rubric', input);
  });

  describe('batch ingest', () => {
    const batch = { id: 'b1', status: 'queued' };

    it('createKbIngestBatch POSTs the files and where they came from to /kb/ingest-batches', async () => {
      (httpClient.post as any).mockResolvedValue({ data: batch });
      const input = {
        driveId: 'drive-1', folderItemId: 'folder-1', folderPath: 'Sub', docType: null,
        items: [{ itemId: 'i1', name: 'a.pdf', relativePath: 'Sub/a.pdf', sizeBytes: 10, retrievalMode: 'retrieve' as const }],
      };

      expect(await createKbIngestBatch(input)).toEqual(batch);
      expect(httpClient.post).toHaveBeenCalledWith('/kb/ingest-batches', input);
    });

    it('listKbIngestBatches asks only for active batches when told to, with the limit', async () => {
      (httpClient.get as any).mockResolvedValue({ data: [batch] });

      expect(await listKbIngestBatches({ active: true, limit: 3 })).toEqual([batch]);
      expect(httpClient.get).toHaveBeenCalledWith('/kb/ingest-batches', { params: { active: 'true', limit: 3 } });
    });

    it('listKbIngestBatches sends no params when none are given', async () => {
      (httpClient.get as any).mockResolvedValue({ data: [] });

      await listKbIngestBatches();

      expect(httpClient.get).toHaveBeenCalledWith('/kb/ingest-batches', { params: {} });
    });

    it('getKbIngestBatch GETs one batch by id', async () => {
      (httpClient.get as any).mockResolvedValue({ data: batch });

      expect(await getKbIngestBatch('b1')).toEqual(batch);
      expect(httpClient.get).toHaveBeenCalledWith('/kb/ingest-batches/b1');
    });

    it.each([
      ['cancel', cancelKbIngestBatch],
      ['retry-failed', retryFailedKbIngestBatch],
      ['resume', resumeKbIngestBatch],
    ])('%s POSTs to the batch\'s own action', async (action, call) => {
      (httpClient.post as any).mockResolvedValue({ data: batch });

      expect(await call('b1')).toEqual(batch);
      expect(httpClient.post).toHaveBeenCalledWith(`/kb/ingest-batches/b1/${action}`);
    });

    it('getKbProfile GETs the grading rubric state', async () => {
      const view = { state: 'ready', docs: [] };
      (httpClient.get as any).mockResolvedValue({ data: view });

      expect(await getKbProfile()).toEqual(view);
      expect(httpClient.get).toHaveBeenCalledWith('/kb/profile');
    });

    it('rebuildProfile POSTs kb/profile/rebuild and answers when the rebuild was asked for (#10)', async () => {
      (httpClient.post as any).mockResolvedValue({ data: { requestedAt: '2026-12-16T10:00:00Z' } });

      expect(await kbApiScope.rebuildProfile()).toEqual({ requestedAt: '2026-12-16T10:00:00Z' });
      expect(httpClient.post).toHaveBeenLastCalledWith('/kb/profile/rebuild');
    });
  });
});

describe('one library per knowledge base', () => {
  it('ingestFolderItem sends the library the file is in', async () => {
    const post = vi.mocked(httpClient.post).mockResolvedValue({ data: { ingestedDocumentId: 'doc-1' } });

    await ingestFolderItem('a.pdf', 'item-1', 'https://dl', 'Sub/a.pdf', 'user-1', 'always_include', 'drive-9');

    expect(post).toHaveBeenCalledWith('/kb/ingest-item', {
      name: 'a.pdf', itemId: 'item-1', downloadUrl: 'https://dl', relativePath: 'Sub/a.pdf', userId: 'user-1', retrievalMode: 'always_include', driveId: 'drive-9',
    });
  });

  it('switchKbSource POSTs the library to keep and returns what was removed and what could not be', async () => {
    const post = vi.mocked(httpClient.post).mockResolvedValue({ data: { removed: 2, failed: [{ id: 'x', name: 'old.pdf' }] } });

    const result = await switchKbSource('drive-9');

    expect(post).toHaveBeenCalledWith('/kb/source/switch', { driveId: 'drive-9' });
    expect(result).toEqual({ removed: 2, failed: [{ id: 'x', name: 'old.pdf' }] });
  });
});

describe('browseSubfolder', () => {
  it('lists a subfolder by drive and item id, and can be cancelled with an abort signal', async () => {
    const get = vi.mocked(httpClient.get).mockResolvedValue({ data: [] });
    const controller = new AbortController();

    await browseSubfolder('drive-1', 'item-1', 'user-1', 'Sub', controller.signal);

    expect(get).toHaveBeenCalledWith('/kb/browse-children', { params: { driveId: 'drive-1', itemId: 'item-1', path: 'Sub' }, signal: controller.signal });
  });

  it('does not put the user id in the URL: the server knows the user from the session', async () => {
    const get = vi.mocked(httpClient.get).mockResolvedValue({ data: [] });

    await browseSubfolder('drive-1', 'item-1', 'Microsoft.IdentityModel.Claims.ClaimsIdentity;0003', 'Sub');

    expect(JSON.stringify(get.mock.calls[0])).not.toContain('Microsoft.IdentityModel');
  });
});

describe('browseSharedFolder', () => {
  it('sends the sharing link in a POST body, never a query string that lands in access logs, and no user id', async () => {
    const get = vi.mocked(httpClient.get).mockClear().mockResolvedValue({ data: [] });
    const post = vi.mocked(httpClient.post).mockClear().mockResolvedValue({ data: [{ id: 'f1' }] });

    const result = await browseSharedFolder('https://share.example/:f:/s/x/TOKEN', 'Microsoft.IdentityModel.Claims.ClaimsIdentity;0003');

    expect(post).toHaveBeenCalledWith('/kb/browse-folder', { url: 'https://share.example/:f:/s/x/TOKEN' });
    expect(get).not.toHaveBeenCalled();
    expect(JSON.stringify(post.mock.calls[0])).not.toContain('Microsoft.IdentityModel');
    expect(result).toEqual([{ id: 'f1' }]);
  });
});

describe('the knowledge base a request goes to', () => {
  afterEach(() => kbApiScope.setKbScope('own'));

  it("sends exactly what it always did for the user's own, and the organisation's scope on every knowledge-base call for the organisation's", async () => {
    const get = vi.mocked(httpClient.get).mockResolvedValue({ data: [] });
    const post = vi.mocked(httpClient.post).mockResolvedValue({ data: {} });
    const del = vi.mocked(httpClient.delete).mockResolvedValue({ data: {} });

    await kbApiScope.listIngestedDocuments();
    await kbApiScope.cancelKbIngestBatch('b1');
    expect(get).toHaveBeenLastCalledWith('/kb/documents', { params: {} });
    expect(post).toHaveBeenLastCalledWith('/kb/ingest-batches/b1/cancel');

    kbApiScope.setKbScope('organisation');
    await kbApiScope.listIngestedDocuments();
    await kbApiScope.deleteIngestedDocument('d1');
    await kbApiScope.cancelKbIngestBatch('b1');
    await kbApiScope.browseSharedFolder('https://contoso.sharepoint.com/x', 'u');
    expect(get).toHaveBeenLastCalledWith('/kb/documents', { params: { scope: 'organisation' } });
    expect(del).toHaveBeenLastCalledWith('/kb/documents/d1', { params: { scope: 'organisation' } });
    expect(post).toHaveBeenCalledWith('/kb/ingest-batches/b1/cancel', undefined, { params: { scope: 'organisation' } });
    // The sharing link and the scope travel in the body: this route takes nothing from the query string.
    expect(post).toHaveBeenLastCalledWith('/kb/browse-folder', { url: 'https://contoso.sharepoint.com/x', scope: 'organisation' });
    await kbApiScope.rebuildProfile();
    expect(post).toHaveBeenLastCalledWith('/kb/profile/rebuild', undefined, { params: { scope: 'organisation' } });
  });

  it("never sends the organisation's scope with the user's own library switch", async () => {
    const post = vi.mocked(httpClient.post).mockResolvedValue({ data: { removed: 0, failed: [] } });
    kbApiScope.setKbScope('organisation');
    await kbApiScope.switchKbSource('drive-1');
    expect(post).toHaveBeenLastCalledWith('/kb/source/switch', { driveId: 'drive-1' });
  });
});
