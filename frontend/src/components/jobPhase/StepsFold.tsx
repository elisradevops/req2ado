import { useId, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { cn } from '../../lib/cn';

/**
 * The run's steps as one closed line (owner, 2026-12-17: in review the finished steps are not the task). Same chevron and mechanics as
 * `ui/Disclosure` (DESIGN.md §11.3.2b): opening fades the region in (opacity only, --motion-reveal), closing is instant. Unlike a Disclosure its
 * content stays in the page while closed, only hidden, because the review panel names a step tab with aria-labelledby and that tab must exist.
 */
export function StepsFold({ summary, children }: { summary: string; children: React.ReactNode }): React.ReactElement {
  const [open, setOpen] = useState(false);
  const [openedByUser, setOpenedByUser] = useState(false);
  const regionId = useId();
  return (
    <section className="rounded-md border border-hairline bg-surface">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={regionId}
        onClick={() => {
          setOpenedByUser(true);
          setOpen((value) => !value);
        }}
        className="flex w-full flex-wrap items-center gap-x-3 gap-y-1 rounded-md px-3.5 py-2 text-left text-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
      >
        <ChevronRight className={cn('h-3.5 w-3.5 flex-none text-ink-3 transition-transform duration-fast ease-out', open && 'rotate-90')} aria-hidden="true" />
        <span className="font-semibold text-ink-1">Steps</span>
        <span className="text-xs text-ink-2">{summary}</span>
      </button>
      <div
        id={regionId}
        hidden={!open}
        className={cn('border-t border-hairline p-2', open && openedByUser && 'animate-[fadeIn_var(--motion-reveal)_var(--ease-out)_backwards]')}
      >
        {children}
      </div>
    </section>
  );
}
