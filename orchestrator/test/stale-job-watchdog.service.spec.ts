import { StaleJobWatchdogService } from '../src/modules/pipeline/stale-job-watchdog.service';

const CHECK_INTERVAL_MS = 5 * 60_000;
const STALE_THRESHOLD_MS = 60 * 60_000;

describe('StaleJobWatchdogService', () => {
  it('cancels a pending/running job whose most recent JobEvent is past the staleness threshold', async () => {
    const staleJob = { id: 'job-stale', createdAt: new Date(Date.now() - 3 * STALE_THRESHOLD_MS) };
    const prisma = {
      job: { findMany: jest.fn().mockResolvedValue([staleJob]) },
      jobEvent: {
        groupBy: jest.fn().mockResolvedValue([
          { jobId: 'job-stale', _max: { createdAt: new Date(Date.now() - 2 * STALE_THRESHOLD_MS) } },
        ]),
      },
    };
    const jobsService = { reconcileUnqueued: jest.fn().mockResolvedValue([]), cancel: jest.fn().mockResolvedValue({ status: 'cancelled' }) };
    const watchdog = new StaleJobWatchdogService(prisma as any, jobsService as any, CHECK_INTERVAL_MS, STALE_THRESHOLD_MS);

    await watchdog.sweep();

    expect(prisma.job.findMany).toHaveBeenCalledWith({
      where: { status: { in: ['pending', 'running'] }, NOT: { status: 'pending', enqueuedAt: null } },
      select: { id: true, createdAt: true },
    });
    expect(jobsService.cancel).toHaveBeenCalledTimes(1);
    const [calledId, reason] = jobsService.cancel.mock.calls[0];
    expect(calledId).toBe('job-stale');
    expect(reason).toContain('Automatically cancelled');
    expect(reason).toContain('60 minutes');
  });

  it('does not touch a job whose most recent JobEvent is recent', async () => {
    const freshJob = { id: 'job-fresh', createdAt: new Date(Date.now() - 3 * STALE_THRESHOLD_MS) };
    const prisma = {
      job: { findMany: jest.fn().mockResolvedValue([freshJob]) },
      jobEvent: { groupBy: jest.fn().mockResolvedValue([{ jobId: 'job-fresh', _max: { createdAt: new Date() } }]) },
    };
    const jobsService = { reconcileUnqueued: jest.fn().mockResolvedValue([]), cancel: jest.fn() };
    const watchdog = new StaleJobWatchdogService(prisma as any, jobsService as any, CHECK_INTERVAL_MS, STALE_THRESHOLD_MS);

    await watchdog.sweep();

    expect(jobsService.cancel).not.toHaveBeenCalled();
  });

  it('falls back to the job\'s own createdAt when it has no JobEvent yet', async () => {
    // A job that has just been submitted, before its first narration/stage
    // event has landed -- must still be caught if it never progresses,
    // rather than being permanently exempt for having "no activity to
    // compare against". groupBy simply omits a jobId with zero JobEvent
    // rows -- it never returns a row with a null _max.createdAt for it.
    const staleJob = { id: 'job-no-events', createdAt: new Date(Date.now() - 2 * STALE_THRESHOLD_MS) };
    const prisma = {
      job: { findMany: jest.fn().mockResolvedValue([staleJob]) },
      jobEvent: { groupBy: jest.fn().mockResolvedValue([]) },
    };
    const jobsService = { reconcileUnqueued: jest.fn().mockResolvedValue([]), cancel: jest.fn().mockResolvedValue({ status: 'cancelled' }) };
    const watchdog = new StaleJobWatchdogService(prisma as any, jobsService as any, CHECK_INTERVAL_MS, STALE_THRESHOLD_MS);

    await watchdog.sweep();

    expect(jobsService.cancel).toHaveBeenCalledWith('job-no-events', expect.stringContaining('Automatically cancelled'));
  });

  it('never aborts the sweep when one job\'s cancel() call fails -- every other candidate still gets checked', async () => {
    const staleJobA = { id: 'job-a', createdAt: new Date(Date.now() - 3 * STALE_THRESHOLD_MS) };
    const staleJobB = { id: 'job-b', createdAt: new Date(Date.now() - 3 * STALE_THRESHOLD_MS) };
    const prisma = {
      job: { findMany: jest.fn().mockResolvedValue([staleJobA, staleJobB]) },
      jobEvent: { groupBy: jest.fn().mockResolvedValue([]) },
    };
    const jobsService = { reconcileUnqueued: jest.fn().mockResolvedValue([]),
      cancel: jest.fn().mockRejectedValueOnce(new Error('already transitioned')).mockResolvedValueOnce({ status: 'cancelled' }),
    };
    const watchdog = new StaleJobWatchdogService(prisma as any, jobsService as any, CHECK_INTERVAL_MS, STALE_THRESHOLD_MS);

    await expect(watchdog.sweep()).resolves.toBeUndefined();
    expect(jobsService.cancel).toHaveBeenCalledTimes(2);
  });

  it('makes exactly one JobEvent query for the whole batch, not one per candidate job', async () => {
    const jobs = Array.from({ length: 5 }, (_, i) => ({
      id: `job-${i}`,
      createdAt: new Date(Date.now() - 3 * STALE_THRESHOLD_MS),
    }));
    const prisma = {
      job: { findMany: jest.fn().mockResolvedValue(jobs) },
      jobEvent: { groupBy: jest.fn().mockResolvedValue([]) },
    };
    const jobsService = { reconcileUnqueued: jest.fn().mockResolvedValue([]), cancel: jest.fn().mockResolvedValue({ status: 'cancelled' }) };
    const watchdog = new StaleJobWatchdogService(prisma as any, jobsService as any, CHECK_INTERVAL_MS, STALE_THRESHOLD_MS);

    await watchdog.sweep();

    expect(prisma.jobEvent.groupBy).toHaveBeenCalledTimes(1);
    expect(prisma.jobEvent.groupBy).toHaveBeenCalledWith({
      by: ['jobId'],
      where: { jobId: { in: jobs.map((j) => j.id) } },
      _max: { createdAt: true },
    });
  });

  it('does not query JobEvent at all when there are no candidate jobs', async () => {
    const prisma = { job: { findMany: jest.fn().mockResolvedValue([]) }, jobEvent: { groupBy: jest.fn() } };
    const jobsService = { reconcileUnqueued: jest.fn().mockResolvedValue([]), cancel: jest.fn() };
    const watchdog = new StaleJobWatchdogService(prisma as any, jobsService as any, CHECK_INTERVAL_MS, STALE_THRESHOLD_MS);

    await watchdog.sweep();

    expect(prisma.jobEvent.groupBy).not.toHaveBeenCalled();
  });

  it('a failing sweep tick is logged, never an unhandled rejection -- and the next tick still runs', async () => {
    jest.useFakeTimers();
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const prisma = {
        job: {
          findMany: jest.fn().mockRejectedValueOnce(new Error('db stalled')).mockResolvedValue([]),
        },
        jobEvent: { groupBy: jest.fn() },
      };
      const watchdog = new StaleJobWatchdogService(prisma as any, { cancel: jest.fn(), reconcileUnqueued: jest.fn().mockResolvedValue([]) } as any, CHECK_INTERVAL_MS, STALE_THRESHOLD_MS);

      watchdog.onModuleInit();
      await jest.advanceTimersByTimeAsync(CHECK_INTERVAL_MS);

      expect(consoleError).toHaveBeenCalledWith(
        expect.stringContaining('StaleJobWatchdogService sweep failed'),
        expect.any(Error),
      );

      await jest.advanceTimersByTimeAsync(CHECK_INTERVAL_MS);

      expect(prisma.job.findMany).toHaveBeenCalledTimes(2);
      watchdog.onModuleDestroy();
    } finally {
      consoleError.mockRestore();
      jest.useRealTimers();
    }
  });
});

// Durable Start (plan S1): a saved but unqueued job is the reconciler's, never cancelled as stale.
describe('StaleJobWatchdogService reconciler', () => {
  it('runs the reconciler first, and keeps sweeping when it fails', async () => {
    const prisma = { job: { findMany: jest.fn().mockResolvedValue([]) }, jobEvent: { groupBy: jest.fn() } };
    const order: string[] = [];
    const jobsService = {
      reconcileUnqueued: jest.fn().mockImplementation(async () => { order.push('reconcile'); throw new Error('redis down'); }),
      cancel: jest.fn(),
    };
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    prisma.job.findMany.mockImplementation(async () => { order.push('scan'); return []; });
    const watchdog = new StaleJobWatchdogService(prisma as any, jobsService as any, 60_000, 3_600_000);
    await watchdog.sweep();
    expect(order).toEqual(['reconcile', 'scan']);
    expect(jobsService.reconcileUnqueued).toHaveBeenCalledWith(30_000, 3_600_000);
    consoleError.mockRestore();
  });
});
