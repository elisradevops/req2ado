import { createHash } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { PrismaClient } from '@prisma/client';

// A job's expensive output (the parsed document with its figure captions, and the leveled tree) is a function of the
// file, the model, the mode, the user's knowledge base and the code that produced it. The same inputs must give the
// identical result: models that are forced to sample (Claude, GPT-5.x) cannot promise that on a rerun, so the first
// result is stored and returned for every identical request, until the file, model, KB or release changes.

export interface ResultCacheStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, mode: 'EX', seconds: number): Promise<unknown>;
  /** Optional so a store that cannot delete (older callers, tests) still works; `forget` then does nothing. */
  del?(...keys: string[]): Promise<unknown>;
  /** Closes the connection behind the store (a Redis client). Optional: a store with nothing to close (tests) has none. */
  quit?(): Promise<unknown>;
}

export interface CachedResult {
  doc: unknown;
  tree: unknown;
  /** Hash of the link-type catalog the tree's trace links were inferred against; a different catalog re-runs leveling. */
  catalogHash: string;
  /** The job whose `/ingest` stored this document's figure images; a hit copies that job's rows to the new job. Absent on older entries. */
  sourceJobId?: string;
  /** The figures a hit must be able to serve: those the source job kept after its prune step (referenced by its tree) and has a stored
   *  image for. Written once the source job has pruned; absent (or the entry from before this field) means "cannot be verified". */
  figureIds?: string[];
}

export interface ResultKeyParts {
  fileHash: string;
  userId: string;
  model: string;
  mode: string;
  /** `kbVersionFor` of the submitting user. */
  kbVersion: string;
  /** The ingestion build that produced the tree: an ingestion-only release must not serve the previous build's result. */
  ingestionVersion: string;
  /** The version of the KB profile the job is scored with (null without one): results scored with other categories do not apply. */
  profileVersion: string | null;
  /** The hash of the rulebook the job builds from (study/rulebook.py): a result built from other rules does not apply. Absent: no rulebook. */
  rulebookHash?: string | null;
  /** The job ran the Study phase (STUDY_PHASE): its captions and criteria had other context. Absent or false: today's path, same key as before. */
  studyPhase?: boolean;
  /** The framing of the business-impact field the job drafted for (target-profile.ts): a tree drafted for another field, or for none, does not
   *  apply. Absent: no drafts, same key as before. */
  impactFraming?: string | null;
  // The notes given to the AI about the file; absent: the key is as before.
  fileNotes?: string;
}

const TTL_SECONDS = 30 * 24 * 60 * 60;
// A cache key is a hash of its inputs, so a deleted job cannot find the entries it created. This index (job -> keys) lets it.
const trackKey = (jobId: string): string => `job-cache-keys:${jobId}`;
const DEFAULT_MAX_BYTES = 40 * 1024 * 1024;

// A leveled tree is 1-2 MB of repetitive JSON and Valkey holds it in memory: it is stored gzipped (base64, so the store stays a string
// store). Entries written plain by earlier builds start with `{` and are still read.
const GZIP_PREFIX = 'gz:';
const encode = (json: string): string => GZIP_PREFIX + gzipSync(json).toString('base64');
const decode = (raw: string): string => (raw.startsWith(GZIP_PREFIX) ? gunzipSync(Buffer.from(raw.slice(GZIP_PREFIX.length), 'base64')).toString('utf8') : raw);

export class JobResultCache {
  constructor(
    private readonly store: ResultCacheStore,
    /** Changes with every release (and with `RESULT_CACHE_VERSION`), so new code never serves old results. */
    private readonly codeVersion: string,
    private readonly enabled: boolean = true,
    private readonly maxBytes: number = DEFAULT_MAX_BYTES,
  ) {}

  /** Nest calls this when the app shuts down: the Redis client behind the cache must not keep the process (or a test run) alive. */
  async onModuleDestroy(): Promise<void> {
    await this.store.quit?.().catch(() => undefined);
  }

  keyFor(parts: ResultKeyParts): string {
    const digest = createHash('sha256')
      .update(JSON.stringify([this.codeVersion, parts.fileHash, parts.userId, parts.model, parts.mode, parts.kbVersion, parts.ingestionVersion, parts.profileVersion, ...(parts.rulebookHash ? [parts.rulebookHash] : []), ...(parts.studyPhase ? ['study-phase'] : []), ...(parts.impactFraming ? [`impact:${parts.impactFraming}`] : []), ...(parts.fileNotes ? [`notes:${parts.fileNotes}`] : [])]))
      .digest('hex');
    return `job-result:${digest}`;
  }

  /** The stored result, or undefined (a miss, a disabled cache, a corrupt entry and a store error all look the same). */
  async lookup(key: string): Promise<CachedResult | undefined> {
    if (!this.enabled) return undefined;
    try {
      const raw = await this.store.get(key);
      if (!raw) return undefined;
      const parsed = JSON.parse(decode(raw)) as CachedResult;
      return parsed && typeof parsed === 'object' && 'tree' in parsed && 'doc' in parsed ? parsed : undefined;
    } catch {
      return undefined;
    }
  }

  async save(key: string, result: CachedResult): Promise<void> {
    if (!this.enabled) return;
    try {
      const serialized = JSON.stringify(result);
      if (serialized.length > this.maxBytes) return;
      await this.store.set(key, encode(serialized), 'EX', TTL_SECONDS);
      if (result.sourceJobId) await this.track(result.sourceJobId, key);
    } catch {
      /* a cache that cannot be written is just a cache that does not help */
    }
  }

