import Redis from 'ioredis';
import { SUBSCRIBER_REDIS_OPTIONS } from '../src/common/redis-subscriber';

// Against the real Redis the CI Node job runs (and the local stack exposes): a subscriber that subscribes during the connection's handshake must
// neither fail the ready check nor be dropped and reconnected (each drop loses the messages published meanwhile).
describe('a subscriber connection', () => {
  const url = 'redis://localhost:6379';

  async function subscribeDuringHandshake(options: typeof SUBSCRIBER_REDIS_OPTIONS | undefined): Promise<{ errors: number; reconnects: number; received: string[] }> {
    const subscriber = options ? new Redis(url, options) : new Redis(url);
    const publisher = new Redis(url);
    let errors = 0;
    let reconnects = 0;
    const received: string[] = [];
    subscriber.on('error', () => errors++);
    subscriber.on('reconnecting', () => reconnects++);
    subscriber.on('message', (_channel, message: string) => received.push(message));
    try {
      await new Promise((resolve) => subscriber.once('connect', resolve));
      await subscriber.subscribe('redis-subscriber-spec');
      await new Promise((resolve) => setTimeout(resolve, 150));
      await publisher.publish('redis-subscriber-spec', 'after-subscribe');
      await new Promise((resolve) => setTimeout(resolve, 150));
      return { errors, reconnects, received };
    } finally {
      subscriber.disconnect();
      publisher.disconnect();
    }
  }

  it('fails its ready check and is reconnected with the default options (the bug this guards)', async () => {
    const result = await subscribeDuringHandshake(undefined);
    expect(result.errors).toBeGreaterThan(0);
    expect(result.reconnects).toBeGreaterThan(0);
  });

  it('stays connected and receives with SUBSCRIBER_REDIS_OPTIONS', async () => {
    const result = await subscribeDuringHandshake(SUBSCRIBER_REDIS_OPTIONS);
    expect(result).toEqual({ errors: 0, reconnects: 0, received: ['after-subscribe'] });
  });
});
