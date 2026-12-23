import type { OnModuleDestroy } from '@nestjs/common';
import { Queue } from 'bullmq';
import { closeWhenReady, logQueueErrors } from '../../common/queue-errors';
import type { WriteRequest, WriteRunner } from './jobs.service';

/** The write worker's own queue (BE-016): a Write never waits behind a long reading for a pipeline slot. */
export const WRITE_QUEUE = 'req2ado-write';

/** Hands a claimed Write to the write worker (write.processor.ts). One attempt: a Write is never run twice by the queue itself. */
// The queue's Redis connection opens on the first Write, not when the app starts: an API process that never writes holds none.
export class QueueWriteRunner implements WriteRunner, OnModuleDestroy {
  private queue: Queue | undefined;

  constructor(private readonly redisUrl: string) {}

  async enqueue(request: WriteRequest): Promise<void> {
    this.queue ??= logQueueErrors(new Queue(WRITE_QUEUE, { connection: { url: this.redisUrl } as never }), WRITE_QUEUE);
    await this.queue.add('write', request, { attempts: 1, removeOnComplete: 100, removeOnFail: 100 });
  }

  /** Whether this job's Write is still queued or running. The queue holds only Writes in flight (a few at most), so reading it whole is cheap. */
  async isWriteQueued(jobId: string): Promise<boolean> {
    this.queue ??= logQueueErrors(new Queue(WRITE_QUEUE, { connection: { url: this.redisUrl } as never }), WRITE_QUEUE);
    const entries = await this.queue.getJobs(['active', 'waiting', 'delayed']);
    return entries.some((entry) => (entry?.data as WriteRequest | undefined)?.jobId === jobId);
  }

  async onModuleDestroy(): Promise<void> {
    await closeWhenReady(this.queue);
  }
}
