import { KbController } from '../src/modules/kb/kb.controller';

describe('POST /kb/ingest-item', () => {
  it('has the file looked up by drive and item id, never fetching an address sent by the browser', async () => {
    const kbService = {
      ingestItem: jest.fn().mockResolvedValue({}),
      ingestDriveItem: jest.fn().mockResolvedValue({ ingestedDocumentId: 'd1' }),
    };
    const controller = new KbController(kbService as any);

    await controller.ingestItem({ userId: 'u' } as any, 'a.pdf', 'item-1', 'http://internal-service/secret', 'Sub/a.pdf', undefined, undefined, 'drive-1');

    expect(kbService.ingestItem).not.toHaveBeenCalled();
    expect(kbService.ingestDriveItem).toHaveBeenCalledWith({
      userId: 'u',
      driveId: 'drive-1',
      itemId: 'item-1',
      relativePath: 'Sub/a.pdf',
      docType: null,
      retrievalMode: null,
    });
    expect(JSON.stringify(kbService.ingestDriveItem.mock.calls)).not.toContain('internal-service');
  });
});
