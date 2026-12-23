import { buildExclusionChecker } from './diff-summary';

// The figure's suggested item (review wizard decision 6): the "Goes to" picker of a figure or table no item carries (an 'assets_unattached'
// record) starts on the item the document places just before it. Every loader numbers blocks b0, b1, ... in document order, so the figure's
// block (detail.figure_blocks) is compared with each item's last block (sourceRef.lastBlockId, else blockId): the target is the Requirement
// with the nearest block at or before the figure's, or any item when no Requirement qualifies. Only an item a figure can be attached to is
// a candidate: not left out (itself or through a parent) and not an item that already exists (review-mutators resolveAssets refuses both).
// null when there is no such item, or no block: a figure the loader could not place (ingestion writes null), and every table (the record
// holds no block for a table). Pure.

interface SuggestionRecord {
  kind?: string;
  detail?: Record<string, unknown>;
}

interface SuggestionEntry {
  localId: string;
  parentLocalId: string | null;
  type: string;
  action?: string;
  excluded?: boolean;
  sourceRef?: { blockId?: string | null; lastBlockId?: string | null } | null;
}

function blockIndex(blockId: unknown): number | null {
  if (typeof blockId !== 'string') return null;
  const match = /^b(\d+)$/.exec(blockId);
  return match ? Number(match[1]) : null;
}

function stringIds(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : [];
}

export function suggestAssetTargets(record: SuggestionRecord, diff: SuggestionEntry[]): Record<string, string | null> {
  const detail = record.detail ?? {};
  const figureBlocks = (detail.figure_blocks ?? {}) as Record<string, unknown>;
  // An item with no block of its own (a requirement read from a table row carries its table's place): ingestion's position for it, half
  // a block after the last block at or before its table (integration._item_positions), so it sorts between the blocks around the table.
  const itemPositions = (detail.item_positions ?? {}) as Record<string, unknown>;
  const positionOf = (entry: SuggestionEntry): number | null => {
    const own = blockIndex(entry.sourceRef?.lastBlockId ?? entry.sourceRef?.blockId);
    if (own !== null) return own;
    const position = itemPositions[entry.localId];
    return typeof position === 'number' && Number.isFinite(position) ? position : null;
  };
  const isLeftOut = buildExclusionChecker(diff);
  const candidates = diff
    .filter((entry) => entry.action !== 'reuse' && entry.action !== 'dedup_skip' && !isLeftOut(entry))
    .map((entry) => ({ entry, index: positionOf(entry) }))
    .filter((c): c is { entry: SuggestionEntry; index: number } => c.index !== null);
  const requirements = candidates.filter((c) => c.entry.type === 'Requirement');

  const nearestBefore = (pool: typeof candidates, at: number): string | null => {
    let best: (typeof candidates)[number] | null = null;
    for (const c of pool) if (c.index <= at && (best === null || c.index >= best.index)) best = c;
    return best?.entry.localId ?? null;
  };

  const suggestions: Record<string, string | null> = {};
  for (const figureId of stringIds(detail.figure_ids)) {
    const at = blockIndex(figureBlocks[figureId]);
    suggestions[figureId] = at === null ? null : (nearestBefore(requirements, at) ?? nearestBefore(candidates, at));
  }
  for (const tableId of stringIds(detail.table_ids)) suggestions[tableId] = null;
  return suggestions;
}
