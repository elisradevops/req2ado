import { Injectable } from '@nestjs/common';
import { createHash } from 'crypto';
import type { McpClient, AdoRequestCredential } from '../pipeline/mcp.client';
import type { IngestionHttpClient } from '../pipeline/ingestion-http.client';
import type { IdempotencyService } from './idempotency.service';
import { mapWithConcurrency } from '../pipeline/map-with-concurrency';
import { withoutAiLabel } from '../pipeline/description-html';

/**
 * Closes the "pre-existing work items not created by this app are
 * invisible to reuse/dedup" gap (docs/handoff.md's code-review §8): both
 * IdempotencyMapping and the Chroma dedup vector store were previously
 * populated ONLY inside JobsService.confirm(), right after THIS app
 * creates a work item — an item an engineer created manually in ADO before
 * ever running req2ado had no way to be recognized, and submitting a
 * document describing it would silently create a true duplicate.
 *
 * This service queries an area path's EXISTING work items directly from
 * ADO and seeds both mechanisms from their real content, so a subsequent
 * req2ado submission recognizes the overlap as `reuse` (exact-hash) or
 * `dedup_skip` (embedding similarity), exactly as if req2ado had created
 * those items itself.
 */
export interface BackfillResult {
  scanned: number;
  seeded: number;
  skipped: number;
  skippedReasons: Record<string, number>;
  /** Set only when the embedding-similarity index could not be updated: the exact-hash seeding still stands. */
  dedupUpsertFailed?: boolean;
  /** Set when the embedding service REFUSED the upsert (4xx: no usable connection for the user): retrying cannot help. */
  dedupUpsertRefused?: boolean;
}

// Only Epic/Feature/Requirement-CATEGORY items are ever created by req2ado's
// own taxonomy (WorkItemType in ingestion/app/workitem/model.py) --
// backfilling a Bug, Task, or any other real-world work item type from the
// same area path would seed false-positive matches against content req2ado
// would never have generated itself.
//
// Confirmed real bug (fixed here): this used to be a fixed
// Set(['Epic','Feature','Requirement']) checked directly against item.type,
// which is the REAL ADO System.WorkItemType name -- 'Requirement' is only
// the literal type name on the CMMI process template. Agile's
// Requirement-category type is 'User Story', Scrum's is 'Product Backlog
// Item', Basic's is 'Issue' -- on any non-CMMI project every pre-existing
// item was silently skipped ('unsupported type'), so the dedup store was
// never seeded from real ADO content. Resolved per-call via the same
// discoverWorkItemTypeCategories concept jobs.service.ts's confirm() and
// pipeline.worker.ts's crossJob resolution already use -- see those for the
// full category-vs-real-type-name explanation.
async function resolveBackfillableRealTypes(
  mcpClient: McpClient,
  project: string,
  credential: AdoRequestCredential | undefined,
): Promise<Map<string, string>> {
  // Fail OPEN, never closed: this used to be a pure/static Set with zero
  // network dependency -- discoverWorkItemTypeCategories throwing (custom
  // process template, transient ADO/network blip) must not abort the whole
  // backfill call, nor silently disable it forever via maybeBackfillAreaPath's
  // own catch (pipeline.worker.ts). Falls back to the exact pre-fix
  // CMMI-shaped set so a failure here degrades to old behavior, not zero
  // behavior.
  try {
    const categories = await mcpClient.discoverWorkItemTypeCategories(project, credential);
    // real type name -> the kind it is a category of (Epic / Feature / Requirement)
    return new Map(Object.entries(categories).map(([category, realName]) => [realName, category]));
  } catch (error) {
    // eslint-disable-next-line no-console -- operational visibility for a best-effort path, not app logging
    console.error(`Backfill: discoverWorkItemTypeCategories failed for project ${project}, falling back to CMMI-shaped defaults:`, error);
    return new Map([['Epic', 'Epic'], ['Feature', 'Feature'], ['Requirement', 'Requirement']]);
  }
}

// Ingestion answers 502 'the embedding service answered <status>' when the embedding service refuses or fails; 4xx is a refusal.
function isEmbeddingRefusal(error: unknown): boolean {
  const status = /answered (\d{3})/.exec(error instanceof Error ? error.message : '')?.[1];
  return status !== undefined && Number(status) >= 400 && Number(status) < 500;
}

