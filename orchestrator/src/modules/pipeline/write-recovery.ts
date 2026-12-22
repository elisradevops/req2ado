import { confirmFailedMessage } from './write-outcome';

/**
 * A Write that ended without performWrite's own failure handling (its child process died, or BullMQ gave it up as stalled) leaves the job
 * in 'writing'. Put it back to 'diff_ready', safe to retry: every item already written is in CreatedItemMapping, so the next Write resumes
 * instead of writing it again. A job that is no longer 'writing' (performWrite already put it back, or finished) is left alone.
 */
export async function recoverInterruptedWrite(
  deps: {
    prisma: { job: { updateMany: (args: unknown) => Promise<{ count: number }> }; auditEntry: { create: (args: unknown) => Promise<unknown> } };
    publish: (jobId: string, stage: 'diff_ready') => Promise<unknown>;
  },
  jobId: string,
  reason: string,
): Promise<boolean> {
  const reverted = await deps.prisma.job.updateMany({ where: { id: jobId, status: 'writing' }, data: { status: 'diff_ready' } });
  if (reverted.count === 0) return false;
  await deps.prisma.auditEntry.create({ data: { jobId, message: confirmFailedMessage(`the write stopped before it finished (${reason}); what was already written is kept`) } });
  try {
    await deps.publish(jobId, 'diff_ready');
  } catch (error) {
    // eslint-disable-next-line no-console -- worker process logging; the page also sees the status on its next read
    console.error(`Publishing diff_ready for interrupted write of job ${jobId} failed:`, error);
  }
  return true;
}
