import type { KbConflict } from '../api/kb';

// How one conflict between the user's own knowledge base and the organisation's is named and compared, in the user's words (owner decision
// 2026-12-15: the organisation's wins, and the user is told). One place for the knowledge-base page, the rubric dialog and the job warning.
// The entry names what differs without repeating a value (an obligation wording's name is its value, so it is not repeated in the label).

export function conflictEntry(conflict: Pick<KbConflict, 'kind' | 'name'>): string {
  switch (conflict.kind) {
    case 'category':
      return `Category “${conflict.name}”`;
    case 'pinned':
      return `Your pin on “${conflict.name}”`;
    case 'removed':
      return `Your removal of “${conflict.name}”`;
    case 'type_definition':
      return `Definition of “${conflict.name}”`;
    case 'glossary':
      return `Term “${conflict.name}”`;
    case 'obligation_form':
      return 'Obligation wording';
    case 'document':
      return `File “${conflict.name}”`;
    default:
      return `“${conflict.name}”`;
  }
}

/** The user's side, as short as the value allows. */
export function conflictYours(conflict: KbConflict): string {
  if (conflict.kind === 'document') return 'Your copy, not used';
  if (conflict.kind === 'removed') return 'Removed';
  return conflict.personal ?? '—';
}

/** The organisation's side: the one every job uses. */
export function conflictOrganisation(conflict: KbConflict): string {
  if (conflict.kind === 'document') return "The organisation's copy";
  return conflict.organisation ?? '—';
}

/** The names of the user's own files that the organisation's knowledge base holds too (only the organisation's copy is read). */
export function filesInBoth(conflicts: KbConflict[]): Set<string> {
  return new Set(conflicts.filter((c) => c.kind === 'document').map((c) => c.name));
}
