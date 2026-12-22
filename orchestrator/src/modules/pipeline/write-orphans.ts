/**
 * Items an interrupted Write left in Azure DevOps without a record (BE-016 follow-up). performWrite records an item in CreatedItemMapping
 * only after Azure DevOps answers the create, so a stop or crash in between leaves an item nobody recorded, and the retry would create it
 * again. The retry looks for such items and keeps them: same type, exact title and area path as a planned item, created during this job's
 * Write, and recorded by no job.
 */

/** What the retry reads about an item found in Azure DevOps. */
export interface OrphanCandidate {
  id: number;
  type: string;
  title: string;
  areaPath: string;
  /** System.CreatedDate; null when Azure DevOps gave none (the item is then never taken). */
  createdAt: Date | null;
}

/** A planned item still to create; `type` is the real Azure DevOps type name, as sent by the create. */
export interface UnmappedEntry {
  localId: string;
  type: string;
  title: string;
}

// Azure DevOps stamps the creation with its own clock: a minute or two of difference from this server's must not hide an item the Write created first.
const CLOCK_SLACK_MS = 2 * 60_000;

const sameText = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/**
 * Pairs each planned item with at most one such item, oldest first, each item used once. Returns localId → Azure DevOps id.
 * `windowStart` is when this job's first Write started; `mappedAdoIds` holds every id some job has recorded.
 */
export function pairOrphans(
  entries: readonly UnmappedEntry[],
  candidates: readonly OrphanCandidate[],
  opts: { areaPath: string; windowStart: Date; mappedAdoIds: ReadonlySet<number> },
): Map<string, number> {
  const earliest = opts.windowStart.getTime() - CLOCK_SLACK_MS;
  const open = candidates
    .filter((c) => !opts.mappedAdoIds.has(c.id) && c.createdAt !== null && c.createdAt.getTime() >= earliest && sameText(c.areaPath, opts.areaPath))
    .sort((a, b) => (a.createdAt as Date).getTime() - (b.createdAt as Date).getTime() || a.id - b.id);
  const paired = new Map<string, number>();
  for (const entry of entries) {
    const index = open.findIndex((c) => sameText(c.type, entry.type) && c.title === entry.title);
    if (index === -1) continue;
    paired.set(entry.localId, open[index].id);
    open.splice(index, 1);
  }
  return paired;
}