// ADO's System.Description is rich-text HTML (e.g. "<p>...</p>\n"), unlike
// req2ado's own generated node descriptions (always plain text). Confirmed
// real gap: embedding raw HTML on this seed side against always-plain text
// on the check side silently cost ~2.5 similarity points on every
// comparison -- byte-identical text scored 0.975 instead of 1.0 cosine
// similarity. Stripped only for the dedup embedding text below -- the
// sourceHash a few lines down must stay on the untouched raw text, or
// every existing IdempotencyMapping row keyed on the old (HTML-included)
// hash would silently stop matching.
//
// Exported so dry-run.service.ts's diffOneNode can strip node.description
// with this SAME function before running its own dedup-similarity check --
// see that call site's own comment for the asymmetry this closes.
export function stripHtmlTags(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

// The entities a requirements document carries in ADO's HTML (a pasted "3.3&nbsp;V" is the usual one). Without decoding, the embedding saw
// the literal text "&nbsp;" in place of a space. Decoded in ONE pass, after the tags are gone: an escaped entity ("&amp;lt;") stays what the
// author wrote, and a decoded "<b>" is text, not a tag. An entity not listed here is left as it is.
const NAMED_HTML_ENTITIES: Record<string, string> = {
  nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'",
  deg: '\u00b0', plusmn: '\u00b1', micro: '\u00b5', times: '\u00d7', divide: '\u00f7', le: '\u2264', ge: '\u2265', ne: '\u2260',
  ndash: '\u2013', mdash: '\u2014', hellip: '\u2026', lsquo: '\u2018', rsquo: '\u2019', ldquo: '\u201c', rdquo: '\u201d',
  copy: '\u00a9', reg: '\u00ae', trade: '\u2122', ohm: '\u03a9', minus: '\u2212',
};

function decodeHtmlEntities(text: string): string {
  return text.replace(/&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-zA-Z][a-zA-Z0-9]{1,9}));/g, (whole, dec?: string, hex?: string, name?: string) => {
    if (name !== undefined) return NAMED_HTML_ENTITIES[name] ?? NAMED_HTML_ENTITIES[name.toLowerCase()] ?? whole;
    const code = dec !== undefined ? Number(dec) : parseInt(hex as string, 16);
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : whole;
  });
}

// One item's outcome from the concurrent per-item worker below -- kept as
// a plain data record (not a direct shared-counter mutation) so the worker
// function has no shared-state side effects; the counts/skippedReasons/
// dedupUpsertItems accumulation happens afterward in one sequential pass
// over the settled (order-preserved) results.
type ItemOutcome =
  | { kind: 'skipped'; reason: string }
  | { kind: 'seeded'; itemId: string; text: string; title: string; areaPath: string; typeCategory: string };

@Injectable()
export class BackfillService {
  constructor(
    private readonly mcpClient: McpClient,
    private readonly ingestionClient: IngestionHttpClient,
    private readonly idempotencyService: IdempotencyService,
    // Same writeConcurrency-style default used elsewhere in this pipeline
    // (JobsService, DryRunService) -- lower priority here since backfill is
    // an occasional admin operation, not a hot path, but every item's
    // idempotency lookup is independent of every other item's, so there is
    // no reason to run them one at a time.
    private readonly concurrency: number = 8,
  ) {}

