import { useEffect, useMemo, useRef, useState } from 'react';
import { Image as ImageIcon, Table2 } from 'lucide-react';
import { cn } from '../../../lib/cn';
import { Button } from '../../../ui/Button';
import { Checkbox } from '../../../ui/Checkbox';
import { Chip } from '../../../ui/Chip';
import { Select } from '../../../ui/Select';
import { decisionTargets, type WizardStep } from '../../../utils/reviewWizard';
import { isExcludedWithAncestors } from '../../../utils/reviewQueue';
import type { WarningRecord } from '../../../utils/warnings';
import { UNATTACHED_ASSETS_KIND, type AssetResolution } from '../../../utils/writeGate';
import type { DryRunDiffEntry } from '../../DiffTree';
import { AssetPreviewPopover, type PreviewAsset } from '../AssetPreviewPopover';
import { FigureImage } from '../../FigureImage';
import { useSeenOnce } from '../../../hooks/useSeenOnce';
import { DecidedList, type DecidedItem } from '../DecidedList';
import { DoThisNowCard } from '../DoThisNowCard';
import { HEADINGS_HIDE, ROW_STACKS } from '../rowLayout';
import { useRowSelection } from '../useRowSelection';
import type { WizardDecision } from '../useWizardDecisions';
import { DECISION_MEANING, DECISION_VARIANT, MEANING_TONE, decidedLabel, decisionButtonLabel, nowCardText } from '../wizardLabels';
import { DECISION_ICON, TONE_CHIP } from '../wizardVisuals';

// Step "Figures and tables to place" (plan P3 U1, decisions 6 and 17): one row per figure or table no item carries, each with a thumbnail that
// opens its preview, its kind, title and why, and a "Goes to" picker. The picker starts on the server's suggestion (the item just before it in
// the document) when that item is still written by this job; null means no suggestion. Nothing is attached until Attach, which sends only the
// rows that have an item. Mark not needed covers every open row (or the selected ones). Every decision is undone from Decided.

// Why a figure or table has no item, as the reviewer reads it (the record's `where` codes; the same sentences as UnattachedAssets).
const WHY: Record<string, string> = {
  left_out: 'It is in a part of the document the reading left out (cover, contents, page furniture).',
  document_context: 'It is in text that describes the whole document, not one section.',
  not_in_reading: 'No requirement or section of the reading contains it.',
  position_unknown: 'The file does not say where it is placed (a floating or unanchored image).',
  in_table_unowned: 'It is inside a table row that no item contains.',
  container_left_out: 'Its section holds no requirement, so it is not written as an item (front matter, a reference list, a matrix).',
};

// Where an unattached figure or table is, as ingestion recorded it (assets_unattached detail.asset_places): never guessed, so any part may be null.
interface AssetPlace {
  page: number | null;
  section: string | null;
  caption: string | null;
}

