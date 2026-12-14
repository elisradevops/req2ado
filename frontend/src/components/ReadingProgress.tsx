import { AlertTriangle, Check, Circle, CircleSlash } from 'lucide-react';
import { ElapsedTimer } from './ElapsedTimer';
import { Button } from '../ui/Button';
import { ProgressBar } from '../ui/ProgressBar';

// Owner finding 2026-12-13: the readings Start waits for each reported in a different place (the card, the rail, the Start bar), and the
// count said "step 2 of 2" with no step 1. One list here names every reading, with what it is doing now; the Start bar names what is left.
//
// Owner finding 2026-12-13 (later): four spinners at once, "part 1 of 2" unchanged for minutes, and a clock that only counted up. A reading
// takes minutes, so it is shown the way long waits should be (NN/g, "Progress Indicators Make a Slow System Less Insufferable": a looped
// animation only for 2 to 10 seconds; for longer, a percent-done indicator, the number of steps, the time remaining with extra time allowed,
// and a way to stop): one bar for all the readings, parts read, the time left once the model's speed is known, and what was found so far.

// 'stopped': ended before it read anything, for a reason that is not a fault (the model was busy, the reviewer stopped it); never holds Start.
export type ReadingStepState = 'waiting' | 'working' | 'done' | 'failed' | 'stopped';

export interface ReadingStep {
  key: string;
  label: string;
  state: ReadingStepState;
  /** One short line: the part being read, the result, or what went wrong. */
  detail?: string;
  /** A step's way out: "Stop" while it works, "Try again" / "Read again" once it failed. */
  action?: { label: string; onClick: () => void };
  /** Whether Start waits for this step (a failed document study does not hold Start; a failed structure reading does). */
  holdsStart: boolean;
  /** Parts read of the parts known, once the server says how many there are. */
  parts?: { done: number; total: number };
  /** How long the rest of this step should take at the model's measured speed (absent while nothing is measured). */
  secondsLeft?: number;
  /** A failed step the reviewer stopped (not a fault): the heading says it was stopped. It still holds Start when `holdsStart`. */
  stoppedByUser?: boolean;
}

const STATE_WORD: Record<ReadingStepState, string> = { waiting: 'Waiting', working: 'Working', done: 'Done', failed: 'Failed', stopped: 'Stopped' };

function StepIcon({ state }: { state: ReadingStepState }): React.ReactElement {
  // No spinner: a reading takes minutes, and the bar above says it moves. A working step is a filled dot.
  if (state === 'working') return <span className="mx-1 h-2 w-2 flex-none rounded-full bg-accent" aria-hidden="true" />;
  if (state === 'done') return <Check className="h-4 w-4 flex-none text-ok" aria-hidden="true" />;
  if (state === 'failed') return <AlertTriangle className="h-4 w-4 flex-none text-warning-ink" aria-hidden="true" />;
  if (state === 'stopped') return <CircleSlash className="h-4 w-4 flex-none text-ink-3" aria-hidden="true" />;
  return <Circle className="h-4 w-4 flex-none text-ink-3" aria-hidden="true" />;
}

const lowerFirst = (text: string): string => text.charAt(0).toLowerCase() + text.slice(1);

/** The list's heading. While readings run it counts them; once one Start needs has failed, or every reading has ended without all of
 *  them finishing, it says so (plan S0: a failed reading left the heading on "Reading the file", so the page looked still busy). */
export function readingHeading(steps: ReadingStep[]): { text: string; tone: 'reading' | 'failed' | 'stopped' } {
  const busy = steps.some((step) => step.state === 'working' || step.state === 'waiting');
  const ended = steps.filter((step) => step.state === 'done' || step.state === 'stopped').length;
  const completed = steps.filter((step) => step.state === 'done').length;
  const count = `${completed} of ${steps.length} done`;
  // A failure Start needs is final for Start even while another reading still runs; one Start does not need is named once all have ended.
  const failed = steps.find((step) => step.state === 'failed' && step.holdsStart) ?? (busy ? undefined : steps.find((step) => step.state === 'failed'));
  if (failed?.stoppedByUser) return { text: `Reading stopped: you stopped “${failed.label}” (${count})`, tone: 'stopped' };
  if (failed) return { text: `Reading failed: “${failed.label}” did not finish (${count})`, tone: 'failed' };
  const stopped = busy ? undefined : steps.find((step) => step.state === 'stopped');
  if (stopped) return { text: `Reading stopped: “${stopped.label}” ended early (${count})`, tone: 'stopped' };
  return { text: `Reading the file: ${ended} of ${steps.length} done`, tone: 'reading' };
}

/** The time left as people say it, with extra time allowed (a quarter more, then up to the next whole minute). */
export function timeLeftWords(seconds: number): string {
  const padded = seconds * 1.25;
  if (padded < 60) return 'less than a minute';
  const minutes = Math.ceil(padded / 60);
  return `about ${minutes} min`;
}

/** The time the readings Start waits for should still take: the longest known, since they run side by side or one after another on one
 *  server; absent while a working step's speed is not measured yet. */
