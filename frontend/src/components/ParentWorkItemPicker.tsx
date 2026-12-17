import { Fragment, useEffect, useRef, useState } from 'react';
import { FolderTree, Search, CheckCircle2, X } from 'lucide-react';
import {
  lookupParentWorkItems,
  type ExternalParentCandidate,
  type ParentLookupResponse,
} from '../api/ado';
import { cn } from '../lib/cn';
import { Alert } from '../ui/Alert';
import { Button } from '../ui/Button';
import { Spinner } from '../ui/Spinner';
import { TextField } from '../ui/TextField';
import { LABEL_MICRO } from '../utils/labelMicro';
import { plainErrorMessage } from '../lib/errorDetails';

export type ParentPlacementMode = 'top_level' | 'attach';

export function filenameStem(filename: string): string {
  return filename.replace(/\.[^.]+$/, '').trim();
}

function formatAncestry(ancestry: { id: number; title: string; type: string }[]): string {
  return ancestry.map((a) => `${a.title} (#${a.id})`).join(' › ');
}

// An area path breaks only after a backslash, never inside a node name.
function AreaPathText({ path }: { path: string }): React.ReactElement {
  const parts = path.split('\\');
  return (
    <>
      {parts.map((part, index) => (
        <Fragment key={index}>
          {index > 0 && (
            <>
              \<wbr />
            </>
          )}
          {part}
        </Fragment>
      ))}
    </>
  );
}

function CandidateCard({
  candidate,
  selectedAreaPath,
  isLocked,
  suggested = false,
  onSelect,
}: {
  candidate: ExternalParentCandidate;
  selectedAreaPath: string;
  isLocked: boolean;
  // Offered from the file name, not from something the person typed.
  suggested?: boolean;
  onSelect: (candidate: ExternalParentCandidate) => void;
}): React.ReactElement {
  const outsideArea =
    Boolean(selectedAreaPath) &&
    candidate.areaPath.trim().toLowerCase() !== selectedAreaPath.trim().toLowerCase() &&
    !candidate.areaPath.trim().toLowerCase().startsWith(`${selectedAreaPath.trim().toLowerCase()}\\`);
  return (
    <div
      className={cn(
        'flex flex-col gap-2 rounded-sm border p-3 text-xs',
        isLocked ? 'border-accent-soft-border bg-accent-soft' : 'border-hairline bg-surface-alt',
      )}
      data-testid={`parent-candidate-${candidate.id}`}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono font-semibold text-ink-1">#{candidate.id}</span>
            <span className="font-semibold text-ink-1">{candidate.title}</span>
            <span className="rounded-sm border border-hairline px-1.5 py-0.5 text-meta text-ink-2">
              {candidate.type}
            </span>
            {suggested && !isLocked && (
              <span data-testid={`parent-suggested-badge-${candidate.id}`} className="rounded-sm bg-surface px-1.5 py-0.5 text-xs text-ink-3">
                Suggested from the file name
              </span>
            )}
          </div>
          {candidate.ancestry.length > 0 && (
            <p className="mt-1 text-ink-2">
              <span className="text-ink-3">Hierarchy: </span>
              {formatAncestry(candidate.ancestry)}
            </p>
          )}
          <p className="mt-0.5 text-ink-2">
            <span className="text-ink-3">Area path: </span>
            {candidate.areaPath ? <AreaPathText path={candidate.areaPath} /> : 'Project root'}
          </p>
        </div>
        {candidate.eligible && !isLocked && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => onSelect(candidate)}
            data-testid={`select-parent-${candidate.id}`}
            className="max-md:min-h-11"
          >
            Use parent #{candidate.id}
          </Button>
        )}
        {isLocked && (
          <span className="inline-flex items-center gap-1 font-medium text-accent-ink">
            <CheckCircle2 className="h-3.5 w-3.5" />
            Locked parent
          </span>
        )}
      </div>
      {outsideArea && candidate.eligible && (
        <p className="text-warning-ink">
          This work item sits in {candidate.areaPath}, outside your selected destination area path ({selectedAreaPath}). New items will be written to {selectedAreaPath} and linked under #{candidate.id}.
        </p>
      )}
      {!candidate.eligible && candidate.ineligibleReason && (
        <p className="text-danger-ink" role="alert">
          {candidate.ineligibleReason}
        </p>
      )}
    </div>
  );
}