  async backfillAreaPath(areaPath: string, credential?: AdoRequestCredential, userId?: string): Promise<BackfillResult> {
    const project = areaPath.split('\\')[0];
    const ids = await this.mcpClient.queryIds({ 'System.AreaPath': areaPath }, project, credential);
    const result: BackfillResult = { scanned: 0, seeded: 0, skipped: 0, skippedReasons: {} };
    if (ids.length === 0) {
      return result;
    }

    const items = await this.mcpClient.getWorkItemsBatch(ids, credential);
    result.scanned = items.length;
    if (items.length === 0) {
      return result;
    }

    const backfillableRealTypes = await resolveBackfillableRealTypes(this.mcpClient, project, credential);

    const settled = await mapWithConcurrency(items, this.concurrency, async (item): Promise<ItemOutcome> => {
      const typeCategory = backfillableRealTypes.get(item.type);
      if (typeCategory === undefined) {
        return { kind: 'skipped', reason: 'unsupported type' };
      }
      // A Removed item is gone from the user's point of view; a Closed one is not (it still exists, and a new requirement that
      // restates it is a duplicate of it like any other).
      if (item.fields['System.State']?.toLowerCase() === 'removed') {
        return { kind: 'skipped', reason: 'removed' };
      }
      // Prefer Description (matches what confirm() actually writes as the
      // hashed/embedded content for a req2ado-created item); a manually
      // created item may have left Description blank, in which case Title
      // is the only real content available.
      // Without the AI label req2ado adds to what it writes: the same sentence in every item would pull their embeddings together.
      const description = withoutAiLabel(item.fields['System.Description'] ?? '') || item.fields['System.Title'];
      if (!description) {
        return { kind: 'skipped', reason: 'no title or description' };
      }
      // Stripped once, reused for both the seeded text below and this
      // fallback -- title and text must contain the SAME text when Title
      // is blank, or the title/description blend mixes HTML-laden and
      // HTML-stripped embeddings of the same content (confirmed real bug:
      // that reintroduces the ~2.5-similarity-point HTML-noise penalty
      // stripHtmlTags exists to eliminate).
      const strippedDescription = stripHtmlTags(description);
      // Falls back to the (already-stripped) description itself in the
      // rare case Title is blank -- keeps the title/description blend a
      // no-op (same text both sides) rather than blending against an
      // empty string.
      const title = item.fields['System.Title'] || strippedDescription;

      // Confirmed real bug (fixed here): queryIds now matches the whole
      // area-path SUBTREE (WIQL UNDER, not exact match -- see realAdo.ts's
      // buildWiqlQuery), so `item` can legitimately live under a NESTED
      // area path (e.g. requested 'Project\Parent', item actually under
      // 'Project\Parent\Child'). Both the idempotency row and the dedup
      // vector-store entry are scoped by exact area-path string match
      // (IdempotencyMapping's compound key; ChromaVectorStore's per-area-
      // path collection), so seeding under the outer `areaPath` param
      // instead of the item's own real area path means a later job
      // submitted against 'Project\Parent\Child' never finds this entry --
      // the exact bug this backfill exists to prevent, just for any
      // subtree area path other than the one literally requested. Falls
      // back to the requested `areaPath` only if System.AreaPath is ever
      // missing (defensive; ADO always returns it for a real work item).
      const itemAreaPath = item.fields['System.AreaPath'] || areaPath;

      // Same scheme as ingestion's fidelity_hash (sha256 of the exact
      // description text) so a document whose content matches this
      // manually-created item verbatim resolves to 'reuse', not 'create'.
      const sourceHash = createHash('sha256').update(description).digest('hex');
      const existing = await this.idempotencyService.lookup(sourceHash, itemAreaPath);
      if (existing === null) {
        try {
          await this.idempotencyService.record(sourceHash, itemAreaPath, item.id);
        } catch (error) {
          // Two distinct manual items sharing byte-identical description
          // text (or a race against a concurrent backfill run) would
          // violate the (sourceHash, areaPath) unique constraint -- never
          // let one collision abort the whole batch.
          // eslint-disable-next-line no-console -- operational visibility for a best-effort path, not app logging
          console.error(`Backfill: idempotency record failed for item ${item.id}:`, error);
        }
      }

      return { kind: 'seeded', itemId: String(item.id), text: strippedDescription, title, areaPath: itemAreaPath, typeCategory };
    });

    // Preserve the exact pre-parallelization failure semantics: an
    // unguarded idempotencyService.lookup throwing previously propagated
    // straight out of the sequential loop, aborting the whole backfill call.
    // mapWithConcurrency instead captures a per-item exception into a
    // rejected result rather than letting it propagate on its own --
    // re-throw the first one here so a DB failure still fails the call
    // exactly as it did before, instead of silently dropping that item.
    const firstError = settled.find((r) => r.status === 'rejected');
    if (firstError && firstError.status === 'rejected') {
      throw firstError.reason;
    }

    const dedupUpsertItems: { itemId: string; text: string; title: string; areaPath: string; typeCategory: string }[] = [];
    for (const r of settled as { status: 'fulfilled'; value: ItemOutcome }[]) {
      const outcome = r.value;
      if (outcome.kind === 'skipped') {
        result.skipped += 1;
        result.skippedReasons[outcome.reason] = (result.skippedReasons[outcome.reason] ?? 0) + 1;
      } else {
        result.seeded += 1;
        dedupUpsertItems.push({ itemId: outcome.itemId, text: outcome.text, title: outcome.title, areaPath: outcome.areaPath, typeCategory: outcome.typeCategory });
      }
    }

    if (dedupUpsertItems.length > 0) {
      try {
        // The submitting user: ingestion embeds with that user's own Open WebUI connection, and without it the call is
        // refused (401) every time.
        await this.ingestionClient.upsertDedupEntriesBatch(dedupUpsertItems, ...(userId ? [userId] : []));
      } catch (error) {
        // A refusal (the user has no usable model connection) is permanent: reporting it as a failure to retry would make every
        // job re-scan the whole area path for nothing. Anything else (unavailable, timed out) is worth another try.
        if (isEmbeddingRefusal(error)) result.dedupUpsertRefused = true;
        else result.dedupUpsertFailed = true;
        // Same fail-open philosophy as confirm()'s own dedup upsert: a
        // batch failure here only means these items won't be caught by
        // FUTURE embedding-similarity dedup checks -- it must not fail the
        // exact-hash idempotency seeding above, which already succeeded.
        // eslint-disable-next-line no-console -- operational visibility for a best-effort path, not app logging
        console.error(`Backfill: dedup batch upsert failed for ${dedupUpsertItems.length} item(s):`, error);
      }
    }

    return result;
  }
}
