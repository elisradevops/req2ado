/**
 * Recovery of Writes whose worker stopped or died (BE-016 follow-up). A Write is claimed ('writing'), queued, and run by the write worker; if
 * that worker goes away the job must return to Review (safe to retry: every item already written is in CreatedItemMapping), not stay in
 * 'writing' until BullMQ's 30-minute lock lapses. Single worker replica, as the rest of the start-up recovery assumes.
 */

const RESTARTED = 'the worker restarted';
const STOPPED = 'the worker was stopped';

type Recover = (jobId: string, reason: string) => Promise<boolean>;

/**
 * Write worker start-up: every write entry still 'active' in the queue belongs to a previous process that is gone. Its job is put back, and
 * the dead entry is discarded (BullMQ's own stall check is rate-limited to once per 30 minutes, so it cannot be relied on to do it now, and
 * a leftover 'active' entry would make the API's start-up check believe a write is still running). Entries still waiting are left alone: the
 * new worker runs them. Returns the ids of the jobs put back.
 */
export async function reconcileInterruptedWrites(deps: {
  activeWrites: () => Promise<Array<{ id?: string; data: { jobId: string } }>>;
  recover: Recover;
  discardEntry: (queueJobId: string) => Promise<void>;
}): Promise<string[]> {
  const recovered: string[] = [];
  for (const entry of await deps.activeWrites()) {
    try {
      if (await deps.recover(entry.data.jobId, RESTARTED)) recovered.push(entry.data.jobId);
      if (entry.id) await deps.discardEntry(entry.id);
    } catch (error) {
      // eslint-disable-next-line no-console -- worker process logging; the job is also recovered by the worker's own failed handler
      console.error(`Recovering the interrupted write of job ${entry.data.jobId} failed:`, error);
    }
  }
  return recovered;
}

/**
 * Worker shutdown: the writes this process still had running die with it, so each job is put back right away, all at once and before
 * anything waits on the queue (a container's stop timeout can be a single second). One failing recovery never stops the others.
 */
export async function recoverTrackedWrites(jobIds: Iterable<string>, recover: Recover): Promise<void> {
  await Promise.all(
    [...jobIds].map((jobId) =>
      recover(jobId, STOPPED).catch((error) => {
        // eslint-disable-next-line no-console -- worker process logging
        console.error(`Recovering the stopped write of job ${jobId} failed:`, error);
      }),
    ),
  );
}
