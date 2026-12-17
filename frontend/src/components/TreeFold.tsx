import { Disclosure } from '../ui/Disclosure';
import { ARRIVE, useArrivedLate, useSettled } from '../ui/motion';

/**
 * The item tree, folded once the write is approved (owner, 2026-12-17: the job's process is the focus, the tree one click away). Folded, it is
 * a closed Disclosure: the reader opens it and it fades in, and closing is instant (DESIGN.md §8.3). Not folded, the children are drawn as they
 * are. The fold itself fades in once (Entrance, --duration-medium) when a job already on the page starts writing; a page opened on a job that
 * is already writing or written draws it still (`useArrivedLate`, DESIGN.md §8.3 "one motion language").
 */
export function TreeFold({
  folded,
  title,
  summary,
  children,
}: {
  folded: boolean;
  title: string;
  summary: string;
  children: React.ReactNode;
}): React.ReactElement {
  const settled = useSettled();
  if (!folded) return <>{children}</>;
  return (
    <Folded settledNow={settled.current} title={title} summary={summary}>
      {children}
    </Folded>
  );
}

function Folded({ settledNow, title, summary, children }: { settledNow: boolean; title: string; summary: string; children: React.ReactNode }): React.ReactElement {
  // Decided once, when the fold first mounts: later renders never add the class to an element that is already there.
  const late = useArrivedLate(settledNow);
  return (
    <div data-testid="tree-fold" className={late ? ARRIVE.fadeMedium : undefined}>
      <Disclosure title={title} summary={summary}>
        {children}
      </Disclosure>
    </div>
  );
}
