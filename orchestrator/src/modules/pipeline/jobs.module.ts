import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { PrismaClient } from '@prisma/client';
import Redis from 'ioredis';
import { SUBSCRIBER_REDIS_OPTIONS } from '../../common/redis-subscriber';
import { FileRulebookService } from './file-rulebook.service';
import { StudyPreviewService } from './study-preview.service';
import { JobsController, RESULT_CACHE_PROBE } from './jobs.controller';
import { JobResultCache, ResultCacheProbe, kbVersionFor, releaseVersion, type ResultCacheStore } from './result-cache';
import { DedupDecisionsController } from './dedup-decisions.controller';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { ReviewActorInterceptor } from './review-actor.interceptor';
import { ReviewLogController } from './review-log.controller';
import { AdoController } from './ado.controller';
import {
  JobEventsController,
  LIVE_PROGRESS_ENABLED,
  REDIS_COMMAND_CLIENT,
  REDIS_SUBSCRIBER_FACTORY,
} from './job-events.controller';
import { JobEventPersistenceService } from './job-event-persistence.service';
import { StaleJobWatchdogService } from './stale-job-watchdog.service';
import { JobRetentionService } from './job-retention.service';
import { EtaService } from './eta.service';
import { CostEstimator, parseModelPrices } from './token-estimate';
import { buildJobsService } from './jobs-service.factory';
import { QueueWriteRunner } from './write-queue';
import { JobsService } from './jobs.service';
import { ReviewDecisionsService } from './review-decisions.service';
import { McpClient } from './mcp.client';
import { WorkItemTypeCatalogService } from './work-item-type-catalog.service';
import { IngestionHttpClient } from './ingestion-http.client';
import { buildFileOverview } from './document-preview';
import { IdempotencyService } from '../writeback/idempotency.service';
import { JobEventsPublisher } from './job-events.publisher';
import { BackfillService } from '../writeback/backfill.service';
import { BackfillController } from '../writeback/backfill.controller';
import { LlmModule } from '../llm/llm.module';
import { OpenWebUiClientFactory } from '../llm/openwebui-client.factory';
import { AuthModule } from '../auth/auth.module';
import { orgKbEnabled, orgScopeResolver } from '../kb/kb-scope';
import { AdoCredentialResolver } from '../auth/ado-credential.resolver';
import { BatchController } from '../batch/batch.controller';
import { BatchService } from '../batch/batch.service';
import { BatchPumpService } from '../batch/batch-pump.service';
import { AdminsModule } from '../admins/admins.module';

/** The provider token of the WriteRunner JobsService hands confirmed Writes to (BE-016). */
export const WRITE_RUNNER = 'WRITE_RUNNER';

/** DI token of the JobResultCache JobsService.delete() uses to remove a deleted job's cached results. */
const JOB_CACHED_RESULTS = 'JOB_CACHED_RESULTS';

