import { useId, useMemo, useState, type RefObject } from 'react';
import { ArrowLeft, ArrowRight, CircleCheck } from 'lucide-react';
import { Dialog } from '../../ui/Dialog';
import { Button } from '../../ui/Button';
import { Chip } from '../../ui/Chip';
import { cn } from '../../lib/cn';
import type { DryRunDiffEntry } from '../DiffTree';
import type { ApprovalMethod } from '../../utils/approvalBreakdown';
import { buildWizardModel, nextOpenStep, PHASE_NAMES, type WizardPhaseId, type WizardStep, type WizardStepId, itemsToCheck, wizardNotes } from '../../utils/reviewWizard';
import type { WarningKindGroup } from '../../utils/warningKinds';
import type { WarningRecord } from '../../utils/warnings';
import { WizardRail } from './WizardRail';
import { useWizardDecisions } from './useWizardDecisions';
import { STEP_TEXT } from './wizardLabels';
import { coveredHeadingIds } from '../../utils/reviewQueue';
import { CheckBeforeWrite } from './CheckBeforeWrite';
import { StepSelect } from './StepSelect';
import { InfoPane } from './InfoPane';
import { DONE_TONE, DoneIcon, PHASE_TONE, ProgressRing, stepIcon, TONE_CHIP } from './wizardVisuals';
import { SkipsStep } from './steps/SkipsStep';
import { ItemDecisionStep } from './steps/ItemDecisionStep';
import { CustomerLinkStep } from './steps/CustomerLinkStep';
import { AssetsStep } from './steps/AssetsStep';
import { FinalReviewStep } from './steps/FinalReviewStep';

// The review wizard (plan P3 U1, decisions 1, 2, 14): a large dialog over the Review page. The rail lists the three phases and their steps;
// the pane shows one step. Every decision goes through useWizardDecisions (one request each, busy and errors per step).

// What a step without its own STEP_TEXT is for.
const STEP_MEANS: Partial<Record<WizardStepId, string>> = {
  notChecked: 'These items could not be looked up by their Customer ID, so they may already exist in Azure DevOps.',
  customerLinks:
    'Several existing work items carry each of these customer codes. Choose what each item links to: fill every row from one area path, fix the rows it could not fill, then link.',
  final: 'Every item that will be written, with its quality grade. First the items that need a look, then the ones with no issues found. Approve or exclude them together.',
};

function initialStep(steps: WizardStep[], initialStepId?: WizardStepId, initialPhase?: WizardPhaseId): WizardStepId {
  if (initialStepId && steps.some((step) => step.id === initialStepId)) return initialStepId;
  const inPhase = initialPhase ? steps.filter((step) => step.phase === initialPhase) : [];
  return (inPhase.find((step) => step.open > 0) ?? inPhase[0] ?? steps.find((step) => step.open > 0) ?? steps[0])?.id ?? 'final';
}

