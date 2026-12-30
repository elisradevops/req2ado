import { BadRequestException, Body, Controller, Delete, Get, HttpCode, HttpException, NotFoundException, Optional, Param, Post, Put, Query } from '@nestjs/common';
import { BrowseBeside, BrowseFolderEntry, FolderIngestUrlResult, IngestedDocumentSummary, IngestUrlResult, KbProfileView, KbReconcileResult, KbService } from './kb.service';
import { IngestionHttpError, Rubric, RubricPinInput, SharePointStatus } from '../pipeline/ingestion-http.client';

/** A list of {kind, question} objects: the shape only; ingestion judges the content. */
function isCheckList(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.every(
      (c) =>
        typeof c === 'object' &&
        c !== null &&
        typeof (c as { kind?: unknown }).kind === 'string' &&
        typeof (c as { question?: unknown }).question === 'string',
    )
  );
}
import { CurrentUser } from '../auth/current-user.decorator';
import type { SessionUser } from '../auth/session.service';
import { KbScopeService, type KbAccess, type KbScopesView } from './kb-scope.service';
import type { KbOwner } from './kb-scope';

const ALLOWED_HOSTS = ['sharepoint.com', 'onedrive.com', 'sharepoint.us', 'onedrive.live.com', '1drv.ms'];

// Confirmed real bug (user-reported: "why am I getting logged out when I
// try to access the Knowledge Base page?"): the KB page auto-restores its
// last-browsed SharePoint folder on mount (KnowledgeBase.tsx), and the
// SharePoint access token has a real, expected ~1h TTL -- when it's expired,
// ingestion's Graph proxy call 401s, and this controller used to re-throw
// that AS-IS via `new HttpException(err.message, err.status)`. The
// frontend's global axios interceptor (httpClient.ts) treats ANY 401 from
// the orchestrator as "your session died" and force-logs the user out +
// redirects to /login -- it cannot distinguish "the orchestrator's own
// session guard rejected you" from "the orchestrator authenticated you
// just fine and is reporting that a DOWNSTREAM dependency's token expired."
// Both are real 401s over HTTP; only the orchestrator's own AuthGuard 401
// should ever mean "you're logged out." Remapping a downstream 401 to 424
// (Failed Dependency -- an apt, rarely-used-elsewhere code for "this
// request failed because something it depends on failed") keeps a real,
// distinguishable status the frontend's own KnowledgeBase.tsx error mapping
// (describeIngestError) already renders as "SharePoint token expired," now
// without also nuking the user's real, valid orchestrator session.
function mapIngestionErrorStatus(status: number): number {
  return status === 401 ? 424 : status;
}

@Controller('kb')
export class KbController {
  constructor(
    private readonly kbService: KbService,
    // The organisation knowledge base (`?scope=organisation`, kb-scope.ts); without it every request is about the user's own.
    @Optional() private readonly scopes?: KbScopeService,
  ) {}

  /** The knowledge base a request is about: the user's own (their id, as always) or, for `scope=organisation`, their organisation's. */
  private async owner(user: SessionUser, scope: string | undefined, access: KbAccess): Promise<string | KbOwner> {
    if (this.scopes) return this.scopes.owner(user, scope, access);
    if (scope && scope !== 'own') throw new NotFoundException({ code: 'org_kb_disabled', message: 'The organisation knowledge base is switched off.' });
    return user.userId;
  }

  // The other knowledge base the folder browser marks files of: on the user's own tab their organisation's (when it is on), on the
  // organisation's tab the acting administrator's own. Nothing without the organisation knowledge base.
  private async browseBeside(user: SessionUser, owner: string | KbOwner): Promise<BrowseBeside[]> {
    if (typeof owner !== 'string') return [{ kind: 'own', scopeKey: owner.actorId }];
    const scope = this.scopes ? await this.scopes.organisationOf(user) : null;
    return scope ? [{ kind: 'organisation', scopeKey: scope }] : [];
  }

  // Whether the page offers the organisation's knowledge base, and whether this user may change it.
  @Get('scopes')
  async scopesView(@CurrentUser() user: SessionUser): Promise<KbScopesView> {
    return this.scopes ? this.scopes.view(user) : { organisationEnabled: false, isAdmin: false };
  }