function secondsLeftOf(steps: ReadingStep[]): number | undefined {
  const open = steps.filter((step) => step.holdsStart && (step.state === 'working' || step.state === 'waiting'));
  if (open.length === 0 || open.some((step) => step.secondsLeft === undefined && step.state === 'working')) return undefined;
  const known = open.map((step) => step.secondsLeft).filter((s): s is number => s !== undefined);
  return known.length > 0 ? Math.max(...known) : undefined;
}

/** How far all the readings are, 0 to 1: each step counts by its parts once known, as one part before. */
function fractionDone(steps: ReadingStep[]): number {
  let done = 0;
  let total = 0;
  for (const step of steps) {
    const finished = step.state === 'done' || step.state === 'stopped'; // a stopped reading is over: nothing more to wait for
    const parts = step.parts && step.parts.total > 0 ? step.parts : { done: finished ? 1 : 0, total: 1 };
    total += parts.total;
    done += finished ? parts.total : Math.min(parts.done, parts.total);
  }
  return total > 0 ? done / total : 0;
}

/** What Start waits for, in one sentence for the Start bar, or null when it waits for no reading. */
export function startWaitsLine(steps: ReadingStep[]): string | null {
  const open = steps.filter((step) => step.holdsStart && (step.state === 'waiting' || step.state === 'working'));
  const failed = steps.filter((step) => step.holdsStart && step.state === 'failed');
  if (failed.length > 0) return `Start needs ${lowerFirst(failed[0].label)}: try again above.`;
  if (open.length === 0) return null;
  const left = secondsLeftOf(steps);
  return left === undefined ? 'Start opens when the file is read.' : `Start opens when the file is read (${timeLeftWords(left)} left).`;
}

/**
 * The file's readings: one bar for all of them, then one row each: waiting, working (with the part being read and what was found so far),
 * done (with its result) or failed (with a way out). Once every reading is done, one line says what was read.
 */
export function ReadingProgress({
  steps,
  startedAt,
  summary,
  note,
}: {
  steps: ReadingStep[];
  startedAt?: string;
  summary: string;
  /** What the reading found that needs the reviewer (a figure in no item, a table read as the file states it). */
  note?: string;
}): React.ReactElement | null {
  const noteLine = note ? (
    <p className="text-xs text-ink-2" data-testid="reading-note">
      {note}
    </p>
  ) : null;
  if (steps.length === 0) return null;
  // Folded to one line only when every reading finished in full: a stopped one stays in view with its reason and Try again.
  if (steps.every((step) => step.state === 'done')) {
    return (
      <div className="flex flex-col gap-1">
        <p className="flex items-center gap-2 text-sm text-ink-1" data-testid="reading-done" role="status">
          <Check className="h-4 w-4 flex-none text-ok" aria-hidden="true" />
          <span>{summary}</span>
        </p>
        {noteLine}
      </div>
    );
  }
  const busy = steps.some((step) => step.state === 'working' || step.state === 'waiting');
  const percent = Math.round(fractionDone(steps) * 100);
  const left = secondsLeftOf(steps);
  const heading = readingHeading(steps);
  return (
    <section aria-label="Reading the file" className="flex flex-col gap-2" data-testid="reading-progress" data-tone={heading.tone}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        {/* The status region holds the count only: each row's text changes too often to be announced. */}
        <p className="flex items-center gap-2 text-sm font-semibold text-ink-1" role="status" data-testid="reading-heading">
          {heading.tone === 'failed' && <AlertTriangle className="h-4 w-4 flex-none text-warning-ink" aria-hidden="true" />}
          {heading.tone === 'stopped' && <CircleSlash className="h-4 w-4 flex-none text-ink-3" aria-hidden="true" />}
          <span>{heading.text}</span>
        </p>
        {/* Outside the status region: a clock announced every second would drown the message. */}
        {busy && (
          <span className="text-meta tabular-nums text-ink-2" data-testid="reading-time">
            {left !== undefined ? (
              `${timeLeftWords(left)} left`
            ) : startedAt ? (
              <>
                <ElapsedTimer startedAt={startedAt} /> so far
              </>
            ) : null}
          </span>
        )}
      </div>
      {busy && (
        <div data-testid="reading-bar">
          {/* The design system's bar: a determinate fill eased with --duration-progress (DESIGN.md §8). */}
          <ProgressBar value={percent} label="How much of the file is read" valueText={`${percent} percent of the file read`} />
        </div>
      )}
      <ol className="flex flex-col gap-1.5">
        {steps.map((step) => (
          <li key={step.key} className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm" data-testid={`reading-step-${step.key}`} data-state={step.state}>
            <StepIcon state={step.state} />
            <span className={step.state === 'waiting' ? 'text-ink-3' : 'text-ink-1'}>{step.label}</span>
            <span className="sr-only">: {step.state === 'failed' && step.stoppedByUser ? STATE_WORD.stopped : STATE_WORD[step.state]}</span>
            {step.detail && <span className="text-xs tabular-nums text-ink-2">{step.detail}</span>}
            {step.action && (
              <Button variant={step.state === 'working' ? 'ghost' : 'outline'} size="sm" onClick={step.action.onClick}>
                {step.action.label}
              </Button>
            )}
          </li>
        ))}
      </ol>
      {noteLine}
    </section>
  );
}
