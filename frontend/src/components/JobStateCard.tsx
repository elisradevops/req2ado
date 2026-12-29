import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, CircleSlash } from 'lucide-react';
import { Button } from '../ui/Button';
import { ProgressBar } from '../ui/ProgressBar';
import { ElapsedTimer } from './ElapsedTimer';
import { timeLeftWords } from './ReadingProgress';

// Plan S4: the state of a job that is not in review yet, read from the job row (so a reopened or refreshed page shows the same state) and
// the live structure progress. While the job runs, the page's phase rail and its detail panel show it (StructureReadingPanel during the
// reading); this card is shown only once the job stopped: what stopped it, what was kept, and what Retry repeats. Retry runs the same job
// again as a new attempt (POST /jobs/:id/retry), on the same or another model.

export interface StructureProgressView {
  done: number;
  total: number;
  sectionsFound?: number;
  requirementsFound?: number;
  secondsLeft?: number;
  fromHeading?: string;
  toHeading?: string;
  sectionTitles?: string[];
  readingTry?: number;
  retryReason?: string;
  charsRead?: number;
  charsTotal?: number;
  callSeconds?: number;
  overrun?: boolean;
}

/** Why a part is asked again, in words; ingestion sends a short code. */
function retryWords(code: string | undefined): string {
  if (code === 'end_not_found' || code === 'start_not_found') return 'the first answer did not match the file’s text';
  if (code === 'overlapping_spans') return 'the first answer used the same text twice';
  if (code === 'cut_off') return 'the first answer was cut short';
  return 'the first answer could not be used';
}

