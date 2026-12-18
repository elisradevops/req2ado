// SEC-01 (docs/design-v2/remediation, 2026-12-01; fixed 2026-12-18): an item's chat belongs to the job's owner. Another signed-in user
// gets 404 on the chat routes, exactly like every other per-job route (JobsController.ownedJob), and a chat socket for a job that is not
// theirs is closed with 1008 before it joins the room. Before this, a job id was enough to read the history, add turns that ran on the
// owner's model connection and knowledge base, receive the streamed replies and stop the owner's turns.
import { NotFoundException } from '@nestjs/common';
import axios from 'axios';
import { ChatService } from '../src/modules/chat/chat.service';
import { ChatController } from '../src/modules/chat/chat.controller';
import { ChatGateway } from '../src/modules/chat/chat.gateway';

const OWNER = 'user-a';
const OTHER = 'user-b';

function job() {
  return {
    id: 'job-1',
    userId: OWNER,
    status: 'diff_ready',
    areaPath: 'P\\A',
    dryRunDiff: [{ localId: 'n0', type: 'Requirement', title: 'T', description: 'D', action: 'create', excluded: false, childType: null, qualityIssues: [] }],
  };
}

function service(found: unknown = job()) {
  const prisma = {
    job: { findUnique: jest.fn().mockResolvedValue(found) },
    chatMessage: { create: jest.fn().mockResolvedValue({}), findMany: jest.fn().mockResolvedValue([]) },
  };
  const redis = { set: jest.fn().mockResolvedValue(undefined) };
  return { chat: new ChatService(prisma as any, 'http://ingestion:8000', redis as any), prisma, redis };
}

