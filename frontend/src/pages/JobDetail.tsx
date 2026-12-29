import { plural } from '../utils/plural';
import { reviewTotals, reviewTotalsLine } from '../utils/reviewTotals';
import { useEffect, useMemo, useRef, useState } from 'react';
import { foldRepeatedEntries } from '../utils/foldRepeatedEntries';
import { Link, useNavigate, useParams } from 'react-router-dom';
import axios from 'axios';
import {
  getJob,
  confirmJob,
  QueuedWriteFailedError,
  waitForQueuedWrite,
  getAudit,
  getTokenUsage,
  reindexDedup,
  getEventHistory,
  getDebugCaptures,
  editDiffEntry,
  setRequirementMetadata,
  addDiscussionEntry,
  removeDiscussionEntry,
  setDiffEntryExcluded,
  overrideDuplicate,
  undoDuplicateOverride,
  setDuplicateSkipApproval,
  chooseCustomerLink,
  setCustomerIdFill,
  setProposalAccepted,
  setImpact,
  setDiffEntriesReviewed,
  retryEnhancement,
  addDiffEntry,
  moveDiffEntry,
  changeDiffEntryType,
  rescoreDiffEntry,
  setSuggestion,
  decideSuggestion,
  revertDiffEntry,
  rejectJob,
  cancelJob,
  deleteJob,
  resubmitJob,
  retryJob,
  listModels,
  getSummary,
  getWritePreview,
  attachFigureToAdo,
  moveFigure,
  moveTable,
  retryTraceLinkWrite,
  validateCreatedTree,
  type AuditEntry,
  type TokenUsageRow,
  type DebugCaptureEntry,
  type FileContext,
  DocumentOverview,
  type JobEventRecord,
  type JobSummaryReport,
  type MoveDiffEntryInput,
  type ValidationResult,
  getJobFileReading,
  downloadReviewRecord,
  type FileReading,
} from '../api/jobs';
import { appendNarration } from '../utils/narrationLog';
import { outcomeOf, outcomesFromHistory, reasonOf, reasonsFromHistory, type FigureOutcome } from '../utils/figureOutcomes';
import { JobStateCard, StructureReadingPanel } from '../components/JobStateCard';
import { DestinationDialog } from '../components/DestinationDialog';
import { subscribeToJobEvents, isValidNarrationEvent, isValidNotice, type JobStage, type NarrationEvent } from '../api/events';
import type { Notice } from '../api/liveTypes';
import { useLiveRunStore, mergeNotice } from '../store/liveRunStore';
import { RunNotices } from '../components/liveRun/RunNotices';
import { RUN_SUMMARY_HEADING, noticeCopy } from '../utils/liveCopy';
import { loadRuntimeConfig } from '../api/config';
import { useOrgUrl } from '../store/authStore';
import { usePageLabelStore } from '../store/pageLabelStore';
import { StatusChip } from '../components/StatusChip';
import { ModeBadge } from '../components/ModeBadge';
import { AboutFilePanel } from '../components/AboutFilePanel';
import { ProgressBanner, PHASE_SUBLABEL } from '../components/ProgressBanner';
import { ActivityFeed, useActivityLog } from '../components/ActivityFeed';
import { Disclosure } from '../ui/Disclosure';
import { TreeFold } from '../components/TreeFold';
import { LiveStatusRegion } from '../components/liveRun/LiveStatusRegion';
import { usePageTitle } from '../hooks/usePageTitle';
import { formatDate, formatDateTime } from '../utils/formatDateTime';
import { lifecyclePhases, type LifecycleKey } from '../components/JobLifecycleSteps';
import { PhaseRail, type PhaseRailRow } from '../components/jobPhase/PhaseRail';
import { StepsFold } from '../components/jobPhase/StepsFold';
import { PhaseSummary } from '../components/jobPhase/PhaseSummary';
import { stepSubLabelsFor, stageFromJobRow } from '../utils/liveStage';
import { DiffTree, type DryRunDiffEntry } from '../components/DiffTree';
import { NodeDetailDialog } from '../components/NodeDetailDialog';
import { AddChildCard } from '../components/AddChildCard';
import { applyMoveOptimistically } from '../lib/applyMove';
import { cn } from '../lib/cn';
import { ARRIVE, MOTION, scrollBehavior } from '../ui/motion';
import { describeJobKbCoverage, type KbCoverage } from '../utils/kbCoverage';
import { getServerMessage } from '../lib/errorDetails';
import {
  blockedSummary,
  computeWriteGate,
  openReviewRecordCount,
  unchosenCustomerLinkIds,
  unapprovedSkipIds,
  unresolvedAssetCount,
} from '../utils/writeGate';
import { structureFindingsFor } from '../utils/itemIssues';
import { QUEUED_COPY } from '../utils/labels';
import { describeFailureCause, describeStoredFailure, failureAuditMessage } from '../utils/failureCause';
import { runStartedAt } from '../utils/runStartedAt';
import { isExcludedWithAncestors, reviewProgress } from '../utils/reviewQueue';
import { WriteSummary, type WriteSummaryState } from '../components/WriteSummary';
import { approvalBreakdown, type ApprovalMethod } from '../utils/approvalBreakdown';
import { countWarningsForWrite, isFiguresOnlyWrite, writeHasWork } from '../utils/writeSummary';
import { orderLikeTree } from '../utils/diffTreeOrder';
import { useKeyboardShortcuts } from '../store/uiPreferencesStore';
import { useAnnouncement } from '../hooks/useAnnouncement';
import { useToast } from '../components/ToastProvider';
import type { KbCitation } from '../components/KbCitationChips';
import type { TraceLinkFailure } from '../store/jobsStore';
import { Button } from '../ui/Button';
import { Alert } from '../ui/Alert';
import { Tabs } from '../ui/Tabs';
import { Skeleton, useSkeletonCrossfade } from '../ui/Skeleton';
import { Spinner } from '../ui/Spinner';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { Tooltip } from '../ui/Tooltip';
import { DropdownMenu, DropdownMenuItem } from '../ui/DropdownMenu';
import { DestinationBar } from '../components/DestinationBar';
import { Card } from '../ui/Card';
import { TextField } from '../ui/TextField';
import { AnimatedNumber } from '../ui/AnimatedNumber';
import { Select } from '../ui/Select';
import { CollapsibleWarnings } from '../components/CollapsibleWarnings';
import { normalizeWarning, type WarningRecord } from '../utils/warnings';
import {
  buildKindGroups,
  warningRecordText,
  kindMeta,
  RETRY_ENHANCEMENT_BATCH_SIZE,
  type ReasonTone,
  type RetryablePass,
} from '../utils/warningKinds';
import { matchesDiffFilter } from '../utils/diffFilterMatch';
import { FigureDescriptions, type FigureDescriptionEntry } from '../components/FigureDescriptions';
import { SectionResults, type SectionResultEntry } from '../components/SectionResults';
import type {
  ExternalParentCandidate,
  RequirementFieldDescriptor,
  WorkItemTypeCatalogEntry,
} from '../api/ado';
import { NotFound } from './NotFound';
import { isRunDetailStatus, shouldShowTiles, shouldShowTabs, shouldShowFilterBar, shouldShowNothingWrittenLine, reviewHeadline, phaseRailOrientation, shouldFoldTree, treeFoldTitle } from './jobDetailLayout';
import { SafetyLine } from '../components/SafetyLine';
import { itemsCsv } from '../utils/itemsCsv';
import { jobReport } from '../utils/jobReport';
import { ClipboardList, Download, Ellipsis, FileX2, RotateCw, Sheet, ShieldCheck, Trash2, X } from 'lucide-react';
import { IconButton } from '../ui/IconButton';
import { WriteBar } from '../components/WriteBar';
import { ReviewWizardDialog } from '../components/reviewWizard/ReviewWizardDialog';
import { PhaseChips } from '../components/reviewWizard/PhaseChips';
import { firstOpenStep, reviewCtaLabel } from '../components/reviewWizard/wizardLabels';
import { RunNotes, runNotesSummary } from '../components/RunNotes';
import { buildWizardModel, type WizardPhaseId, type WizardStepId, itemsToCheck } from '../utils/reviewWizard';
import { EmptyState } from '../ui/EmptyState';
import { DocumentOverviewCard } from '../components/DocumentOverviewCard';
import { FileContextPanel } from '../components/FileContextPanel';
import { RunTimeline } from '../components/RunTimeline';
import { TokenUsagePanel } from '../components/TokenUsagePanel';

// WID 300578's own field/expected/actual can carry the item's full
// (HTML-normalized) description -- long, and often not useful in full for
// spotting WHICH mismatch this is. Collapsed to one readable line, same
// convention as SourceProvenance/other single-line previews elsewhere in
// this app.
const VALIDATION_FIELD_LABELS: Record<string, string> = {
  parentId: 'Parent link',
  'System.AreaPath': 'Area path',
  'System.Title': 'Title',
  'System.State': 'State',
  'System.WorkItemType': 'Work item type',
  'System.Description': 'Description',
};

function formatValidationField(field: string): string {
  return VALIDATION_FIELD_LABELS[field] ?? field;
}

function isDestinationParentConflict(message: string | null): boolean {
  if (!message) return false;
  return /already linked to a different parent|parent work item #\d+ was not found|belongs to project|cannot be used as an external parent/i.test(
    message,
  );
}

const VALIDATION_MISMATCH_PREVIEW_LENGTH = 80;
// How long the final write summary waits for the server's preview before showing "couldn't check".
const WRITE_PREVIEW_TIMEOUT_MS = 15000;
function truncateForDisplay(text: string): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= VALIDATION_MISMATCH_PREVIEW_LENGTH) return collapsed;
  return `${collapsed.slice(0, VALIDATION_MISMATCH_PREVIEW_LENGTH)}…`;
}

// The review marks, in the order the filter chips show them (owner decision, 2026-11-25: filters only, never written). "No requirement under
// it" marks an Epic or Feature the file states, with content but no requirement below it: kept, for the reviewer to keep or untick (2026-11-26).
const NO_REQUIREMENT_MARK = 'No requirement under it';
const REVIEW_MARKS = ['TBD', 'Should', 'Will', 'No obligation', NO_REQUIREMENT_MARK];
const MARK_TIP = "Read from the requirements' own text. For filtering only; never written to Azure DevOps.";
const NO_REQUIREMENT_TIP = 'The file states this item, but no requirement sits under it. Untick it to leave it out of the write.';

