import { useId, type ReactNode } from 'react';

// The "Do this now" card of a step (decision 3): one instruction and only the buttons for that moment. `extra` sits under the instruction
// (the skip options, the area picker).
export function DoThisNowCard({
  eyebrow,
  title,
  hint,
  extra,
  children,
}: {
  eyebrow: string;
  title: string;
  hint?: string;
  extra?: ReactNode;
  children?: ReactNode;
}): React.ReactElement {
  const headingId = useId();
  return (
    <section aria-label="Do this now" className="flex flex-none flex-col gap-2.5 rounded-md border border-accent-soft-border bg-accent-soft px-4 py-3">
      <div className="flex flex-col gap-0.5">
        <span className="text-meta font-semibold tracking-wide text-accent-ink uppercase">{eyebrow}</span>
        <h3 id={headingId} className="text-base font-semibold text-ink-1">
          {title}
        </h3>
        {hint && <p className="text-sm text-ink-2">{hint}</p>}
      </div>
      {extra}
      {children && <div className="flex flex-wrap items-center gap-2">{children}</div>}
    </section>
  );
}
