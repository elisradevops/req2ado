// The one place a review is saved and checked before saving: the versioned read-check-save-retry loop, the review record written with it, and
// the refusal to change what is already in Azure DevOps.
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import type { Prisma, Job, PrismaClient } from '@prisma/client';
import type { DryRunDiffEntry, WarningRecord } from '../writeback/dry-run.service';
import { reviewActor, reviewChanges, reviewRows, type ReviewEvent } from './review-log';

// SWEEP.md 8a -- how many times mutateDiffVersioned() re-reads and
// re-applies a mutation that lost its optimistic-concurrency race. Two
// concurrent human reviewers collide on a single attempt with vanishing
// probability; three consecutive losses means something pathological (a hot
// write loop, an automation storm), where a 409 telling the caller to back
// off is more honest than spinning.
const DIFF_WRITE_MAX_ATTEMPTS = 3;
// The refusal of assertNotWritten / assertNoneWritten: one text for both.
const alreadyWrittenMessage = (localId: string): string =>
  `Diff entry ${localId} was already written to Azure DevOps by an earlier attempt, so it can no longer change`;

export class ReviewStore {
  constructor(private readonly prisma: PrismaClient) {}

  // SWEEP.md 8a -- the one optimistic-concurrency guard shared by all five
  // dryRunDiff mutation endpoints (setDiffEntryExcluded, editDiffEntry,
  // rescoreDiffEntry, addDiffEntry, moveDiffEntry). Each of them previously
  // did findUnique -> mutate the array in JS -> update({ where: { id } }),
  // so two clients editing DIFFERENT nodes both read the same array, each
  // wrote back their own full copy, and the later write silently discarded
  // the earlier one -- with both callers getting a 200. The conditional
  // updateMany below closes that window the same way confirm()'s atomic
  // status claim does: the where-clause is evaluated by Postgres as part of
  // the single UPDATE, so a write whose read is already stale matches zero
  // rows instead of clobbering.
  //
  // On count === 0 this RE-READS and RE-APPLIES rather than 409ing the
  // caller. These five mutations are per-node and disjoint, so the
  // overwhelmingly common collision -- two clients on two different nodes,
  // the exact scenario the SWEEP item names -- has no semantic conflict at
  // all and both edits genuinely should land. That is also already the
  // product's stated policy: JobDetail.tsx's handleBulkExclude serializes
  // its calls precisely so every edit lands (see its own comment), and none
  // of the frontend's diff-mutation handlers branch on status code, so a
  // 409 would surface as an indistinguishable generic toast and force the
  // user to redo the edit by hand. Same-node collisions still resolve
  // last-writer-wins after the retry, exactly as they do today -- so this
  // strictly dominates the previous behavior and makes no case worse.
  //
  // CONTRACT: `mutate` may be called more than once. It MUST be a pure
  // re-derivation from the `diff`/`job` it is handed on that attempt --
  // never a closure over a previous attempt's array, and never carrying an
  // external side effect. rescoreDiffEntry's ingestion /score-item call is
  // deliberately hoisted OUT of its mutator for exactly this reason (an
  // LLM call re-run per retry would re-bill and could persist a different
  // score depending on retry luck). A validation throw from `mutate` is
  // final and stops retrying, which is correct: it was evaluated against a
  // freshly-read array.
  mutateDiff(
    id: string,
    mutate: (diff: DryRunDiffEntry[], job: Job) => DryRunDiffEntry[],
  ): Promise<DryRunDiffEntry[]> {
    return this.versionedSave(id, (job) => {
      const diff = (job.dryRunDiff as unknown as DryRunDiffEntry[]) ?? [];
      // Copied first: a mutator may change the entries it was given.
      const before = structuredClone(diff);
      const next = mutate(diff, job);
      return { data: { dryRunDiff: next as any }, events: () => reviewChanges({ diff: before }, { diff: next }), result: next };
    }, `Job ${id}'s review tree was changed by another request while this edit was being applied -- please retry.`);
  }

  // The one read-check-save-retry loop of the review. `attempt` is pure and may run up to three times on fresh reads; a throw from it is
  // final. `data` is what to store (the version bump is added here), `events` what the review record says about it.
  async versionedSave<T>(
    id: string,
    attempt: (job: Job) => { data: Prisma.JobUpdateManyMutationInput; events: () => ReviewEvent[]; result: T },
    lostRaceMessage: string,
  ): Promise<T> {
    for (let count = 1; count <= DIFF_WRITE_MAX_ATTEMPTS; count += 1) {
      const job = await this.prisma.job.findUnique({ where: { id } });
      if (!job) throw new NotFoundException(`Job ${id} not found`);
      if (job.status !== 'diff_ready') {
        throw new ConflictException(`Job ${id} is not in a diff-editable state`);
      }
      const { data, events, result } = attempt(job);
      const written = await this.saveReviewed(job, {
        // `status: 'diff_ready'` belongs on the WRITE, not just on the read above: the read is check-then-act, so without it a mutation
        // whose read happened before confirm() atomically claimed status:'writing' could still match on diffVersion alone and clobber
        // confirm()'s post-ADO dryRunDiff refresh (which deliberately does NOT bump diffVersion -- see schema.prisma's diffVersion
        // comment) with a stale array. On count === 0 the retry loop re-reads, sees the new status, and throws not-diff-editable.
        where: { id, status: 'diff_ready', diffVersion: job.diffVersion },
        data: { ...data, diffVersion: { increment: 1 } },
      }, events);
      if (written.count === 1) return result;
    }
    throw new ConflictException(lostRaceMessage);
  }

