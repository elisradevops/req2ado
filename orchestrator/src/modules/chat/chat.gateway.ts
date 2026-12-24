import { Inject, Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { OnGatewayConnection, OnGatewayDisconnect, WebSocketGateway } from '@nestjs/websockets';
import type Redis from 'ioredis';
import { ChatService } from './chat.service';
import { SessionService } from '../auth/session.service';
import { SESSION_COOKIE_NAME } from '../auth/session.constants';

// The WS upgrade request bypasses Express middleware entirely (`ws`
// listens on the HTTP server's raw 'upgrade' event, not through Express's
// request pipeline) -- cookie-parser's req.cookies is never populated
// here, so the session cookie has to be parsed out of the raw Cookie
// header by hand.
function readSessionCookie(cookieHeader: string | undefined): string | undefined {
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(';')) {
    const [rawName, ...rawValue] = part.trim().split('=');
    if (rawName === SESSION_COOKIE_NAME) return decodeURIComponent(rawValue.join('='));
  }
  return undefined;
}

// A browser always names the page that opens a WebSocket (Origin), and a WebSocket is not covered by CORS: without this check any page the
// user has open could open a chat with their session cookie (cross-site WebSocket hijacking). Allowed: a page on the host this request came
// to (host and port, or the host name alone when the proxy in front passed the Host on without its port), or the separately served dev
// frontend (CORS_ORIGIN).
// No Origin at all is not a browser, so it carries no ambient cookie of the user's and is left to the session check.
export function originAllowed(origin: string | undefined, host: string | undefined, devOrigin: string | undefined): boolean {
  if (!origin) return true;
  let originUrl: URL;
  try {
    originUrl = new URL(origin);
  } catch {
    return false;
  }
  if (devOrigin) {
    const allowed = devOrigin
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean);
    if (allowed.includes(originUrl.origin)) return true;
  }
  if (!host) return false;
  const wanted = host.toLowerCase();
  // A Host with a port must match host and port; one without (the proxy dropped it) must match the host name.
  if (/:\d+$/.test(wanted)) return originUrl.host.toLowerCase() === wanted;
  return originUrl.hostname.toLowerCase() === wanted;
}

// Must stay strictly greater than ingestion's own stream timeout
// (_STREAM_REQUEST_TIMEOUT_SECONDS = 120s in chat_client.py) — otherwise a
// legitimately slow (but still in-flight) reply gets force-timed-out here
// before ingestion's real done/error event ever arrives.
const TURN_TIMEOUT_MS = 150_000;

// BE-016: every open chat socket is pinged this often. One that has not answered the previous ping is ended, so a connection cut somewhere
// on the way (a proxy's idle timeout, a sleeping laptop) does not stay open on either side. Browsers answer pings on their own.
export const CHAT_PING_INTERVAL_MS = 30_000;

interface ChatSocket {
  readyState: number;
  OPEN: number;
  send: (data: string) => void;
  close: (code: number, reason: string) => void;
  jobId?: string;
  localId?: string;
  // From the `ws` socket; optional so a socket without them is simply not pinged.
  ping?: () => void;
  terminate?: () => void;
  on?: (event: 'pong', listener: () => void) => void;
  isAlive?: boolean;
}

interface DoneEvent {
  type: 'done';
  message: string;
  proposedTitle: string | null;
  proposedDescription: string | null;
  model: string;
}

@Injectable()
@WebSocketGateway({ path: '/chat' })
export class ChatGateway implements OnGatewayConnection, OnGatewayDisconnect, OnModuleDestroy {
  private readonly logger = new Logger(ChatGateway.name);
  private readonly rooms = new Map<string, Set<ChatSocket>>();
  private readonly channelTimers = new Map<string, ReturnType<typeof setTimeout>>();
  // Channels whose turn timeout already fired a synthetic error. A real
  // done/error that arrives afterward (e.g. a legitimately slow reply that
  // still beat ingestion's own stream timeout) must be dropped rather than
  // relayed/persisted, so the user isn't shown a late "success" after
  // already being told the turn failed.
  private readonly timedOutChannels = new Set<string>();
  // Runs only while at least one chat socket is open.
  private pingTimer: ReturnType<typeof setInterval> | undefined;

  constructor(
    @Inject('CHAT_REDIS_SUBSCRIBER') private readonly subscriber: Redis,
    private readonly chatService: ChatService,
    private readonly sessionService: SessionService,
  ) {
    // Single shared subscriber for ALL open chats (pattern-subscribe), not
    // one dedicated Redis connection per open chat — deliberate deviation
    // from the SSE precedent (job-events.controller.ts), see
    // docs/superpowers/specs/2026-07-15-p3b-ai-assist-chat-design.md §6.
    // .catch() is required, not cosmetic: if onModuleDestroy's
    // subscriber.disconnect() (below) runs while this psubscribe is still
    // queued (offline, not yet connected), ioredis rejects it with
    // "Connection is closed." -- an unhandled rejection that crashes the
    // process under Node 22's default --unhandled-rejections=throw.
    // Confirmed live: this is exactly what made
    // orchestrator/test/health.e2e-spec.ts (which boots and immediately
    // tears down the full AppModule) intermittently exit 1 in CI despite
    // its own single assertion passing -- a race, not a real handler
    // error, so caught-and-logged (not rethrown) is correct here, same
    // as job-events.controller.ts's own `.catch(() => undefined)`
    // precedent for its analogous teardown-time subscriber calls.
    void this.subscriber.psubscribe('chat:*').catch((err) => {
      this.logger.error(`chat psubscribe failed: ${err}`);
    });
    this.subscriber.on('pmessage', (_pattern: string, channel: string, message: string) => {
      this.relay(channel, message);
    });
  }

