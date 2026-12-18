import { Link2 } from 'lucide-react';
import { WorkItemTypeBadge } from './WorkItemTypeBadge';
import { SectionCard } from '../ui/SectionCard';
import type { FileReading, ProposalDecision, StructureOutline } from '../api/jobs';
import type { WorkItemTypeCatalogEntry } from '../api/ado';
import { applyDecisions } from '../utils/buildPreview';
import { plural } from '../utils/plural';
import { noLinkSentence } from '../utils/customerCode';

/** The confirmed existing parent the tree goes under (owner, 2026-12-14): the same "#ID · Title" as the destination and the job. */
function UnderParent({ parent }: { parent?: { id: number; title: string } }): React.ReactElement | null {
  if (!parent) return null;
  return (
    <p className="text-sm text-ink-2" data-testid="build-preview-parent">
      Under{' '}
      <span dir="auto" className="font-mono text-ink-1">
        #{parent.id} · {parent.title}
      </span>
    </p>
  );
}

/** The customer requirement links the job will try to make (owner decision 2026-12-17): up to one per row with a code, found when the job runs. */
export type CustomerLinkFigures = { withCode: number; withoutCode: number } | null | undefined;

function CustomerLinksLine({ figures }: { figures: CustomerLinkFigures }): React.ReactElement | null {
  if (!figures || figures.withCode === 0) return null;
  return (
    <div className="flex flex-col gap-0.5 border-t border-hairline pt-2 text-xs" data-testid="build-preview-customer-links">
      <p className="flex items-center gap-1.5 text-ink-1">
        <Link2 className="h-3.5 w-3.5 flex-none text-ink-3" aria-hidden="true" />
        <span className="tabular-nums">Up to {plural(figures.withCode, 'Affects link')} to customer requirements</span>
      </p>
      {figures.withoutCode > 0 && <p className="pl-5 text-ink-3">{noLinkSentence(figures.withoutCode)}</p>}
    </div>
  );
}

// The new-job page's "What it will build" (the approved mockup, 2026-11-25): the Epics and Features the job will build, with their
// requirement counts, with the study's proposals applied unless the user undid them (owner rule R4, 2026-11-26). The one place the tree is previewed ("About this file" has no copy).

// With the project's type catalog (picked on this page), each row draws Azure DevOps's own icon for its type, as the review tree does
// (owner finding, 2026-11-26); before a project is picked, the built-in icons.
export function BuildPreview({
  reading,
  decisions,
  typeCatalog,
  categoryLabels,
  parent,
  customerLinks,
}: {
  reading: FileReading;
  decisions: Record<string, ProposalDecision | undefined>;
  typeCatalog?: Record<string, WorkItemTypeCatalogEntry>;
  categoryLabels?: Record<'Epic' | 'Feature' | 'Requirement', string>;
  parent?: { id: number; title: string };
  customerLinks?: CustomerLinkFigures;
}): React.ReactElement {
  const { rows, removed } = applyDecisions(reading.outline, reading.decisions, decisions);
  const epics = rows.filter((r) => r.type === 'Epic').length;
  const features = rows.filter((r) => r.type === 'Feature').length;
  return (
    <SectionCard title="What it will build" action={<span className="text-meta tabular-nums text-ink-3">{rows.length + reading.requirements} items</span>}>
      <div className="flex flex-col gap-2" data-testid="build-preview">
        <UnderParent parent={parent} />
        <ul className="relative flex max-h-[340px] flex-col gap-0.5 overflow-y-auto" aria-label="Epics and Features">
          {rows.map((row) => (
            <li key={row.id} className="flex min-h-6 items-center gap-1.5 text-sm" style={{ paddingLeft: `${row.depth * 14}px` }}>
              <WorkItemTypeBadge type={row.type} catalogEntry={typeCatalog?.[categoryLabels?.[row.type] ?? row.type]} iconOnly />
              <span dir="auto" className={`min-w-0 truncate ${row.was ? 'font-semibold text-accent-ink' : ''}`} title={row.was ? `Renamed from ${row.was}` : undefined}>
                {row.title}
              </span>
              {row.undone && (
                <span className="flex-none text-xs text-ink-3" title="You undid the proposed change: it keeps the file's original.">
                  as in the file
                </span>
              )}
              <span className="ml-auto pl-2 text-xs tabular-nums text-ink-3">{row.requirements}</span>
            </li>
          ))}
        </ul>
        {reading.outlineMore > 0 && <p className="text-xs text-ink-3">and {reading.outlineMore} more</p>}
        <p className="border-t border-hairline pt-2 text-xs text-ink-3">
          <span className="tabular-nums">
            {plural(epics, 'Epic')} · {plural(features, 'Feature')} · {plural(reading.requirements, 'Requirement')}
          </span>
          <br />
          {removed.length > 0 && `Removed level: ${removed.join(', ')}. `}Numbers are requirements. Updates as you undo or apply a change.
        </p>
        <CustomerLinksLine figures={customerLinks} />
      </div>
    </SectionCard>
  );
}