  // A versioned save of the review, with what it changed written to the review record in the same transaction: no unrecorded decisions.
  // Without a signed-in person (the workers) or a change to record, it is the plain guarded update.
  async saveReviewed(
    job: Job,
    args: Prisma.JobUpdateManyArgs,
    events: () => ReviewEvent[],
  ): Promise<{ count: number }> {
    const actor = reviewActor.getStore();
    const rows = actor ? reviewRows(job, actor, events()) : [];
    if (rows.length === 0) return this.prisma.job.updateMany(args);
    return this.prisma.$transaction(async (tx) => {
      const written = await tx.job.updateMany(args);
      if (written.count === 1) await tx.reviewLog.createMany({ data: rows });
      return written;
    });
  }

  // mutateDiff over the review tree AND the warnings, for a decision that changes both (a figure attached to an item changes its
  // record and the item): both columns in one write under the same version/status guard, the version bumped once, so neither can be left
  // half-done. The same rules hold: `mutate` is pure and may run up to three times on fresh reads; a throw from it is final. Public for the review-decisions service.
  mutateState(
    id: string,
    mutate: (state: { diff: DryRunDiffEntry[]; warnings: (WarningRecord | string)[] }, job: Job) => { diff: DryRunDiffEntry[]; warnings: (WarningRecord | string)[] },
  ): Promise<{ diff: DryRunDiffEntry[]; warnings: (WarningRecord | string)[] }> {
    return this.versionedSave(id, (job) => {
      const state = { diff: (job.dryRunDiff as unknown as DryRunDiffEntry[]) ?? [], warnings: (job.warnings as (WarningRecord | string)[] | null) ?? [] };
      const before = structuredClone(state);
      const next = mutate(state, job);
      return { data: { dryRunDiff: next.diff as any, warnings: next.warnings as any }, events: () => reviewChanges(before, next), result: next };
    }, `Job ${id}'s review tree was changed by another request while this edit was being applied -- please retry.`);
  }

  // An entry with a CreatedItemMapping row is already in Azure DevOps (a
  // failed confirm() wrote it before failing) and resume skips it, so a change
  // to its stored proposal acceptance or text would never reach ADO. Read
  // BEFORE mutateDiff because its mutator is synchronous and may run
  // more than once. Mapping rows only appear while status is 'writing', so a
  // stale read needs a whole confirm to claim, write and fail inside the
  // few milliseconds between this read and the versioned write (narrow; the
  // harm is an edit that never reaches ADO, not corrupted data).
  async assertNotWritten(id: string, localId: string): Promise<void> {
    const mapping = await this.prisma.createdItemMapping.findUnique({
      where: { jobId_localId: { jobId: id, localId } },
    });
    if (mapping) throw new BadRequestException(alreadyWrittenMessage(localId));
  }

  // assertNotWritten for a decision about many items: one query for all their mappings, never one per item. Refuses the whole decision when
  // any item was written, naming the first written one in the order the caller listed them. Public for the review-decisions service.
  async assertNoneWritten(id: string, localIds: string[]): Promise<void> {
    const unique = [...new Set(localIds)];
    if (unique.length === 0) return;
    const mappings = await this.prisma.createdItemMapping.findMany({
      where: { jobId: id, localId: { in: unique } },
      select: { localId: true },
    });
    if (mappings.length === 0) return;
    const written = new Set(mappings.map((mapping) => mapping.localId));
    const first = unique.find((localId) => written.has(localId)) as string;
    throw new BadRequestException(alreadyWrittenMessage(first));
  }

  // Undoing a split removes the second part and restores the whole text, so neither part may be in Azure DevOps already: after a write
  // that failed halfway, the retry would create the second requirement again.
  async assertSplitUnwritten(id: string, localId: string): Promise<void> {
    const job = await this.prisma.job.findUnique({ where: { id }, select: { dryRunDiff: true } });
    const entries = (job?.dryRunDiff as unknown as { localId: string; splitUndo?: { addedLocalId: string } }[] | null) ?? [];
    const added = entries.find((entry) => entry.localId === localId)?.splitUndo?.addedLocalId;
    await this.assertNoneWritten(id, added ? [localId, added] : [localId]);
  }
}
