import { useCallback, useEffect, useRef, useState } from 'react';
import { getAffectsLink, getTargetProfile, getWorkItemTypes, lookupParentWorkItems, type ExternalParentCandidate } from '../api/ado';
import { BusinessImpactFieldChoice, type TargetProfileState } from '../components/BusinessImpactFieldChoice';
import { Link, useNavigate } from 'react-router-dom';
import { LayoutGrid, AlignLeft, Image, Layers, Table2, TriangleAlert, ArrowRight, Activity, Info } from 'lucide-react';
import { ParentWorkItemPicker, type ParentPlacementMode } from '../components/ParentWorkItemPicker';
import { cn } from '../lib/cn';
import { leftOutNames, pagesPhrase } from '../utils/leftOut';
import { restorableDraft, useNewJobDraftStore } from '../store/newJobDraftStore';
import { loadLastJobChoices, loadProjectChoices, rememberJobChoices, withRememberedChoices } from '../utils/lastJobChoices';
import { FileTypeIcon } from '../components/FileTypeIcon';
import { FileDropzone, type FileDropzoneStatus } from '../components/FileDropzone';
import { MODE_COPY, ModeCards } from '../components/ModeCards';
import { FileStudyPanel } from '../components/FileStudyPanel';
import { BuildPreview, ReadingBuildPreview } from '../components/BuildPreview';
import { ReadingProgress, startWaitsLine, type ReadingStep } from '../components/ReadingProgress';
import { plural } from '../utils/plural';
import { AboutFilePanel } from '../components/AboutFilePanel';
import { decisionPairs } from '../utils/buildPreview';
import { AreaPathPicker } from '../components/AreaPathPicker';
import { IterationPathPicker } from '../components/IterationPathPicker';
import { StatePicker } from '../components/StatePicker';
import { ProjectPicker } from '../components/ProjectPicker';
import { formatDestinationPreview } from '../components/DestinationBar';
import { SafetyLine } from '../components/SafetyLine';
import { DedupScopeSelect } from '../components/DedupScopeSelect';
import {
  listJobs,
  editRules,
  previewJob,
  previewRules,
  previewStructure,
  cancelStructure,
  getStructureStatus,
  type StructureEngineStatus,
  type StructureAssets,
  type StructureOutline,
  previewStudy,
  previewSummary,
  getCachedResult,
  submitJob,
  getUploadConfig,
  listModels,
  type ModelListing,
  getEstimate,
  type EtaEstimate,
  type PreviewResult,
  type DocumentOverview,
  type DocumentStudy,
  type RulebookView,
  type ProposalDecision,
  previewCustomerCode,
  type CustomerCodeRule,
  type CustomerCodeStudy,
} from '../api/jobs';
import { CustomerCodeSection } from '../components/CustomerCodeSection';
import { CustomerCodePanel } from '../components/CustomerCodePanel';
import { bestChoosable, initialRule, ruleFor, ruleToSend, rowFigures } from '../utils/customerCode';
import { isSseEngine } from '../utils/structureEngine';
import { estimateLine, formatTokenCount, formatUsdRange, tokenForecastLine } from '../utils/eta';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { findPreviousRuns, type PreviousRuns } from '../utils/previousRuns';
import { jobStatusLabel } from '../utils/labels';
import { formatRelativeTime } from '../utils/relativeTime';
import { formatFileSize } from '../utils/fileSize';
import { useOrgUrl, useUserId } from '../store/authStore';
import { useToast } from '../components/ToastProvider';
import { plainErrorMessage } from '../lib/errorDetails';
import { PageHeader } from '../ui/PageHeader';
import { SectionCard } from '../ui/SectionCard';
import { KbReadinessStrip } from '../components/KbReadinessStrip';
import { OverviewLines } from '../components/DocumentOverviewCard';
import { type RulesStatus } from '../components/FileRulesCard';
import { AiSummaryBlock, FileReadingCard } from '../components/FileReadingCard';
import { type StudyStatus } from '../components/DocumentStudyCard';
import { TextField, TextArea } from '../ui/TextField';
import { Button } from '../ui/Button';
import { Spinner } from '../ui/Spinner';
import { Alert } from '../ui/Alert';
import { Chip } from '../ui/Chip';
import { StatTile } from '../ui/StatTile';
import { ARRIVE, useReplayOnChange } from '../ui/motion';
import { Stepper, type StepState } from '../ui/Stepper';
import { InfoTip } from '../ui/Tooltip';
import { describeEstimateBasis } from '../utils/modelFacts';
import { fileFacts } from '../utils/fileFacts';

// The flow is genuinely two screens (upload, then configure+review) -- a
// 4-label stepper (Source/Target/Options/Review) would claim stages that
// don't exist as separate screens, since target/options/review all live on
// one page today. Two honest stages instead of a stage count the UI can't
// back up.
// One page after the upload, in both modes (owner decision, 2026-11-25): what was read from the file, how to read it, where it lands, then
// Start. With AI review's optional summary is written meanwhile and goes with the job if it is ready; Start never waits for it.
const STEPS = ['Upload document', 'Check and start'];

function stepsFor(_mode: 'baseline' | 'survey'): string[] {
  return STEPS;
}

/** Whether this step is the one that shows what was read from the file and starts the job. */
function isFinalStep(step: number, mode: 'baseline' | 'survey'): boolean {
  return step === stepsFor(mode).length;
}

/** The reason an API call failed, as the server stated it (a rulebook that does not fit the file says why), else a plain sentence. */
function errorReason(err: unknown, fallback = "The file's conventions could not be read."): string {
  // The reading is limited per minute (the server's throttle): say so rather than "could not be read".
  if ((err as { response?: { status?: unknown } } | null)?.response?.status === 429) return 'Too many files were read in the last minute. Wait a minute, then try again.';
  const message = (err as { response?: { data?: { message?: unknown } } } | null)?.response?.data?.message;
  // NestJS's own "Internal server error" says nothing the user can act on: fall through to the plain sentence instead.
  if (typeof message === 'string' && message && message !== 'Internal server error') return message;
  if (Array.isArray(message) && message.length > 0) return message.join('; ');
  return fallback;
}


function wizardStepStates(activeIndex: number, mode: 'baseline' | 'survey'): StepState[] {
  return stepsFor(mode).map((_, index) => {
    if (index < activeIndex) return 'done';
    return index === activeIndex ? 'awaiting' : 'pending';
  });
}

// DESIGN.md §11.1 -- the "honest answer to 'what did it read'": one
// `.hoverable-row` per section, not just the 4 aggregate stat tiles above
// it. The block-count bar is relative to this document's OWN largest
// section, not an absolute scale -- an even one-page memo and a 600-block
// spec would otherwise render identical-looking near-empty bars.
function DocumentMapList({ sections }: { sections: PreviewResult['documentMap'] }): React.ReactElement {
  const maxBlockCount = Math.max(1, ...sections.map((s) => s.blockCount));
  return (
    // max-h + overflow-y-auto (not flex-1) -- flex-1 needs a height-bounded
    // ancestor to actually compute a scrollable cross size, and nothing in
    // this card's own chain provides one, so it silently no-op'd: a long
    // document's map (682 blocks / 150+ sections, confirmed live) grew this
    // card to its full content height instead of scrolling internally,
    // forcing the whole page to scroll through the entire list just to
    // reach the right pane's Next Step button -- reported live as bad UX.
    <div className="flex max-h-[420px] flex-col overflow-y-auto">
      {sections.map((section, index) => (
        <div key={`${section.number ?? 'unnumbered'}-${index}`} className="hoverable-row flex items-center gap-2 px-1 py-1.5">
          {/* min-w, not a fixed w-10: a deep number ("1.2.1.1.1") ran into the title. It grows to fit, capped, and the title truncates. */}
          <span className="min-w-10 max-w-[40%] flex-none truncate font-mono text-meta text-ink-3" title={section.number ?? undefined}>
            {section.number ?? '-'}
          </span>
          <span className="min-w-0 flex-1 truncate text-xs text-ink-2" title={section.title}>
            {section.title}
          </span>
          <div className="h-[7px] w-16 flex-none overflow-hidden rounded-full bg-surface-sunken">
            <div
              className="h-full rounded-full bg-accent/72"
              style={{ width: `${(section.blockCount / maxBlockCount) * 100}%` }}
            />
          </div>
          <span className="w-6 flex-none text-right font-mono text-meta tabular-nums text-ink-3">{section.blockCount}</span>
          <span className={cn('flex flex-none items-center gap-0.5 font-mono text-meta tabular-nums text-ink-3', section.figureCount === 0 && 'opacity-[0.28]')}>
            <Image className="h-2.5 w-2.5" />
            {section.figureCount}
          </span>
        </div>
      ))}
    </div>
  );
}

// Step 1's "already ran a file with this name" note, kept on steps 2 and 3 as one line in the "This run" rail (P5).
function PreviousRunLine({ previousRuns }: { previousRuns: PreviousRuns | null }): React.ReactElement | null {
  if (!previousRuns) return null;
  const { latest } = previousRuns;
  return (
    <p className="flex items-start gap-1.5 border-t border-hairline pt-3 text-xs text-ink-2">
      <Info className="mt-0.5 h-3.5 w-3.5 flex-none text-ink-3" />
      <span className="min-w-0">
        You already ran a file with this name: job{' '}
        <Link to={`/jobs/${latest.id}`} className="font-mono text-accent-ink underline">
          {latest.id.slice(0, 8)}
        </Link>
        , {jobStatusLabel(latest.status).label}, {formatRelativeTime(latest.createdAt)}.
      </span>
    </p>
  );
}

// DESIGN.md §11.1 -- derived facts, not raw counts, and never empty: with
// no file it shows what will eventually fill this space. Every note here is
// a real, current-parse fact (table/figure/open-TBD counts already
// returned by preview()) -- never an invented risk to fill space.
function WorthKnowingCard({ preview, parsing, previousRuns }: { preview: PreviewResult | null; parsing: boolean; previousRuns: PreviousRuns | null }): React.ReactElement {
  if (!preview && parsing) {
    return <p className="text-xs text-ink-3">Parsing the document… this fills in when it finishes.</p>;
  }
  if (!preview) {
    return <p className="text-xs text-ink-3">Drop a document and this fills with what the parser found in it.</p>;
  }
  const notes: { icon: typeof Table2; tone: 'warning' | 'neutral'; text: React.ReactNode }[] = [];
  // Said first, and never blocking: the job list only carries the name, so this is "a file with this name", not "this file".
  if (previousRuns) {
    const { latest, others } = previousRuns;
    notes.push({
      icon: Info,
      tone: 'neutral',
      text: (
        <>
          <span className="font-semibold text-ink-1">You already ran a file with this name:</span> job{' '}
          <Link to={`/jobs/${latest.id}`} className="font-mono text-accent-ink underline">
            {latest.id.slice(0, 8)}
          </Link>
          , {jobStatusLabel(latest.status).label}, {formatRelativeTime(latest.createdAt)}
          {others > 0 ? ` (and ${others} other ${others === 1 ? 'time' : 'times'})` : ''}. If it is the same file, open that job instead of starting another.
        </>
      ),
    });
  }
  // The front matter the build leaves out, named by the document's own headings, so step 1 already shows what will not become items.
  if (preview.leftOut && preview.leftOut.parts.length > 0) {
    notes.push({
      icon: AlignLeft,
      tone: 'neutral',
      text: (
        <>
          <span className="font-semibold text-ink-1">Left out, not requirements{pagesPhrase(preview.leftOut.pages)}.</span> {leftOutNames(preview.leftOut)} will
          not become items.
        </>
      ),
    });
  }
  // Not a defect, just how the document is built: without headings there is no section structure to turn into a tree.
  if (preview.sectionCount === 0 && preview.blockCount > 0) {
    notes.push({
      icon: AlignLeft,
      tone: 'neutral',
      text: (
        <>
          <span className="font-semibold text-ink-1">No headings found.</span> Standard uses clause numbering (such as 3.2.1) where the text
          has it; with none, it groups everything under one Epic and one Feature.
        </>
      ),
    });
  }
  if (preview.tableCount > 0) {
    notes.push({
      icon: Table2,
      tone: 'neutral',
      text: (
        <>
          <span className="font-semibold text-ink-1">
            {preview.tableCount} table{preview.tableCount === 1 ? '' : 's'} detected.
          </span>{' '}
          {preview.blockCount === 0
            ? 'Each data row will be mapped as a work item using the sheet’s columns.'
            : 'Every row counts as its own block, which is part of why the block count can look higher than the page count suggests.'}
        </>
      ),
    });
  }
  if (preview.figureCount > 0) {
    notes.push({
      icon: Image,
      tone: 'neutral',
      text: (
        <>
          <span className="font-semibold text-ink-1">
            {preview.figureCount} figure{preview.figureCount === 1 ? '' : 's'} found.
          </span>{' '}
          With AI review describes each one with a separate vision-model call: the main reason its estimate runs longer than Standard.
        </>
      ),
    });
  }
  if (preview.openTbdCount > 0) {
    notes.push({
      icon: TriangleAlert,
      tone: 'warning',
      text: (
        <>
          <span className="font-semibold text-ink-1">
            {preview.openTbdCount} open TBD placeholder{preview.openTbdCount === 1 ? '' : 's'} found
          </span>{' '}
          in the source text.
        </>
      ),
    });
  }
  if (preview.blockCount === 0 && preview.tableCount === 0 && (preview.figureCount ?? 0) === 0) {
    notes.push({
      icon: TriangleAlert,
      tone: 'warning',
      text: (
        <>
          <span className="font-semibold text-ink-1">No readable content found.</span> No readable text, tables, or figures were found in this
          file. Check that you selected the right document before starting a run.
        </>
      ),
    });
  }
  if (notes.length === 0) {
    return <p className="text-xs text-ink-3">Nothing unusual found: a straightforward parse.</p>;
  }
  return (
    <div className="flex flex-col">
      {/* DESIGN.md §6 names "fact rows" as a real .hoverable-row consumer --
          these aren't clickable (no destination to jump to), but the shared
          row-hover fill is still the app's own visual language for "one of
          several facts in a list", same non-interactive use SectionStepList
          already makes of this class. */}
      {notes.map((note, index) => (
        <div key={index} className="hoverable-row flex items-start gap-2 px-1 py-1.5 text-xs text-ink-2">
          <note.icon className={cn('mt-0.5 h-3.5 w-3.5 flex-none', note.tone === 'warning' ? 'text-warning' : 'text-ink-3')} />
          <span>{note.text}</span>
        </div>
      ))}
    </div>
  );
}

