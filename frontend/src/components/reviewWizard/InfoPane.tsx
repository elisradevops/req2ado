import { Info } from 'lucide-react';
import { warningRecordText, type WarningKindGroup } from '../../utils/warningKinds';

// "For your information" (owner, 2026-12-28): what happened that needs no decision and blocks nothing. The words are each kind's own.
export function InfoPane({ groups }: { groups: ReadonlyArray<WarningKindGroup> }): React.ReactElement {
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
        {groups.map((group) => (
          <li key={group.kind} className="flex flex-col gap-1 rounded-md border border-hairline px-3 py-2.5 text-sm">
            <span className="font-semibold text-ink-1">{group.meta.title}</span>
            {group.records.map((record) => (
              <span key={record.raw} className="wrap-anywhere text-ink-2">
                {warningRecordText(record)}
              </span>
            ))}
            <span className="text-meta text-ink-3">What you can do: {group.meta.todo}</span>
          </li>
        ))}
      </ul>
    </>
  );
}
