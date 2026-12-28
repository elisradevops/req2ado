// One entry of the duplicate index, as a Write and a reindex both store it.

export type DedupUpsertItem = { itemId: string; text: string; title: string; areaPath: string; typeCategory?: string; customerId?: string | null; parentPath?: string[] };

// One definition of what a created item contributes to the duplicate index, shared by confirm() and reindexDedup() so they cannot drift.
export function buildDedupUpsertItem(
  adoWorkItemId: number,
  entry: { title: string; description: string; type?: string; customerId?: string | null; statement?: string | null },
  areaPath: string,
  parentPath?: string[],
): DedupUpsertItem {
  // `type` is the kind (Epic / Feature / Requirement): a later check compares an item only with items of its own kind. The canonical
  // statement, when the item has one, is what is indexed (a later check compares statements, never trace lines); its Customer ID and
  // section path are kept for the duplicate judge (C4).
  return {
    itemId: String(adoWorkItemId),
    text: entry.statement || entry.description,
    title: entry.title,
    areaPath,
    ...(entry.type ? { typeCategory: entry.type } : {}),
    ...(entry.customerId ? { customerId: entry.customerId } : {}),
    ...(parentPath && parentPath.length > 0 ? { parentPath } : {}),
  };
}
