import { NotFoundException } from '@nestjs/common';
import { AuthGuard, extractSessionToken } from '../src/modules/auth/auth.guard';
import { AuthController } from '../src/modules/auth/auth.controller';
import { SessionService } from '../src/modules/auth/session.service';
import { originAllowed } from '../src/modules/chat/chat.gateway';
import { AdoController } from '../src/modules/pipeline/ado.controller';

describe('ADO extension auth & tree-context', () => {
  it('extractSessionToken prefers Authorization Bearer over cookie', () => {
    const req = {
      headers: { authorization: 'Bearer sess-123' },
      cookies: { req2ado_session: 'cookie-456' },
    } as any;
    expect(extractSessionToken(req)).toBe('sess-123');
    expect(extractSessionToken({ headers: {}, cookies: { req2ado_session: 'cookie-456' } } as any)).toBe('cookie-456');
  });

  it('AuthGuard authenticates Bearer token and refreshes vaulted ADO bearer token from X-Ado-Access-Token', async () => {
    const sessionService = { validate: jest.fn().mockResolvedValue({ userId: 'u1', displayName: 'Eden' }) } as any;
    const reflector = { getAllAndOverride: jest.fn().mockReturnValue(false) } as any;
    const resolver = { refreshBearerToken: jest.fn().mockResolvedValue(undefined) } as any;
    const guard = new AuthGuard(sessionService, reflector, resolver);
    const request: any = {
      headers: { authorization: 'Bearer sess-abc', 'x-ado-access-token': 'fresh-jwt' },
      cookies: {},
    };
    const ctx = {
      getHandler: () => ({}),
      getClass: () => ({}),
      switchToHttp: () => ({ getRequest: () => request }),
    } as any;

    expect(await guard.canActivate(ctx)).toBe(true);
    expect(request.user).toEqual({ userId: 'u1', displayName: 'Eden' });
    expect(resolver.refreshBearerToken).toHaveBeenCalledWith('u1', 'fresh-jwt');
  });

  it('SessionService WS tickets are single-use', () => {
    const svc = new SessionService({} as any);
    const ticket = svc.createWsTicket({ userId: 'u1', displayName: 'Eden' });
    expect(svc.consumeWsTicket(ticket)).toEqual({ userId: 'u1', displayName: 'Eden' });
    expect(svc.consumeWsTicket(ticket)).toBeNull();
  });

  it('AuthController.adoSso validates bearer token, vaults bearer credential, and returns sessionToken', async () => {
    const adoPatProvider = {
      validateAndIdentify: jest.fn().mockResolvedValue({ identity: 'desc-1', displayName: 'Eden S.', email: 'eden@corp.local' }),
    } as any;
    const sessionService = { create: jest.fn().mockResolvedValue('sess-token-xyz') } as any;
    const vault = { set: jest.fn().mockResolvedValue(undefined) } as any;
    const controller = new AuthController(adoPatProvider, sessionService, vault);

    const res = await controller.adoSso({ adoOrgUrl: 'https://tfs.corp.local/DefaultCollection', accessToken: 'Bearer jwt-1' });
    expect(adoPatProvider.validateAndIdentify).toHaveBeenCalledWith('https://tfs.corp.local/DefaultCollection', 'jwt-1', 'bearer');
    expect(vault.set).toHaveBeenCalledWith(
      'user:desc-1',
      'ado_pat',
      JSON.stringify({ orgUrl: 'https://tfs.corp.local/DefaultCollection', pat: 'jwt-1', authType: 'bearer' }),
    );
    expect(res).toMatchObject({ sessionToken: 'sess-token-xyz', userId: 'desc-1', displayName: 'Eden S.' });
  });

  it('originAllowed accepts comma-separated multi-origin allowlists', () => {
    const allowlist = 'https://tfs.corp.local, https://ado.corp.local:8443';
    expect(originAllowed('https://tfs.corp.local', 'req2ado.corp.local', allowlist)).toBe(true);
    expect(originAllowed('https://ado.corp.local:8443', 'req2ado.corp.local', allowlist)).toBe(true);
    expect(originAllowed('https://evil.example', 'req2ado.corp.local', allowlist)).toBe(false);
  });

  it('AdoController.getWorkItemTreeContext delegates to mcpClient and 404s on null', async () => {
    const sampleCtx = { target: { id: 42 } } as any;
    const mcpClient = {
      getWorkItemTreeContext: jest.fn().mockResolvedValueOnce(sampleCtx).mockResolvedValueOnce(null),
    } as any;
    const resolver = { resolve: jest.fn().mockResolvedValue({ orgUrl: 'https://tfs.local', pat: 'jwt', authType: 'bearer' }) } as any;
    const ctrl = new AdoController(mcpClient, resolver);

    const result = await ctrl.getWorkItemTreeContext({ userId: 'u1', displayName: 'Eden' }, 42, '4', '10');
    expect(result).toBe(sampleCtx);
    expect(mcpClient.getWorkItemTreeContext).toHaveBeenCalledWith(
      42,
      { maxDepth: 4, maxSiblings: 10, maxChildren: undefined, maxLinks: undefined },
      { orgUrl: 'https://tfs.local', pat: 'jwt', authType: 'bearer' },
    );

    await expect(ctrl.getWorkItemTreeContext({ userId: 'u1', displayName: 'Eden' }, 999)).rejects.toBeInstanceOf(NotFoundException);
  });
});
