import { ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, type OnApplicationBootstrap, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaClient } from '@prisma/client';
import { createHmac, timingSafeEqual } from 'crypto';
import type { SessionUser } from '../auth/session.service';

/** One person on the Administrators list. */
export interface AdminUserView {
  userId: string;
  displayName: string;
  email: string | null;
  isAdmin: boolean;
  /** Named by REQ2ADO_ADMIN_USER_IDS or REQ2ADO_KB_ADMIN_EMAILS: an administrator the app cannot switch off. */
  setByServer: boolean;
  lastSignInAt: string;
}

export interface AdminStatusView {
  isAdmin: boolean;
  /** No administrator exists yet: a signed-in person with the code from the orchestrator's log may claim the role. */
  claimOpen: boolean;
}

type AppUserRow = { userId: string; displayName: string; email: string | null; isAdmin: boolean; lastSignInAt: Date };

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const CLAIM_LABEL = 'req2ado-admin-claim-v1';

function list(setting: string | undefined, normalise: (value: string) => string): Set<string> {
  return new Set(
    (setting ?? '')
      .split(',')
      .map((value) => normalise(value.trim()))
      .filter((value) => value.length > 0),
  );
}

function normaliseCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z2-7]/g, '');
}

/**
 * Who is an administrator (owner 2026-12-18): picked in the app, never listed in deployment files, so no one's email or id has to be written
 * into the Helm values. An administrator may change the duplicate threshold, read every user's duplicate decisions and change the
 * organisation knowledge base.
 *
 * - Everyone who signs in is recorded (AppUser), so an administrator can pick them in Settings.
 * - While there is no administrator, the orchestrator writes a claim code to its log at start; a signed-in person who enters it becomes the
 *   first administrator. The code is derived from CREDENTIAL_ENC_KEY, so it is the same on every start and needs no storage, and it works
 *   only while no administrator exists.
 * - The last administrator cannot be switched off.
 * - The older lists, REQ2ADO_ADMIN_USER_IDS (ids, exact) and REQ2ADO_KB_ADMIN_EMAILS (emails, any case), still make their people
 *   administrators where a deployment has them; the app shows those as set by the server and cannot change them. Nothing needs them.
 */
@Injectable()
export class AdminService implements OnApplicationBootstrap {
  private readonly logger = new Logger(AdminService.name);

  constructor(
    private readonly prisma: PrismaClient,
    @Optional() private readonly config?: ConfigService,
  ) {}

  private serverIds(): Set<string> {
    return list(this.config?.get<string>('REQ2ADO_ADMIN_USER_IDS'), (v) => v);
  }

  private serverEmails(): Set<string> {
    return list(this.config?.get<string>('REQ2ADO_KB_ADMIN_EMAILS'), (v) => v.toLowerCase());
  }

  private setByServer(person: { userId: string; email?: string | null }): boolean {
    return (
      (!!person.userId && this.serverIds().has(person.userId)) ||
      (!!person.email && this.serverEmails().has(person.email.trim().toLowerCase()))
    );
  }

  private view(row: AppUserRow): AdminUserView {
    const setByServer = this.setByServer(row);
    return {
      userId: row.userId,
      displayName: row.displayName,
      email: row.email,
      isAdmin: setByServer || row.isAdmin,
      setByServer,
      lastSignInAt: row.lastSignInAt.toISOString(),
    };
  }

  async isAdmin(user: Pick<SessionUser, 'userId' | 'email'>): Promise<boolean> {
    if (!user.userId) return false;
    if (this.setByServer(user)) return true;
    const row = await this.prisma.appUser.findUnique({ where: { userId: user.userId } });
    return row?.isAdmin === true;
  }

  async anyAdmin(): Promise<boolean> {
    if (this.serverIds().size > 0 || this.serverEmails().size > 0) return true;
    return (await this.prisma.appUser.count({ where: { isAdmin: true } })) > 0;
  }

  /** The duplicate threshold stays open to everyone until the deployment has an administrator (as before administrators existed). */
  async mayEditThreshold(user: Pick<SessionUser, 'userId' | 'email'>): Promise<boolean> {
    return (await this.anyAdmin()) ? this.isAdmin(user) : true;
  }

  async status(user: Pick<SessionUser, 'userId' | 'email'>): Promise<AdminStatusView> {
    return { isAdmin: await this.isAdmin(user), claimOpen: await this.claimOpen() };
  }

