import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { ArrowLeft, GitBranch, Link2, Layers, Sparkles, ExternalLink, RefreshCw } from 'lucide-react';
import { getWorkItemTreeContext, type WorkItemTreeContext } from '../api/ado';

function stripHtmlPreview(html: string | null | undefined): string {
  if (!html) return '';
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

export function ImproveRequirementPreview(): React.ReactElement {
  const { workItemId } = useParams<{ workItemId: string }>();
  const parsedId = workItemId && /^\d+$/.test(workItemId) ? Number(workItemId) : null;

  const [context, setContext] = useState<WorkItemTreeContext | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    if (!parsedId) {
      setLoading(false);
      setError('Invalid Azure DevOps work item ID.');
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    getWorkItemTreeContext(parsedId, undefined, controller.signal)
      .then((data) => {
        setContext(data);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        const message = err instanceof Error ? err.message : 'Failed to load work item context from Azure DevOps.';
        setError(message);
        setLoading(false);
      });
    return () => controller.abort();
  }, [parsedId, reloadTick]);

  if (loading) {
    return (
      <div className="mx-auto max-w-5xl space-y-4">
        <div className="rounded-md border border-hairline bg-surface p-6 text-sm text-ink-2">
          Loading work item <span className="font-mono font-semibold text-ink-1">#{workItemId}</span> and its tree context from Azure DevOps…
        </div>
      </div>
    );
  }

  if (error || !context) {
    return (
      <div className="mx-auto max-w-5xl space-y-4">
        <div className="flex items-center justify-between gap-3 rounded-md border border-hairline-strong bg-surface p-5">
          <div className="space-y-1">
            <h1 className="text-base font-semibold text-ink-1">Could not load Requirement context</h1>
            <p className="text-sm text-ink-2">{error ?? 'Work item not found.'}</p>
          </div>
          <div className="flex flex-none items-center gap-2">
            <button
              type="button"
              onClick={() => setReloadTick((n) => n + 1)}
              className="inline-flex items-center gap-1.5 rounded-sm border border-hairline-strong bg-surface px-3 py-1.5 text-xs font-medium text-ink-1 hover:bg-canvas"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Retry
            </button>
            <Link
              to="/jobs"
              className="inline-flex items-center gap-1.5 rounded-sm bg-action px-3 py-1.5 text-xs font-medium text-action-ink hover:bg-action-hover"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              Back to Jobs
            </Link>
          </div>
        </div>
      </div>
    );
  }

  const { target, ancestors, siblings, children, links } = context;

  return (
    <div className="mx-auto max-w-6xl space-y-3" data-testid="improve-requirement-preview">
      {/* Top Action & Ancestor Breadcrumb Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-hairline bg-surface px-4 py-2.5">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5 text-xs text-ink-3">
          <GitBranch className="h-3.5 w-3.5 flex-none text-accent" aria-hidden="true" />
          {ancestors.length === 0 ? (
            <span>Top-level item (no parent hierarchy)</span>
          ) : (
            ancestors.map((anc) => (
              <span key={anc.id} className="inline-flex items-center gap-1.5">
                <span className="rounded-sm bg-surface-sunken px-1.5 py-0.5 font-mono text-meta text-ink-2">
                  {anc.workItemType} #{anc.id}
                </span>
                <span className="max-w-[200px] truncate font-medium text-ink-2" title={anc.title}>
                  {anc.title}
                </span>
                <span aria-hidden="true">/</span>
              </span>
            ))
          )}
          <span className="rounded-sm bg-accent-soft px-1.5 py-0.5 font-mono text-meta font-semibold text-accent-ink">
            {target.workItemType} #{target.id}
          </span>
        </div>

        <div className="flex flex-none items-center gap-2">
          {target.url && (
            <a
              href={target.url}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 rounded-sm border border-hairline-strong bg-surface px-2.5 py-1 text-xs font-medium text-ink-2 hover:bg-canvas hover:text-ink-1"
            >
              Open in Azure DevOps
              <ExternalLink className="h-3 w-3" />
            </a>
          )}
          <button
            type="button"
            disabled
            title="AI Improvement and Azure DevOps writeback will plug into this tree-context view in the next milestone"
            className="inline-flex cursor-not-allowed items-center gap-1.5 rounded-sm bg-accent-soft px-3 py-1 text-xs font-semibold text-accent-ink opacity-80"
          >
            <Sparkles className="h-3.5 w-3.5" />
            AI Improve (Next Milestone)
          </button>
        </div>
      </div>

      {/* Main Split Grid: Target Requirement (left) + Tree Neighborhood (right) */}
      <div className="grid grid-cols-1 gap-3 md:grid-cols-12">
        {/* Target Work Item Card */}
        <section className="space-y-4 rounded-md border border-hairline bg-surface p-4 md:col-span-7 lg:col-span-8">
          <div className="flex flex-wrap items-start justify-between gap-2 border-b border-hairline pb-3">
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono text-xs font-semibold text-ink-3">#{target.id} (rev {target.rev})</span>
                <span className="rounded-sm bg-surface-sunken px-2 py-0.5 text-xs font-medium text-ink-2">{target.workItemType}</span>
                {target.state && (
                  <span className="rounded-sm border border-hairline-strong px-2 py-0.5 text-xs text-ink-2">{target.state}</span>
                )}
              </div>
              <h1 className="text-base font-semibold text-ink-1">{target.title || '(Untitled work item)'}</h1>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-2 text-xs text-ink-2 sm:grid-cols-2">
            <div>
              <span className="text-ink-3">Area path: </span>
              <span className="font-mono">{target.areaPath || '—'}</span>
            </div>
            <div>
              <span className="text-ink-3">Iteration: </span>
              <span className="font-mono">{target.iterationPath || '—'}</span>
            </div>
          </div>

          {target.tags.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {target.tags.map((tag) => (
                <span key={tag} className="rounded-sm bg-surface-alt px-2 py-0.5 text-xs text-ink-2 border border-hairline">
                  {tag}
                </span>
              ))}
            </div>
          )}

          <div className="space-y-1.5">
            <h2 className="text-xs font-semibold uppercase tracking-wide text-ink-3">Description</h2>
            <div className="rounded-sm border border-hairline bg-surface-alt p-3 text-sm leading-relaxed text-ink-1 whitespace-pre-wrap">
              {stripHtmlPreview(target.descriptionHtml) || <span className="italic text-ink-3">No description set.</span>}
            </div>
          </div>

          {target.acceptanceCriteriaHtml && (
            <div className="space-y-1.5">
              <h2 className="text-xs font-semibold uppercase tracking-wide text-ink-3">Acceptance Criteria</h2>
              <div className="rounded-sm border border-hairline bg-surface-alt p-3 text-sm leading-relaxed text-ink-1 whitespace-pre-wrap">
                {stripHtmlPreview(target.acceptanceCriteriaHtml)}
              </div>
            </div>
          )}

          {target.businessImpactHtml && (
            <div className="space-y-1.5">
              <h2 className="text-xs font-semibold uppercase tracking-wide text-ink-3">Business Impact / Justification</h2>
              <div className="rounded-sm border border-hairline bg-surface-alt p-3 text-sm leading-relaxed text-ink-1 whitespace-pre-wrap">
                {stripHtmlPreview(target.businessImpactHtml)}
              </div>
            </div>
          )}
        </section>

        {/* Tree Neighborhood Context Sidebar */}
        <aside className="space-y-3 md:col-span-5 lg:col-span-4">
          {/* Ancestor Snippets */}
          <div className="rounded-md border border-hairline bg-surface p-3.5 space-y-2">
            <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-ink-3">
              <Layers className="h-3.5 w-3.5" />
              Ancestors ({ancestors.length})
            </div>
            {ancestors.length === 0 ? (
              <p className="text-xs text-ink-3">No parent items found.</p>
            ) : (
              <ul className="space-y-2">
                {ancestors.map((anc) => (
                  <li key={anc.id} className="rounded-sm border border-hairline bg-surface-alt p-2 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono font-semibold text-ink-2">#{anc.id}</span>
                      <span className="text-meta text-ink-3">{anc.workItemType}</span>
                    </div>
                    <div className="mt-0.5 font-medium text-ink-1">{anc.title}</div>
                    {anc.descriptionSnippet && (
                      <p className="mt-1 line-clamp-2 text-meta text-ink-3">{anc.descriptionSnippet}</p>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>

          {/* Siblings */}
          <div className="rounded-md border border-hairline bg-surface p-3.5 space-y-2">
            <div className="flex items-center justify-between text-xs font-semibold uppercase tracking-wide text-ink-3">
              <span>Siblings ({context.totalSiblingCount})</span>
              {context.siblingsTruncated && <span className="font-normal normal-case">showing {siblings.length}</span>}
            </div>
            {siblings.length === 0 ? (
              <p className="text-xs text-ink-3">No sibling items under the same parent.</p>
            ) : (
              <ul className="space-y-1.5">
                {siblings.map((sib) => (
                  <li key={sib.id} className="flex items-baseline justify-between gap-2 text-xs">
                    <Link to={`/improve/${sib.id}`} className="truncate font-medium text-ink-1 hover:text-accent hover:underline">
                      <span className="mr-1.5 font-mono text-ink-3">#{sib.id}</span>
                      {sib.title}
                    </Link>
                    <span className="flex-none text-meta text-ink-3">{sib.state}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {/* Children */}
          {context.totalChildCount > 0 && (
            <div className="rounded-md border border-hairline bg-surface p-3.5 space-y-2">
              <div className="flex items-center justify-between text-xs font-semibold uppercase tracking-wide text-ink-3">
                <span>Children ({context.totalChildCount})</span>
                {context.childrenTruncated && <span className="font-normal normal-case">showing {children.length}</span>}
              </div>
              <ul className="space-y-1.5">
                {children.map((ch) => (
                  <li key={ch.id} className="flex items-baseline justify-between gap-2 text-xs">
                    <Link to={`/improve/${ch.id}`} className="truncate font-medium text-ink-1 hover:text-accent hover:underline">
                      <span className="mr-1.5 font-mono text-ink-3">#{ch.id}</span>
                      {ch.title}
                    </Link>
                    <span className="flex-none text-meta text-ink-3">{ch.workItemType}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {/* Trace / Related Links */}
          <div className="rounded-md border border-hairline bg-surface p-3.5 space-y-2">
            <div className="flex items-center justify-between text-xs font-semibold uppercase tracking-wide text-ink-3">
              <span className="inline-flex items-center gap-1.5">
                <Link2 className="h-3.5 w-3.5" />
                Trace &amp; Related Links ({context.totalLinkCount})
              </span>
              {context.linksTruncated && <span className="font-normal normal-case">showing {links.length}</span>}
            </div>
            {links.length === 0 ? (
              <p className="text-xs text-ink-3">No trace or related links.</p>
            ) : (
              <ul className="space-y-1.5">
                {links.map((lnk) => (
                  <li key={`${lnk.relationType}-${lnk.id}`} className="rounded-sm border border-hairline bg-surface-alt px-2 py-1.5 text-xs">
                    <div className="flex items-center justify-between gap-2 text-meta text-ink-3">
                      <span className="font-medium text-accent-ink">{lnk.relationLabel}</span>
                      <span>{lnk.workItemType}</span>
                    </div>
                    <Link to={`/improve/${lnk.id}`} className="mt-0.5 block truncate font-medium text-ink-1 hover:text-accent hover:underline">
                      <span className="mr-1 font-mono text-ink-3">#{lnk.id}</span>
                      {lnk.title}
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </aside>
      </div>
    </div>
  );
}
