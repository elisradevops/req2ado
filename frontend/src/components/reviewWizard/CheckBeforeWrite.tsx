import { TriangleAlert } from 'lucide-react';
import { cn } from '../../lib/cn';
import { warningRecordText, type WarningKindGroup } from '../../utils/warningKinds';
import { NoteText } from './NoteText';
import { TONE_CHIP } from './wizardVisuals';

// Content that may be missing from the items (owner, 2026-12-29): highlighted, with nothing to click, and it never holds the write.
export function CheckBeforeWrite({ groups }: { groups: ReadonlyArray<WarningKindGroup> }): React.ReactElement | null {
  if (groups.length === 0) return null;
  return (
    <section aria-label="Check before you write" className={cn('mx-5 mt-4 flex flex-none flex-col gap-1 rounded-md px-3 py-2.5 text-sm', TONE_CHIP.warning)}>
      <h3 className="flex items-center gap-1.5 font-semibold">
        <TriangleAlert className="h-4 w-4" aria-hidden="true" />
        Check before you write
      </h3>
      <ul className="flex flex-col gap-1">
        {groups.flatMap((group) =>
          group.records.map((record) => (
            <li key={`${group.kind}:${record.raw}`} className="wrap-anywhere">
              <NoteText text={warningRecordText(record)} />
            </li>
          )),
        )}
      </ul>
    </section>
  );
}