/** "4m 32s", "45s": how long the open call has run. */
const callTime = (seconds: number): string => (seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`);

export interface JobStateView {
  status: string;
  queued: boolean;
  /** The stage the job last reported (the event stream), when known. */
  stage?: string | null;
  /** The stage is known only from the job row (a reopened page, before the event stream replays the progress). */
  stageFromRow?: boolean;
  structure?: StructureProgressView | null;
  failure?: { failureClass?: string | null; failureMessage?: string | null; failedStage?: string | null } | null;
}

export interface JobStateCardProps {
  status: string;
  failure?: JobStateView['failure'];
  onRetry: (model?: string) => Promise<void>;
  /** The models the user may pick for a retry ("Choose another model"); loaded on request. */
  loadModels: () => Promise<string[]>;
}

const plural = (n: number, word: string): string => `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`;

const STRUCTURE_FAILURES = new Set(['structure_read_failed', 'structure_part_too_slow', 'structure_overlap_unresolved']);

/** The heading and the plain sentences for a stopped job. Exported for the Jobs list and the tests. */
export function describeJobState(props: JobStateView): {
  tone: 'working' | 'failed' | 'stopped';
  heading: string;
  lines: string[];
} {
  const { status, queued, stage, structure, failure } = props;
  if (status === 'failed') {
    const part = /part (\d+)/.exec(failure?.failureMessage ?? '')?.[1];
    if (failure?.failureClass && STRUCTURE_FAILURES.has(failure.failureClass)) {
      return {
        tone: 'failed',
        heading: part ? `Analysis stopped: could not read part ${part} of the file` : 'Analysis stopped: the sections and requirements could not be read',
        lines: [
          failure.failureMessage ?? 'The model could not read the file’s sections and requirements.',
          'Kept: the file. Not kept: the parts already read (a reading is all or nothing).',
          'Retry reads the sections and requirements again; the file is not uploaded again. No tree was built.',
        ],
      };
    }
    if (failure?.failureClass === 'destination_changed') {
      return {
        tone: 'failed',
        heading: 'Analysis stopped: the area path changed during the duplicate check',
        lines: [
          'The duplicate check had been made for the previous area path, so its results were not offered for review.',
          'Kept: the file and the new area path. Retry runs the analysis for the new area path. Nothing was written to Azure DevOps.',
        ],
      };
    }
    if (failure?.failureClass === 'start_failed') {
      return { tone: 'failed', heading: 'The job could not start', lines: [failure.failureMessage ?? 'Could not start the job.', 'Kept: the file. Retry starts it again.'] };
    }
    return {
      tone: 'failed',
      heading: 'Analysis failed',
      // The cause itself is in the run's failure card below (with the raw text); this says what was kept and what Retry does.
      lines: ['Kept: the file. Retry runs the analysis again on the same job.'],
    };
  }
  if (status === 'cancelled') {
    return { tone: 'stopped', heading: 'Analysis stopped', lines: ['The analysis was stopped before a tree was built. Kept: the file. Retry runs it again.'] };
  }
  if (status === 'pending') {
    return queued
      ? { tone: 'working', heading: 'Queued', lines: ['Waiting for its turn. You can leave; the job keeps its place.'] }
      : { tone: 'working', heading: 'Starting', lines: ['The job and its file are saved. It is being put in the queue.'] };
  }
  if (stage === 'structure') {
    if (!structure || structure.total === 0) {
      // One heading in both cases, so a reload never flips between two states (finding 2026-12-14): only the line says which.
      if (props.stageFromRow) return { tone: 'working', heading: 'Finding sections and requirements', lines: ['Loading how far the reading is.'] };
      return { tone: 'working', heading: 'Finding sections and requirements', lines: ['Starts when the model takes the first part.'] };
    }
    const found = [
      structure.sectionsFound !== undefined ? plural(structure.sectionsFound, 'section') : null,
      structure.requirementsFound !== undefined ? plural(structure.requirementsFound, 'requirement') : null,
    ].filter(Boolean);
    return {
      tone: 'working',
      heading: `Finding sections and requirements: part ${Math.min(structure.done + 1, structure.total)} of ${structure.total}`,
      lines: [
        ...(structure.fromHeading
          ? [structure.toHeading && structure.toHeading !== structure.fromHeading ? `Reading “${structure.fromHeading}” to “${structure.toHeading}”` : `Reading “${structure.fromHeading}”`]
          : []),
        ...((structure.readingTry ?? 1) > 1 ? [`Second try: ${retryWords(structure.retryReason)}.`] : []),
        ...(found.length ? [`${found.join(' · ')} in the parts read so far`] : []),
        ...(structure.sectionTitles?.length ? [`Latest sections: ${structure.sectionTitles.join(' · ')}`] : []),
      ],
    };
  }
  const label =
    stage === 'parse' ? 'Reading the file' : stage === 'dedup_check' ? 'Checking for duplicates' : stage ? 'Building the tree' : 'Analysing the file';
  return { tone: 'working', heading: label, lines: [] };
}

/**
 * The Sections phase in the page's detail panel while the job reads the file's structure: the same heading as the rail's phase, the part
 * being read, what was found so far, one bar for the parts, and the time left for this phase once measured (elapsed time until then).
 */
export function StructureReadingPanel({
  phaseLabel,
  structure,
  stageFromRow,
  startedAt,
}: {
  phaseLabel: string;
  structure: StructureProgressView | null;
  stageFromRow?: boolean;
  startedAt?: string | null;
}): React.ReactElement {
  const view = describeJobState({ status: 'running', queued: false, stage: 'structure', stageFromRow, structure });
  const measured = structure && structure.total > 0;
  // By text read where ingestion says how much: a file cut again into fewer or more parts never moves the bar back.
  const byText = measured && structure.charsTotal ? Math.round(((structure.done >= structure.total ? structure.charsTotal : (structure.charsRead ?? 0)) / structure.charsTotal) * 100) : null;
  const read = measured ? (byText ?? Math.round((Math.min(structure.done, structure.total) / structure.total) * 100)) : 0;
  return (
    <section aria-labelledby="structure-reading-heading" className="rounded-md border border-hairline bg-surface shadow-card" data-testid="structure-reading">
      <div className="flex flex-col gap-1 border-b border-hairline px-4 py-3">
        <h2 id="structure-reading-heading" className="text-title">{phaseLabel}</h2>
        {/* The part and the counts change as the model reads: announced without moving focus. */}
        <div role="status" className="flex flex-col gap-0.5">
          <p className="text-xs tabular-nums text-ink-2" data-testid="structure-reading-line">{view.heading}</p>
          {view.lines.map((line) => (
            <p key={line} className="text-xs tabular-nums text-ink-2">
              {line}
            </p>
          ))}
        </div>
      </div>
      <div className="flex flex-col gap-2 px-4 py-3">
        {measured && (
          <ProgressBar
            value={read}
            label={`${phaseLabel} progress`}
            valueText={byText === null ? `${phaseLabel}: ${structure.done} of ${structure.total} parts read` : `${phaseLabel}: ${byText}% of the text read`}
          />
        )}
        {/* Outside the status region: a clock announced every second would drown the counts. */}
        <p className="text-meta tabular-nums text-ink-2" data-testid="structure-reading-time">
          {measured && (structure.secondsLeft !== undefined || structure.overrun || structure.callSeconds !== undefined) ? (
            [
              byText !== null ? `${byText}% of the text read` : null,
              structure.callSeconds !== undefined ? `${callTime(structure.callSeconds)} on this part` : null,
              structure.overrun
                ? `${phaseLabel}: taking longer than estimated`
                : structure.secondsLeft !== undefined
                  ? `${phaseLabel}: ${timeLeftWords(structure.secondsLeft)} left`
                  : null,
            ]
              .filter(Boolean)
              .join(' · ')
          ) : startedAt ? (
            // The page knows when the job started, not when this phase did: said as such, never as the phase's own time.
            <>
              <ElapsedTimer startedAt={startedAt} /> since the job started
            </>
          ) : null}
        </p>
      </div>
    </section>
  );
}

/** A stopped job (failed or cancelled): what stopped it, what was kept, and Retry. Nothing while the job runs: the page's rail does. */
export function JobStateCard(props: JobStateCardProps): React.ReactElement | null {
  const { status, failure, onRetry, loadModels } = props;
  const headingRef = useRef<HTMLHeadingElement>(null);
  const previous = useRef(status);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [models, setModels] = useState<string[] | null>(null);
  const view = describeJobState({ status, queued: false, failure });

  // Focus moves to the state heading when the job stops while the page is open (not on a page that opens on a stopped job).
  useEffect(() => {
    if (previous.current !== status && (status === 'failed' || status === 'cancelled')) headingRef.current?.focus();
    previous.current = status;
  }, [status]);

  if (status !== 'failed' && status !== 'cancelled') return null;

  async function retry(model?: string): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await onRetry(model);
      setModels(null);
    } catch (err) {
      const data = (err as { response?: { data?: { message?: unknown } } } | null)?.response?.data;
      setError(typeof data?.message === 'string' ? data.message : 'Retry could not start. Try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      aria-labelledby="job-state-heading"
      data-testid="job-state"
      data-tone={view.tone}
      className="flex flex-col gap-2 rounded-md border border-hairline bg-surface p-4"
    >
      <h2 id="job-state-heading" ref={headingRef} tabIndex={-1} className="flex items-center gap-2 text-title outline-none" data-testid="job-state-heading">
        {view.tone === 'failed' && <AlertTriangle className="h-4 w-4 flex-none text-warning-ink" aria-hidden="true" />}
        {view.tone === 'stopped' && <CircleSlash className="h-4 w-4 flex-none text-ink-3" aria-hidden="true" />}
        <span>{view.heading}</span>
      </h2>
      <div role="status" className="flex flex-col gap-1">
        {view.lines.map((line) => (
          <p key={line} className="text-sm tabular-nums text-ink-2">
            {line}
          </p>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-2 pt-1">
        <Button onClick={() => void retry()} disabled={busy} className="max-md:w-full max-md:min-h-11">
          {failure?.failedStage === 'structure' ? 'Retry reading' : 'Retry'}
        </Button>
        <Button
          variant="outline"
          disabled={busy}
          className="max-md:w-full max-md:min-h-11"
          onClick={() => {
            void loadModels()
              .then(setModels)
              .catch(() => setError('The models could not be listed. Try again.'));
          }}
        >
          Choose another model
        </Button>
        <span className="text-xs text-ink-3">Nothing was written to Azure DevOps.</span>
      </div>
      {models && (
        <div role="group" aria-label="Retry with another model" className="flex flex-wrap gap-2">
          {models.map((model) => (
            <Button key={model} variant="outline" size="sm" disabled={busy} onClick={() => void retry(model)}>
              Retry with <span className="font-mono">{model}</span>
            </Button>
          ))}
        </div>
      )}
      {error && (
        <p role="alert" className="text-sm text-danger-ink">
          {error}
        </p>
      )}
    </section>
  );
}