@Module({
  imports: [ConfigModule, LlmModule, AuthModule, AdminsModule],
  controllers: [JobsController, AdoController, JobEventsController, BackfillController, BatchController, DedupDecisionsController, ReviewLogController],
  providers: [
    // Every request that can change a review carries who made it (review-log.ts).
    { provide: APP_INTERCEPTOR, useClass: ReviewActorInterceptor },
    { provide: PrismaClient, useValue: new PrismaClient() },
    {
      // The same PRESTUDY_ATTACH_FILE_FOR_TABLES and OCR_LANGUAGES the pipeline worker builds its own copy with (pipeline.processor.ts).
      provide: FileRulebookService,
      inject: [PrismaClient, IngestionHttpClient, OpenWebUiClientFactory, ConfigService],
      useFactory: (prisma: PrismaClient, ingestion: IngestionHttpClient, clients: OpenWebUiClientFactory, config: ConfigService) =>
        new FileRulebookService(prisma, ingestion, clients, {
          attachFileForTables: config.get<boolean>('PRESTUDY_ATTACH_FILE_FOR_TABLES') === true,
          ocrLanguages: config.get<string>('OCR_LANGUAGES'),
        }),
    },
    {
      // The wizard's Study step: the same switch, default model and OCR languages the pipeline worker reads (pipeline.processor.ts).
      provide: StudyPreviewService,
      inject: [IngestionHttpClient, OpenWebUiClientFactory, FileRulebookService, ConfigService],
      useFactory: (ingestion: IngestionHttpClient, clients: OpenWebUiClientFactory, fileRulebooks: FileRulebookService, config: ConfigService) =>
        new StudyPreviewService(ingestion, clients, fileRulebooks, {
          enabled: config.get<boolean>('STUDY_PHASE') === true,
          defaultModel: config.get<string>('LLM_CHAT_MODEL') ?? '',
          ocrLanguages: config.get<string>('OCR_LANGUAGES'),
        }),
    },
    {
      // Same erased-runtime-type / explicit-factory reasoning this module
      // already documents for IdempotencyService et al -- needed here only
      // because requirementTypeFieldCandidates (below) must be threaded
      // through explicitly; McpClient alone would resolve via a bare class
      // provider fine.
      provide: WorkItemTypeCatalogService,
      inject: [McpClient, ConfigService],
      useFactory: (mcpClient: McpClient, config: ConfigService) =>
        new WorkItemTypeCatalogService(
          mcpClient,
          // Same unset-keeps-the-default-list reasoning as JobsService's own
          // REQUIREMENT_TYPE_FIELD_CANDIDATES wiring below -- one config
          // knob, read in two places, so an override applies consistently
          // to both the real write (JobsService) and this read-only
          // reviewer-facing enrichment.
          config
            .get<string>('REQUIREMENT_TYPE_FIELD_CANDIDATES')
            ?.split(',')
            .map((s) => s.trim())
            .filter(Boolean),
          config
            .get<string>('DISCIPLINE_FIELD_CANDIDATES')
            ?.split(',')
            .map((s) => s.trim())
            .filter(Boolean),
        ),
    },
    {
      provide: McpClient,
      inject: [ConfigService],
      useFactory: (config: ConfigService) =>
        new McpClient(
          `${config.get<string>('MCP_URL')}/api/ado`,
          config.get<string>('MCP_BEARER')!,
          config.get<number>('MCP_REQUEST_TIMEOUT_MS'),
        ),
    },
    {
      // IdempotencyService's constructor declares its `prisma` param via
      // `import type { PrismaClient }`, which erases the runtime type at
      // compile time — Nest's constructor-param DI resolution then sees a
      // bare `Function` token instead of `PrismaClient` and fails to
      // resolve it. Every other call site (pipeline-worker.main.ts,
      // pipeline.worker.ts) sidesteps this by manually `new`-ing the
      // service instead of going through Nest DI. This is the first
      // NestJS-module wiring of IdempotencyService, so it needs the same
      // explicit-factory treatment as McpClient/JobsService below rather
      // than a bare class provider. IdempotencyService itself is out of
      // scope for this task and is not modified.
      provide: IdempotencyService,
      inject: [PrismaClient],
      useFactory: (prisma: PrismaClient) => new IdempotencyService(prisma),
    },
    {
      provide: IngestionHttpClient,
      inject: [ConfigService, AdoCredentialResolver],
      useFactory: (config: ConfigService, credentials: AdoCredentialResolver) =>
        new IngestionHttpClient(config.get<string>('INGESTION_BASE_URL')!, config.get<number>('INGESTION_REQUEST_TIMEOUT_MS')!, {
          idleTimeoutMs: config.get<number>('INGESTION_IDLE_TIMEOUT_MS')!,
          maxDurationMs: config.get<number>('LEVEL_MAX_DURATION_MS')!,
        }).useOrgScope(orgScopeResolver(orgKbEnabled(config.get('ORG_KB_ENABLED')), credentials)),
    },
    {
      // The store the worker's result cache and document-overview cache live in; JobsService.delete() clears a job's entries from it.
      provide: JOB_CACHED_RESULTS,
      inject: [ConfigService],
      useFactory: (config: ConfigService) => {
        const redis = new Redis(config.get<string>('REDIS_URL')!);
        // eslint-disable-next-line no-console -- no structured logger in this module yet
        redis.on('error', (err) => console.error('JobCachedResults Redis error:', err));
        return new JobResultCache(redis as unknown as ResultCacheStore, 'forget-only', false);
      },
    },
    {
      // BE-016: where a confirmed Write runs -- the write worker (pipeline-worker.main.ts), through its own queue.
      provide: WRITE_RUNNER,
      inject: [ConfigService],
      useFactory: (config: ConfigService) => new QueueWriteRunner(config.get<string>('REDIS_URL')!),
    },
    {
      provide: JobsService,
      inject: [PrismaClient, McpClient, IdempotencyService, IngestionHttpClient, JobEventsPublisher, ConfigService, JOB_CACHED_RESULTS, WRITE_RUNNER],
      // One builder for the API and the write worker (jobs-service.factory.ts), so a Write uses the same settings wherever it runs.
      useFactory: (
        prisma: PrismaClient,
        mcpClient: McpClient,
        idempotencyService: IdempotencyService,
        ingestionClient: IngestionHttpClient,
        jobEventsPublisher: JobEventsPublisher,
        config: ConfigService,
        cachedResults: JobResultCache,
        writeRunner: QueueWriteRunner,
      ) =>
        buildJobsService(
          { prisma, mcpClient, idempotencyService, ingestionClient, jobEventsPublisher, cachedResults, writeRunner },
          {
            REDIS_URL: config.get<string>('REDIS_URL')!,
            CONFIRM_WRITE_CONCURRENCY: config.get<number>('CONFIRM_WRITE_CONCURRENCY')!,
            MAX_UPLOAD_SIZE_MB: config.get<number>('MAX_UPLOAD_SIZE_MB')!,
            CUSTOMER_ID_FIELD_CANDIDATES: config.get<string>('CUSTOMER_ID_FIELD_CANDIDATES'),
            REQUIREMENT_TYPE_FIELD_CANDIDATES: config.get<string>('REQUIREMENT_TYPE_FIELD_CANDIDATES'),
            DISCIPLINE_FIELD_CANDIDATES: config.get<string>('DISCIPLINE_FIELD_CANDIDATES'),
          },
        ),
    },
    {
      // The Review wizard's decisions over many items (POST :id/review-decisions): the same rules and versioned write as the per-item routes.
      provide: ReviewDecisionsService,
      inject: [PrismaClient, JobsService],
      useFactory: (prisma: PrismaClient, jobsService: JobsService) => new ReviewDecisionsService(prisma, jobsService),
    },
    {
      // The wizard's pre-flight token and cost forecast. An invalid LLM_MODEL_PRICES stops the app at startup rather than silently showing no cost.
      provide: 'COST_ESTIMATOR',
      inject: [ConfigService],
      useFactory: (config: ConfigService) =>
        new CostEstimator(parseModelPrices(config.get<string>('LLM_MODEL_PRICES')), config.get<number>('COST_CONFIRM_TOKENS') ?? 0, config.get<string>('LLM_CHAT_MODEL')),
    },
    {
      provide: 'SUMMARY_MAX_TOKENS',
      inject: [ConfigService],
      useFactory: (config: ConfigService) => config.get<number>('DOCUMENT_OVERVIEW_MAX_TOKENS') ?? 4000,
    },
    {
      // P5: the wizard's "this file was already processed" probe. The same store, code version and on/off switch the worker's result
      // cache is built with (pipeline.processor.ts), so the probe reads exactly the entries the worker would.
      provide: RESULT_CACHE_PROBE,
      inject: [ConfigService, PrismaClient, IngestionHttpClient],
      useFactory: (config: ConfigService, prisma: PrismaClient, ingestionClient: IngestionHttpClient) => {
        const redis = new Redis(config.get<string>('REDIS_URL')!);
        // eslint-disable-next-line no-console -- no structured logger in this module yet
        redis.on('error', (err) => console.error('ResultCacheProbe Redis error:', err));
        const release = releaseVersion();
        const cache = new JobResultCache(
          redis as unknown as ResultCacheStore,
          `${release ?? 'unknown'}+${config.get<string>('RESULT_CACHE_VERSION')}`,
          config.get<boolean>('RESULT_CACHE_ENABLED') === true && release !== null,
        );
        return new ResultCacheProbe(
          cache,
          async (userId) => kbVersionFor(prisma, userId, await ingestionClient.orgScopeOf(userId)),
          (userId) => ingestionClient.cacheScope(userId),
        );
      },
    },
    {
      provide: 'MAX_UPLOAD_SIZE_BYTES',
      inject: [ConfigService],
      useFactory: (config: ConfigService) => config.get<number>('MAX_UPLOAD_SIZE_MB')! * 1024 * 1024,
    },
    {
      // The same OCR_LANGUAGES the pipeline worker parses with (pipeline.processor.ts), for re-reading an item's source wording.
      provide: 'OCR_LANGUAGES',
      inject: [ConfigService],
      useFactory: (config: ConfigService) => config.get<string>('OCR_LANGUAGES') ?? '',
    },
    {
      // Constructed with `import type Redis` erased at runtime the same way
      // IdempotencyService's `prisma` param is (see the comment above) — a
      // concrete `new Redis(...)` instance is provided via useFactory rather
      // than relying on Nest's constructor-param token resolution.
      provide: JobEventsPublisher,
      inject: [ConfigService],
      useFactory: (config: ConfigService) => {
        const redis = new Redis(config.get<string>('REDIS_URL')!);
        // ioredis clients are plain EventEmitters — an 'error' event with
        // zero listeners throws synchronously and crashes the process.
        // eslint-disable-next-line no-console -- no structured logger in this module yet
        redis.on('error', (err) => console.error('JobEventsPublisher Redis error:', err));
        return new JobEventsPublisher(redis as any);
      },
    },
    {
      // Job transparency (B6): whether the SSE stream relays progress frames,
      // sends keepalives and serves the run map. LIVE_PROGRESS ships off.
      provide: LIVE_PROGRESS_ENABLED,
      inject: [ConfigService],
      useFactory: (config: ConfigService) => config.get<boolean>('LIVE_PROGRESS') === true,
    },
    {
      // Each SSE connection needs its own dedicated Redis client: once
      // `.subscribe()` is called on an ioredis connection, that connection
      // can no longer issue any other command, so a shared singleton can't
      // be reused across concurrent SSE clients. This factory constructs a
      // fresh connection per `JobEventsController.streamEvents` call,
      // against the same `REDIS_URL` the BullMQ `Queue` in JobsService uses.
      provide: REDIS_SUBSCRIBER_FACTORY,
      inject: [ConfigService],
      useFactory: (config: ConfigService) => () => new Redis(config.get<string>('REDIS_URL')!, SUBSCRIBER_REDIS_OPTIONS),
    },
    {
      // SWEEP.md section 8a: JobEventsController.streamEvents now subscribes
      // BEFORE running its replay reads (GET :current / LRANGE
      // :narration-log), so those reads can no longer share the
      // per-connection subscriber above once it's subscribed -- an ioredis
      // client in subscriber mode can't issue any other command. This is a
      // single SHARED connection across every open SSE stream in the
      // process (never per-request, unlike REDIS_SUBSCRIBER_FACTORY above),
      // matching the exact two-connection split JobEventPersistenceService
      // already uses below. It only ever issues one GET plus one LRANGE per
      // SSE open, which ioredis happily interleaves across concurrent
      // callers on one connection.
      provide: REDIS_COMMAND_CLIENT,
      inject: [ConfigService],
      useFactory: (config: ConfigService) => {
        const redis = new Redis(config.get<string>('REDIS_URL')!);
        // eslint-disable-next-line no-console -- no structured logger in this module yet
        redis.on('error', (err) => console.error('JobEventsController command-client Redis error:', err));
        return redis;
      },
    },
    {
      // TWO dedicated connections, not one -- the first is psubscribe'd for
      // the lifetime of the process (same "subscribed connections can't
      // issue other commands" constraint as REDIS_SUBSCRIBER_FACTORY above)
      // and can never run KEYS/LRANGE/GET again once that happens; the
      // second stays a plain command connection for
      // backfillMissedEvents()'s own reads (see that service's own doc
      // comment for why the backfill pass exists at all).
      provide: JobEventPersistenceService,
      inject: [ConfigService, PrismaClient],
      useFactory: (config: ConfigService, prisma: PrismaClient) =>
        new JobEventPersistenceService(
          new Redis(config.get<string>('REDIS_URL')!, SUBSCRIBER_REDIS_OPTIONS) as any,
          new Redis(config.get<string>('REDIS_URL')!) as any,
          prisma,
        ),
    },
    {
      // checkIntervalMs/staleThresholdMs are plain numbers with no
      // injectable token of their own -- needs the same explicit-factory
      // treatment as every other numeric-config-carrying provider here.
      provide: StaleJobWatchdogService,
      inject: [PrismaClient, JobsService, ConfigService],
      useFactory: (prisma: PrismaClient, jobsService: JobsService, config: ConfigService) =>
        new StaleJobWatchdogService(
          prisma,
          jobsService,
          config.get<number>('STALE_JOB_CHECK_INTERVAL_MS')!,
          config.get<number>('STALE_JOB_THRESHOLD_MS')!,
        ),
    },
    {
      // checkIntervalMs/maxAgeMs are plain numbers with no injectable token
      // of their own -- same explicit-factory treatment as
      // StaleJobWatchdogService above.
      provide: JobRetentionService,
      inject: [PrismaClient, ConfigService],
      useFactory: (prisma: PrismaClient, config: ConfigService) =>
        new JobRetentionService(
          prisma,
          config.get<number>('JOB_RETENTION_CHECK_INTERVAL_MS')!,
          config.get<number>('JOB_RETENTION_MAX_AGE_MS')!,
          config.get<number>('JOB_FIGURE_RETENTION_MAX_AGE_MS')!,
          config.get<number>('DEDUP_DECISION_LOG_RETENTION_MS')!,
        ),
    },
    {
      // EtaService's constructor params (`prisma: PrismaClient`,
      // `defaultModel: string`) hit the same erased-runtime-type DI issue
      // documented on IdempotencyService above for its `prisma` param --
      // same explicit-factory treatment. defaultModel reuses LLM_CHAT_MODEL,
      // the SAME config key pipeline.processor.ts resolves
      // PipelineWorkerDeps.defaultLlmModel from, so an unspecified/"Default"
      // model estimate resolves to the exact model a real SURVEY run would
      // actually use (DESIGN.md §11.2.3.b/.c).
      provide: EtaService,
      inject: [PrismaClient, ConfigService],
      useFactory: (prisma: PrismaClient, config: ConfigService) => new EtaService(prisma, config.get<string>('LLM_CHAT_MODEL')!),
    },
    {
      // BackfillService's constructor params are declared via `import type`
      // (see backfill.service.ts) -- same erased-runtime-type DI issue this
      // module already documents for IdempotencyService above, so it needs
      // the same explicit-factory treatment rather than a bare class
      // provider.
      provide: BackfillService,
      inject: [McpClient, IngestionHttpClient, IdempotencyService],
      useFactory: (mcpClient: McpClient, ingestionClient: IngestionHttpClient, idempotencyService: IdempotencyService) =>
        new BackfillService(mcpClient, ingestionClient, idempotencyService),
    },
    {
      // NEW-05 batch/folder ingestion. BatchService's constructor params
      // are declared via `import type` (see batch.service.ts) -- same
      // erased-runtime-type DI issue this module already documents for
      // IdempotencyService/BackfillService above, hence the explicit-factory
      // treatment. Reuses the SAME 'MAX_UPLOAD_SIZE_BYTES' token
      // JobsController already relies on -- one config knob, not two.
      provide: BatchService,
      inject: [PrismaClient, JobsService, 'MAX_UPLOAD_SIZE_BYTES', ConfigService, IngestionHttpClient],
      useFactory: (prisma: PrismaClient, jobsService: JobsService, maxUploadSizeBytes: number, config: ConfigService, ingestionClient: IngestionHttpClient) =>
        new BatchService(
          prisma,
          jobsService,
          maxUploadSizeBytes,
          config.get<number>('BATCH_SURVEY_CONCURRENCY')!,
          config.get<number>('BATCH_SUBMIT_STUCK_MS')!,
          // A batch SURVEY file gets the overview the single wizard sends (its structure hint), built the way /jobs/preview builds it:
          // the same skip-vision parse, then buildPreviewOverview.
          (fileBuffer, filename) =>
            buildFileOverview(
              fileBuffer,
              filename,
              (buffer, name, signal) => ingestionClient.ingest(buffer, name, true, 'baseline', undefined, undefined, undefined, undefined, undefined, undefined, signal),
              (...args) => ingestionClient.level(...args),
            ),
        ),
    },
    {
      provide: BatchPumpService,
      inject: [BatchService, ConfigService],
      useFactory: (batchService: BatchService, config: ConfigService) =>
        new BatchPumpService(batchService, config.get<number>('BATCH_PUMP_INTERVAL_MS')!),
    },
    {
      provide: 'MAX_BATCH_FILES',
      inject: [ConfigService],
      useFactory: (config: ConfigService) => config.get<number>('MAX_BATCH_FILES')!,
    },
  ],
})
export class JobsModule {}