  async handleConnection(client: ChatSocket, request: { url?: string; headers?: Record<string, string | string[] | undefined> }): Promise<void> {
    // The cookie is what makes this handshake authenticable at all -- a
    // WebSocket handshake can't carry a bearer header the way a normal
    // fetch can, but it does send cookies (same-origin, browser-native).
    const header = (name: string): string | undefined => {
      const value = request.headers?.[name];
      return Array.isArray(value) ? value[0] : value;
    };
    if (!originAllowed(header('origin'), header('host'), process.env.CORS_ORIGIN)) {
      client.close(1008, 'Origin not allowed');
      return;
    }
    const url = new URL(request.url ?? '', 'http://localhost');
    const ticket = url.searchParams.get('ticket');
    let user = ticket ? this.sessionService.consumeWsTicket(ticket) : null;
    if (!user) {
      const cookieHeader = request.headers?.cookie;
      const token = readSessionCookie(Array.isArray(cookieHeader) ? cookieHeader[0] : cookieHeader);
      user = token ? await this.sessionService.validate(token) : null;
    }
    if (!user) {
      client.close(1008, 'Not signed in');
      return;
    }

    const jobId = url.searchParams.get('jobId');
    const localId = url.searchParams.get('localId');
    if (!jobId || !localId) {
      client.close(1008, 'jobId and localId are required');
      return;
    }
    // SEC-01: only the job's owner hears its chat (the replies stream here); another user's socket is closed before it joins the room.
    if (!(await this.chatService.ownsJob(jobId, user.userId))) {
      client.close(1008, 'Job not found');
      return;
    }
    client.jobId = jobId;
    client.localId = localId;
    const channel = `chat:${jobId}:${localId}`;
    if (!this.rooms.has(channel)) this.rooms.set(channel, new Set());
    this.rooms.get(channel)!.add(client);
    client.isAlive = true;
    client.on?.('pong', () => {
      client.isAlive = true;
    });
    this.startPinging();
  }

  handleDisconnect(client: ChatSocket): void {
    if (!client.jobId || !client.localId) return;
    const channel = `chat:${client.jobId}:${client.localId}`;
    const room = this.rooms.get(channel);
    room?.delete(client);
    if (room && room.size === 0) this.rooms.delete(channel);
    if (this.rooms.size === 0) this.stopPinging();
  }

  private startPinging(): void {
    if (this.pingTimer) return;
    this.pingTimer = setInterval(() => this.pingAll(), CHAT_PING_INTERVAL_MS);
    this.pingTimer.unref?.();
  }

  private stopPinging(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = undefined;
  }

  private pingAll(): void {
    for (const room of this.rooms.values()) {
      for (const socket of [...room]) {
        if (!socket.ping || !socket.terminate) continue;
        if (socket.isAlive === false) {
          // Ending it emits 'close', which the adapter turns into handleDisconnect: the room is cleaned up there.
          socket.terminate();
          continue;
        }
        socket.isAlive = false;
        try {
          socket.ping();
        } catch {
          socket.terminate();
        }
      }
    }
  }

  private relay(channel: string, message: string): void {
    if (this.timedOutChannels.has(channel)) return;

    const sockets = this.rooms.get(channel);
    if (sockets) {
      for (const socket of sockets) {
        if (socket.readyState === socket.OPEN) socket.send(message);
      }
    }

    let parsed: { type: string };
    try {
      parsed = JSON.parse(message) as { type: string };
    } catch {
      return;
    }

    if (parsed.type === 'done' || parsed.type === 'error') {
      const timer = this.channelTimers.get(channel);
      if (timer) {
        clearTimeout(timer);
        this.channelTimers.delete(channel);
      }
    }
    if (parsed.type === 'done') {
      void this.chatService.persistAssistantTurn(channel, parsed as unknown as DoneEvent).catch((err) => {
        this.logger.error(`failed to persist assistant turn for ${channel}: ${err}`);
      });
    }
  }

  /** Called by ChatController.sendTurn right after kicking off the
   * ingestion call — force-emits an error and drops bookkeeping if no
   * done/error event ever arrives (ingestion process killed mid-turn). */
  startTurnTimeout(jobId: string, localId: string): void {
    const channel = `chat:${jobId}:${localId}`;
    // A fresh turn on the same item reuses this channel string — reset the
    // "already timed out" marker from any prior turn before arming the timer.
    this.timedOutChannels.delete(channel);
    const timer = setTimeout(() => {
      // Relay the synthetic error first — it must still reach the socket —
      // then mark the channel so a real done/error arriving afterward is
      // dropped instead of being relayed/persisted on top of it.
      this.relay(channel, JSON.stringify({ type: 'error', reason: 'turn timed out' }));
      this.timedOutChannels.add(channel);
    }, TURN_TIMEOUT_MS);
    this.channelTimers.set(channel, timer);
  }

  onModuleDestroy(): void {
    this.stopPinging();
    this.subscriber.disconnect();
  }
}
