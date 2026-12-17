import { Building2 } from 'lucide-react';
import { Chip } from '../ui/Chip';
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
  inOwn = false,
}: {
  ingested: boolean;
  chunkCount: number | null | undefined;
  // In the organisation's knowledge base and not the user's own (inOrganisationOnly): jobs already use it.
  inOrganisation?: boolean;
  // On the organisation's tab, not yet in it but in the administrator's own: said, so adding it is a known choice (their copy then stops
  // being read).
  inOwn?: boolean;
}): React.ReactElement {
  if (inOrganisation && !ingested) {
    return (
      // Short and on one line (Carbon tag: under 20 characters, never wrapped); neutral `info`, since it is a fact about where the file is,
      // not a success (DESIGN.md §2); the icon and the word carry it, not the colour (WCAG 1.4.1). The full phrase is in the title and is
      // what a screen reader hears.
      <Chip bg="var(--color-info-soft)" color="var(--color-info-ink)" className="text-xs font-normal" title="In the organisation's knowledge base">
        <Building2 className="h-3 w-3" aria-hidden="true" />
        Organisation's<span className="sr-only"> knowledge base</span>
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
        : inOwn
          ? 'Not ingested · in your own'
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
