// How a stored review tree is completed for reading.
import { buildExclusionChecker } from './diff-summary';
import { attachableFigureIds, type WritePlanEntry } from './write-plan';

// Read-time decoration of diff entries: `attachFigureIds` is the figures confirm() would attach for the entry (the server owns that rule, so the
// UI only displays it). Only an entry that would be written (action 'create', or already written by this job) and is not excluded (directly or through
// an ancestor) gets any; reuse, dedup_skip and excluded entries get []. Computed on every read and NEVER stored in the database.
export function decorateDiffForRead<T extends WritePlanEntry>(
  diff: T[],
  writtenLocalIds: Iterable<string>,
): (T & { attachFigureIds: string[] })[] {
  const written = new Set(writtenLocalIds);
  const isExcluded = buildExclusionChecker(diff);
  return diff.map((entry) => ({
    ...entry,
    attachFigureIds: !isExcluded(entry) && (entry.action === 'create' || written.has(entry.localId)) ? attachableFigureIds(entry) : [],
  }));
}

// A stored diff value (unknown, may be null) decorated for a response; anything that is not a diff array is returned as it is.
export function decorateStoredDiff(diff: unknown, writtenLocalIds: Iterable<string>): unknown {
  return Array.isArray(diff) ? decorateDiffForRead(diff as WritePlanEntry[], writtenLocalIds) : diff;
}
