import type { SandboxedJob } from 'bullmq';
import { PrismaClient } from '@prisma/client';
import Redis from 'ioredis';
import { configSchema } from '../../config/config.schema';
import { IngestionHttpClient } from './ingestion-http.client';
import { IdempotencyService } from '../writeback/idempotency.service';
import { JobEventsPublisher } from './job-events.publisher';
import { McpClient } from './mcp.client';
import { CredentialVaultService } from '../auth/credential-vault.service';
import { AdoCredentialResolver } from '../auth/ado-credential.resolver';
import { orgScopeResolver } from '../kb/kb-scope';
import { buildJobsService } from './jobs-service.factory';
import { recoverInterruptedWrite } from './write-recovery';
import type { WriteRequest, WriteResult } from './jobs.service';

/**
 * The write worker's sandboxed processor (BE-016): runs a Write that POST /jobs/:id/confirm has checked and claimed (status 'writing').
 * It is JobsService.performWrite, the same code confirm() used to run inside the request, built the same way as the API builds it
 * (jobs-service.factory.ts) and with the same clients as the pipeline processor (pipeline.processor.ts). The user's credential is
 * resolved here from the vault, never carried in the queue. Clients are built once per child process and reused across Writes.
 */
const config = configSchema.parse(process.env);
const prisma = new PrismaClient();
const ingestionClient = new IngestionHttpClient(process.env.INGESTION_BASE_URL ?? 'http://localhost:8000', config.INGESTION_REQUEST_TIMEOUT_MS, {
  idleTimeoutMs: config.INGESTION_IDLE_TIMEOUT_MS,
  maxDurationMs: config.LEVEL_MAX_DURATION_MS,
});
const idempotencyService = new IdempotencyService(prisma);
const publisherRedis = new Redis(config.REDIS_URL);
publisherRedis.on('error', (err) => {
  // eslint-disable-next-line no-console -- worker process logging, not app logging
  console.error('Write worker JobEventsPublisher Redis error:', err);
});
const jobEventsPublisher = new JobEventsPublisher(publisherRedis as never);
const mcpClient = new McpClient(`${config.MCP_URL}/api/ado`, config.MCP_BEARER, config.MCP_REQUEST_TIMEOUT_MS);
const credentialVault = new CredentialVaultService(prisma, config.CREDENTIAL_ENC_KEY, config.CREDENTIAL_ENC_KEY_PREVIOUS);
const adoCredentialResolver = new AdoCredentialResolver(credentialVault);
ingestionClient.useOrgScope(orgScopeResolver(config.ORG_KB_ENABLED, adoCredentialResolver));

const jobsService = buildJobsService({ prisma, mcpClient, idempotencyService, ingestionClient, jobEventsPublisher }, config);

const recoveryDeps = { prisma: prisma as never, publish: (jobId: string, stage: 'diff_ready') => jobEventsPublisher.publish(jobId, stage) };

// A failed Write completes this queue job instead of failing it: performWrite has already put the job back (diff_ready, "Confirm failed
// (safe to retry)" in the audit log), and recoverInterruptedWrite covers a failure before that point (reading the job, the credential).
// The worker's own 'failed' handler is then left for a Write that never got to finish here at all (its process died, or it stalled).
export default async function processWrite(job: SandboxedJob<WriteRequest>): Promise<WriteResult> {
  const { jobId, userId, selectedLocalIds } = job.data;
  try {
    const credential = await adoCredentialResolver.resolve(userId);
    return await jobsService.performWrite(jobId, credential, selectedLocalIds);
  } catch (error) {
    // eslint-disable-next-line no-console -- worker process logging; the reason is in the job's audit log
    console.error(`Write for job ${jobId} failed:`, (error as Error)?.message);
    await recoverInterruptedWrite(recoveryDeps, jobId, 'error').catch((recoveryError) => {
      // eslint-disable-next-line no-console -- worker process logging
      console.error(`Recovering the write of job ${jobId} failed:`, recoveryError);
    });
    return { status: 'diff_ready', createdCount: 0, failed: true };
  }
}