describe('SEC-01: chat routes for a job the caller does not own', () => {
  let post: jest.SpyInstance;
  beforeEach(() => {
    post = jest.spyOn(axios, 'post').mockResolvedValue({ data: {} } as any);
  });
  afterEach(() => post.mockRestore());

  it('sendTurn: 404, nothing stored, ingestion not called', async () => {
    const { chat, prisma } = service();
    await expect(chat.sendTurn('job-1', 'n0', 'hi', undefined, OTHER)).rejects.toThrow(NotFoundException);
    expect(prisma.chatMessage.create).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  it('sendTurn: the owner still starts a turn', async () => {
    const { chat, prisma } = service();
    await chat.sendTurn('job-1', 'n0', 'hi', undefined, OWNER);
    expect(prisma.chatMessage.create).toHaveBeenCalled();
    expect(post).toHaveBeenCalled();
  });

  it('sendTurn: a job with no owner is nobody\'s', async () => {
    const { chat } = service({ ...job(), userId: null });
    await expect(chat.sendTurn('job-1', 'n0', 'hi', undefined, OWNER)).rejects.toThrow(NotFoundException);
  });

  it('getHistory: 404 and no history read', async () => {
    const { chat, prisma } = service();
    await expect(chat.getHistory('job-1', 'n0', OTHER)).rejects.toThrow(NotFoundException);
    expect(prisma.chatMessage.findMany).not.toHaveBeenCalled();
  });

  it('getHistory: a missing job is 404 too', async () => {
    const { chat } = service(null);
    await expect(chat.getHistory('job-1', 'n0', OWNER)).rejects.toThrow(NotFoundException);
  });

  it('getHistory: the owner reads it', async () => {
    const { chat, prisma } = service();
    await expect(chat.getHistory('job-1', 'n0', OWNER)).resolves.toEqual([]);
    expect(prisma.chatMessage.findMany).toHaveBeenCalled();
  });

  it('stopTurn: 404 and no abort key set', async () => {
    const { chat, redis } = service();
    await expect(chat.stopTurn('job-1', 'n0', OTHER)).rejects.toThrow(NotFoundException);
    expect(redis.set).not.toHaveBeenCalled();
  });

  it('stopTurn: the owner stops the turn', async () => {
    const { chat, redis } = service();
    await chat.stopTurn('job-1', 'n0', OWNER);
    expect(redis.set).toHaveBeenCalledWith('chat:abort:job-1:n0', '1', 'EX', 30);
  });

  it('ownsJob answers only for the owner', async () => {
    const { chat } = service();
    await expect(chat.ownsJob('job-1', OWNER)).resolves.toBe(true);
    await expect(chat.ownsJob('job-1', OTHER)).resolves.toBe(false);
    await expect(service(null).chat.ownsJob('job-1', OWNER)).resolves.toBe(false);
  });
});

describe('SEC-01: the controller passes the signed-in user', () => {
  const user = { userId: OTHER, displayName: 'B' } as never;

  it('to sendTurn, getHistory and stopTurn', async () => {
    const chatService = { sendTurn: jest.fn().mockResolvedValue(undefined), getHistory: jest.fn().mockResolvedValue([]), stopTurn: jest.fn().mockResolvedValue(undefined) };
    const gateway = { startTurnTimeout: jest.fn() };
    const controller = new ChatController(chatService as never, gateway as never, {} as never);

    await controller.sendTurn(user, 'job-1', 'n0', { message: 'hi' });
    await controller.getHistory(user, 'job-1', 'n0');
    await controller.stop(user, 'job-1', 'n0');

    expect(chatService.sendTurn).toHaveBeenCalledWith('job-1', 'n0', 'hi', undefined, OTHER);
    expect(chatService.getHistory).toHaveBeenCalledWith('job-1', 'n0', OTHER);
    expect(chatService.stopTurn).toHaveBeenCalledWith('job-1', 'n0', OTHER);
  });

  it('does not arm a turn timeout when the turn was refused', async () => {
    const chatService = { sendTurn: jest.fn().mockRejectedValue(new NotFoundException('Job job-1 not found')) };
    const gateway = { startTurnTimeout: jest.fn() };
    const controller = new ChatController(chatService as never, gateway as never, {} as never);

    await expect(controller.sendTurn(user, 'job-1', 'n0', { message: 'hi' })).rejects.toThrow(NotFoundException);
    expect(gateway.startTurnTimeout).not.toHaveBeenCalled();
  });
});

describe('SEC-01: the chat socket', () => {
  const headers = { cookie: 'req2ado_session=t' };

  function gateway(owns: boolean) {
    const handlers: Record<string, (...args: any[]) => void> = {};
    const subscriber = { psubscribe: jest.fn().mockResolvedValue(undefined), on: jest.fn((event: string, cb: any) => (handlers[event] = cb)) };
    const chatService = { persistAssistantTurn: jest.fn(), ownsJob: jest.fn().mockResolvedValue(owns) };
    const sessions = { validate: jest.fn().mockResolvedValue({ userId: OTHER, displayName: 'B' }) };
    return { gw: new ChatGateway(subscriber as any, chatService as any, sessions as any), handlers, chatService };
  }

  function socket() {
    return { readyState: 1, OPEN: 1, send: jest.fn(), close: jest.fn() };
  }

  it('closes a foreign job\'s socket with 1008 and never relays to it', async () => {
    const { gw, handlers, chatService } = gateway(false);
    const s = socket();
    await gw.handleConnection(s as any, { url: '/chat?jobId=job-1&localId=n0', headers } as any);

    expect(chatService.ownsJob).toHaveBeenCalledWith('job-1', OTHER);
    expect(s.close).toHaveBeenCalledWith(1008, 'Job not found');
    handlers.pmessage('chat:*', 'chat:job-1:n0', JSON.stringify({ type: 'chunk', delta: 'secret' }));
    expect(s.send).not.toHaveBeenCalled();
  });

  it('lets the owner\'s socket join its room', async () => {
    const { gw, handlers } = gateway(true);
    const s = socket();
    await gw.handleConnection(s as any, { url: '/chat?jobId=job-1&localId=n0', headers } as any);

    expect(s.close).not.toHaveBeenCalled();
    handlers.pmessage('chat:*', 'chat:job-1:n0', JSON.stringify({ type: 'chunk', delta: 'Hi' }));
    expect(s.send).toHaveBeenCalled();
  });
});
