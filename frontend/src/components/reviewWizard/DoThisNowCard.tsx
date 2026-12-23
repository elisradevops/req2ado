import { useId, type ReactNode } from 'react';

// The "Do this now" bar of a step (decision 3): one instruction and only the buttons for that moment. Owner, 2026-12-23: it is the list's
// quiet toolbar, flush on top of the rows, so the items stay the focus: the grey surface (the selected rows keep the only accent), the
// instruction at the rows' size, the hint visible under it, the buttons on the right (the steps pass small ones). `eyebrow` is only a
// step's count ("Action 1 of 3"), put before the instruction. `extra` (the skip options, the area picker) is its own line under it.
export function DoThisNowCard({
  eyebrow,
  title,
  hint,
  extra,
  children,
}: {
  eyebrow?: string;
  title: string;
  hint?: string;
  extra?: ReactNode;
  children?: ReactNode;
}): React.ReactElement {
  const headingId = useId();
  return (
    <section aria-label="Do this now" className="flex flex-none flex-col gap-1.5 border-y border-hairline bg-surface-alt px-5 py-2">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <div className="flex min-w-0 flex-[1_1_320px] flex-col">
          <div data-instruction className="text-sm font-medium text-ink-1">
            {eyebrow && <span className="text-accent-ink">{`${eyebrow} · `}</span>}
            <h3 id={headingId} className="inline">
              {title}
            </h3>
          </div>
          {hint && <p className="text-xs text-ink-3">{hint}</p>}
        </div>
        {children && <div className="flex flex-wrap items-center gap-1.5">{children}</div>}
      </div>
      {extra && (
        <div role="group" aria-label="Options for this decision" className="text-xs text-ink-2">
          {extra}
        </div>
      )}
    </section>
  );
}
