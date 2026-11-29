import type { RedisOptions } from 'ioredis';

// Options for an ioredis connection that is put in subscriber mode (subscribe/psubscribe). ioredis writes SUBSCRIBE during the connection's
// handshake, before its ready check; the ready check's INFO then fails on the subscribed connection ("Can't execute 'info'") and ioredis drops
// and reconnects it, losing the messages published meanwhile. A subscriber only subscribes, so it has no use for the ready check.
export const SUBSCRIBER_REDIS_OPTIONS: RedisOptions = { enableReadyCheck: false };
