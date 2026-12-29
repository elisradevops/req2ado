import { Info } from 'lucide-react';
import { NoteText } from './NoteText';
import { warningRecordText, type WarningKindGroup } from '../../utils/warningKinds';

// The items a note names, each opening its details. A long list stays short: the job page's warning rows list the rest.
const SHOWN_ITEMS = 12;
function NamedItems({
  ids,
  entries,
  onOpenDetails,
}: {
  ids: ReadonlyArray<string>;
  entries: ReadonlyMap<string, { localId: string; title: string }>;
  onOpenDetails: (localId: string) => void;
}): React.ReactElement | null {
  const named = ids.flatMap((id) => entries.get(id) ?? []);
  if (named.length === 0) return null;
  return (
    <ul className="flex flex-wrap gap-x-3 gap-y-1">
      {named.slice(0, SHOWN_ITEMS).map((item) => (
        <li key={item.localId} className="min-w-0">
          <button type="button" className="wrap-anywhere text-start text-action underline underline-offset-2" onClick={() => onOpenDetails(item.localId)}>
            <bdi>{item.title}</bdi>
          </button>
        </li>
      ))}
      {named.length > SHOWN_ITEMS && <li className="text-ink-3">and {named.length - SHOWN_ITEMS} more in the job's warnings</li>}
    </ul>
  );
}

// "For your information" (owner, 2026-12-28): what happened that needs no decision and blocks nothing. The words are each kind's own.
export function InfoPane({
  groups,
  coveredHeadings,
  entries,
  onOpenDetails,
}: {
  groups: ReadonlyArray<WarningKindGroup>;
  // Titles of the headings the write leaves out because everything under them already exists.
  coveredHeadings: ReadonlyArray<string>;
  entries: ReadonlyMap<string, { localId: string; title: string }>;
  onOpenDetails: (localId: string) => void;
}): React.ReactElement {
  return (
    <>
      <div className="flex flex-none items-start gap-3 px-5 pt-4 pb-3">
        <span className="grid h-10 w-10 flex-none place-items-center rounded-md border border-hairline bg-surface-alt">
          <Info className="h-5 w-5 text-ink-2" aria-hidden="true" />
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <h2 className="text-title text-ink-1">For your information</h2>
          <p className="max-w-[78ch] text-sm text-ink-2">Nothing here needs a decision or blocks writing.</p>
        </div>
      </div>
      <ul className="flex flex-col gap-2 px-5 pb-4">
        {coveredHeadings.length > 0 && (
          <li className="flex flex-col gap-1 rounded-md border border-hairline px-3 py-2.5 text-sm">
            <span className="font-semibold text-ink-1">
              {coveredHeadings.length === 1 ? '1 heading is not created' : `${coveredHeadings.length} headings are not created`}
            </span>
            <span className="text-ink-2">Everything under {coveredHeadings.length === 1 ? 'it' : 'them'} is already in Azure DevOps.</span>
            <span className="wrap-anywhere text-ink-2">
              {coveredHeadings.map((title, i) => (
                <span key={`${i}-${title}`}>
                  {i > 0 && ' · '}
                  <bdi>{title}</bdi>
                </span>
              ))}
            </span>
            <span className="text-meta text-ink-3">What you can do: choose Create as new for a requirement, and its heading is created too.</span>
          </li>
        )}
        {groups.map((group) => (
          <li key={group.kind} className="flex flex-col gap-1 rounded-md border border-hairline px-3 py-2.5 text-sm">
            <span className="font-semibold text-ink-1">{group.meta.title}</span>
            {group.records.map((record) => (
              <span key={record.raw} className="wrap-anywhere text-ink-2">
                <NoteText text={warningRecordText(record)} />
              </span>
            ))}
            <NamedItems ids={group.nodeIds} entries={entries} onOpenDetails={onOpenDetails} />
            <span className="text-meta text-ink-3">What you can do: {group.meta.todo}</span>
          </li>
        ))}
      </ul>
    </>
  );
}
