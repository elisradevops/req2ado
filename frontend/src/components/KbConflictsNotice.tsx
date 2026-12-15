import type { KbConflict } from '../api/kb';
import { Alert } from '../ui/Alert';
import { Button } from '../ui/Button';

// The entries of the user's own knowledge base that the organisation's overrides (owner decision 2026-12-15: the organisation's wins, and the
// user is told). One line and one action: the comparison itself lives in the rubric dialog, where the categories are (DESIGN.md §11.7;
// Carbon notification: one or two short sentences, one action, detail in a modal). Nothing is shown when nothing conflicts.
export function KbConflictsNotice({ conflicts, onReview }: { conflicts: KbConflict[]; onReview: () => void }): React.ReactElement | null {
  if (conflicts.length === 0) return null;
  const count = conflicts.length;
  return (
    <Alert severity="warning" data-testid="kb-conflicts-notice">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <p>
          <span className="font-medium text-ink-1">
            {count === 1 ? "1 of your entries is overridden by the organisation's knowledge base." : `${count} of your entries are overridden by the organisation's knowledge base.`}
          </span>{' '}
          Jobs use the organisation's.
        </p>
        <Button size="sm" variant="outline" onClick={onReview}>
          Review differences
        </Button>
      </div>
    </Alert>
  );
}
