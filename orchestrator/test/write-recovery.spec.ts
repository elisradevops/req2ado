import { recoverInterruptedWrite } from '../src/modules/pipeline/write-recovery';
import { CONFIRM_FAILED_PREFIX } from '../src/modules/pipeline/write-outcome';

describe('recoverInterruptedWrite', () => {
  const deps = (count: number) => ({
    prisma: { job: { updateMany: jest.fn().mockResolvedValue({ count }) }, auditEntry: { create: jest.fn().mockResolvedValue(undefined) } },
    publish: jest.fn().mockResolvedValue(undefined),
  });

  it('puts a job left in writing back, safe to retry, and tells its pages', async () => {
    const d = deps(1);
    expect(await recoverInterruptedWrite(d, 'job-1', 'it stalled')).toBe(true);
    expect(d.prisma.job.updateMany).toHaveBeenCalledWith({ where: { id: 'job-1', status: 'writing' }, data: { status: 'diff_ready' } });
    expect(d.prisma.auditEntry.create.mock.calls[0][0].data.message).toMatch(new RegExp(`^${CONFIRM_FAILED_PREFIX.replace(/[()]/g, '\\$&')}.*it stalled`));
    expect(d.publish).toHaveBeenCalledWith('job-1', 'diff_ready');
  });

  it('leaves alone a job that is no longer being written', async () => {
    const d = deps(0);
    expect(await recoverInterruptedWrite(d, 'job-1', 'error')).toBe(false);
    expect(d.prisma.auditEntry.create).not.toHaveBeenCalled();
    expect(d.publish).not.toHaveBeenCalled();
  });

  it('a failed announcement does not undo the recovery', async () => {
    const d = deps(1);
    d.publish.mockRejectedValue(new Error('redis down'));
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(recoverInterruptedWrite(d, 'job-1', 'error')).resolves.toBe(true);
  });
});
