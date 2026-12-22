import { Queue } from 'bullmq';
import { QueueWriteRunner } from '../src/modules/pipeline/write-queue';

jest.mock('bullmq');

// BE-016 follow-up: the API's start-up check asks the write queue whether a write is still queued or running.
describe('QueueWriteRunner.isWriteQueued', () => {
  const withQueued = (entries: Array<{ data: { jobId: string } }>) => {
    const getJobs = jest.fn().mockResolvedValue(entries);
    (Queue as unknown as jest.Mock).mockImplementation(() => ({ on: jest.fn(), getJobs, close: jest.fn(), waitUntilReady: jest.fn().mockResolvedValue(undefined) }));
    return { runner: new QueueWriteRunner('redis://unused'), getJobs };
  };

  it('is true when the job has an active, waiting or delayed write entry', async () => {
    const { runner, getJobs } = withQueued([{ data: { jobId: 'job-1' } }, { data: { jobId: 'job-2' } }]);
    expect(await runner.isWriteQueued('job-2')).toBe(true);
    expect(getJobs).toHaveBeenCalledWith(['active', 'waiting', 'delayed']);
  });

  it('is false when the queue holds no entry for the job', async () => {
    const { runner } = withQueued([{ data: { jobId: 'job-1' } }]);
    expect(await runner.isWriteQueued('job-9')).toBe(false);
  });
});
