import { Controller, Get, Query, Res } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import type { Response } from 'express';
import { AdminService } from '../admins/admin.service';
import { CurrentUser } from '../auth/current-user.decorator';
import type { SessionUser } from '../auth/session.service';
import { listReviewLog, reviewLogCsv } from './review-log';

// The review record as a CSV file. Same access rule as dedup/decisions: your own jobs; administrators see all.
@Controller('review-log')
export class ReviewLogController {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly admins: AdminService,
  ) {}

  @Get()
  async download(@CurrentUser() user: SessionUser, @Query('jobId') jobId: string | undefined, @Res({ passthrough: true }) res: Response): Promise<string> {
    const ownerId = (await this.admins.isAdmin(user)) ? undefined : user.userId;
    const rows = await listReviewLog(this.prisma, { jobId: jobId || undefined, ownerId });
    res.type('text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="review-record.csv"');
    return reviewLogCsv(rows);
  }
}