// "Page 11 · under "Grinding"" (the prototype's figures row), with only the parts the file gave; undefined when it gave none.
function placeText(place: AssetPlace | undefined): string | undefined {
  if (!place) return undefined;
  const parts = [place.page != null ? `Page ${place.page}` : null, place.section ? `under "${place.section}"` : null].filter(Boolean);
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

interface AssetInfo extends PreviewAsset {
  resolution: AssetResolution | undefined;
}

function assetsOf(warnings: ReadonlyArray<WarningRecord | string>): Map<string, AssetInfo> {
  const assets = new Map<string, AssetInfo>();
  for (const warning of warnings) {
    if (typeof warning === 'string' || warning.kind !== UNATTACHED_ASSETS_KIND) continue;
    const detail = warning.detail ?? {};
    const where = (detail.where ?? {}) as Record<string, string>;
    const resolutions = (detail.resolutions ?? {}) as Record<string, AssetResolution>;
    const html = (detail.table_html ?? {}) as Record<string, string>;
    const captions = (detail.table_captions ?? {}) as Record<string, string>;
    const places = (detail.asset_places ?? {}) as Record<string, AssetPlace | undefined>;
    const add = (id: unknown, kind: 'figure' | 'table') => {
      if (typeof id !== 'string') return;
      const place = places[id];
      const caption = (kind === 'table' ? captions[id] : undefined) ?? place?.caption ?? undefined;
      assets.set(id, {
        id,
        kind,
        title: kind === 'figure' ? (caption ?? `Figure ${id}`) : caption ? `Table: ${caption}` : `Table ${id}`,
        why: WHY[where[id]] ?? WHY.not_in_reading,
        place: placeText(place),
        tableHtml: kind === 'table' ? (html[id] ?? null) : null,
        resolution: resolutions[id],
      });
    };
    for (const id of (detail.figure_ids as unknown[]) ?? []) add(id, 'figure');
    for (const id of (detail.table_ids as unknown[]) ?? []) add(id, 'table');
  }
  return assets;
}

const targetLabel = (entry: DryRunDiffEntry) => `${entry.customerId ? `${entry.customerId} · ` : ''}${entry.title} (${entry.type})`;

export function AssetsStep({
  jobId,
  step,
  warnings,
  diff,
  leftOutIds,
  suggestions,
  busy,
  decide,
}: {
  jobId: string;
  step: WizardStep;
  warnings: ReadonlyArray<WarningRecord | string>;
  diff: ReadonlyArray<DryRunDiffEntry>;
  leftOutIds: ReadonlySet<string>;
  // The server's suggested item per asset (GET jobs/:id assetSuggestions); null or absent: no suggestion.
  suggestions: Readonly<Record<string, string | null>>;
  busy: boolean;
  decide: (request: WizardDecision) => Promise<boolean>;
}): React.ReactElement {
  const assets = useMemo(() => assetsOf(warnings), [warnings]);
  const titleOf = useMemo(() => new Map(diff.map((entry) => [entry.localId, entry.title] as const)), [diff]);

  // Items a figure can go to: written by this job (created), not left out, nor under a branch left out.
  const eligible = useMemo(() => {
    const byId = new Map(diff.map((entry) => [entry.localId, entry] as const));
    const cache = new Map<string, boolean>();
    return diff.filter((entry) => entry.action === 'create' && !leftOutIds.has(entry.localId) && !isExcludedWithAncestors(entry, byId, cache));
  }, [diff, leftOutIds]);
  const eligibleIds = useMemo(() => new Set(eligible.map((entry) => entry.localId)), [eligible]);

  // The item each row goes to, as picked here; absent = the suggestion.
  const [picked, setPicked] = useState<Record<string, string>>({});
  const suggestionOf = (id: string) => {
    const suggested = suggestions[id];
    return suggested && eligibleIds.has(suggested) ? suggested : '';
  };
  const targetOf = (id: string) => (id in picked && eligibleIds.has(picked[id]) ? picked[id] : id in picked ? '' : suggestionOf(id));

  // The open preview, if any. The ref lets a closing preview know another one is taking over (Previous / Next keep focus there).
  const [previewId, setPreviewId] = useState<string | null>(null);
  const previewRef = useRef<string | null>(null);
  const showPreview = (id: string | null) => {
    previewRef.current = id;
    setPreviewId(id);
  };
  const keepFocus = () => previewRef.current !== null;
  const openIds = useMemo(() => step.rows.filter((row) => row.status === 'open' && assets.has(row.id)).map((row) => row.id), [step.rows, assets]);
  const selection = useRowSelection(openIds, (id) => showPreview(id));
  const targets = decisionTargets(openIds, selection.selected);
  const selectedCount = selection.selected.size;
  const withTarget = targets.flatMap((id) => {
    const target = targetOf(id);
    return target ? [{ assetId: id, targetLocalId: target }] : [];
  });

  const previewOpen = previewId !== null && openIds.includes(previewId);

  // Scrolling the list closes the preview (decision 17); a scroll inside the preview itself does not.
  useEffect(() => {
    if (!previewOpen) return;
    const onScroll = (event: Event) => {
      const target = event.target;
      if (target instanceof Element && target.closest('[data-asset-preview]')) return;
      showPreview(null);
    };
    window.addEventListener('scroll', onScroll, true);
    return () => window.removeEventListener('scroll', onScroll, true);
  }, [previewOpen]);

  const run = (request: WizardDecision) => {
    void decide(request).then((ok) => {
      if (ok) selection.clear();
    });
  };

  const decided: DecidedItem[] = step.rows
    .filter((row) => row.status !== 'open')
    .flatMap((row): DecidedItem[] => {
      const asset = assets.get(row.id);
      if (!asset?.resolution) return [];
      const attached = asset.resolution.decision === 'attached';
      const kind = attached ? 'attach' : 'notneeded';
      const target = asset.resolution.targetLocalId ?? '';
      return [
        {
          id: row.id,
          title: asset.title,
          label: attached ? `Attached to ${titleOf.get(target) ?? target}` : decidedLabel('notneeded'),
          tone: MEANING_TONE[DECISION_MEANING[kind]],
          earlier: false,
          onUndo: () => void decide({ decision: 'asset_undo', assetIds: [row.id] }),
        },
      ];
    });

  const card = nowCardText('figures', openIds.length, selectedCount);
  const AttachIcon = DECISION_ICON.attach;
  const NotNeededIcon = DECISION_ICON.notneeded;

  return (
    <div className="flex flex-col gap-3">
      {openIds.length > 0 && (
        <DoThisNowCard title={card.title} hint={card.hint}>
          <Button size="sm" variant={DECISION_VARIANT.attach} disabled={busy || withTarget.length === 0} onClick={() => run({ decision: 'attach_asset', items: withTarget })}>
            <AttachIcon className="h-4 w-4" aria-hidden="true" />
            {withTarget.length === 0 ? 'Attach' : decisionButtonLabel('attach', withTarget.length, selectedCount > 0 ? withTarget.length : 0)}
          </Button>
          <Button size="sm" variant={DECISION_VARIANT.notneeded} disabled={busy || targets.length === 0} onClick={() => run({ decision: 'asset_not_needed', assetIds: targets })}>
            <NotNeededIcon className="h-4 w-4" aria-hidden="true" />
            {decisionButtonLabel('notneeded', targets.length, selectedCount)}
          </Button>
        </DoThisNowCard>
      )}

      {openIds.length > 0 && (
        <div role="grid" aria-label="Figures and tables" aria-multiselectable="true" className="flex flex-col">
          <div role="row" className={cn('flex items-center gap-3 px-5 pb-1.5 text-meta font-semibold text-ink-3', HEADINGS_HIDE)}>
            <span role="columnheader" className="w-[15px]">
              <span className="sr-only">Selected</span>
            </span>
            <span role="columnheader" className="w-[88px]">
              <span className="sr-only">Preview</span>
            </span>
            <span role="columnheader" className="min-w-0 flex-1">
              Figure or table
            </span>
            <span role="columnheader" className="w-[280px]">
              Goes to
            </span>
          </div>
          {openIds.map((id, index) => {
            const asset = assets.get(id)!;
            const rowProps = selection.rowProps(id);
            const target = targetOf(id);
            const note = !target ? '' : id in picked && picked[id] !== suggestionOf(id) ? 'Chosen by you.' : 'Suggested: the item just before it in the document.';
            const Thumb = asset.kind === 'figure' ? ImageIcon : Table2;
            return (
              <div
                key={id}
                role="row"
                data-testid={`wizard-row-${id}`}
                {...rowProps}
                className={cn(
                  'hoverable-row flex cursor-pointer items-center gap-3 border-t border-hairline px-5 py-2.5 text-sm focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent',
                  ROW_STACKS,
                  rowProps['aria-selected'] && 'bg-accent-soft',
                )}
              >
                <span role="gridcell">
                  <Checkbox checked={rowProps['aria-selected']} onCheckedChange={() => selection.toggle(id)} ariaLabel={`Select ${asset.title}`} tabIndex={-1} />
                </span>
                <ThumbCell figureId={asset.kind === 'figure' ? id : null} jobId={jobId} title={asset.title} glyph={<Thumb className="h-6 w-6 text-ink-3" aria-hidden="true" />}>
                  {(thumb) => (
                  <AssetPreviewPopover
                    jobId={jobId}
                    asset={asset}
                    open={previewId === id}
                    position={{ index: index + 1, count: openIds.length }}
                    onOpenChange={(open) => showPreview(open ? id : null)}
                    onPrevious={() => index > 0 && showPreview(openIds[index - 1])}
                    onNext={() => index < openIds.length - 1 && showPreview(openIds[index + 1])}
                    keepFocus={keepFocus}
                  >
                    {thumb}
                  </AssetPreviewPopover>
                  )}
                </ThumbCell>
                <span role="gridcell" className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="flex min-w-0 items-start gap-2">
                    <Chip className={TONE_CHIP.info}>{asset.kind === 'figure' ? 'Figure' : 'Table'}</Chip>
                    <span className="min-w-0 break-words font-semibold text-ink-1">{asset.title}</span>
                  </span>
                  {asset.place && <span className="text-meta text-ink-2">{asset.place}</span>}
                  <span className="text-meta text-ink-3">{asset.why}</span>
                </span>
                <span role="gridcell" className="flex w-[280px] flex-none flex-col gap-0.5">
                  <Select aria-label={`Goes to, for ${asset.title}`} value={target} onChange={(event) => setPicked((prev) => ({ ...prev, [id]: event.target.value }))} fullWidth wrap>
                    <option value="">Choose an item…</option>
                    {eligible.map((entry) => (
                      <option key={entry.localId} value={entry.localId}>
                        {targetLabel(entry)}
                      </option>
                    ))}
                  </Select>
                  {note && <span className="break-words text-meta text-ink-3">{note}</span>}
                </span>
              </div>
            );
          })}
        </div>
      )}

      <DecidedList items={decided} busy={busy} />
    </div>
  );
}

// The row's thumbnail cell: a figure's real image, fetched once the row scrolls into view (owner, 2026-12-24), never for every row on step
// open; a table keeps its glyph (no rendered preview of it exists).
function ThumbCell({
  figureId,
  jobId,
  title,
  glyph,
  children,
}: {
  figureId: string | null;
  jobId: string;
  title: string;
  glyph: React.ReactNode;
  children: (thumb: React.ReactNode) => React.ReactNode;
}): React.ReactElement {
  const [ref, seen] = useSeenOnce<HTMLSpanElement>();
  return (
    <span role="gridcell" className="flex-none" ref={figureId ? ref : undefined}>
      {children(figureId ? <FigureImage jobId={jobId} figureId={figureId} active={seen} alt={title} thumbnail={{ fallback: glyph }} /> : glyph)}
    </span>
  );
}
