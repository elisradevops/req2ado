import { TriangleAlert } from 'lucide-react';
import { buildWorkItemUrl } from '../utils/adoLinks';

interface CustomerLink {
  origin?: string;
  targetCustomerId?: string;
  resolvedAdoId?: number;
  resolutionStatus: string;
  lookup?: 'not_found' | 'failed';
  candidates?: unknown[];
}

// What an item will do about the customer requirement its row names, as one quiet mark after the title (owner decision 2026-12-17). A resolved link is
// plain muted text naming the existing items, each a real link to Azure DevOps; only an exception takes colour and an icon: a code several items carry
// (the reviewer chooses), a code no item carries, a lookup that failed, or a link the reviewer declined. Exceptions come first, so a row never hides its
// open decision behind a settled one. Only the item's own customer links are drawn here; a Feature's link to an existing item is not.
export function CustomerLinkMark({
  links,
  alsoAffects,
  orgUrl,
  project,
  linkTabIndex,
}: {
  links: CustomerLink[] | undefined;
  // Existing items this row is joined to by an Affects link carried by them (a new Feature above an item that already exists).
  alsoAffects?: number[];
  orgUrl?: string | null;
  project?: string | null;
  // -1 takes the work-item links out of the tab order (a tree row that is not the current one); they stay clickable.
  linkTabIndex?: number;
}): React.ReactElement | null {
  const mine = (links ?? []).filter((link) => link.origin === 'customer_code');
  if (mine.length === 0 && !alsoAffects?.length) return null;
  const exceptions: string[] = [];
  for (const link of mine) {
    if (link.resolutionStatus === 'needs_choice') exceptions.push(`Choose a link (${link.candidates?.length ?? 0} matches)`);
    else if (link.resolutionStatus === 'skipped') exceptions.push('Not linked');
    else if (link.resolutionStatus === 'unresolved') exceptions.push(link.lookup === 'failed' ? 'Customer lookup failed' : `${link.targetCustomerId ?? 'Customer code'} not found`);
  }
  const resolved = [
    ...new Set([...mine.filter((link) => link.resolutionStatus === 'resolved' && link.resolvedAdoId != null).map((link) => link.resolvedAdoId as number), ...(alsoAffects ?? [])]),
  ];
  return (
    <span
      data-testid="customer-link-mark"
      className={`flex flex-none flex-wrap items-center gap-x-2 text-xs ${exceptions.length > 0 ? 'text-warning-ink' : 'text-ink-3'}`}
      title="The customer requirement this row names, and what will be linked. Added as an Affects link when you write."
    >
      {exceptions.map((text, index) => (
        <span key={text + index} className="flex items-center gap-1 font-medium">
          <TriangleAlert className="h-3.5 w-3.5 flex-none" aria-hidden="true" />
          {text}
        </span>
      ))}
      {resolved.length > 0 && (
        <span className="text-ink-3">
          Affects{' '}
          {resolved.map((adoId, index) => (
            <span key={adoId}>
              {index > 0 && ', '}
              {orgUrl ? (
                <a
                  href={buildWorkItemUrl(orgUrl, project, adoId)}
                  target="_blank"
                  rel="noreferrer"
                  draggable={false}
                  tabIndex={linkTabIndex}
                  className="font-mono text-accent underline underline-offset-2"
                >
                  WI-{adoId}
                </a>
              ) : (
                <span className="font-mono">WI-{adoId}</span>
              )}
            </span>
          ))}
        </span>
      )}
    </span>
  );
}
