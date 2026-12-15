import { Body, Controller, Get, NotFoundException, Optional, Param, Post, Query } from '@nestjs/common';
import { CurrentUser } from '../auth/current-user.decorator';
import type { SessionUser } from '../auth/session.service';
import { KbIngestBatchService, type KbIngestBatchView } from './kb-ingest-batch.service';
import { KbScopeService, type KbAccess } from './kb-scope.service';
import type { KbOwner } from './kb-scope';

// Batch ingest of knowledge-base files. Thin on purpose: the session user is the only identity (there is no user id in any
// request), and every rule lives in KbIngestBatchService. Another user's batch answers 404, same as one that does not exist.
@Controller('kb/ingest-batches')
export class KbIngestBatchController {
  constructor(
    private readonly batches: KbIngestBatchService,
    // `?scope=organisation`: the organisation's knowledge base (kb-scope.ts); its administrators add to it and see its batches.
    @Optional() private readonly scopes?: KbScopeService,
  ) {}

  private async owner(user: SessionUser, scope: string | undefined, access: KbAccess): Promise<string | KbOwner> {
    if (this.scopes) return this.scopes.owner(user, scope, access);
    if (scope && scope !== 'own') throw new NotFoundException('The organisation knowledge base is switched off.');
    return user.userId;
  }

  @Post()
  async create(@CurrentUser() user: SessionUser, @Body() body: unknown, @Query('scope') scope?: string): Promise<KbIngestBatchView> {
    return this.batches.create(await this.owner(user, scope, 'write'), body);
  }

  // `active=true` is how the page finds a batch it should re-attach to after a reload.
  @Get()
  async list(
    @CurrentUser() user: SessionUser,
    @Query('active') active?: string,
    @Query('limit') limit?: string,
    @Query('scope') scope?: string,
  ): Promise<KbIngestBatchView[]> {
    const parsed = limit === undefined ? NaN : Number.parseInt(limit, 10);
    return this.batches.list(await this.owner(user, scope, 'read'), { active: active === 'true', limit: Number.isFinite(parsed) ? parsed : undefined });
  }

  @Get(':id')
  async get(@CurrentUser() user: SessionUser, @Param('id') id: string, @Query('scope') scope?: string): Promise<KbIngestBatchView> {
    return this.orNotFound(await this.batches.get(await this.owner(user, scope, 'read'), id), id);
  }

  @Post(':id/cancel')
  async cancel(@CurrentUser() user: SessionUser, @Param('id') id: string, @Query('scope') scope?: string): Promise<KbIngestBatchView> {
    return this.orNotFound(await this.batches.cancel(await this.owner(user, scope, 'write'), id), id);
  }

  @Post(':id/retry-failed')
  async retryFailed(@CurrentUser() user: SessionUser, @Param('id') id: string, @Query('scope') scope?: string): Promise<KbIngestBatchView> {
    return this.orNotFound(await this.batches.retryFailed(await this.owner(user, scope, 'write'), id), id);
  }

  @Post(':id/resume')
  async resume(@CurrentUser() user: SessionUser, @Param('id') id: string, @Query('scope') scope?: string): Promise<KbIngestBatchView> {
    return this.orNotFound(await this.batches.resume(await this.owner(user, scope, 'write'), id), id);
  }

  private orNotFound(view: KbIngestBatchView | null, id: string): KbIngestBatchView {
    if (!view) throw new NotFoundException(`Batch ${id} not found`);
    return view;
  }
}
