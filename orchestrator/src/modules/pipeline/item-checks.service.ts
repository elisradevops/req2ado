// The model-backed checks a reviewer asks for on the review tree: retrying a failed enhancement, rescoring, explaining a score, checking a rewrite.
import { BadGatewayException, BadRequestException, GatewayTimeoutException, ConflictException, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import type { PrismaClient } from '@prisma/client';
import { ReviewStore } from './review-store';
import { wasGraded } from './review-edits';
import { IngestionHttpError, type EnhancementPass, type IngestionHttpClient, type RewriteComparison, type ScoreExplanation } from './ingestion-http.client';
import { buildChatContext } from '../chat/chat-context';
import type { DryRunDiffEntry, QualityCategoryStatus, QualityCheckResult, WarningRecord } from '../writeback/dry-run.service';
import { RewriteCheckCache } from './rewrite-check-cache';
import { itemRelatives } from './diff-summary';

/** The job's scoring background as the argument to pass, or none: spread into the call, so a job without one calls as before. */
function scoringBackgroundOf(fileContext: unknown): string[] {
  const text = (fileContext as { scoringText?: unknown } | null | undefined)?.scoringText;
  return typeof text === 'string' && text ? [text] : [];
}

export class ItemChecksService {
  // How a suggestion compares with its item, remembered so reopening it costs no second model call (process-local: an optimisation, not state).
  private readonly rewriteChecks = new RewriteCheckCache<RewriteComparison>();

  constructor(
    private readonly prisma: PrismaClient,
    private readonly ingestionClient: IngestionHttpClient,
    private readonly review: ReviewStore,
  ) {}

  // Re-runs ONE failed optional enhancement pass for a few of the items its
  // warning lists, so a handful of failures doesn't need a whole-job
  // resubmit. The caller sends the ids (a batch at a time) and loops; the
  // server never runs minutes of LLM work inside one request.
  //
  // Same shape as rescoreDiffEntry: the LLM call sits OUTSIDE the version-
  // guarded write (it costs money and can answer differently per call, so a
  // write retry must never re-run it), and the write re-checks, against the
  // freshly-read array, that each item is still the one that was sent --
  // never overwriting an edit made while the call was in flight.
  async retryEnhancement(
    id: string,
    input: { kind: string; pass: EnhancementPass; localIds: string[] },
  ): Promise<{
    dryRunDiff: DryRunDiffEntry[];
    warnings: (WarningRecord | string)[];
    enhanced: string[];
    failed: string[];
    skipped: string[];
  }> {
    const job = await this.prisma.job.findUnique({ where: { id } });
    if (!job) throw new NotFoundException(`Job ${id} not found`);
    if (job.status !== 'diff_ready') {
      throw new ConflictException(`Job ${id} is not in a diff-editable state`);
    }
    const isMatching = (warning: WarningRecord | string): warning is WarningRecord =>
      typeof warning !== 'string' && warning.kind === input.kind && warning.detail?.pass === input.pass;
    const listed = new Set(
      ((job.warnings as (WarningRecord | string)[] | null) ?? []).filter(isMatching).flatMap((w) => w.nodeIds),
    );
    if (listed.size === 0) {
      throw new NotFoundException(`No ${input.kind} warning for the ${input.pass} pass on job ${id}`);
    }
    const notListed = input.localIds.filter((localId) => !listed.has(localId));
    if (notListed.length > 0) {
      throw new BadRequestException(`Not part of this warning: ${notListed.slice(0, 5).join(', ')}`);
    }
    // An entry already written to ADO is skipped by resume, so a rewritten title/description would
    // only change the preview (see assertNotWritten).
    const written = await this.prisma.createdItemMapping.findMany({
      where: { jobId: id, localId: { in: input.localIds } },
      select: { localId: true },
    });
    if (written.length > 0) {
      throw new BadRequestException(
        `Diff entry ${written.slice(0, 5).map((row) => row.localId).join(', ')} was already written to Azure DevOps by an earlier attempt, so it can no longer change`,
      );
    }

    // Phase 1: what to send. Excluded items are left alone (their text won't
    // reach ADO), as is anything that isn't a plain proposed item.
    const diff = (job.dryRunDiff as unknown as DryRunDiffEntry[]) ?? [];
    const byId = new Map(diff.map((entry) => [entry.localId, entry]));
    const parentChain = (entry: DryRunDiffEntry): string => {
      const titles: string[] = [];
      const seen = new Set<string>();
      let current = entry.parentLocalId;
      while (current && !seen.has(current)) {
        seen.add(current);
        const ancestor = byId.get(current);
        if (!ancestor) break;
        titles.push(ancestor.title);
        current = ancestor.parentLocalId;
      }
      return titles.reverse().join(' > ');
    };
    // parent_summary is written from everything underneath a node, so it needs the tree: the titles
    // and descriptions of every descendant Requirement (however deep) and the titles of the direct
    // children (the proposed title is checked against them). Excluded entries are not part of what
    // will be written, so they are not part of what the summary is about either.
    const childrenOf = new Map<string, DryRunDiffEntry[]>();
    for (const candidate of diff) {
      if (candidate.parentLocalId && !candidate.excluded) {
        const siblings = childrenOf.get(candidate.parentLocalId) ?? [];
        siblings.push(candidate);
        childrenOf.set(candidate.parentLocalId, siblings);
      }
    }
    const descendantRequirements = (entry: DryRunDiffEntry): DryRunDiffEntry[] => {
      const found: DryRunDiffEntry[] = [];
      const seen = new Set<string>([entry.localId]);
      const stack = [...(childrenOf.get(entry.localId) ?? [])];
      while (stack.length > 0) {
        const next = stack.pop()!;
        if (seen.has(next.localId)) continue;
        seen.add(next.localId);
        if (next.type === 'Requirement') found.push(next);
        stack.push(...(childrenOf.get(next.localId) ?? []));
      }
      return found.sort((x, y) => diff.indexOf(x) - diff.indexOf(y));
    };
    const isParentPass = input.pass === 'parent_summary';
    // The "With AI review" suggestion passes (owner, 2026-12-23): the answer is offered as the item's pending suggestion, the same slot
    // the run fills (dry-run.service fileReadFieldsOf); the item's own text is never changed. Same items the run offers one for
    // (ingestion suggestions.write_suggestions): a summary for an Epic/Feature with no description and requirements underneath; a
    // rewrite of a Requirement's statement (its first paragraph), the trace after it kept.
    const isSuggestionPass = input.pass === 'summary_suggestions' || input.pass === 'wording_suggestions';
    const firstParagraph = (text: string) => text.split('\n\n', 1)[0];
    // What each item was written from, so a result is only applied if that text is still what is on the
    // item (leaf passes: the description; parent_summary: the title).
    const sentText = new Map<string, string>();
    const skipped: string[] = [];
    const items: {
      id: string;
      text: string;
      type: string;
      context: string;
      requirement_titles?: string[];
      requirement_descriptions?: string[];
      child_titles?: string[];
    }[] = [];
    for (const localId of input.localIds) {
      const entry = byId.get(localId);
      if (!entry || entry.action !== 'create' || entry.excluded || entry.isManual) {
        skipped.push(localId);
        continue;
      }
      if (input.pass === 'summary_suggestions') {
        const requirements = entry.type === 'Epic' || entry.type === 'Feature' ? descendantRequirements(entry) : [];
        if (requirements.length === 0 || entry.description.trim() !== '') {
          skipped.push(localId);
          continue;
        }
        sentText.set(localId, entry.title);
        items.push({
          id: localId,
          text: entry.title,
          type: entry.type,
          context: parentChain(entry),
          requirement_titles: requirements.map((requirement) => requirement.title),
          requirement_descriptions: requirements.map((requirement) => firstParagraph(requirement.description)),
        });
        continue;
      }
      if (input.pass === 'wording_suggestions') {
        if (entry.type !== 'Requirement' || !entry.description.trim()) {
          skipped.push(localId);
          continue;
        }
        sentText.set(localId, entry.description);
        items.push({ id: localId, text: firstParagraph(entry.description), type: entry.type, context: parentChain(entry) });
        continue;
      }
      if (isParentPass) {
        if (entry.type !== 'Epic' && entry.type !== 'Feature') {
          skipped.push(localId);
          continue;
        }
        const requirements = descendantRequirements(entry);
        if (requirements.length === 0) {
          skipped.push(localId); // nothing underneath to summarise
          continue;
        }
        sentText.set(localId, entry.title);
        items.push({
          id: localId,
          text: entry.title,
          type: entry.type,
          context: parentChain(entry),
          requirement_titles: requirements.map((requirement) => requirement.title),
          requirement_descriptions: requirements.map((requirement) => requirement.description),
          child_titles: (childrenOf.get(localId) ?? []).map((child) => child.title),
        });
        continue;
      }
      sentText.set(localId, entry.description);
      items.push({ id: localId, text: entry.description, type: entry.type, context: parentChain(entry) });
    }
    if (items.length === 0) {
      return { dryRunDiff: diff, warnings: (job.warnings as (WarningRecord | string)[] | null) ?? [], enhanced: [], failed: [], skipped };
    }

    // Phase 2: the model call, once.
    let outcome: Awaited<ReturnType<IngestionHttpClient['enhanceItems']>>;
    try {
      outcome = await this.ingestionClient.enhanceItems(input.pass, items, job.userId ?? undefined, job.model ?? undefined);
    } catch (err) {
      if (err instanceof IngestionHttpError) throw new BadGatewayException(err.message);
      throw err;
    }

    // Phase 3: apply under the version/status guard. A pure re-derivation
    // from what it reads on each attempt -- the results above are fixed.
    const passLabel = {
      title_tag: 'title/tag',
      synthesis: 'text synthesis',
      parent_summary: 'parent title/description',
      summary_suggestions: 'summary suggestion',
      wording_suggestions: 'wording suggestion',
    }[input.pass];
    // No review-record events: an AI retry is not a reviewer's decision, so it is saved without a record row.
    return this.review.versionedSave(id, (fresh) => {
      const freshDiff = ((fresh.dryRunDiff as unknown as DryRunDiffEntry[]) ?? []).map((entry) => ({ ...entry }));
      const enhanced: string[] = [];
      const changedSince: string[] = [];
      for (const entry of freshDiff) {
        const result = outcome.results[entry.localId];
        if (!result || !sentText.has(entry.localId)) continue;
        const sentFrom = isParentPass || input.pass === 'summary_suggestions' ? entry.title : entry.description;
        // A suggestion the reviewer has not decided yet (the assistant's, or an earlier one) is never replaced.
        if (entry.excluded || sentFrom !== sentText.get(entry.localId) || (isSuggestionPass && entry.suggestion?.decision === 'pending')) {
          changedSince.push(entry.localId);
          continue;
        }
        if (isSuggestionPass) {
          if (!result.descriptionSuggestion) continue;
          const trace = input.pass === 'wording_suggestions' && entry.description.includes('\n\n') ? entry.description.slice(entry.description.indexOf('\n\n') + 2) : '';
          entry.suggestion = {
            id: `ai-review-${entry.localId}`,
            proposedTitle: null,
            proposedDescription: trace ? `${result.descriptionSuggestion}\n\n${trace}` : result.descriptionSuggestion,
            decision: 'pending',
            createdAt: new Date().toISOString(),
            origin: 'ai_review',
          };
          enhanced.push(entry.localId);
          continue;
        }
        if (result.title) entry.title = result.title;
        // Tags are a Requirement-only attribute everywhere else (editDiffEntry,
        // confirm()), so never set them on an Epic/Feature.
        if (result.tags && entry.type === 'Requirement') entry.tags = result.tags;
        if (isParentPass && result.description && !(entry.tableIds && entry.tableIds.length > 0)) {
          // A node that folded a table has that table's HTML inside its description; replacing the
          // description with the summary would drop it while `tableIds` keeps pointing at content that
          // is no longer there (the "chip with zero content" the ingestion pass already guards). Such a
          // node gets the new title only.
          entry.description = result.description;
          if (entry.proposalAccepted) entry.proposalAccepted = false; // the criteria were proposed for the old text
          if (result.groundingScore != null) entry.groundingScore = result.groundingScore;
          // The score (if any) judged the OLD text -- same stale marking as a manual edit.
          if (wasGraded(entry)) entry.qualityStale = true;
        }
        if (input.pass === 'synthesis' && result.description) {
          entry.description = result.description;
          if (entry.proposalAccepted) entry.proposalAccepted = false; // the criteria were proposed for the old text
          if (result.groundingScore != null) entry.groundingScore = result.groundingScore;
          // The score (if any) judged the OLD text -- same stale marking as a manual edit.
          if (wasGraded(entry)) entry.qualityStale = true;
        }
        enhanced.push(entry.localId);
      }
      const done = new Set(enhanced);
      const freshWarnings = (fresh.warnings as (WarningRecord | string)[] | null) ?? [];
      const nextWarnings: (WarningRecord | string)[] = [];
      for (const warning of freshWarnings) {
        if (!isMatching(warning)) {
          nextWarnings.push(warning);
          continue;
        }
        const remaining = warning.nodeIds.filter((localId) => !done.has(localId));
        if (remaining.length === 0) continue;
        if (remaining.length === warning.nodeIds.length) {
          nextWarnings.push(warning);
          continue;
        }
        nextWarnings.push({
          ...warning,
          nodeIds: remaining,
          raw:
            input.kind === 'enhancement_call_failed'
              ? `The ${passLabel} enhancement call failed for ${remaining.length} item(s) -- those kept their existing text.`
              : `The ${passLabel} enhancement response omitted ${remaining.length} item(s) -- those kept their existing text.`,
        });
      }
      const attemptedFailed = items.map((item) => item.id).filter((localId) => !done.has(localId) && !changedSince.includes(localId));
      return {
        data: { dryRunDiff: freshDiff as any, warnings: nextWarnings as any },
        events: () => [],
        result: { dryRunDiff: freshDiff, warnings: nextWarnings, enhanced, failed: attemptedFailed, skipped: [...skipped, ...changedSince] },
      };
    }, `Job ${id}'s review tree was changed by another request while this retry was being applied -- please retry.`);
  }

  // CR-7d rescore: re-judges ONE Requirement entry's CURRENT description
  // (post-edit) via ingestion's /score-item -- passes a forced rubric (see
  // resolveCategoryChecklist below) so a category-by-category delta is a
  // like-for-like comparison, not two different rubrics (see
  // IngestionHttpClient.scoreItem's own docstring). Throws (never silently
  // no-ops) on ingestion failure -- the caller (frontend) is responsible for
  // reverting its own optimistic "Re-checking" UI state back to Stale; this
  // method never writes a fabricated fresh score on failure.
  async rescoreDiffEntry(id: string, localId: string): Promise<DryRunDiffEntry[]> {
    // SWEEP.md 8a: this read is deliberately NOT the version-guarded one.
    // It exists only to validate the request and gather the LLM call's
    // context (userId/model/category checklist) -- i.e. to decide whether
    // to spend an ingestion /score-item call at all. The guarded read
    // happens inside mutateDiffVersioned below, and every check made here
    // is re-made there against the freshly-read array. The LLM call must
    // sit OUTSIDE the retried region: it costs money, takes seconds, and
    // can return a different score per invocation, so re-running it per
    // retry would make the persisted number depend on retry luck.
    const job = await this.prisma.job.findUnique({ where: { id } });
    if (!job) throw new NotFoundException(`Job ${id} not found`);
    if (job.status !== 'diff_ready') {
      throw new ConflictException(`Job ${id} is not in a diff-editable state`);
    }
    const diff = (job.dryRunDiff as unknown as DryRunDiffEntry[]) ?? [];
    const index = diff.findIndex((entry) => entry.localId === localId);
    if (index === -1) throw new NotFoundException(`Diff entry ${localId} not found`);
    if (diff[index].action !== 'create') {
      throw new BadRequestException('only create entries can be rescored');
    }
    if (diff[index].type !== 'Requirement') {
      throw new BadRequestException('only Requirement entries can be rescored');
    }
    // DESIGN.md §11.4.4 flags persisting the document-wide category_checklist
    // (resolved once at ingestion from the highest-similarity KB citation,
    // llm_leveling.py:1708-1714) as a prerequisite -- without it, a rescore
    // could come back with different categoryScores KEYS, comparing two
    // different rubrics. A same-job sibling Requirement's own already-
    // persisted qualityCategoryScores achieves the identical guarantee
    // without a new column: _score_all_requirements resolves ONE checklist
    // per whole-document scoring pass and applies it to every Requirement
    // node in that pass, so any sibling that scored successfully carries the
    // SAME key set this job actually used. Falls back to this entry's own
    // keys first (the common case), then any scored sibling's (this entry's
    // own scoring entry failed to parse but the document-wide pass still
    // succeeded for others), then null (scoring failed for the whole
    // document -- nothing to reuse either way, same failure mode a
    // persisted-but-never-written column would also hit).
    const categoryChecklist = this.resolveCategoryChecklist(diff, index);
    // A checklist with no quality category (only the completeness gate, which every checklist carries) has no score to compute: the
    // overall score is the mean of the quality categories. Said as such, before any model call, instead of a failed rescore.
    const noQualityCategories = (keys: string[] | null | undefined): boolean =>
      Array.isArray(keys) && keys.length > 0 && keys.every((key) => key === 'completeness_as_requirement');
    if (noQualityCategories(categoryChecklist)) throw ItemChecksService.noQualityCategoriesError();
    // The exact text the LLM is about to judge. Re-checked against the
    // freshly-read array inside the mutator below: the /score-item call takes
    // seconds, and a concurrent editDiffEntry landing in that window would
    // otherwise have this score written against text it never saw, with
    // qualityStale: false -- laundering a stale number as fresh, the very
    // thing DESIGN.md §11.4.4 forbids.
    const scoredDescription = diff[index].description;
    let result: {
      qualityScore: number | null;
      qualityIssues: string[];
      qualityCategoryScores: Record<string, number> | null;
      qualityCategoryStatus: QualityCategoryStatus | null;
      qualityConfidence: string | null;
      qualityChecks?: QualityCheckResult[] | null;
      qualityCategoryWeights?: Record<string, number> | null;
      qualityFailedCategories?: string[] | null;
    };
    try {
      result = await this.ingestionClient.scoreItem(
        scoredDescription,
        categoryChecklist,
        job.userId ?? undefined,
        job.model ?? undefined,
        // The model grades the item with its parents and children, as the job did (owner rule, 2026-12-16).
        itemRelatives(diff, localId),
        // ...and with the same background about the file, when the job has one.
        ...scoringBackgroundOf(job.fileContext),
      );
    } catch (err) {
      // Preserve the real reason (a real ingestion 5xx/timeout/etc.) instead
      // of letting a bare IngestionHttpError reach NestJS's default filter,
      // which would mask it behind a generic, undiagnosable 500 -- this
      // route is the first diff-mutation route with an inline external HTTP
      // dependency in its request/response cycle, so this gap was never hit
      // by editDiffEntry/addDiffEntry (pure DB/array operations, nothing to
      // fail this way).
      if (err instanceof IngestionHttpError) {
        throw new BadGatewayException({
          statusCode: 502,
          message: err.message,
          error: 'Bad Gateway',
          ...(err.traceback ? { upstreamTraceback: err.traceback } : {}),
        });
      }
      throw err;
    }
    // A 200 response with quality_score: null is a REAL, documented outcome
    // (score_single_requirement_text returns it whenever the LLM response
    // is missing/malformed for this one item -- the exact same tolerant-
    // parse path the batch scorer already warns on) -- not a network
    // failure, but still a failed rescore from this entry's point of view.
    // Writing it through unconditionally would silently destroy the last
    // real score and clear qualityStale, directly violating DESIGN.md
    // §11.4.4: "a failed rescore must never launder a stale number into a
    // fresh-looking one." Throw instead so the caller's existing
    // catch-and-revert-to-Stale path (NodeDetailPanel.tsx's
    // handleRescoreClick) handles this exactly like any other failure --
    // the entry (and its qualityStale flag) stays untouched.
    // A check-graded answer with no graded category (pending in ADO, reviewer, not judged) has no overall number by design: its check
    // results are the fresh judgment, so it is stored like any other.
    if (result.qualityScore == null && result.qualityChecks == null) {
      if (noQualityCategories(Object.keys(result.qualityCategoryScores ?? {}))) throw ItemChecksService.noQualityCategoriesError();
      throw new BadGatewayException('Rescore did not return a usable score -- the item was left unchanged.');
    }
    // result.qualityConfidence is only typed as `string | null` on
    // IngestionHttpClient.scoreItem's return type -- ingestion's own parsing
    // guarantees the 'high'/'medium'/'low' vocabulary today, but casting
    // straight to the literal union below would let an unexpected value
    // (e.g. a differently-cased string) silently pass through and later be
    // read by isFlaggedDiffEntry as "not low", a silently unflagged item.
    // Narrow at runtime instead of casting, falling back to null.
    const rescoredQualityConfidence =
      result.qualityConfidence === 'high' || result.qualityConfidence === 'medium' || result.qualityConfidence === 'low'
        ? result.qualityConfidence
        : null;
    // qualityCategoryChecklist (the org's own checklist citation text per
    // category, see ingestion's quality_category_checklist docstring,
    // app.workitem.model) is deliberately NOT overwritten here -- the
    // spread above carries the entry's EXISTING map through untouched.
    // ingestion's /score-item route has no access to the raw KB checklist
    // text at all (only category NAMES, via categoryChecklist above, reused
    // as this rescore's fixed rubric) so there is nothing fresher to write.
    // Reusing the old map is still correct, not stale: resolveCategoryChecklist
    // guarantees this rescore is judged against the SAME category key set,
    // so whichever keys already had a matched citation still do.
    // Re-validate against the FRESHLY-read array, not the phase-1 one: a
    // retry must never apply this score to a localId that no longer exists
    // or to an entry another client meanwhile turned into a non-create /
    // non-Requirement. resolveCategoryChecklist is deliberately NOT
    // re-resolved here -- it fixed the rubric the already-returned score
    // was judged against, and re-resolving it against a fresh array could
    // pick a different sibling's key set, which is exactly the "two
    // different rubrics" hazard its own doc comment above exists to stop.
    return this.review.mutateDiff(id, (freshDiff) => {
      const freshIndex = freshDiff.findIndex((entry) => entry.localId === localId);
      if (freshIndex === -1) throw new NotFoundException(`Diff entry ${localId} not found`);
      if (freshDiff[freshIndex].action !== 'create') {
        throw new BadRequestException('only create entries can be rescored');
      }
      if (freshDiff[freshIndex].type !== 'Requirement') {
        throw new BadRequestException('only Requirement entries can be rescored');
      }
      if (freshDiff[freshIndex].description !== scoredDescription) {
        throw new ConflictException(
          'The description changed while the rescore was in flight -- the item was left unchanged.',
        );
      }
      freshDiff[freshIndex] = {
        ...freshDiff[freshIndex],
        qualityScore: result.qualityScore,
        qualityIssues: result.qualityIssues,
        qualityCategoryScores: result.qualityCategoryScores,
        // A property of this judgment of this text, like the scores themselves: never carried over from the pre-edit text.
        qualityCategoryStatus: result.qualityCategoryStatus,
        // Like the status: what THIS judgment of THIS text found, never the pre-edit text's check results.
        qualityChecks: result.qualityChecks ?? null,
        qualityCategoryWeights: result.qualityCategoryWeights ?? null,
        qualityFailedCategories: result.qualityFailedCategories ?? null,
        // Overwritten unconditionally, unlike qualityCategoryChecklist above:
        // confidence is a property of THIS judgment of THIS text, so carrying
        // the pre-edit value forward would be exactly the stale-number
        // laundering DESIGN.md §11.4.4 forbids. The no-score-and-no-checks
        // guard above already rejected the failed-rescore case, so reaching
        // here means we have a real fresh judgment to write.
        qualityConfidence: rescoredQualityConfidence,
        qualityStale: false,
      };
      return freshDiff;
    });
  }

  /**
   * Why an item got the scores it did: one short reason per low category, from the rubric the item was graded against (the user's knowledge
   * base, as they pinned it, or the built-in rubric with its design philosophy) and from where the item sits in the document. Read-only, and
   * available for any job: the scores are stored with the entry.
   */
  async explainScore(id: string, localId: string, options: { categories?: string[] }): Promise<ScoreExplanation> {
    const job = await this.prisma.job.findUnique({ where: { id } });
    if (!job) throw new NotFoundException(`Job ${id} not found`);
    const diff = (job.dryRunDiff as unknown as DryRunDiffEntry[]) ?? [];
    const entry = diff.find((e) => e.localId === localId);
    if (!entry) throw new NotFoundException(`Diff entry ${localId} not found`);
    if (!entry.qualityCategoryScores || Object.keys(entry.qualityCategoryScores).length === 0) {
      throw new BadRequestException('this entry has no category scores to explain');
    }
    try {
      return await this.ingestionClient.explainScores({
        title: entry.title,
        description: entry.description,
        type: entry.type,
        categoryScores: entry.qualityCategoryScores as Record<string, number>,
        ...(options.categories?.length ? { categories: options.categories } : {}),
        context: buildChatContext(diff as never, entry as never, job as never),
        userId: job.userId ?? undefined,
        model: job.model ?? undefined,
      });
    } catch (err) {
      if (err instanceof IngestionHttpError) {
        // Keep the kind of failure: a refusal is the caller's (400), a timeout is a timeout (504), anything else a bad gateway (502).
        if (err.status === 400) throw new BadRequestException(err.message);
        if (err.status === 504) throw new GatewayTimeoutException(err.message);
        throw new BadGatewayException({ statusCode: 502, message: err.message, error: 'Bad Gateway', ...(err.traceback ? { upstreamTraceback: err.traceback } : {}) });
      }
      throw err;
    }
  }

  /**
   * Judges a proposed rewrite of one Requirement against the entry as it is now, before the user applies it: both texts are scored
   * in one model call under the entry's own categories, and the deterministic warnings come with it. Read-only: the diff is not
   * touched, so nothing here can launder a score into the entry.
   */
  async checkRewrite(
    id: string,
    localId: string,
    proposal: { proposedTitle?: string | null; proposedDescription: string; warningsOnly?: boolean },
    // Aborted when the browser leaves before the answer: the call to ingestion (a model call) is stopped with it.
    signal?: AbortSignal,
  ): Promise<RewriteComparison> {
    const job = await this.prisma.job.findUnique({ where: { id } });
    if (!job) throw new NotFoundException(`Job ${id} not found`);
    if (job.status !== 'diff_ready') throw new ConflictException(`Job ${id} is not in a diff-editable state`);
    const diff = (job.dryRunDiff as unknown as DryRunDiffEntry[]) ?? [];
    const index = diff.findIndex((entry) => entry.localId === localId);
    if (index === -1) throw new NotFoundException(`Diff entry ${localId} not found`);
    if (diff[index].type !== 'Requirement') throw new BadRequestException('only Requirement entries can be checked');
    if (!proposal.proposedDescription?.trim()) throw new BadRequestException('the proposed description must not be blank');
    // A scored comparison that was already answered for these exact texts is not asked again (warnings-only answers are free and not kept).
    const cacheKey = RewriteCheckCache.key({
      jobId: id,
      localId,
      title: diff[index].title,
      description: diff[index].description,
      proposedTitle: proposal.proposedTitle ?? null,
      proposedDescription: proposal.proposedDescription,
    });
    if (!proposal.warningsOnly) {
      const hit = this.rewriteChecks.get(cacheKey);
      if (hit) return hit;
    }
    try {
      const result = await this.ingestionClient.compareRewrite(
        { title: diff[index].title, description: diff[index].description },
        { title: proposal.proposedTitle ?? null, description: proposal.proposedDescription },
        this.resolveCategoryChecklist(diff, index),
        job.userId ?? undefined,
        job.model ?? undefined,
        { ...(proposal.warningsOnly ? { warningsOnly: true } : {}), relatives: itemRelatives(diff, localId), ...(signal ? { signal } : {}) },
      );
      // Only an answer that carries a score is kept: one without (the scorer did not answer) is worth asking again.
      if (!proposal.warningsOnly && result.delta !== null) this.rewriteChecks.set(cacheKey, result);
      return result;
    } catch (err) {
      if (err instanceof IngestionHttpError) {
        throw new BadGatewayException({
          statusCode: 502,
          message: err.message,
          error: 'Bad Gateway',
          ...(err.traceback ? { upstreamTraceback: err.traceback } : {}),
        });
      }
      throw err;
    }
  }

  /**
   * Whether an entry carries a judgment its text can make stale: an overall score, or check results (a check-graded item with no graded
   * category has no overall number, but its grades still judged this text).
   */
  private static noQualityCategoriesError(): UnprocessableEntityException {
    return new UnprocessableEntityException({
      statusCode: 422,
      code: 'no_quality_categories',
      message:
        'No quality score for this job: its checklist has no quality category to score against (only the check that the text is a ' +
        'requirement). The item and its last score are unchanged.',
    });
  }

  private resolveCategoryChecklist(diff: DryRunDiffEntry[], index: number): string[] | null {
    // The list an item was assessed against is its scored categories AND the ones assessed without a score (not applicable,
    // insufficient evidence): leaving those out would rescore against a shorter list and silently drop them from the rubric.
    const assessed = (entry: DryRunDiffEntry): string[] => [
      ...Object.keys(entry.qualityCategoryScores ?? {}),
      ...Object.keys(entry.qualityCategoryStatus ?? {}),
    ];
    if (diff[index].qualityCategoryScores) return assessed(diff[index]);
    const sibling = diff.find(
      (entry, i) => i !== index && entry.type === 'Requirement' && entry.qualityCategoryScores,
    );
    return sibling ? assessed(sibling) : null;
  }
}
