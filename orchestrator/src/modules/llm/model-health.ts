import type { LlmChatOptions, LlmChatResult } from './llm-client.interface';
import { capabilitiesFor } from './model-capabilities';

// A model can appear in the proxy's catalog and still be unusable for req2ado: persona/agent presets inject their own
// prompt and ignore ours, some entries fail the request contract, retired aliases answer 404. Rather than keep a list
// of such names, each model is probed with two tiny synthetic calls and listed only while it passes.

/** A passing verdict is trusted for this long before it is checked again (it stays listed meanwhile). */
export const OK_TTL_MS = 24 * 60 * 60 * 1000;
/** A failing verdict is re-checked sooner so a transient outage heals (the model stays hidden meanwhile). */
export const FAILED_TTL_MS = 60 * 60 * 1000;
/** An inconclusive result is retried after this long. */
export const UNKNOWN_TTL_MS = 10 * 60 * 1000;
/** Each probe call must answer within this long. */
export const PROBE_TIMEOUT_MS = 45_000;
/** Pause before the one repeat of a failed probe. */
export const PROBE_RETRY_DELAY_MS = 2_000;

export interface ModelVerdict {
  /** 'unknown': probes so far were inconclusive (rate limit, overload, timeout); listed, probed again soon. */
  status: 'ok' | 'failed' | 'unknown';
  /** epoch ms */
  checkedAt: number;
  /** A short code, never model output or request content. */
  reason?: string;
  /** Consecutive probe rounds the gateway answered 404 for this model (see UNAVAILABLE_ROUNDS_TO_HIDE); absent after a success. */
  notFoundRounds?: number;
}

/**
 * A gateway 404 ("Model not found") has been seen intermittently for valid models, so one says nothing certain about the model: it
 * is hidden for unavailability only after this many consecutive probe rounds answered 404, and a success resets the count.
 */
export const UNAVAILABLE_ROUNDS_TO_HIDE = 3;

/** What a probe round concluded: a verdict, or 'inconclusive' when every failure was transient. */
export type ProbeOutcome = (ModelVerdict & { status: 'ok' | 'failed' }) | { status: 'inconclusive'; checkedAt: number; reason: string };

/** A model with no verdict yet is listed (a fresh deployment is never empty); only a failed one is hidden. */
export function isListed(verdict: ModelVerdict | undefined): boolean {
  return verdict?.status !== 'failed';
}

/** True when the verdict is missing or past its time-to-live. */
export function needsProbe(verdict: ModelVerdict | undefined, now: number): boolean {
  if (!verdict) return true;
  const ttl = verdict.status === 'ok' ? OK_TTL_MS : verdict.status === 'failed' ? FAILED_TTL_MS : UNKNOWN_TTL_MS;
  return now - verdict.checkedAt >= ttl;
}

export function parseVerdict(raw: string | null | undefined): ModelVerdict | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<ModelVerdict>;
    if ((parsed.status === 'ok' || parsed.status === 'failed' || parsed.status === 'unknown') && typeof parsed.checkedAt === 'number') {
      return {
        status: parsed.status,
        checkedAt: parsed.checkedAt,
        ...(parsed.reason ? { reason: String(parsed.reason) } : {}),
        ...(typeof parsed.notFoundRounds === 'number' && parsed.notFoundRounds > 0 ? { notFoundRounds: parsed.notFoundRounds } : {}),
      };
    }
  } catch {
    /* a corrupt entry is treated as no verdict */
  }
  return undefined;
}

/** The slice of the LLM client a probe needs. */
export interface ProbeClient {
  /** How many calls that are real work run on this client right now; absent means unknown (the probe goes ahead). */
  activeWorkCalls?(): number | Promise<number>;
  chat(messages: { role: 'system' | 'user' | 'assistant'; content: string }[], opts?: LlmChatOptions): Promise<LlmChatResult>;
}

const PLAIN_TOKEN = 'QX7';
const STRUCTURED_IDS = ['a1', 'b2', 'c3'];
export const ROWS_SCHEMA = {
  name: 'health_rows',
  strict: true,
  schema: {
    type: 'object',
    properties: {
      rows: {
        type: 'array',
        items: {
          type: 'object',
          properties: { id: { type: 'string' }, label: { type: 'string' } },
          required: ['id', 'label'],
          additionalProperties: false,
        },
      },
    },
    required: ['rows'],
    additionalProperties: false,
  },
};

class ProbeFailure extends Error {
  constructor(public readonly reason: string) {
    super(reason);
  }
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ProbeFailure('timeout')), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/** A short code for a thrown error: the HTTP status when it has one, else its kind. */
function reasonOf(err: unknown): string {
  if (err instanceof ProbeFailure) return err.reason;
  const status = (err as { status?: number; upstreamStatus?: number } | undefined)?.status ?? (err as { upstreamStatus?: number } | undefined)?.upstreamStatus;
  return status ? `status_${status}` : 'error';
}

