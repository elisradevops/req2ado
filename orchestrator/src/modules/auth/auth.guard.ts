import { CanActivate, type ExecutionContext, Injectable, Optional, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { SessionService, type SessionUser } from './session.service';
import { AdoCredentialResolver } from './ado-credential.resolver';
import { IS_PUBLIC_KEY } from './public.decorator';
import { SESSION_COOKIE_NAME } from './session.constants';

/** Extracts the session token from either `Authorization: Bearer <token>` (ADO iframe) or the httpOnly session cookie (standalone web). */
export function extractSessionToken(request: Request): string | undefined {
  const authHeader = request.headers?.authorization;
  if (typeof authHeader === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    if (match?.[1]?.trim()) return match[1].trim();
  }
  return request.cookies?.[SESSION_COOKIE_NAME] as string | undefined;
}

/**
 * Global guard (registered as APP_GUARD in AppModule) -- a new controller
 * is protected by default; @Public() is the explicit opt-out, not the
 * other way around. Accepts either an in-memory Bearer session token (used by
 * the ADO Server extension iframe where cross-site cookies are unreliable) or
 * the httpOnly session cookie (standalone web).
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly sessionService: SessionService,
    private readonly reflector: Reflector,
    @Optional() private readonly adoCredentialResolver?: AdoCredentialResolver,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [context.getHandler(), context.getClass()]);
    if (isPublic) return true;

    const request = context.switchToHttp().getRequest<Request & { user?: SessionUser }>();
    const token = extractSessionToken(request);
    if (!token) {
      throw new UnauthorizedException('Not signed in');
    }
    const user = await this.sessionService.validate(token);
    if (!user) {
      throw new UnauthorizedException('Session expired or invalid');
    }
    request.user = user;

    // Best-effort refresh of short-lived ADO SSO Bearer tokens when forwarded by the extension.
    const freshAdoToken = request.headers?.['x-ado-access-token'];
    if (typeof freshAdoToken === 'string' && freshAdoToken.trim() && this.adoCredentialResolver) {
      await this.adoCredentialResolver.refreshBearerToken(user.userId, freshAdoToken).catch(() => undefined);
    }

    return true;
  }
}
