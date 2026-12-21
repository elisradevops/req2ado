import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AdoCredentialResolver } from '../auth/ado-credential.resolver';
import type { SessionUser } from '../auth/session.service';
import { KbAdminRequiredException, orgKbEnabled, orgKbScope, type KbOwner } from './kb-scope';
import { AdminService } from '../admins/admin.service';

export type KbAccess = 'read' | 'write';

/** What the knowledge-base page needs to know to show the organisation's tab. */
export interface KbScopesView {
  /** The organisation knowledge base is switched on (ORG_KB_ENABLED) and the user's organisation is known. */
  organisationEnabled: boolean;
  /** The user may change it: they are an administrator (AdminService). */
  isAdmin: boolean;
}

/**
 * Which knowledge base a knowledge-base request is about (kb-scope.ts). `scope` is the request's `?scope=`: absent or `own` is the user's
 * own (the user id, exactly what every route passed before); `organisation` is their organisation's, which everyone may read and only its
 * administrators may change.
 */
@Injectable()
export class KbScopeService {
  constructor(
    private readonly credentials: AdoCredentialResolver,
    // @Inject: a `ConfigService | undefined` union emits `Object` as the design type, so Nest would inject nothing and the tab would stay hidden.
    @Optional() @Inject(ConfigService) private readonly config: ConfigService | undefined,
    private readonly admins: AdminService,
  ) {}

  private enabled(): boolean {
    return orgKbEnabled(this.config?.get('ORG_KB_ENABLED'));
  }

  isAdmin(user: SessionUser): Promise<boolean> {
    return this.admins.isAdmin(user);
  }

  private async orgScopeOf(userId: string): Promise<string | null> {
    const credential = await this.credentials.resolve(userId);
    return credential?.orgUrl ? orgKbScope(credential.orgUrl) : null;
  }

  async view(user: SessionUser): Promise<KbScopesView> {
    if (!this.enabled()) return { organisationEnabled: false, isAdmin: false };
    const known = (await this.orgScopeOf(user.userId)) !== null;
    return { organisationEnabled: known, isAdmin: known && (await this.isAdmin(user)) };
  }

  /** The user's organisation knowledge base's scope when it is on and their organisation is known, else null: what their own tab's folder
   * browser marks files with (a file the organisation's holds is read from there, so it is not offered to add again). */
  async organisationOf(user: SessionUser): Promise<string | null> {
    return this.enabled() ? this.orgScopeOf(user.userId) : null;
  }

  /** The user's own knowledge base (their id), or their organisation's for `scope=organisation`: refused when off, unknown or not theirs to change. */
  async owner(user: SessionUser, scope: string | undefined, access: KbAccess): Promise<string | KbOwner> {
    if (scope === undefined || scope === '' || scope === 'own') return user.userId;
    if (scope !== 'organisation') throw new BadRequestException("scope must be 'own' or 'organisation'");
    if (!this.enabled()) throw new NotFoundException({ code: 'org_kb_disabled', message: 'The organisation knowledge base is switched off.' });
    const scopeKey = await this.orgScopeOf(user.userId);
    if (!scopeKey) {
      throw new ConflictException({
        code: 'org_kb_unknown_organisation',
        message: 'req2ado does not know your Azure DevOps organisation yet. Sign in again, then reopen the knowledge base.',
      });
    }
    if (access === 'write' && !(await this.isAdmin(user))) throw new KbAdminRequiredException();
    return { scopeKey, actorId: user.userId };
  }

  /** For the actions only a user's own knowledge base has (library switch, orphan clean-up). */
  ownOnly(scope: string | undefined): void {
    if (scope !== undefined && scope !== '' && scope !== 'own') {
      throw new BadRequestException("This action applies to your own knowledge base only.");
    }
  }
}