/**
 * What a probe failure says, in five classes. Only `incompatible` says something about the model itself (it answered, and
 * not as req2ado needs: it ignored the instruction, could not return the structure, is or refuses the request contract). The others say nothing about the model and never hide it:
 * - `transport`: unreachable, a timeout, an overloaded or failing upstream (5xx, 408, 425);
 * - `rate_limit`: 429 (a rate-limited probe round once hid healthy models for an hour);
 * - `truncation`: the answer ran out of its output budget before saying anything usable (a reasoning model spends the
 *   budget on hidden reasoning), which is the probe's budget, not the model;
 * - `authorization`: 401/403 for the probing user's own token. Verdicts are deployment-wide, so one user's access must
 *   never hide a model from everyone;
 * - `unavailable`: 404 from the gateway, which has answered it intermittently for valid models. Counted, and the model is
 *   hidden only after UNAVAILABLE_ROUNDS_TO_HIDE consecutive rounds (model-health.service.ts).
 */
export type ReasonClass = 'transport' | 'rate_limit' | 'truncation' | 'authorization' | 'unavailable' | 'incompatible';

export function reasonClass(reason: string | undefined): ReasonClass {
  if (!reason || reason === 'timeout' || reason === 'error') return 'transport';
  if (reason === 'truncated') return 'truncation';
  const status = /^status_(\d+)$/.exec(reason);
  if (!status) return 'incompatible';
  const code = Number(status[1]);
  if (code === 429) return 'rate_limit';
  if (code === 401 || code === 403) return 'authorization';
  // "Model not found" from the gateway: inconclusive on its own (see UNAVAILABLE_ROUNDS_TO_HIDE), never proof of incompatibility.
  if (code === 404) return 'unavailable';
  if (code === 408 || code === 425 || code >= 500) return 'transport';
  return 'incompatible';
}

/** A reason that says nothing about the model itself (see reasonClass): the model keeps its earlier verdict and is probed again later. */
export function isTransientReason(reason: string | undefined): boolean {
  return reasonClass(reason) !== 'incompatible';
}

/**
 * The probe's answer budgets, from the capability table: a reasoning family (it takes `max_completion_tokens`) spends
 * output on hidden reasoning before it answers, so it gets room for that; any other model needs only a few tokens.
 */
export function probeBudget(model: string): { plain: number; structured: number } {
  return capabilitiesFor(model)?.tokenParam === 'max_completion_tokens' ? { plain: 2_000, structured: 4_000 } : { plain: 200, structured: 400 };
}

function parseRows(content: string): { id?: unknown }[] | null {
  const text = content.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    const parsed = JSON.parse(text) as { rows?: unknown };
    return Array.isArray(parsed?.rows) ? (parsed.rows as { id?: unknown }[]) : null;
  } catch {
    return null;
  }
}

/** One probe call: marked as background, and cancelled when it outlives its time, so it stops holding the backend (a timeout alone left it running to the client timeout). */
async function probeCall(client: ProbeClient, messages: Parameters<ProbeClient['chat']>[0], opts: LlmChatOptions, timeoutMs: number): Promise<LlmChatResult> {
  const controller = new AbortController();
  try {
    return await withTimeout(client.chat(messages, { ...opts, background: true, signal: controller.signal }), timeoutMs);
  } finally {
    controller.abort();
  }
}

async function probeOnce(client: ProbeClient, model: string, timeoutMs: number): Promise<void> {
  const budget = probeBudget(model);
  // 1. A plain call that carries our own instruction: a persona/agent preset that injects its own prompt ignores it.
  const plain = await probeCall(
    client,
    [
      { role: 'system', content: `Reply with exactly the token ${PLAIN_TOKEN} and nothing else.` },
      { role: 'user', content: 'Go.' },
    ],
    { model, temperature: 0, maxTokens: budget.plain },
    timeoutMs,
  );
  if (!plain.content.includes(PLAIN_TOKEN)) {
    // Cut off before the token came: the budget ran out (the client already raised it once), not the model's fault.
    throw new ProbeFailure(plain.finishReason === 'length' ? 'truncated' : 'ignored_instruction');
  }

  // 2. Structured output on three synthetic rows (a schema the model cannot take degrades to a prompt-only answer,
  //    which still has to parse).
  const structured = await probeCall(
    client,
    [
      {
        role: 'system',
        content: 'Return JSON of the form {"rows":[{"id":"<id>","label":"<id in upper case>"}]} with one row per id given.',
      },
      { role: 'user', content: STRUCTURED_IDS.join(', ') },
    ],
    { model, temperature: 0, maxTokens: budget.structured, responseSchema: ROWS_SCHEMA },
    timeoutMs,
  );
  const rows = parseRows(structured.content);
  const ids = (rows ?? []).map((row) => row.id);
  if (!rows || STRUCTURED_IDS.some((id) => !ids.includes(id))) {
    throw new ProbeFailure(structured.finishReason === 'length' ? 'truncated' : 'structured_output_failed');
  }
}

export interface ProbeOptions {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
}

/**
 * Probes one model. A failure is repeated once after a short pause, so a single transient upstream error does not
 * hide a model for an hour. Never throws: the result is the verdict.
 */
export async function probeModel(client: ProbeClient, model: string, opts: ProbeOptions = {}): Promise<ProbeOutcome> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const timeoutMs = opts.timeoutMs ?? PROBE_TIMEOUT_MS;
  let reason = 'error';
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      await probeOnce(client, model, timeoutMs);
      return { status: 'ok', checkedAt: now() };
    } catch (err) {
      reason = reasonOf(err);
      if (attempt === 1) await sleep(PROBE_RETRY_DELAY_MS);
    }
  }
  return isTransientReason(reason)
    ? { status: 'inconclusive', checkedAt: now(), reason }
    : { status: 'failed', checkedAt: now(), reason };
}