export function JobDetail(): React.ReactElement {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const orgUrl = useOrgUrl();
  const { showToast, showErrorToast } = useToast();
  const [status, setStatus] = useState<string | null>(null);
  // Set once, when a job that was running on this page finishes into diff_ready (DESIGN.md section 8, "result ready"). The message
  // is captured at that moment, so a later edit that changes the item count never re-announces it; `fading` ends after the entrance.
  // A job opened already finished never sets it, and it is cleared when the page moves to another job.
  const [arrival, setArrival] = useState<{ message: string; fading: boolean } | null>(null);
  const previousStatus = useRef<string | null>(null);
  useEffect(() => {
    previousStatus.current = null;
    setArrival(null);
  }, [id]);
  useEffect(() => {
    const was = previousStatus.current;
    previousStatus.current = status;
    if (status === 'diff_ready' && (was === 'pending' || was === 'running')) {
      setArrival({ message: `The diff is ready to review: ${diff.length.toLocaleString()} ${diff.length === 1 ? 'item' : 'items'}.`, fading: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only a status change is an arrival; diff is read as it is at that moment
  }, [status]);
  const fading = arrival?.fading ?? false;
  useEffect(() => {
    if (!fading) return undefined;
    const timer = setTimeout(() => setArrival((current) => (current ? { ...current, fading: false } : current)), MOTION.durationMs.medium);
    return () => clearTimeout(timer);
  }, [fading]);
  const [mode, setMode] = useState<string | null>(null);
  const [documentOverview, setDocumentOverview] = useState<DocumentOverview | null>(null);
  const [fileContext, setFileContext] = useState<FileContext | null>(null);
  const [kbCitations, setKbCitations] = useState<KbCitation[]>([]);
  const [kbCoverage, setKbCoverage] = useState<KbCoverage | null>(null);
  // Items an earlier failed write already created in Azure DevOps (the server refuses changes to them): locks them in the details dialog.
  const [writtenLocalIds, setWrittenLocalIds] = useState<string[]>([]);
  const [writtenItems, setWrittenItems] = useState<{ localId: string; adoId: number }[]>([]);
  const writtenAdoIds = useMemo(() => Object.fromEntries(writtenItems.map((item) => [item.localId, item.adoId])), [writtenItems]);
  // Plan S1/S4: the job's attempt, queue state and finished phases, from the job row (a reopened page shows the same state).
  const [jobRun, setJobRun] = useState<{ attempt: number; queued: boolean; phasesDone: string[]; phaseRunning?: string | null }>({ attempt: 1, queued: true, phasesDone: [] });
  const attemptRef = useRef<number | undefined>(undefined);
  const [destinationOpen, setDestinationOpen] = useState(false);
  const [destinationVersion, setDestinationVersion] = useState(0);
  const [storedFailure, setStoredFailure] = useState<{ failureClass?: string | null; failureMessage?: string | null; failedStage?: string | null } | null>(null);
  // The run's own record of whether it reads the structure (null until it starts, and for older jobs): the steps are drawn from it, never guessed.
  const [storedReads, setStoredReads] = useState<boolean | null>(null);
  // The worker records its own decision when a run starts (pipeline.worker.ts; it differs from submit's only when the engine changed in the
  // meantime). A page that saw the job waiting reads it once when the run starts; a page opened on a running job already has it.
  const statusSeenRef = useRef<string | null>(null);
  useEffect(() => {
    const before = statusSeenRef.current;
    statusSeenRef.current = status;
    if (!id || status !== 'running' || before === null || before === 'running') return;
    let stale = false;
    getJob(id).then(
      (job) => {
        if (!stale && (job.attempt ?? 1) === (attemptRef.current ?? job.attempt ?? 1)) setStoredReads(job.readsStructure ?? null);
      },
      () => undefined, // the stored value or the inference stays; nothing else depends on this read
    );
    return () => {
      stale = true;
    };
  }, [id, status]);
  // DESIGN.md §11.3.5: null = follow the live phase; a key = the user is reading that phase and nothing moves the view.
  const [pickedPhase, setPickedPhase] = useState<LifecycleKey | null>(null);
  const [warnings, setWarnings] = useState<(WarningRecord | string)[]>([]);
  // Task 4: JobTraceLinkFailure rows -- see NodeDetailPanel's own doc
  // comment for how these gate the per-link retry control. Not removed
  // locally on a successful retry (mirroring the figure-attach pattern):
  // NodeDetailPanel's own traceLinkRetryStatus map is what flips the
  // control to its "done" state; this list just stays as of the last load.
  const [traceLinkFailures, setTraceLinkFailures] = useState<TraceLinkFailure[]>([]);
  // See jobsStore.ts's JobDetail.createdItemCount doc comment.
  const [createdItemCount, setCreatedItemCount] = useState(0);
  // WID 300578: result of the last manual "Validate" click -- diffs the
  // real ADO state of every created/resumed item against the confirmed
  // dryRunDiff. null until the reviewer actually runs it; not auto-run on
  // load (a real ADO round-trip per created item, not a free check).
  const [validationResult, setValidationResult] = useState<ValidationResult | null>(null);
  const [isValidating, setIsValidating] = useState(false);
  const [collapseRequest, setCollapseRequest] = useState<{ mode: 'expand' | 'collapse'; seq: number } | null>(null);
  const treeElementRef = useRef<HTMLDivElement | null>(null);
  // Populated directly from the SSE callback on 'chunk_warning' events --
  // docs/ui-progress-review.md item #3: previously a mid-run chunk failure
  // was invisible until the whole job finished and `warnings` (above) got
  // its one-time post-completion value. Merged with `warnings` wherever
  // rendered (see the mergedWarnings useMemo below), not shown separately,
  // so a live warning doesn't disappear then reappear once the job
  // actually completes and the persisted list supersedes it.
  const [liveWarnings, setLiveWarnings] = useState<string[]>([]);
  const [diff, setDiffState] = useState<DryRunDiffEntry[]>([]);
  const [selectedId, setSelectedIdState] = useState<string | null>(null);
  // Write-through mirrors of review state that handlers started in an older render (an Undo, a save that
  // finishes later) must read current: updated synchronously inside the one setter per state, so they cannot drift.
  const diffRef = useRef<DryRunDiffEntry[]>([]);
  const selectedIdRef = useRef<string | null>(null);
  function setDiff(next: DryRunDiffEntry[] | ((prev: DryRunDiffEntry[]) => DryRunDiffEntry[])): void {
    const value = typeof next === 'function' ? next(diffRef.current) : next;
    diffRef.current = value;
    setDiffState(value);
  }
  function setSelectedId(next: string | null): void {
    selectedIdRef.current = next;
    setSelectedIdState(next);
  }
  const [dialogOpen, setDialogOpen] = useState(false);
  // How each reviewed item was approved in THIS page session, for the final write summary (P17d). Never saved or sent: a reload
  // starts every approved item as "reviewed earlier".
  const [approvalMethods, setApprovalMethodsState] = useState<ReadonlyMap<string, ApprovalMethod>>(new Map());
  const approvalMethodsRef = useRef<ReadonlyMap<string, ApprovalMethod>>(new Map());
  function setApprovalMethods(update: (prev: ReadonlyMap<string, ApprovalMethod>) => ReadonlyMap<string, ApprovalMethod>): void {
    const next = update(approvalMethodsRef.current);
    approvalMethodsRef.current = next;
    setApprovalMethodsState(next);
  }
  // Review-flag saves go out one at a time, in the order they were made, so an Undo can never reach the server before the mark it undoes.
  // Each link settles whether its save worked or not, so a failed one never blocks the next.
  const reviewWriteChainRef = useRef<Promise<void>>(Promise.resolve());
  // Per item: the newest review write made for it, how many of its writes are unsaved, and the state the server last confirmed.
  // A failed save only rolls back items whose newest write it still is, and to the confirmed state (not to a guess).
  const reviewSeqRef = useRef(new Map<string, number>());
  const reviewPendingRef = useRef(new Map<string, number>());
  const reviewConfirmedRef = useRef(new Map<string, { reviewed: boolean; method?: ApprovalMethod }>());
  // The route's job id as of the latest render, for saves that finish after the page moved to another job.
  const currentJobIdRef = useRef(id);
  currentJobIdRef.current = id;
  // False once the page is gone: a save that finishes later must not toast, announce or set state.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const [editedIds, setEditedIds] = useState<ReadonlySet<string>>(new Set());
  // The announcement is read out by the polite live region next to the tree ("Write is blocked: …").
  const {
    announcement: queueAnnouncement,
    setAnnouncement: setQueueAnnouncement,
    announceAgain,
  } = useAnnouncement();
  // The write confirmation closed to take the reviewer somewhere: focus must not go back to the header button (which scrolls the page up).
  const [writeHandOver, setWriteHandOver] = useState(false);
  function updateDialogOpen(open: boolean): void {
    setDialogOpen(open);
  }
  const keyboardShortcuts = useKeyboardShortcuts();
  const [stage, setStage] = useState<JobStage | null>(null);
  const [narrations, setNarrations] = useState<NarrationEvent[]>([]);
  // Populated directly from the SSE callback (not derived from the
  // capped `narrations` list above) -- a document with many figures can
  // produce more describe_figure events than the 50-narration cap allows,
  // which would otherwise evict early figures' captions before a reader
  // ever sees them. Keyed by figureIndex so the two events per figure
  // (before/after the vision call) collapse to one entry, the second
  // overwriting the first once the real caption arrives.
  const [figureCaptionsByIndex, setFigureCaptionsByIndex] = useState<Record<number, string>>({});
  // Figures that ended without a description (not significant / no usable reply), by real figure number: from live events and, after a
  // reload, from the stored event history. Shown in the figure panel so a missing description is explained.
  const [figureOutcomesByIndex, setFigureOutcomesByIndex] = useState<Record<number, FigureOutcome>>({});
  const [figureReasonsByIndex, setFigureReasonsByIndex] = useState<Record<number, string>>({});
  // Task 5: the document's own figure name (parsed at ingest time, not a
  // vision-narrated value) -- unlike figureCaptionsByIndex, this has no
  // live-SSE counterpart (narration events never carry a name), so it is
  // seeded ONLY from Job.figureDescriptions in the fetch effect below.
  const [figureNamesByIndex, setFigureNamesByIndex] = useState<Record<number, string | null>>({});
  // No live-narration counterpart, unlike figureCaptionsByIndex above --
  // tables are never narrated during a run, so this is populated once from
  // Job.tableDescriptions in the fetch effect below and never merged with
  // anything else.
  const [tableDescriptions, setTableDescriptions] = useState<{ tableId: string; caption: string }[]>([]);
  // Populated directly from the SSE callback, same reasoning as
  // figureCaptionsByIndex above -- keyed by branchIndex so a section's
  // result stays visible regardless of the 50-narration cap on the general
  // activity log.
  const [sectionResultsByIndex, setSectionResultsByIndex] = useState<Record<number, SectionResultEntry>>({});
  const [tab, setTab] = useState<'tree' | 'audit'>('tree');
  const [audit, setAudit] = useState<AuditEntry[]>([]);
  const [debugCaptures, setDebugCaptures] = useState<DebugCaptureEntry[]>([]);
  const [tokenUsage, setTokenUsage] = useState<TokenUsageRow[]>([]);
  // Durable counterpart to the live SSE narration stream -- fetched once a
  // job reaches a terminal status (see the effect below), since that's
  // exactly when the SSE connection closes and the client-side narration
  // array stops growing. Unlike that array (capped, gone on page reload),
  // this survives past the job's own completion/failure.
  const [eventHistory, setEventHistory] = useState<JobEventRecord[]>([]);
  const [summary, setSummary] = useState<JobSummaryReport | null>(null);
  // Real job creation time from the server -- NOT page-load/mount time, so
  // a refresh mid-run shows the actual elapsed duration instead of
  // resetting to zero. null until the job fetch below resolves.
  const [startedAt, setStartedAt] = useState<string | null>(null);
  const [areaPath, setAreaPath] = useState<string | null>(null);
  const [adoProject, setAdoProject] = useState<string | null>(null);
  const [parentWorkItemId, setParentWorkItemId] = useState<number | null>(null);
  const [externalParent, setExternalParent] = useState<ExternalParentCandidate | null>(null);
  const [externalParentError, setExternalParentError] = useState<string | null>(null);
  // Never wired into DestinationBar before -- iterationPath rendered as
  // permanently "not set" (the hatched pattern) and state as a bare "—"
  // regardless of what the job was actually configured with, since these
  // simply weren't read out of the job response at all.
  const [iterationPath, setIterationPath] = useState<string | null>(null);
  const [workItemState, setWorkItemState] = useState<string | null>(null);
  const [dedupScope, setDedupScope] = useState<'area_path' | 'project' | undefined>(undefined);
  // The Azure DevOps field the business impact is written to (Justification or Impact Assessment); null when the job drafts none.
  const [impactFieldName, setImpactFieldName] = useState<string | null>(null);
  const [sourceFilename, setSourceFilename] = useState<string | null>(null);
  // Where the server suggests each unplaced figure or table goes (GET jobs/:id), for the wizard's figures step.
  const [assetSuggestions, setAssetSuggestions] = useState<Record<string, string | null>>({});
  // The review wizard (decision 10). `seq` remounts it on each open, so it starts at the phase or step it was opened at.
  const [wizard, setWizard] = useState<{ open: boolean; seq: number; initialPhase?: WizardPhaseId; initialStepId?: WizardStepId }>({ open: false, seq: 0 });
  const wizardOpenerRef = useRef<HTMLElement | null>(null);
  const [confirmDialogOpen, setConfirmDialogOpen] = useState(false);
  const [writeSummaryState, setWriteSummaryState] = useState<WriteSummaryState>({ status: 'loading' });
  const [rejectDialogOpen, setRejectDialogOpen] = useState(false);
  const [cancelDialogOpen, setCancelDialogOpen] = useState(false);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [resubmitDialogOpen, setResubmitDialogOpen] = useState(false);
  const [reindexDialogOpen, setReindexDialogOpen] = useState(false);
  const [isReindexing, setIsReindexing] = useState(false);
  const [filterAction, setFilterAction] = useState<string | null>(null);
  const [filterText, setFilterText] = useState('');
  // A review mark the tree is narrowed to (TBD, Should, Will, No obligation): read from the requirements' own text, for filtering only.
  const [markFilter, setMarkFilter] = useState<string | null>(null);
  // How the file was read, from the rulebook the job was built from: "About this file", each Epic/Feature's decision and "Spelling fixed".
  // Best effort by design: without it those parts are simply absent, and nothing else on the page depends on it.
  const [fileReading, setFileReading] = useState<{ reading: FileReading | null; codes: string[] } | null>(null);
  const [aboutOpen, setAboutOpen] = useState(false);
  useEffect(() => {
    if (!id) return undefined;
    let stale = false;
    setFileReading(null);
    void (async () => {
      try {
        const answer = await getJobFileReading(id);
        if (!stale) setFileReading(answer ?? null);
      } catch {
        // best effort (above): the review works without it
      }
    })();
    return () => {
      stale = true;
    };
  }, [id]);
  // Set by a warning row's tree button (see CollapsibleWarnings'
  // onFocusKind): narrows the tree, bulk include/exclude and prev/next to
  // that warning kind's affected items. Another filter dimension, ANDed
  // with the three above -- cleared by the chip in the filter bar.
  const [focusWarning, setFocusWarning] = useState<{ kind: string; label: string; nodeIds: Set<string> } | null>(null);
  // While a warning is focused, drop items the reviewer already marked so
  // the tree shows what's left. On by default; the filter bar toggles it.
  const [hideReviewed, setHideReviewed] = useState(true);
  // A running "Retry enhancement": which warning kind, and how many of its
  // items are done. The loop itself lives in handleRetryEnhancement; Stop
  // flips the ref, which the loop checks between batches.
  const [retryProgress, setRetryProgress] = useState<{ kind: string; done: number; total: number } | null>(null);
  const retryCancelRef = useRef(false);
  const [loaded, setLoaded] = useState(false);
  // 'not_found': the server has no such job (a wrong or deleted link), shown as the Not found page rather than a connection problem.
  const [loadError, setLoadError] = useState<boolean | 'not_found'>(false);
  // Resolved server-side and embedded directly in the job response (see
  // WorkItemTypeCatalogService) -- previously a separate frontend fetch
  // (useWorkItemTypeCatalog), triggered once areaPath resolved into a
  // project name; that round trip (and the client-side project-name
  // derivation it depended on) is gone now that the same server endpoint
  // that already knows the area path resolves this itself.
  const [typeCatalog, setTypeCatalog] = useState<Record<string, WorkItemTypeCatalogEntry> | null>(null);
  // Category ('Epic'/'Feature'/'Requirement') -> this project's real ADO
  // type name, for AddChildForm's type picker LABELS only -- the value it
  // submits always stays the category. See jobsStore.ts's own doc comment.
  const [categoryLabels, setCategoryLabels] = useState<Record<'Epic' | 'Feature' | 'Requirement', string> | null>(null);
  // The SAME field JobsService.confirm() will actually write a Requirement's
  // classification to -- see jobsStore.ts's own doc comment.
  const [requirementClassificationField, setRequirementClassificationField] = useState<{ referenceName: string; allowedValues: string[] } | null>(null);
  const [requirementDisciplineField, setRequirementDisciplineField] = useState<RequirementFieldDescriptor | null>(null);
  const [bulkReqTypeDraft, setBulkReqTypeDraft] = useState('');
  const [bulkDisciplineDraft, setBulkDisciplineDraft] = useState('');
  // Confirm and Reject are mutually exclusive, job-terminating writes -- a
  // synchronous ref guard (state alone is too slow: clicks before the first
  // re-render read the stale false from closure) prevents a double-submit
  // race between the two buttons or a double-click on either.
  const isMutatingRef = useRef(false);
  const [isMutating, setIsMutating] = useState(false);
  const [mutationError, setMutationError] = useState<string | null>(null);
  // Separate guard from isMutatingRef/isMutating above -- those gate
  // Confirm/Reject/Cancel specifically; diff edits (exclude/save/add-child)
  // are a different mutation class and shouldn't disable those buttons.
  const isDiffMutatingRef = useRef(false);
  const [isDiffMutating, setIsDiffMutating] = useState(false);
  // Guards the SSE connection-error toast against firing on every single
  // retry attempt -- EventSource retries a dropped/401'd connection
  // forever on its own; without this a persistent outage would spam one
  // toast per retry instead of one until the connection actually recovers.
  const hasShownSseErrorRef = useRef(false);

  // Extracted so the error-state Retry button can re-run the same fetch,
  // not just the initial mount effect.
  function loadJob(): () => void {
    if (!id) return () => {};
    let cancelled = false;
    setLoadError(false);
    getJob(id)
      .then((job) => {
        if (cancelled) return;
        setStatus(job.status);
        setMode(job.mode);
        setDocumentOverview(job.documentOverview ?? null);
        setFileContext(job.fileContext ?? null);
        setKbCitations(job.kbCitations ?? []);
        setKbCoverage(job.kbCoverage ?? null);
        setWrittenLocalIds(job.writtenLocalIds ?? []);
        setWrittenItems(job.writtenItems ?? []);
        setStoredFailure({ failureClass: job.failureClass, failureMessage: job.failureMessage, failedStage: job.failedStage });
        setStoredReads(job.readsStructure ?? null);
        attemptRef.current = job.attempt;
        setJobRun({ attempt: job.attempt ?? 1, queued: job.queued ?? true, phasesDone: job.phasesDone ?? [], phaseRunning: job.phaseRunning ?? null });
        setDestinationVersion(job.destinationVersion ?? 0);
        setWarnings(job.warnings ?? []);
        setTraceLinkFailures(job.traceLinkFailures ?? []);
        setCreatedItemCount(job.createdItemCount ?? 0);
        // Seeds the FigureDescriptions panel from what's already durably
        // persisted (see Job.figureDescriptions) -- previously this panel
        // was fed ONLY by live SSE narration, so it went blank on reload or
        // when reopening a completed job even though the captions
        // themselves had already reached ADO. The live SSE handler below
        // writes into this SAME state and naturally overwrites these seeded
        // values during an active run.
        setFigureCaptionsByIndex((current) => {
          const seeded: Record<number, string> = {};
          for (const entry of job.figureDescriptions ?? []) {
            if (entry.caption) seeded[entry.figureIndex] = entry.caption;
          }
          return { ...seeded, ...current };
        });
        // Task 5: same seed-only, seeded-values-yield-to-current merge
        // shape as captions above -- names have no live counterpart to
        // race against, but the merge order is kept identical for
        // consistency and in case a future live source is ever added.
        setFigureNamesByIndex((current) => {
          const seeded: Record<number, string | null> = {};
          for (const entry of job.figureDescriptions ?? []) {
            // An entry kept only to say what became of the figure (no description, no name) is not a described figure.
            if (entry.name != null || entry.caption) seeded[entry.figureIndex] = entry.name;
          }
          return { ...seeded, ...current };
        });
        // What became of the figures that ended without a description, and why: stored with the job, so it does not depend on the event
        // history (which keeps only the latest events). A live outcome of this run still wins over the stored one.
        setFigureOutcomesByIndex((current) => {
          const seeded: Record<number, FigureOutcome> = {};
          for (const entry of job.figureDescriptions ?? []) {
            if (entry.captionStatus && !entry.caption) seeded[entry.figureIndex] = entry.captionStatus;
          }
          return { ...seeded, ...current };
        });
        setFigureReasonsByIndex((current) => {
          const seeded: Record<number, string> = {};
          for (const entry of job.figureDescriptions ?? []) {
            if (entry.captionReason && entry.captionStatus === 'insignificant' && !entry.caption) seeded[entry.figureIndex] = entry.captionReason;
          }
          return { ...seeded, ...current };
        });
        setTableDescriptions(job.tableDescriptions ?? []);
        setDiff((job.dryRunDiff as DryRunDiffEntry[] | null) ?? []);
        setStartedAt(job.createdAt);
        setAreaPath(job.areaPath);
        setAssetSuggestions(job.assetSuggestions ?? {});
        setAdoProject(job.adoProject ?? null);
        setParentWorkItemId(job.parentWorkItemId ?? null);
        setExternalParent(job.externalParent ?? null);
        setExternalParentError(job.externalParentError ?? null);
        setIterationPath(job.iterationPath ?? null);
        setWorkItemState(job.state ?? null);
        setDedupScope(job.dedupScope);
        setImpactFieldName(job.businessImpactField?.name ?? null);
        setSourceFilename(job.originalFilename);
        if (job.originalFilename) usePageLabelStore.getState().setJobLabel(job.id, job.originalFilename);
        setTypeCatalog(job.workItemTypeCatalog ?? null);
        setCategoryLabels(job.workItemTypeCategoryLabels ?? null);
        setRequirementClassificationField(job.requirementClassificationField ?? null);
        setRequirementDisciplineField(job.requirementDisciplineField ?? null);
        setLoaded(true);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setLoadError(axios.isAxiosError(err) && err.response?.status === 404 ? 'not_found' : true);
        setLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }

  // The route reuses this component when only the job id changes, so what was gathered for the previous job (the figure outcomes and
  // reasons, the overview, the live narration and its stored history) must not stay on screen: the seeds below only add to it.
  useEffect(() => {
    setFigureCaptionsByIndex({});
    setFigureOutcomesByIndex({});
    setFigureReasonsByIndex({});
    setFigureNamesByIndex({});
    setTableDescriptions([]);
    setSectionResultsByIndex({});
    setNarrations([]);
    setEventHistory([]);
    setDocumentOverview(null);
    // The previous job's failure cause must not show on this one while its own audit loads, or if it cannot be read.
    setFailureAudit([]);
    setStoredFailure(null);
    setWrittenItems([]);
    // Another job's token counts must never show on this one.
    setTokenUsage([]);
  }, [id]);

  useEffect(loadJob, [id]);

  useEffect(() => {
    // Read again when the status changes, so a job that has just been written shows what the write did (not the counts from review), and a
    // finished job shows them on load (shouldShowTiles: succeeded keeps the numbers as a record of what was written).
    if (!id || (status !== 'diff_ready' && status !== 'succeeded')) return;
    let cancelled = false;
    getSummary(id)
      .then((result) => {
        if (!cancelled) setSummary(result);
      })
      .catch(() => {
        // Best-effort: the stat tiles just don't render if this fails --
        // the diff tree itself (already loaded) remains fully usable.
      });
    return () => {
      cancelled = true;
    };
  }, [id, status]);

  // Fetched on every mount, regardless of status -- previously gated to
  // terminal statuses only, which meant reconnecting to (or refreshing) a
  // STILL-RUNNING job's page showed only the live SSE tail's bounded recent
  // window, nothing from before the reconnect. Confirmed live: this made a
  // multi-hour job's activity/figure counts look like they'd REGRESSED on
  // reload (e.g. 39 figures down to 20) even though nothing was actually
  // lost -- the durable history this fetches has always had everything,
  // the frontend just never asked for it while the job was still running.
  useEffect(() => {
    if (!id) return;
    let cancelled = false;
    getEventHistory(id)
      .then((events) => {
        if (!cancelled) setEventHistory(events);
      })
      .catch(() => {
        // Best-effort: falls back to whatever's already in client-side
        // narration state / the plain AuditEntry message -- never blocks
        // rendering the rest of the page over this.
      });
    return () => {
      cancelled = true;
    };
  }, [id, status]);

  // isLive (not raw `status`) is the effect's dependency -- the stage
  // handler below flips status from 'pending' to 'running' on the very
  // first event (see setStatus call), and depending on `status` directly
  // would re-run this effect at that instant, tearing down and reopening
  // the EventSource. Any narration published in that reconnect gap was
  // silently dropped (only partially masked by the SSE controller's
  // replay-last-known-value behavior on reconnect). isLive stays true
  // across the pending->running transition, so the subscription survives
  // it untouched. 'writing' included for the same reason -- confirm() now
  // publishes its own stage/narration events (previously it published
  // nothing at all), and handleConfirm below sets status to 'writing'
  // optimistically, before its own confirmJob() call even resolves, so the
  // subscription needs to already be (or become) live for that status too.
  const isLive = status === 'pending' || status === 'running' || status === 'writing';
  usePageTitle(sourceFilename ? sourceFilename : 'Job');
  // A phase picked while reading one run must not outlive that run's live period or follow the reader to another job.
  useEffect(() => {
    setPickedPhase(null);
  }, [isLive]);
  useEffect(() => {
    setPickedPhase(null);
  }, [id]);
  useEffect(() => {
    if (!id || !isLive) return;
    let unsubscribe: (() => void) | undefined;
    let cancelled = false;
    // Job transparency: the live run view keeps its own store (see
    // liveRunStore.ts), so a stream of small updates never re-renders this page.
    const live = useLiveRunStore.getState();
    live.begin(id);
    // The final job, read once the run is over: from the final stage event below, or from the check before a reconnect (BE-016).
    const applyFinishedJob = (job: Awaited<ReturnType<typeof getJob>>): void => {
      // Same race, but the replay slipped past the guard above (our write started while this fetch was in flight): stay on
      // 'writing'. Only while our own write runs: a viewer who did not start it must follow the server back to 'diff_ready' when
      // the write fails and the job is reset, which the server announces for exactly that reason.
      setStatus((current) =>
        isMutatingRef.current && current === 'writing' && job.status === 'diff_ready' ? current : job.status,
      );
      setDiff((job.dryRunDiff as DryRunDiffEntry[] | null) ?? []);
      // The mount-time fetch (loadJob above) almost always got {}
      // here -- the backend only resolves a real catalog once
      // dryRunDiff exists, which it doesn't yet while running.
      // Without this, WorkItemTypeBadge is stuck on its hardcoded
      // fallback icons/colors for the rest of the page's lifetime,
      // even though a real diff (and thus a real catalog) now exists.
      setTypeCatalog(job.workItemTypeCatalog ?? null);
      setCategoryLabels(job.workItemTypeCategoryLabels ?? null);
      setRequirementClassificationField(job.requirementClassificationField ?? null);
      setRequirementDisciplineField(job.requirementDisciplineField ?? null);
      setParentWorkItemId(job.parentWorkItemId ?? null);
      setExternalParent(job.externalParent ?? null);
      setExternalParentError(job.externalParentError ?? null);
      // Real bug (user-reported): warnings/kbCitations are written
      // to the Job row by this SAME pipeline.worker.ts update that
      // sets status/dryRunDiff/workItemTypeCatalog (all handled
      // above) -- omitting these two here meant they stayed stuck
      // at their mount-time value ([], since the job was still
      // running when loadJob's own getJob() call resolved) for the
      // rest of the page's lifetime. Confirmed live: the warnings
      // panel only ever showed content after a manual reload, which
      // re-runs loadJob() and picks them up for the first time.
      setWarnings(job.warnings ?? []);
      // Same reasoning as warnings/kbCitations above -- trace-link
      // write failures are also only known once confirm() has run,
      // which happens after this SSE completion callback fires, not
      // at mount-time loadJob().
      setTraceLinkFailures(job.traceLinkFailures ?? []);
      setCreatedItemCount(job.createdItemCount ?? 0);
      setKbCitations(job.kbCitations ?? []);
      setKbCoverage(job.kbCoverage ?? null);
      setWrittenLocalIds(job.writtenLocalIds ?? []);
      // No live-narration counterpart (tables are never narrated
      // during a run, see tableDescriptions' own useState doc
      // comment) -- this refetch is the only point after the
      // mount-time loadJob() where a freshly-completed job's real
      // captions become available.
      setWrittenItems(job.writtenItems ?? []);
      setStoredFailure({ failureClass: job.failureClass, failureMessage: job.failureMessage, failedStage: job.failedStage });
      setStoredReads(job.readsStructure ?? null);
      attemptRef.current = job.attempt;
      setJobRun({ attempt: job.attempt ?? 1, queued: job.queued ?? true, phasesDone: job.phasesDone ?? [], phaseRunning: job.phaseRunning ?? null });
      setTableDescriptions(job.tableDescriptions ?? []);
      setFileContext(job.fileContext ?? null);
    };
    // BE-016: before the stream is opened again (after a drop, or when this tab is shown again) the job is read over plain HTTP. A finished
    // job is shown as finished and no stream is reopened; a 401 here goes to login through httpClient. While our own write runs, the server
    // may still say diff_ready: keep following the stream then, as the final stage handler above does.
    const reconcileJob = async (): Promise<'live' | 'final'> => {
      const job = await getJob(id);
      if (cancelled) return 'final';
      if (job.status === 'pending' || job.status === 'running' || job.status === 'writing' || isMutatingRef.current) return 'live';
      applyFinishedJob(job);
      return 'final';
    };
    loadRuntimeConfig().then((config) => {
      if (cancelled) return;
      let sawWritingStage = false;
      unsubscribe = subscribeToJobEvents(
        id,
        config.apiBaseUrl,
        (nextStage) => {
          hasShownSseErrorRef.current = false;
          live.touch();
          if (nextStage === 'writing') sawWritingStage = true;
          // Opening this stream replays the server's last stored stage, which
          // for a job in Diff Ready is 'diff_ready'. While our own confirm is
          // in flight and 'writing' has not arrived yet, that replay is stale:
          // rejecting it with `false` prevents subscribeToJobEvents from closing
          // the EventSource before the real 'writing' events and terminal stage
          // arrive, while still honoring a later 'diff_ready' rollback if the
          // write fails after publishing 'writing'.
          if (nextStage === 'diff_ready' && isMutatingRef.current && !sawWritingStage) return false;
          setStage(nextStage);
          setStatus((current) => (current === 'pending' ? 'running' : current));
          if (nextStage === 'diff_ready' || nextStage === 'succeeded' || nextStage === 'failed' || nextStage === 'cancelled') {
            getJob(id).then((job) => {
              if (cancelled) return;
              applyFinishedJob(job);
            }).catch((err) => {
              // Real gap this closes: this is the ONLY path that populates
              // the real terminal status/diff/warnings/citations/etc. --
              // an unhandled rejection here previously left the page stuck
              // showing a stale "running" view forever with zero signal
              // that anything went wrong.
              if (cancelled) return;
              showErrorToast('Lost connection while finishing up — reload the page to see the final result.', err);
            });
          }
        },
        (narration) => {
          hasShownSseErrorRef.current = false;
          live.touch();
          // chunk_warning is deliberately EXCLUDED from `narrations` --
          // that array's `.at(-1)` drives the stepper's current-phase and
          // the ticker's status sentence (JobLifecycleSteps/tickerFor), and
          // a chunk_warning becoming "latest" would misleadingly replace a
          // real "Scoring quality..."-style status with a one-off soft
          // failure notice. It's captured below into liveWarnings instead,
          // which CollapsibleWarnings already renders independently.
          if (narration.phase !== 'chunk_warning') {
            // Cap accumulated narrations -- a long-running SURVEY job with
            // many branches could otherwise grow this list unboundedly for
            // the duration of the whole job.
            setNarrations((current) => appendNarration(current, { ...narration, at: new Date().toISOString() }));
          }
          // figureCaptionStatus (non-null) means the model judged this
          // figure insignificant/failed -- figureCaption is STILL truthy in
          // that case (ingestion substitutes an honest placeholder so the
          // ProgressBanner ticker line is never blank), so the truthy check
          // alone is not enough here. Excluding on figureCaptionStatus
          // matches pipeline.worker.ts's own Boolean(caption) rule for the
          // PERSISTED Job.figureDescriptions column -- without this, a
          // logo/warning-icon correctly judged decorative during a live run
          // still showed up as a full entry in this panel, then vanished on
          // reload once the persisted, already-correct data took over.
          if (
            narration.phase === 'describe_figure' &&
            narration.figureIndex != null &&
            narration.figureCaption &&
            !narration.figureCaptionStatus
          ) {
            const { figureIndex, figureCaption } = narration;
            setFigureCaptionsByIndex((current) => ({ ...current, [figureIndex]: figureCaption }));
          }
          const figureOutcome = outcomeOf(narration);
          if (figureOutcome) {
            const [outcomeIndex, outcome] = figureOutcome;
            setFigureOutcomesByIndex((current) => ({ ...current, [outcomeIndex]: outcome }));
          }
          const figureReason = reasonOf(narration);
          if (figureReason) setFigureReasonsByIndex((current) => ({ ...current, [figureReason[0]]: figureReason[1] }));
          if (narration.phase === 'section_complete' && narration.branchIndex != null && narration.sectionNodes) {
            const { branchIndex, sectionLabel, sectionNodes, kbGrounded, kbCitations, kbFilesAvailable } = narration;
            setSectionResultsByIndex((current) => ({
              ...current,
              [branchIndex]: {
                branchIndex,
                sectionLabel: sectionLabel ?? null,
                nodes: sectionNodes,
                kbGrounded,
                kbCitations,
                kbFilesAvailable,
              },
            }));
          }
          if (narration.phase === 'chunk_warning' && narration.warningMessage) {
            const { warningMessage } = narration;
            setLiveWarnings((current) => (current.includes(warningMessage) ? current : [...current, warningMessage]));
          }
        },
        () => {
          // Real gap this closes: EventSource retries a dropped/expired-
          // session connection forever on its own with no signal at all --
          // previously a silent infinite reconnect loop. One toast per
          // outage (reset by hasShownSseErrorRef above once a real event
          // arrives again), not one per retry attempt.
          live.markError();
          if (cancelled || hasShownSseErrorRef.current) return;
          hasShownSseErrorRef.current = true;
          showToast('Lost the live connection to this job — reconnecting...', 'error');
        },
        {
          onProgress: live.ingestProgress,
          onLive: live.ingestLive,
          onHeartbeat: live.ingestHeartbeat,
          onNotice: live.ingestNotice,
        },
        () => attemptRef.current,
        { reconcile: reconcileJob },
      );
    });
    return () => {
      cancelled = true;
      unsubscribe?.();
      live.reset();
    };
  }, [id, isLive]);

  // Merges the durable event-history fetch above with the live SSE tail --
  // JobEventPersistenceService (orchestrator) stores each event's raw
  // payload verbatim in `detail`, the exact same shape delivered over SSE,
  // so isValidNarrationEvent recovers real NarrationEvent objects from it
  // (plain stage-transition rows fail this check and are correctly
  // dropped -- they're a different concept, handled via onStage). Dedup
  // key mirrors JobEventPersistenceService's own backfill key (phase +
  // message) -- a historical entry already represented in the live tail
  // (the common case: the history fetch and an in-flight SSE connection
  // both cover the same recent window) is dropped rather than shown twice.
  const latestPhase = narrations.at(-1)?.phase;
  // Only a job that showed an overview at Start is read again for it: every With AI review job from the New job page.
  const awaitsFileContext = mode === 'survey' && status === 'running' && !fileContext && Boolean(documentOverview);
  useEffect(() => {
    if (!id || !awaitsFileContext) return;
    let cancelled = false;
    getJob(id).then(
      (job) => {
        if (!cancelled && job.fileContext) setFileContext(job.fileContext);
      },
      () => undefined, // the run's own refresh reads it again
    );
    return () => {
      cancelled = true;
    };
  }, [id, awaitsFileContext, stage, latestPhase]);

  const mergedNarrations = useMemo<NarrationEvent[]>(() => {
    // A run that is retried says the same sentences again, so the attempt is part of what makes two events the same one.
    const keyOf = (e: NarrationEvent) => `${(e as { attempt?: number }).attempt ?? ''}|${e.phase}|${e.message}`;
    const seen = new Set(narrations.map(keyOf));
    // Recorded times per event, in order, so two identical events each get their own time.
    const recordedAt = new Map<string, string[]>();
    for (const event of eventHistory) {
      if (!isValidNarrationEvent(event.detail)) continue;
      const key = keyOf(event.detail);
      const times = recordedAt.get(key);
      if (times) times.push(event.createdAt);
      else recordedAt.set(key, [event.createdAt]);
    }
    const historical: NarrationEvent[] = [];
    for (const event of eventHistory) {
      if (isValidNarrationEvent(event.detail) && !seen.has(keyOf(event.detail))) {
        historical.push({ ...event.detail, at: event.createdAt });
      }
    }
    // A live event also in the history keeps its place, with the time the server recorded it (the more accurate of the two).
    // Matched from the newest record back: an event that carries no attempt belongs to the current run, not to an earlier one.
    const liveCount = new Map<string, number>();
    for (const n of narrations) liveCount.set(keyOf(n), (liveCount.get(keyOf(n)) ?? 0) + 1);
    const used = new Map<string, number>();
    const live = narrations.map((n) => {
      const key = keyOf(n);
      const times = recordedAt.get(key);
      if (!times) return n;
      const nth = used.get(key) ?? 0;
      used.set(key, nth + 1);
      const first = Math.max(0, times.length - (liveCount.get(key) ?? 0));
      return { ...n, at: times[Math.min(first + nth, times.length - 1)] };
    });
    return [...historical, ...live];
  }, [eventHistory, narrations]);
  // DESIGN.md §11.3.5: the record of what the run reported outlives the run. While it runs, ProgressBanner owns it.
  const runLogEvents = useActivityLog(mergedNarrations, (event) => PHASE_SUBLABEL[event.phase] ?? event.phase);

  // Backfills figureCaptionsByIndex from durable history too -- the live
  // SSE callback above only ever sees events published AFTER this page
  // connects, so a figure described before a reconnect/refresh mid-run
  // (this was the concrete live-confirmed regression: a 39-figure panel
  // came back showing only 20 after navigating away and back) would
  // otherwise never appear here. Functional update, seeded values only --
  // an already-known caption (from job.figureDescriptions or a live event)
  // always wins over a historical one racing it.
  useEffect(() => {
    const seeded: Record<number, string> = {};
    for (const event of eventHistory) {
      const detail = event.detail;
      // Same figureCaptionStatus exclusion as the live SSE handler above --
      // this is a SEPARATE population site reading from durable history,
      // not a call-through to that handler, so it needs the same guard
      // independently. Missing here on a first pass at the live-handler fix
      // is exactly why an insignificant figure still appeared: every job
      // page mount fetches eventHistory regardless of live/reconnect state
      // (see this effect's own comment), so this path ran on every load.
      if (
        isValidNarrationEvent(detail) &&
        detail.phase === 'describe_figure' &&
        detail.figureIndex != null &&
        detail.figureCaption &&
        !detail.figureCaptionStatus
      ) {
        seeded[detail.figureIndex] = detail.figureCaption;
      }
    }
    if (Object.keys(seeded).length > 0) {
      setFigureCaptionsByIndex((current) => ({ ...seeded, ...current }));
    }
  }, [eventHistory]);

  useEffect(() => {
    const seeded = outcomesFromHistory(eventHistory);
    if (Object.keys(seeded).length > 0) {
      setFigureOutcomesByIndex((current) => ({ ...seeded, ...current }));
    }
    const seededReasons = reasonsFromHistory(eventHistory);
    if (Object.keys(seededReasons).length > 0) {
      setFigureReasonsByIndex((current) => ({ ...seededReasons, ...current }));
    }
  }, [eventHistory]);

  const figureDescriptions = useMemo<FigureDescriptionEntry[]>(
    () => {
      // Task 5: UNION of both maps' keys, not just figureCaptionsByIndex's
      // own -- a figure with a document-provided name but no real caption
      // (vision disabled/failed) has an entry ONLY in figureNamesByIndex,
      // and must still appear here (mirrors the orchestrator's own widened
      // "caption OR name" filter in pipeline.worker.ts).
      const figureIndexes = new Set([
        ...Object.keys(figureCaptionsByIndex).map(Number),
        ...Object.keys(figureNamesByIndex).map(Number),
      ]);
      return Array.from(figureIndexes)
        // figureId derivation matches ingestion's own established convention
        // exactly (main.py's _describe_figure_with_progress: `figure_id =
        // f"f{index - 1}"`, where `index` IS this same 1-based figureIndex)
        // -- every loader appends a figure immediately after describing it,
        // in the same order, so this lockstep relationship is guaranteed,
        // not a guess. See FigureDescriptionEntry.figureId's own doc comment.
        .map((figureIndex) => ({
          figureIndex,
          caption: figureCaptionsByIndex[figureIndex] ?? null,
          name: figureNamesByIndex[figureIndex] ?? null,
          figureId: `f${figureIndex - 1}`,
        }))
        .sort((a, b) => a.figureIndex - b.figureIndex);
    },
    [figureCaptionsByIndex, figureNamesByIndex],
  );

  // localId -> caption lookup keyed by the SAME figureId scheme, derived
  // from the array above rather than a second independent pass over
  // figureCaptionsByIndex -- lets NodeDetailPanel's own per-entry Figures
  // section (entry.figureIds) show each figure's caption without needing
  // its own figureIndex/figureId translation.
  const captionByFigureId = useMemo(
    () => Object.fromEntries(figureDescriptions.map((d) => [d.figureId, d.caption])),
    [figureDescriptions],
  );

  // Task 5: same figureId-keyed lookup shape as captionByFigureId, for the
  // document's own figure name -- lets NodeDetailPanel/NodeDetailDialog
  // show a real name instead of a bare "Figure N" label.
  const nameByFigureId = useMemo(
    () => Object.fromEntries(figureDescriptions.map((d) => [d.figureId, d.name])),
    [figureDescriptions],
  );

  // tableId -> Table.caption -- lets NodeDetailPanel's own per-entry Tables
  // section (entry.tableIds) show a readable title without needing its own
  // lookup over the raw tableDescriptions array.
  const captionByTableId = useMemo(
    () => Object.fromEntries(tableDescriptions.map((d) => [d.tableId, d.caption])),
    [tableDescriptions],
  );

  const sectionResults = useMemo<SectionResultEntry[]>(
    () => Object.values(sectionResultsByIndex).sort((a, b) => a.branchIndex - b.branchIndex),
    [sectionResultsByIndex],
  );

  // Uncapped completion signal for ProgressBanner's SectionStepList -- unlike
  // the 50-event-capped `narrations` list, sectionResultsByIndex keeps every
  // section_complete ever seen for the job's lifetime, so a section's
  // checkmark can't revert once its narration event ages out of the live
  // window on a document with enough branches.
  const completedSectionIndices = useMemo<number[]>(
    () => Object.keys(sectionResultsByIndex).map(Number),
    [sectionResultsByIndex],
  );

  // While running: only liveWarnings has content (warnings is still []
  // from the one-time getJob fetch). Once terminal, warnings becomes the
  // real, authoritative post-completion list -- deduped against
  // liveWarnings by raw text so nothing shows twice. Both sides normalize
  // through the same normalizeWarning (persisted `warnings` may still be a
  // legacy string[] job; liveWarnings is always plain strings, see its own
  // doc comment above) so the rest of the page only ever handles one shape.
  const kbCoverageNote = describeJobKbCoverage(kbCoverage);
  // A job with a result (review, write, written, rejected) has its run's complete list stored, and that list alone counts: a live warning
  // it does not carry came from an earlier run that never finished (owner bug 2026-12-23: a cancelled run's scoring failure stayed on
  // the page, and keeping it failed because the job has no such warning). A failed or cancelled run stores no such list, so its live
  // warnings stay shown.
  const hasStoredResult = status === 'diff_ready' || status === 'writing' || status === 'succeeded' || status === 'rejected';
  const mergedWarnings = useMemo<WarningRecord[]>(() => {
    const normalizedPersisted = warnings.map(normalizeWarning);
    if (hasStoredResult) return normalizedPersisted;
    const persistedRawTexts = new Set(normalizedPersisted.map((w) => w.raw));
    const normalizedLive = liveWarnings.filter((raw) => !persistedRawTexts.has(raw)).map(normalizeWarning);
    return [...normalizedPersisted, ...normalizedLive];
  }, [warnings, liveWarnings, hasStoredResult]);

  // The final write summary (P17d): what the write would do, asked of the server each time the confirmation opens, so it is never older
  // than the dialog. A reply for an earlier opening is dropped.
  useEffect(() => {
    // Back to 'loading' on close too, so the next opening never flashes the previous result (or a disabled button).
    setWriteSummaryState({ status: 'loading' });
    if (!confirmDialogOpen || !id) return;
    let cancelled = false;
    // A check that never answers must not leave the button disabled forever: after this long it is shown as "couldn't check".
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = Symbol('timeout');
    const timeout = new Promise<typeof timedOut>((resolve) => {
      timer = setTimeout(() => resolve(timedOut), WRITE_PREVIEW_TIMEOUT_MS);
    });
    void (async () => {
      try {
        const preview = await Promise.race([getWritePreview(id), timeout]);
        if (cancelled) return;
        // The summary is advisory and must never block the write: anything but a real preview is shown as "couldn't check".
        if (preview === timedOut) {
          setWriteSummaryState({ status: 'error', reason: 'timeout' });
          return;
        }
        if (
          !preview ||
          typeof preview.createdTotal !== 'number' ||
          !Array.isArray(preview.createdLocalIds) ||
          typeof preview.parentLinks !== 'number' ||
          typeof preview.figuresToAttach !== 'number' ||
          typeof preview.figuresUnavailable !== 'number' ||
          typeof preview.hasWork !== 'boolean' ||
          typeof preview.figuresOnly !== 'boolean' ||
          !preview.traceLinks ||
          typeof preview.traceLinks !== 'object' ||
          typeof preview.traceLinks.planned !== 'number'
        ) {
          setWriteSummaryState({ status: 'error' });
          return;
        }
        setWriteSummaryState({ status: 'ready', preview, review: { edited: 0, single: 0, group: 0, earlier: 0, notReviewed: 0 } });
      } catch {
        if (!cancelled) setWriteSummaryState({ status: 'error' });
      } finally {
        clearTimeout(timer);
      }
    })();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [confirmDialogOpen, id]);

  // The dialog describes a diff that can still be written. If the job leaves 'diff_ready' while it is open (cancelled or failed
  // elsewhere), close it. Our own write closes it first (handleConfirm) and only then sets 'writing', and isMutatingRef covers the gap.
  useEffect(() => {
    if (confirmDialogOpen && status !== 'diff_ready' && !isMutatingRef.current) {
      setConfirmDialogOpen(false);
      // Another session may already have started or finished this very write: then "Nothing was written" would be false.
      showToast(
        status === 'writing' || status === 'succeeded'
          ? 'This job is already being written or was already written, so this write was cancelled.'
          : 'The job changed, so the write was cancelled. Nothing was written.',
        'error',
      );
    }
  }, [confirmDialogOpen, status, showToast]);

  // How the items that will be written were reviewed, from the server's list of them and what this page session recorded.
  const writeSummary = useMemo<WriteSummaryState>(() => {
    if (writeSummaryState.status !== 'ready') return writeSummaryState;
    return {
      status: 'ready',
      preview: writeSummaryState.preview,
      review: approvalBreakdown({
        createdLocalIds: writeSummaryState.preview.createdLocalIds,
        reviewedIds: new Set(diff.filter((entry) => entry.reviewed).map((entry) => entry.localId)),
        methods: approvalMethods as Map<string, ApprovalMethod>,
        editedIds: editedIds as Set<string>,
      }),
    };
  }, [writeSummaryState, diff, approvalMethods, editedIds]);
  // Items left out by default as a document notice that are still excluded: the Write dialog words them apart from the reviewer's own.
  const noticeExcludedCount = useMemo(() => {
    const noticeIds = new Set(mergedWarnings.filter((warning) => warning.kind === 'boilerplate_excluded').flatMap((warning) => warning.nodeIds ?? []));
    return noticeIds.size === 0 ? 0 : diff.filter((entry) => entry.excluded && noticeIds.has(entry.localId)).length;
  }, [mergedWarnings, diff]);
  const previewedTotal = writeSummaryState.status === 'ready' ? writeSummaryState.preview.createdTotal : null;
  // The count the write dialog leads with: the server's preview once ready, else the page's own summary of the diff.
  const writeCount = previewedTotal ?? (summary ? summary.created : null);
  // Features the Azure DevOps hierarchy needed, not sections of the document: named in the write confirmation so they are approved knowingly.
  const generatedToWrite = diff.filter((entry) => entry.mappingArtifact && !entry.excluded && entry.action === 'create').length;
  const writePreviewed = writeSummaryState.status === 'ready' ? writeSummaryState.preview : null;
  const nothingToWrite = writePreviewed !== null && !writeHasWork(writePreviewed);
  const writeLoading = writeSummaryState.status === 'loading';
  // Only links are left (a retry after a failed write): nothing new is created, but the write still has work to finish.
  const figuresOnlyWrite = writePreviewed !== null && isFiguresOnlyWrite(writePreviewed);
  const finishingLinks = writePreviewed !== null && writePreviewed.createdTotal === 0 && !nothingToWrite && !figuresOnlyWrite;
  const figuresToAttach = writePreviewed?.figuresToAttach ?? 0;

  async function handleConfirm(): Promise<void> {
    if (!id || !orgUrl || isMutatingRef.current) return;
    // Plan S2: the write names the plan the person approved in this dialog (the summary's versions). Without that summary nothing is sent.
    const reviewed =
      writePreviewed && typeof writePreviewed.diffVersion === 'number' && typeof writePreviewed.destinationVersion === 'number'
        ? { diffVersion: writePreviewed.diffVersion, destinationVersion: writePreviewed.destinationVersion }
        : null;
    if (!reviewed) {
      setMutationError('Could not check what would be written, so nothing was written. Open Write again.');
      setConfirmDialogOpen(false);
      return;
    }
    isMutatingRef.current = true;
    setIsMutating(true);
    setMutationError(null);
    setConfirmDialogOpen(false);
    // Optimistic, BEFORE awaiting confirmJob (which now itself takes real
    // minutes and only resolves once the whole write-back finishes) --
    // previously status only flipped to 'writing' AFTER this await
    // resolved, by which point the write-back was already done, so
    // ProgressBanner never had a chance to render during it at all.
    setStatus('writing');
    try {
      const answer = await confirmJob(id, reviewed);
      // The server runs the write in its worker and answers at once; the page stays on 'writing' until the write ends.
      const result = answer.queued ? await waitForQueuedWrite(id, () => !mountedRef.current || currentJobIdRef.current !== id) : answer;
      if (!result) return;
      const job = await getJob(id);
      setStatus(job.status);
      setDiff((job.dryRunDiff as DryRunDiffEntry[] | null) ?? []);
      setCreatedItemCount(job.createdItemCount ?? 0);
      setWrittenLocalIds(job.writtenLocalIds ?? []);
      setWrittenItems(job.writtenItems ?? []);
      setWarnings(job.warnings ?? []);
      setTraceLinkFailures(job.traceLinkFailures ?? []);
      const linkedInstead = result.linkedInsteadCount ?? 0;
      showToast(
        `Wrote ${plural(result.createdCount, 'work item')} to Azure DevOps${linkedInstead > 0 ? `, linked ${linkedInstead} that ${linkedInstead === 1 ? 'was' : 'were'} already there` : ''}.` +
          // The chosen starting state is not in every type's workflow: those types started in their own default state (details: Audit tab).
          (result.startStateNotes?.length ? " Some items started in their type's default state, because the chosen state is not available for it: see the Audit tab." : ''),
        'success',
      );
    } catch (err) {
      const serverMsg = err instanceof QueuedWriteFailedError ? err.reason : getServerMessage(err);
      // Re-sync with the server's actual status rather than leaving the
      // optimistic 'writing' stuck on screen after a failure -- confirm()
      // durably records partial progress (CreatedItemMapping) even on
      // failure, so job.status reflects the real, safe-to-retry state.
      const job = await getJob(id).catch(() => null);
      if (job) {
        setStatus(job.status);
        setDiff((job.dryRunDiff as DryRunDiffEntry[] | null) ?? []);
        setCreatedItemCount(job.createdItemCount ?? 0);
        setWrittenLocalIds(job.writtenLocalIds ?? []);
        setWrittenItems(job.writtenItems ?? []);
        setWarnings(job.warnings ?? []);
        setTraceLinkFailures(job.traceLinkFailures ?? []);
      }
      const conflict = isDestinationParentConflict(serverMsg);
      const reviewCode = (err as { response?: { status?: number; data?: { code?: unknown; message?: unknown } } } | null)?.response?.data?.code;
      if (reviewCode === 'review_changed' || reviewCode === 'destination_changed') {
        // Nothing was written: the plan changed after the summary was shown. Say so, and let them look again.
        setMutationError(
          reviewCode === 'destination_changed'
            ? 'Nothing was written: where the items land changed since you reviewed. Check and approve again.'
            : 'Nothing was written: the proposed items changed since you reviewed. Check and approve again.',
        );
        return;
      }
      if (job && (job.createdItemCount ?? 0) > 0) {
        setMutationError(
          conflict
            ? `Write stopped after creating ${plural(job.createdItemCount ?? 0, 'work item')} in Azure DevOps: ${serverMsg} Stop and check the parent work item in Azure DevOps before retrying.`
            : `Write failed after creating ${plural(job.createdItemCount ?? 0, 'work item')} in Azure DevOps${serverMsg ? `: ${serverMsg}` : '.'} Already-written work items are saved and will be skipped when you retry. Check the Audit tab for details.`,
        );
      } else if (serverMsg) {
        setMutationError(
          conflict
            ? `Write stopped: ${serverMsg} Check the parent work item in Azure DevOps before retrying.`
            : `Write failed: ${serverMsg}`,
        );
      } else {
        setMutationError('Write failed: check the Audit tab for details before retrying.');
      }
    } finally {
      isMutatingRef.current = false;
      setIsMutating(false);
    }
  }

  // Plan S6: after a destination change the page reloads the job row (the parent, the area path, the versions, a new attempt).
  async function reloadAfterDestinationChange(restarted: boolean): Promise<void> {
    if (!id) return;
    const job = await getJob(id);
    setAreaPath(job.areaPath);
    setAssetSuggestions(job.assetSuggestions ?? {});
    setParentWorkItemId(job.parentWorkItemId ?? null);
    setExternalParent(job.externalParent ?? null);
    setExternalParentError(job.externalParentError ?? null);
    setDestinationVersion(job.destinationVersion ?? 0);
    attemptRef.current = job.attempt;
    setJobRun({ attempt: job.attempt ?? 1, queued: job.queued ?? true, phasesDone: job.phasesDone ?? [], phaseRunning: job.phaseRunning ?? null });
    setStatus(job.status);
    if (restarted) setNarrations([]);
    showToast(restarted ? 'Destination changed. This area path uses the other engine, so the analysis restarts.' : 'Destination changed. Nothing was read again.', 'success');
  }

  // Plan S3/S4: Retry runs this same job again as a new attempt; the page follows the new attempt (older events are ignored).
  async function handleRetry(model?: string): Promise<void> {
    if (!id) return;
    const result = await retryJob(id, model);
    attemptRef.current = result.attempt;
    setNarrations([]);
    setStage(null);
    const job = await getJob(id);
    attemptRef.current = job.attempt ?? result.attempt;
    setJobRun({ attempt: job.attempt ?? result.attempt, queued: job.queued ?? false, phasesDone: job.phasesDone ?? [], phaseRunning: job.phaseRunning ?? null });
    setStoredFailure({ failureClass: job.failureClass, failureMessage: job.failureMessage, failedStage: job.failedStage });
    setStoredReads(job.readsStructure ?? null);
    setStatus(job.status);
    showToast(model ? `Retrying with ${model}.` : 'Retrying the analysis.', 'success');
  }

  async function handleReject(): Promise<void> {
    if (!id || isMutatingRef.current) return;
    isMutatingRef.current = true;
    setIsMutating(true);
    setMutationError(null);
    try {
      await rejectJob(id);
      setStatus('rejected');
      setRejectDialogOpen(false);
      showToast('Job rejected — nothing was written to Azure DevOps.', 'success');
    } catch {
      setMutationError('Reject failed — please try again.');
    } finally {
      isMutatingRef.current = false;
      setIsMutating(false);
    }
  }

  // Unlike Reject (only ever hit from diff_ready, where the pipeline has
  // already stopped), cancelling a still-running job is cooperative on the
  // backend -- if it's currently blocked on ingestion's long /level call,
  // the status flip to 'cancelled' only takes effect at the pipeline's next
  // checkpoint, not this instant. setStatus('cancelled') here is optimistic
  // UI, not a guarantee the worker has actually stopped yet -- the eventual
  // SSE 'cancelled' stage event (or a future GET /jobs/:id) is what confirms
  // it really has.
  async function handleCancel(): Promise<void> {
    if (!id || isMutatingRef.current) return;
    isMutatingRef.current = true;
    setIsMutating(true);
    setMutationError(null);
    try {
      await cancelJob(id);
      setStatus('cancelled');
      setCancelDialogOpen(false);
      showToast('Cancel requested.', 'success');
    } catch {
      setMutationError('Cancel failed — please try again.');
    } finally {
      isMutatingRef.current = false;
      setIsMutating(false);
    }
  }

  async function handleResubmit(): Promise<void> {
    if (!id || isMutatingRef.current) return;
    isMutatingRef.current = true;
    setIsMutating(true);
    setMutationError(null);
    try {
      const result = await resubmitJob(id);
      setResubmitDialogOpen(false);
      showToast('Resubmitted as a new job.', 'success');
      navigate(`/jobs/${result.jobId}`);
    } catch (err) {
      setResubmitDialogOpen(false);
      const serverMsg = axios.isAxiosError(err) && err.response?.status && err.response.status !== 404 ? getServerMessage(err) : null;
      setMutationError(
        serverMsg
          ? `Resubmit failed: ${serverMsg}`
          : 'Resubmit failed — the original file may not have been retained (older jobs, or uploads over the size limit, aren\'t kept). Re-upload it as a new job instead.',
      );
    } finally {
      isMutatingRef.current = false;
      setIsMutating(false);
    }
  }

  async function handleDelete(): Promise<void> {
    if (!id || isMutatingRef.current) return;
    isMutatingRef.current = true;
    setIsMutating(true);
    setMutationError(null);
    try {
      await deleteJob(id);
      setDeleteDialogOpen(false);
      showToast('Job deleted.', 'success');
      navigate('/jobs');
    } catch {
      setMutationError('Delete failed — please try again.');
    } finally {
      isMutatingRef.current = false;
      setIsMutating(false);
    }
  }

  // The job's report, for a person: what was run, what it proposes (per type, action and section), what the document's structure left
  // out, and every notice in plain language. Markdown, built from the job record on screen (the server summary stays for the tiles).
  function handleDownloadReport(): void {
    if (!id) return;
    const report = jobReport({
      jobId: id,
      fileName: sourceFilename,
      mode,
      status,
      createdAt: startedAt,
      project: adoProject,
      areaPath,
      parentWorkItem:
        externalParent ?? (parentWorkItemId != null ? { id: parentWorkItemId } : null),
      iterationPath,
      workItemState,
      items: diff,
      warnings,
      runNotices: historyNotices.map((notice) => noticeCopy(notice, titleByLocalIdMap)),
      generatedAt: new Date().toISOString(),
    });
    const blob = new Blob([report], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `job-${id}-report.md`;
    link.click();
    URL.revokeObjectURL(url);
  }

  // The proposed items as an Azure DevOps tree export (Title 1 = Epic, Title 2 = the Feature under it, ...), with each item's source page
  // and section: for checking the result against the document, and the shape req2ado itself reads back. Built from the items on screen.
  function handleDownloadItems(): void {
    if (!id || diff.length === 0) return;
    const blob = new Blob([itemsCsv(diff)], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `job-${id}-items.csv`;
    link.click();
    URL.revokeObjectURL(url);
  }

  // WID 300578: read-only, no local diff mutation -- just fetches and
  // displays the comparison. A real ADO round-trip (getWorkItemsBatch), so
  // this is an explicit reviewer action, never auto-run.
  async function handleValidate(): Promise<void> {
    if (!id || isValidating) return;
    setIsValidating(true);
    try {
      const result = await validateCreatedTree(id);
      setValidationResult(result);
    } catch (err) {
      showErrorToast('Failed to validate — please try again.', err);
    } finally {
      setIsValidating(false);
    }
  }

  // A server reply can predate a reviewed mark made while its request was out, so for an item this page has
  // written review state for (an unsaved write, or any write since the page loaded: what the page shows is then
  // what the server has, or will have) this page's own flag wins; for every other item the server's value is taken.
  // `keepAllCurrent` (the move rollback) keeps this page's flag for every item present in both lists.
  function mergeServerDiff(serverDiff: DryRunDiffEntry[], keepAllCurrent = false): DryRunDiffEntry[] {
    const mine = new Map(diffRef.current.map((entry) => [entry.localId, entry.reviewed]));
    return serverDiff.map((entry) =>
      mine.has(entry.localId) &&
      (keepAllCurrent || reviewPendingRef.current.has(entry.localId) || reviewSeqRef.current.has(entry.localId))
        ? { ...entry, reviewed: mine.get(entry.localId) }
        : entry,
    );
  }

  // Resolves true once the server has accepted the change (the review queue steps on only then).
  async function excludeEntry(localId: string, excluded: boolean): Promise<boolean> {
    if (!id || isDiffMutatingRef.current) return false;
    isDiffMutatingRef.current = true;
    setIsDiffMutating(true);
    try {
      const result = await setDiffEntryExcluded(id, localId, excluded);
      setDiff(mergeServerDiff((result.dryRunDiff as DryRunDiffEntry[] | null) ?? []));
      try {
        setSummary(await getSummary(id));
      } catch {
        // Best-effort, same as the initial summary fetch -- the stat tiles
        // and confirm dialog just keep showing the pre-exclusion count
        // until the next successful refetch, rather than blocking the
        // exclusion toggle (which already succeeded) on this.
      }
      return true;
    } catch (err) {
      showErrorToast(getServerMessage(err) ?? 'Failed to update — please try again.', err);
      return false;
    } finally {
      isDiffMutatingRef.current = false;
      setIsDiffMutating(false);
    }
  }

  async function handleToggleExclude(localId: string, excluded: boolean): Promise<void> {
    await excludeEntry(localId, excluded);
  }

  // Remembers how an item was approved, for the write summary (P17d). A null method forgets it: not reviewed, or a failed save rolled back.
  function recordApprovalMethod(localIds: string[], method: ApprovalMethod | null): void {
    setApprovalMethods((prev) => {
      const next = new Map(prev);
      for (const localId of localIds) {
        if (method) next.set(localId, method);
        else next.delete(localId);
      }
      return next;
    });
  }

  // The ids among `ids` that are still reviewed, not excluded and were approved with `method`: what an Undo of that
  // approval may take back. Items excluded, or approved another way, since are left alone.
  function idsStillApproved(ids: string[], method: ApprovalMethod): string[] {
    const current = new Map(diffRef.current.map((entry) => [entry.localId, entry]));
    return ids.filter((localId) => {
      const entry = current.get(localId);
      return !!entry && !!entry.reviewed && !entry.excluded && approvalMethodsRef.current.get(localId) === method;
    });
  }

  // Marks items reviewed (or not), optimistically: the flag flips at once so
  // stepping through dozens of items stays instant. The server's reply is
  // deliberately NOT applied back -- with several marks in flight, an older
  // reply would otherwise overwrite a newer flip. On failure only the items
  // this call changed are put back. `force` skips the "already in that
  // state" filter, which Undo needs: its closure holds the diff from the
  // render that created it, not the current one.
  async function handleSetReviewed(
    localIds: string[],
    reviewed: boolean,
    options?: { force?: boolean; onToastUndo?: () => void; method?: ApprovalMethod },
  ): Promise<boolean> {
    if (!id) return false;
    const wanted = new Set(localIds);
    const changed = options?.force
      ? localIds
      : diffRef.current.filter((entry) => wanted.has(entry.localId) && !!entry.reviewed !== reviewed).map((entry) => entry.localId);
    if (changed.length === 0) return true;
    const changedSet = new Set(changed);
    const jobId = id;
    const targetMethod = reviewed ? (options?.method ?? 'single') : undefined;
    // With no unsaved write for an item, what the page shows is what the server has: remember it as the state to roll back to.
    const reviewedNow = new Map(diffRef.current.map((entry) => [entry.localId, !!entry.reviewed]));
    const mySeq = new Map<string, number>();
    for (const localId of changed) {
      const seq = (reviewSeqRef.current.get(localId) ?? 0) + 1;
      reviewSeqRef.current.set(localId, seq);
      mySeq.set(localId, seq);
      const pending = reviewPendingRef.current.get(localId) ?? 0;
      if (pending === 0) {
        reviewConfirmedRef.current.set(localId, {
          reviewed: reviewedNow.get(localId) ?? false,
          method: approvalMethodsRef.current.get(localId),
        });
      }
      reviewPendingRef.current.set(localId, pending + 1);
    }
    try {
      setDiff((prev) => prev.map((entry) => (changedSet.has(entry.localId) ? { ...entry, reviewed } : entry)));
      recordApprovalMethod(changed, reviewed ? (options?.method ?? 'single') : null);
      const save = reviewWriteChainRef.current.then(() => setDiffEntriesReviewed(id, changed, reviewed));
      reviewWriteChainRef.current = save.then(
        () => undefined,
        () => undefined,
      );
      await save;
      for (const localId of changed) {
        reviewConfirmedRef.current.set(localId, {
          reviewed,
          method: targetMethod,
        });
      }
      // The page has moved to another job: its state is not this save's to touch.
      if (currentJobIdRef.current !== jobId || !mountedRef.current) return true;
      showToast(
        `${changed.length === 1 ? '1 item' : `${changed.length.toLocaleString()} items`} marked ${reviewed ? 'reviewed' : 'not reviewed'}.`,
        'success',
        {
          label: 'Undo',
          onAction: () => {
            options?.onToastUndo?.();
            // Taking a mark back only touches what is still approved that way; putting one back is not filtered.
            const undoIds = reviewed ? idsStillApproved(changed, options?.method ?? 'single') : changed;
            if (undoIds.length === 0) {
              announceAgain('Nothing left to undo.');
              return;
            }
            void handleSetReviewed(undoIds, !reviewed, { force: true });
          },
        },
      );
      return true;
    } catch (err) {
      if (currentJobIdRef.current !== jobId || !mountedRef.current) return false;
      // Only items this call is still the newest write for; the rest belong to a later call, which settles them.
      const rollBack = changed.filter((localId) => reviewSeqRef.current.get(localId) === mySeq.get(localId));
      // A newer write owns every item: this call is superseded, so there is nothing to put back, to say or to navigate back to.
      if (rollBack.length === 0) return true;
      const rollBackSet = new Set(rollBack);
      const confirmed = reviewConfirmedRef.current;
      setDiff((prev) =>
        prev.map((entry) =>
          rollBackSet.has(entry.localId) ? { ...entry, reviewed: confirmed.get(entry.localId)?.reviewed ?? !reviewed } : entry,
        ),
      );
      setApprovalMethods((prev) => {
        const next = new Map(prev);
        for (const localId of rollBack) {
          const method = confirmed.get(localId)?.method;
          if (method) next.set(localId, method);
          else next.delete(localId);
        }
        return next;
      });
      showErrorToast('Failed to update review state — please try again.', err);
      return false;
    } finally {
      for (const localId of changed) {
        const pending = (reviewPendingRef.current.get(localId) ?? 1) - 1;
        if (pending <= 0) reviewPendingRef.current.delete(localId);
        else reviewPendingRef.current.set(localId, pending);
      }
    }
  }

  // Scroll to an element and put focus on it, once the closing dialog has finished (two frames), so Radix's own focus work
  // and the page jump it can cause are over before this lands.
  function goAndFocus(elementId: string): void {
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        const el = document.getElementById(elementId);
        if (!el) return;
        el.scrollIntoView({ behavior: scrollBehavior(), block: 'start' });
        el.focus({ preventScroll: false });
      }),
    );
  }

  // The write confirmation's shortcuts: each closes it without returning focus to the header button, then takes the reviewer there.
  function handleWriteReviewUnreviewed(): void {
    setWriteHandOver(true);
    setConfirmDialogOpen(false);
    // The items still to review are the review wizard's Final review (decision 10: the page's queue is gone).
    if (wizardModel.steps.length > 0) {
      openWizard({ phase: 3 }, null);
      return;
    }
    setTab('tree');
    goAndFocus('proposed-tree');
  }

  // The warnings to fix are decided in the review wizard (decision 10): the write dialog's link opens it at the Fixes.
  function handleWriteShowWarnings(): void {
    setWriteHandOver(true);
    setConfirmDialogOpen(false);
    openWizard({ phase: 1 }, null);
  }

  // Entries left out of the write, directly or through an excluded ancestor: the preview's "excluded" count.
  function handleWriteShowExcluded(): void {
    const byId = new Map(diff.map((entry) => [entry.localId, entry]));
    const cache = new Map<string, boolean>();
    const nodeIds = new Set(diff.filter((entry) => isExcludedWithAncestors(entry, byId, cache)).map((entry) => entry.localId));
    setWriteHandOver(true);
    setConfirmDialogOpen(false);
    setTab('tree');
    setFocusWarning({ kind: 'excluded_items', label: 'Left out of the write', nodeIds });
    goAndFocus('proposed-tree');
  }

  // Re-runs a failed enhancement pass for the items its warning lists, a
  // batch at a time (one LLM call each, so no request runs for minutes) and
  // stops at the first batch error or when the reviewer presses Stop. Items
  // that fail again are not re-sent within the same run. Each batch's reply
  // is merged in per item -- the server's version of an enhanced entry, but
  // this page's own `reviewed` flag, since a reply can predate a mark.
  async function handleRetryEnhancement(kind: string, batches: { pass: RetryablePass; localIds: string[] }[]): Promise<void> {
    if (!id || retryProgress) return;
    const total = batches.reduce((sum, batch) => sum + batch.localIds.length, 0);
    let done = 0;
    let enhanced = 0;
    let failed = 0;
    let skipped = 0;
    retryCancelRef.current = false;
    setRetryProgress({ kind, done, total });
    try {
      outer: for (const { pass, localIds } of batches) {
        const batchSize = RETRY_ENHANCEMENT_BATCH_SIZE[pass];
        for (let start = 0; start < localIds.length; start += batchSize) {
          if (retryCancelRef.current) break outer;
          const batch = localIds.slice(start, start + batchSize);
          const result = await retryEnhancement(id, { kind, pass, localIds: batch });
          const serverById = new Map(((result.dryRunDiff as DryRunDiffEntry[] | null) ?? []).map((entry) => [entry.localId, entry]));
          const enhancedSet = new Set(result.enhanced);
          setDiff((prev) =>
            prev.map((entry) => {
              const server = serverById.get(entry.localId);
              return enhancedSet.has(entry.localId) && server ? { ...server, reviewed: entry.reviewed } : entry;
            }),
          );
          setWarnings((result.warnings as (WarningRecord | string)[] | null) ?? []);
          enhanced += result.enhanced.length;
          failed += result.failed.length;
          skipped += result.skipped.length;
          done += batch.length;
          setRetryProgress({ kind, done, total });
        }
      }
      const stopped = retryCancelRef.current && done < total;
      showToast(
        `${stopped ? 'Stopped. ' : ''}${enhanced.toLocaleString()} enhanced` +
          (failed > 0 ? `, ${failed.toLocaleString()} still failing` : '') +
          (skipped > 0 ? `, ${skipped.toLocaleString()} left alone (excluded or edited)` : '') +
          '.',
        failed > 0 || skipped > 0 || stopped ? 'warning' : 'success',
      );
    } catch {
      showToast(
        `Retry stopped after ${enhanced.toLocaleString()} enhanced — the model call failed. Try again, or resubmit the job.`,
        'error',
      );
    } finally {
      setRetryProgress(null);
    }
  }

  // Marks integrity warnings handled. Optimistic, like handleSetReviewed;
  // a failure puts back each affected record's own prior value.
  // Narrow the tree to a warning's items and bring it into view. A prior name/action filter would silently hide some of the items
  // the row's count promises, so those are reset.
  function handleFocusKind(kind: string, nodeIds: string[], label: string): void {
    setFocusWarning({ kind, label, nodeIds: new Set(nodeIds) });
    setFilterAction(null);
    setFilterText('');
    setTab('tree');
    requestAnimationFrame(() =>
      document.getElementById('proposed-tree')?.scrollIntoView({ behavior: scrollBehavior(), block: 'start' }),
    );
  }

  // Write while blocked opens the review at its next open step (decision 10); the live region says why the write dialog did not open.
  function handleWriteClick(): void {
    if (externalParentBlockedReason) {
      setQueueAnnouncement(`Write is blocked: ${externalParentBlockedReason}`);
      goAndFocus('external-parent-gate');
      return;
    }
    if (writeGate.firstBlocker) {
      setQueueAnnouncement(`Write is blocked: ${blockedSummary(writeGate)} before writing. Opening the review.`);
      openWizard({ stepId: firstOpenStep(wizardModel)?.id }, null);
      return;
    }
    setWriteHandOver(false);
    setConfirmDialogOpen(true);
  }

  // Reparent/reorder -- guarded by isDiffMutatingRef same as
  // handleToggleExclude (a move can be fired rapidly via drag, same
  // re-entry risk as the exclude checkbox). Applies the move to local
  // state IMMEDIATELY (applyMoveOptimistically mirrors the server's own
  // splice algorithm) so a drag reads as instant instead of waiting on a
  // full request/response round-trip -- real user feedback: the
  // server-round-trip-only version felt laggy compared to the design
  // mockup's pure-local-state drag, which had zero network latency by
  // construction. Safe because DiffTree's own client-side canNest/cycle
  // validation already ran before onMove was ever called -- the only ways
  // the server can still reject (an already-linked entry, a stale
  // mismatched anchor) are both rare and reverted below on failure, same
  // as every other diff mutation's error handling. The server's response
  // still overwrites local state on success -- this is a preview, not a
  // second source of truth.
  async function handleMoveEntry(localId: string, input: MoveDiffEntryInput): Promise<void> {
    if (!id || isDiffMutatingRef.current) return;
    isDiffMutatingRef.current = true;
    setIsDiffMutating(true);
    const previousDiff = diffRef.current;
    setDiff((current) => applyMoveOptimistically(current, localId, input));
    try {
      const result = await moveDiffEntry(id, localId, input);
      setDiff(mergeServerDiff((result.dryRunDiff as DryRunDiffEntry[] | null) ?? []));
    } catch (err) {
      // Back to the tree as it was, but never to a stale reviewed flag.
      setDiff(mergeServerDiff(previousDiff, true));
      showErrorToast('Failed to move — please try again.', err);
    } finally {
      isDiffMutatingRef.current = false;
      setIsDiffMutating(false);
    }
  }

  // The reviewer changes an item's type within the ladder; the server checks it and answers with the diff (no optimistic change: a refused
  // type must not flicker into the tree).
  async function handleChangeType(localId: string, type: string): Promise<void> {
    if (!id || isDiffMutatingRef.current) return;
    isDiffMutatingRef.current = true;
    setIsDiffMutating(true);
    try {
      const result = await changeDiffEntryType(id, localId, type);
      setDiff(mergeServerDiff((result.dryRunDiff as DryRunDiffEntry[] | null) ?? []));
    } catch (err) {
      showErrorToast('Failed to change the type — please try again.', err);
    } finally {
      isDiffMutatingRef.current = false;
      setIsDiffMutating(false);
    }
  }

  // isDiffMutatingRef/isDiffMutating are shared with handleToggleExclude
  // and handleMoveEntry above, not just with
  // handleAddChild below -- this serializes Save against ALL of those
  // sibling handlers, which has one remaining, currently-unaddressed
  // consequence: the Bulk Include/Exclude buttons' `disabled` prop reads
  // isDiffMutating too, so they now also disable while a save/add-child is
  // in flight (previously they didn't). Reconciling that disabled scope is
  // a separate, larger change (SWEEP.md section 9) -- not attempted here.
  async function handleSaveEdit(
    localId: string,
    patch: {
      title: string;
      description: string;
      customerId?: string | null;
      tags?: string[];
      seCoverageRef?: string | null;
      requirementType?: string | null;
      discipline?: string | null;
    },
  ): Promise<void> {
    if (!id) return;
    if (isDiffMutatingRef.current) {
      // NodeDetailPanel's own save() exits edit mode regardless of whether
      // this guarded call actually runs, so without this toast a typed
      // edit could silently disappear from the UI (SWEEP.md section 9).
      showToast('Try again — another change is still saving.', 'error');
      return;
    }
    isDiffMutatingRef.current = true;
    setIsDiffMutating(true);
    try {
      const result = await editDiffEntry(id, localId, patch);
      setDiff(mergeServerDiff((result.dryRunDiff as DryRunDiffEntry[] | null) ?? []));
      setEditedIds((prev) => new Set(prev).add(localId));
      showToast('Changes saved.', 'success');
    } catch (err) {
      showErrorToast('Failed to save changes — please try again.', err);
    } finally {
      isDiffMutatingRef.current = false;
      setIsDiffMutating(false);
    }
  }

  // P9d review gate: accept (or withdraw) a generated acceptance-criteria proposal. Serialized with the other diff mutations; re-throws on
  // failure so ProposalCard's own pending state resets.
  // "Create as new item" for a skipped near-duplicate, and its undo. Serialized with the other diff changes; re-throws so the dialog can say it failed.
  async function handleOverrideDuplicate(localId: string, options: { linkTree: boolean; relateToExisting: boolean }): Promise<void> {
    await changeDuplicateChoice(() => overrideDuplicate(id!, localId, options));
  }

  async function handleUndoDuplicateOverride(localId: string): Promise<void> {
    await changeDuplicateChoice(() => undoDuplicateOverride(id!, localId));
  }

  async function handleSetSkipApproval(localId: string, approved: boolean): Promise<void> {
    await changeDuplicateChoice(() => setDuplicateSkipApproval(id!, localId, approved));
  }

  // Which existing items a row's customer code links to, and the opt-in to fill an existing item's empty Customer ID. Serialized with the other diff changes.
  async function handleChooseCustomerLink(localId: string, code: string, adoIds: number[]): Promise<void> {
    await changeDuplicateChoice(() => chooseCustomerLink(id!, localId, code, adoIds));
  }

  async function handleSetCustomerIdFill(localId: string, value: string | null): Promise<void> {
    await changeDuplicateChoice(() => setCustomerIdFill(id!, localId, value));
  }

  async function changeDuplicateChoice(call: () => Promise<{ dryRunDiff: unknown }>): Promise<void> {
    if (!id) return;
    if (isDiffMutatingRef.current) {
      showToast('Try again — another change is still saving.', 'error');
      throw new Error('another change is saving');
    }
    isDiffMutatingRef.current = true;
    setIsDiffMutating(true);
    try {
      const result = await call();
      setDiff(mergeServerDiff((result.dryRunDiff as DryRunDiffEntry[] | null) ?? []));
      try {
        setSummary(await getSummary(id));
      } catch {
        // Best-effort: the counts catch up on the next successful fetch.
      }
    } catch (err) {
      showErrorToast(getServerMessage(err) ?? 'Failed to update — please try again.', err);
      throw err;
    } finally {
      isDiffMutatingRef.current = false;
      setIsDiffMutating(false);
    }
  }

  async function handleSetProposalAccepted(localId: string, accepted: boolean): Promise<void> {
    if (!id) return;
    if (isDiffMutatingRef.current) {
      showToast('Try again — another change is still saving.', 'error');
      return;
    }
    isDiffMutatingRef.current = true;
    setIsDiffMutating(true);
    try {
      const result = await setProposalAccepted(id, localId, accepted);
      setDiff(mergeServerDiff((result.dryRunDiff as DryRunDiffEntry[] | null) ?? []));
    } catch (err) {
      showErrorToast('Failed to update the proposal — please try again.', err);
      throw err;
    } finally {
      isDiffMutatingRef.current = false;
      setIsDiffMutating(false);
    }
  }

  // The reviewer's edit of an entry's business impact, or its accept/withdraw. Serialized with the other diff changes, like the proposal.
  async function handleSetImpact(localId: string, change: { text?: string; accepted?: boolean }): Promise<void> {
    if (!id) return;
    if (isDiffMutatingRef.current) {
      showToast('Try again — another change is still saving.', 'error');
      return;
    }
    isDiffMutatingRef.current = true;
    setIsDiffMutating(true);
    try {
      const result = await setImpact(id, localId, change);
      setDiff(mergeServerDiff((result.dryRunDiff as DryRunDiffEntry[] | null) ?? []));
    } catch (err) {
      showErrorToast('Failed to update the business impact — please try again.', err);
      throw err;
    } finally {
      isDiffMutatingRef.current = false;
      setIsDiffMutating(false);
    }
  }

  // "To be discussed": park a chat proposal in the item's ADO Discussion; the item's own text is untouched. Serialized with the other diff
  // mutations; re-throws on failure so the chat keeps the proposal card.
  async function handleAddDiscussion(localId: string, entry: { proposedTitle?: string; proposedDescription?: string }): Promise<void> {
    if (!id) return;
    if (isDiffMutatingRef.current) {
      showToast('Try again — another change is still saving.', 'error');
      throw new Error('another change is still saving');
    }
    isDiffMutatingRef.current = true;
    setIsDiffMutating(true);
    try {
      const result = await addDiscussionEntry(id, localId, entry);
      setDiff(mergeServerDiff((result.dryRunDiff as DryRunDiffEntry[] | null) ?? []));
      showToast('Added to the discussion; it will be posted to Azure DevOps when you write.', 'success');
    } catch (err) {
      showErrorToast('Failed to add to the discussion — please try again.', err);
      throw err;
    } finally {
      isDiffMutatingRef.current = false;
      setIsDiffMutating(false);
    }
  }

  async function handleRemoveDiscussion(localId: string, entryId: string): Promise<void> {
    if (!id) return;
    if (isDiffMutatingRef.current) {
      showToast('Try again — another change is still saving.', 'error');
      return;
    }
    isDiffMutatingRef.current = true;
    setIsDiffMutating(true);
    try {
      const result = await removeDiscussionEntry(id, localId, entryId);
      setDiff(mergeServerDiff((result.dryRunDiff as DryRunDiffEntry[] | null) ?? []));
    } catch (err) {
      showErrorToast('Failed to remove the discussion item — please try again.', err);
    } finally {
      isDiffMutatingRef.current = false;
      setIsDiffMutating(false);
    }
  }

  // CR-7d rescore: re-throws on failure so NodeDetailPanel's own
  // try/catch/finally (its loading-button guard) knows the call failed --
  // this function's job is persisting a success and surfacing a toast
  // either way, not owning the caller's local UI state.
  async function handleRescore(localId: string): Promise<void> {
    if (!id) return;
    try {
      const result = await rescoreDiffEntry(id, localId);
      setDiff(mergeServerDiff((result.dryRunDiff as DryRunDiffEntry[] | null) ?? []));
      showToast('Rescored.', 'success');
    } catch (err) {
      // The server's own reason (e.g. "Rescore did not return a usable score")
      // when it sent one, so the user sees WHY -- full context is behind Details.
      const reason = getServerMessage(err);
      showErrorToast(
        reason ? `Failed to rescore — ${reason.length > 200 ? `${reason.slice(0, 200)}…` : reason}` : 'Failed to rescore — please try again.',
        err,
      );
      throw err;
    }
  }

  // The assistant's suggestion is kept with the item so it survives closing the chat and stepping to another item (DESIGN.md §11.4.6). Both
  // calls are best effort: a failure only means the suggestion will not be restored later; it is still on screen, so no error is shown.
  async function handleSuggest(localId: string, proposal: { proposedTitle: string | null; proposedDescription: string | null }): Promise<void> {
    if (!id) return;
    try {
      const result = await setSuggestion(id, localId, proposal);
      setDiff(mergeServerDiff((result.dryRunDiff as DryRunDiffEntry[] | null) ?? []));
    } catch {
      // not restored later; nothing the reviewer must do
    }
  }

  async function handleDecideSuggestion(localId: string, decision: 'rejected' | 'discussed', suggestionId?: string): Promise<void> {
    if (!id) return;
    try {
      const result = await decideSuggestion(id, localId, decision, suggestionId);
      setDiff(mergeServerDiff((result.dryRunDiff as DryRunDiffEntry[] | null) ?? []));
    } catch {
      // the decision is not recorded: the suggestion may come back when the item is opened again, and can be dismissed again
    }
  }

  // Applies a suggestion keeping what it replaces (for Undo), then re-scores once if the item had a score: the text is new, so the old score is stale.
  async function handleApplySuggestion(localId: string, patch: { title: string; description: string }, suggestionId?: string): Promise<void> {
    if (!id) return;
    if (isDiffMutatingRef.current) {
      showToast('Try again — another change is still saving.', 'error');
      throw new Error('another change is still saving');
    }
    const wasScored = diffRef.current.find((entry) => entry.localId === localId)?.qualityScore != null;
    isDiffMutatingRef.current = true;
    setIsDiffMutating(true);
    try {
      const result = await editDiffEntry(id, localId, { ...patch, snapshot: true, ...(suggestionId ? { suggestionId } : {}) });
      setDiff(mergeServerDiff((result.dryRunDiff as DryRunDiffEntry[] | null) ?? []));
      setEditedIds((prev) => new Set(prev).add(localId));
      showToast('Suggestion applied.', 'success');
    } catch (err) {
      showErrorToast('Failed to apply the suggestion — please try again.', err);
      throw err;
    } finally {
      isDiffMutatingRef.current = false;
      setIsDiffMutating(false);
    }
    if (wasScored) {
      try {
        await handleRescore(localId); // its own toasts say what happened; the applied text stays either way
      } catch {
        // the item is shown as edited since it was scored, with Re-check quality available
      }
    }
  }

  async function handleRevertSuggestion(localId: string): Promise<void> {
    if (!id) return;
    try {
      const result = await revertDiffEntry(id, localId);
      setDiff(mergeServerDiff((result.dryRunDiff as DryRunDiffEntry[] | null) ?? []));
      showToast('Undone: the previous text and score are back.', 'success');
    } catch (err) {
      showErrorToast(getServerMessage(err) ?? 'Failed to undo — please try again.', err);
      throw err;
    }
  }

  // Re-throws on failure, same contract as handleRescore above -- lets
  // NodeDetailPanel's own per-figure loading-button guard know the call
  // failed and reset itself, rather than this function owning that local
  // UI state. No diff/setDiff update needed on success: attaching a figure
  // doesn't change dryRunDiff, only JobFigureFile server-side.
  async function handleAttachFigure(localId: string, figureId: string): Promise<void> {
    if (!id) return;
    try {
      await attachFigureToAdo(id, localId, figureId);
      showToast('Figure uploaded to Azure DevOps.', 'success');
    } catch (err) {
      showErrorToast('Failed to upload figure — please try again.', err);
      throw err;
    }
  }

  // Moves one of an entry's tables to another item; the toast's Undo moves it back. Re-throws on failure so the table shows the reason.
  async function handleMoveTable(sourceLocalId: string, tableId: string, targetLocalId: string): Promise<void> {
    if (!id) return;
    if (isDiffMutatingRef.current) throw new Error('Another change is still saving. Try again in a moment.');
    isDiffMutatingRef.current = true;
    setIsDiffMutating(true);
    try {
      const result = await moveTable(id, sourceLocalId, tableId, targetLocalId);
      const targetTitle = figureMoveTargets.find((target) => target.localId === targetLocalId)?.title;
      setDiff(mergeServerDiff((result.dryRunDiff as DryRunDiffEntry[] | null) ?? []));
      showToast(`Table moved to ${targetTitle ?? 'the other item'}`, 'success', {
        label: 'Undo',
        onAction: () => {
          void handleMoveTable(targetLocalId, tableId, sourceLocalId).catch((err) => showErrorToast(getServerMessage(err) ?? 'Could not undo. Please try again.', err));
        },
      });
    } finally {
      isDiffMutatingRef.current = false;
      setIsDiffMutating(false);
    }
  }

  // Moves one of an entry's figures to another item, or detaches it (target null). Re-throws on failure so the figure
  // card shows the server's reason inline and keeps the figure where it is. The write preview is fetched each time the
  // write dialog opens, so no cached preview needs refreshing here.
  async function handleMoveFigure(sourceLocalId: string, figureId: string, targetLocalId: string | null): Promise<void> {
    if (!id) return;
    if (isDiffMutatingRef.current) throw new Error('Another change is still saving. Try again in a moment.');
    isDiffMutatingRef.current = true;
    setIsDiffMutating(true);
    try {
      const result = await moveFigure(id, sourceLocalId, figureId, targetLocalId);
      // Same label the picker showed, including the parent, so same-named items stay apart.
      const targetTitle = targetLocalId != null ? figureMoveTargets.find((target) => target.localId === targetLocalId)?.title : undefined;
      setDiff(mergeServerDiff((result.dryRunDiff as DryRunDiffEntry[] | null) ?? []));
      if (targetLocalId == null) {
        showToast('Figure will not be attached', 'success', {
          label: 'Undo',
          onAction: () => {
            // Attaching again is a move to the item's own id.
            void handleMoveFigure(sourceLocalId, figureId, sourceLocalId).catch((err) => showErrorToast(getServerMessage(err) ?? 'Could not undo. Please try again.', err));
          },
        });
      } else if (targetLocalId === sourceLocalId) {
        showToast('Figure will be attached again', 'success');
      } else {
        showToast(`Figure moved to ${targetTitle ?? 'the other item'}`, 'success');
      }
    } finally {
      isDiffMutatingRef.current = false;
      setIsDiffMutating(false);
    }
  }

  // Manual retry for a trace link that failed to write during confirm() --
  // Refetches the job on success (see the comment inside the function) so
  // traceLinkFailures and warnings both resync from the server's own
  // recompute -- re-throws on failure with the same contract as
  // handleAttachFigure above, letting NodeDetailPanel's per-row
  // loading-button guard know the call failed.
  async function handleRetryTraceLink(failureId: string): Promise<void> {
    if (!id) return;
    try {
      await retryTraceLinkWrite(id, failureId);
      // Resync from the server rather than only clearing the retried id
      // locally: JobsService.retryTraceLinkWrite already recomputes both
      // the remaining traceLinkFailures AND the trace_link_write_failed
      // job warning server-side (shrinking or removing it) -- a local-only
      // update would leave the warning banner stale, and re-deriving its
      // exact text/nodeIds logic here would duplicate server logic that can
      // drift. A stale local traceLinkFailures list was a confirmed real
      // bug: without this refetch, navigating to another node and back
      // showed the just-fixed link as failed again (its row was deleted
      // server-side but still present in this component's own state), and
      // re-clicking retry 404s on the already-deleted row.
      const job = await getJob(id);
      setTraceLinkFailures(job.traceLinkFailures ?? []);
      setWarnings(job.warnings ?? []);
      showToast('Trace link written to Azure DevOps.', 'success');
    } catch (err) {
      showErrorToast('Failed to write trace link — please try again.', err);
      throw err;
    }
  }

  // Same shared isDiffMutatingRef/isDiffMutating gap as handleSaveEdit
  // above: this also serializes against handleToggleExclude
  // and handleMoveEntry. See handleSaveEdit's comment above.
  async function handleAddChild(parentLocalId: string | null, input: { type: string; title: string; description: string }): Promise<void> {
    if (!id) return;
    if (isDiffMutatingRef.current) {
      showToast('Try again — another change is still saving.', 'error');
      return;
    }
    isDiffMutatingRef.current = true;
    setIsDiffMutating(true);
    try {
      const result = await addDiffEntry(id, { parentLocalId, ...input });
      setDiff(mergeServerDiff((result.dryRunDiff as DryRunDiffEntry[] | null) ?? []));
      showToast('Item added.', 'success');
    } catch (err) {
      showErrorToast('Failed to add item — please try again.', err);
    } finally {
      isDiffMutatingRef.current = false;
      setIsDiffMutating(false);
    }
  }

  // The confirm-time duplicate-index update is best-effort and records a failure in the audit trail; offer the repair until a later rebuild
  // entry shows it was done.
  const needsDedupRebuild = useMemo(() => {
    let lastFailure = -Infinity;
    let lastRebuild = -Infinity;
    for (const entry of audit) {
      const at = Date.parse(entry.createdAt);
      if (entry.message.startsWith('Dedup index may be only partly updated')) lastFailure = Math.max(lastFailure, at);
      else if (entry.message.startsWith('Duplicate index rebuilt')) lastRebuild = Math.max(lastRebuild, at);
    }
    return lastFailure > -Infinity && lastRebuild < lastFailure;
  }, [audit]);

  async function handleReindexDedup(): Promise<void> {
    if (!id) return;
    setIsReindexing(true);
    try {
      const result = await reindexDedup(id);
      setReindexDialogOpen(false);
      showToast(`Duplicate index rebuilt for ${result.indexed} items`, 'success');
    } catch (err) {
      setReindexDialogOpen(false);
      showErrorToast(getServerMessage(err) ?? 'Failed to rebuild the duplicate index. Please try again.', err);
    } finally {
      setIsReindexing(false);
    }
    try {
      setAudit(await getAudit(id));
    } catch {
      // The list refresh is a courtesy; the toast already carries the outcome.
    }
  }

  async function handleShowAudit(): Promise<void> {
    if (!id) return;
    setTab('audit');
    setAudit(await getAudit(id));
    // Best-effort: debug captures are a bonus explaining WHY a warning
    // fired, not a required part of the audit trail -- a failure here must
    // never block the (already-loaded) real AuditEntry rows from showing.
    try {
      setDebugCaptures(await getDebugCaptures(id));
    } catch {
      setDebugCaptures([]);
    }
    // Same best-effort reasoning: the usage panel must never block the audit rows.
    try {
      const rows = await getTokenUsage(id);
      setTokenUsage(Array.isArray(rows) ? rows : []);
    } catch {
      setTokenUsage([]);
    }
  }

  const selectedEntry = diff.find((entry) => entry.localId === selectedId) ?? null;

  // localId -> title lookup across the WHOLE job's diff -- lets
  // TraceLinkChips resolve an intraJob trace link's target to a real title
  // instead of showing its raw internal id (e.g. "br0_n7"). See
  // TraceLinkChips.tsx's own doc comment.
  const traceTargetTitles = useMemo(
    () => Object.fromEntries(diff.map((e) => [e.localId, e.title])) as Record<string, string>,
    [diff],
  );

  // localId -> full entry lookup -- lets NodeDetailPanel look up a 'create'
  // entry's own parent (by parentLocalId) to check whether the PARENT
  // already resolved to 'reuse'/'dedup_skip' (a real existing ADO item),
  // so it can tell the reviewer "this will be linked under an existing
  // parent" instead of leaving that only implicit in the parent row's own
  // badge, several rows away in the tree.
  const writtenLocalIdSet = useMemo(() => new Set(writtenLocalIds), [writtenLocalIds]);
  // Items a figure can be moved to: only items that can receive an automatic attachment (created by this job, not excluded, not
  // already written). The parent's title tells same-named items apart.
  const figureMoveTargets = useMemo(() => {
    const byId = new Map(diff.map((entry) => [entry.localId, entry]));
    return diff
      .filter((entry) => entry.action === 'create' && !entry.excluded && !writtenLocalIdSet.has(entry.localId))
      .map((entry) => {
        const parent = entry.parentLocalId != null ? byId.get(entry.parentLocalId) : undefined;
        return {
          localId: entry.localId,
          type: entry.type,
          title: parent ? `${entry.title} (in ${parent.title})` : entry.title,
          customerId: entry.customerId ?? null,
        };
      });
  }, [diff, writtenLocalIdSet]);
  const diffByLocalId = useMemo(() => Object.fromEntries(diff.map((e) => [e.localId, e])), [diff]);

  // DESIGN.md §11.4.1 -- an Epic/Feature has no quality rubric, so its
  // Scope group (NodeDetailPanel.tsx) shows what it covers instead: real
  // Feature/Requirement descendant counts from the diff tree. A
  // children-by-parent index + a memoized per-node walk, not a `.filter`
  // call inside recursion, so this stays O(n) even on a large document.
  const descendantCountsByLocalId = useMemo(() => {
    const childrenByParent = new Map<string, DryRunDiffEntry[]>();
    for (const entry of diff) {
      if (entry.parentLocalId) {
        // push onto the existing array, not a spread-rebuild -- the spread
        // form copies the whole sibling array on every single insert, so a
        // parent with M children cost O(M^2) to index despite this
        // function's own comment claiming O(n) overall.
        const siblings = childrenByParent.get(entry.parentLocalId);
        if (siblings) siblings.push(entry);
        else childrenByParent.set(entry.parentLocalId, [entry]);
      }
    }
    const cache = new Map<string, { epics: number; features: number; requirements: number }>();
    function countFor(localId: string): { epics: number; features: number; requirements: number } {
      const cached = cache.get(localId);
      if (cached) return cached;
      let epics = 0;
      let features = 0;
      let requirements = 0;
      for (const child of childrenByParent.get(localId) ?? []) {
        if (child.type === 'Epic') epics += 1;
        if (child.type === 'Feature') features += 1;
        if (child.type === 'Requirement') requirements += 1;
        const sub = countFor(child.localId);
        epics += sub.epics;
        features += sub.features;
        requirements += sub.requirements;
      }
      const result = { epics, features, requirements };
      cache.set(localId, result);
      return result;
    }
    const result: Record<string, { epics: number; features: number; requirements: number }> = {};
    for (const entry of diff) result[entry.localId] = countFor(entry.localId);
    return result;
  }, [diff]);

  // Real gap this closes (user-reported): a conflict warning's
  // "[localId: ...]" is internal to THIS run and never a real ADO work
  // item number -- for a near-duplicate that's already an ADO item
  // (dedup_skip/reuse), this lets CollapsibleWarnings offer a real deep
  // link to it instead of only the meaningless-outside-this-app localId.
  // Only entries with a real existingAdoId are included.
  const adoIdByLocalId = useMemo(() => {
    const result: Record<string, number> = {};
    for (const entry of diff) {
      if (entry.existingAdoId != null) result[entry.localId] = entry.existingAdoId;
    }
    return result;
  }, [diff]);

  // Disambiguates CollapsibleWarnings' per-nodeId "Review item" buttons --
  // real gap this closes (user-reported): 2-3 buttons all labeled "Review
  // item ->" sitting side by side read as duplicated UI even though each
  // targets a different item, since nothing on the button itself says
  // which item it is.
  const titleByLocalId = useMemo(() => {
    const result: Record<string, string> = {};
    for (const entry of diff) result[entry.localId] = entry.title;
    return result;
  }, [diff]);

  // Typed notices stored with the run (phase 'notice'), for the "How this run went" summary.
  const historyNotices = useMemo(
    () =>
      eventHistory
        .filter((event) => event.phase === 'notice' && isValidNotice(event.detail))
        .reduce<Notice[]>((list, event) => mergeNotice(list, event.detail as unknown as Notice), []),
    [eventHistory],
  );
  const titleByLocalIdMap = useMemo(() => new Map(Object.entries(titleByLocalId)), [titleByLocalId]);

  // Reviewer progress, from the server-persisted flag on each diff entry.
  const reviewedIds = useMemo(() => new Set(diff.filter((entry) => entry.reviewed).map((entry) => entry.localId)), [diff]);
  // Items the reviewer has decided on: marked reviewed, or left out of the write (directly or through an excluded ancestor, which
  // confirm drops too). One set for the warning rows, the banner count and the write gate, so they cannot disagree.
  // Items left out of the write (themselves or through an excluded parent): what decides a confirmed conflict besides its acknowledgement.
  const leftOutIds = useMemo(() => {
    const byId = new Map(diff.map((entry) => [entry.localId, entry]));
    const cache = new Map<string, boolean>();
    return new Set(diff.filter((entry) => isExcludedWithAncestors(entry, byId, cache)).map((entry) => entry.localId));
  }, [diff]);
  const handledIds = useMemo(() => {
    const byId = new Map(diff.map((entry) => [entry.localId, entry]));
    const cache = new Map<string, boolean>();
    const handled = new Set<string>();
    for (const entry of diff) if (entry.reviewed || isExcludedWithAncestors(entry, byId, cache)) handled.add(entry.localId);
    return handled;
  }, [diff]);

  // What the Write bar says the write is made of: the items in the job and the ones left out (themselves or under an excluded parent).
  // From the diff as it stands, so it is there before the Write dialog (whose server preview is not) and follows an Include or Exclude at once.
  const reviewTotalsOf = useMemo(() => reviewTotals(diff), [diff]);
  const writeCounts = useMemo(() => ({ leftOut: reviewTotalsOf.leftOut, nothingToWrite: reviewTotalsOf.toCreate === 0 }), [reviewTotalsOf]);
  const activeExternalRoots = useMemo(
    () =>
      diff.filter(
        (entry) =>
          entry.parentLocalId === null &&
          entry.duplicateOverride?.linkTree !== false &&
          !leftOutIds.has(entry.localId),
      ),
    [diff, leftOutIds],
  );
  const includedRequirementCount = useMemo(
    () =>
      diff.filter(
        (entry) =>
          entry.type === 'Requirement' &&
          entry.action === 'create' &&
          !leftOutIds.has(entry.localId),
      ).length,
    [diff, leftOutIds],
  );
  const externalParentBlockedReason = useMemo(() => {
    if (parentWorkItemId == null) return null;
    if (externalParentError) return externalParentError;
    if (externalParent && !externalParent.eligible) {
      return externalParent.ineligibleReason ?? `Parent work item #${parentWorkItemId} is not eligible.`;
    }
    return null;
  }, [parentWorkItemId, externalParentError, externalParent]);
  // Every included top-level item is linked under the parent (owner, 2026-12-21: one or many, as under an area path); a reused one is not re-parented.
  const rootsLinkedUnderParent = useMemo(() => activeExternalRoots.filter((root) => root.action === 'create').length, [activeExternalRoots]);
  const rootsLeftWhereTheyAre = activeExternalRoots.length - rootsLinkedUnderParent;

  async function handleApplyRequirementFields(): Promise<void> {
    if (!id || isDiffMutatingRef.current) return;
    const requirementType = bulkReqTypeDraft.trim() ? bulkReqTypeDraft.trim() : undefined;
    const discipline = bulkDisciplineDraft.trim() ? bulkDisciplineDraft.trim() : undefined;
    if (requirementType === undefined && discipline === undefined) return;
    isDiffMutatingRef.current = true;
    setIsDiffMutating(true);
    try {
      const result = await setRequirementMetadata(id, {
        ...(requirementType !== undefined ? { requirementType } : {}),
        ...(discipline !== undefined ? { discipline } : {}),
      });
      setDiff(mergeServerDiff((result.dryRunDiff as DryRunDiffEntry[] | null) ?? []));
      showToast('Requirement fields updated for included requirements.', 'success');
    } catch (err) {
      showErrorToast('Failed to update requirement fields — please try again.', err);
    } finally {
      isDiffMutatingRef.current = false;
      setIsDiffMutating(false);
    }
  }
  // "N of M reviewed" in the Write bar: the new items still in the write (not the written-only counts of the Write bar, which also count reuse and
  // near-duplicate entries), and how many of them are marked reviewed. The Jobs list shows the same count from the server.
  const reviewCounts = useMemo(() => reviewProgress(diff), [diff]);

  // Counted per warning TYPE (one row each in the panel), not per record:
  // "3 warnings need your attention" must match the 3 rows to fix or review.
  // Kinds that need nothing from the reviewer (group 'info') never count,
  // and neither does one the reviewer has finished.
  const warningKindGroups = useMemo(() => buildKindGroups(mergedWarnings), [mergedWarnings]);
  const trackableKinds = useMemo(() => warningKindGroups.filter((entry) => entry.group !== 'info'), [warningKindGroups]);
  // Per item, the warning kinds that list it: the item's dialog shows them as structure findings, apart from its quality issues.
  const structureFindingsByItem = useMemo(
    () => structureFindingsFor(trackableKinds, handledIds, leftOutIds),
    [trackableKinds, handledIds, leftOutIds],
  );
  // Proposed duplicate skips the reviewer has not approved: they block the write like a "Fix before writing" kind (the server applies the
  // same rule). Marking an item reviewed does not approve its skip; leaving it out of the write does decide it.
  const skipsToApprove = useMemo(() => {
    const byId = new Map(diff.map((entry) => [entry.localId, entry]));
    const cache = new Map<string, boolean>();
    return unapprovedSkipIds(diff, (entry) => isExcludedWithAncestors(entry, byId, cache));
  }, [diff]);
  // Items to create whose customer code several existing items carry and the reviewer has not chosen between: they block the write the same way
  // (the server applies the same rule).
  const linksToChoose = useMemo(() => {
    const byId = new Map(diff.map((entry) => [entry.localId, entry]));
    const cache = new Map<string, boolean>();
    return unchosenCustomerLinkIds(diff, (entry) => isExcludedWithAncestors(entry, byId, cache));
  }, [diff]);
  // The review wizard's phases and steps, for the page's phase chips and the Write bar (decision 10). The dialog builds its own from the same
  // inputs while open.
  const wizardModel = useMemo(
    () => buildWizardModel({ diff, kindGroups: warningKindGroups, reviewedIds, leftOutIds, warnings }),
    [diff, warningKindGroups, reviewedIds, leftOutIds, warnings],
  );
  function openWizard(at: { phase?: WizardPhaseId; stepId?: WizardStepId }, opener: HTMLElement | null): void {
    wizardOpenerRef.current = opener;
    setWizard((prev) => ({ open: true, seq: prev.seq + 1, initialPhase: at.phase, initialStepId: at.stepId }));
  }

  const writeGate = useMemo(
    () =>
      computeWriteGate(
        status === 'diff_ready' ? warningKindGroups : [],
        handledIds,
        status === 'diff_ready' ? skipsToApprove : [],
        leftOutIds,
        // Figures and tables no item carries that still need a decision (the server holds Write to the same count).
        status === 'diff_ready' ? unresolvedAssetCount(warnings) : 0,
        status === 'diff_ready' ? linksToChoose : [],
      ),
    [status, warningKindGroups, handledIds, skipsToApprove, leftOutIds, warnings, linksToChoose],
  );
  // The blocking count comes from the gate (an item the reviewer decided on is not open, whatever its record says), so the dialog
  // and the Write button never disagree.
  const writeWarningCounts = useMemo(() => {
    const counts = countWarningsForWrite(mergedWarnings);
    return { ...counts, open: { ...counts.open, fix: writeGate.blockers.length, review: openReviewRecordCount(warningKindGroups, handledIds) } };
  }, [mergedWarnings, writeGate, warningKindGroups, handledIds]);

  // Whether the focused warning is one the reviewer works through (fix or
  // review) rather than an informational one with nothing to mark.
  // Grouped the way the banner groups it, so a kind whose records are all auto_fixed counts as info.
  const focusGroup = focusWarning
    ? (warningKindGroups.find((entry) => entry.kind === focusWarning.kind)?.group ?? kindMeta(focusWarning.kind).group)
    : null;
  const focusReviewable = !!focusWarning && focusGroup !== 'info';

  // The focused warning's items still to be shown: its own set, minus the
  // ones already reviewed while "hide reviewed" is on. Drives the tree, the
  // bulk include/exclude and prev/next, so all three agree on the list.
  const warningVisibleIds = useMemo(() => {
    if (!focusWarning) return undefined;
    if (!hideReviewed || !focusReviewable) return focusWarning.nodeIds;
    return new Set([...focusWarning.nodeIds].filter((localId) => !reviewedIds.has(localId)));
  }, [focusWarning, focusReviewable, hideReviewed, reviewedIds]);
  // The review chips (the approved mockup, 2026-11-25): each review mark, then "Suggestion" (a suggestion waiting for a
  // decision) and "Left out" (left out itself or under a left-out parent, as the Write bar counts it). A chip with no item has no chip.
  const markChips = useMemo(() => {
    const byId = new Map(diff.map((entry) => [entry.localId, entry]));
    const cache = new Map<string, boolean>();
    const idsOf = (keep: (entry: DryRunDiffEntry) => boolean): Set<string> => new Set(diff.filter(keep).map((entry) => entry.localId));
    const chips = REVIEW_MARKS.map((mark) => ({
      key: mark,
      ids: idsOf((entry) => !!entry.derivedMarks?.includes(mark)),
      tip: mark === NO_REQUIREMENT_MARK ? NO_REQUIREMENT_TIP : MARK_TIP,
    }));
    chips.push({ key: 'Suggestion', ids: idsOf((entry) => entry.suggestion?.decision === 'pending'), tip: 'A suggested wording waiting for your decision. Nothing is applied until you accept it.' });
    chips.push({ key: 'Left out', ids: idsOf((entry) => isExcludedWithAncestors(entry, byId, cache)), tip: 'Left out of the write: unchecked, or under an unchecked parent.' });
    return chips.filter((chip) => chip.ids.size > 0);
  }, [diff]);
  const activeChip = markFilter ? markChips.find((chip) => chip.key === markFilter) : undefined;
  // "About this file" lists the decisions as they stand now: a rename switches in its item's dialog until the write, so it reads as accepted while
  // its item (local id "g_" + the heading's block id) carries the proposed title. A level removal is fixed for the job and keeps its decision.
  const aboutReading = useMemo(() => {
    const reading = fileReading?.reading;
    if (!reading) return null;
    const titleOf = new Map(diff.map((entry) => [entry.localId, entry.title]));
    return {
      ...reading,
      decisions: reading.decisions.map((d) => {
        const title = d.action === 'rename' && d.newTitle ? titleOf.get(`g_${d.headingId}`) : undefined;
        return title === undefined ? d : { ...d, decision: title === d.newTitle ? ('accept' as const) : ('keep' as const) };
      }),
    };
  }, [fileReading, diff]);
  // Quiet words a row adds after its marks: "Spelling fixed" for a heading the study corrected (its item's local id is "g_" + the heading's
  // block id), and "Accepted without ID" for the items of a counted acceptance the reviewer made.
  const rowNotes = useMemo(() => {
    const notes: Record<string, string[]> = {};
    const add = (localId: string, note: string): void => {
      notes[localId] = [...(notes[localId] ?? []), note];
    };
    for (const fix of fileReading?.reading?.fixes ?? []) add(`g_${fix.headingId}`, 'Spelling fixed');
    for (const group of warningKindGroups) {
      if (group.meta.ackPolicy === 'kind_counted' && group.records.length > 0 && group.records.every((record) => record.acknowledged)) {
        for (const localId of group.nodeIds) add(localId, 'Accepted without ID');
      }
    }
    return notes;
  }, [fileReading, warningKindGroups]);
  const activeMark = activeChip?.key ?? null;
  // A group filter, a warning focus and a mark together narrow to the items in all of them.
  const focusVisibleIds = useMemo(() => {
    const sets: Set<string>[] = [];
    if (warningVisibleIds) sets.push(warningVisibleIds);
    if (activeChip) sets.push(activeChip.ids);
    if (sets.length === 0) return undefined;
    return sets.reduce((acc, next) => new Set([...acc].filter((localId) => next.has(localId))));
  }, [warningVisibleIds, activeChip]);
  const focusReviewedCount = focusWarning ? [...focusWarning.nodeIds].filter((localId) => reviewedIds.has(localId)).length : 0;

  // Per-item reason shown as a chip on tree rows while a warning is
  // focused -- or that it's already reviewed.
  const reasonByLocalId = useMemo(() => {
    if (!focusWarning) return undefined;
    const meta = kindMeta(focusWarning.kind);
    const result: Record<string, { chip: string; tip: string; group: ReasonTone }> = {};
    for (const localId of focusWarning.nodeIds) {
      result[localId] =
        focusReviewable && reviewedIds.has(localId)
          ? { chip: 'Reviewed', tip: 'You marked this reviewed.', group: 'done' }
          : { chip: meta.chip, tip: meta.means, group: meta.group };
    }
    return result;
  }, [focusWarning, focusReviewable, reviewedIds]);

  // Banner for the details dialog: only while the open item is one of the
  // focused warning's own items (a reviewer who stepped outside the set, or
  // opened an unrelated row, shouldn't see a stale reason).
  const dialogReason = useMemo(() => {
    if (!focusWarning || !selectedId || !focusWarning.nodeIds.has(selectedId)) return null;
    const meta = kindMeta(focusWarning.kind);
    return { title: meta.title, todo: meta.todo, group: meta.group };
  }, [focusWarning, selectedId]);


  // Same filter predicate DiffTree applies internally (see its own `rows`
  // useMemo) -- NOT collapse-aware, since collapse state is internal to
  // DiffTree and not lifted here. Good enough for "step to the next
  // visible-by-filter item"; a collapsed subtree being skipped over by
  // prev/next is an acceptable simplification, not a correctness bug.
  const filteredForNav = useMemo(() => {
    const query = filterText.trim().toLowerCase();
    // In the order the tree draws them: the diff lists a wrapper Epic after its children.
    return orderLikeTree(diff).filter(
      (entry) => matchesDiffFilter(entry, filterAction, query) && (!focusVisibleIds || focusVisibleIds.has(entry.localId)),
    );
  }, [diff, filterAction, filterText, focusVisibleIds]);

  // Prev / next follow the risk order in queue mode, the filtered tree order otherwise.
  const navList = filteredForNav;

  function handleNavigateDialog(direction: 'prev' | 'next'): void {
    const currentIndex = navList.findIndex((entry) => entry.localId === selectedId);
    if (currentIndex === -1) return;
    const nextIndex = direction === 'next' ? Math.min(navList.length - 1, currentIndex + 1) : Math.max(0, currentIndex - 1);
    setSelectedId(navList[nextIndex].localId);
  }

  // A failed run with no stored failure event: the cause is only in the audit trail, so it is fetched for the card without a click.
  // Best effort: the card falls back to its generic line.
  const hasFailedEvent = eventHistory.some((event) => event.phase === 'job_failed');
  // Kept apart from `audit` (the Audit tab's list and the card's "View audit" button): reading the cause must change nothing else on screen.
  const [failureAudit, setFailureAudit] = useState<AuditEntry[]>([]);
  useEffect(() => {
    if (status !== 'failed' || hasFailedEvent || !id) return;
    let cancelled = false;
    void (async () => {
      try {
        const entries = await getAudit(id);
        if (!cancelled && Array.isArray(entries)) setFailureAudit(entries);
      } catch {
        // Best effort: without it the card keeps its generic line.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [status, hasFailedEvent, id]);
  const failureCause = useMemo(() => {
    const stored = describeStoredFailure(storedFailure ?? {});
    if (stored) return stored;
    const message = failureAuditMessage(failureAudit.length > 0 ? failureAudit : audit);
    return message === null ? null : describeFailureCause(message);
  }, [storedFailure, failureAudit, audit]);

  // The elapsed clock restarts with each attempt and each write: it never counts an earlier run or the wait for review.
  const isWriting = status === 'writing';
  // Until this run records its first event: a first attempt started with the job; a later run starts where this page first saw it.
  const runSeenAt = useMemo(() => new Date().toISOString(), [id, isWriting, jobRun.attempt]);
  const recordedRunStart = useMemo(
    () =>
      runStartedAt(
        [
          ...eventHistory.map((e) => ({ phase: e.phase, at: e.createdAt, attempt: (e.detail as { attempt?: number } | null)?.attempt })),
          ...mergedNarrations,
        ],
        isWriting,
        jobRun.attempt,
      ),
    [eventHistory, mergedNarrations, isWriting, jobRun.attempt],
  );
  const activeRunStartedAt = recordedRunStart ?? (isLive && (isWriting || jobRun.attempt > 1) ? runSeenAt : startedAt);

  const navIndex = navList.findIndex((entry) => entry.localId === selectedId);
  const hasPrevEntry = navIndex > 0;
  const hasNextEntry = navIndex !== -1 && navIndex < navList.length - 1;
  // Research #7: when the page's placeholder was drawn (a load over a second), the page cross-fades in instead of snapping.
  const contentFade = useSkeletonCrossfade(!loaded);

  if (loadError === 'not_found') return <NotFound />;

  if (loadError) {
    return (
      <div className="flex flex-col gap-3 p-4">
        <Alert severity="error">Couldn't load this job. Check your connection and try again.</Alert>
        <Button variant="outline" className="self-start" onClick={loadJob}>
          Retry
        </Button>
      </div>
    );
  }

  if (!loaded) {
    return (
      <div role="status" aria-busy="true" className="flex flex-col gap-3 p-4">
        {/* The placeholders below are not drawn for the first second (ui/Skeleton), so assistive technology is told at once. */}
        <span className="sr-only">Loading job…</span>
        <Skeleton className="h-6 w-1/3" />
        <Skeleton className="h-4 w-1/2" />
        <div className="grid grid-cols-3 gap-2.5">
          <Skeleton className="h-16" />
          <Skeleton className="h-16" />
          <Skeleton className="h-16" />
        </div>
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }

  // adoProject (the real Job column), falling back to the areaPath
  // derivation only for a historical job the backfill migration missed.
  const teamProject = adoProject ?? areaPath?.split('\\')[0] ?? null;
  // The real ADO credential lives server-side (credential vault); orgUrl
  // being set locally just signals "this browser has completed login" --
  // that's the gate for showing Confirm as available at all.
  const canWriteToAdo = !!orgUrl;
  const showTabs = shouldShowTabs(status, diff.length, audit.length);
  const showFilterBar = shouldShowFilterBar(diff.length);
  const showTiles = shouldShowTiles(status);
  // Structured failure detail (phase/elapsed/error type/message) from the
  // durable event history -- replaces a bare "Failed" chip + one flattened
  // AuditEntry line with the real context /level's exception handler
  // captured. `undefined` (not found) for jobs that predate this change,
  // or that failed somewhere other than /level -- the EmptyState below
  // falls back to today's plain AuditEntry-derived message in that case.
  const jobFailedEvent = eventHistory.find((event) => event.phase === 'job_failed');

  // Real gap this closes (confirmed live): the stepper's "Parse" node
  // covers both deterministic parsing AND per-figure vision-LLM
  // captioning, and "Analyze" covers deterministic_subtree's two
  // structurally different chunked passes, with no visible distinction
  // between either. Sourced entirely from data the backend already emits
  // -- nothing invented.
  const latestNarrationForSteps = mergedNarrations.at(-1) ?? null;
  // The same source ProgressBanner names its stage from (utils/liveStage), so the rail and the card never disagree (QA P2).
  const stepSubLabelByKey = stepSubLabelsFor(latestNarrationForSteps);

  // DESIGN.md §11.3.5: while a run is in progress the phases are a rail beside one phase view; once it stops, the stepper returns.
  const liveLayout = isLive && !!mode && !!status;
  // The stage the event stream reported, or, until it replays it (a reopened page), the job row's running phase: the rail, its panel and
  // the reading view all read this one value, so they never name different phases (finding 2026-12-14).
  const effectiveStage = stage ?? stageFromJobRow(status, jobRun.phasesDone, jobRun.phaseRunning);
  const readingStructureNow = status === 'running' && effectiveStage === 'structure';
  const latestPhaseForSteps =
    latestNarrationForSteps?.phase === 'job_failed' ? (latestNarrationForSteps.lastPhase ?? null) : (latestNarrationForSteps?.phase ?? null);
  // The rail also stays after the run stops (DESIGN.md §11.3.5): Review is then the phase in view, and the finished phases stay readable.
  const reviewLayout = !isLive && !!mode && !!status;
  const railOrientation = phaseRailOrientation(status);
  // Plan S4 / 2026-12-14: a job that reads its file's structure shows that reading as its own step (File read, then Sections).
  // The run's stored decision when there is one (finding 2026-12-14: inferring it from the reading's progress drew the legacy steps until the
  // reading began, then switched); a job from before it was stored keeps the inference.
  const readsStructure =
    storedReads ??
    (jobRun.phasesDone.includes('structure') || jobRun.phaseRunning === 'structure' || stage === 'structure' || storedFailure?.failedStage === 'structure' || narrations.some((n) => n.phase === 'structure'));
  const phaseModel =
    liveLayout || reviewLayout
      ? lifecyclePhases(mode as 'baseline' | 'survey', status as string, effectiveStage, latestPhaseForSteps, {
          reads: readsStructure,
          failedStage: storedFailure?.failedStage,
          done: jobRun.phasesDone.includes('structure'),
        })
      : null;
  const viewKey: LifecycleKey | null = phaseModel
    ? pickedPhase && phaseModel.phases.some((phase) => phase.key === pickedPhase)
      ? pickedPhase
      : phaseModel.liveKey
    : null;
  const phaseProducedByKey: Partial<Record<LifecycleKey, string>> = {};
  if (figureDescriptions.length > 0) {
    phaseProducedByKey.parse = `${figureDescriptions.length} figure${figureDescriptions.length === 1 ? '' : 's'} described`;
  }
  if (sectionResults.length > 0) {
    phaseProducedByKey.analyze = `${sectionResults.length} section${sectionResults.length === 1 ? '' : 's'} analyzed`;
  }
  const phaseRailRows: PhaseRailRow[] = (phaseModel?.phases ?? []).map((phase) => ({
    key: phase.key,
    label: phase.label,
    state: phase.state,
    line:
      phase.state === 'done'
        ? (phaseProducedByKey[phase.key] ?? 'Finished')
        : phase.state === 'current'
          ? (stepSubLabelByKey[phase.key] ?? 'In progress')
          : phase.state === 'awaiting'
            ? (status === 'pending' ? 'Queued' : 'Waiting for you')
            : phase.state === 'failed'
              ? 'Failed here'
              : phase.state === 'skipped'
                ? 'Skipped'
                : phase.pendingLine,
  }));
  // What belongs to one phase, shown with that phase instead of in a global stack.
  const phaseBody = (key: LifecycleKey): React.ReactNode => (
    <>
      {/* The run's own reading of the file replaces the wizard's overview once it is saved. */}
      {key === 'parse' && mode === 'survey' && fileContext && <FileContextPanel context={fileContext} />}
      {key === 'parse' && mode === 'survey' && !fileContext && documentOverview && <DocumentOverviewCard overview={documentOverview} />}
      {key === 'parse' && awaitsFileContext && (
        <p className="mb-4 text-sm text-ink-3">Still reading the content. What the AI understood appears here when it has.</p>
      )}
      {key === 'parse' && (
        <FigureDescriptions jobId={id!} items={figureDescriptions} outcomes={figureOutcomesByIndex} reasons={figureReasonsByIndex} />
      )}
      {key === 'analyze' && <SectionResults items={sectionResults} />}
    </>
  );

  // Review controls for the open item: only while a fix/review warning is
  // focused, the item belongs to it, and the job still accepts marking.
  // An item still blocking the write: keeping it as it is has to be a deliberate click, never the A or R key (DESIGN.md §11.3.6).
  const openFixIds = new Set(writeGate.blockers.flatMap((blocker) => blocker.nodeIds));
  const keepAsWrittenProps = (localId: string) =>
    openFixIds.has(localId)
      ? {
          keepAsWritten: true,
          markLabel: 'Keep as written',
          onKeyBlocked: () => announceAgain('This item has to be fixed or kept as written. Press the Keep as written button, or edit it.'),
        }
      : {};
  // An item opened from the tree can be reviewed from the dialog while it is a new item, still in review, and neither it nor a parent is excluded.
  const treeReviewEntry = (() => {
    if (!selectedId || status !== 'diff_ready') return undefined;
    const entry = diff.find((candidate) => candidate.localId === selectedId);
    if (!entry || entry.action !== 'create') return undefined;
    const byId = new Map(diff.map((candidate) => [candidate.localId, candidate] as const));
    return isExcludedWithAncestors(entry, byId, new Map()) ? undefined : entry;
  })();
  const dialogReview =
    treeReviewEntry
      ? {
          // Opened from the tree: the same two decisions, in the same place, without the queue's stepping on.
          ...keepAsWrittenProps(selectedId!),
          reviewed: reviewedIds.has(selectedId!),
          busy: isDiffMutating,
          onBusyAttempt: () => announceAgain('Still saving. Try again.'),
          onMark: () => void handleSetReviewed([selectedId!], true, { method: 'single' }),
          onUnmark: () => void handleSetReviewed([selectedId!], false),
          // X is a single key, so an exclude from here says what it did and offers the way back.
          onReject: () => {
            const { localId, title } = treeReviewEntry;
            void handleToggleExclude(localId, true).then(() =>
              showToast(`Excluded "${title}".`, 'success', { label: 'Undo', onAction: () => void handleToggleExclude(localId, false) }),
            );
          },
          markLabel: keepAsWrittenProps(selectedId!).markLabel ?? 'Mark reviewed',
          markHint: 'mark reviewed',
          rejectLabel: 'Exclude',
        }
      : null;

  const reviewMain = (
    <>
      {!liveLayout && status && (
        <div data-testid="review-header">
          <h2 className="text-title">{reviewHeadline(status)}</h2>
          {/* One line of counts (owner, 2026-12-17: the header was too crowded): what the run did, then what it proposes by type. */}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-sm text-ink-2">
            {/* In review the numbers are counted once from the diff as it stands (utils/reviewTotals), the same as the Write bar and button; the
                server's run summary says the same thing about the run, so it is kept for the other states. */}
            {status === 'diff_ready' && diff.length > 0 ? (
              <p data-testid="review-counts">{reviewTotalsLine(reviewTotalsOf)}</p>
            ) : (
              showTiles && summary && <p>{`${summary.created} new · ${summary.reused} reused · ${summary.dedupSkipped} skipped as duplicate`}</p>
            )}
          </div>
          {/* The guided way through the review is here, where the task is stated, not only in the tree toolbar below the panels. The toolbar
              button stays: it names an active group and is where focus returns to when the item dialog closes. */}
          {status === 'diff_ready' && wizardModel.phases.length > 0 && (
            <PhaseChips model={wizardModel} onOpen={(phase, opener) => openWizard({ phase }, opener)} />
          )}
        </div>
      )}
      {!liveLayout && status && (
        // Two closed strips share a row (owner, 2026-12-17: the review header was too crowded); alone, one spans the row.
        <div data-testid="review-details-row" className="grid grid-cols-1 items-start gap-4 lg:grid-cols-2 lg:[&>*:only-child]:col-span-2">
        <Disclosure
          key={id}
          // Where a run stopped is the first thing to read about a job that did not finish.
          defaultOpen={status === 'failed' || status === 'cancelled'}
          title="Run details"
          summary={status === 'diff_ready' ? runNotesSummary(warningKindGroups) : undefined}
        >
          {/* DESIGN.md §11.3.5, review state: the task comes first. The phase rail beside it is the stepper; the run's record lives here. */}
          {!liveLayout && runLogEvents.length > 0 && (
            <div className="overflow-hidden rounded-md border border-hairline">
              <ActivityFeed events={runLogEvents} collapsedByDefault />
            </div>
          )}
          {kbCoverageNote && (
            <p className={cn('px-2 text-xs', kbCoverageNote.tone === 'warning' ? 'text-warning-ink' : 'text-ink-3')}>
              {kbCoverageNote.text}
            </p>
          )}
          {!isRunDetailStatus(status) && (
            <RunNotices
              notices={historyNotices}
              heading={RUN_SUMMARY_HEADING}
              storageKey={`${id}.summary`}
              titleByRef={titleByLocalIdMap}
            />
          )}
          {status === 'diff_ready' && (
            <RunNotes
              kindGroups={warningKindGroups}
              onRetryEnhancement={handleRetryEnhancement}
              onCancelRetry={() => {
                retryCancelRef.current = true;
              }}
              retryProgress={retryProgress}
            />
          )}
        </Disclosure>
        {status === 'diff_ready' && includedRequirementCount > 0 && (() => {
        const isValueAllowed = (val: string, field: RequirementFieldDescriptor | null): boolean => {
          const wanted = val.trim().toLowerCase().replace(/\s+/g, ' ');
          if (!wanted || !field) return false;
          return field.allowedValues.some((v) => v.trim().toLowerCase().replace(/\s+/g, ' ') === wanted);
        };
        const reqTypeTrimmed = bulkReqTypeDraft.trim();
        const discTrimmed = bulkDisciplineDraft.trim();
        const reqTypeUnavailable = Boolean(reqTypeTrimmed) && !isValueAllowed(reqTypeTrimmed, requirementClassificationField);
        const discUnavailable = Boolean(discTrimmed) && !isValueAllowed(discTrimmed, requirementDisciplineField);
        return (
          <div data-testid="requirement-fields-panel">
            <Disclosure
              title="Requirement fields (optional)"
              summary={
                [
                  requirementClassificationField ? `Type: ${requirementClassificationField.referenceName}` : 'Type: not configured',
                  requirementDisciplineField ? `Discipline: ${requirementDisciplineField.referenceName}` : 'Discipline: not configured',
                ].join(' · ')
              }
            >
            <div className="flex flex-col gap-3 pt-2 text-xs">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="flex flex-col gap-1.5 rounded-sm border border-hairline bg-surface-alt p-2.5">
                  <div className="font-semibold text-ink-1">Requirement type field</div>
                  {requirementClassificationField ? (
                    <p className="text-ink-2">
                      Configured (<span className="font-mono">{requirementClassificationField.referenceName}</span>) · Allowed:{' '}
                      {requirementClassificationField.allowedValues.length > 0
                        ? requirementClassificationField.allowedValues.join(', ')
                        : 'none returned'}
                    </p>
                  ) : (
                    <p className="text-warning-ink">Not configured on this project’s Requirement type.</p>
                  )}
                  <TextField
                    label="Requirement type value"
                    placeholder="e.g. Functional or mechanical"
                    value={bulkReqTypeDraft}
                    onChange={(e) => setBulkReqTypeDraft(e.target.value)}
                    fullWidth
                  />
                  {reqTypeUnavailable && (
                    <p className="text-warning-ink" data-testid="req-type-unavailable-warning">
                      “{reqTypeTrimmed}” is not available in this project’s Requirement type field and will not be written to Azure DevOps.
                    </p>
                  )}
                </div>
                <div className="flex flex-col gap-1.5 rounded-sm border border-hairline bg-surface-alt p-2.5">
                  <div className="font-semibold text-ink-1">Discipline field</div>
                  {requirementDisciplineField ? (
                    <p className="text-ink-2">
                      Configured (<span className="font-mono">{requirementDisciplineField.referenceName}</span>) · Allowed:{' '}
                      {requirementDisciplineField.allowedValues.length > 0
                        ? requirementDisciplineField.allowedValues.join(', ')
                        : 'none returned'}
                    </p>
                  ) : (
                    <p className="text-warning-ink">Not configured on this project’s Requirement type.</p>
                  )}
                  <TextField
                    label="Discipline value"
                    placeholder="e.g. mechanical"
                    value={bulkDisciplineDraft}
                    onChange={(e) => setBulkDisciplineDraft(e.target.value)}
                    fullWidth
                  />
                  {discUnavailable && (
                    <p className="text-warning-ink" data-testid="discipline-unavailable-warning">
                      “{discTrimmed}” is not available in this project’s Discipline field and will not be written to Azure DevOps.
                    </p>
                  )}
                </div>
              </div>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={isDiffMutating || (!reqTypeTrimmed && !discTrimmed)}
                  onClick={() => void handleApplyRequirementFields()}
                  data-testid="apply-requirement-fields-btn"
                >
                  Apply to {includedRequirementCount.toLocaleString()} included {includedRequirementCount === 1 ? 'requirement' : 'requirements'}
                </Button>
              </div>
            </div>
          </Disclosure>
          </div>
        );
      })()}
        </div>
      )}
      {status === 'pending' && !liveLayout && (
        <Alert severity="info">
          <span className="flex items-center gap-2">
            <Spinner /> {QUEUED_COPY}
          </span>
        </Alert>
      )}
      {isRunDetailStatus(status) && effectiveStage && mode && activeRunStartedAt && !liveLayout && (
        <ProgressBanner
          stage={effectiveStage}
          startedAt={activeRunStartedAt}
          mode={mode as 'baseline' | 'survey'}
          narrations={mergedNarrations}
          completedSectionIndices={completedSectionIndices}
          jobId={id}
        />
      )}
      {/* Decision 10: in review the warnings are decided in the review wizard; other statuses keep the read-only list. */}
      {status !== 'diff_ready' && (
        <div id="integrity-warnings" tabIndex={-1} className="outline-none">
          <CollapsibleWarnings
            warnings={mergedWarnings}
            foldable={false}
            fixGroupTitle={status !== null && ['succeeded', 'failed', 'rejected', 'cancelled'].includes(status) ? 'Flagged before writing' : undefined}
            readOnly
            focusedKind={focusWarning?.kind ?? null}
            reviewedIds={handledIds}
            leftOutIds={leftOutIds}
            onFocusKind={handleFocusKind}
            onJumpToNode={(localId) => {
              setTab('tree');
              setSelectedId(localId);
              updateDialogOpen(true);
            }}
            adoIdByLocalId={adoIdByLocalId}
            titleByLocalId={titleByLocalId}
            orgUrl={orgUrl}
            project={teamProject}
          />
        </div>
      )}
      {externalParentBlockedReason && (
        <Alert id="external-parent-gate" tabIndex={-1} severity="warning" data-testid="external-parent-gate-alert">
          {externalParentBlockedReason}
        </Alert>
      )}
      {showTabs ? (
        <TreeFold
          folded={shouldFoldTree(status)}
          title={treeFoldTitle(status)}
          summary={`${diff.length.toLocaleString()} ${diff.length === 1 ? 'item' : 'items'} · open to see each one`}
        >
        <Tabs
          value={tab}
          onValueChange={(value) => (value === 'audit' ? handleShowAudit() : setTab(value as 'tree' | 'audit'))}
          tabs={[
            {
              value: 'tree',
              // §0 item 3: never call something already in Azure DevOps a proposal. A partial write is neither all one nor the other.
              label: `${status === 'succeeded' ? 'Written items' : Math.max(createdItemCount, writtenLocalIds.length) > 0 ? 'Items' : 'Proposed items'} (${diff.length})`,
            },
            { value: 'audit', label: `Audit (${audit.length})` },
          ]}
        >
          {tab === 'tree' ? (
            <div id="proposed-tree" tabIndex={-1} className={cn('pt-3 outline-none', fading && ARRIVE.fadeMedium)}>
              {/* relative: the queue's sr-only status (below) is absolutely placed; with no positioned ancestor it sat at a window-relative spot
                  that can lie below a short window, which made the page scroll. Card clips it (overflow-hidden). */}
              <Card className="relative">
                {/* DESIGN.md §11.5 -- the artifact's persistent "+ New item"
                    toolbar button, previously missing entirely: creation
                    only existed buried inside an existing node's own "Add
                    child" dialog, with no way to add a first-class item with
                    no anchor at all (e.g. a brand-new top-level Epic). Reuses
                    AddChildCard/AddChildForm with no parentEntry -- BASELINE
                    mode has no anchor-independent type model (see
                    AddChildForm.tsx's own doc comment), so this is SURVEY-only. */}
                {mode === 'survey' && status === 'diff_ready' && (
                  <div className="border-b border-hairline p-3">
                    <AddChildCard
                      compact
                      jobMode="survey"
                      allEntries={diff}
                      categoryLabels={categoryLabels ?? undefined}
                      typeCatalog={typeCatalog ?? undefined}
                      onAdd={(input) => handleAddChild(input.parentLocalId, { type: input.type, title: input.title, description: input.description })}
                    />
                  </div>
                )}
                {/* Always mounted so the live region exists before its text changes. */}
                <div role="status" aria-live="polite" className="sr-only" data-testid="review-queue-status">
                  {queueAnnouncement}
                </div>
                {(showFilterBar || focusWarning) && (
                  // One row for the review actions, the filters and the bulk actions (DESIGN.md §11.3.5, review state).
                  <div className="flex flex-wrap items-center gap-2 border-b border-hairline p-3">
                    {(showFilterBar || focusWarning) && (
                      <>
                    {/* A visible label, not the placeholder alone: the placeholder goes away as soon as the reviewer types. The hidden
                        words complete the field's name for a screen reader; the placeholder says the same to a sighted reviewer. */}
                    <div className="flex min-w-0 items-center gap-1.5">
                      <label htmlFor="proposed-tree-filter" className="text-meta font-semibold text-ink-2">
                        Filter<span className="sr-only"> by title or customer ID</span>
                      </label>
                      <TextField
                        id="proposed-tree-filter"
                        placeholder="Title or customer ID…"
                        value={filterText}
                        onChange={(e) => setFilterText(e.target.value)}
                        className="max-w-[240px] flex-1"
                      />
                    </div>
                    <Select aria-label="Filter by action" value={filterAction ?? ''} onChange={(e) => setFilterAction(e.target.value || null)} className="max-w-[160px]">
                      <option value="">All actions</option>
                      <option value="create">New</option>
                      <option value="reuse">Reused</option>
                      <option value="dedup_skip">Skipped as duplicate</option>
                    </Select>
                    {markChips.map(({ key: mark, ids, tip }) => (
                      <Tooltip key={mark} content={tip}>
                        <button
                          type="button"
                          onClick={() => setMarkFilter(activeMark === mark ? null : mark)}
                          aria-pressed={activeMark === mark}
                          className={cn(
                            'rounded-full border px-2.5 py-1 text-xs font-medium',
                            activeMark === mark ? 'border-accent-soft-border bg-accent-soft text-accent-ink' : 'border-hairline-strong bg-surface text-ink-2',
                          )}
                        >
                          {mark} · {ids.size}
                        </button>
                      </Tooltip>
                    ))}
                    {focusWarning && (
                      <span className="flex items-center gap-1.5 rounded-full border border-accent-soft-border bg-accent-soft py-1 pl-2.5 pr-1 text-xs font-medium text-accent-ink">
                        {focusWarning.label}:{' '}
                        {focusReviewable ? (
                          <>
                            <AnimatedNumber value={focusWarning.nodeIds.size - focusReviewedCount} /> left of{' '}
                            {focusWarning.nodeIds.size.toLocaleString()}
                          </>
                        ) : (
                          `${focusWarning.nodeIds.size.toLocaleString()} ${focusWarning.nodeIds.size === 1 ? 'item' : 'items'}`
                        )}
                        <button
                          type="button"
                          aria-label="Clear warning filter"
                          onClick={() => setFocusWarning(null)}
                          className="grid h-[18px] w-[18px] place-items-center rounded-full hover:bg-accent-soft-border"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </span>
                    )}
                    {focusWarning && focusReviewable && (
                      <label className="flex cursor-pointer items-center gap-1.5 text-xs text-ink-2">
                        <input
                          type="checkbox"
                          checked={hideReviewed}
                          onChange={(e) => setHideReviewed(e.target.checked)}
                          className="h-3.5 w-3.5 accent-accent"
                        />
                        Hide reviewed
                      </label>
                    )}
                    {status === 'diff_ready' && (
                      <div className="ml-auto">
                        {/* The bulk exclude/include are rare and sweeping: one menu, not two buttons in the row (DESIGN.md §11.3.5). */}
                        <DropdownMenu
                          trigger={
                            <Button size="sm" variant="ghost" aria-label="More actions" disabled={isDiffMutating}>
                              <Ellipsis className="h-4 w-4" aria-hidden="true" />
                              More
                            </Button>
                          }
                        >
                          <DropdownMenuItem onSelect={() => setCollapseRequest((prev) => ({ mode: 'expand', seq: (prev?.seq ?? 0) + 1 }))}>Expand all</DropdownMenuItem>
                          <DropdownMenuItem onSelect={() => setCollapseRequest((prev) => ({ mode: 'collapse', seq: (prev?.seq ?? 0) + 1 }))}>Collapse all</DropdownMenuItem>
                        </DropdownMenu>
                      </div>
                    )}
                      </>
                    )}
                  </div>
                )}
                {focusWarning && focusVisibleIds && focusVisibleIds.size === 0 ? (
                  <div className="flex flex-col items-center gap-2.5 p-8 text-center text-sm text-ink-2">
                    <span>All {focusWarning.nodeIds.size.toLocaleString()} items reviewed.</span>
                    <Button size="sm" variant="outline" onClick={() => setFocusWarning(null)}>
                      Show the full tree
                    </Button>
                  </div>
                ) : (
                  <DiffTree
                    entries={diff}
                    selectedId={selectedId}
                    onSelect={setSelectedId}
                    onOpenDetails={(localId) => {
                      setSelectedId(localId);
                      updateDialogOpen(true);
                    }}
                    filterAction={filterAction}
                    filterText={filterText}
                    focusNodeIds={focusVisibleIds}
                    reasonByLocalId={reasonByLocalId}
                    rowNotes={rowNotes}
                    onToggleExclude={handleToggleExclude}
                    typeCatalog={typeCatalog ?? undefined}
                    categoryLabels={categoryLabels ?? undefined}
                    orgUrl={orgUrl}
                    project={teamProject}
                    writtenAdoIds={writtenAdoIds}
                    onMove={handleMoveEntry}
                    canMove={status === 'diff_ready'}
                    collapseRequest={collapseRequest}
                    treeElementRef={treeElementRef}
                  />
                )}
              </Card>
              <NodeDetailDialog
                open={dialogOpen}
                onOpenChange={updateDialogOpen}
                stacked={wizard.open}
                fallbackFocusRef={treeElementRef}
                jobId={id!}
                areaPath={areaPath}
                entry={selectedEntry}
                structureFindings={selectedEntry ? structureFindingsByItem.get(selectedEntry.localId) : undefined}
                written={!!selectedEntry && writtenLocalIdSet.has(selectedEntry.localId)}
                jobMode={mode as 'baseline' | 'survey' | null}
                jobStatus={status}
                kbCitations={kbCitations}
                traceTargetTitles={traceTargetTitles}
                traceLinkFailures={traceLinkFailures}
                diffByLocalId={diffByLocalId}
                descendantCountsByLocalId={descendantCountsByLocalId}
                captionByFigureId={captionByFigureId}
                nameByFigureId={nameByFigureId}
                captionByTableId={captionByTableId}
                onSave={handleSaveEdit}
                onRescore={handleRescore}
                onSuggest={handleSuggest}
                onDecideSuggestion={handleDecideSuggestion}
                onApplySuggestion={handleApplySuggestion}
                onRevertSuggestion={handleRevertSuggestion}
                onSetProposalAccepted={handleSetProposalAccepted}
                onSetImpact={handleSetImpact}
                impactFieldName={impactFieldName}
                onOverrideDuplicate={handleOverrideDuplicate}
                onUndoDuplicateOverride={handleUndoDuplicateOverride}
                onSetSkipApproval={status === 'diff_ready' ? handleSetSkipApproval : undefined}
                onChooseCustomerLink={status === 'diff_ready' ? handleChooseCustomerLink : undefined}
                onSetCustomerIdFill={status === 'diff_ready' ? handleSetCustomerIdFill : undefined}
                orgUrl={orgUrl}
                project={teamProject}
                onAddDiscussion={handleAddDiscussion}
                onRemoveDiscussion={handleRemoveDiscussion}
                onAttachFigure={handleAttachFigure}
                onMoveFigure={
                  selectedEntry ? (figureId, targetLocalId) => handleMoveFigure(selectedEntry.localId, figureId, targetLocalId) : undefined
                }
                onMoveTable={
                  selectedEntry && status === 'diff_ready' ? (tableId, targetLocalId) => handleMoveTable(selectedEntry.localId, tableId, targetLocalId) : undefined
                }
                figureMoveTargets={figureMoveTargets}
                onRetryTraceLink={handleRetryTraceLink}
                onAddChild={handleAddChild}
                onMove={handleMoveEntry}
                onChangeType={handleChangeType}
                decisions={fileReading?.reading?.decisions}
                onOpenEntry={setSelectedId}
                onNavigate={handleNavigateDialog}
                hasPrev={hasPrevEntry}
                hasNext={hasNextEntry}
                reason={dialogReason}
                review={dialogReview}
                shortcutsEnabled={keyboardShortcuts}
                announcement={queueAnnouncement}
                typeCatalog={typeCatalog ?? undefined}
                categoryLabels={categoryLabels ?? undefined}
                requirementClassificationField={requirementClassificationField}
              />
            </div>
          ) : (
            <div className="flex flex-col gap-3 p-4">
              {needsDedupRebuild && (
                <div>
                  <Button variant="outline" size="sm" onClick={() => setReindexDialogOpen(true)}>
                    Rebuild duplicate index
                  </Button>
                </div>
              )}
              <AuditEntryList entries={audit} />
              <TokenUsagePanel rows={tokenUsage} />
              {debugCaptures.length > 0 && (
                <div className="flex flex-col gap-2 border-t border-hairline pt-3">
                  <span className="text-xs font-semibold text-ink-2">
                    Raw model responses behind flagged warnings ({debugCaptures.length})
                  </span>
                  {debugCaptures.map((capture, index) => (
                    <details key={`${capture.kind}-${capture.identifier}-${index}`} className="rounded-sm border border-hairline bg-surface-alt p-2.5">
                      <summary className="cursor-pointer text-xs font-medium text-ink-2">
                        {capture.kind} — {capture.identifier}
                      </summary>
                      <pre className="mt-2 max-h-[300px] overflow-auto whitespace-pre-wrap font-mono text-xs text-ink-2">
                        {capture.content}
                      </pre>
                    </details>
                  ))}
                </div>
              )}
            </div>
          )}
        </Tabs>
        </TreeFold>
      ) : isRunDetailStatus(status) || status === 'pending' ? (
        // Real bug this fixes (confirmed live): shouldShowTabs also returns
        // false for a genuinely RUNNING job before its first diff/audit
        // fetch (diff.length and audit.length both still 0 at that point) --
        // not just cancelled/failed, contrary to what the comment on the
        // branch below used to assume. Without this guard, a job actively
        // ticking through Analyze/Score in the ProgressBanner above ALSO
        // rendered "Cancelled before a diff was produced" underneath it at
        // the exact same time -- a running job simultaneously showing
        // cancelled-state UI. The live progress banner already fully covers
        // this state; nothing else needs to render here while it's running.
        null
      ) : (
        // No diff and no audit fetched yet -- Diff (0)/Audit (0) tabs, an
        // empty filter bar, and an empty table were pure dead space here
        // (the "all the bottom part is not relevant" complaint). Only
        // reachable by cancelled (before diff_ready) and failed (diff never
        // produced) -- every other status either has a real diff already
        // or is still mid-run, handled by the isRunDetailStatus branch above.
        <Card>
          <EmptyState
            icon={FileX2}
            // Real bug fixed here (confirmed live): a job that fails mid-run
            // hard enough to kill the worker process before its own
            // catch-and-mark-failed logic can run stays status='running'
            // with no further activity, until the stale-job watchdog
            // eventually auto-cancels it -- overwriting a REAL failure with
            // a generic "cancelled" status. This card used to key its title/
            // copy purely off `status`, so a job that had genuinely parsed,
            // scored, and reached trace-link inference before dying showed
            // "Cancelled before a diff was produced... before parsing/
            // analysis finished" -- flatly false. jobFailedEvent (the
            // durable job_failed record) is the honest signal here,
            // independent of whatever `status` the job settled on.
            title={jobFailedEvent || status === 'failed' ? 'No diff was produced' : 'Cancelled before a diff was produced'}
            description={
              jobFailedEvent ? (
                // Structured detail from the durable event history --
                // phase/elapsed/error type/message, replacing the plain
                // "check the audit trail" string with the real context
                // /level's exception handler captured.
                (() => {
                  const detail = (jobFailedEvent.detail ?? {}) as {
                    errorType?: string | null;
                    errorMessage?: string | null;
                    elapsedSeconds?: number | null;
                    lastPhase?: string | null;
                  };
                  return (
                    <span className="flex flex-col gap-1 text-left">
                      <span>{detail.errorMessage ?? jobFailedEvent.message}</span>
                      <span className="text-ink-3">
                        {[
                          detail.errorType,
                          detail.lastPhase ? `last phase: ${detail.lastPhase}` : null,
                          detail.elapsedSeconds != null ? `after ${Math.round(detail.elapsedSeconds)}s` : null,
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </span>
                    </span>
                  );
                })()
              ) : status === 'failed' && failureCause ? (
                <span className="flex flex-col gap-1 text-left">
                  <span>{failureCause.summary}</span>
                  {failureCause.detail && <span className="font-mono text-xs text-ink-3 [overflow-wrap:anywhere]">{failureCause.detail}</span>}
                </span>
              ) : status === 'failed' ? (
                'This job failed before completing analysis. Open Run details for the cause.'
              ) : (
                'This run was cancelled before parsing/analysis finished, so there is nothing to review.'
              )
            }
            action={
              <div className="flex flex-wrap items-center justify-center gap-2">
                {(jobFailedEvent || status === 'failed') && (
                  <Button size="sm" onClick={() => navigate('/new')}>
                    Try another model
                  </Button>
                )}
                <Button variant="outline" size="sm" onClick={handleShowAudit}>
                  {audit.length > 0 ? 'Refresh audit' : 'View audit'}
                </Button>
              </div>
            }
          />
          <RunTimeline
            events={eventHistory.filter((event) => event.phase !== 'notice')}
            fallbackAudit={audit}
            className="border-t border-hairline p-4"
          />
        </Card>
      )}
    </>
  );

  // DESIGN.md §5 / §11.3.6: after the tree in DOM and tab order, floating at the bottom of the review view. Only a job in review has one.
  const writeBar =
    status === 'diff_ready' ? (
      <WriteBar
        blockedCount={writeGate.blocked ? writeGate.openItems : 0}
        blockedConflicts={writeGate.blocked ? writeGate.openConflicts : 0}
        blockedConflictItems={writeGate.blocked ? writeGate.openConflictItems : 0}
        review={
          wizardModel.steps.length > 0
            ? {
                label: reviewCtaLabel(wizardModel),
                nextStepTitle: firstOpenStep(wizardModel)?.title ?? null,
                onOpen: () => openWizard({ stepId: firstOpenStep(wizardModel)?.id }, null),
              }
            : undefined
        }
        onWrite={handleWriteClick}
        onReject={() => setRejectDialogOpen(true)}
        busy={isMutating}
        canWriteToAdo={canWriteToAdo}
        toCreateCount={reviewTotalsOf.toCreate}
        skippedCount={reviewTotalsOf.skipped}
        leftOutCount={writeCounts.leftOut}
        nothingToWrite={writeCounts.nothingToWrite}
        reviewedCount={reviewCounts.reviewed}
        reviewableCount={reviewCounts.reviewable}
        destination={areaPath ?? teamProject ?? undefined}
        topLevelCount={parentWorkItemId != null ? activeExternalRoots.length : undefined}
        parentSummary={
          parentWorkItemId != null
            ? externalParent?.title
              ? `under #${parentWorkItemId} ${externalParent.title}`
              : `under #${parentWorkItemId}`
            : undefined
        }
        externalBlocker={
          externalParentBlockedReason
            ? {
                buttonLabel: 'Check parent Epic',
                reason: externalParentBlockedReason,
              }
            : null
        }
      />
    ) : null;

  // The review wizard (decision 10): opened from the phase chips and the Write bar. Details opens the page's own item dialog stacked above it.
  // Mounted only when the review has a step: with none there is nothing to show (every item reused, say).
  const reviewWizard =
    status === 'diff_ready' && id && wizardModel.steps.length > 0 ? (
      <ReviewWizardDialog
        key={wizard.seq}
        open={wizard.open}
        onOpenChange={(open) => setWizard((prev) => ({ ...prev, open }))}
        jobId={id}
        fileName={sourceFilename ?? ''}
        diff={diff}
        setDiff={setDiff}
        warnings={warnings}
        setWarnings={setWarnings}
        kindGroups={warningKindGroups}
        reviewedIds={reviewedIds}
        leftOutIds={leftOutIds}
        assetSuggestions={assetSuggestions}
        areaPath={areaPath}
        recordApprovalMethod={recordApprovalMethod}
        initialPhase={wizard.initialPhase}
        initialStepId={wizard.initialStepId}
        onOpenDetails={(localId) => {
          setSelectedId(localId);
          updateDialogOpen(true);
        }}
        onCloseAndWrite={() => {
          setWizard((prev) => ({ ...prev, open: false }));
          handleWriteClick();
        }}
        returnFocusRef={wizardOpenerRef}
      />
    ) : null;

  return (
    // px-2 lives on this one outer container -- every child below relies on
    // it for its horizontal inset instead of re-declaring its own mx-2/px-2
    // (previously scattered per-element and inconsistently: header had
    // px-2, the mutation-error alert had mx-2, CollapsibleWarnings had its
    // own mx-2, and the Tabs block had none at all -- content visibly
    // didn't line up down the page).
    <div className={cn('flex flex-col gap-3 px-2', contentFade)}>
      {status === 'diff_ready' && (
        // First in the tab order: the tools, the run details and the warnings sit above the tree, and a keyboard user should not have to
        // cross them. Write and Reject come after the tree, in the sticky write bar.
        <a
          href="#proposed-tree"
          onClick={(event) => {
            event.preventDefault();
            setTab('tree');
            goAndFocus('proposed-tree');
          }}
          className="sr-only rounded-sm bg-surface px-3 py-1.5 text-sm font-semibold text-action focus:not-sr-only focus:self-start focus:border focus:border-field-border"
        >
          Skip to proposed items
        </a>
      )}
      {/* Present from the start so the later text is announced; focus is never moved. */}
      <LiveStatusRegion message={arrival?.message ?? ''} />
      {aboutReading && <AboutFilePanel open={aboutOpen} onOpenChange={setAboutOpen} reading={aboutReading} codes={fileReading?.codes ?? []} showDecisions />}
      <div className="flex flex-col gap-1 border-b border-hairline pb-2 pt-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-baseline gap-2">
            <h1 className="truncate text-display">{sourceFilename || 'Job'}</h1>
            {status && <StatusChip status={status} partial={status === 'diff_ready' && createdItemCount > 0} />}
            {mode && <ModeBadge mode={mode as 'baseline' | 'survey'} />}
            {fileReading?.reading && (
              <Button variant="ghost" size="sm" onClick={() => setAboutOpen(true)}>
                About this file
              </Button>
            )}
            {startedAt && (
              <Tooltip content={formatDateTime(startedAt)}>
                <span className="text-xs text-ink-3">{formatDate(startedAt)}</span>
              </Tooltip>
            )}
          </div>
          {/* Three tiers, not five equal buttons (DESIGN.md §5): the primary action and its counterpart decision carry text and colour; everything
              else is a labelled icon (name + tooltip). The DOM order is the visual order at every width (decisions, then tools, Delete last, a
              divider away from the decisions); below md the decisions take the first, full-width row and the tools sit under them. */}
          <div className="flex max-w-full flex-wrap items-center gap-x-3 gap-y-2 max-md:w-full">
            {/* The review's decisions (Reject, Write) are in the sticky write bar after the tree (W3); the header keeps the running
                job's one decision, Cancel run, then a divider, then the tools. */}
            {(status === 'pending' || status === 'running') && (
              <div className="flex items-center gap-2 max-md:w-full">
                {/* Secondary (finding 2026-12-14): stopping is not the page's main action, and it still asks before it stops anything. */}
                <Button variant="outline" onClick={() => setCancelDialogOpen(true)} disabled={isMutating} className="max-md:min-h-11">
                  <X className="h-3.5 w-3.5" />
                  Cancel run
                </Button>
                {/* a divider between the decision and the tools at desktop widths; the phone puts the tools on their own row instead */}
                <span aria-hidden="true" className="ml-1 hidden h-5 w-px bg-hairline-strong md:block" />
              </div>
            )}
            <div role="group" aria-label="Job tools" className="flex flex-wrap items-center gap-0.5 max-md:w-full">
              <IconButton label="Download report" compactLabel="Report" icon={Download} onClick={handleDownloadReport} />
              {diff.length > 0 && <IconButton label="Download items (CSV)" compactLabel="Items CSV" icon={Sheet} onClick={handleDownloadItems} />}
              {diff.length > 0 && (
                <IconButton
                  label="Download review record"
                  compactLabel="Review record"
                  icon={ClipboardList}
                  onClick={() => id && void downloadReviewRecord(id).catch(() => setMutationError('The review record could not be downloaded. Please try again.'))}
                />
              )}
              {status !== 'pending' && status !== 'running' && status !== 'writing' && createdItemCount > 0 && (
                <IconButton label={isValidating ? 'Validating…' : 'Validate'} compactLabel={isValidating ? 'Validating…' : 'Validate'} icon={ShieldCheck} onClick={handleValidate} loading={isValidating} />
              )}
              {status !== 'pending' && status !== 'running' && status !== 'writing' && (
                <>
                  {/* Plan S4: a failed or stopped job recovers with Retry (the same job, in the state card); Resubmit (a new job) stays for the rest. */}
                  {status !== 'failed' && status !== 'cancelled' && (
                    <IconButton label="Resubmit" compactLabel="Resubmit" icon={RotateCw} onClick={() => setResubmitDialogOpen(true)} disabled={isMutating} />
                  )}
                  <span aria-hidden="true" className="mx-1 h-5 w-px bg-hairline-strong max-md:hidden" />
                  <span className="max-md:ml-auto">
                    <IconButton label="Delete" compactLabel="Delete" icon={Trash2} tone="danger" onClick={() => setDeleteDialogOpen(true)} disabled={isMutating} />
                  </span>
                </>
              )}
            </div>
          </div>
        </div>
        {(teamProject || areaPath || parentWorkItemId != null) && (
          <div className="mt-1">
            <DestinationBar
              compact
              teamProject={teamProject}
              areaPath={areaPath}
              iterationPath={iterationPath}
              state={workItemState}
              dedupScope={dedupScope}
              parentWorkItem={
                externalParent ?? (parentWorkItemId != null ? { id: parentWorkItemId } : null)
              }
              writeState={status === 'succeeded' ? 'written' : status === 'diff_ready' ? (createdItemCount > 0 ? 'partial' : 'proposed') : undefined}
              // Plan S6: where the items land changes here, before the write, without reading the file again.
              action={
                id && teamProject && areaPath && status && ['pending', 'running', 'diff_ready', 'failed', 'cancelled'].includes(status) && createdItemCount === 0 ? (
                  <Button size="sm" variant="ghost" onClick={() => setDestinationOpen(true)} data-testid="change-destination">
                    Change where items land
                  </Button>
                ) : undefined
              }
            />
          </div>
        )}
        {id && destinationOpen && teamProject && areaPath && status && (
          <DestinationDialog
            open={destinationOpen}
            onOpenChange={setDestinationOpen}
            jobId={id}
            status={status}
            project={teamProject}
            areaPath={areaPath}
            parent={externalParent}
            fileName={sourceFilename}
            destinationVersion={destinationVersion}
            onChanged={({ restarted }) => void reloadAfterDestinationChange(restarted)}
          />
        )}
        {/* While the job runs, the phase rail and its detail panel below are the page's one progress display; this card holds Retry
            once the job stopped. */}
        {status && ['failed', 'cancelled'].includes(status) && (
          <div className="mt-2">
            <JobStateCard status={status} failure={storedFailure} onRetry={handleRetry} loadModels={async () => (await listModels()).models} />
          </div>
        )}
        {shouldShowNothingWrittenLine(status, Math.max(createdItemCount, writtenLocalIds.length)) && (
          <div className="mt-1.5">
            <SafetyLine variant="running" />
          </div>
        )}
        {/* The run is the server's: the page can be left, and the job keeps its place in the list. */}
        {(status === 'pending' || status === 'running') && (
          <p className="mt-1 text-xs text-ink-2" data-testid="leave-while-running">
            You can leave this page; the run continues.{' '}
            <Link to="/jobs" className="font-medium text-accent-ink hover:underline">
              Back to Jobs
            </Link>
          </p>
        )}
      </div>
      <ConfirmDialog
        open={confirmDialogOpen}
        onOpenChange={setConfirmDialogOpen}
        // Finding 2026-12-14: the title says the real count; where the items land is in the summary's own rows; the button is short.
        title={
          figuresOnlyWrite
            ? 'Attach figures to Azure DevOps items?'
            : finishingLinks
              ? 'Finish writing to Azure DevOps?'
              : writeCount !== null
                ? `Write ${writeCount.toLocaleString()} ${writeCount === 1 ? 'item' : 'items'} to Azure DevOps?`
                : 'Write these items to Azure DevOps?'
        }
        description={
          <>
            {figuresOnlyWrite
              ? 'This attaches the figures to their items. It cannot be undone from req2ado. Attachments must be removed directly in Azure DevOps afterward.'
              : finishingLinks
                ? `This adds the remaining links${figuresToAttach > 0 ? ' and attaches the figures' : ''}. It cannot be undone from req2ado.`
                : 'This cannot be undone from req2ado: items must be deleted directly in Azure DevOps afterward.'}
            {parentWorkItemId != null && activeExternalRoots.some((r) => r.type === 'Epic') && (
              <> Requires your Azure DevOps process to permit Epic parent-child links.</>
            )}
          </>
        }
        confirmLabel={
          figuresOnlyWrite
            ? `Attach ${figuresToAttach.toLocaleString()} ${figuresToAttach === 1 ? 'figure' : 'figures'}`
            : finishingLinks
              ? 'Finish writing'
              : writeCount !== null
                ? `Write ${writeCount.toLocaleString()} ${writeCount === 1 ? 'item' : 'items'}`
                : 'Write to Azure DevOps'
        }
        confirmDisabled={writeLoading || nothingToWrite || writeGate.blocked || Boolean(externalParentBlockedReason)}
        confirmDisabledReason={externalParentBlockedReason ?? (writeGate.blocked ? 'Fix the items marked "Fix before writing" first.' : writeLoading ? 'Checking what will be written.' : 'Nothing will be created, so there is nothing to write.')}
        onConfirm={handleConfirm}
        isConfirming={isMutating}
        variant="irreversible"
        cancelVariant="outline"
        restoreFocus={!writeHandOver}
        maxWidthClassName="max-w-[920px]"
      >
        <WriteSummary
          state={writeSummary}
          warnings={writeWarningCounts}
          missing={itemsToCheck(warningKindGroups).flatMap((group) => group.records.map(warningRecordText))}
          noticeCount={noticeExcludedCount}
          destination={{
            areaPath,
            parent: parentWorkItemId != null ? { id: parentWorkItemId, title: externalParent?.title ?? null, linkedRoots: rootsLinkedUnderParent, existingRoots: rootsLeftWhereTheyAre } : null,
          }}
          generatedFeatures={figuresOnlyWrite ? 0 : generatedToWrite}
          onReviewUnreviewed={handleWriteReviewUnreviewed}
          onShowWarnings={handleWriteShowWarnings}
          onShowExcluded={handleWriteShowExcluded}
        />
      </ConfirmDialog>
      <ConfirmDialog
        open={rejectDialogOpen}
        onOpenChange={setRejectDialogOpen}
        title="Reject this job?"
        description="Nothing has been written to Azure DevOps yet, so nothing is undone — this only marks the job as rejected and closes review."
        confirmLabel="Reject job"
        onConfirm={handleReject}
        isConfirming={isMutating}
        variant="destructive"
      />
      <ConfirmDialog
        open={cancelDialogOpen}
        onOpenChange={setCancelDialogOpen}
        title="Cancel this run?"
        description="Nothing has been written to Azure DevOps yet. If the job is still actively parsing or analyzing the document, cancelling may take effect at its next checkpoint rather than instantly."
        confirmLabel="Cancel run"
        onConfirm={handleCancel}
        isConfirming={isMutating}
        variant="destructive"
      />
      <ConfirmDialog
        open={resubmitDialogOpen}
        onOpenChange={setResubmitDialogOpen}
        title="Resubmit this job?"
        description="Runs the same source document again as a new job, using the same settings. If nothing in the document or destination has changed, writing the new job will link to the same Azure DevOps items instead of creating them again."
        confirmLabel="Resubmit"
        onConfirm={handleResubmit}
        isConfirming={isMutating}
      />
      <ConfirmDialog
        open={reindexDialogOpen}
        onOpenChange={setReindexDialogOpen}
        title="Rebuild the duplicate index?"
        description="Only do this if these items still exist in Azure DevOps. If any were deleted there, they will still be treated as duplicates until you remove them from the index."
        confirmLabel="Rebuild index"
        onConfirm={handleReindexDedup}
        isConfirming={isReindexing}
      />
      <ConfirmDialog
        open={deleteDialogOpen}
        onOpenChange={setDeleteDialogOpen}
        title="Delete this job?"
        description={
          status === 'succeeded'
            ? 'This removes the job and its history from req2ado only — any work items already written to Azure DevOps are NOT deleted and must be removed there directly, if wanted. This cannot be undone.'
            : 'This permanently removes the job and its history from req2ado. This cannot be undone.'
        }
        confirmLabel="Delete job"
        onConfirm={handleDelete}
        isConfirming={isMutating}
        variant="destructive"
      />
      {mutationError && (
        <Alert severity="error" onClose={() => setMutationError(null)}>
          {mutationError}
        </Alert>
      )}
      {/* Resume-safe partial write (300577) -- confirm()'s own resume
          machinery already makes clicking Confirm again safe (see its
          CreatedItemMapping-backed skip logic), but a reviewer had no way
          to tell "confirm never ran" apart from "confirm ran, partly
          wrote, then failed" before this banner. Shown only for a
          diff_ready job with a nonzero createdItemCount -- a fresh,
          never-confirmed job has none. */}
      {status === 'diff_ready' && createdItemCount > 0 && (() => {
        if (isDestinationParentConflict(mutationError)) return null;
        const conflictDetected = isDestinationParentConflict(externalParentError);
        const remainingToCreate = writePreviewed?.createdTotal;
        return conflictDetected ? (
          <Alert id="partial-write-recovery" data-testid="partial-write-recovery" severity="error">
            {createdItemCount} work item{createdItemCount === 1 ? ' was' : 's were'} already written to Azure DevOps, and a destination parent conflict was detected. Stop and verify the parent link in Azure DevOps before retrying.
          </Alert>
        ) : (
          <Alert id="partial-write-recovery" data-testid="partial-write-recovery" severity="info">
            {createdItemCount} work item{createdItemCount === 1 ? ' was' : 's were'} already written to Azure DevOps in an earlier attempt
            {typeof remainingToCreate === 'number' && remainingToCreate > 0 ? ` (${remainingToCreate} remaining to create)` : ''}. Clicking Write at the bottom of the page resumes this job safely without creating duplicates.
          </Alert>
        );
      })()}
      {status === 'succeeded' && createdItemCount > 0 && !validationResult && (
        <div
          data-testid="post-write-verify-bar"
          className="flex flex-wrap items-center justify-between gap-3 rounded-sm border border-ok-border bg-ok-soft px-3.5 py-2.5 text-sm text-ok-ink"
        >
          <p className="min-w-0 flex-1">
            Write completed ({createdItemCount} work {createdItemCount === 1 ? 'item' : 'items'} saved, not yet verified by read-back). Verify saved fields and parent links in Azure DevOps, or use Download report and Download items (CSV) in the toolbar above.
          </p>
          <Button
            type="button"
            size="sm"
            variant="primary"
            onClick={handleValidate}
            loading={isValidating}
            disabled={!orgUrl || isValidating}
            data-testid="post-write-validate-btn"
            className="max-md:min-h-11"
          >
            Verify by read-back
          </Button>
        </div>
      )}
      {/* WID 300578: real-ADO-state validation result, shown until the
          reviewer navigates away or runs it again. `field: 'existence'`
          (JobsService.validateCreatedTree's own synthetic value) means the
          ADO item itself is gone, not a field-content mismatch --
          expected/actual are then plain sentences, not field values, so
          they render as-is rather than truncated code. */}
      {validationResult && (
        <Alert severity={validationResult.valid ? 'success' : 'warning'} onClose={() => setValidationResult(null)}>
          {validationResult.valid ? (
            <>All {validationResult.checkedCount} checked work item{validationResult.checkedCount === 1 ? '' : 's'} match what was written.</>
          ) : (
            <div className="flex flex-col gap-2">
              <span>
                {validationResult.mismatches.length} mismatch{validationResult.mismatches.length === 1 ? '' : 'es'} found across{' '}
                {validationResult.checkedCount} checked work item{validationResult.checkedCount === 1 ? '' : 's'}:
              </span>
              <ul className="flex flex-col gap-1 text-xs">
                {validationResult.mismatches.map((m, i) => (
                  <li key={`${m.localId}-${m.field}-${i}`} className="font-mono">
                    WI-{m.adoWorkItemId} ({formatValidationField(m.field)}): expected{' '}
                    {m.field === 'existence' ? m.expected : `"${truncateForDisplay(m.expected)}"`}, got{' '}
                    {m.field === 'existence' ? m.actual : `"${truncateForDisplay(m.actual)}"`}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </Alert>
      )}
      {/* The rail and one detail panel from the first update to Review (finding 2026-12-14: a separate card replaced them while the file was
          read, then stayed beside them). */}
      {liveLayout && phaseModel && viewKey && (
        <div className="mb-4 grid grid-cols-1 gap-4 lg:grid-cols-[17.5rem_minmax(0,1fr)]">
          <PhaseRail
            rows={phaseRailRows}
            selectedKey={viewKey}
            liveKey={phaseModel.liveKey}
            onSelect={(key) => setPickedPhase(key === phaseModel.liveKey ? null : key)}
          />
          <div id="phase-view" role="tabpanel" tabIndex={0} aria-labelledby={`phase-tab-${viewKey}`} className="flex min-w-0 flex-col gap-4 outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus">
            {viewKey === phaseModel.liveKey ? (
              <>
                {status === 'pending' && (
                  <Alert severity="info">
                    <span className="flex items-center gap-2">
                      <Spinner /> {QUEUED_COPY}
                    </span>
                  </Alert>
                )}
                {readingStructureNow ? (
                  <StructureReadingPanel
                    phaseLabel={phaseModel.phases.find((phase) => phase.key === phaseModel.liveKey)?.label ?? 'Sections'}
                    // Until the event stream replays the current stage, the job row's running phase says where the job is (a reopened page).
                    stageFromRow={stage === null && jobRun.phaseRunning === 'structure'}
                    structure={(() => {
                      const last = [...narrations].reverse().find((n) => n.phase === 'structure');
                      return last
                        ? { ...last, done: last.blocksDone, total: last.blocksTotal }
                        : null;
                    })()}
                    startedAt={activeRunStartedAt ?? undefined}
                  />
                ) : isRunDetailStatus(status) && effectiveStage && mode && activeRunStartedAt && (
                  <ProgressBanner
                    stage={effectiveStage}
                    status={status}
                    startedAt={activeRunStartedAt}
                    mode={mode as 'baseline' | 'survey'}
                    narrations={mergedNarrations}
                    completedSectionIndices={completedSectionIndices}
                    jobId={id}
                    phaseLabel={phaseModel.phases.find((phase) => phase.key === phaseModel.liveKey)?.label}
                  />
                )}
                {phaseBody(viewKey)}
              </>
            ) : (
              (() => {
                const phase = phaseModel.phases.find((p) => p.key === viewKey)!;
                return (
                  <PhaseSummary
                    label={phase.label}
                    state={phase.state}
                    purpose={phase.purpose}
                    produced={phaseProducedByKey[phase.key] ?? null}
                    onBackToLive={() => setPickedPhase(null)}
                  >
                    {phaseBody(viewKey)}
                  </PhaseSummary>
                );
              })()
            )}
          </div>
        </div>
      )}
      {reviewLayout && phaseModel && viewKey ? (
        // mb-4 only without the Write bar: the bar cancels the page's bottom padding to rest on the edge, and a margin here would leave a strip
        // of content scrolling under it.
        <div className={cn('grid grid-cols-1 gap-4', railOrientation === 'vertical' && 'lg:grid-cols-[17.5rem_minmax(0,1fr)]', !writeBar && 'mb-4')}>
          {/* Sticky: the review list is long, and the phases stay beside it. */}
          <div className={cn(railOrientation === 'vertical' && 'lg:sticky lg:top-4 lg:self-start')}>
            {(() => {
              const rail = (
                <PhaseRail
                  orientation={railOrientation}
                  rows={phaseRailRows}
                  selectedKey={viewKey}
                  liveKey={phaseModel.liveKey}
                  onSelect={(key) => setPickedPhase(key === phaseModel.liveKey ? null : key)}
                />
              );
              // In review the finished steps are one closed line (owner, 2026-12-17); a written, failed or rejected job keeps its strip.
              if (status !== 'diff_ready') return rail;
              const done = phaseModel.phases.filter((phase) => phase.state === 'done').length;
              const now = phaseModel.phases.find((phase) => phase.key === phaseModel.liveKey)?.label;
              return <StepsFold summary={`${done} of ${phaseModel.phases.length} steps done${now ? ` · ${now} now` : ''}`}>{rail}</StepsFold>;
            })()}
          </div>
          <div id="phase-view" role="tabpanel" tabIndex={0} aria-labelledby={`phase-tab-${viewKey}`} className="flex min-w-0 flex-col gap-4 outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus">
            {viewKey !== phaseModel.liveKey &&
              (() => {
                const phase = phaseModel.phases.find((p) => p.key === viewKey)!;
                const main = phaseModel.phases.find((p) => p.key === phaseModel.liveKey)!;
                return (
                  <PhaseSummary
                    label={phase.label}
                    state={phase.state}
                    purpose={phase.purpose}
                    produced={phaseProducedByKey[phase.key] ?? null}
                    onBackToLive={() => setPickedPhase(null)}
                    backLabel={`Back to ${main.label.toLowerCase()}`}
                  >
                    {phaseBody(viewKey)}
                  </PhaseSummary>
                );
              })()}
            {/* Hidden, not unmounted, while another phase is read: the tree keeps its scroll, filters and open rows. */}
            <div className={cn('flex min-w-0 flex-col gap-4', viewKey !== phaseModel.liveKey && 'hidden')}>
              {reviewMain}
            </div>
            {writeBar}
            {reviewWizard}
          </div>
        </div>
      ) : (
        <>
          {reviewMain}
          {writeBar}
          {reviewWizard}
        </>
      )}
    </div>
  );
}

function AuditEntryList({ entries, className }: { entries: AuditEntry[]; className?: string }): React.ReactElement | null {
  const folded = useMemo(() => foldRepeatedEntries(entries), [entries]);
  if (entries.length === 0) return null;
  return (
    <div className={className ?? 'flex flex-col gap-1'}>
      {folded.map(({ entry, repeat }) => (
        <p key={entry.id} className="flex gap-2.5 text-xs">
          <span className="flex-none text-ink-3">{formatDateTime(entry.createdAt)}</span>
          <span className="font-mono text-ink-2">{entry.message}</span>
          {repeat > 1 && <span className="flex-none font-mono tabular-nums text-ink-3">×{repeat.toLocaleString()}</span>}
        </p>
      ))}
    </div>
  );
}
