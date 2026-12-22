import { UserThrottlerGuard } from '../src/common/user-throttler.guard';

// The tracker is the bucket a request is counted in: per signed-in user, else per client address (never one bucket for everyone).
describe('UserThrottlerGuard tracker', () => {
  const guard = Object.create(UserThrottlerGuard.prototype) as UserThrottlerGuard;
  const tracker = (req: Record<string, any>) => (guard as any).getTracker(req) as Promise<string>;

  it('counts a signed-in request per user, wherever it comes from', async () => {
    expect(await tracker({ user: { userId: 'u-1' }, ip: '10.0.0.5' })).toBe('user:u-1');
    expect(await tracker({ user: { userId: 'u-1' }, ip: '10.0.0.6' })).toBe('user:u-1');
    expect(await tracker({ user: { userId: 'u-2' }, ip: '10.0.0.5' })).not.toBe(await tracker({ user: { userId: 'u-1' }, ip: '10.0.0.5' }));
  });

  it('counts a request without a user (login) per client address', async () => {
    expect(await tracker({ ip: '10.0.0.5' })).toBe('ip:10.0.0.5');
    expect(await tracker({ socket: { remoteAddress: '127.0.0.1' } })).toBe('ip:127.0.0.1');
  });
});