export function ReviewWizardDialog({
  open,
  onOpenChange,
  jobId,
  fileName,
  diff,
  setDiff,
  warnings,
  setWarnings,
  kindGroups,
  reviewedIds,
  leftOutIds,
  assetSuggestions,
  areaPath,
  recordApprovalMethod,
  initialStepId,
  initialPhase,
  onOpenDetails,
  onCloseAndWrite,
  returnFocusRef,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  jobId: string;
  fileName: string;
  diff: DryRunDiffEntry[];
  setDiff: (update: (prev: DryRunDiffEntry[]) => DryRunDiffEntry[]) => void;
  warnings: Array<WarningRecord | string>;
  setWarnings: (warnings: Array<WarningRecord | string>) => void;
  kindGroups: ReadonlyArray<WarningKindGroup>;
  reviewedIds: ReadonlySet<string>;
  leftOutIds: ReadonlySet<string>;
  assetSuggestions: Readonly<Record<string, string | null>>;
  areaPath: string | null;
  recordApprovalMethod: (localIds: string[], method: ApprovalMethod | null) => void;
  initialStepId?: WizardStepId;
  initialPhase?: WizardPhaseId;
  onOpenDetails: (localId: string) => void;
  onCloseAndWrite: () => void;
  returnFocusRef?: RefObject<HTMLElement | null>;
}): React.ReactElement {
  const titleId = useId();
  const model = useMemo(
    () => buildWizardModel({ diff, kindGroups: [...kindGroups], reviewedIds, leftOutIds, warnings }),
    [diff, kindGroups, reviewedIds, leftOutIds, warnings],
  );
  const entries = useMemo(() => new Map(diff.map((entry) => [entry.localId, entry] as const)), [diff]);
  const [currentId, setCurrentId] = useState<WizardStepId>(() => initialStep(model.steps, initialStepId, initialPhase));
  const step = model.steps.find((candidate) => candidate.id === currentId) ?? model.steps[0];
  // The "For your information" section: nothing to decide, so it is not a step of the model and never counts.
  const [showInfo, setShowInfo] = useState(false);
  const info = wizardNotes(kindGroups);
  const toCheck = itemsToCheck(kindGroups);
  const coveredHeadings = useMemo(() => {
    const covered = coveredHeadingIds(diff);
    return diff.filter((entry) => covered.has(entry.localId)).map((entry) => entry.title);
  }, [diff]);
  const infoCount = info.length + (coveredHeadings.length > 0 ? 1 : 0);
  const selectStep = (id: WizardStepId) => {
    setShowInfo(false);
    setCurrentId(id);
  };
  const { busyStep, error, decide, unacknowledge } = useWizardDecisions<DryRunDiffEntry>({ jobId, setDiff, setWarnings, recordApprovalMethod });

  const { decided, total, pct } = model.overall;
  const fixesDone = (model.phases.find((phase) => phase.id === 1)?.open ?? 0) === 0;
  const hasWarnings = model.steps.some((candidate) => candidate.phase === 2);


  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      labelledById={titleId}
      describedById={`${titleId}-file`}
      maxWidthClassName="max-w-[1180px]"
      maxHeightClassName="h-[min(760px,calc(100vh-96px))]"
      unpadded
      returnFocusRef={returnFocusRef}
      title={
        <span className="flex items-center gap-3">
          <span className="flex min-w-0 flex-1 flex-col gap-1">
            <span id={titleId}>Review</span>
            <span id={`${titleId}-file`} className="wrap-anywhere text-sm font-normal text-ink-3">
              {fileName}
            </span>
          </span>
          <span className="mr-2 flex flex-none items-center gap-2.5">
            <span className="flex flex-col items-end" aria-hidden="true">
              <span className="text-sm font-semibold whitespace-nowrap text-ink-1">
                {decided} of {total} decided
              </span>
              <span className="text-meta whitespace-nowrap text-ink-3">across all three phases</span>
            </span>
            <ProgressRing pct={pct} label={`${decided} of ${total} decisions made, across all three phases`} />
          </span>
        </span>
      }
      footer={
        <>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            <ArrowLeft className="h-4 w-4" aria-hidden="true" />
            Back to the page
          </Button>
          <span className="flex-1" />
          <span className="text-meta text-ink-3">
            {!fixesDone
              ? 'Write opens when every Fixes step is done.'
              : hasWarnings
                ? 'Fixes done. Warnings and the final review are recommended.'
                : 'Fixes done. The final review is recommended.'}
          </span>
          {fixesDone && (
            <Button variant="cta" onClick={onCloseAndWrite}>
              Close and write
            </Button>
          )}
        </>
      }
    >
      {/* Beside its step list when there is room; in a narrow window the list becomes one selector above the step, giving it the width. */}
      <div className="@container/wizard flex min-h-0 flex-1 flex-col border-t border-hairline">
      <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)] grid-rows-[auto_minmax(0,1fr)] @min-[920px]/wizard:grid-cols-[264px_minmax(0,1fr)] @min-[920px]/wizard:grid-rows-[minmax(0,1fr)]">
        <div className="flex-none border-b border-hairline bg-surface-alt px-3 py-2 @min-[920px]/wizard:hidden">
          <StepSelect
            model={model}
            currentStepId={showInfo ? null : step.id}
            onSelectStep={selectStep}
            info={infoCount > 0 ? { count: infoCount, selected: showInfo, onSelect: () => setShowInfo(true) } : undefined}
          />
        </div>
        <div className="hidden min-h-0 @min-[920px]/wizard:flex">
        <WizardRail
          model={model}
          currentStepId={showInfo ? null : step.id}
          onSelectStep={selectStep}
          info={infoCount > 0 ? { count: infoCount, selected: showInfo, onSelect: () => setShowInfo(true) } : undefined}
        />
        </div>
        <main className="@container/step flex min-h-0 min-w-0 flex-col overflow-y-auto overscroll-contain">
          {showInfo ? (
            <InfoPane groups={info} coveredHeadings={coveredHeadings} entries={entries} onOpenDetails={onOpenDetails} />
          ) : (
            <>
          <CheckBeforeWrite groups={toCheck} />
          <StepHeader step={step} phaseSteps={model.steps.filter((candidate) => candidate.phase === step.phase)} means={stepMeans(step, kindGroups)} todo={kindGroups.find((group) => group.kind === step.kind)?.meta.todo} />
          <div className="flex flex-col gap-3 px-5 pb-4">
            {error && error.stepId === step.id && (
              <p role="alert" className={cn('rounded-md px-3 py-2 text-sm', TONE_CHIP.danger)}>
                {error.message}
              </p>
            )}
            <StepBody
              key={step.id}
              step={step}
              jobId={jobId}
              diff={diff}
              entries={entries}
              warnings={warnings}
              kindGroups={kindGroups}
              reviewedIds={reviewedIds}
              leftOutIds={leftOutIds}
              assetSuggestions={assetSuggestions}
              areaPath={areaPath}
              busy={busyStep === step.id}
              decide={(request) => decide(step.id, request)}
              unacknowledge={(raws) => unacknowledge(step.id, step.kind ?? '', raws)}
              onOpenDetails={onOpenDetails}
            />
            {step.open === 0 && <StepDone step={step} model={model} onGo={selectStep} />}
          </div>
            </>
          )}
        </main>
      </div>
      </div>
    </Dialog>
  );
}

