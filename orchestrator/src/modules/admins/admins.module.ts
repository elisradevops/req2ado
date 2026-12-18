import { Module } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { ConfigModule } from '@nestjs/config';
import { AdminsController } from './admins.controller';
import { AdminService } from './admin.service';

// Administrators picked in the app. Imported by every module that asks who is an administrator (auth records sign-ins; settings, the
// duplicate decision log and the organisation knowledge base check the role).
@Module({
  imports: [ConfigModule],
  controllers: [AdminsController],
  providers: [
    // Dedicated PrismaClient instance, the per-module pattern SettingsModule/JobsModule use.
    { provide: PrismaClient, useValue: new PrismaClient() },
    AdminService,
  ],
  exports: [AdminService],
})
export class AdminsModule {}
