import { useEffect, useState } from 'react';
import { getRubric, type KbConflict } from '../api/kb';
import { Alert } from '../ui/Alert';

// What each kind of conflict is, in the user's words.
const KIND: Record<KbConflict['kind'], string> = {
  category: 'Category',
  pinned: 'Your pinned category',
  removed: 'Your removed category',
  type_definition: 'Definition of',
  glossary: 'Term',
  obligation_form: 'How an obligation is stated',
  document: 'File',
};

// The entries of the user's own knowledge base that the organisation's overrides (owner decision 2026-12-15: the organisation's wins, and the
// user is told). Read from the user's rubric, which lists them when the organisation knowledge base is on; nothing is shown when there are
// none or they cannot be read (the job's own warning still says so). `refreshKey` changes after the user's knowledge base changes.
export function KbConflictsNotice({ refreshKey = 0 }: { refreshKey?: number }): React.ReactElement | null {
  const [conflicts, setConflicts] = useState<KbConflict[]>([]);

  useEffect(() => {
    let cancelled = false;
    getRubric()
      .then((rubric) => {
        if (!cancelled) setConflicts(rubric.conflicts ?? []);
      })
      .catch(() => {
        if (!cancelled) setConflicts([]);
      });
    return () => {
      cancelled = true;
    };
  }, [refreshKey]);

  if (conflicts.length === 0) return null;
  return (
    <Alert severity="warning" data-testid="kb-conflicts-notice">
      <p className="font-medium text-ink-1">
        {conflicts.length === 1
          ? "1 entry of your knowledge base conflicts with the organisation's"
          : `${conflicts.length} entries of your knowledge base conflict with the organisation's`}
      </p>
      <p className="mt-0.5">The organisation's version is used in every job. Change your own documents or rubric to end the conflict.</p>
      <ul aria-label="Conflicts with the organisation's knowledge base" className="mt-2 flex flex-col gap-1.5">
        {conflicts.map((conflict, index) => (
          <li key={`${conflict.kind}-${conflict.name}-${index}`}>
            <span className="font-medium text-ink-1">
              {KIND[conflict.kind] ?? conflict.kind} <bdi dir="auto">“{conflict.name}”</bdi>
            </span>
            {conflict.kind === 'document' ? (
              // The same file in both: only the organisation's copy is read.
              <span className="block text-ink-2">Also in the organisation's knowledge base: only its copy is used. Remove yours to end the conflict.</span>
            ) : (
              <>
                <span className="block text-ink-2">
                  Yours: <bdi dir="auto">{conflict.personal ?? (conflict.kind === 'removed' ? 'removed' : '—')}</bdi>
                </span>
                <span className="block text-ink-2">
                  Organisation: <bdi dir="auto">{conflict.organisation ?? '—'}</bdi>
                </span>
              </>
            )}
          </li>
        ))}
      </ul>
    </Alert>
  );
}
