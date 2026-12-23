import { reconcileInterruptedWrites, recoverTrackedWrites } from '../src/modules/pipeline/write-reconcile';

// BE-016 follow-up: a write whose worker stopped or died is put back to Review at once, never left in 'writing'.
describe('reconcileInterruptedWrites (write worker start-up)', () => {
  const entry = (id: string, jobId: string) => ({ id, data: { jobId } });

  it('recovers the job of every active write entry and discards the dead entry', async () => {
    const recover = jest.fn().mockResolvedValue(true);
    const discardEntry = jest.fn().mockResolvedValue(undefined);

    const recovered = await reconcileInterruptedWrites({
      activeWrites: async () => [entry('q1', 'job-1'), entry('q2', 'job-2')],
      recover,
      discardEntry,
    });

    expect(recovered).toEqual(['job-1', 'job-2']);
    expect(recover).toHaveBeenCalledWith('job-1', 'the worker restarted');
    expect(recover).toHaveBeenCalledWith('job-2', 'the worker restarted');
    expect(discardEntry).toHaveBeenCalledWith('q1');
    expect(discardEntry).toHaveBeenCalledWith('q2');
  });

  it('does nothing when no write was active', async () => {
    const recover = jest.fn();
    const discardEntry = jest.fn();
    expect(await reconcileInterruptedWrites({ activeWrites: async () => [], recover, discardEntry })).toEqual([]);
    expect(recover).not.toHaveBeenCalled();
    expect(discardEntry).not.toHaveBeenCalled();
  });

  it('does not report a job that was no longer writing, but still discards the dead entry', async () => {
    const discardEntry = jest.fn().mockResolvedValue(undefined);
    const recovered = await reconcileInterruptedWrites({
      activeWrites: async () => [entry('q1', 'job-1')],
      recover: jest.fn().mockResolvedValue(false),
      discardEntry,
    });
    expect(recovered).toEqual([]);
    expect(discardEntry).toHaveBeenCalledWith('q1');
  });

  it('one failing entry does not stop the others', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const recover = jest.fn().mockRejectedValueOnce(new Error('db down')).mockResolvedValue(true);
    const recovered = await reconcileInterruptedWrites({
      activeWrites: async () => [entry('q1', 'job-1'), entry('q2', 'job-2')],
      recover,
      discardEntry: jest.fn().mockResolvedValue(undefined),
    });
    expect(recovered).toEqual(['job-2']);
  });
});

describe('recoverTrackedWrites (worker shutdown)', () => {
  it('recovers every write this process still had running, all at once', async () => {
    const recover = jest.fn().mockResolvedValue(true);
    await recoverTrackedWrites(new Set(['job-1', 'job-2']), recover);
    expect(recover).toHaveBeenCalledTimes(2);
    expect(recover).toHaveBeenCalledWith('job-1', 'the worker was stopped');
    expect(recover).toHaveBeenCalledWith('job-2', 'the worker was stopped');
  });

  it('a failing recovery does not stop the others or throw', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const recover = jest.fn().mockRejectedValueOnce(new Error('db down')).mockResolvedValue(true);
    await expect(recoverTrackedWrites(new Set(['job-1', 'job-2']), recover)).resolves.toBeUndefined();
    expect(recover).toHaveBeenCalledTimes(2);
  });

  it('does nothing when no write was running', async () => {
    const recover = jest.fn();
    await recoverTrackedWrites(new Set(), recover);
    expect(recover).not.toHaveBeenCalled();
  });
});
