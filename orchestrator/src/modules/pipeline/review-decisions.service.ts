import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import type { DryRunDiffEntry, WarningRecord } from '../writeback/dry-run.service';
import { setReviewerOutcomes } from './dedup-decision-log';
import { decorateDiffForRead, JobsService } from './jobs.service';
import {
  acknowledgeRecords,
  chooseCustomerLinks,
  excludeEntries,
  overrideDuplicates,
  resolveAssets,
  setReviewed,
  setSkipApproval,
  undoOverrides,
} from './review-mutators';
import { splitRequirement, unsplitRequirement } from './split-requirement';
import { ACKNOWLEDGE_ONLY_KINDS } from './write-gate';

// One reviewer decision over many items (the Review wizard's "· all N" / "· N selected" buttons), applied all-or-nothing in ONE versioned
// write. The rules are the pure mutators the per-item routes use (review-mutators.ts), so both paths decide the same way; the side effects
// after the write (decision log, audit) are the ones the per-item methods have.

type Warnings = (WarningRecord | string)[];

// The most items one decision may name: a whole review step fits, a runaway client does not.
export const MAX_DECISION_TARGETS = 500;

type ByLocalIds = 'exclude' | 'include' | 'reviewed' | 'unreviewed' | 'approve_skip' | 'unapprove_skip' | 'undo_create_as_new';

// `expectedCount` is the number of distinct items the reviewer was shown the decision for; it must match what is sent, so a decision never
// covers a different set than the one on screen.
export type ReviewDecisionRequest = { expectedCount: number } & (
  | { decision: ByLocalIds; localIds: string[] }
  | { decision: 'create_as_new'; localIds: string[]; params: { linkTree: boolean; relateToExisting: boolean } }
  | { decision: 'split'; localIds: string[]; params: { at: number; customerId: string | null } }
  | { decision: 'unsplit'; localIds: string[] }
  | { decision: 'customer_link'; items: { localId: string; code: string; adoIds: number[] }[] }
  | { decision: 'attach_asset'; items: { assetId: string; targetLocalId: string }[] }
  | { decision: 'asset_not_needed' | 'asset_undo'; assetIds: string[] }
  | { decision: 'acknowledge'; kind: string; raws: string[] }
);

export type DecoratedEntry = DryRunDiffEntry & { attachFigureIds: string[] };

export interface ReviewDecisionResult {
  decision: ReviewDecisionRequest['decision'];
  // How many distinct items the decision was applied to (all of them, or the request was refused).
  applied: number;
  // Only the entries the decision changed, decorated as a read decorates them (an excluded parent's children lose their figures, so they are here too).
  entries: DecoratedEntry[];
  // The whole warnings list, only when the decision changed warnings (assets, acknowledgements).
  warnings?: Warnings;
  // Items the decision removed (undoing a split).
  removedLocalIds?: string[];
}

// What the request names, counted once each: the localIds, the assets, or the acknowledged records.
function targetsOf(req: ReviewDecisionRequest): string[] {
  switch (req.decision) {
    case 'customer_link':
      return req.items.map((item) => item.localId);
    case 'attach_asset':
      return req.items.map((item) => item.assetId);
    case 'asset_not_needed':
    case 'asset_undo':
      return req.assetIds;
    case 'acknowledge':
      return req.raws;
    default:
      return req.localIds;
  }
}

// The items the already-written check covers: exactly the ones today's per-item routes check (none for reviewed/unreviewed, assets other than
// an attach's target, or acknowledgements).
function writtenCheckOf(req: ReviewDecisionRequest): string[] {
  switch (req.decision) {
    case 'reviewed':
    case 'unreviewed':
    case 'asset_not_needed':
    case 'asset_undo':
    case 'acknowledge':
      return [];
    case 'customer_link':
      return req.items.map((item) => item.localId);
    case 'attach_asset':
      return req.items.map((item) => item.targetLocalId);
    default:
      return req.localIds;
  }
}

