import { Chip } from '../ui/Chip';
import { cn } from '../lib/cn';
import type { FolderTreeEntry } from '../api/kb';

// Shared status chip for the KB explorer's list and detail panes. An
// IngestedDocument row only proves an ingest call returned; chunkCount (what
// the vector store held at last ingest) says whether grounding can actually
// use the file. 0 = "No vectors" (re-ingest); null/undefined = unknown (legacy
// row), which keeps the plain status rather than guessing.
export function hasNoVectors(ingested: boolean, chunkCount: number | null | undefined): boolean {
  return ingested && chunkCount === 0;
}

// A file the organisation's knowledge base holds and the user's own does not: shown as the organisation's, never offered to add (a copy of
// their own would be a conflict the organisation's wins anyway).
export function inOrganisationOnly(entry: FolderTreeEntry, ingested: boolean): boolean {
  return !entry.isFolder && !!entry.inOrganisation && !ingested;
}

export function KbIngestStatusChip({
  ingested,
  chunkCount,
  inOrganisation = false,
  className,
}: {
  ingested: boolean;
  chunkCount: number | null | undefined;
  // In the organisation's knowledge base and not the user's own (inOrganisationOnly): jobs already use it.
  inOrganisation?: boolean;
  // Layout only, from where it sits (the detail pane lets it wrap).
  className?: string;
}): React.ReactElement {
  if (inOrganisation && !ingested) {
    return (
      <Chip bg="var(--color-ok-soft)" color="var(--color-ok-ink)" className={cn('text-xs font-normal', className)}>
        In organisation's knowledge base
      </Chip>
    );
  }
  if (hasNoVectors(ingested, chunkCount)) {
    return (
      <Chip bg="var(--color-warning-soft)" color="var(--color-warning-ink)" className="text-xs font-normal">
        No vectors
      </Chip>
    );
  }
  const label =
    ingested && chunkCount != null && chunkCount > 0
      ? `In knowledge base · ${chunkCount} ${chunkCount === 1 ? 'chunk' : 'chunks'}`
      : ingested
        ? 'In knowledge base'
        : 'Not ingested';
  return (
    <Chip
      bg={ingested ? 'var(--color-ok-soft)' : 'var(--color-surface-alt)'}
      color={ingested ? 'var(--color-ok-ink)' : 'var(--color-ink-3)'}
      className="text-xs font-normal"
    >
      {label}
    </Chip>
  );
}
