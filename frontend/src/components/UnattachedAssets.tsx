import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronRight, ImageOff } from 'lucide-react';
import { getFigureFile } from '../api/jobs';
import type { WarningRecord } from '../utils/warnings';
import { cn } from '../lib/cn';
import { Button } from '../ui/Button';
import { DescriptionMarkdown } from '../ui/Markdown';
import { Select } from '../ui/Select';
import { isExcludedWithAncestors } from '../utils/reviewQueue';
import type { DryRunDiffEntry } from './DiffTree';
import { UNATTACHED_ASSETS_KIND, unresolvedAssetIds, type AssetResolution } from '../utils/writeGate';

// The figures and tables of the document that no item carries (an 'assets_unattached' record of a canonical reading). Each one that may
// hold requirement content needs a decision before Write: attach it to the item it belongs to, or mark it not needed, and the server
// holds Write to the same rule. Previews load on demand so the tree stays first and opening many figures triggers no request burst.

export type AssetDecision = 'attach' | 'not_needed' | 'undo';

interface Props {
  jobId: string;
  warnings: ReadonlyArray<WarningRecord | string>;
  diff: ReadonlyArray<DryRunDiffEntry>;
  onResolve: (assetId: string, decision: AssetDecision, targetLocalId: string | null) => Promise<void>;
  foldable?: boolean;
  openRequest?: number;
  onJumpToNode?: (localId: string) => void;
}

// Why an asset has no owner, as the reviewer reads it (the record's `where` codes).
const WHY: Record<string, string> = {
  left_out: 'It is in a part of the document the reading left out (cover, contents, page furniture).',
  document_context: 'It is in text that describes the whole document, not one section.',
  not_in_reading: 'No requirement or section of the reading contains it.',
  position_unknown: 'The file does not say where it is placed (a floating or unanchored image).',
  in_table_unowned: 'It is inside a table row that no item contains.',
  container_left_out: 'Its section holds no requirement, so it is not written as an item (front matter, a reference list, a matrix).',
};

interface AssetRow {
  id: string;
  kind: 'figure' | 'table';
  why: string;
  decorative: boolean;
  caption: string | null;
  tableHtml: string | null;
  resolution: AssetResolution | undefined;
}

function rowsOf(warnings: ReadonlyArray<WarningRecord | string>): AssetRow[] {
  const rows: AssetRow[] = [];
  for (const warning of warnings) {
    if (typeof warning === 'string' || warning.kind !== UNATTACHED_ASSETS_KIND) continue;
    const detail = (warning.detail ?? {}) as Record<string, unknown>;
    const where = (detail.where ?? {}) as Record<string, string>;
    const relevance = (detail.relevance ?? {}) as Record<string, string>;
    const resolutions = (detail.resolutions ?? {}) as Record<string, AssetResolution>;
    const html = (detail.table_html ?? {}) as Record<string, string>;
    const captions = (detail.table_captions ?? {}) as Record<string, string>;
    const add = (id: unknown, kind: 'figure' | 'table'): void => {
      if (typeof id !== 'string') return;
      rows.push({
        id,
        kind,
        why: WHY[where[id]] ?? WHY.not_in_reading,
        decorative: relevance[id] === 'decorative',
        caption: kind === 'table' ? (captions[id] ?? null) : null,
        tableHtml: kind === 'table' ? (html[id] ?? null) : null,
        resolution: resolutions[id],
      });
    };
    for (const id of (detail.figure_ids as unknown[]) ?? []) add(id, 'figure');
    for (const id of (detail.table_ids as unknown[]) ?? []) add(id, 'table');
  }
  return rows;
}

function FigurePreview({ jobId, figureId }: { jobId: string; figureId: string }): React.ReactElement {
  const [url, setUrl] = useState<string | null>(null);
  const [missing, setMissing] = useState(false);
  useEffect(() => {
    let cancelled = false;
    let created: string | null = null;
    getFigureFile(jobId, figureId)
      .then((blob) => {
        if (cancelled) return;
        if (!blob) {
          setMissing(true);
          return;
        }
        created = URL.createObjectURL(blob);
        setUrl(created);
      })
      .catch(() => {
        if (!cancelled) setMissing(true);
      });
    return () => {
      cancelled = true;
      if (created) URL.revokeObjectURL(created);
    };
  }, [jobId, figureId]);
  if (missing) {
    return (
      <p className="flex items-center gap-2 text-ink-3">
        <ImageOff className="h-4 w-4" aria-hidden="true" /> The image could not be shown.
      </p>
    );
  }
  return url ? (
    <img src={url} alt={`Figure ${figureId} from the document`} className="max-h-40 max-w-full rounded-md border border-hairline object-contain" />
  ) : (
    <p className="text-ink-3">Loading the image…</p>
  );
}