/**
 * "What it will build" from the structure reading (owner finding 2026-12-13: the tree was lost when this reading became the default): the
 * Epics and Features the job builds from it, as the server's own builder makes them, each with the requirements under it. While the reading
 * runs the card says so; a reading with no outline (an older server) shows nothing.
 */
export function ReadingBuildPreview({
  outline,
  reading,
  found,
  typeCatalog,
  categoryLabels,
  parent,
  customerLinks,
}: {
  outline?: StructureOutline;
  reading: boolean;
  /** While reading: the sections and requirements found so far. */
  found?: { sections: number; requirements: number };
  typeCatalog?: Record<string, WorkItemTypeCatalogEntry>;
  categoryLabels?: Record<'Epic' | 'Feature' | 'Requirement', string>;
  /** A confirmed existing parent: named above the tree (and above the counts while reading). */
  parent?: { id: number; title: string };
  customerLinks?: CustomerLinkFigures;
}): React.ReactElement | null {
  if (reading) {
    return (
      <SectionCard title="What it will build">
        <div className="flex flex-col gap-2">
          <UnderParent parent={parent} />
          <p className="text-sm text-ink-2" data-testid="build-preview-reading">
            {found
              ? `Found so far: ${plural(found.sections, 'section')} and ${plural(found.requirements, 'requirement')}. The tree shows here once the whole file is read.`
              : 'The tree shows here once the sections and requirements are found.'}
          </p>
        </div>
      </SectionCard>
    );
  }
  if (!outline) return null;
  const items = outline.epics + outline.features + outline.requirements;
  return (
    <SectionCard title="What it will build" action={<span className="text-meta tabular-nums text-ink-3">{plural(items, 'item')}</span>}>
      <div className="flex flex-col gap-2" data-testid="build-preview">
        <UnderParent parent={parent} />
        {outline.rows.length === 0 ? (
          <p className="text-sm text-ink-2">No Epics or Features: the requirements are written without a parent from the file.</p>
        ) : (
          <ul className="relative flex max-h-[340px] flex-col gap-0.5 overflow-y-auto" aria-label="Epics and Features">
            {outline.rows.map((row, index) => (
              <li key={`${index}-${row.title}`} className="flex min-h-6 items-center gap-1.5 text-sm" style={{ paddingLeft: `${row.depth * 14}px` }}>
                <WorkItemTypeBadge type={row.type} catalogEntry={typeCatalog?.[categoryLabels?.[row.type] ?? row.type]} iconOnly />
                <span dir="auto" className="min-w-0 truncate" title={row.title}>
                  {row.title}
                </span>
                {row.bridge && (
                  <span
                    className="flex-none text-xs text-ink-3"
                    title={
                      row.type === 'Epic'
                        ? 'The file has no top section over these items, so Azure DevOps gets one Epic, named after the file.'
                        : 'Azure DevOps puts a Feature between an Epic and its requirements: this one repeats the title above it.'
                    }
                  >
                    {row.type === 'Epic' ? 'named after the file' : 'added for Azure DevOps'}
                  </span>
                )}
                <span className="ml-auto pl-2 text-xs tabular-nums text-ink-3">{row.requirements}</span>
              </li>
            ))}
          </ul>
        )}
        {outline.more > 0 && <p className="text-xs text-ink-3">and {outline.more} more</p>}
        <p className="border-t border-hairline pt-2 text-xs text-ink-3">
          <span className="tabular-nums">
            {plural(outline.epics, 'Epic')} · {plural(outline.features, 'Feature')} · {plural(outline.requirements, 'Requirement')}
          </span>
          <br />
          Numbers are requirements under each item. Exactly what the job takes from this reading.
        </p>
        <CustomerLinksLine figures={customerLinks} />
      </div>
    </SectionCard>
  );
}