  // The signed-in user's own connection: each user connects SharePoint with their own token (owner finding, 2026-11-26).
  @Get('sharepoint/status')
  async sharePointStatus(@CurrentUser() user: SessionUser): Promise<SharePointStatus> {
    return this.kbService.getSharePointStatus(user.userId);
  }

  @Post('sharepoint/reconnect')
  async reconnectSharePoint(
    @CurrentUser() user: SessionUser,
    @Body('token') token: string | undefined,
  ): Promise<SharePointStatus> {
    if (!token) {
      throw new BadRequestException('token is required');
    }
    return this.kbService.reconnectSharePointToken(token, user.userId);
  }

  @Post('ingest-url')
  async ingestUrl(
    @CurrentUser() user: SessionUser,
    @Body('url') url: string | undefined,
    @Body('docType') docType: string | undefined,
    // "retrieve" (default, omitted also means this) or "always_include" --
    // see KbVectorStore.upsert_chunk's own docstring (ingestion side).
    @Body('retrievalMode') retrievalMode?: string,
    @Query('scope') scope?: string,
  ): Promise<IngestUrlResult> {
    if (!url) {
      throw new BadRequestException('url is required');
    }
    if (!this.isAllowedHost(url)) {
      throw new BadRequestException('url must be a SharePoint/OneDrive URL');
    }
    try {
      return await this.kbService.ingestUrl(url, await this.owner(user, scope, 'write'), docType ?? null, retrievalMode ?? null);
    } catch (err) {
      if (err instanceof IngestionHttpError) {
        throw new HttpException(err.message, mapIngestionErrorStatus(err.status));
      }
      throw err;
    }
  }

  @Post('ingest-folder-url')
  async ingestFolderUrl(
    @CurrentUser() user: SessionUser,
    @Body('url') url: string | undefined,
    @Body('docType') docType: string | undefined,
    @Body('recursive') recursive?: boolean,
    @Query('scope') scope?: string,
  ): Promise<FolderIngestUrlResult> {
    if (!url) {
      throw new BadRequestException('url is required');
    }
    if (!this.isAllowedHost(url)) {
      throw new BadRequestException('url must be a SharePoint/OneDrive URL');
    }
    try {
      return await this.kbService.ingestFolderUrl(url, await this.owner(user, scope, 'write'), docType ?? null, recursive ?? false);
    } catch (err) {
      if (err instanceof IngestionHttpError) {
        throw new HttpException(err.message, mapIngestionErrorStatus(err.status));
      }
      throw err;
    }
  }

  // Previously accepted a caller-supplied `userId` query param -- any
  // authenticated (or, before AuthGuard existed, ANY) caller could read any
  // other user's KB document list just by passing their descriptor.
  // `user.userId` is now always the session's own identity; there's no
  // request shape left that can ask for someone else's list.
  @Get('documents')
  async listDocuments(@CurrentUser() user: SessionUser, @Query('scope') scope?: string): Promise<IngestedDocumentSummary[]> {
    const owner = await this.owner(user, scope, 'read');
    return this.kbService.listDocuments(typeof owner === 'string' ? owner : owner.scopeKey);
  }

  // The rubric the session user's jobs are graded against: the categories derived from their knowledge base (or the built-in ones), each with
  // its pass condition, whether it is pinned, and what was removed. Scoped to the session: no request shape can ask for someone else's.
  // The grading rubric's state for the ingestion report: ready / building / queued, and what each document contributed. Scoped to
  // the session: no request shape can ask for someone else's.
  @Get('profile')
  async profile(@CurrentUser() user: SessionUser, @Query('scope') scope?: string): Promise<KbProfileView> {
    return this.kbService.getProfile(await this.owner(user, scope, 'read'));
  }

  // The KB page's Rebuild (#10): rebuilds the grading rubric now. The organisation's is a change of it (an administrator only, kb-scope.ts),
  // built with that administrator's model connection; a user's own, with theirs.
  @Post('profile/rebuild')
  @HttpCode(202)
  async rebuildProfile(@CurrentUser() user: SessionUser, @Query('scope') scope?: string): Promise<{ requestedAt: string }> {
    return this.kbService.rebuildProfile(await this.owner(user, scope, 'write'));
  }

  @Get('rubric')
  async getRubric(@CurrentUser() user: SessionUser, @Query('scope') scope?: string): Promise<Rubric> {
    return this.kbService.getRubric(await this.owner(user, scope, 'read'));
  }

