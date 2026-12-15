import { createHash } from 'node:crypto';
import { Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import type { IngestionHttpClient } from '../pipeline/ingestion-http.client';
import { closeWhenReady } from '../../common/queue-errors';
import { isOrgScope, ownerOf, type KbOwner } from './kb-scope';

const logger = new Logger('KbProfile');

export const KB_PROFILE_QUEUE = 'req2ado-kb-profile';
/** Several ingests in a row (a folder, a few files one after another) cause one build, after this quiet period. */
const DEBOUNCE_MS = 20_000;

export interface ProfileQueue {
  add(name: string, data: ProfileJobData, opts: { jobId: string; delay: number; removeOnComplete: boolean; removeOnFail: boolean }): Promise<unknown>;
  close?(): Promise<unknown>;
  // BullMQ's Queue.getJob: lets the page ask whether a build is waiting or running.
  getJob?(id: string): Promise<{ getState(): Promise<string> } | null | undefined>;
}

/** The knowledge base to build (`userId`, its scope key, named so for queued jobs from before the organisation's) and whose model builds it. */
export interface ProfileJobData {
  userId: string;
  actorId?: string;
}

export interface ProfileModelResolver {
  resolve(userId: string): Promise<{ chatModel?: string } | null | undefined>;
}

export interface KbProfileSchedulerDeps {
  queue: ProfileQueue;
  ingestion: Pick<IngestionHttpClient, 'buildKbProfile'>;
  resolver: ProfileModelResolver;
  /** `KB_PROFILE_MODEL`; empty means the user's own default chat model. */
  profileModel: string;
  /** When set, `onModuleInit` starts the queue's worker on this Redis. */
  redisUrl?: string;
}

/** BullMQ job ids may not contain ':', and user ids do. */
export function profileJobId(userId: string): string {
  return `kb-profile-${createHash('sha1').update(userId).digest('hex').slice(0, 20)}`;
}

/**
 * Builds a user's KB profile in the background after their knowledge base changes, so the first job after an ingest does
 * not pay for it (ingestion would otherwise build it lazily at job start). A managed queue and worker, one debounced job
 * per user; the build itself is ingestion's `POST /kb/profile`, which only rebuilds when a document or the model changed.
 * Nothing here can fail the KB action that triggered it.
 */
export class KbProfileScheduler implements OnModuleInit, OnModuleDestroy {
  private worker?: { close(): Promise<void> };
  /** Users whose build is running now, and those that changed meanwhile (a queue add with the active job id is ignored). */
  private readonly running = new Set<string>();
  private readonly changedWhileRunning = new Map<string, string>();

  constructor(private readonly deps: KbProfileSchedulerDeps) {}

  async onModuleInit(): Promise<void> {
    if (!this.deps.redisUrl) return;
    const { Worker } = await import('bullmq');
    const worker = new Worker(KB_PROFILE_QUEUE, async (job) => this.run(job.data as ProfileJobData), {
      connection: { url: this.deps.redisUrl } as never,
      concurrency: 1,
      // A profile build is a run of slow local-LLM calls. BullMQ's 30s lock default declared it stalled while it was
      // still running (lock renewal failed, the job went back to the queue, and the next stall failed it for good).
      // Same fix and same reason as the pipeline worker's (see pipeline-worker.main.ts): Docker Desktop's VM loses
      // host scheduling time while Ollama runs heavy inference on the same machine, so renewals can miss. Slower
      // detection of a truly dead worker is the accepted trade-off.
      lockDuration: 1_800_000,
      stalledInterval: 1_800_000,
    });
    worker.on('error', (err) => logger.error(`kb profile worker error: ${err.message}`));
    this.worker = worker;
  }

  async onModuleDestroy(): Promise<void> {
    await closeWhenReady(this.worker);
    await closeWhenReady(this.deps.queue);
  }

  /**
   * What the profile build is doing for this user right now: `building` (running here, or an active job), `queued` (a delayed
   * or waiting job, i.e. in its debounce), or `idle`. Best effort: a queue that cannot be asked reads as idle, never an error.
   */
  async activity(userId: string): Promise<'idle' | 'queued' | 'building'> {
    if (this.running.has(userId)) return 'building';
    try {
      const job = await this.deps.queue.getJob?.(profileJobId(userId));
      if (!job) return 'idle';
      const state = await job.getState();
      if (state === 'active') return 'building';
      if (state === 'delayed' || state === 'waiting' || state === 'prioritized') return 'queued';
    } catch {
      // the queue could not be asked
    }
    return 'idle';
  }

  /** Whether a build could run for this user at all: a configured profile model, or a model connection of their own. */
  async hasModel(userId: string): Promise<boolean> {
    if (this.deps.profileModel) return true;
    try {
      return Boolean((await this.deps.resolver.resolve(userId))?.chatModel);
    } catch {
      return false;
    }
  }

  /**
   * A build of this knowledge base after the quiet period. The organisation's is built with the model connection of the administrator who
   * changed it last (kb-scope.ts): the organisation has none of its own, and a job never builds it.
   */
  async schedule(owner: string | KbOwner): Promise<void> {
    const { scopeKey: userId, actorId } = ownerOf(owner);
    if (this.running.has(userId)) {
      this.changedWhileRunning.set(userId, actorId);
      return;
    }
    const data: ProfileJobData = actorId === userId ? { userId } : { userId, actorId };
    try {
      await this.deps.queue.add('build', data, { jobId: profileJobId(userId), delay: DEBOUNCE_MS, removeOnComplete: true, removeOnFail: true });
    } catch (err) {
      logger.warn(`could not schedule a KB profile build: ${(err as Error).message}`);
    }
  }

  async run(data: ProfileJobData): Promise<void> {
    this.running.add(data.userId);
    try {
      await this.build(data);
    } finally {
      this.running.delete(data.userId);
      const actorId = this.changedWhileRunning.get(data.userId);
      if (actorId !== undefined) {
        this.changedWhileRunning.delete(data.userId);
        await this.schedule({ scopeKey: data.userId, actorId });
      }
    }
  }

  private async build(data: ProfileJobData): Promise<void> {
    try {
      const actorId = data.actorId ?? data.userId;
      if (isOrgScope(actorId)) return; // an organisation's build without an administrator: nobody's model to build it with
      const model = this.deps.profileModel || (await this.deps.resolver.resolve(actorId))?.chatModel;
      if (!model) return; // no model connection: the first job builds it lazily with its own model
      const built = isOrgScope(data.userId)
        ? await this.deps.ingestion.buildKbProfile(actorId, model, data.userId)
        : await this.deps.ingestion.buildKbProfile(data.userId, model);
      if (built) logger.log(`KB profile ready: documents=${built.docsInKb} contributing=${built.docsContributing} model=${built.builtWith}`);
    } catch (err) {
      logger.warn(`KB profile build failed: ${(err as Error).message}`);
    }
  }
}
