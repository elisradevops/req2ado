/**
 * Minimal fetch()-backed EventSource implementation for ADO Bearer mode.
 *
 * Native EventSource cannot attach custom `Authorization: Bearer` headers, and
 * cross-origin cookies are unreliable inside ADO Server extension iframes.
 * This class implements the exact `addEventListener` / `close` surface used by
 * `frontend/src/api/events.ts`, keeping all stage/narration/reconnect logic shared.
 */

type SseListener = (event: MessageEvent | Event) => void;

export class BearerEventSource {
  private readonly listeners = new Map<string, Set<SseListener>>();
  private readonly controller = new AbortController();
  private closed = false;

  constructor(url: string, bearerToken: string | null) {
    void this.connect(url, bearerToken);
  }

  addEventListener(type: string, listener: SseListener): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.controller.abort();
    this.listeners.clear();
  }

  private emit(type: string, data?: string): void {
    const set = this.listeners.get(type);
    if (!set || set.size === 0) return;
    const event =
      type === 'error'
        ? new Event('error')
        : new MessageEvent(type, { data: data ?? '' });
    for (const listener of [...set]) {
      listener(event);
    }
  }

  private async connect(url: string, bearerToken: string | null): Promise<void> {
    try {
      const headers: Record<string, string> = { Accept: 'text/event-stream' };
      if (bearerToken) headers.Authorization = `Bearer ${bearerToken}`;
      const response = await fetch(url, {
        method: 'GET',
        headers,
        signal: this.controller.signal,
      });
      if (!response.ok || !response.body) {
        if (!this.closed) this.emit('error');
        return;
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let eventType = 'message';
      let dataLines: string[] = [];

      const flush = (): void => {
        if (dataLines.length > 0) {
          this.emit(eventType, dataLines.join('\n'));
        }
        eventType = 'message';
        dataLines = [];
      };

      while (!this.closed) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          if (line === '') {
            flush();
          } else if (line.startsWith(':')) {
            // SSE comment / heartbeat
          } else if (line.startsWith('event:')) {
            eventType = line.slice(6).trim() || 'message';
          } else if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).replace(/^ /, ''));
          }
        }
      }
      if (!this.closed) {
        flush();
        this.emit('error');
      }
    } catch {
      if (!this.closed) this.emit('error');
    }
  }
}
