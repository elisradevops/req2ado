import type { PrismaClient } from '@prisma/client';
import { JobsService, type WriteRunner } from './jobs.service';
import type { McpClient } from './mcp.client';
import type { IngestionHttpClient } from './ingestion-http.client';
import type { IdempotencyService } from '../writeback/idempotency.service';
import type { JobEventsPublisher } from './job-events.publisher';

/** The settings JobsService is built from, by name as the config schema has them. */
export interface JobsServiceSettings {
  REDIS_URL: string;
  CONFIRM_WRITE_CONCURRENCY: number;
  MAX_UPLOAD_SIZE_MB: number;
  CUSTOMER_ID_FIELD_CANDIDATES?: string;
  REQUIREMENT_TYPE_FIELD_CANDIDATES?: string;
  DISCIPLINE_FIELD_CANDIDATES?: string;
}

function list(value: string | undefined): string[] | undefined {
  return value
    ?.split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * One way to build JobsService, for the API (jobs.module.ts) and for the write worker (write.processor.ts), so a Write runs with the same
 * field candidates and limits wherever it runs. An unset candidate list keeps JobsService's own default list (an empty array would turn
 * the field resolution off).
 */
export function buildJobsService(
  deps: {
    prisma: PrismaClient;
    mcpClient: McpClient;
    idempotencyService: IdempotencyService;
    ingestionClient: IngestionHttpClient;
    jobEventsPublisher?: JobEventsPublisher;
    cachedResults?: { forget(jobId: string): Promise<void> };
    writeRunner?: WriteRunner;
  },
  settings: JobsServiceSettings,
): JobsService {
  return new JobsService(
    deps.prisma,
    deps.mcpClient,
    deps.idempotencyService,
    deps.ingestionClient,
    settings.REDIS_URL,
    settings.CONFIRM_WRITE_CONCURRENCY,
    list(settings.CUSTOMER_ID_FIELD_CANDIDATES),
    // The upload cap also bounds the kept source file.
    settings.MAX_UPLOAD_SIZE_MB * 1024 * 1024,
    deps.jobEventsPublisher,
    list(settings.REQUIREMENT_TYPE_FIELD_CANDIDATES),
    // undefined keeps JobsService's own default for seCoverageRefFieldCandidates.
    undefined,
    deps.cachedResults,
    list(settings.DISCIPLINE_FIELD_CANDIDATES),
    deps.writeRunner,
  );
}
