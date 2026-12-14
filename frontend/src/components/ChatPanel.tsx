import { useEffect, useRef, useState } from 'react';
import { isAxiosError } from 'axios';
import { MessageSquareText, SendHorizontal, ChevronRight, ArrowDown } from 'lucide-react';
import { getChatHistory, listModels, sendChatTurn, stopChatTurn, type ChatMessage } from '../api/chat';
import { useChatSocket, type StreamEvent } from '../hooks/useChatSocket';
import type { ProposalReviewState } from '../hooks/useProposalReview';
import { gradeLine } from './ProposalReview';
import { useToast } from './ToastProvider';
import { ElapsedTimer } from './ElapsedTimer';
import { Select } from '../ui/Select';
import { Button } from '../ui/Button';
import { Card } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { InfoTip } from '../ui/Tooltip';
import { Markdown } from '../ui/Markdown';
import { cn } from '../lib/cn';
import { chatSuggestions } from '../utils/chatSuggestions';
import { LABEL_MICRO } from '../utils/labelMicro';

const HISTORY_DISPLAY_LIMIT = 50;

export function ChatPanel({
  jobId,
  localId,
  itemType,
  disabled,
  disabledReason,
  categoryScores,
  isCompound,
  hasChildren = false,
  focusComposer = false,
  itemContext = null,
  review,
  onOpenReview,
  startPrompt = null,
  onStartPromptSent,
}: {
  jobId: string;
  localId: string;
  // Only requirements are checked (the check judges a requirement's description).
  itemType?: string;
  disabled: boolean;
  disabledReason?: string;
  categoryScores?: Record<string, number> | null;
  isCompound?: boolean;
  hasChildren?: boolean;
  focusComposer?: boolean;
  // Shows which requirement or work item this chat belongs to without leaving the chat view.
  itemContext?: { customerId?: string | null; title: string } | null;
  review: ProposalReviewState;
  onOpenReview: () => void;
  // A request the caller asks once, as if the reviewer had picked it (the item's "Suggest from its items"); a new key sends it again.
  startPrompt?: { key: number; text: string } | null;
  // Told once the request has gone, so the caller can drop it (a later mount of the chat must not send it again).
  onStartPromptSent?: () => void;
}): React.ReactElement {
  const { showToast, showErrorToast } = useToast();
  const [history, setHistory] = useState<ChatMessage[]>([]);
  const [draft, setDraft] = useState('');
  const [models, setModels] = useState<string[]>([]);
  const [modelsLoading, setModelsLoading] = useState(true);
  const [model, setModel] = useState<string | undefined>(undefined);
  const [streaming, setStreaming] = useState('');
  // A reasoning/"thinking" model's chain-of-thought, streamed on a separate
  // wire event (reasoning_chunk) from the final answer (chunk) -- see
  // llm-client.interface.ts's LlmStreamChunk doc comment for why these are
  // two distinct streams rather than one. Cleared on done/error/reset same
  // as `streaming`, but never appended to history -- it's process, not
  // content.
  const [reasoning, setReasoning] = useState('');
  // Collapsed by default -- reasoning is optional-viewing "process," not the
  // answer itself, so it doesn't compete with the actual reply for
  // attention unless a reviewer actively wants to see it.
  const [reasoningExpanded, setReasoningExpanded] = useState(false);
  const [isStreaming, setIsStreaming] = useState(false);
  // Synchronous guard alongside isStreaming's state -- several synchronous
  // clicks landing before the first re-render would all read isStreaming's
  // stale `false` closure value and slip past a state-only check (this is
  // exactly the bug the old standalone "Suggest a title" button in
  // NodeDetailPanel had a ref guard for; moving the button here must not
  // lose that protection).
  const isStreamingRef = useRef(false);
  // CR-8/9 -- stop only sets a Redis flag polled once per streamed token
  // (chat.service.ts), a real multi-second cooperative gap, not an
  // immediate abort -- there is no AbortController anywhere in this path.
  // `stopping` stays true for that whole gap (cleared only once the stream
  // actually ends, via the socket's done/error handler below), not just for
  // the brief POST round-trip -- a spinner that vanishes the instant the
  // POST resolves still leaves the real multi-second wait unlabeled.
  // `isStoppingRef` is the separate synchronous re-entry guard on the click
  // handler itself, same pattern as isStreamingRef above.
  const [stopping, setStopping] = useState(false);
  const isStoppingRef = useRef(false);
  // Set when a turn starts sending, read by the composer's live elapsed
  // counter while streaming -- real evidence something is progressing,
  // stronger than a static "can take a couple of minutes" sentence.
  const [streamStartedAt, setStreamStartedAt] = useState<string | null>(null);
  const [liveStatus, setLiveStatus] = useState('');
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);
  const transcriptRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const disabledRef = useRef<HTMLDivElement>(null);
  // The history has been read (or failed to): a request sent before then would be replaced on screen by the history that arrives after it.
  const [historyReady, setHistoryReady] = useState(false);
  const sentStartKeyRef = useRef<number | null>(null);

  useEffect(() => {
    setHistory([]);
    setHistoryReady(false);
    setDraft('');
    setModel(undefined);
    setStreaming('');
    setReasoning('');
    setReasoningExpanded(false);
    setIsStreaming(false);
    setStopping(false);
    isStoppingRef.current = false;
    setStreamStartedAt(null);
    setLiveStatus('');
    stickToBottomRef.current = true;
    setShowJumpToLatest(false);
  }, [jobId, localId]);

  useEffect(() => {
    if (!focusComposer) return;
    if (disabled) {
      disabledRef.current?.focus({ preventScroll: true });
    } else {
      composerRef.current?.focus({ preventScroll: true });
    }
  }, [focusComposer, disabled, localId]);

  useEffect(() => {
    if (disabled) return;
    let cancelled = false;
    getChatHistory(jobId, localId)
      .then((h) => {
        if (!cancelled) setHistory(h);
      })
      .catch((err) => {
        if (!cancelled) showErrorToast('Failed to load chat history for this item.', err);
      })
      .finally(() => {
        if (!cancelled) setHistoryReady(true);
      });
    setModelsLoading(true);
    listModels()
      .then((m) => {
        if (!cancelled) setModels(m);
      })
      .catch((err) => {
        if (cancelled) return;
        setModels([]);
        showErrorToast('Could not load the model list; the default model is used.', err);
      })
      .finally(() => {
        if (!cancelled) setModelsLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jobId, localId, disabled]);

  const checkedKind = itemType === undefined || itemType === 'Requirement';
  const noun = checkedKind ? 'requirement' : (itemType ?? 'item').toLowerCase();

  useChatSocket(
    jobId,
    localId,
    (event: StreamEvent) => {
      if (disabled) return;
      if (event.type === 'chunk') {
        setStreaming((prev) => prev + (event.delta ?? ''));
      } else if (event.type === 'reasoning_chunk') {
        setReasoning((prev) => prev + (event.delta ?? ''));
      } else if (event.type === 'done') {
        isStreamingRef.current = false;
        setIsStreaming(false);
        setStopping(false);
        setStreamStartedAt(null);
        setStreaming('');
        setReasoning('');
        setHistory((prev) => [
          ...prev,
          {
            id: `local-${prev.length}`,
            role: 'assistant',
            content: event.message ?? '',
            proposedTitle: event.proposedTitle ?? null,
            proposedDescription: event.proposedDescription ?? null,
            model: event.model ?? null,
            createdAt: new Date().toISOString(),
          },
        ]);
        if (event.proposedTitle || event.proposedDescription) {
          review.setProposal({ proposedTitle: event.proposedTitle ?? null, proposedDescription: event.proposedDescription ?? null });
          setLiveStatus('Assistant reply complete. Suggested change ready to review.');
        } else {
          setLiveStatus('Assistant reply complete.');
        }
      } else if (event.type === 'error') {
        isStreamingRef.current = false;
        setIsStreaming(false);
        setStopping(false);
        setStreamStartedAt(null);
        setStreaming('');
        setReasoning('');
        const reason = event.reason ?? 'unknown error';
        setLiveStatus('Assistant error.');
        showErrorToast(`Chat reply failed: ${reason}`, {
          message: reason,
          status: event.details?.status,
          method: event.details?.method,
          url: event.details?.url,
          serverStack: event.details?.traceback,
          timestamp: new Date().toISOString(),
        });
      }
    },
    !disabled,
  );

  // The caller's one-off request (each key once), sent when the chat can take it.
  useEffect(() => {
    if (!startPrompt || disabled || !historyReady || sentStartKeyRef.current === startPrompt.key) return;
    sentStartKeyRef.current = startPrompt.key;
    onStartPromptSent?.();
    void send(startPrompt.text);
    // send reads the current state; the request is keyed, so it goes once
  }, [startPrompt, disabled, historyReady]);

  // Follow the latest messages ONLY inside this transcript container and ONLY while the reader is already at the bottom. Never call scrollIntoView so outer page/tree containers keep their scroll position, and scrolling up mid-stream stays put.
  useEffect(() => {
    const el = transcriptRef.current;
    if (!el || !stickToBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [history, streaming, reasoning]);

  function handleTranscriptScroll(): void {
    const el = transcriptRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 32;
    stickToBottomRef.current = atBottom;
    const nextShow = !atBottom;
    setShowJumpToLatest((prev) => (prev === nextShow ? prev : nextShow));
  }

  function jumpToLatest(): void {
    stickToBottomRef.current = true;
    setShowJumpToLatest(false);
    const el = transcriptRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }

  // `explicitText` lets every suggested-prompt chip (including "Suggest a
  // better title") reuse this exact same in-flight/typing-indicator/history
  // path instead of each duplicating it with its own separate state.
  async function send(explicitText?: string): Promise<void> {
    const text = explicitText ?? draft;
    if (!text.trim() || isStreamingRef.current) return;
    isStreamingRef.current = true;
    if (explicitText === undefined) setDraft('');
    setReasoningExpanded(false);
    stickToBottomRef.current = true;
    setShowJumpToLatest(false);
    setLiveStatus('Generating assistant reply.');
    setHistory((prev) => [
      ...prev,
      {
        id: `local-user-${prev.length}`,
        role: 'user',
        content: text,
        proposedTitle: null,
        proposedDescription: null,
        model: model ?? null,
        createdAt: new Date().toISOString(),
      },
    ]);
    setIsStreaming(true);
    setStreamStartedAt(new Date().toISOString());
    review.setProposal(null);
    try {
      await sendChatTurn(jobId, localId, text, model);
    } catch (err) {
      isStreamingRef.current = false;
      setIsStreaming(false);
      setStreamStartedAt(null);
      const isClosed = isAxiosError(err) && err.response?.status === 409;
      const errMsg = isClosed
        ? "This job's review has closed since this page loaded. Reload to see its current status."
        : 'Failed to send chat message.';
      setLiveStatus(isClosed ? 'Assistant unavailable: review is closed.' : 'Assistant message could not be sent.');
      showToast(errMsg, 'error');
    }
  }

  async function stop(): Promise<void> {
    if (isStoppingRef.current) return;
    isStoppingRef.current = true;
    setStopping(true);
    setLiveStatus('Stopping assistant reply.');
    try {
      await stopChatTurn(jobId, localId);
      // `stopping` deliberately stays true here -- the POST resolving only
      // means the Redis flag was set, not that the model has stopped. It
      // clears in the socket done/error handler above, once the stream
      // actually ends.
    } catch (err) {
      setStopping(false);
      setLiveStatus('Failed to stop assistant reply.');
      showErrorToast('Failed to stop — the reply may still be generating.', err);
    } finally {
      isStoppingRef.current = false;
    }
  }

  if (disabled) {
    return (
      <div ref={disabledRef} tabIndex={-1} className="flex h-full flex-col p-4 outline-none">
        {itemContext && (
          <p className="mb-2 truncate text-xs text-ink-3" data-testid="chat-item-context" title={itemContext.title}>
            {itemContext.customerId && (
              <>
                <span className="font-mono">{itemContext.customerId}</span>
                {' · '}
              </>
            )}
            {itemContext.title}
          </p>
        )}
        <p className="text-sm text-ink-3">{disabledReason ?? 'Chat is unavailable for this item.'}</p>
      </div>
    );
  }

  const visibleHistory = history.slice(-HISTORY_DISPLAY_LIMIT);
  const isEmpty = visibleHistory.length === 0 && !isStreaming;

  return (
    <div className="flex h-full min-h-0 flex-col p-4">
      <div role="status" aria-live="polite" className="sr-only" data-testid="chat-live-status">
        {liveStatus}
      </div>
      <div className="flex flex-none items-center gap-2">
        <MessageSquareText className="h-3.5 w-3.5 flex-none text-ink-3" />
        <p className="text-sm font-semibold text-ink-1">Ask for a change</p>
        <Chip className="ml-auto border border-hairline-strong text-micro font-normal text-ink-3">this item only</Chip>
      </div>
      {itemContext && (
        <p className="mt-0.5 flex-none truncate text-xs text-ink-3" data-testid="chat-item-context" title={itemContext.title}>
          {itemContext.customerId && (
            <>
              <span className="font-mono">{itemContext.customerId}</span>
              {' · '}
            </>
          )}
          {itemContext.title}
        </p>
      )}
      <div
        ref={transcriptRef}
        onScroll={handleTranscriptScroll}
        data-testid="chat-transcript"
        tabIndex={-1}
        className="mb-2 mt-1.5 flex-1 overflow-y-auto outline-none"
      >
        {isEmpty ? (
          <div>
            {/* Fake opening Assistant turn -- same border-l-2/eyebrow
                convention the real turns below use, so the empty state
                reads as the start of this transcript rather than a
                separate graphic. */}
            <p className="mb-2 text-xs text-ink-3">Ask for a change to this {noun}, or start from a suggestion:</p>
            <div className="ml-2.5 flex flex-col gap-1.5">
              {chatSuggestions(categoryScores, checkedKind, noun, isCompound, hasChildren).map((p) => (
                <button
                  key={p.label}
                  type="button"
                  onClick={() => void send(p.prompt)}
                  disabled={isStreaming}
                  className="rounded-md border border-hairline px-2.5 py-2 text-left transition-colors duration-fast ease-out hover:bg-surface-alt disabled:cursor-not-allowed disabled:opacity-60"
                >
                  <span className="block text-sm font-semibold text-ink-1">{p.label}</span>
                  <span className="block text-xs text-ink-3">{p.effect}</span>
                </button>
              ))}
            </div>
          </div>
        ) : (
          <>
            {/* User turns: right-aligned inset chip -- a functional "this is
                your input" distinction, not a chat-app bubble aesthetic.
                Assistant turns: left-aligned, no fill, a thin rule + the
                same eyebrow-label convention NodeDetailPanel already uses
                for "REQUIREMENT" -- ties the transcript into the dialog's
                existing identifier typography instead of inventing a new
                chat-bubble language for a professional review tool. */}
            {visibleHistory.map((m) =>
              m.role === 'user' ? (
                <div key={m.id} className="mb-3 flex justify-end">
                  <p dir="auto" className="max-w-[85%] rounded-md bg-surface-alt px-3 py-1.5 text-sm text-ink-1">{m.content}</p>
                </div>
              ) : (
                <div key={m.id} className="mb-3 max-w-[85%] border-l-2 border-hairline-strong pl-2.5">
                  <p className={LABEL_MICRO}>
                    Assistant{m.model ? <> · <span className="font-mono">{m.model}</span></> : ''}
                  </p>
                  <Markdown>{m.content}</Markdown>
                </div>
              ),
            )}
            {isStreaming && (
              <>
                {/* A reasoning model's chain-of-thought, streamed on a
                    separate wire event from the final answer -- previously
                    dropped entirely, so the whole "thinking" phase
                    (confirmed live: the bulk of a ~2min turn) showed nothing
                    but typing dots. Collapsed by default (an expandable
                    disclosure, not a required view) -- it's optional
                    process detail, not the answer, and is discarded once
                    the turn completes (never added to history). */}
                {reasoning && (
                  <div className="mb-2 max-w-[85%] border-l-2 border-hairline pl-2.5">
                    <button
                      type="button"
                      onClick={() => setReasoningExpanded((prev) => !prev)}
                      aria-expanded={reasoningExpanded}
                      className={cn('flex items-center gap-1', LABEL_MICRO, 'hover:text-ink-2')}
                    >
                      <ChevronRight className={`h-3 w-3 transition-transform ${reasoningExpanded ? 'rotate-90' : ''}`} />
                      Thinking
                    </button>
                    {reasoningExpanded && (
                      // Capped height + its own scroll region -- growing
                      // chain-of-thought text used to push the toggle
                      // itself off-screen as it streamed in, so collapsing
                      // meant scrolling back up through everything it had
                      // pushed down. The toggle now always stays in place;
                      // only this box scrolls.
                      <div className="mt-1 max-h-32 overflow-y-auto">
                        <p className="whitespace-pre-line text-xs italic leading-relaxed text-ink-3">{reasoning}</p>
                      </div>
                    )}
                  </div>
                )}
                <div className="mb-3 max-w-[85%] border-l-2 border-hairline-strong pl-2.5">
                  <p className="flex items-center gap-1.5 text-meta font-semibold tracking-normal text-ink-3">
                    Assistant
                    {!streaming && !reasoning && (
                      <span className="inline-flex items-center gap-0.5" aria-label="typing">
                        <span className="h-1 w-1 animate-[typedot_var(--duration-typedot)_var(--ease-in-out)_infinite] rounded-full bg-live" style={{ animationDelay: '0ms' }} />
                        <span className="h-1 w-1 animate-[typedot_var(--duration-typedot)_var(--ease-in-out)_infinite] rounded-full bg-live" style={{ animationDelay: '160ms' }} />
                        <span className="h-1 w-1 animate-[typedot_var(--duration-typedot)_var(--ease-in-out)_infinite] rounded-full bg-live" style={{ animationDelay: '320ms' }} />
                      </span>
                    )}
                  </p>
                  {streaming ? <Markdown>{streaming}</Markdown> : null}
                </div>
              </>
            )}
          </>
        )}
      </div>
      {showJumpToLatest && (isStreaming || visibleHistory.length > 0) && (
        <button
          type="button"
          onClick={jumpToLatest}
          data-testid="chat-jump-to-latest"
          className="mb-1.5 inline-flex items-center gap-1 self-center rounded-full border border-hairline-strong bg-surface px-2.5 py-0.5 text-xs font-medium text-ink-2 hover:bg-surface-alt max-md:min-h-11"
        >
          <ArrowDown className="h-3 w-3" aria-hidden="true" />
          Jump to latest
        </button>
      )}
      {review.proposal && (
        <Card className="mb-2 p-2" data-testid="proposal-summary">
          <p className={cn(LABEL_MICRO, 'text-ink-2')}>Suggestion</p>
          {(() => {
            const line = gradeLine({ type: itemType ?? 'Requirement', title: '', description: '' }, review);
            return line ? <p className="mt-0.5 text-sm font-medium text-ink-1">{line}</p> : null;
          })()}
          {review.warningItems.length > 0 && (
            <p className="mt-0.5 text-xs text-warning-ink">{`${review.warningItems.length} warning${review.warningItems.length === 1 ? '' : 's'}`}</p>
          )}
          {review.notChecked && <p className="mt-0.5 text-xs text-ink-3">This rewrite could not be checked.</p>}
          <Button id="review-change-button" size="sm" variant="outline" className="mt-1.5" onClick={onOpenReview}>
            Review change
          </Button>
        </Card>
      )}
      <div className="flex flex-col gap-2 border-t border-hairline pt-3">
        {/* Model picker is a secondary control (most turns leave it on
            Default) -- kept narrow so it doesn't compete with the input for
            width; the input is the row people actually look at and type
            into. w-20 clipped real model names ("qwen3.6:35b" and longer --
            confirmed live), so this is wide enough for those while the
            Select component itself now ellipsizes (+ shows the full value
            on hover) if a future name is longer still. */}
        <div className="flex items-center gap-1.5">
          <Select aria-label="Model" value={model ?? ''} onChange={(e) => setModel(e.target.value || undefined)} loading={modelsLoading} className="w-28 text-xs">
            <option value="">Default</option>
            {models.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </Select>
          <InfoTip content="Fetched live from Open WebUI. Leave on Default to use the orchestrator's configured model. This applies to this conversation only — it does not change the model the job was analysed with." />
        </div>
        {/* CR-8 ("Wizard UX Options" Take B) -- the composer holds the
            state instead of swapping one icon next to a fixed input: while
            streaming, this whole row becomes the Stop control (with a live
            elapsed counter -- real evidence of progress, replacing the old
            static "can take a couple of minutes" note below it, which is
            now redundant with it and removed); once actually stopping, it
            shows the honest cooperative-cancellation sentence instead of a
            bare spinner. */}
        {isStreaming ? (
          <div className="flex flex-col gap-1.5">
            <Button
              onClick={stop}
              variant="danger"
              loading={stopping}
              className="w-full justify-between"
              aria-label={stopping ? 'Stopping' : 'Stop generating'}
            >
              <span>{stopping ? 'Stopping…' : 'Stop generating'}</span>
              {!stopping && streamStartedAt && (
                <span className="text-xs opacity-60">
                  <ElapsedTimer startedAt={streamStartedAt} />
                </span>
              )}
            </Button>
            {stopping ? (
              <div className="rounded-md bg-surface-alt px-2.5 py-1.5">
                <p className="text-xs text-ink-3">Waiting for the model to finish the chunk it is on. The reply so far is kept.</p>
              </div>
            ) : (
              <p className="text-center text-xs text-ink-3">Streaming — you can stop at any point.</p>
            )}
          </div>
        ) : (
          <div className="flex items-end gap-2">
            <div className="flex-1">
              <textarea
                ref={composerRef}
                rows={2}
                aria-label="Message to assistant"
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                placeholder="Ask the assistant to refine this item…"
                className="w-full min-h-[40px] max-h-32 resize-y rounded-sm border border-field-border bg-surface px-2.5 py-1.5 text-sm text-ink-1 placeholder:text-ink-3 transition-colors duration-fast ease-out hover:border-ink-3 focus:border-accent focus:outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-accent"
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    void send();
                  }
                }}
              />
            </div>
            <Button onClick={() => void send()} className="flex-none px-2.5 max-md:min-h-11 max-md:min-w-11" aria-label="Send">
              <SendHorizontal className="h-4 w-4" />
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