  // Pins (a category fixed, or one of the user's own) and removals; empty lists return to the derived rubric.
  @Put('rubric')
  async putRubric(
    @CurrentUser() user: SessionUser,
    @Body() body: { pinned?: { name?: unknown; passCondition?: unknown; checks?: unknown; weight?: unknown }[]; removed?: unknown },
    @Query('scope') scope?: string,
  ): Promise<Rubric> {
    const pinned = body?.pinned ?? [];
    const removed = body?.removed ?? [];
    if (
      !Array.isArray(pinned) ||
      !Array.isArray(removed) ||
      pinned.some(
        (p) =>
          typeof p?.name !== 'string' ||
          typeof p?.passCondition !== 'string' ||
          (p.checks !== undefined && !isCheckList(p.checks)) ||
          (p.weight !== undefined && p.weight !== null && (typeof p.weight !== 'number' || !Number.isFinite(p.weight)))
      ) ||
      removed.some((r) => typeof r !== 'string')
    ) {
      throw new BadRequestException(
        'pinned must be a list of {name, passCondition, checks?, weight?} and removed a list of names',
      );
    }
    try {
      return await this.kbService.putRubric(await this.owner(user, scope, 'write'), {
        pinned: pinned.map((p) => ({
          name: p.name as string,
          passCondition: p.passCondition as string,
          // Ingestion checks the content (known kinds and catalog ids, 1-5 checks, weight above 0).
          ...(p.checks !== undefined ? { checks: p.checks as RubricPinInput['checks'] } : {}),
          ...(typeof p.weight === 'number' ? { weight: p.weight } : {}),
        })),
        removed: removed as string[],
      });
    } catch (err) {
      // Ingestion refuses a list that makes no sense (a duplicate, a blank name, too many) with a 400 and the reason.
      if (err instanceof IngestionHttpError && err.status === 400) throw new BadRequestException(err.message);
      throw err;
    }
  }

  // Uses a file the rubric judged not relevant anyway, or takes that back; the rubric is rebuilt. Writes the knowledge base it names.
  @Put('documents/use-anyway')
  async useAnyway(
    @CurrentUser() user: SessionUser,
    @Body() body: { file?: unknown; use?: unknown },
    @Query('scope') scope?: string,
  ): Promise<{ useAnyway: string[]; requestedAt: string }> {
    if (typeof body?.file !== 'string' || !body.file.trim() || typeof body?.use !== 'boolean') {
      throw new BadRequestException('file must be a file name and use a boolean');
    }
    try {
      return await this.kbService.setUseAnyway(await this.owner(user, scope, 'write'), body.file, body.use);
    } catch (err) {
      // Ingestion refuses a file that is not in this knowledge base (404) or a blank one (400).
      if (err instanceof IngestionHttpError && (err.status === 400 || err.status === 404)) throw new BadRequestException(err.message);
      throw err;
    }
  }

  @Delete('documents/:id')
  async deleteDocument(@Param('id') id: string, @CurrentUser() user: SessionUser, @Query('scope') scope?: string): Promise<{ ok: true }> {
    const deleted = await this.kbService.deleteDocument(id, await this.owner(user, scope, 'write'));
    if (!deleted) {
      throw new NotFoundException(`Document ${id} not found`);
    }
    return { ok: true };
  }

  // Switches an ingested file between "retrieve" (similarity-gated) and "always_include" (full text in every SURVEY prompt).
  @Put('documents/:id/retrieval-mode')
  async setRetrievalMode(
    @Param('id') id: string,
    @CurrentUser() user: SessionUser,
    @Body() body: { retrievalMode?: unknown },
    @Query('scope') scope?: string,
  ): Promise<{ ok: true }> {
    const mode = body?.retrievalMode;
    if (mode !== 'retrieve' && mode !== 'always_include') {
      throw new BadRequestException("retrievalMode must be 'retrieve' or 'always_include'");
    }
    const updated = await this.kbService.setRetrievalMode(id, await this.owner(user, scope, 'write'), mode);
    if (!updated) {
      throw new NotFoundException(`Document ${id} not found`);
    }
    return { ok: true };
  }

  // The user agreed to swap libraries: removes the files of any other library (see KbService.switchDrive).
  @Post('source/switch')
  async switchSource(
    @CurrentUser() user: SessionUser,
    @Body('driveId') driveId: string | undefined,
    @Query('scope') scope?: string,
  ): Promise<{ removed: number; failed: { id: string; name: string }[] }> {
    this.scopes?.ownOnly(scope);
    if (!driveId) {
      throw new BadRequestException('driveId is required');
    }
    return this.kbService.switchDrive(user.userId, driveId);
  }

