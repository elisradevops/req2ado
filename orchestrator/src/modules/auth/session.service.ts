import { Injectable } from '@nestjs/common';
// Real (non-type) import: Nest's constructor injection reads the reflected
// param type at runtime -- `import type` erases the class reference and
// Nest can't match it to the PrismaClient provider token (see
// HealthController's own comment on this exact issue).
import { PrismaClient } from '@prisma/client';
import { createHash, randomBytes } from 'crypto';
import { SESSION_TTL_MS } from './session.constants';

export interface SessionUser {
  userId: string;
  displayName: string;
  // What ADO also said about the person at sign-in; absent for a session issued before these were kept.
  email?: string;
  accountName?: string;
  adoUserGuid?: string;
}

export interface SessionProfile {
  email?: string;
  accountName?: string;
  adoUserGuid?: string;
}

// Only sha256(token) is ever persisted -- a DB read (or dump/backup leak)
// alone must never be enough to impersonate a session, same reasoning as
// never storing a PAT in plaintext.
function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

const WS_TICKET_TTL_MS = 30_000;
const WS_TICKET_MAX_ENTRIES = 10_000;

@Injectable()
export class SessionService {
  private readonly wsTickets = new Map<string, { user: SessionUser; expiresAt: number }>();

  constructor(private readonly prisma: PrismaClient) {}

  /** Issues a new session for a just-validated ADO identity, returns the raw token to set in the cookie. */
  async create(userId: string, displayName: string, profile: SessionProfile = {}): Promise<string> {
    const token = randomBytes(32).toString('hex');
    await this.prisma.session.create({
      data: {
        tokenHash: hashToken(token),
        userId,
        displayName,
        ...(profile.email ? { email: profile.email } : {}),
        ...(profile.accountName ? { accountName: profile.accountName } : {}),
        ...(profile.adoUserGuid ? { adoUserGuid: profile.adoUserGuid } : {}),
        expiresAt: new Date(Date.now() + SESSION_TTL_MS),
      },
    });
    return token;
  }

  /** Looks up the session for a raw cookie token. Null on unknown or expired -- caller can't distinguish which (no signal to leak). */
  async validate(token: string): Promise<SessionUser | null> {
    const session = await this.prisma.session.findUnique({ where: { tokenHash: hashToken(token) } });
    if (!session || session.expiresAt.getTime() < Date.now()) return null;
    return {
      userId: session.userId,
      displayName: session.displayName,
      ...(session.email ? { email: session.email } : {}),
      ...(session.accountName ? { accountName: session.accountName } : {}),
      ...(session.adoUserGuid ? { adoUserGuid: session.adoUserGuid } : {}),
    };
  }

  /** Revokes a session by its raw token (logout) -- a real DELETE, not a TTL wait; this is the whole reason sessions aren't a JWT. */
  async revoke(token: string): Promise<void> {
    await this.prisma.session.deleteMany({ where: { tokenHash: hashToken(token) } });
  }

  /**
   * Issues a single-use, short-lived (30s) opaque ticket for authenticating a
   * WebSocket handshake when running in ADO Bearer mode (where cookies are not
   * sent cross-origin and long-lived session tokens must not appear in URLs).
   */
  createWsTicket(user: SessionUser): string {
    const now = Date.now();
    if (this.wsTickets.size >= WS_TICKET_MAX_ENTRIES) {
      for (const [k, v] of this.wsTickets) {
        if (v.expiresAt <= now) this.wsTickets.delete(k);
      }
      if (this.wsTickets.size >= WS_TICKET_MAX_ENTRIES) this.wsTickets.clear();
    }
    const ticket = randomBytes(24).toString('hex');
    this.wsTickets.set(ticket, { user, expiresAt: now + WS_TICKET_TTL_MS });
    return ticket;
  }

  /** Validates and immediately consumes a single-use WebSocket ticket. */
  consumeWsTicket(ticket: string): SessionUser | null {
    const entry = this.wsTickets.get(ticket);
    if (!entry) return null;
    this.wsTickets.delete(ticket);
    if (entry.expiresAt <= Date.now()) return null;
    return entry.user;
  }
}
