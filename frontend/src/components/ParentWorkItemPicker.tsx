import { useEffect, useState } from 'react';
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

export type ParentPlacementMode = 'top_level' | 'attach';

export function filenameStem(filename: string): string {
  return filename.replace(/\.[^.]+$/, '').trim();
}

function formatAncestry(ancestry: { id: number; title: string; type: string }[]): string {
  return ancestry.map((a) => `${a.title} (#${a.id})`).join(' › ');
}

function CandidateCard({
  candidate,
  selectedAreaPath,
  isLocked,
  onSelect,
}: {
  candidate: ExternalParentCandidate;
  selectedAreaPath: string;
  isLocked: boolean;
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
          </div>
          {candidate.ancestry.length > 0 && (
            <p className="mt-1 text-ink-2">
              <span className="text-ink-3">Hierarchy: </span>
              {formatAncestry(candidate.ancestry)}
            </p>
          )}
          <p className="mt-0.5 font-mono text-ink-2">
            <span className="font-sans text-ink-3">Area path: </span>
            {candidate.areaPath || 'Project root'}
          </p>
        </div>
        {candidate.eligible && !isLocked && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => onSelect(candidate)}
            data-testid={`select-parent-${candidate.id}`}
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
  }>({ loading: false, error: null, item: null });

  const stem = fileName ? filenameStem(fileName) : '';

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
            error: err instanceof Error ? err.message : 'Could not check matching parents.',
            result: null,
          });
        }
      });
    return () => controller.abort();
  }, [project, areaPath, stem]);

  async function handleLookupById(): Promise<void> {
    const trimmed = idInput.trim();
    if (!/^\d+$/.test(trimmed) || Number(trimmed) <= 0) {
      setIdLookup({ loading: false, error: 'Enter a valid positive work item ID.', item: null });
      return;
    }
    setIdLookup({ loading: true, error: null, item: null });
    try {
      const res = await lookupParentWorkItems({ project, areaPath: areaPath || undefined, id: Number(trimmed) });
      setIdLookup({ loading: false, error: res.error ?? null, item: res.item ?? null });
    } catch (err: unknown) {
      setIdLookup({
        loading: false,
        error: err instanceof Error ? err.message : 'Could not look up that work item ID.',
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
              'rounded-sm border px-2.5 py-1 text-xs font-medium transition-colors',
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
              'rounded-sm border px-2.5 py-1 text-xs font-medium transition-colors',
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
                Found one eligible parent matching “{stem}” in this area path. Lock it only if you intend to attach this document under it:
              </p>
              <CandidateCard candidate={candidates[0]} selectedAreaPath={areaPath} isLocked={false} onSelect={lockParent} />
            </div>
          )}

          {!stemLookup.loading && candidates.length > 1 && (
            <div className="flex flex-col gap-1.5" data-testid="parent-suggestion-ambiguous">
              <Alert severity="warning">
                Found {candidates.length} eligible parents matching “{stem}” in this area path. Check hierarchy and area path below and select the exact ID.
              </Alert>
              {candidates.map((c) => (
                <CandidateCard key={c.id} candidate={c} selectedAreaPath={areaPath} isLocked={false} onSelect={lockParent} />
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
                <div className="w-48">
                  <TextField
                    label="Parent work item ID"
                    placeholder="e.g. 4210"
                    value={idInput}
                    onChange={(e) => setIdInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void handleLookupById();
                      }
                    }}
                    className="font-mono text-sm"
                    fullWidth
                  />
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => void handleLookupById()}
                  disabled={idLookup.loading || !idInput.trim()}
                  data-testid="lookup-parent-id-btn"
                >
                  {idLookup.loading ? <Spinner /> : <Search className="h-3.5 w-3.5" />}
                  Look up ID
                </Button>
              </div>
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