function stepMeans(step: WizardStep, kindGroups: ReadonlyArray<WarningKindGroup>): string | undefined {
  return STEP_MEANS[step.id] ?? kindGroups.find((group) => group.kind === step.kind)?.meta.means;
}

function StepHeader({ step, phaseSteps, means, todo }: { step: WizardStep; phaseSteps: WizardStep[]; means?: string; todo?: string }): React.ReactElement {
  const done = step.open === 0;
  const text = STEP_TEXT[step.id];
  const changes = step.asks === 'change' ? todo : undefined;
  const tone = done ? DONE_TONE : PHASE_TONE[step.phase];
  const Icon = done ? DoneIcon : stepIcon(step.id);
  const place = phaseSteps.findIndex((candidate) => candidate.id === step.id) + 1;
  const stepPct = step.total === 0 ? 100 : Math.round((step.decided / step.total) * 100);
  return (
    <div className="flex flex-none items-start gap-3 px-5 pt-4 pb-3">
      <span className={cn('grid h-10 w-10 flex-none place-items-center rounded-md border', tone.tile)}>
        <Icon className={cn('h-5 w-5', tone.icon)} aria-hidden="true" />
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-meta font-semibold tracking-wide text-ink-3 uppercase">
          {PHASE_NAMES[step.phase]} · Step {place} of {phaseSteps.length}
        </span>
        <h2 className="text-title text-ink-1">{step.title}</h2>
        {text ? (
          <>
            <p className="max-w-[78ch] text-sm text-ink-2">
              <span className="font-semibold text-ink-1">Why you see this: </span>
              {text.why}
            </p>
            <p className="max-w-[78ch] text-sm text-ink-2">
              <span className="font-semibold text-ink-1">What it changes in Azure DevOps: </span>
              {text.changes}
            </p>
          </>
        ) : (
          <>
            {means && <p className="max-w-[78ch] text-sm text-ink-2">{means}</p>}
            {changes && (
              <p className="max-w-[78ch] text-sm text-ink-2">
                <span className="font-semibold text-ink-1">What you can do: </span>
                {changes}
              </p>
            )}
          </>
        )}
      </div>
      <span className="flex flex-none items-center gap-2">
        <Chip className={done ? TONE_CHIP.ok : TONE_CHIP.warning}>{done ? 'Done' : `${step.open} to decide`}</Chip>
        <ProgressRing size={32} pct={stepPct} label={`${step.decided} of ${step.total} decided in this step`} />
      </span>
    </div>
  );
}

