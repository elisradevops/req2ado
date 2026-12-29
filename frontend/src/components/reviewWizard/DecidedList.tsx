import { useId } from 'react';
import { Pencil, Undo2 } from 'lucide-react';
import { cn } from '../../lib/cn';
import { Button } from '../../ui/Button';
import { Chip } from '../../ui/Chip';
import type { MeaningTone } from './wizardLabels';
import { TONE_CHIP } from './wizardVisuals';

// The rows a step has decided, each with its meaning chip (decision 4) and Undo. A row decided in an earlier step reads "Decided earlier"
// and is taken back where it was decided. A customer-link choice cannot return to "no choice" (the server only sets a choice), so it offers
// Change in place of Undo (owner, 2026-12-23).

export interface DecidedItem {
  id: string;
  title: string;
  label: string;
  tone: MeaningTone;
  earlier: boolean;
  onUndo?: () => void;
  onChange?: () => void;
}

export function DecidedList({ items, busy }: { items: DecidedItem[]; busy: boolean }): React.ReactElement | null {
  const headingId = useId();
  if (items.length === 0) return null;
  return (
    <section aria-labelledby={headingId} className="flex flex-col">
      <h4 id={headingId} className="px-5 pt-3 pb-1.5 text-meta font-semibold text-ink-3">
        Decided ({items.length})
      </h4>
      <ul>
        {items.map((item) => (
          <li key={item.id} className="flex flex-wrap items-center gap-3 border-t border-hairline px-5 py-2 text-sm">
            <span className="min-w-0 flex-[1_1_240px] break-words text-ink-2">
              {item.title}
            </span>
            <Chip className={cn('max-w-[340px] whitespace-normal break-words rounded-md text-left font-medium', TONE_CHIP[item.tone])}>
              {item.earlier ? `Decided earlier: ${item.label}` : item.label}
            </Chip>
            {!item.earlier && item.onUndo && (
              <Button size="sm" variant="ghost" aria-label={`Undo: ${item.title}`} disabled={busy} onClick={item.onUndo}>
                <Undo2 className="h-3.5 w-3.5" aria-hidden="true" />
                Undo
              </Button>
            )}
            {!item.earlier && item.onChange && (
              <Button size="sm" variant="ghost" aria-label={`Change: ${item.title}`} disabled={busy} onClick={item.onChange}>
                <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                Change
              </Button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