  /** Called at every sign-in: the person appears on the list, with their latest name and email. Never changes the flag. */
  async recordSignIn(user: Pick<SessionUser, 'userId' | 'displayName' | 'email'>): Promise<void> {
    const now = new Date();
    await this.prisma.appUser.upsert({
      where: { userId: user.userId },
      create: { userId: user.userId, displayName: user.displayName, email: user.email ?? null, firstSeenAt: now, lastSignInAt: now },
      update: { displayName: user.displayName, ...(user.email ? { email: user.email } : {}), lastSignInAt: now },
    });
  }

  private async requireAdmin(actor: Pick<SessionUser, 'userId' | 'email'>): Promise<void> {
    // 404, not 403: to anyone else the administrator routes do not exist (the convention of every per-job route).
    if (!(await this.isAdmin(actor))) throw new NotFoundException();
  }

  async list(actor: Pick<SessionUser, 'userId' | 'email'>): Promise<AdminUserView[]> {
    await this.requireAdmin(actor);
    const rows = await this.prisma.appUser.findMany({ orderBy: { displayName: 'asc' } });
    return rows.map((r) => this.view(r));
  }

  async setAdmin(actor: Pick<SessionUser, 'userId' | 'email'>, targetUserId: string, isAdmin: boolean): Promise<AdminUserView> {
    await this.requireAdmin(actor);
    const target = await this.prisma.appUser.findUnique({ where: { userId: targetUserId } });
    if (!target) throw new NotFoundException({ code: 'user_not_found', message: 'This person has not signed in to req2ado yet.' });
    if (this.setByServer(target)) {
      throw new ConflictException({
        code: 'admin_set_by_server',
        message: "This person is an administrator through the server's settings and cannot be changed here.",
      });
    }
    if (target.isAdmin === isAdmin) return this.view(target);
    if (!isAdmin) {
      const serverListed = this.serverIds().size > 0 || this.serverEmails().size > 0;
      if (!serverListed && (await this.prisma.appUser.count({ where: { isAdmin: true } })) <= 1) {
        throw new ConflictException({ code: 'last_admin', message: 'There must always be at least one administrator. Make someone else one first.' });
      }
    }
    const updated = await this.prisma.appUser.update({ where: { userId: targetUserId }, data: { isAdmin } });
    await this.prisma.adminChange.create({ data: { actorUserId: actor.userId, targetUserId, granted: isAdmin, via: 'settings' } });
    this.logger.log(`administrator ${isAdmin ? 'added' : 'removed'} by ${actor.userId}: ${targetUserId}`);
    return this.view(updated);
  }

  /** The claim code, in three groups of four (or null without CREDENTIAL_ENC_KEY). */
  claimCode(): string | null {
    const key = this.config?.get<string>('CREDENTIAL_ENC_KEY');
    if (!key) return null;
    const digest = createHmac('sha256', key).update(CLAIM_LABEL).digest();
    let code = '';
    for (let i = 0; i < 12; i++) code += BASE32[digest[i] % 32];
    return `${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8)}`;
  }

  async claimOpen(): Promise<boolean> {
    return this.claimCode() !== null && !(await this.anyAdmin());
  }

  async claim(user: Pick<SessionUser, 'userId' | 'displayName' | 'email'>, code: string): Promise<void> {
    if (!(await this.claimOpen())) {
      throw new ConflictException({ code: 'claim_closed', message: 'req2ado already has an administrator. Ask them to add you.' });
    }
    const expected = Buffer.from(normaliseCode(this.claimCode()!));
    const given = Buffer.from(normaliseCode(code ?? ''));
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      throw new ForbiddenException({ code: 'claim_code_wrong', message: 'That code is not the one in the orchestrator log.' });
    }
    await this.recordSignIn(user);
    await this.prisma.appUser.update({ where: { userId: user.userId }, data: { isAdmin: true } });
    await this.prisma.adminChange.create({ data: { actorUserId: user.userId, targetUserId: user.userId, granted: true, via: 'claim' } });
    this.logger.log(`first administrator claimed: ${user.userId}`);
  }

  async onApplicationBootstrap(): Promise<void> {
    try {
      if (await this.claimOpen()) {
        this.logger.warn(
          `req2ado has no administrator yet. Sign in, open Profile and connections, and enter this code under Administrators: ${this.claimCode()}`,
        );
      }
    } catch (err) {
      // Best-effort: a database that is not reachable yet must not stop the orchestrator from starting; the code is written at the next start.
      this.logger.warn(`could not check for administrators at start: ${err}`);
    }
  }
}
