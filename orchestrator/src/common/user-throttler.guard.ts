import { Injectable } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';

/**
 * Rate limits count per signed-in user, not per address. Every request reaches the orchestrator through the proxy in front of it (nginx in
 * the same pod or compose network), so by address every user was one bucket: one busy user's tabs could get everyone 429s, and a 429 on a
 * job's event stream ended it. AuthGuard runs first (app.module.ts) and sets request.user; a public route (login) has no user and is counted
 * by client address, which main.ts's `trust proxy` makes the browser's address rather than the proxy's.
 */
@Injectable()
export class UserThrottlerGuard extends ThrottlerGuard {
  protected override async getTracker(req: Record<string, any>): Promise<string> {
    const userId = req.user?.userId;
    if (typeof userId === 'string' && userId) return `user:${userId}`;
    return `ip:${req.ip ?? req.socket?.remoteAddress ?? 'unknown'}`;
  }
}