  /** Records that `jobId` created the entry at `key`, so `forget(jobId)` can remove it. Not gated by `enabled`: it also indexes the document overview. */
  async track(jobId: string, key: string): Promise<void> {
    try {
      const raw = await this.store.get(trackKey(jobId));
      const keys = new Set<string>(raw ? (JSON.parse(raw) as string[]) : []);
      keys.add(key);
      await this.store.set(trackKey(jobId), JSON.stringify([...keys]), 'EX', TTL_SECONDS);
    } catch {
      /* the entry then simply lives until its own expiry */
    }
  }

  /** Removes every entry `jobId` created (its stored result and document overview). Best-effort: a failure leaves them to expire. */
  async forget(jobId: string): Promise<void> {
    if (!this.store.del) return;
    try {
      const raw = await this.store.get(trackKey(jobId));
      const keys = raw ? (JSON.parse(raw) as string[]) : [];
      await this.store.del(...keys, trackKey(jobId));
    } catch (error) {
      // eslint-disable-next-line no-console -- no structured logger in this module yet
      console.error(`Could not remove the cached results of job ${jobId}:`, error instanceof Error ? error.message : 'unknown error');
    }
  }
}

/** The `fileHash` of a result-cache key: the file's bytes only. The file name is not part of it, so the same content under another name
 *  is the same file, and a changed file under the same name is not. One function for the worker and the wizard's probe. */
export function fileHashOf(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

/** Whether an identical SURVEY job would be served from the result cache, asked before anything runs (the wizard's estimate, P5). Builds
 *  the key the worker looks up first (pipeline.worker.ts: the KB version, the ingestion scope and its current profile) and reads it; it
 *  never runs or stores anything. The worker can still run in full on a hit: a changed link-type catalog or a source job whose figure rows
 *  are gone are checked only when the job runs, because they need ADO and the database copy. */
export class ResultCacheProbe {
  constructor(
    private readonly cache: JobResultCache,
    private readonly kbVersion: (userId: string) => Promise<string | null>,
    private readonly cacheScope: (userId: string) => Promise<{ ingestion: string; profile: string | null } | null>,
  ) {}

  async onModuleDestroy(): Promise<void> {
    await this.cache.onModuleDestroy();
  }

  async has(parts: { fileHash: string; userId: string; model: string; mode: string }): Promise<boolean> {
    if (parts.mode !== 'survey') return false; // the worker caches SURVEY results only
    const [kbVersion, scope] = await Promise.all([this.kbVersion(parts.userId), this.cacheScope(parts.userId)]);
    if (kbVersion === null || !scope) return false;
    const key = this.cache.keyFor({ ...parts, kbVersion, ingestionVersion: scope.ingestion, profileVersion: scope.profile });
    return (await this.cache.lookup(key)) !== undefined;
  }
}

export function hashCatalog(catalog: { referenceName: string; name: string; semanticHint?: string }[]): string {
  const normal = catalog.map((t) => `${t.referenceName}|${t.name}|${t.semanticHint ?? ''}`).sort();
  return createHash('sha256').update(JSON.stringify(normal)).digest('hex').slice(0, 24);
}

/**
 * A version of the knowledge base a user's jobs read: their own documents and when each was ingested, and with `orgScope` (kb-scope.ts)
 * their organisation's too, so a change to either stops serving older results. null when it cannot be read.
 */
export async function kbVersionFor(prisma: PrismaClient, userId: string, orgScope?: string | null): Promise<string | null> {
  try {
    const own = await scopeVersion(prisma, userId);
    if (!orgScope) return own;
    return `${own}+org.${await scopeVersion(prisma, orgScope)}`;
  } catch {
    return null;
  }
}

async function scopeVersion(prisma: PrismaClient, scopeKey: string): Promise<string> {
  const rows = await prisma.ingestedDocument.findMany({ where: { scopeKey }, select: { id: true, ingestedAt: true } });
  if (rows.length === 0) return 'no-kb';
  const normal = rows.map((r) => `${r.id}|${new Date(r.ingestedAt).toISOString()}`).sort();
  return createHash('sha256').update(JSON.stringify(normal)).digest('hex').slice(0, 24);
}

/** The version of the running release (its package.json), or null when it cannot be read: then nothing is cached, because
 *  a result could outlive the code that produced it. */
export function releaseVersion(): string | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { readFileSync } = require('node:fs') as typeof import('node:fs');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { join } = require('node:path') as typeof import('node:path');
    const parsed = JSON.parse(readFileSync(join(__dirname, '..', '..', '..', 'package.json'), 'utf8')) as { version?: string };
    return typeof parsed.version === 'string' && parsed.version ? parsed.version : null;
  } catch {
    return null;
  }
}

/** Warning kinds that mean a stage fell short for a transient reason; such a result is not stored, so a rerun can do better. */
const DEGRADED_WARNING_KINDS = new Set(['scoring_failed', 'trace_links_partial', 'items_lost', 'conflict_judgment_skipped']);

export function isDegradedResult(warnings: { kind: string }[] | undefined, figures: { caption_status?: string }[] | undefined): boolean {
  return (warnings ?? []).some((w) => DEGRADED_WARNING_KINDS.has(w.kind)) || (figures ?? []).some((f) => f.caption_status === 'vision_failed');
}