/** How long the optional AI summary may take before it is given up on: later than this it is not worth showing. */
const AI_SUMMARY_WAIT_MS = 90_000;

// The facts a run is about to act on: the file and what was found in it, the mode and model, and where it lands. The first thing in the
// "This run" rail on steps 2 and 3, so the reviewer sees the same summary beside the control that moves them on.
// The file being read, under the page title (the approved mockup): its name, its size and "Change document". Said once; the rail does not repeat it.
function FileStrip({ file, preview, onChangeDocument }: { file: File | null; preview: PreviewResult | null; onChangeDocument: () => void }): React.ReactElement {
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-md border border-hairline bg-surface-alt px-3 py-2" data-testid="file-strip">
      <FileTypeIcon extension={preview?.fileType ?? file?.name.split('.').pop() ?? ''} tile className="h-8 w-8 flex-none" />
      {file && (
        <span className="min-w-0 truncate text-sm font-semibold text-ink-1" title={file.name}>
          {file.name}
        </span>
      )}
      <span className="text-meta tabular-nums text-ink-3">
        {preview ? fileFacts(preview) : '--'}
      </span>
      <Button variant="outline" size="sm" className="ml-auto" onClick={onChangeDocument}>
        Change document
      </Button>
    </div>
  );
}

function RunFacts({
  mode,
  model,
  project,
  areaPath,
  iterationPath,
  state,
  parentWorkItem,
  parentMode,
}: {
  mode: 'baseline' | 'survey';
  model: string;
  project: string;
  areaPath: string;
  iterationPath: string;
  state: string;
  parentWorkItem?: ExternalParentCandidate | null;
  parentMode?: ParentPlacementMode;
}): React.ReactElement {
  return (
    <>
              <dl className="flex flex-col gap-1 text-xs">
                <div className="flex gap-2">
                  <dt className="w-12 flex-none text-ink-3">Mode</dt>
                  <dd className="min-w-0 text-ink-1">
                    {MODE_COPY[mode].title}
                    {' · '}
                    <span className="font-mono">{model || 'default model'}</span>
                  </dd>
                </div>
                {(project || areaPath) && (
                  <div className="flex gap-2">
                    <dt className="w-12 flex-none text-ink-3">Lands</dt>
                    {/* A project alone is not a destination: the form still asks for an area path, so the rail must not say it lands anywhere. */}
                    <dd className={cn('min-w-0 break-words', areaPath ? 'font-mono text-ink-1' : 'text-ink-3')}>
                      {areaPath ? formatDestinationPreview(project, areaPath, iterationPath, state) : 'Not chosen yet'}
                    </dd>
                  </div>
                )}
                {(areaPath || parentWorkItem) && (
                  <div className="flex gap-2" data-testid="run-facts-parent">
                    <dt className="w-12 flex-none text-ink-3">Parent</dt>
                    <dd className="min-w-0 break-words text-ink-1">
                      {parentWorkItem ? (
                        <span className="font-mono">
                          #{parentWorkItem.id} · {parentWorkItem.title}
                        </span>
                      ) : parentMode === 'attach' ? (
                        <span className="font-medium text-warning-ink">Not locked yet (select an Epic ID)</span>
                      ) : (
                        <span className="text-ink-2">None (top-level in area path)</span>
                      )}
                    </dd>
                  </div>
                )}
              </dl>
    </>
  );
}

type StructureState =
  | { status: 'off' | 'expired' | 'not_offered' | 'not_authorized' }
  // While reading: the parts of the file read so far, once the server says how many there are (a long file takes several model calls).
  | { status: 'loading'; done?: number; total?: number; secondsLeft?: number; sectionsFound?: number; requirementsFound?: number }
  // `stopped`: the reviewer stopped it (not a fault); it still holds Start, since the job needs the reading.
  | { status: 'error'; message?: string; stopped?: boolean }
  | { status: 'ready'; sessionId: string; expiresAt: number; model: string; requirements: number; sections: number; assets?: StructureAssets; outline?: StructureOutline };

// What the preview says about the reading's figures and tables, and about a table read by code: one short sentence, or nothing.
function assetsLine(assets: StructureAssets | undefined): string {
  if (!assets) return '';
  const parts: string[] = [];
  if (assets.tables_read_by_code > 0) {
    parts.push(
      `${assets.tables_read_by_code} ${assets.tables_read_by_code === 1 ? 'table states' : 'tables state'} its own work items and was read as the file states it${assets.model_calls === 0 ? ', without AI' : ''}.`,
    );
  }
  // Only what needs the reviewer: a figure or table that every item carries is not news (owner finding 2026-12-13, "too much information").
  if (assets.to_decide > 0) {
    parts.push(
      `${assets.to_decide} ${assets.to_decide === 1 ? 'figure or table is' : 'figures or tables are'} in no item: you decide where ${assets.to_decide === 1 ? 'it goes' : 'they go'} before writing.`,
    );
  }
  if (assets.sections_not_items) {
    parts.push(
      `${assets.sections_not_items} ${assets.sections_not_items === 1 ? 'section holds' : 'sections hold'} no requirement (front matter, lists, matrices): kept as the document's context, not written as items.`,
    );
  }
  if (assets.references_unresolved > 0) {
    parts.push(`${assets.references_unresolved} ${assets.references_unresolved === 1 ? 'reference to a figure or table matches' : 'references to figures or tables match'} no single caption.`);
  }
  return parts.join(' ');
}

// The server's code for a refused structure call (`code` in the response body), or null for a network failure or another answer.
// Why the structure reading failed, as the server said it, and that nothing was kept (said once).
// Plan S5: setup sends no document-study request (the job studies the document itself).
const SETUP_STUDIES = false;

function newIntakeKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return `k-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

function structureFailure(message: string | undefined): string {
  const reason = message ?? 'The structure could not be read.';
  return /nothing was kept/i.test(reason) ? reason : `${reason} Nothing was kept.`;
}

function structureErrorCode(err: unknown): string | null {
  const data = (err as { response?: { data?: { code?: unknown; message?: unknown } } } | null)?.response?.data;
  return typeof data?.code === 'string' ? data.code : null;
}

export function NewJobWizard(): React.ReactElement {
  const navigate = useNavigate();
  const { showToast, showErrorToast } = useToast();
  const orgUrl = useOrgUrl();
  // What the user had done before leaving this page and coming back (see newJobDraftStore); empty on a first visit.
  // A tab nobody has chosen anything in starts from the last job's destination (per user, a convenience only). The mode is not restored:
  // BASELINE is always preselected and the last job's mode is only labelled on its card (D1); a draft in progress keeps its own mode.
  const userId = useUserId();
  const [initial] = useState(() => {
    const draft = restorableDraft();
    const remembered = loadLastJobChoices(userId);
    return { ...withRememberedChoices(draft, remembered, { applyMode: false }), lastUsedMode: remembered?.mode };
  });
  // A draft kept from before the page became one (it had a third step) comes back on the last step there is.
  const [step, setStep] = useState<1 | 2 | 3>(Math.min(initial.step, STEPS.length) as 1 | 2);
  // The three steps share one container, so a step change replays a fade on it rather than remounting (focus survives; DESIGN.md section 8).
  const stepRootRef = useRef<HTMLDivElement>(null);
  // Only a step the person has not seen yet fades in; going back to one they have seen is an instant swap.
  const seenSteps = useRef(new Set<number>([step]));
  const fadeKey = useRef(String(step));
  if (!seenSteps.current.has(step)) {
    seenSteps.current.add(step);
    fadeKey.current = String(step);
  }
  useReplayOnChange(stepRootRef, fadeKey.current, ARRIVE.fade);
  // A step change replaces the control that had focus, so focus goes to the new step's heading, which reads the step
  // (W3C multi-page forms, Lightning focus guidance); never on first load. The page title carries the progress too, and
  // is put back when the wizard unmounts.
  const firstStepRender = useRef(true);
  useEffect(() => {
    if (firstStepRender.current) {
      firstStepRender.current = false;
      return;
    }
    const heading = stepRootRef.current?.querySelector('h1');
    if (heading) {
      heading.tabIndex = -1;
      heading.focus();
    }
  }, [step]);
  // The mode sets how many steps there are (and step 2's name), so switching it on step 2 re-titles the page without moving focus.
  const [mode, setMode] = useState<'baseline' | 'survey'>(initial.mode);
  const steps = stepsFor(mode);
  useEffect(() => {
    const previousTitle = document.title;
    document.title = `Step ${step} of ${steps.length}: ${steps[step - 1]} - New job`;
    return () => {
      document.title = previousTitle;
    };
  }, [step, steps]);
  const stepTitle = (
    <>
      New job<span className="sr-only">, step {step} of {steps.length}</span>
    </>
  );
  const [file, setFile] = useState<File | null>(initial.file);
  const [fileNotes, setFileNotes] = useState(initial.fileNotes);
  const takesNotes = mode === 'survey' && /\.(xlsx|xls|csv)$/i.test(file?.name ?? '');
  // Plan S1/S5: made when the file is chosen and replaced with it. Start sends it, so a repeated Start (a lost response, a double click)
  // returns the job the first one made instead of a second job.
  const [intakeKey, setIntakeKey] = useState<string>(() => newIntakeKey());
  const [preview, setPreview] = useState<PreviewResult | null>(initial.preview);
  // Dropzone status now lives on step 1 alongside the stat tiles (DESIGN.md
  // Track B, phase B14) -- previously step 1 was JUST the dropzone, and a
  // successful parse immediately navigated to step 2, so the tiles could
  // never actually show a "not parsed yet" state (by the time they render,
  // preview is always already resolved). Real placeholder-to-real-value
  // fill-in requires the tiles to exist on the SAME screen as the dropzone.
  const [parseStatus, setParseStatus] = useState<FileDropzoneStatus>(initial.parseStatus);
  const [parseError, setParseError] = useState<string | null>(null);
  // Plan S7 (D5): the server's upload limit, stated by the drop box and checked before a file is sent.
  const [uploadLimit, setUploadLimit] = useState<number | null>(null);
  useEffect(() => {
    let cancelled = false;
    void getUploadConfig().then((config) => {
      if (!cancelled && config) setUploadLimit(config.maxUploadBytes);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  // An earlier job of a file with this name, read once per parsed file from the job list. Best effort: nothing is shown if it cannot be read.
  const [previousRuns, setPreviousRuns] = useState<PreviousRuns | null>(null);
  const parsedFileName = preview && file ? file.name : null;
  useEffect(() => {
    setPreviousRuns(null);
    if (!parsedFileName) return;
    let cancelled = false;
    void (async () => {
      try {
        const jobs = await listJobs();
        if (!cancelled && Array.isArray(jobs)) setPreviousRuns(findPreviousRuns(jobs, parsedFileName));
      } catch {
        // The warning is a courtesy; without the list there is simply none.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [parsedFileName]);
  const [project, setProject] = useState(initial.project);
  // The picked project's work-item types as Azure DevOps draws them, so "What it will build" shows the same icons the review tree does
  // (owner finding, 2026-11-26). Read again when the project changes; a stale answer is dropped; a failed read keeps the built-in icons.
  const [typeIcons, setTypeIcons] = useState<Awaited<ReturnType<typeof getWorkItemTypes>> | null>(null);
  useEffect(() => {
    if (!project) {
      setTypeIcons(null);
      return;
    }
    let cancelled = false;
    getWorkItemTypes(project)
      .then((answer) => {
        if (!cancelled) setTypeIcons(answer);
      })
      .catch(() => {
        if (!cancelled) setTypeIcons(null);
      });
    return () => {
      cancelled = true;
    };
  }, [project]);
  // Whether this Azure DevOps has the Affects link type: without it the customer requirement links are off, with the reason. Null: not known.
  const [affects, setAffects] = useState<boolean | null>(null);
  useEffect(() => {
    if (!project) {
      setAffects(null);
      return;
    }
    const controller = new AbortController();
    void getAffectsLink(project, controller.signal).then((available) => {
      if (!controller.signal.aborted) setAffects(available);
    });
    return () => controller.abort();
  }, [project]);
  const [areaPath, setAreaPath] = useState(initial.areaPath);
  const [parentMode, setParentMode] = useState<ParentPlacementMode>('top_level');
  const [confirmedParent, setConfirmedParent] = useState<ExternalParentCandidate | null>(null);
  useEffect(() => {
    setConfirmedParent(null);
  }, [project]);
  // A confirmed parent is checked again when the area path changes (owner, 2026-12-14): kept when it is still a valid parent there
  // (refreshed, so its area-path note is right), cleared with a reason when it is not. The readings are not touched: a destination change
  // keeps them.
  const [parentNotice, setParentNotice] = useState<string | null>(null);
  const confirmedParentRef = useRef(confirmedParent);
  confirmedParentRef.current = confirmedParent;
  const parentAreaCheck = useRef(0);
  useEffect(() => {
    setParentNotice(null);
    const parent = confirmedParentRef.current;
    if (!parent || !project) return undefined;
    const seq = ++parentAreaCheck.current;
    const controller = new AbortController();
    lookupParentWorkItems({ project, areaPath: areaPath || undefined, id: parent.id }, controller.signal).then(
      (res) => {
        if (seq !== parentAreaCheck.current || confirmedParentRef.current?.id !== parent.id) return;
        if (res.item && res.item.id === parent.id) {
          setConfirmedParent(res.item);
        } else {
          setConfirmedParent(null);
          setParentNotice(`#${parent.id} cannot be the parent in this area path${res.error ? ` (${res.error})` : ''}. Look up and lock a parent again, or choose top-level.`);
        }
      },
      () => undefined, // not reachable now: the server checks the parent again at Start
    );
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only an area path change re-checks; the parent is read from the ref
  }, [areaPath]);
  const [state, setState] = useState(initial.state);
  const [iterationPath, setIterationPath] = useState(initial.iterationPath);
  const [dedupScope, setDedupScope] = useState<'area_path' | 'project'>(initial.dedupScope);
  const [model, setModel] = useState(initial.model);
  // SSE (inactive unless the server enables it): the structure reading the job will take. 'off': the server does not read structure
  // (the legacy flow); 'expired': the reading timed out or no longer fits, and must be read again before Start.
  const [structure, setStructure] = useState<StructureState>({ status: 'off' });
  const [structureRun, setStructureRun] = useState(0);
  // Stops the structure reading in progress (the reading row's "Stop"); replaced by each new reading.
  const structureStopRef = useRef<() => void>(() => undefined);
  const structureSessionRef = useRef<string | null>(null);
  // A reading past its expiry cannot be taken by a job: shown as expired (Read again) the moment it lapses, not only after a refused Start.
  useEffect(() => {
    if (structure.status !== 'ready') return undefined;
    const left = structure.expiresAt * 1000 - Date.now();
    if (left <= 0) {
      setStructure({ status: 'expired' });
      return undefined;
    }
    // setTimeout fires at once beyond 2^31-1 ms: wait at most that long, then check again (the expiry re-reads the clock).
    const timer = setTimeout(
      () => setStructure((current) => (current.status === 'ready' && current.expiresAt * 1000 <= Date.now() ? { status: 'expired' } : { ...current })),
      Math.min(left, 2_147_000_000),
    );
    return () => clearTimeout(timer);
  }, [structure]);
  // Leaving with a finished reading: kept in the in-memory draft for the same file and model choice (never written to browser storage).
  const keepReading = (forFile: File, forModel: string, ready: Extract<StructureState, { status: 'ready' }>): void => {
    // A reading a submitted job has taken is no longer the wizard's (submit clears the ref): nothing to keep.
    if (structureSessionRef.current !== ready.sessionId) return;
    structureSessionRef.current = null;
    useNewJobDraftStore.getState().patch({
      reading: {
        file: forFile,
        model: forModel,
        sessionId: ready.sessionId,
        expiresAt: ready.expiresAt,
        readModel: ready.model,
        requirements: ready.requirements,
        sections: ready.sections,
        assets: ready.assets,
        outline: ready.outline,
      },
    });
  };
  const dropStructureSession = useCallback((): void => {
    const sessionId = structureSessionRef.current;
    structureSessionRef.current = null;
    if (sessionId) void cancelStructure(sessionId).catch(() => undefined); // best effort: it expires anyway
  }, []);
  // Set when the wizard unmounts (declared before the reading effect, so its cleanup runs first): leaving keeps a finished reading.
  const leavingRef = useRef(false);
  useEffect(() => () => {
    leavingRef.current = true;
  }, []);
  const readyStructureRef = useRef<Extract<StructureState, { status: 'ready' }> | null>(null);
  readyStructureRef.current = structure.status === 'ready' ? structure : null;
  // Unknown (the check failed) reads as "not known": the wizard behaves as before and the server decides at submit.
  const [deploymentEngine, setDeploymentEngine] = useState<StructureEngineStatus | null | 'loading'>('loading');
  const [areaEngine, setAreaEngine] = useState<StructureEngineStatus | null>(null);
  const [areaEngineFor, setAreaEngineFor] = useState<string | null>(null); // the area path areaEngine answers for
  useEffect(() => {
    const controller = new AbortController();
    Promise.resolve().then(() => getStructureStatus('', controller.signal)).then((status) => setDeploymentEngine(status ?? null), () => {
      if (!controller.signal.aborted) setDeploymentEngine(null);
    });
    return () => controller.abort();
  }, []);
  useEffect(() => {
    if (!areaPath) {
      setAreaEngine(null);
      setAreaEngineFor(null);
      return;
    }
    const controller = new AbortController();
    Promise.resolve().then(() => getStructureStatus(areaPath, controller.signal)).then(
      (status) => {
        setAreaEngine(status ?? null);
        setAreaEngineFor(areaPath);
      },
      () => {
        if (controller.signal.aborted) return;
        setAreaEngine(null);
        setAreaEngineFor(areaPath);
      },
    );
    return () => controller.abort();
  }, [areaPath]);
  // An SSE job takes the structure reading, not the legacy baseline tree the parse preview builds: what that tree leaves out is not what
  // the job will leave out (a tracker row the reading keeps was named "left out"), so it is not shown as such then.
  const effectiveEngine = areaEngine ?? (deploymentEngine === 'loading' ? null : deploymentEngine);
  // Which readings the destination needs (owner, 2026-12-14): the Semantic Structure Engine builds from the structure reading, the legacy
  // engine from the file's layout reading. The engine is settled when the deployment uses one engine everywhere, or once the chosen area
  // path's own answer is in (an activation scope). Until then the structure reading starts at upload (it is the long one) and nothing
  // waits on the layout. A destination change that keeps the engine changes no reading; one that crosses it asks only for the reading that
  // is now missing, says why, and keeps the other (a later change back takes it again). A check that failed (null) reads as before: both.
  const deploymentScoped = deploymentEngine !== 'loading' && deploymentEngine !== null && Boolean(deploymentEngine.scoped);
  const engineSettled = deploymentEngine !== 'loading' && (!deploymentScoped || (Boolean(areaPath) && areaEngineFor === areaPath));
  const needsLayout = engineSettled && !isSseEngine(effectiveEngine);
  // Plan S5: the job reads the file's sections and requirements itself, after Start (S3); setup never reads them, and Start never waits
  // for a reading. Only the legacy engine's layout reading still runs here (owner decision D2, labelled on the page).
  const needsStructure = false;
  // Asked once needed, then kept for this file whatever the destination does next (a reading is never thrown away by a destination change).
  const [readingsWanted, setReadingsWanted] = useState({ layout: false, structure: false });
  useEffect(() => {
    setReadingsWanted({ layout: false, structure: false });
  }, [file]);
  useEffect(() => {
    if (needsLayout) setReadingsWanted((wanted) => (wanted.layout ? wanted : { ...wanted, layout: true }));
    if (needsStructure) setReadingsWanted((wanted) => (wanted.structure ? wanted : { ...wanted, structure: true }));
  }, [needsLayout, needsStructure, file]);
  // One line when the destination's engine changes what this file needs read (owner, 2026-12-14: say why a reading starts).
  const [engineNote, setEngineNote] = useState<string | null>(null);
  const settledEngineRef = useRef<'sse' | 'legacy' | undefined>(undefined);
  useEffect(() => {
    settledEngineRef.current = undefined;
    setEngineNote(null);
  }, [file]);
  useEffect(() => {
    if (!engineSettled || effectiveEngine === null) return;
    const now = isSseEngine(effectiveEngine) ? 'sse' : 'legacy';
    const before = settledEngineRef.current;
    settledEngineRef.current = now;
    if (before === now || (before === undefined && (now === 'sse' || !deploymentScoped))) return;
    setEngineNote(
      now === 'legacy'
        ? 'This area path uses the legacy engine, which builds from the file\'s layout: the file is studied here before Start.'
        : 'This area path uses the Semantic Structure Engine: the job reads the sections and requirements itself after Start.',
    );
  }, [engineSettled, effectiveEngine, deploymentScoped]);
  // A new file or model makes a new reading and the old one is deleted. Leaving the wizard keeps a finished reading in the draft (its id
  // and counts), and coming back to the same file and model choice takes it back instead of reading again (F-SSE2), until it expires.
  useEffect(() => {
    if (!file || !readingsWanted.structure) return undefined;
    const kept = useNewJobDraftStore.getState().draft.reading;
    if (kept && structureRun === 0 && kept.file === file && kept.model === model && kept.expiresAt * 1000 > Date.now()) {
      useNewJobDraftStore.getState().patch({ reading: undefined });
      structureSessionRef.current = kept.sessionId;
      setStructure({
        status: 'ready',
        sessionId: kept.sessionId,
        expiresAt: kept.expiresAt,
        model: kept.readModel,
        requirements: kept.requirements,
        sections: kept.sections,
        assets: kept.assets as StructureAssets | undefined,
        outline: kept.outline as StructureOutline | undefined,
      });
      return () => {
        if (leavingRef.current && readyStructureRef.current) keepReading(file, model, readyStructureRef.current);
        else dropStructureSession();
      };
    }
    if (kept) {
      useNewJobDraftStore.getState().patch({ reading: undefined });
      if (kept.sessionId) void cancelStructure(kept.sessionId).catch(() => undefined); // another file or model: not reused
    }
    const controller = new AbortController();
    structureStopRef.current = () => {
      // The reviewer stopped it: the server stops reading too (the stream closes); nothing was kept.
      controller.abort();
      setStructure({ status: 'error', message: 'You stopped the reading.', stopped: true });
    };
    setStructure((current) => (current.status === 'off' && structureRun === 0 ? current : { status: 'loading' }));
    previewStructure(file, model || undefined, controller.signal, (progress) => {
      if (!controller.signal.aborted) setStructure({ status: 'loading', ...progress });
    })
      .then((reading) => {
        if (controller.signal.aborted) return;
        structureSessionRef.current = reading.readingSessionId;
        setStructure({
          status: 'ready',
          sessionId: reading.readingSessionId,
          expiresAt: reading.expiresAt,
          model: reading.model,
          requirements: reading.contract.requirements.length,
          sections: reading.contract.sections.length,
          assets: reading.assets,
          outline: reading.outline,
        });
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        const code = structureErrorCode(err);
        setStructure(
          code === 'structure_engine_disabled'
            ? { status: 'off' }
            : code === 'model_not_offered'
              ? { status: 'not_offered' }
              : code === 'reading_storage_not_authorized'
                ? { status: 'not_authorized' }
                : { status: 'error', message: errorReason(err, 'The structure could not be read.') },
        );
      });
    return () => {
      controller.abort();
      if (leavingRef.current && readyStructureRef.current) keepReading(file, model, readyStructureRef.current);
      else dropStructureSession();
    };
  }, [file, model, structureRun, dropStructureSession, readingsWanted.structure]);
  // Mirror the user's work into the draft store so it survives a visit to another page (cleared on submit, replace and logout).
  useEffect(() => {
    useNewJobDraftStore.getState().patch({ step, file, preview, parseStatus, mode, model, project, areaPath, state, iterationPath, dedupScope, fileNotes });
  }, [step, file, preview, parseStatus, mode, model, project, areaPath, state, iterationPath, dedupScope, fileNotes]);
  const [availableModels, setAvailableModels] = useState<string[]>([]);
  const [modelListing, setModelListing] = useState<ModelListing | null>(null);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelsError, setModelsError] = useState(false);
  // The overview comes with the preview (made from the parsed text and structure alone), so it is always the current file's: nothing to fetch.
  // The bulky profile stays out of what is submitted with the job.
  const documentOverview: DocumentOverview | null = preview?.overview
    ? {
        synopsis: preview.overview.synopsis,
        caveat: preview.overview.caveat,
        ...(preview.overview.lines ? { lines: preview.overview.lines } : {}),
        ...(preview.overview.structureHint ? { structureHint: preview.overview.structureHint } : {}),
        ...(preview.overview.spreadsheetSummary ? { spreadsheetSummary: preview.overview.spreadsheetSummary } : {}),
      }
    : null;
  // The optional AI summary: fetched in the background while step 3 is open, never waited on (Start is always available), and hidden when
  // there is none. 'pending' only while the request is in flight; any failure or timeout leaves nothing on screen.
  const [aiSummary, setAiSummary] = useState<{ status: 'idle' | 'pending' | 'ready' | 'none'; text?: string }>({ status: 'idle' });
  const summaryInput = preview?.overview?.profile?.summaryInput;
  // Bumped by "Write it again": a new value re-runs the effect below, which asks the model once more.
  const [summaryRun, setSummaryRun] = useState(0);
  useEffect(() => {
    // Plan S5: on request only ("Write a summary"); never sent once Start is pressed (the page leaves, which aborts it).
    if (!isFinalStep(step, mode) || mode !== 'survey' || !summaryInput || summaryRun === 0) {
      setAiSummary({ status: 'idle' });
      return undefined;
    }
    const controller = new AbortController();
    // Later than this it is not worth showing. The waiting note goes first: an abort resolves the request with null, and a cancelled request's
    // result is ignored below (it may be a stale one), so nothing else would clear it.
    const giveUp = window.setTimeout(() => {
      setAiSummary({ status: 'none' });
      controller.abort();
    }, AI_SUMMARY_WAIT_MS);
    setAiSummary({ status: 'pending' });
    // "Write it again" asks the model afresh; the first request may be answered from the server's summary cache.
    previewSummary({ summaryInput, model: model || undefined, ...(summaryRun > 1 ? { fresh: true } : {}) }, controller.signal).then((text) => {
      if (controller.signal.aborted) return;
      // The result is in: the give-up timer must not outlive it, or it later turns a summary that is already on screen into "none".
      window.clearTimeout(giveUp);
      setAiSummary(text ? { status: 'ready', text } : { status: 'none' });
    });
    return () => {
      window.clearTimeout(giveUp);
      controller.abort();
    };
  }, [step, mode, summaryInput, model, summaryRun]);
  // DESIGN.md §11.2.3.d -- server-computed, both modes shown side by side
  // (ModeCards) so both are fetched regardless of which is selected.
  // undefined while in flight/not-yet-fetched; ModeCards renders '--' for
  // that state rather than a locally-approximated number.
  const [baselineEstimate, setBaselineEstimate] = useState<EtaEstimate | undefined>(undefined);
  const [surveyEstimate, setSurveyEstimate] = useState<EtaEstimate | undefined>(undefined);
  const [costConfirmOpen, setCostConfirmOpen] = useState(false);
  // Request-sequence guard: a fast model-dropdown change can resolve out of
  // order (the older request finishing after the newer one) and paint a
  // stale number over a fresher one. Only the response matching the
  // request fired most recently is allowed to commit to state.
  const estimateRequestSeq = useRef(0);
  // Same stale-response guard, separate lineage: file re-selection races
  // are independent of the model-dropdown estimate refresh above.
  const previewRequestSeq = useRef(0);
  // Sync guard against double-submit -- a synchronous ref checked before
  // any await (state alone is too slow: clicks before the first re-render
  // read the stale `false` from closure).
  const isSubmittingRef = useRef(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  // "Has this browser completed login" -- the real ADO credential is
  // resolved server-side from the vault (keyed by the session cookie), so
  // the pickers below need no credential object threaded through at all,
  // only this boolean to decide picker-vs-free-text mode.
  const hasAdoSession = !!orgUrl;
  // What the picked project offers, read before anything runs (owner decision 2026-12-15): where the business impact goes, and the required
  // fields the app does not fill. Read again when the project changes; a stale answer is dropped; the choice is cleared with the project.
  const [targetProfile, setTargetProfile] = useState<TargetProfileState>({ status: 'idle' });
  const [businessImpactField, setBusinessImpactField] = useState('');
  useEffect(() => {
    setBusinessImpactField('');
    if (!hasAdoSession || !project) {
      setTargetProfile({ status: 'idle' });
      return;
    }
    const controller = new AbortController();
    setTargetProfile({ status: 'loading' });
    getTargetProfile(project, controller.signal)
      .then((profile) => {
        if (!controller.signal.aborted) setTargetProfile({ status: 'ready', profile });
      })
      .catch(() => {
        if (!controller.signal.aborted) setTargetProfile({ status: 'failed' });
      });
    return () => controller.abort();
  }, [project, hasAdoSession]);
  const impactOptions = targetProfile.status === 'ready' ? (targetProfile.profile?.businessImpact.options ?? []) : [];
  // Two fields: the reviewer picks one before Start (the server refuses a Start that does not say).
  const impactChoiceMissing = mode === 'survey' && impactOptions.length > 1 && !businessImpactField;

  useEffect(() => {
    // Both modes read the file with a model, so both offer the choice (one model for the reading and the job).
    if (availableModels.length > 0) return;
    // Best-effort: if this fails, the dropdown just stays empty and the job
    // submits with no model override (falls back to the orchestrator's
    // configured default), matching pre-model-selection behavior.
    setModelsLoading(true);
    setModelsError(false);
    listModels()
      .then((listing) => {
        setAvailableModels(listing.models);
        setModelListing(listing);
        // A model restored from the draft may have gone away while the user was elsewhere: fall back to Default rather than submit it.
        setModel((current) => (current && !listing.models.includes(current) ? '' : current));
      })
      .catch(() => {
        setAvailableModels([]);
        setModelListing(null);
        setModelsError(true);
      })
      .finally(() => setModelsLoading(false));
  }, [availableModels.length]);


  // A stale area path picked under a previous project must not be
  // submittable once the project changes -- the two are meant to stay
  // coherent (browsing project X's area paths then writing to project Y
  // would be silently wrong).
  // Only on a real change: a project restored from the draft must keep its restored area path.
  // The new project's own last area path is offered instead of an empty one (B6); never its mode (D1: the mode stays what is selected).
  const lastProject = useRef(project);
  useEffect(() => {
    if (lastProject.current === project) return;
    lastProject.current = project;
    setAreaPath(loadProjectChoices(userId, project)?.areaPath ?? '');
  }, [project, userId]);

  // DESIGN.md §11.2.3.d -- both mode cards show a real server-computed
  // range side by side, so both are fetched together whenever the document
  // (blockCount/figureCount) or the selected model changes. Deliberately
  // NOT keyed on `mode` -- switching which mode is selected doesn't change
  // either estimate's value, only which one is highlighted.
  useEffect(() => {
    if (!preview) return;
    const seq = ++estimateRequestSeq.current;
    Promise.all([
      getEstimate({ blockCount: preview.blockCount, figureCount: preview.figureCount, mode: 'baseline' }),
      getEstimate({ blockCount: preview.blockCount, figureCount: preview.figureCount, mode: 'survey', model: model || undefined, documentTokens: preview.documentTokens }),
    ])
      .then(([baseline, survey]) => {
        // A later request may have already superseded this one (fast
        // model-dropdown changes) -- never let a stale response commit
        // over a fresher one.
        if (seq !== estimateRequestSeq.current) return;
        setBaselineEstimate(baseline);
        setSurveyEstimate(survey);
      })
      .catch(() => {
        // Best-effort: on failure, keep whatever was previously shown (or
        // the '--' placeholder if nothing has resolved yet) -- never a
        // locally-approximated number (DESIGN.md §11.2.3.e: "show the
        // previous value, or show nothing").
      });
  }, [preview?.blockCount, preview?.figureCount, model]);

  // P5: whether a SURVEY job of this file would be served from the result cache. Asked once mode and model are known (preview runs on upload,
  // before either is chosen); best effort, and a stale answer for an earlier choice is dropped.
  const [cachedResult, setCachedResult] = useState(false);
  const fileHash = preview?.fileHash;
  useEffect(() => {
    setCachedResult(false);
    if (!fileHash || mode !== 'survey') return undefined;
    const controller = new AbortController();
    void getCachedResult({ fileHash, mode, model: model || undefined }, controller.signal).then((cached) => {
      if (!controller.signal.aborted) setCachedResult(cached);
    });
    return () => controller.abort();
  }, [fileHash, mode, model]);

  // How the file states its structure (the pre-study): the model reads the file's conventions, every answer is checked against the whole file, and the job
  // is built from exactly the rulebook shown. It runs for every file, in both modes (the items are still built by code): asked once per file as soon as the
  // file is parsed, and shown on step 3 (with no model connection it is skipped). Moving between steps keeps the answer (still in flight or not); a new
  // file, "Change document" or leaving the page drops it. It reads with the model chosen at that moment (BASELINE: the deployment's default; SURVEY: the
  // job's model). The model is not part of what triggers it: once read, the same file keeps its rules until the user reads it again, and the card says
  // when the job will use another model. Start waits for it: the tree is built by what it learned (owner decision, 2026-11-25).
  const [rules, setRules] = useState<{ status: RulesStatus; view: RulebookView | null; error: string | null; model?: string; startedAt?: string }>({ status: 'idle', view: null, error: null });
  // The structure engine for the deployment as a whole (no area path yet) and for the chosen area path (the server's rule at submit).
  const previewLeftOut = isSseEngine(effectiveEngine) ? undefined : preview?.leftOut;
  const rulesRequestSeq = useRef(0);
  const rulesAbort = useRef<AbortController | null>(null);
  // The file the study was asked for, so returning to step 3 does not ask again.
  const rulesAskedFor = useRef<File | null>(null);
  // Set by "Change document": the same file is asked again only once the user goes on from step 1, not while they may still replace it.
  const rulesHeld = useRef(false);
  const modelForRules = useRef<string | undefined>(undefined);
  modelForRules.current = mode === 'baseline' ? undefined : model || undefined;

  const learnRules = useCallback(async (forFile: File, relearn: boolean): Promise<void> => {
    rulesAbort.current?.abort();
    const controller = new AbortController();
    rulesAbort.current = controller;
    const seq = ++rulesRequestSeq.current;
    const usedModel = modelForRules.current;
    setRules({ status: 'loading', view: null, error: null, model: usedModel, startedAt: new Date().toISOString() });
    try {
      const view = await previewRules(forFile, usedModel, relearn, controller.signal);
      if (seq !== rulesRequestSeq.current) return;
      setRules(view ? { status: 'ready', view, error: null, model: usedModel } : { status: 'error', view: null, error: 'The server gave no answer.', model: usedModel });
    } catch (err) {
      if (seq !== rulesRequestSeq.current || controller.signal.aborted) return;
      setRules({ status: 'error', view: null, error: errorReason(err, 'The model did not finish reading the file.'), model: usedModel });
    }
  }, []);

  const resetRules = useCallback((): void => {
    rulesRequestSeq.current += 1; // whatever is still in flight is no longer wanted
    rulesAbort.current?.abort();
    rulesAskedFor.current = null;
    setRules({ status: 'idle', view: null, error: null });
  }, []);

  // A different file (or none) starts from nothing; the cleanup also drops a request still in flight when the page is left.
  const hasPreview = preview !== null;
  useEffect(() => {
    rulesHeld.current = false;
    resetRules();
    return resetRules;
  }, [file, fileHash, hasPreview, resetRules]);

  // Asked as soon as the file is parsed. Order matters: this effect must stay declared after the reset above. Both run when `hasPreview`/`fileHash`
  // flip in the same render, and the reset aborts whatever is in flight, so asking first would be cancelled at once (which is also why it is not
  // started in handleFileSelected). `step` is a dependency only for "Change document" (held until the user leaves step 1).
  useEffect(() => {
    if (!file || !hasPreview || rulesAskedFor.current === file) return;
    if (rulesHeld.current && step === 1) return;
    // Wait until the engine is known: SSE everywhere never runs the legacy file pre-study (its rules drive only the legacy
    // builders). With an activation scope the area path decides later, and the server leaves the rulebook out of an SSE job.
    if (deploymentEngine === 'loading') return;
    if (!readingsWanted.layout) {
      // Not needed by the destination's engine (yet): nothing is asked, and nothing waits on it.
      setRules((current) => (current.status === 'idle' ? { status: 'cancelled', view: null, error: null } : current));
      return;
    }
    rulesHeld.current = false;
    rulesAskedFor.current = file;
    void learnRules(file, false);
  }, [step, file, fileHash, hasPreview, learnRules, deploymentEngine, readingsWanted.layout]);

  // The customer-code pass of the study (owner decision 2026-12-17): by code, no model, for every engine, asked once per file as soon as it is parsed.
  // `codeRule` is the user's choice (the column and its shape, on or off); it starts from the proposal and is sent with the job.
  const [codeStudy, setCodeStudy] = useState<{ status: 'idle' | 'loading' | 'ready' | 'error'; study: CustomerCodeStudy | null }>({ status: 'idle', study: null });
  const [codeRule, setCodeRule] = useState<CustomerCodeRule | null>(null);
  const [codePanelOpen, setCodePanelOpen] = useState(false);
  useEffect(() => {
    setCodeRule(null);
    setCodePanelOpen(false);
    if (!file || !hasPreview) {
      setCodeStudy({ status: 'idle', study: null });
      return undefined;
    }
    const controller = new AbortController();
    setCodeStudy({ status: 'loading', study: null });
    previewCustomerCode(file, controller.signal)
      .then((study) => {
        if (controller.signal.aborted) return;
        setCodeStudy({ status: 'ready', study });
        setCodeRule(initialRule(study));
      })
      .catch(() => {
        if (!controller.signal.aborted) setCodeStudy({ status: 'error', study: null });
      });
    return () => controller.abort();
  }, [file, fileHash, hasPreview]);
  // The box: off keeps the choice (and sends "no links"); on with nothing chosen yet opens the panel from the best column.
  const toggleCodeLinks = (enabled: boolean): void => {
    if (!codeStudy.study) return;
    if (codeRule) {
      setCodeRule({ ...codeRule, enabled });
      return;
    }
    const best = bestChoosable(codeStudy.study);
    if (enabled && best) {
      setCodeRule(ruleFor(best));
      setCodePanelOpen(true);
    }
  };
  // With no Affects link type nothing is linked, whatever the box held.
  const codeRuleToSend = ruleToSend(codeStudy.study, affects === false && codeRule ? { ...codeRule, enabled: false } : codeRule);
  const codeFigures = codeStudy.study && affects !== false ? rowFigures(codeStudy.study, codeRule) : null;
  const codeBusy = codeStudy.status === 'loading';

  async function handleSaveRulesEdit(edited: Record<string, unknown>): Promise<string | null> {
    if (!file) return 'There is no file.';
    try {
      // Checked with the model the rules were read with, which the card names.
      const view = await editRules(file, edited, rules.model);
      rulesRequestSeq.current += 1; // an older answer still coming back must not replace the edit
      setRules((current) => ({ status: 'ready', view, error: null, model: current.model }));
      return null;
    } catch (err) {
      return errorReason(err);
    }
  }
  // Start waits for the reading; 'idle' there is the moment before it is asked (the effect above runs after the first paint). A failed reading
  // also holds Start (studyFailed, below): the study is required.
  const rulesBusy = needsLayout && (rules.status === 'loading' || rules.status === 'idle');
  // The model the reading used against the one the job will use (BASELINE: the default). A later model pick does not read again by itself.
  const defaultModelName = 'the default model';
  const rulesModelHint =
    rules.status === 'ready' && rules.view && !rules.view.skipped && rules.view.source !== 'user' && rules.model !== modelForRules.current
      ? { readWith: rules.model ?? defaultModelName, jobUses: modelForRules.current ?? defaultModelName }
      : null;

  // What was read from a studied document (the verdict, the decisions, the outline), and the user's undos: each proposal applies unless undone
  // (owner rule R4, 2026-11-26). Decisions start from what the stored rulebook holds; they are saved with it when the job starts, so the job
  // applies exactly what was decided.
  const reading = needsLayout && rules.status === 'ready' ? (rules.view?.details?.reading ?? null) : null;
  const [decisions, setDecisions] = useState<Record<string, ProposalDecision | undefined>>({});
  useEffect(() => {
    setDecisions(Object.fromEntries((reading?.decisions ?? []).map((d) => [d.headingId, d.decision ?? undefined])));
  }, [reading]);
  const [aboutOpen, setAboutOpen] = useState(false);
  // The study needs a model, in both modes (owner decision, 2026-11-25): with no model connection Start is blocked, with the reason.
  const noModel = needsLayout && rules.status === 'ready' && Boolean(rules.view?.skipped);
  // The study is required (owner decision, 2026-11-25): a failed one holds Start until it is asked again and succeeds.
  const studyFailed = needsLayout && rules.status === 'error';

  // Reading and analyzing the document (the Study): the reading the job itself does before Analyze, done here while the user checks the page,
  // so the job reuses it (ingestion keeps it by user, text, rulebook and model) instead of reading again. It starts once the file's layout is
  // settled, because it reads the tables by the rulebook shown, and with the model the job will use (BASELINE: the default). A different file,
  // rulebook, mode or model reads again; leaving the page stops it. Start waits for it; a reading that fails frees Start (the job then says so).
  const [studyDependsOnMode, setStudyDependsOnMode] = useState(false);
  // The mode a study starts with (read when it starts, so a mode change alone never restarts it: see studyModeKey).
  const modeRef = useRef(mode);
  useEffect(() => {
    modeRef.current = mode; // declared before the study's effect, so a study started in the same render reads this mode
  }, [mode]);
  const [study, setStudy] = useState<{ status: StudyStatus; done: number; total: number; view: DocumentStudy | null; error: string | null; startedAt?: string; queued?: boolean }>({
    status: 'waiting',
    done: 0,
    total: 0,
    view: null,
    error: null,
  });
  const studyModel = model || undefined;
  // The legacy engine's study reads tables by the rulebook; the SSE job leaves the rulebook out, so its study does not wait for one.
  const studyRulebookId = needsLayout ? rules.view?.id || undefined : undefined;
  // "Try again" after a failed study (a rate limit, a dropped connection) asks again for the same file, rulebook, mode and model.
  const [studyRun, setStudyRun] = useState(0);
  // The mode decides only whether a study runs at all (none for a Standard job without a model connection), not what it reads: switching
  // mode does not throw away a study in progress (owner finding 2026-12-13). Once the server answered "no study" for a mode, the mode
  // counts: the other mode may have one.
  const studyModeKey = studyDependsOnMode ? mode : '';
  // Plan S5: the document study runs inside the job (its Study phase), not here: setup sends no study request.
  const studyKey: string | null = SETUP_STUDIES && file && hasPreview && !rulesBusy ? [fileHash, studyModeKey, studyModel ?? '', studyRulebookId ?? '', studyRun].join('|') : null;
  useEffect(() => {
    if (!file || studyKey === null) {
      setStudy({ status: 'waiting', done: 0, total: 0, view: null, error: null });
      return undefined;
    }
    const controller = new AbortController();
    setStudy({ status: 'reading', done: 0, total: 0, view: null, error: null, startedAt: new Date().toISOString() });
    previewStudy(
      { file, mode: modeRef.current, model: studyModel, rulebookId: studyRulebookId },
      (done, total, waitingForModel) => {
        if (!controller.signal.aborted) setStudy((current) => ({ ...current, done, total, queued: waitingForModel === true }));
      },
      controller.signal,
    ).then(
      (result) => {
        if (controller.signal.aborted) return;
        if (result.kind === 'skipped') setStudyDependsOnMode(true);
        setStudy((current) =>
          result.kind === 'skipped'
            ? { status: 'skipped', done: 0, total: 0, view: null, error: null }
            : { status: 'ready', done: current.total, total: current.total, view: result.study, error: null },
        );
      },
      (err: unknown) => {
        if (controller.signal.aborted) return;
        setStudy({ status: 'error', done: 0, total: 0, view: null, error: plainErrorMessage(err, 'The document could not be read.') });
      },
    );
    return () => controller.abort();
  }, [studyKey, file, studyModel, studyRulebookId]);
  const studyBusy = SETUP_STUDIES && (study.status === 'waiting' || study.status === 'reading');
  // A job the Semantic Structure Engine builds takes the reading made here, for this file and model: Start waits until it is ready (in
  // flight, failed, expired or refused, it is not). The server refuses such a job without a reading anyway (structure_reading_required).
  const sseJob = engineSettled && isSseEngine(effectiveEngine);
  const structureNotReady = needsStructure && sseJob && structure.status !== 'ready';

  // One list of the readings Start waits for (owner finding 2026-12-13: they reported in three places, and "step 2 of 2" had no step 1).
  // The layout reading runs only on the legacy engine; the structure reading only when the Semantic Structure Engine builds the job.
  const [readingStartedAt, setReadingStartedAt] = useState<string | undefined>(undefined);
  useEffect(() => {
    setReadingStartedAt(file && hasPreview ? new Date().toISOString() : undefined);
  }, [file, fileHash, hasPreview, model, structureRun, studyRun]);
  const readingSteps: ReadingStep[] = [];
  if (needsLayout && rules.status !== 'cancelled') {
    readingSteps.push({
      key: 'layout',
      label: "Reading the file's layout",
      state: rulesBusy ? 'working' : rules.status === 'error' ? 'failed' : 'done',
      detail: rules.status === 'error' ? (rules.error ?? undefined) : undefined,
      action: rules.status === 'error' && file ? { label: 'Try again', onClick: () => void learnRules(file, true) } : undefined,
      holdsStart: true,
    });
  }
  // The study's four states the reviewer can tell apart (owner finding 2026-12-14): waiting for the model (its first call is queued behind
  // another reading), reading, stopped (it ended before reading anything: the model never got to it in time), failed. Stopped and failed
  // never hold Start: the job reads without the study and says so.
  const studyStats = study.status === 'ready' ? study.view?.stats : undefined;
  const studyStopped = Boolean(studyStats && studyStats.windows_studied === 0 && (studyStats.stopped_by === 'deadline' || studyStats.stopped_by === 'queue'));
  const studyAgain = { label: 'Try again', onClick: () => setStudyRun((run) => run + 1) };
  if (SETUP_STUDIES) readingSteps.push({
    key: 'study',
    label: 'Studying the document',
    state:
      study.status === 'reading'
        ? study.queued
          ? 'waiting'
          : 'working'
        : study.status === 'error'
          ? 'failed'
          : study.status === 'waiting'
            ? 'waiting'
            : studyStopped
              ? 'stopped'
              : 'done',
    detail:
      study.status === 'reading'
        ? study.queued
          ? 'waiting for the model: another reading goes first'
          : study.total > 0
            ? `part ${Math.min(study.done + 1, study.total)} of ${study.total}`
            : undefined
        : study.status === 'error'
          ? `${study.error ?? 'The document could not be studied.'} The job can start without it.`
          : studyStopped
            ? 'Stopped: the model was busy and did not get to it in time. The job can start without it.'
            : study.status === 'ready' || study.status === 'skipped'
              ? 'its terms and conventions'
              : undefined,
    action: study.status === 'error' || studyStopped ? studyAgain : undefined,
    ...(study.status === 'reading' && !study.queued && study.total > 0 ? { parts: { done: study.done, total: study.total } } : {}),
    // A failed or stopped study does not hold Start: the job reads without it and says so in its warnings.
    holdsStart: study.status !== 'error' && !studyStopped,
  });
  if (needsStructure && (sseJob || structure.status !== 'off')) {
    const readAgain = { label: 'Read again', onClick: () => setStructureRun((run) => run + 1) };
    const outline = structure.status === 'ready' ? structure.outline : undefined;
    readingSteps.push({
      key: 'structure',
      label: 'Finding sections and requirements',
      state:
        structure.status === 'ready' ? 'done' : structure.status === 'loading' ? 'working' : structure.status === 'off' ? 'waiting' : 'failed',
      detail:
        structure.status === 'ready'
          ? outline
            ? `${plural(outline.requirements, 'requirement')} under ${plural(outline.epics, 'Epic')} and ${plural(outline.features, 'Feature')}`
            : `${plural(structure.requirements, 'requirement')} in ${plural(structure.sections, 'section')}`
          : structure.status === 'loading'
            ? structure.total
              ? [
                  `part ${Math.min((structure.done ?? 0) + 1, structure.total)} of ${structure.total}`,
                  // The work done so far, in the file's own terms (NN/g: running feedback on the amount of work done).
                  structure.requirementsFound || structure.sectionsFound
                    ? `${plural(structure.sectionsFound ?? 0, 'section')} and ${plural(structure.requirementsFound ?? 0, 'requirement')} found so far`
                    : null,
                ]
                  .filter(Boolean)
                  .join(' · ')
              : undefined
          : structure.status === 'error'
            ? structureFailure(structure.message)
            : structure.status === 'expired'
              ? 'The reading expired or no longer fits this file and model.'
              : structure.status === 'not_offered'
                ? 'This model is not available to you. Choose another model.'
                : structure.status === 'not_authorized'
                  ? 'The reading cannot be kept on this deployment (reading storage is not authorised). Ask an administrator.'
                  : undefined,
      action:
        structure.status === 'error' || structure.status === 'expired' || structure.status === 'not_authorized'
          ? readAgain
          : structure.status === 'loading'
            ? { label: 'Stop', onClick: () => structureStopRef.current() }
            : undefined,
      ...(structure.status === 'loading' && structure.total ? { parts: { done: structure.done ?? 0, total: structure.total } } : {}),
      ...(structure.status === 'loading' && structure.secondsLeft !== undefined ? { secondsLeft: structure.secondsLeft } : {}),
      ...(structure.status === 'error' && structure.stopped ? { stoppedByUser: true } : {}),
      holdsStart: sseJob,
    });
  }
  const readingSummary =
    structure.status === 'ready'
      ? `File read: ${structure.outline ? `${plural(structure.outline.requirements, 'requirement')} under ${plural(structure.outline.epics, 'Epic')} and ${plural(structure.outline.features, 'Feature')}` : `${plural(structure.requirements, 'requirement')} in ${plural(structure.sections, 'section')}`}.`
      : 'File read.';
  const readingProgress = (
    <div className="flex flex-col gap-2">
      {/* Plan S5 / D2: the legacy engine (rollback only) still reads the file's layout here, and Start waits for it. Said as an exception. */}
      {needsLayout && (
        <p className="text-xs text-ink-2" data-testid="legacy-engine-note">
          This area path uses the legacy engine: the file is studied here first, and Start waits for it.
        </p>
      )}
      {engineNote && (
        <p className="text-xs text-ink-2" data-testid="engine-change-note" role="status">
          {engineNote}
        </p>
      )}
      <ReadingProgress
        steps={readingSteps}
        startedAt={readingStartedAt}
        summary={readingSummary}
        note={structure.status === 'ready' ? assetsLine(structure.assets) || undefined : undefined}
      />
    </div>
  );
  const waitsLine = startWaitsLine(readingSteps);

  async function handleFileSelected(selected: File): Promise<void> {
    const seq = ++previewRequestSeq.current;
    setFile(selected);
    setIntakeKey(newIntakeKey());
    setPreview(null);
    setParseStatus('parsing');
    setParseError(null);
    try {
      const result = await previewJob(selected);
      // A later file selection may have already superseded this one (a
      // fast re-select before this request resolves) -- never let a stale
      // response commit over a fresher one.
      if (seq !== previewRequestSeq.current) return;
      setPreview(result);
      setParseStatus('parsed');
    } catch (err) {
      // Regression: an upload failure here previously had NO feedback at
      // all -- the promise just rejected silently (no try/catch, no
      // console-visible UI signal), leaving the user stuck on step 1 with
      // no indication anything went wrong. Any transient backend hiccup
      // (a redeploy mid-request, a network blip) looked identical to the
      // app refusing to accept the file. Now also a real dropzone state
      // (FileDropzone's own `error` variant), not just an easy-to-miss toast.
      if (seq !== previewRequestSeq.current) return;
      const detail = errorReason(err, '');
      const message = detail ? `Failed to parse the uploaded file: ${detail}` : 'Failed to parse the uploaded file. Please try again.';
      setParseStatus('error');
      setParseError(message);
      showErrorToast(message, err);
    }
  }

  function handleReplace(): void {
    setFile(null);
    setPreview(null);
    setParseStatus('idle');
    setParseError(null);
  }

  // Start on the final step. A run forecast above the deployment's threshold asks first (the server decides: COST_CONFIRM_TOKENS), so a very large file
  // is a deliberate choice; everything else starts at once as before.
  function requestStart(): void {
    if (forecast?.requiresConfirmation) setCostConfirmOpen(true);
    else void handleSubmit();
  }

  async function handleSubmit(): Promise<void> {
    if (!file || isSubmittingRef.current) return;
    isSubmittingRef.current = true;
    setIsSubmitting(true);
    try {
      // The decisions made on this page are stored with the rulebook first, so the job is built from exactly what the user decided.
      // Only the legacy engine builds from the rulebook; an SSE job is given none (the server would leave it out).
      let rulebookId = needsLayout && rules.view?.id ? rules.view.id : undefined;
      const pairs = decisionPairs(decisions);
      const stored = decisionPairs(Object.fromEntries((reading?.decisions ?? []).map((d) => [d.headingId, d.decision ?? undefined])));
      if (reading && rules.view && JSON.stringify(pairs) !== JSON.stringify(stored)) {
        const edited = structuredClone(rules.view.rulebook) as { document?: Record<string, unknown> | null };
        if (edited.document) edited.document = { ...edited.document, decisions: pairs };
        const view = await editRules(file, edited, rules.model);
        rulebookId = view.id || undefined;
      }
      const parentWorkItemId = hasAdoSession && parentMode === 'attach' && confirmedParent ? confirmedParent.id : undefined;
      const { jobId } = await submitJob({
        file,
        areaPath,
        adoProject: project || undefined,
        ...(parentWorkItemId !== undefined ? { parentWorkItemId } : {}),
        ...(mode === 'survey' && impactOptions.length > 1 && businessImpactField ? { businessImpactField } : {}),
        mode,
        state: state || undefined,
        iterationPath: iterationPath || undefined,
        dedupScope: dedupScope === 'project' ? 'project' : undefined,
        ...(takesNotes && fileNotes.trim() ? { fileNotes: fileNotes.trim() } : {}),
        // Both modes: the reading and the job use the same model. "Default" sends none; the server then freezes the connection's model.
        model: model || undefined,
        // The rulebook shown in the card: the job is built from exactly it (only when the study learned something worth storing).
        rulebookId,
        // The customer code the study proposed and the user confirmed or switched off, for every engine.
        ...(codeRuleToSend ? { customerCode: codeRuleToSend } : {}),
        // The reading goes only into an SSE job; for an area path the legacy engine builds (rollback, outside the activation scope)
        // it is not sent, and leaving the wizard deletes it.
        ...(structure.status === 'ready' && sseJob ? { readingSessionId: structure.sessionId } : {}),
        intakeKey,
        // The AI summary goes with the job only if it was ready: the start button never waits for it.
        documentOverview: mode === 'survey' ? (documentOverview && aiSummary.status === 'ready' && aiSummary.text ? { ...documentOverview, aiSummary: aiSummary.text } : documentOverview) : undefined,
      });
      // Remembered for the next one; then the next visit starts from those choices, not from this draft.
      rememberJobChoices(userId, { mode, project, areaPath });
      if (structure.status === 'ready' && sseJob) structureSessionRef.current = null; // the job owns the reading now
      useNewJobDraftStore.getState().reset();
      navigate(`/jobs/${jobId}`);
    } catch (err) {
      const code = structureErrorCode(err);
      if (code === 'reading_expired' || code === 'reading_mismatch' || code === 'reading_claimed') {
        // Never a silently different structure: the reviewer reads the file again and starts from that reading.
        structureSessionRef.current = null;
        setStructure({ status: 'expired' });
        showErrorToast(
          code === 'reading_claimed' ? 'This structure reading was already submitted.' : 'The structure reading expired or no longer fits. Read the file again.',
          err,
        );
      } else if (code === 'reading_storage_not_authorized') {
        showErrorToast('The structure reading cannot be kept: reading storage is not authorised on this deployment. Ask an administrator.', err);
      } else if (code === 'structure_reading_required') {
        showErrorToast('This job is built from the structure reading. Wait for it to finish, or read the file again, then start.', err);
      } else if (code === 'outside_activation_scope') {
        showErrorToast('This area path is outside where the Semantic Structure Engine is turned on. Start again: the legacy engine builds it.', err);
      } else if (code === 'model_not_offered') {
        structureSessionRef.current = null;
        setStructure({ status: 'not_offered' });
        showErrorToast('This model is no longer available to you. Choose another model and read the file again.', err);
      } else {
        showErrorToast(errorReason(err, 'Failed to start the job. Please try again.'), err);
      }
      isSubmittingRef.current = false;
      setIsSubmitting(false);
    }
  }

  // Deliberately does NOT clear file/preview -- unlike handleReplace, going
  // Back to review/re-upload is not "start over": the already-parsed file
  // and its stat tiles should still be sitting there on step 1 exactly as
  // left, not force a re-upload just to tweak something and step back.
  function handleBack(): void {
    setStep(1);
  }

  // "Change document" keeps the parsed file like Back, but the reading of its conventions starts over: an answer still coming back is dropped.
  function handleChangeDocument(): void {
    resetRules();
    rulesHeld.current = true;
    setStep(1);
  }

  if (step === 1) {
    return (
      <div ref={stepRootRef} data-testid="wizard-step" className="flex flex-col gap-4">
        <PageHeader title={stepTitle} description="Upload a requirements document to get started" />
        <Stepper steps={steps} states={wizardStepStates(0, mode)} />
        {/* DESIGN.md §11.1 -- "a two-pane split that owns the viewport by
            construction" -- previously a single narrow column stretched
            across AppShell's full-viewport-height <main>, reading as a
            large dead void either side of it on a wide monitor. LEFT grows
            (dropzone, then the document map); RIGHT is the parse readout,
            same two-pane pattern step 2 already uses below. */}
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-[1.6fr_1fr]">
          <div className="flex min-w-0 flex-col gap-3">
            {/* Keyed on parse status, not on `file` -- handleFileSelected sets
                `file` BEFORE the parse resolves, so gating on `!file` hid the
                dropzone's own parsing/error states entirely: the user saw
                a Document card and '--' tiles with no sign anything was
                happening (or that it had failed). */}
            {parseStatus !== 'parsed' || !file ? (
              <FileDropzone
                onFileSelected={handleFileSelected}
                status={parseStatus}
                fileName={file?.name}
                errorMessage={parseError}
                maxBytes={uploadLimit}
              />
            ) : (
              <>
                <SectionCard
                  title="Document"
                  action={
                    <Button size="sm" variant="outline" onClick={handleReplace}>
                      Replace
                    </Button>
                  }
                >
                  <div className="flex items-center gap-3">
                    <FileTypeIcon extension={preview?.fileType ?? file.name.split('.').pop() ?? ''} tile className="h-12 w-12" />
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium">{file.name}</p>
                      <p className="font-mono text-meta text-ink-3">
                        {formatFileSize(file.size)}
                        {preview &&
                          (preview.blockCount === 0 && preview.tableCount > 0
                            ? ` · ${preview.tableCount} sheet${preview.tableCount === 1 ? '' : 's'}${preview.rowCount != null ? ` · ${preview.rowCount} row${preview.rowCount === 1 ? '' : 's'}` : ''}`
                            : ` · ${preview.sectionCount} section${preview.sectionCount === 1 ? '' : 's'}`)}
                      </p>
                    </div>
                  </div>
                </SectionCard>
                {/* The document map -- the honest answer to "what did it
                    read," one row per section, not just the 4 aggregate
                    totals in the right pane. Its own card (not nested under
                    "Document" above) -- matches the agreed mockup's split,
                    and gives a long map room to grow independently of the
                    file-identity row. */}
                {preview && preview.documentMap.length > 0 && (
                  <SectionCard
                    title={
                      <span className="flex items-center gap-2">
                        <AlignLeft className="h-4 w-4 flex-none text-ink-3" />
                        Document map
                        <span className="text-xs font-normal text-ink-3">what the parser found, in order</span>
                      </span>
                    }
                  >
                    <DocumentMapList sections={preview.documentMap} />
                  </SectionCard>
                )}
              </>
            )}
          </div>

          <div className="flex min-w-0 flex-col gap-3">
            {/* '--' placeholders (not 0) while parsing/erroring -- 0 would
                read as a real, confirmed answer ("zero figures found")
                rather than "not known yet". */}
            <div className="grid grid-cols-2 gap-2.5">
              {preview && preview.blockCount === 0 && preview.tableCount > 0 ? (
                <>
                  <StatTile
                    value={preview.tableCount}
                    label="Sheets"
                    icon={Table2}
                    hint="Worksheets or tables detected in the file."
                    interactive
                  />
                  <StatTile
                    value={preview.rowCount ?? '--'}
                    label="Data rows"
                    icon={LayoutGrid}
                    hint="Rows below the header row."
                    interactive
                  />
                  <StatTile
                    value={preview.columnCount ?? '--'}
                    label="Columns"
                    icon={AlignLeft}
                    hint="Columns detected in the sheet."
                    interactive
                  />
                  <StatTile
                    value={preview.figureCount}
                    label="Figures"
                    icon={Image}
                    hint="Embedded images the vision model will describe."
                    interactive
                  />
                </>
              ) : (
                <>
                  <StatTile
                    value={preview?.blockCount ?? '--'}
                    label="Text blocks"
                    icon={LayoutGrid}
                    hint="Paragraphs, list items and table rows."
                    interactive
                  />
                  <StatTile
                    value={preview?.sectionCount ?? '--'}
                    label="Sections"
                    icon={AlignLeft}
                    hint="Heading-level groups."
                    interactive
                  />
                  <StatTile
                    value={preview?.figureCount ?? '--'}
                    label="Figures"
                    icon={Image}
                    hint="Images the vision model will describe."
                    interactive
                  />
                  <StatTile
                    value={preview?.depth ?? '--'}
                    label="Heading levels"
                    icon={Layers}
                    hint="Deepest heading nesting found."
                    interactive
                  />
                </>
              )}
            </div>
            {/* Never renders empty -- with no file it states what will
                eventually fill this space, never a blank card. */}
            <SectionCard title="Worth knowing before you run it">
              <WorthKnowingCard preview={preview && { ...preview, leftOut: previewLeftOut }} parsing={parseStatus === 'parsing'} previousRuns={previousRuns} />
            </SectionCard>
            {file && (
              <div className="mt-auto flex flex-wrap items-center gap-3">
                <SafetyLine variant="wizard" />
                <Button onClick={() => setStep(2)} disabled={!preview} className="ml-auto">
                  {mode === 'baseline' ? 'Check and start' : 'Configure'}
                  <ArrowRight className="h-3.5 w-3.5" />
                </Button>
              </div>
            )}
          </div>
        </div>
      </div>
    );
  }

  // DESIGN.md §11.2.3.d -- the currently-selected mode's server-computed
  // estimate; the OTHER mode's is still fetched (see the effect above) so
  // ModeCards can show both side by side, but the footer only needs one.
  const selectedEstimate = mode === 'baseline' ? baselineEstimate : surveyEstimate;
  const estimateBasis = selectedEstimate && !cachedResult ? describeEstimateBasis(selectedEstimate) : null;
  const selectedEstimateLine = estimateLine(selectedEstimate, mode === 'survey' && cachedResult);

  // What a SURVEY run will spend in model tokens: not shown for a file served from the result cache, which spends none.
  const forecast = mode === 'survey' && !cachedResult ? surveyEstimate?.tokens : undefined;
  const forecastLine = tokenForecastLine(forecast);

  // SURVEY's step 3, or BASELINE's step 2 ("Check and start"): the page that shows what was read from the file and holds Start.
  const finalStep = isFinalStep(step, mode);
  // Start needs a destination. On BASELINE's single page it is chosen on the same page, so the bar says what Start is waiting for.
  const destinationMissing = !areaPath || (hasAdoSession && !project);
  // What was read from the file, shared by both final pages (SURVEY step 3, BASELINE step 2).
  const summaryBlock = mode === 'survey' ? <AiSummaryBlock aiSummary={aiSummary} onRewriteSummary={() => setSummaryRun((n) => n + 1)} /> : null;
  const studyPanel = rulesBusy ? (
    <>
      <FileStudyPanel status="studying" startedAt={rules.startedAt} decisions={decisions} onDecide={() => undefined} onOpenAbout={() => undefined} />
      {summaryBlock}
    </>
  ) : studyFailed ? (
    <>
      <FileStudyPanel
        status="failed"
        error={rules.error}
        decisions={decisions}
        onDecide={() => undefined}
        onOpenAbout={() => undefined}
        onRetry={() => file && void learnRules(file, true)}
      />
      {summaryBlock}
    </>
  ) : reading ? (
    <>
      {summaryBlock}
      <FileStudyPanel
        status="ready"
        reading={reading}
        decisions={decisions}
        onDecide={(headingId, decision) => setDecisions((current) => ({ ...current, [headingId]: decision }))}
        onOpenAbout={() => setAboutOpen(true)}
      />
      <AboutFilePanel
        open={aboutOpen}
        onOpenChange={setAboutOpen}
        reading={reading}
        codes={((rules.view?.rulebook as { document?: { grammar?: { requirement_codes?: string[] } } })?.document?.grammar?.requirement_codes) ?? []}
      />
    </>
  ) : null;
  const understanding = studyPanel ? (
    <>
      {/* The legacy study panel says itself that it studies or failed; the list joins it once that reading is done. */}
      {!rulesBusy && !studyFailed && readingProgress}
      {studyPanel}
    </>
  ) : (
    <FileReadingCard
      progress={readingProgress}
      overview={documentOverview ?? undefined}
      leftOut={previewLeftOut}
      aiSummary={mode === 'survey' ? aiSummary : { status: 'idle' }}
      onRewriteSummary={() => setSummaryRun((n) => n + 1)}
      rules={{
        status: rules.status,
        view: rules.view,
        error: rules.error,
        startedAt: rules.startedAt,
        modelLabel: rules.model || (modelListing?.recommended ? `Default (${modelListing.recommended})` : 'Default'),
        modelHint: rulesModelHint,
      }}
      study={study}
      onRelearn={() => file && void learnRules(file, true)}
      onSaveEdit={handleSaveRulesEdit}
    />
  );
  const parentUnconfirmed = hasAdoSession && parentMode === 'attach' && confirmedParent === null;
  // The one parent the job goes under: named the same in What it will build, the destination summary and the submitted job.
  const treeParent = hasAdoSession && parentMode === 'attach' && confirmedParent ? { id: confirmedParent.id, title: confirmedParent.title } : undefined;
  // The reading Start needs that failed: its own recovery action is offered beside Start as well.
  const failedReading = readingSteps.find((step) => step.holdsStart && step.state === 'failed');
  // Moves focus to the first control of a destination field (project, area path, parent), scrolled into view.
  const focusIn = (id: string): void => {
    // The field first (the parent ID, the area path), then a button: never the placement toggle ahead of the field it opens.
    const area = document.getElementById(id);
    const target = area?.querySelector<HTMLElement>('input:not([disabled])') ?? area?.querySelector<HTMLElement>('button:not([disabled]), [role="combobox"]');
    target?.scrollIntoView({ block: 'center' });
    target?.focus();
  };
  const focusStepAction = (key: string): void => {
    const target = document.querySelector<HTMLElement>(`[data-testid="reading-step-${key}"] button:not([disabled])`);
    target?.scrollIntoView({ block: 'center' });
    target?.focus();
  };
  const startBar = (
        // sticky: the list above can be long and a summary can appear or go away above it, and Start must not move out from under the pointer. Styled as the Write bar's dock (own border, shadow, z-10) so the content scrolling under it does not show through.
        // Below sm it is not sticky (owner finding 2026-12-14): at 375 px a docked bar covered the parent picker, its Lock action, Read again
        // and the end of the page; there it is the last thing in the page's flow instead, and every control above stays reachable.
        <div data-dock className="z-10 flex flex-wrap items-center gap-3 rounded-md border border-hairline-strong bg-surface px-3.5 py-2.5 shadow-dock sm:sticky sm:bottom-0">
          {/* One page in both modes: Back goes to the upload. */}
          <Button variant="outline" onClick={handleBack}>
            Back
          </Button>
          {/* One row (the approved mockup): Back, what Start is waiting for and the safety line, then Start. On a phone the text drops under the
              two buttons, so they share a row instead of Back standing alone. */}
          <div className="flex min-w-0 flex-1 flex-col gap-1 max-sm:order-last max-sm:basis-full">
          {/* Below lg the rail comes after this bar, so Start would be pressed without the destination in view: say it here. */}
          {areaPath && (
            <p className="min-w-0 break-words font-mono text-xs text-ink-2 lg:hidden">
              Lands in {formatDestinationPreview(project, areaPath, iterationPath, state)}
              {hasAdoSession && (
                <>
                  {' · '}
                  {confirmedParent
                    ? `under #${confirmedParent.id} ${confirmedParent.title}`
                    : parentMode === 'attach'
                      ? 'parent not locked'
                      : 'top-level Epic'}
                </>
              )}
            </p>
          )}
          {/* Each reason Start is not open, with the control that resolves it one press away (owner, 2026-12-14). */}
          {destinationMissing && (
            <p className="flex flex-wrap items-center gap-2 text-xs text-ink-2" data-testid="start-needs-destination">
              <span>{hasAdoSession && !project ? 'Choose a team project and an area path to start.' : 'Choose an area path to start.'}</span>
              <Button size="sm" variant="outline" className="max-md:min-h-11" onClick={() => focusIn(hasAdoSession && !project ? 'dest-project' : 'dest-area')}>
                {hasAdoSession && !project ? 'Choose the project' : 'Choose the area path'}
              </Button>
            </p>
          )}
          {parentUnconfirmed && (
            <p className="flex flex-wrap items-center gap-2 text-xs text-warning-ink" data-testid="start-needs-parent">
              <span>Look up and lock the parent work item by its ID, or switch to top-level placement.</span>
              <Button size="sm" variant="outline" className="max-md:min-h-11" onClick={() => focusIn('dest-parent')}>
                Choose the parent
              </Button>
            </p>
          )}
          {!destinationMissing && !engineSettled && deploymentEngine !== 'loading' && (
            <p className="text-xs text-ink-2" data-testid="start-checking-engine">
              Checking which engine this area path uses.
            </p>
          )}
          {codeBusy && !waitsLine && (
            <p className="text-xs text-ink-2" data-testid="start-checking-codes">
              Start waits for: checking the file for customer codes.
            </p>
          )}
          {/* Why Start waits, beside Start at every width (the card above holds the one status region and the timer). */}
          {waitsLine && (
            <p className="flex flex-wrap items-center gap-2 text-xs text-ink-2" data-testid="start-waits">
              <span>{waitsLine}</span>
              {/* One action per thing: this moves to the failed step's own recovery button, it does not repeat it. */}
              {failedReading?.action && (
                <Button size="sm" variant="outline" className="max-md:min-h-11" onClick={() => focusStepAction(failedReading.key)}>
                  Go to the failed reading
                </Button>
              )}
            </p>
          )}
          {noModel && (
            <p className="flex flex-wrap items-center gap-2 text-xs text-ink-2" data-testid="start-needs-model">
              <span>An AI model is needed to read the file, in both modes. Connect a model, then read the file again.</span>
              <Button size="sm" variant="outline" onClick={() => file && void learnRules(file, true)}>
                Read the file again
              </Button>
            </p>
          )}
          {impactChoiceMissing && (
            <p className="text-xs text-ink-2" data-testid="start-needs-impact-field">
              Choose where the business impact goes (Justification or Impact Assessment) under Where do the items land.
            </p>
          )}
          <SafetyLine variant="wizard" />
          </div>
          <Button
            onClick={requestStart}
            disabled={isSubmitting || rulesBusy || studyBusy || codeBusy || structureNotReady || destinationMissing || parentUnconfirmed || noModel || studyFailed || !engineSettled || impactChoiceMissing}
            className="ml-auto"
          >
            {isSubmitting ? <Spinner /> : <Activity className="h-3.5 w-3.5" />}
            {isSubmitting
              ? 'Starting…'
              : rulesBusy || studyBusy || (structureNotReady && (structure.status === 'loading' || structure.status === 'off'))
                ? 'Reading the file…'
                : codeBusy
                  ? 'Checking…'
                  : 'Start analysis'}
          </Button>
        </div>
  );

  return (
    <div ref={stepRootRef} data-testid="wizard-step" className="flex flex-col gap-4">
      <PageHeader
        title={stepTitle}
        description={finalStep ? 'Set where it writes to and check what was read from the file before it runs' : 'Review the parsed document and set where it writes to'}
      />
      <Stepper steps={steps} states={wizardStepStates(1, mode)} />
      <FileStrip file={file} preview={preview} onChangeDocument={handleChangeDocument} />
      {/* DESIGN.md §11.2.5. Left: the decision path, in the order an engineer decides (how to read it, where it lands, then
          the folded options). Right: a quiet summary rail that reads the choices back and holds the action, so the primary
          button is in view without scrolling past the mode cards. */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)]">
        <div className="flex min-w-0 flex-col gap-7">
          {/* The approved mockup's order: what was read from the file, how to read it, where it lands, then the folded options and Start.
              Headings sit on the page, not in cards. */}
          {finalStep && understanding}
          {finalStep && (
            <CustomerCodeSection
              status={codeStudy.status}
              study={codeStudy.study}
              rule={codeRule}
              affects={affects}
              onToggle={toggleCodeLinks}
              onChangeColumn={() => setCodePanelOpen(true)}
            />
          )}
          <section aria-labelledby="wizard-mode-heading" className="flex flex-col gap-2.5">
            <h2 id="wizard-mode-heading" className="text-title">
              How should it read the document?
            </h2>
          <ModeCards
            value={mode}
            onChange={setMode}
            lastUsed={initial.lastUsedMode}
            baselineEstimate={baselineEstimate}
            surveyEstimate={surveyEstimate}
            surveyCached={cachedResult}
            model={model}
            onModelChange={setModel}
            availableModels={availableModels}
            modelDetails={modelListing?.details}
            recommendedModel={modelListing?.recommended}
            modelsLoading={modelsLoading}
            modelsError={modelsError}
          />
          </section>
          <section aria-labelledby="wizard-destination-heading" className="flex flex-col gap-2.5">
            <h2 id="wizard-destination-heading" className="text-title">
              Where do the items land?
            </h2>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {hasAdoSession ? (
                <>
                  <div id="dest-project">
                    <ProjectPicker value={project} onChange={setProject} />
                  </div>
                  <div id="dest-area">
                    {project ? (
                      <AreaPathPicker value={areaPath} onChange={setAreaPath} project={project} />
                    ) : (
                      <TextField label="Area path" value={areaPath} disabled helperText="Select a team project first" fullWidth />
                    )}
                  </div>
                </>
              ) : (
                <div id="dest-area">
                  <TextField label="Area path" value={areaPath} onChange={(event) => setAreaPath(event.target.value)} fullWidth />
                </div>
              )}
            </div>
            {/* Plan S5: the initial state and the iteration are destination settings (moved from More options). */}
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              {/* Gated on `project`: these pickers fetch per project, and without one they would show the backend's default project's data. */}
              {hasAdoSession && project ? (
                <StatePicker
                  value={state}
                  onChange={setState}
                 
                  project={project}
                  labelExtra={
                    <InfoTip content="The workflow state each new item starts in, read from this project's own Epic, Feature and Requirement workflows, which vary by process template. Only states every type has are listed. Default starts each type in its own default state." />
                  }
                />
              ) : (
                <TextField
                  label="State (optional)"
                  labelExtra={
                    <InfoTip content="The workflow state each new item starts in, read from this project's own Epic, Feature and Requirement workflows, which vary by process template. Only states every type has are listed. Default starts each type in its own default state." />
                  }
                  value={state}
                  onChange={(event) => setState(event.target.value)}
                  disabled={hasAdoSession}
                  helperText={hasAdoSession ? 'Select a team project first' : undefined}
                  fullWidth
                />
              )}
              {hasAdoSession && project ? (
                <IterationPathPicker
                  value={iterationPath}
                  onChange={setIterationPath}
                  project={project}
                  labelExtra={
                    <InfoTip content="Every created item is assigned to this iteration. Leave it blank to use the project default if you plan to sort the backlog later." />
                  }
                />
              ) : (
                <TextField
                  label="Iteration path (optional)"
                  labelExtra={
                    <InfoTip content="Every created item is assigned to this iteration. Leave it blank to use the project default if you plan to sort the backlog later." />
                  }
                  value={iterationPath}
                  onChange={(event) => setIterationPath(event.target.value)}
                  disabled={hasAdoSession}
                  helperText={hasAdoSession ? 'Select a team project first' : undefined}
                  fullWidth
                />
              )}
            </div>
            {hasAdoSession && (
              <div id="dest-parent">
              <ParentWorkItemPicker
                project={project}
                areaPath={areaPath}
                fileName={file?.name}
                mode={parentMode}
                onModeChange={setParentMode}
                value={confirmedParent}
                onChange={setConfirmedParent}
              />
              </div>
            )}
            {parentNotice && (
              <p className="text-xs text-warning-ink" data-testid="parent-notice" role="status">
                {parentNotice}
              </p>
            )}
            <BusinessImpactFieldChoice
              state={targetProfile}
              showImpact={mode === 'survey'}
              value={businessImpactField}
              onChange={setBusinessImpactField}
            />
          </section>
          {takesNotes && (
            <TextArea
              label="Notes about this file (optional)"
              value={fileNotes}
              onChange={(e) => setFileNotes(e.target.value)}
              maxLength={1000}
              fullWidth
              helperText="Facts the file does not state, such as the customer, platform or project phase. The AI reads them as background and never copies values from them into a requirement."
            />
          )}
          {/* Folded, but never unknown: the summary line states what each folded choice currently is. */}
          <details className="rounded-md border border-hairline bg-surface">
            <summary className="flex cursor-pointer flex-wrap items-baseline gap-x-3 gap-y-1 px-4 py-3">
              <span className="text-sm font-semibold text-ink-1">More options</span>
              <span className="text-meta text-ink-3">
                Duplicates: {dedupScope === 'project' ? 'the whole project' : 'this area path and below'}
              </span>
            </summary>
            <div className="flex flex-col gap-3 border-t border-hairline p-4">
              <DedupScopeSelect value={dedupScope} onChange={setDedupScope} />
            </div>
          </details>
          {finalStep && startBar}
        </div>

        {/* Sticky only on a viewport tall enough to hold it, so a short window never pins its bottom out of reach. */}
        <aside
          aria-label="This run"
          className="flex min-w-0 flex-col gap-4 lg:self-start lg:[@media(min-height:640px)]:sticky lg:[@media(min-height:640px)]:top-4"
        >
          <SectionCard title="This run">
            <div className="flex flex-col gap-3">
              <RunFacts
                mode={mode}
                model={model}
                project={project}
                areaPath={areaPath}
                iterationPath={iterationPath}
                state={state}
                parentWorkItem={confirmedParent}
                parentMode={hasAdoSession ? parentMode : 'top_level'}
              />
              <PreviousRunLine previousRuns={previousRuns} />
              <div className="flex flex-col gap-2 border-t border-hairline pt-3">
                <div className="flex flex-wrap items-baseline gap-2.5">
                  <span className="text-metric font-semibold tabular-nums text-ink-1">{selectedEstimateLine?.value ?? '--'}</span>
                  <span className="text-xs text-ink-3">{selectedEstimateLine?.note ?? 'typically, once it starts'}</span>
                  {/* The basis is said here once; the mode card shows the range only. */}
                  {estimateBasis && <span className="basis-full text-meta text-ink-3">{estimateBasis}</span>}
                </div>
                {mode === 'survey' && selectedEstimate?.basis === 'blended' && selectedEstimate.nearSizeSampleCount === 0 && (
                  <p className="flex items-start gap-1.5 rounded-sm border border-info-border bg-info-soft px-2 py-1.5 text-xs text-info-ink">
                    <Info className="mt-0.5 h-3.5 w-3.5 flex-none" />
                    No finished With AI review run is near this document's size, so this estimate stretches the fit past what it has seen. Treat the range as rough.
                  </p>
                )}
                {mode === 'survey' && selectedEstimate?.basis === 'bootstrap' && (
                  <p className="flex items-start gap-1.5 rounded-sm border border-info-border bg-info-soft px-2 py-1.5 text-xs text-info-ink">
                    <Info className="mt-0.5 h-3.5 w-3.5 flex-none" />
                    No With AI review runs have finished here yet, so this is a starting estimate from the document's size. It becomes a measured range as With AI review jobs finish.
                  </p>
                )}
              </div>
              {forecastLine && (
                <div className="flex flex-wrap items-baseline gap-2.5 border-t border-hairline pt-3">
                  <span className="text-sm font-semibold tabular-nums text-ink-1">{forecastLine.value}</span>
                  <span className="text-xs text-ink-3">{forecastLine.note}</span>
                </div>
              )}
              {mode === 'survey' && (
                <div className="border-t border-hairline pt-3">
                  <KbReadinessStrip />
                </div>
              )}
            </div>
          </SectionCard>
          {areaEngine && (
            <p className="text-xs text-ink-2" data-testid="structure-engine">
              {isSseEngine(areaEngine)
                ? 'Structure engine: Semantic Structure Engine (SSE). A model reads the sections and requirements once; code builds the tree from that reading.'
                : areaEngine.reason === 'outside_scope'
                  ? 'Structure engine: legacy. This area path is outside the Semantic Structure Engine (SSE) activation scope.'
                  : 'Structure engine: legacy (emergency rollback selected by an administrator).'}
            </p>
          )}
          {finalStep && reading && (
            <BuildPreview reading={reading} decisions={decisions} typeCatalog={typeIcons?.catalog} categoryLabels={typeIcons?.labels} parent={treeParent} customerLinks={codeFigures} />
          )}
          {finalStep && !reading && (sseJob || (!engineSettled && needsStructure)) && (
            <ReadingBuildPreview
              parent={treeParent}
              outline={structure.status === 'ready' ? structure.outline : undefined}
              reading={structure.status === 'loading' || structure.status === 'off'}
              found={
                structure.status === 'loading' && (structure.sectionsFound || structure.requirementsFound)
                  ? { sections: structure.sectionsFound ?? 0, requirements: structure.requirementsFound ?? 0 }
                  : undefined
              }
              typeCatalog={typeIcons?.catalog}
              categoryLabels={typeIcons?.labels}
              customerLinks={codeFigures}
            />
          )}
        </aside>
      </div>
      {codeStudy.study && codeStudy.study.details.columns.length > 0 && (
        <CustomerCodePanel open={codePanelOpen} onOpenChange={setCodePanelOpen} study={codeStudy.study} rule={codeRule} onUse={setCodeRule} />
      )}
      {forecast && (
        <ConfirmDialog
          open={costConfirmOpen}
          onOpenChange={setCostConfirmOpen}
          title="Start a large With AI review run?"
          description={
            <>
              With {model || (modelListing?.recommended ? `your default model (${modelListing.recommended})` : 'your default model')}, this run is
              forecast to use roughly {formatTokenCount(forecast.inputTokens.low + forecast.outputTokens.low)} –{' '}
              {formatTokenCount(forecast.inputTokens.high + forecast.outputTokens.high)} model tokens (input and output),{' '}
              {forecast.costUsd ? `about ${formatUsdRange(forecast.costUsd)}` : 'no price is set for this model'}. It is a rough forecast made
              before the run, and your account is billed for what the run really uses.
              <span className="mt-2 block">Plus a short pre-study read of the file’s layout, not counted here.</span>
            </>
          }
          confirmLabel="Start the run"
          onConfirm={() => {
            setCostConfirmOpen(false);
            void handleSubmit();
          }}
          cancelVariant="outline"
        />
      )}
    </div>
  );
}