function sameIds(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

@Injectable()
export class ReviewDecisionsService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly jobs: JobsService,
  ) {}

  async applyReviewDecision(id: string, req: ReviewDecisionRequest, credential?: { orgUrl: string; pat: string }): Promise<ReviewDecisionResult> {
    const targets = [...new Set(targetsOf(req))];
    if ((req.decision === 'split' || req.decision === 'unsplit') && targets.length !== 1) throw new BadRequestException('one item is split at a time');
    if (targets.length === 0) throw new BadRequestException('no items to decide');
    if (targets.length > MAX_DECISION_TARGETS) throw new BadRequestException(`at most ${MAX_DECISION_TARGETS} items can be decided at once`);
    if (req.expectedCount !== targets.length) throw new BadRequestException('expectedCount must equal the number of distinct items sent');

    await this.jobs.assertNoneWritten(id, writtenCheckOf(req));
    if (req.decision === 'unsplit') await this.jobs.assertSplitUnwritten(id, targets[0]);
    if (req.decision === 'split') await this.jobs.assertCustomerIdFree(id, targets[0], req.params.customerId, credential);

    // The mutator may run up to three times on fresh reads; what the last (successful) run saw and reported is what the response compares with.
    let before: DryRunDiffEntry[] = [];
    let acknowledged = { changedRecords: 0, changedNodeIds: [] as string[] };
    const after = await this.jobs.mutateJobStateVersioned(id, ({ diff, warnings }) => {
      before = diff;
      return this.apply(id, req, diff, warnings, (result) => (acknowledged = result));
    });

    await this.afterWrite(id, req, targets, acknowledged);

    const written = await this.prisma.createdItemMapping.findMany({ where: { jobId: id }, select: { localId: true } });
    const writtenIds = written.map((mapping) => mapping.localId);
    const decoratedBefore = new Map(decorateDiffForRead(before, writtenIds).map((entry) => [entry.localId, entry]));
    const rawBefore = new Map(before.map((entry) => [entry.localId, entry]));
    const entries = decorateDiffForRead(after.diff, writtenIds).filter((entry, index) => {
      const was = decoratedBefore.get(entry.localId);
      if (!was) return true;
      if (!sameIds(was.attachFigureIds, entry.attachFigureIds)) return true;
      const raw = rawBefore.get(entry.localId);
      return raw !== after.diff[index] && JSON.stringify(raw) !== JSON.stringify(after.diff[index]);
    });

    const touchesWarnings = req.decision === 'split' || req.decision === 'unsplit' || req.decision === 'attach_asset' || req.decision === 'asset_not_needed' || req.decision === 'asset_undo' || req.decision === 'acknowledge';
    const afterIds = new Set(after.diff.map((entry) => entry.localId));
    const removedLocalIds = before.filter((entry) => !afterIds.has(entry.localId)).map((entry) => entry.localId);
    return {
      decision: req.decision,
      applied: targets.length,
      entries,
      ...(touchesWarnings ? { warnings: after.warnings } : {}),
      ...(removedLocalIds.length > 0 ? { removedLocalIds } : {}),
    };
  }

  // The pure part: the S1 mutator for the decision. A throw is final and nothing is written.
  private apply(
    id: string,
    req: ReviewDecisionRequest,
    diff: DryRunDiffEntry[],
    warnings: Warnings,
    reportAcknowledged: (result: { changedRecords: number; changedNodeIds: string[] }) => void,
  ): { diff: DryRunDiffEntry[]; warnings: Warnings } {
    switch (req.decision) {
      case 'split':
        return splitRequirement(diff, warnings, { localId: req.localIds[0], ...req.params });
      case 'unsplit': {
        return unsplitRequirement(diff, warnings, req.localIds[0]);
      }
      case 'exclude':
      case 'include':
        return { diff: excludeEntries(diff, req.localIds, req.decision === 'exclude'), warnings };
      case 'reviewed':
      case 'unreviewed':
        return { diff: setReviewed(diff, req.localIds, req.decision === 'reviewed'), warnings };
      case 'approve_skip':
      case 'unapprove_skip':
        return { diff: setSkipApproval(diff, req.localIds, req.decision === 'approve_skip').diff, warnings };
      case 'create_as_new':
        return { diff: overrideDuplicates(diff, req.localIds, req.params), warnings };
      case 'undo_create_as_new':
        return { diff: undoOverrides(diff, req.localIds), warnings };
      case 'customer_link':
        return { diff: chooseCustomerLinks(diff, req.items), warnings };
      case 'attach_asset':
        return resolveAssets({ diff, warnings }, req.items.map((item) => ({ ...item, decision: 'attach' as const })), { jobId: id });
      case 'asset_not_needed':
      case 'asset_undo': {
        const decision = req.decision === 'asset_undo' ? ('undo' as const) : ('not_needed' as const);
        return resolveAssets({ diff, warnings }, req.assetIds.map((assetId) => ({ assetId, decision })), { jobId: id });
      }
      case 'acknowledge': {
        // Every listed record must exist (acknowledgeRecords alone would pass over an unknown one): the decision covers exactly what was shown.
        for (const raw of req.raws) {
          const found = warnings.some((warning) => typeof warning !== 'string' && warning.kind === req.kind && warning.raw === raw);
          if (!found) throw new NotFoundException(`No ${req.kind} warning "${raw}" found on job ${id}`);
        }
        const result = acknowledgeRecords(warnings, { kind: req.kind, raws: req.raws, acknowledged: true }, { jobId: id });
        reportAcknowledged(result);
        return { diff, warnings: result.warnings };
      }
    }
  }

  // The side effects the per-item methods run after their write, for all the decision's items at once. Each is best effort and never fails the decision.
  private async afterWrite(
    id: string,
    req: ReviewDecisionRequest,
    targets: string[],
    acknowledged: { changedRecords: number; changedNodeIds: string[] },
  ): Promise<void> {
    switch (req.decision) {
      case 'approve_skip':
        return setReviewerOutcomes(this.prisma, id, { keptSkipped: targets });
      case 'unapprove_skip':
      case 'undo_create_as_new':
        return setReviewerOutcomes(this.prisma, id, { undone: targets });
      case 'create_as_new':
        return setReviewerOutcomes(this.prisma, id, { createdAnyway: targets });
      case 'acknowledge':
        if (acknowledged.changedRecords === 0) return;
        if (ACKNOWLEDGE_ONLY_KINDS.has(req.kind)) return this.jobs.auditAcknowledgement(id, req.kind, true, acknowledged.changedRecords);
        return this.jobs.auditCountedAcceptance(id, req.kind, true, acknowledged.changedNodeIds.length || acknowledged.changedRecords);
      default:
        return;
    }
  }
}
