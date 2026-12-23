import { Button } from '../ui/Button';
import { ProgressBar } from '../ui/ProgressBar';
import { AnimatedNumber } from '../ui/AnimatedNumber';
import { kindGroupCount, retryableEnhancementBatches, type RetryablePass, type WarningKindGroup } from '../utils/warningKinds';

type RetryBatches = { pass: RetryablePass; localIds: string[] }[];

function notesOf(kindGroups: ReadonlyArray<WarningKindGroup>): WarningKindGroup[] {
  return kindGroups.filter((entry) => entry.group === 'info');
}

// The closed Run details strip's line (prototype: "What the run did · 3 notes for your information"); none when the run left no notes.
export function runNotesSummary(kindGroups: ReadonlyArray<WarningKindGroup>): string | undefined {
  const count = notesOf(kindGroups).length;
  return count > 0 ? `What the run did · ${count.toLocaleString()} ${count === 1 ? 'note' : 'notes'} for your information` : undefined;
}

// Decision 8: the "for your information" notes live in Run details, not in the review. Each says what happened; nothing to decide. The two
// enhancement notes keep "Retry enhancement" (owner, 2026-12-23) while the job is in review (a handler is given).
export function RunNotes({
  kindGroups,
  onRetryEnhancement,
  onCancelRetry,
  retryProgress = null,
}: {
  kindGroups: ReadonlyArray<WarningKindGroup>;
  onRetryEnhancement?: (kind: string, batches: RetryBatches) => void;
  onCancelRetry?: () => void;
  retryProgress?: { kind: string; done: number; total: number } | null;
}): React.ReactElement | null {
  const notes = notesOf(kindGroups);
  if (notes.length === 0) return null;
  return (
    <div className="flex flex-col gap-2.5 px-2" data-testid="run-notes">
      <span className="text-micro font-semibold uppercase tracking-wide text-ink-3">For your information · nothing to do</span>
      <ul aria-label="For your information" className="flex flex-col gap-2.5">
        {notes.map((entry) => {
          const { count, label } = kindGroupCount(entry);
          const batches = onRetryEnhancement ? retryableEnhancementBatches(entry) : [];
          const retrying = retryProgress?.kind === entry.kind ? retryProgress : null;
          return (
            <li key={entry.kind} className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1.5">
              <span className="flex min-w-0 flex-col">
                <span className="text-sm font-semibold text-ink-1">{entry.meta.title}</span>
                <span className="text-xs text-ink-2">
                  {entry.meta.short} <span className="tabular-nums text-ink-3">{`· ${count.toLocaleString()} ${label}`}</span>
                </span>
                {retrying && (
                  <span className="mt-1.5 flex items-center gap-2 text-xs text-ink-3">
                    <span className="w-20 flex-none">
                      <ProgressBar value={(retrying.done / retrying.total) * 100} label={`Retry progress: ${entry.meta.title}`} />
                    </span>
                    <span className="tabular-nums" role="status">
                      Retrying: <AnimatedNumber value={retrying.done} /> of {retrying.total.toLocaleString()}
                    </span>
                  </span>
                )}
              </span>
              {batches.length > 0 &&
                (retrying ? (
                  <Button size="sm" variant="ghost" onClick={onCancelRetry}>
                    Stop
                  </Button>
                ) : (
                  <Button size="sm" variant="outline" disabled={!!retryProgress} onClick={() => onRetryEnhancement?.(entry.kind, batches)}>
                    Retry enhancement
                  </Button>
                ))}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