export function ParentWorkItemPicker({
  project,
  areaPath,
  fileName,
  mode,
  onModeChange,
  value,
  onChange,
}: {
  project: string;
  areaPath: string;
  fileName: string | null | undefined;
  mode: ParentPlacementMode;
  onModeChange: (mode: ParentPlacementMode) => void;
  value: ExternalParentCandidate | null;
  onChange: (parent: ExternalParentCandidate | null) => void;
}): React.ReactElement {
  const [stemLookup, setStemLookup] = useState<{
    loading: boolean;
    error: string | null;
    result: ParentLookupResponse | null;
  }>({ loading: false, error: null, result: null });

  const [idInput, setIdInput] = useState('');
  const [idLookup, setIdLookup] = useState<{
    loading: boolean;
    error: string | null;
    item: ExternalParentCandidate | null;
    // Plan S5: a title search's matches (up to 10 eligible ones) and what it left out.
    matches?: ExternalParentCandidate[];
    outOfArea?: number;
    ineligible?: number;
    query?: string;
  }>({ loading: false, error: null, item: null });

  const stem = fileName ? filenameStem(fileName) : '';
  // Only the newest search may show its answer: an older one that answers late is dropped (and aborted).
  const searchRef = useRef<AbortController | null>(null);
  useEffect(() => () => searchRef.current?.abort(), []);

  useEffect(() => {
    if (!project || !areaPath || !stem) {
      setStemLookup({ loading: false, error: null, result: null });
      return undefined;
    }
    const controller = new AbortController();
    setStemLookup({ loading: true, error: null, result: null });
    Promise.resolve()
      .then(() => lookupParentWorkItems?.({ project, areaPath, title: stem }, controller.signal))
      .then((res) => {
        if (!controller.signal.aborted) {
          setStemLookup({ loading: false, error: null, result: res ?? null });
        }
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) {
          setStemLookup({
            loading: false,
            error: plainErrorMessage(err, 'Could not check matching parents.'),
            result: null,
          });
        }
      });
    return () => controller.abort();
  }, [project, areaPath, stem]);

  // Plan S5: one field finds a parent by its exact ID (with or without a leading hash) or by words of its title; nothing navigates to Azure DevOps.
  async function handleLookupById(text: string = idInput): Promise<void> {
    const trimmed = text.trim().replace(/^#/, '');
    if (!trimmed) return;
    searchRef.current?.abort();
    const controller = new AbortController();
    searchRef.current = controller;
    const current = () => searchRef.current === controller && !controller.signal.aborted;
    if (!/^\d+$/.test(trimmed)) {
      setIdLookup({ loading: true, error: null, item: null, query: text.trim() });
      try {
        // Typed title words match anywhere in the title; the file-name suggestion above stays an exact title match.
        const res = await lookupParentWorkItems({ project, areaPath: areaPath || undefined, title: text.trim(), match: 'words' }, controller.signal);
        if (!current()) return;
        const matches = (res.candidates ?? []).slice(0, 10);
        setIdLookup({
          loading: false,
          // No match is an answer, not an error: the result block below says so and names the rule.
          error: null,
          item: null,
          matches,
          outOfArea: res.outOfAreaPathCount ?? 0,
          ineligible: res.ineligibleInScopeCount ?? 0,
          query: text.trim(),
        });
      } catch (err: unknown) {
        if (!current()) return;
        setIdLookup({ loading: false, error: plainErrorMessage(err, 'Could not search for that title.'), item: null });
      }
      return;
    }
    if (Number(trimmed) <= 0) {
      setIdLookup({ loading: false, error: 'Enter a valid positive work item ID.', item: null });
      return;
    }
    setIdLookup({ loading: true, error: null, item: null });
    try {
      const res = await lookupParentWorkItems({ project, areaPath: areaPath || undefined, id: Number(trimmed) }, controller.signal);
      if (!current()) return;
      setIdLookup({ loading: false, error: res.error ?? (res.item ? null : `No work item #${trimmed} was found.`), item: res.item ?? null });
    } catch (err: unknown) {
      if (!current()) return;
      setIdLookup({
        loading: false,
        error: plainErrorMessage(err, 'Could not look up that work item ID.'),
        item: null,
      });
    }
  }

  function lockParent(candidate: ExternalParentCandidate): void {
    onModeChange('attach');
    onChange(candidate);
  }

  function switchTopLevel(): void {
    onModeChange('top_level');
    onChange(null);
  }

  const candidates = stemLookup.result?.candidates ?? [];
  const outOfAreaCount = stemLookup.result?.outOfAreaPathCount ?? 0;
  const ineligibleCount = stemLookup.result?.ineligibleInScopeCount ?? 0;

  return (
    <div className="flex flex-col gap-3 rounded-md border border-hairline bg-surface p-3.5" data-testid="parent-work-item-picker">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <FolderTree className="h-4 w-4 text-ink-3" />
          <span className={LABEL_MICRO}>Parent work item</span>
        </div>
        <div className="flex flex-wrap gap-1.5" role="group" aria-label="Parent placement">
          <button
            type="button"
            onClick={switchTopLevel}
            aria-pressed={mode === 'top_level'}
            className={cn(
              'rounded-sm border px-2.5 py-1 text-xs font-medium transition-colors max-md:min-h-11',
              mode === 'top_level' ? 'border-accent-soft-border bg-accent-soft text-accent-ink' : 'border-hairline text-ink-2 hover:border-hairline-strong',
            )}
          >
            Top-level in area path
          </button>
          <button
            type="button"
            onClick={() => onModeChange('attach')}
            aria-pressed={mode === 'attach'}
            className={cn(
              'rounded-sm border px-2.5 py-1 text-xs font-medium transition-colors max-md:min-h-11',
              mode === 'attach' ? 'border-accent-soft-border bg-accent-soft text-accent-ink' : 'border-hairline text-ink-2 hover:border-hairline-strong',
            )}
          >
            Attach under existing parent
          </button>
        </div>
      </div>

      {!project && (
        <p className="text-xs text-ink-3">Select a team project first to search for or verify an existing parent work item.</p>
      )}

      {value && (
        <div className="flex flex-col gap-2" data-testid="locked-parent-summary">
          <CandidateCard candidate={value} selectedAreaPath={areaPath} isLocked onSelect={lockParent} />
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm" variant="outline" onClick={() => onChange(null)}>
              Change parent
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={switchTopLevel}>
              <X className="h-3.5 w-3.5" />
              Switch to top-level
            </Button>
          </div>
        </div>
      )}

      {project && !value && (
        <>
          {stemLookup.loading && (
            <div className="flex items-center gap-2 text-xs text-ink-3">
              <Spinner />
              <span>Checking Azure DevOps for a parent matching “{stem}”…</span>
            </div>
          )}

          {!stemLookup.loading && candidates.length === 1 && (
            <div className="flex flex-col gap-1.5" data-testid="parent-suggestion-single">
              <p className="text-xs text-ink-2">
                Found one eligible parent matching “{stem}” in this area path.
                {mode === 'top_level'
                  ? ` Currently set to write top-level: click "Use parent #${candidates[0].id}" to attach under it.`
                  : ' Lock it only if you intend to attach this document under it:'}
              </p>
              <CandidateCard candidate={candidates[0]} selectedAreaPath={areaPath} isLocked={false} suggested onSelect={lockParent} />
            </div>
          )}

          {!stemLookup.loading && candidates.length > 1 && (
            <div className="flex flex-col gap-1.5" data-testid="parent-suggestion-ambiguous">
              <Alert severity="warning">
                Found {candidates.length} eligible parents matching “{stem}” in this area path. Check hierarchy and area path below and select the exact ID.
              </Alert>
              {candidates.map((c) => (
                <CandidateCard key={c.id} candidate={c} selectedAreaPath={areaPath} isLocked={false} suggested onSelect={lockParent} />
              ))}
            </div>
          )}

          {!stemLookup.loading && candidates.length === 0 && (outOfAreaCount > 0 || ineligibleCount > 0) && (
            <p className="text-xs text-ink-2" data-testid="parent-suggestion-none-in-scope">
              No eligible parent named “{stem}” exists inside {areaPath || 'the selected area path'}
              {outOfAreaCount > 0
                ? ` (${outOfAreaCount} matching ${outOfAreaCount === 1 ? 'item in another area path was' : 'items in other area paths were'} left unselected)`
                : ''}
              {ineligibleCount > 0
                ? `${outOfAreaCount > 0 ? '; ' : ' ('}${ineligibleCount} in-scope ${ineligibleCount === 1 ? 'item has' : 'items have'} an incompatible type${outOfAreaCount > 0 ? '' : ')'}`
                : ''}.
            </p>
          )}

          {mode === 'attach' && (
            <div className="flex flex-col gap-2 border-t border-hairline pt-3">
              <div className="flex flex-wrap items-end gap-2">
                <div className="min-w-44 flex-1">
                  <TextField
                    label="Find parent"
                    placeholder="Work item ID or title words"
                    value={idInput}
                    onChange={(e) => setIdInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void handleLookupById();
                      }
                      // Escape clears the results, never the field the person typed in.
                      if (e.key === 'Escape') setIdLookup({ loading: false, error: null, item: null });
                    }}
                    className="text-sm max-md:min-h-11"
                    fullWidth
                  />
                </div>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => void handleLookupById()}
                  disabled={idLookup.loading || !idInput.trim()}
                  data-testid="lookup-parent-id-btn"
                  className="max-md:min-h-11"
                >
                  {idLookup.loading ? <Spinner /> : <Search className="h-3.5 w-3.5" />}
                  Find
                </Button>
              </div>
              {stem && (
                <p className="flex flex-wrap items-center gap-2 text-xs text-ink-2">
                  Suggested from the file name:
                  <button
                    type="button"
                    data-testid="parent-filename-chip"
                    onClick={() => {
                      setIdInput(stem);
                      void handleLookupById(stem);
                    }}
                    className="rounded-full border border-hairline-strong bg-surface px-2.5 py-1 text-xs font-medium text-ink-1 hover:border-accent max-md:min-h-11"
                  >
                    {stem}
                  </button>
                </p>
              )}
              {idLookup.matches && idLookup.matches.length > 0 && (
                <div className="flex flex-col gap-1.5" data-testid="parent-title-matches">
                  <p className="text-xs text-ink-2" role="status">
                    {idLookup.matches.length === 1 ? 'One match' : `${idLookup.matches.length} matches`} for “{idLookup.query}” in this area path
                    {idLookup.outOfArea ? `, plus ${idLookup.outOfArea} outside this area path` : ''}
                    {idLookup.ineligible ? `; ${idLookup.ineligible} with these words ${idLookup.ineligible === 1 ? 'is' : 'are'} not Epics` : ''}. Choose one with Use.
                  </p>
                  {idLookup.matches.map((c) => (
                    <CandidateCard key={c.id} candidate={c} selectedAreaPath={areaPath} isLocked={false} onSelect={lockParent} />
                  ))}
                </div>
              )}
              {idLookup.matches && idLookup.matches.length === 0 && (
                <div className="flex flex-col gap-1 text-xs text-ink-2" role="status" data-testid="parent-title-none">
                  <p>No Epic in this area path has every word of “{idLookup.query}” in its title.</p>
                  {idLookup.outOfArea ? (
                    <p>
                      {idLookup.outOfArea} {idLookup.outOfArea === 1 ? 'Epic with these words is in another area path' : 'Epics with these words are in other area paths'}.
                    </p>
                  ) : null}
                  {idLookup.ineligible ? (
                    <p>
                      {idLookup.ineligible} {idLookup.ineligible === 1 ? 'item with these words is not an Epic' : 'items with these words are not Epics'}, so{' '}
                      {idLookup.ineligible === 1 ? 'it cannot' : 'they cannot'} hold this document.
                    </p>
                  ) : null}
                  <p className="text-ink-3">Only an Epic can hold this document's Epics. Search by its ID for an exact match.</p>
                </div>
              )}
              {idLookup.error && (
                <Alert severity="error" data-testid="parent-lookup-error">
                  {idLookup.error}
                </Alert>
              )}
              {idLookup.item && (
                <CandidateCard
                  candidate={idLookup.item}
                  selectedAreaPath={areaPath}
                  isLocked={false}
                  onSelect={lockParent}
                />
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
