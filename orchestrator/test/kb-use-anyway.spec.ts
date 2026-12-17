// "Use it anyway" (owner finding 2026-12-15): a knowledge-base file judged not relevant can be used by the rubric all the same.
jest.mock('bullmq');

import { BadRequestException } from '@nestjs/common';
import { KbController } from '../src/modules/kb/kb.controller';
import { KbService } from '../src/modules/kb/kb.service';
import { IngestionHttpClient, IngestionHttpError } from '../src/modules/pipeline/ingestion-http.client';
import type { SessionUser } from '../src/modules/auth/session.service';

const USER: SessionUser = { userId: 'user-1', displayName: 'Test' };

describe('Use a knowledge-base file anyway', () => {
  it('the ingestion client sends the choice for the scope key', async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ useAnyway: ['Deck.pptx'] }) });
    const result = await new IngestionHttpClient('http://ingestion.internal').putRelevanceOverride('user-1', 'Deck.pptx', true);
    expect(result).toEqual({ useAnyway: ['Deck.pptx'] });
    const [url, options] = (global.fetch as jest.Mock).mock.calls[0];
    expect(url).toBe('http://ingestion.internal/kb/relevance-override');
    expect(JSON.parse(options.body)).toEqual({ user_id: 'user-1', file: 'Deck.pptx', use: true });
  });

  it('the service stores the choice, queues a rebuild and says from when a rubric reflects it', async () => {
    const ingestion = { putRelevanceOverride: jest.fn().mockResolvedValue({ useAnyway: ['Deck.pptx'] }) };
    const scheduler = { schedule: jest.fn().mockResolvedValue(undefined) };
    const service = new KbService({} as any, ingestion as any, {} as any, scheduler);
    const before = Date.now();
    const result = await service.setUseAnyway('user-1', 'Deck.pptx', true);
    expect(ingestion.putRelevanceOverride).toHaveBeenCalledWith('user-1', 'Deck.pptx', true);
    expect(scheduler.schedule).toHaveBeenCalledWith('user-1');
    expect(result.useAnyway).toEqual(['Deck.pptx']);
    expect(Date.parse(result.requestedAt)).toBeGreaterThanOrEqual(before - 1000);
  });

  it('the controller acts for the session user and refuses a malformed body or a file ingestion does not know', async () => {
    const kbService = { setUseAnyway: jest.fn().mockResolvedValue({ useAnyway: [], requestedAt: 'now' }) };
    const controller = new KbController(kbService as any);
    await controller.useAnyway(USER, { file: 'Deck.pptx', use: false });
    expect(kbService.setUseAnyway).toHaveBeenCalledWith('user-1', 'Deck.pptx', false);
    await expect(controller.useAnyway(USER, { file: ' ', use: true })).rejects.toThrow(BadRequestException);
    await expect(controller.useAnyway(USER, { file: 'Deck.pptx', use: 'yes' })).rejects.toThrow(BadRequestException);
    kbService.setUseAnyway.mockRejectedValueOnce(new IngestionHttpError(404, 'No such file in this knowledge base'));
    await expect(controller.useAnyway(USER, { file: 'Gone.pptx', use: true })).rejects.toThrow(BadRequestException);
  });
});