export function UnattachedAssets({
  jobId,
  warnings,
  diff,
  onResolve,
  foldable = false,
  openRequest,
  onJumpToNode,
}: Props): React.ReactElement | null {
  const rows = useMemo(() => rowsOf(warnings), [warnings]);
  const open = useMemo(
    () =>
      warnings.reduce(
        (sum, warning) => sum + (typeof warning !== 'string' && warning.kind === UNATTACHED_ASSETS_KIND ? unresolvedAssetIds(warning).length : 0),
        0,
      ),
    [warnings],
  );
  const actionableRows = useMemo(() => rows.filter((row) => !row.decorative && !row.resolution), [rows]);
  const settledRows = useMemo(() => rows.filter((row) => row.decorative || Boolean(row.resolution)), [rows]);
  const openTables = actionableRows.filter((row) => row.kind === 'table').length;
  const openFigures = actionableRows.filter((row) => row.kind === 'figure').length;

  const sectionRef = useRef<HTMLElement>(null);
  const headerBtnRef = useRef<HTMLButtonElement>(null);
  const [panelOpen, setPanelOpen] = useState(false);
  const [openPreviews, setOpenPreviews] = useState<Record<string, boolean>>({});
  const [chosen, setChosen] = useState<Record<string, string>>({});
  const [working, setWorking] = useState<string | null>(null);
  const [errorsByAsset, setErrorsByAsset] = useState<Record<string, string>>({});
  const refocusAfterFailureRef = useRef<string | null>(null);
  useEffect(() => {
    const action = refocusAfterFailureRef.current;
    if (working || !action) return;
    refocusAfterFailureRef.current = null;
    document.querySelector<HTMLElement>(`[data-asset-action="${CSS.escape(action)}"]`)?.focus();
  }, [working]);

  // "Fix N items" opens the panel and moves focus to its first undecided field. The focus step runs in an effect after the render
  // that opened the panel, not a fixed number of frames later: two animation frames were sometimes too early on a busy page, and
  // focus landed on the panel's header (seen 2 runs in 10 of the keyboard audit) instead of the field that needs a decision.
  const [focusFirstTick, setFocusFirstTick] = useState(0);
  useEffect(() => {
    if (!openRequest || openRequest <= 0) return;
    setPanelOpen(true);
    setFocusFirstTick((tick) => tick + 1);
  }, [openRequest]);
  useEffect(() => {
    if (focusFirstTick === 0) return;
    sectionRef.current?.scrollIntoView?.({ block: 'nearest' });
    const firstSelect = sectionRef.current?.querySelector<HTMLElement>('[id^="unattached-asset-select-"]');
    (firstSelect ?? headerBtnRef.current ?? sectionRef.current)?.focus();
  }, [focusFirstTick]);

  // Items an asset can be attached to: written by this job (created), neither excluded nor under an excluded branch.
  const { targets, titleOf } = useMemo(() => {
    const byId = new Map(diff.map((entry) => [entry.localId, entry]));
    const excludedCache = new Map<string, boolean>();
    const eligible = diff.filter((entry) => entry.action === 'create' && !isExcludedWithAncestors(entry, byId, excludedCache));

    const baseLabel = (entry: DryRunDiffEntry): string => {
      const prefix = entry.customerId ? `${entry.customerId} · ` : '';
      const parent = entry.parentLocalId ? byId.get(entry.parentLocalId) : undefined;
      const parentSuffix = parent ? ` in ${parent.customerId ? `${parent.customerId} ` : ''}${parent.title}` : '';
      return `${prefix}${entry.title} (${entry.type})${parentSuffix}`;
    };

    const counts = new Map<string, number>();
    const rawLabels = new Map<string, string>();
    for (const entry of diff) {
      const label = baseLabel(entry);
      rawLabels.set(entry.localId, label);
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }

    const seen = new Map<string, number>();
    const labels = new Map<string, string>();
    for (const entry of diff) {
      const label = rawLabels.get(entry.localId)!;
      if ((counts.get(label) ?? 0) > 1) {
        const nextIdx = (seen.get(label) ?? 0) + 1;
        seen.set(label, nextIdx);
        labels.set(entry.localId, `${label} #${nextIdx}`);
      } else {
        labels.set(entry.localId, label);
      }
    }
    return { targets: eligible, titleOf: labels };
  }, [diff]);

  if (rows.length === 0) return null;

  async function decide(assetId: string, decision: AssetDecision, targetLocalId: string | null): Promise<void> {
    if (working) return;
    const actionIdx = actionableRows.findIndex((r) => r.id === assetId);
    const remaining = actionableRows.filter((r) => r.id !== assetId);
    setWorking(assetId);
    setErrorsByAsset((prev) => {
      if (!(assetId in prev)) return prev;
      const next = { ...prev };
      delete next[assetId];
      return next;
    });
    try {
      await onResolve(assetId, decision, targetLocalId);
      if (decision === 'attach' || decision === 'not_needed') {
        const nextRow = remaining.length > 0 ? remaining[Math.min(Math.max(actionIdx, 0), remaining.length - 1)] : null;
        requestAnimationFrame(() => {
          if (nextRow) {
            document.getElementById(`unattached-asset-select-${nextRow.id}`)?.focus();
          } else {
            headerBtnRef.current?.focus();
          }
        });
      }
    } catch {
      setErrorsByAsset((prev) => ({
        ...prev,
        [assetId]: 'The decision was not saved. Nothing changed. Try again.',
      }));
      // The pressed button was disabled while saving, which dropped focus to the page. The effect below puts it back once the
      // button is enabled again, so a keyboard user can retry with the same key.
      refocusAfterFailureRef.current = `${assetId}:${decision}`;
    } finally {
      setWorking(null);
    }
  }

  function renderAssetRow(row: AssetRow): React.ReactElement {
    const label = row.kind === 'figure' ? `Figure ${row.id}` : row.caption ? `Table: ${row.caption}` : `Table ${row.id}`;
    // Every row waits while one decision saves: a click on another row was dropped without a sign (finding 2026-12-14), so its
    // buttons show as unavailable until the save ends instead of looking as if they worked.
    const busy = working !== null;
    const previewOpen = Boolean(openPreviews[row.id]);
    const hasPreview = row.kind === 'figure' || Boolean(row.tableHtml);
    const rowError = errorsByAsset[row.id];

    return (
      <li key={row.id} className="flex flex-col gap-2 rounded-md border border-hairline bg-surface p-2.5" data-testid={`unattached-asset-${row.id}`}>
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <p className="font-medium text-ink-1">
              {label}
              {row.decorative && <span className="ml-2 text-xs font-normal text-ink-3">(judged decorative: no decision needed)</span>}
            </p>
            <p className="mt-0.5 text-xs text-ink-2">{row.why}</p>
          </div>
          {hasPreview && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              aria-expanded={previewOpen}
              data-testid={`preview-toggle-${row.id}`}
              className="max-md:min-h-11"
              onClick={() => setOpenPreviews((prev) => ({ ...prev, [row.id]: !prev[row.id] }))}
            >
              {previewOpen ? (row.kind === 'figure' ? 'Hide image' : 'Hide table') : row.kind === 'figure' ? 'Preview image' : 'Preview table'}
            </Button>
          )}
        </div>
        {previewOpen &&
          (row.kind === 'figure' ? (
            <FigurePreview jobId={jobId} figureId={row.id} />
          ) : row.tableHtml ? (
            <div className="max-h-48 overflow-auto">
              <DescriptionMarkdown>{row.tableHtml}</DescriptionMarkdown>
            </div>
          ) : null)}
        {row.resolution ? (
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-ink-1" data-testid={`unattached-asset-${row.id}-decision`}>
              {row.resolution.decision === 'attached'
                ? `Attached to “${titleOf.get(row.resolution.targetLocalId ?? '') ?? row.resolution.targetLocalId}”.`
                : 'Marked not needed. It is not written.'}
            </span>
            {row.resolution.decision === 'attached' && row.resolution.targetLocalId && onJumpToNode && (
              <Button size="sm" variant="ghost" className="max-md:min-h-11" onClick={() => onJumpToNode(row.resolution!.targetLocalId!)}>
                Show in tree
              </Button>
            )}
            <Button size="sm" variant="outline" className="max-md:min-h-11" disabled={busy} data-asset-action={`${row.id}:undo`} onClick={() => void decide(row.id, 'undo', null)}>
              Undo
            </Button>
          </div>
        ) : (
          <div className="flex flex-wrap items-end gap-2">
            <Select
              label="Attach to"
              value={chosen[row.id] ?? ''}
              id={`unattached-asset-select-${row.id}`}
              onChange={(event) => setChosen((prev) => ({ ...prev, [row.id]: event.target.value }))}
            >
              <option value="">Choose an item</option>
              {targets.map((entry) => (
                <option key={entry.localId} value={entry.localId}>
                  {titleOf.get(entry.localId)}
                </option>
              ))}
            </Select>
            <Button size="sm" className="max-md:min-h-11" disabled={busy || !chosen[row.id]} data-asset-action={`${row.id}:attach`} onClick={() => void decide(row.id, 'attach', chosen[row.id] ?? null)}>
              Attach
            </Button>
            <Button size="sm" variant="outline" className="max-md:min-h-11" disabled={busy} data-asset-action={`${row.id}:not_needed`} onClick={() => void decide(row.id, 'not_needed', null)}>
              Not needed
            </Button>
          </div>
        )}
        {rowError && (
          <p role="alert" className="text-xs text-danger-ink" data-testid={`unattached-asset-${row.id}-error`}>
            {rowError}
          </p>
        )}
      </li>
    );
  }

  const countParts = [
    openTables > 0 ? `${openTables} ${openTables === 1 ? 'table' : 'tables'}` : '',
    openFigures > 0 ? `${openFigures} ${openFigures === 1 ? 'image' : 'images'}` : '',
  ].filter(Boolean);
  const summaryText =
    open > 0
      ? `${countParts.join(', ')}${settledRows.length > 0 ? ` · ${settledRows.length} decided or decorative` : ''}`
      : `${settledRows.length} total`;

  const expanded = !foldable || panelOpen;

  return (
    <section
      ref={sectionRef}
      id="unattached-assets"
      tabIndex={-1}
      aria-label="Figures and tables not in any item"
      className={cn(
        'flex flex-col gap-3 rounded-md border p-3 text-sm outline-none',
        open > 0 ? 'border-warning-border bg-warning-soft' : 'border-hairline bg-surface',
      )}
      data-testid="unattached-assets"
    >
      {foldable ? (
        <button
          ref={headerBtnRef}
          type="button"
          onClick={() => setPanelOpen((v) => !v)}
          aria-expanded={panelOpen}
          className="flex w-full flex-wrap items-center gap-x-2.5 gap-y-1 text-left max-md:min-h-11"
        >
          <ChevronRight
            aria-hidden="true"
            className={cn('h-4 w-4 flex-none text-ink-3 transition-transform duration-fast ease-out', panelOpen && 'rotate-90')}
          />
          <span className={cn('font-semibold', open > 0 ? 'text-warning-ink' : 'text-ink-1')}>
            {open > 0
              ? `${open} ${open === 1 ? 'figure or table needs' : 'figures or tables need'} a decision before writing`
              : 'Every figure and table not in an item has a decision'}
          </span>
          <span className="ml-auto text-xs text-ink-2">{summaryText}</span>
        </button>
      ) : (
        <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
          <p className={cn('font-semibold', open > 0 ? 'text-warning-ink' : 'text-ink-1')}>
            {open > 0
              ? `${open} ${open === 1 ? 'figure or table needs' : 'figures or tables need'} a decision before writing`
              : 'Every figure and table not in an item has a decision'}
          </p>
          <span className="ml-auto text-xs text-ink-2">{summaryText}</span>
        </div>
      )}

      {expanded && (
        <div className={cn('flex flex-col gap-3', foldable && 'max-h-[26rem] overflow-y-auto pr-1')}>
          <p className="text-xs text-ink-2">
            No item of the reading contains these, so none was attached by guess. Attach each one to the item it belongs to, or mark it not needed.
          </p>
          {actionableRows.length > 0 && <ul className="flex flex-col gap-2.5">{actionableRows.map(renderAssetRow)}</ul>}
          {settledRows.length > 0 && (
            <details open={!foldable || actionableRows.length === 0} className="rounded-sm border border-hairline bg-surface-alt px-2.5 py-2">
              <summary className="cursor-pointer text-xs font-medium text-ink-2">
                Decided and decorative ({settledRows.length})
              </summary>
              <ul className="mt-2 flex flex-col gap-2.5">{settledRows.map(renderAssetRow)}</ul>
            </details>
          )}
        </div>
      )}
    </section>
  );
}
