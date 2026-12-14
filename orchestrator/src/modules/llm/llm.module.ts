import { Module } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { TokenUsageRecorder } from './token-usage';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { LlmController } from './llm.controller';
import { LlmStatusController } from './llm-status.controller';
import { LlmConnectionController } from './llm-connection.controller';
import { LlmProxyBearerGuard } from './llm-proxy-bearer.guard';
import Redis from 'ioredis';
import { createLimitStore } from './server-limiter';
import { Queue } from 'bullmq';
import { logQueueErrors } from '../../common/queue-errors';
import { OpenWebUiClientFactory, type OpenWebUiGlobalConfig } from './openwebui-client.factory';
import { MODEL_HEALTH_QUEUE, ModelHealthService } from './model-health.service';
import { LlmConfigResolver } from '../auth/llm-config.resolver';
import { AuthModule } from '../auth/auth.module';

@Module({
  imports: [ConfigModule, AuthModule],
  controllers: [LlmController, LlmStatusController, LlmConnectionController],
  providers: [
    LlmProxyBearerGuard,
    {
      // The per-job token ledger the /llm/chat proxy writes to. Same per-module PrismaClient pattern as the other modules.
      provide: TokenUsageRecorder,
      useFactory: () => new TokenUsageRecorder(new PrismaClient()),
    },
    {
      // OpenWebUiClientFactory takes a plain global-config object, not a
      // ConfigService -- see its own doc comment for why (pipeline.
      // processor.ts, which has no DI container, needs to construct it the
      // same way). This useFactory is where that object gets built from
      // this module's real ConfigService, same explicit-factory pattern
      // this codebase already uses for every other config-carrying
      // provider (see e.g. JobsModule's EtaService/BackfillService wiring).
      provide: OpenWebUiClientFactory,
      inject: [ConfigService, LlmConfigResolver],
      useFactory: (config: ConfigService, llmConfigResolver: LlmConfigResolver) => {
        const globalConfig: OpenWebUiGlobalConfig = {
          LLM_BASE_URL: config.get<string>('LLM_BASE_URL')!,
          LLM_CHAT_BASE_URL: config.get<string>('LLM_CHAT_BASE_URL'),
          LLM_SEND_SEED: config.get<string>('LLM_SEND_SEED') === 'true',
          LLM_PROMPT_CACHE: config.get<string>('LLM_PROMPT_CACHE') === 'true',
          LLM_SEND_REASONING_EFFORT: config.get<string>('LLM_SEND_REASONING_EFFORT') === 'true',
          LLM_MODEL_HIDE_PATTERNS: config.get<string>('LLM_MODEL_HIDE_PATTERNS'),
          LLM_MODEL_PRESET_ALLOW: config.get<string>('LLM_MODEL_PRESET_ALLOW'),
          LLM_VISION_TEMPERATURE: config.get<number | undefined>('LLM_VISION_TEMPERATURE'),
          LLM_TRUSTED_LOCAL: config.get<boolean>('LLM_TRUSTED_LOCAL')!,
          EMBED_TRANSPORT: config.get<'ollama' | 'openai'>('EMBED_TRANSPORT')!,
          EMBED_BASE_URL: config.get<string>('EMBED_BASE_URL'),
          EMBED_MODEL: config.get<string>('EMBED_MODEL')!,
          EMBED_REDACT: config.get<boolean>('EMBED_REDACT'),
          EMBED_PATH: config.get<string>('EMBED_PATH')!,
          EMBED_OPENAI_PATH: config.get<string>('EMBED_OPENAI_PATH'),
          EMBED_OPENAI_FALLBACK_ROUTES: config.get<string[]>('EMBED_OPENAI_FALLBACK_ROUTES'),
          EMBED_MAX_INPUTS_PER_REQUEST: config.get<number | undefined>('EMBED_MAX_INPUTS_PER_REQUEST'),
          EMBED_MAX_TOKENS_PER_REQUEST: config.get<number | undefined>('EMBED_MAX_TOKENS_PER_REQUEST'),
          SHOW_PATH: config.get<string>('SHOW_PATH')!,
          FILES_UPLOAD_PATH: config.get<string>('FILES_UPLOAD_PATH')!,
          FILES_STATUS_PATH: config.get<string>('FILES_STATUS_PATH')!,
          LLM_REQUEST_TIMEOUT_MS: config.get<number>('LLM_REQUEST_TIMEOUT_MS')!,
          LLM_SERVER_CONCURRENCY: config.get<number>('LLM_SERVER_CONCURRENCY') ?? 0,
          // The model server's slots and limit, shared with the pipeline worker (server-limiter.ts). Connects on first use.
          LLM_SERVER_LIMIT_STORE: createLimitStore(config.get<string>('REDIS_URL')!),
        };
        return new OpenWebUiClientFactory(globalConfig, llmConfigResolver);
      },
    },
    {
      // Automatic model health: a managed BullMQ queue + worker (the same Redis the pipeline queue uses) probes the
      // catalog's models and a Redis store remembers the verdicts. See model-health.ts.
      provide: ModelHealthService,
      inject: [ConfigService, OpenWebUiClientFactory],
      useFactory: (config: ConfigService, factory: OpenWebUiClientFactory) => {
        const enabled = config.get<boolean>('MODEL_HEALTH_ENABLED') ?? true;
        if (!enabled) {
          // The rollback switch: no connections are opened and the catalog is listed as it always was.
          return new ModelHealthService({
            enabled,
            store: { mget: async () => [], set: async () => 'OK' },
            queue: { add: async () => undefined },
            clients: factory,
          });
        }
        const redisUrl = config.get<string>('REDIS_URL')!;
        const store = new Redis(redisUrl);
        store.on('error', (err) => console.error('ModelHealth Redis error:', err));
        return new ModelHealthService({
          enabled,
          store,
          queue: logQueueErrors(new Queue(MODEL_HEALTH_QUEUE, { connection: { url: redisUrl } as never }), MODEL_HEALTH_QUEUE),
          clients: factory,
          redisUrl,
        });
      },
    },
  ],
  // LlmProxyBearerGuard exported too -- JobsModule reuses this same
  // ingestion-service-to-service bearer guard for its new figure-file
  // upload endpoint (see JobsController) rather than inventing a second
  // bearer-token convention for the same "caller is ingestion" need.
  // OpenWebUiClientFactory exported so other modules (ChatModule,
  // JobsModule, the AI summary) can resolve a
  // per-user client without a circular import back through this module's
  // own controllers.
  exports: [OpenWebUiClientFactory, LlmProxyBearerGuard, ModelHealthService],
})
export class LlmModule {}