  // Lists, or with dryRun=false removes, KB content the KB page has no record of (see KbService.reconcileOrphans). Lists by default.
  @Post('orphans/reconcile')
  async reconcileOrphans(@CurrentUser() user: SessionUser, @Query('dryRun') dryRun?: string, @Query('scope') scope?: string): Promise<KbReconcileResult> {
    this.scopes?.ownOnly(scope);
    return this.kbService.reconcileOrphans(user.userId, dryRun !== 'false');
  }

  @Post('ingest-item')
  async ingestItem(
    @CurrentUser() user: SessionUser,
    @Body('name') name: string | undefined,
    @Body('itemId') itemId: string | undefined,
    // Still sent by the browser, and ignored: fetching an address the caller chooses would reach internal services.
    @Body('downloadUrl') _downloadUrl: string | undefined,
    @Body('relativePath') relativePath: string | undefined,
    @Body('docType') docType: string | undefined,
    @Body('retrievalMode') retrievalMode?: string,
    @Body('driveId') driveId?: string,
    @Query('scope') scope?: string,
  ): Promise<IngestUrlResult> {
    if (!name || !itemId) {
      throw new BadRequestException('name and itemId are required');
    }
    if (!driveId) {
      throw new BadRequestException('driveId is required');
    }
    try {
      const owner = await this.owner(user, scope, 'write');
      return await this.kbService.ingestDriveItem({
        ...(typeof owner === 'string' ? { userId: owner } : { userId: owner.actorId, scopeKey: owner.scopeKey }),
        driveId,
        itemId,
        relativePath: relativePath ?? name,
        docType: docType ?? null,
        retrievalMode: (retrievalMode ?? null) as 'retrieve' | 'always_include' | null,
      });
    } catch (err) {
      if (err instanceof IngestionHttpError) {
        throw new HttpException(err.message, mapIngestionErrorStatus(err.status));
      }
      throw err;
    }
  }

  // POST, not GET: the sharing link opens the folder (DESIGN.md §11.7.1), and a query string lands in proxy and access logs. The user
  // comes from the session like every other route here; a userId in the body is never read.
  @Post('browse-folder')
  @HttpCode(200)
  async browseFolder(
    @CurrentUser() user: SessionUser,
    @Body('url') url: string | undefined,
    @Body('path') path: string | undefined,
    // In the body like the link itself: this route takes nothing from the query string.
    @Body('scope') scope?: string,
  ): Promise<BrowseFolderEntry[]> {
    if (!url) {
      throw new BadRequestException('url is required');
    }
    if (!this.isAllowedHost(url)) {
      throw new BadRequestException('url must be a SharePoint/OneDrive URL');
    }
    try {
      const owner = await this.owner(user, scope, 'write');
      return await this.kbService.browseFolder(url, owner, path ?? '', ...(await this.browseBeside(user, owner)));
    } catch (err) {
      if (err instanceof IngestionHttpError) {
        throw new HttpException(err.message, mapIngestionErrorStatus(err.status));
      }
      throw err;
    }
  }

  @Get('browse-children')
  async browseChildren(
    @CurrentUser() user: SessionUser,
    @Query('driveId') driveId: string | undefined,
    @Query('itemId') itemId: string | undefined,
    @Query('path') path: string | undefined,
    @Query('scope') scope?: string,
  ): Promise<BrowseFolderEntry[]> {
    if (!driveId || !itemId) {
      throw new BadRequestException('driveId and itemId are required');
    }
    try {
      const owner = await this.owner(user, scope, 'write');
      return await this.kbService.browseChildren(driveId, itemId, owner, path ?? '', ...(await this.browseBeside(user, owner)));
    } catch (err) {
      if (err instanceof IngestionHttpError) {
        throw new HttpException(err.message, mapIngestionErrorStatus(err.status));
      }
      throw err;
    }
  }

  private isAllowedHost(url: string): boolean {
    if (!url.startsWith('http')) {
      return false;
    }
    let host: string;
    try {
      host = new URL(url).hostname;
    } catch {
      return false;
    }
    return ALLOWED_HOSTS.some((allowed) => host === allowed || host.endsWith('.' + allowed));
  }
}
