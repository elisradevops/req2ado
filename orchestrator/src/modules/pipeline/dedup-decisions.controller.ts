import { BadRequestException, Controller, Get, Optional, Query, Res } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaClient } from '@prisma/client';
import type { Response } from 'express';
import { listDecisions, toCsv, type DecisionQuery } from './dedup-decision-log';
import { CurrentUser } from '../auth/current-user.decorator';
import type { SessionUser } from '../auth/session.service';

const OUTCOMES = ['kept_skipped', 'created_anyway', 'undecided'] as const;
const FORMATS = ['json', 'csv'] as const;

interface DecisionsQuery {
  since?: string;
  until?: string;
  jobId?: string;
  outcome?: string;
  limit?: string;
  format?: string;
}

function parseDate(name: string, value: string | undefined): Date | undefined {
  if (value === undefined || value === '') return undefined;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) throw new BadRequestException(`${name} must be a date, such as 2026-11-01 or 2026-11-01T00:00:00Z`);
  return parsed;
}

// Why items were (or were nearly) skipped as duplicates, kept for DEDUP_DECISION_LOG_RETENTION_MS. The rows hold uploaded text that may never
// have been written to Azure DevOps (rejected or deleted jobs, skipped items), so (SEC-02, 2026-12-18) each user sees the decisions of the
// jobs they own; only the ids in REQ2ADO_ADMIN_USER_IDS see everyone's, for threshold tuning (docs/runbook.md). Fail-closed: with no
// administrators set nobody sees everyone's (unlike the threshold setting, which is open when the list is empty). Thin: the query is
// checked here, the work is in dedup-decision-log.ts.
@Controller('dedup/decisions')
export class DedupDecisionsController {
  constructor(
    private readonly prisma: PrismaClient,
    @Optional() private readonly config?: ConfigService,
  ) {}

  private seesEveryone(userId: string): boolean {
    const admins = (this.config?.get<string>('REQ2ADO_ADMIN_USER_IDS') ?? '')
      .split(',')
      .map((id) => id.trim())
      .filter((id) => id.length > 0);
    return admins.includes(userId);
  }

  @Get()
  async list(@CurrentUser() user: SessionUser, @Query() query: DecisionsQuery, @Res({ passthrough: true }) res: Response): Promise<unknown> {
    const format = query.format ?? 'json';
    if (!(FORMATS as readonly string[]).includes(format)) throw new BadRequestException(`format must be one of ${FORMATS.join(', ')}`);
    if (query.outcome !== undefined && !(OUTCOMES as readonly string[]).includes(query.outcome)) {
      throw new BadRequestException(`outcome must be one of ${OUTCOMES.join(', ')}`);
    }
    let limit: number | undefined;
    if (query.limit !== undefined) {
      limit = Number(query.limit);
      if (!Number.isFinite(limit)) throw new BadRequestException('limit must be a number');
    }
    const decisionQuery: DecisionQuery = {
      since: parseDate('since', query.since),
      until: parseDate('until', query.until),
      jobId: query.jobId || undefined,
      outcome: query.outcome as DecisionQuery['outcome'],
      limit,
    };
    if (!this.seesEveryone(user.userId)) {
      const owned = await this.prisma.job.findMany({ where: { userId: user.userId }, select: { id: true } });
      decisionQuery.jobIds = owned.map((j) => j.id);
    }
    const rows = await listDecisions(this.prisma, decisionQuery);
    if (format === 'csv') {
      res.type('text/csv; charset=utf-8');
      return toCsv(rows as never);
    }
    return rows;
  }
}
