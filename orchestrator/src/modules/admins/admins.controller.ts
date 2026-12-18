import { BadRequestException, Body, Controller, Get, Post, Put } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';
import { CurrentUser } from '../auth/current-user.decorator';
import type { SessionUser } from '../auth/session.service';
import { AdminService, type AdminStatusView, type AdminUserView } from './admin.service';

const setAdminSchema = z.object({ userId: z.string().min(1), isAdmin: z.boolean() });
const claimSchema = z.object({ code: z.string().min(1).max(64) });

// Administrators picked in the app (AdminService). Thin: the body is checked here, every rule is in the service. Signed-in users only (no
// @Public()); the list and the change answer 404 to anyone who is not an administrator.
@Controller('admins')
export class AdminsController {
  constructor(private readonly admins: AdminService) {}

  @Get('status')
  async status(@CurrentUser() user: SessionUser): Promise<AdminStatusView> {
    return this.admins.status(user);
  }

  @Get('users')
  async users(@CurrentUser() user: SessionUser): Promise<{ users: AdminUserView[] }> {
    return { users: await this.admins.list(user) };
  }

  @Put('users')
  async setAdmin(@CurrentUser() user: SessionUser, @Body() rawBody: unknown): Promise<AdminUserView> {
    const parsed = setAdminSchema.safeParse(rawBody);
    if (!parsed.success) throw new BadRequestException('Invalid request body: userId (text) and isAdmin (true or false) are required');
    return this.admins.setAdmin(user, parsed.data.userId, parsed.data.isAdmin);
  }

  // A tight limit: the code is the only thing between a signed-in person and the first administrator role.
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('claim')
  async claim(@CurrentUser() user: SessionUser, @Body() rawBody: unknown): Promise<{ isAdmin: true }> {
    const parsed = claimSchema.safeParse(rawBody);
    if (!parsed.success) throw new BadRequestException('Invalid request body: code is required');
    await this.admins.claim(user, parsed.data.code);
    return { isAdmin: true };
  }
}
