import { useEffect, useMemo, useState } from 'react';
import { ImageOff } from 'lucide-react';
import { getFigureFile } from '../api/jobs';
import type { WarningRecord } from '../utils/warnings';
import { Button } from '../ui/Button';
import { DescriptionMarkdown } from '../ui/Markdown';
import { Select } from '../ui/Select';
import type { DryRunDiffEntry } from './DiffTree';
import { UNATTACHED_ASSETS_KIND, unresolvedAssetIds, type AssetResolution } from '../utils/writeGate';

// The figures and tables of the document that no item carries (an 'assets_unattached' record of a canonical reading). Each one that may
// hold requirement content needs a decision before Write -- attach it to the item it belongs to, or mark it not needed -- and the server
// holds Write to the same rule. Each shows the original (the stored image, the table itself) and why it has no owner. A decision is
// stored with the job, so it is still there when the job is reopened, and it can be undone.

export type AssetDecision = 'attach' | 'not_needed' | 'undo';

interface Props {
  jobId: string;
  warnings: ReadonlyArray<WarningRecord | string>;
  diff: ReadonlyArray<DryRunDiffEntry>;
  onResolve: (assetId: string, decision: AssetDecision, targetLocalId: string | null) => Promise<void>;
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

export function UnattachedAssets({ jobId, warnings, diff, onResolve }: Props): React.ReactElement | null {
  const rows = useMemo(() => rowsOf(warnings), [warnings]);
  const open = useMemo(
    () =>
      warnings.reduce(
        (sum, warning) => sum + (typeof warning !== 'string' && warning.kind === UNATTACHED_ASSETS_KIND ? unresolvedAssetIds(warning).length : 0),
        0,
      ),
    [warnings],
  );
  // Items an asset can be attached to: written by this job (created), not left out.
  const targets = useMemo(() => diff.filter((entry) => entry.action === 'create' && !entry.excluded), [diff]);
  // An Epic and the Feature the projection adds under it share a title: the type tells them apart.
  const titleOf = useMemo(() => new Map(diff.map((entry) => [entry.localId, `${entry.title} (${entry.type})`])), [diff]);
  const [chosen, setChosen] = useState<Record<string, string>>({});
  const [working, setWorking] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (rows.length === 0) return null;

  async function decide(assetId: string, decision: AssetDecision, targetLocalId: string | null): Promise<void> {
    if (working) return;
    setWorking(assetId);
    setError(null);
    try {
      await onResolve(assetId, decision, targetLocalId);
    } catch {
      setError('The decision was not saved. Nothing changed. Try again.');
    } finally {
      setWorking(null);
    }
  }

  return (
    <section
      aria-label="Figures and tables not in any item"
      className="flex flex-col gap-3 rounded-md border border-warning-border bg-warning-soft p-3 text-sm"
      data-testid="unattached-assets"
    >
      <p className="font-semibold text-warning-ink">
        {open > 0
          ? `${open} ${open === 1 ? 'figure or table needs' : 'figures or tables need'} a decision before writing`
          : 'Every figure and table not in an item has a decision'}
      </p>
      <p className="text-ink-2">
        No item of the reading contains these, so none was attached by guess. Attach each one to the item it belongs to, or mark it not
        needed. Nothing is lost either way: the original stays with the job.
      </p>
      {error && (
        <p role="alert" className="text-danger-ink">
          {error}
        </p>
      )}
      <ul className="flex flex-col gap-3">
        {rows.map((row) => {
          const label = row.kind === 'figure' ? `Figure ${row.id}` : row.caption ? `Table: ${row.caption}` : `Table ${row.id}`;
          const busy = working === row.id;
          return (
            <li key={row.id} className="flex flex-col gap-2 rounded-md border border-hairline bg-surface p-2" data-testid={`unattached-asset-${row.id}`}>
              <p className="font-medium text-ink-1">
                {label}
                {row.decorative && <span className="ml-2 text-ink-3">(judged decorative: no decision needed)</span>}
              </p>
              <p className="text-ink-2">{row.why}</p>
              {row.kind === 'figure' ? (
                <FigurePreview jobId={jobId} figureId={row.id} />
              ) : row.tableHtml ? (
                <div className="max-h-48 overflow-auto">
                  <DescriptionMarkdown>{row.tableHtml}</DescriptionMarkdown>
                </div>
              ) : null}
              {row.resolution ? (
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-ink-1" data-testid={`unattached-asset-${row.id}-decision`}>
                    {row.resolution.decision === 'attached'
                      ? `Attached to “${titleOf.get(row.resolution.targetLocalId ?? '') ?? row.resolution.targetLocalId}”.`
                      : 'Marked not needed. It is not written.'}
                  </span>
                  <Button size="sm" variant="outline" disabled={busy} onClick={() => void decide(row.id, 'undo', null)}>
                    Undo
                  </Button>
                </div>
              ) : (
                <div className="flex flex-wrap items-end gap-2">
                  <Select
                    label="Attach to"
                    value={chosen[row.id] ?? ''}
                    onChange={(event) => setChosen((prev) => ({ ...prev, [row.id]: event.target.value }))}
                  >
                    <option value="">Choose an item</option>
                    {targets.map((entry) => (
                      <option key={entry.localId} value={entry.localId}>
                        {titleOf.get(entry.localId)}
                      </option>
                    ))}
                  </Select>
                  <Button size="sm" disabled={busy || !chosen[row.id]} onClick={() => void decide(row.id, 'attach', chosen[row.id] ?? null)}>
                    Attach
                  </Button>
                  <Button size="sm" variant="outline" disabled={busy} onClick={() => void decide(row.id, 'not_needed', null)}>
                    Not needed
                  </Button>
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