function StepDone({ step, model, onGo }: { step: WizardStep; model: ReturnType<typeof buildWizardModel>; onGo: (id: WizardStepId) => void }): React.ReactElement {
  const nextId = nextOpenStep(model, step.id);
  const next = model.steps.find((candidate) => candidate.id === nextId);
  const phaseDone = (model.phases.find((phase) => phase.id === step.phase)?.open ?? 1) === 0;
  return (
    <div role="status" className={cn('flex items-center gap-3 rounded-md px-3.5 py-3', TONE_CHIP.ok)}>
      <CircleCheck className="h-5 w-5 flex-none text-ok" aria-hidden="true" />
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="font-semibold">
          {next ? `Step done: ${step.title}. All ${step.total} decided.` : 'Every step is decided.'}
        </span>
        {next && phaseDone && <span>{step.phase === 1 ? 'Every fix is done. Write is open.' : `Phase ${step.phase} is done.`}</span>}
      </div>
      {next && (
        <Button variant="primary" onClick={() => onGo(next.id)}>
          Next: {next.title}
          <ArrowRight className="h-4 w-4" aria-hidden="true" />
        </Button>
      )}
    </div>
  );
}

function StepBody({
  step,
  jobId,
  diff,
  entries,
  warnings,
  kindGroups,
  reviewedIds,
  leftOutIds,
  assetSuggestions,
  areaPath,
  busy,
  decide,
  unacknowledge,
  onOpenDetails,
}: {
  step: WizardStep;
  jobId: string;
  diff: DryRunDiffEntry[];
  entries: ReadonlyMap<string, DryRunDiffEntry>;
  warnings: Array<WarningRecord | string>;
  kindGroups: ReadonlyArray<WarningKindGroup>;
  reviewedIds: ReadonlySet<string>;
  leftOutIds: ReadonlySet<string>;
  assetSuggestions: Readonly<Record<string, string | null>>;
  areaPath: string | null;
  busy: boolean;
  decide: Parameters<typeof SkipsStep>[0]['decide'];
  unacknowledge: (raws: string[]) => Promise<boolean>;
  onOpenDetails: (localId: string) => void;
}): React.ReactElement {
  if (step.id === 'skips') {
    return <SkipsStep jobId={jobId} step={step} entries={entries} areaPath={areaPath} leftOutIds={leftOutIds} busy={busy} decide={decide} onOpenDetails={onOpenDetails} />;
  }
  if (step.id === 'customerLinks') {
    return <CustomerLinkStep step={step} entries={entries} leftOutIds={leftOutIds} busy={busy} decide={decide} onOpenDetails={onOpenDetails} />;
  }
  if (step.id === 'figures') {
    return <AssetsStep jobId={jobId} step={step} warnings={warnings} diff={diff} leftOutIds={leftOutIds} suggestions={assetSuggestions} busy={busy} decide={decide} />;
  }
  if (step.id === 'final') {
    return <FinalReviewStep step={step} entries={entries} kindGroups={kindGroups} leftOutIds={leftOutIds} busy={busy} decide={decide} onOpenDetails={onOpenDetails} />;
  }
  return (
    <ItemDecisionStep
      step={step}
      entries={entries}
      kindGroup={kindGroups.find((group) => group.kind === step.kind)}
      holdsOthers={kindGroups.find((group) => group.kind === 'requirement_holds_others')}
      reviewedIds={reviewedIds}
      leftOutIds={leftOutIds}
      busy={busy}
      decide={decide}
      unacknowledge={unacknowledge}
      onOpenDetails={onOpenDetails}
    />
  );
}
