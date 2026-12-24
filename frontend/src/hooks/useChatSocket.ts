import { useEffect, useRef } from 'react';
import { loadRuntimeConfig } from '../api/config';
import { getTransportMode } from '../api/authTransport';
import { requestWsTicket } from '../api/auth';

export interface StreamEvent {
  type: 'chunk' | 'reasoning_chunk' | 'done' | 'error';
  delta?: string;
  message?: string;
  proposedTitle?: string | null;
  proposedDescription?: string | null;
  model?: string;
  reason?: string;
  // Structured failure context from ingestion (see chat_service.py's
  // exception_details); `traceback` only when it runs with EXPOSE_ERROR_DETAILS.
  details?: { status?: number; method?: string; url?: string; traceback?: string };
}

// apiBaseUrl is either absolute (http://host:3001) or the same-origin proxy prefix (/api, the container default), which is resolved against
// the page. The prefix is kept: the proxy strips it before the request reaches the orchestrator's /chat.
export function toWsUrl(apiBaseUrl: string): string {
  const url = new URL(apiBaseUrl, window.location.href);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/chat`;
  url.search = '';
  return url.toString();
}

export function useChatSocket(
  jobId: string,
  localId: string,
  onEvent: (event: StreamEvent) => void,
  enabled = true,
): void {
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;

  useEffect(() => {
    let cancelled = false;
    let socket: WebSocket | undefined;

    // Skip connecting entirely when disabled (e.g. reuse/dedup_skip/excluded
    // nodes) so no live WebSocket is ever opened for chat-inert entries.
    if (!enabled) return () => {};

    loadRuntimeConfig().then(async (config) => {
      if (cancelled) return;
      let ticketParam = '';
      if (getTransportMode() === 'bearer') {
        try {
          const ticket = await requestWsTicket();
          if (cancelled) return;
          ticketParam = `&ticket=${encodeURIComponent(ticket)}`;
        } catch {
          if (cancelled) return;
          onEventRef.current({ type: 'error', reason: 'Could not authenticate chat session.' });
          return;
        }
      }
      let wsUrl: string;
      try {
        wsUrl = `${toWsUrl(config.apiBaseUrl)}?jobId=${encodeURIComponent(jobId)}&localId=${encodeURIComponent(localId)}${ticketParam}`;
      } catch {
        // A base url that cannot be used: say so (ChatPanel shows it) instead of leaving the panel waiting on a socket that never opens.
        onEventRef.current({ type: 'error', reason: 'Chat is not available: the server address is not valid.' });
        return;
      }
      socket = new WebSocket(wsUrl);
      socket.onmessage = (event) => {
        const parsed = JSON.parse(event.data as string) as StreamEvent;
        onEventRef.current(parsed);
      };
      // Previously unhandled entirely -- a dropped connection mid-stream
      // (network hiccup, server restart) left ChatPanel's isStreaming stuck
      // true forever: the only server-side recovery (the orchestrator's
      // turn timeout) fires into the Redis channel, not this already-closed
      // socket, so it can never reach the client. `cancelled` is already
      // set true by this effect's own cleanup BEFORE it calls socket.close()
      // (see below), so a real unmount/dep-change close is silently skipped
      // here -- only a genuinely unexpected close synthesizes an 'error'
      // event, reusing ChatPanel's existing error-handling path verbatim
      // (resets isStreaming, shows a toast) rather than adding a second one.
      socket.onclose = () => {
        if (cancelled) return;
        onEventRef.current({ type: 'error', reason: 'Connection to the server was lost.' });
      };
    });

    return () => {
      cancelled = true;
      socket?.close();
    };
  }, [jobId, localId, enabled]);
}
