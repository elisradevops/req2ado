// What the last Write did, read back from the job's audit log. The Write runs in the write worker (write.processor.ts), after POST /confirm
// has already answered, so its result reaches the page through GET /jobs/:id (lastWrite) instead of the confirm response. The messages are
// built here and read here, so the two cannot drift apart. No new storage: these audit entries were already written for every Write.

export function confirmedMessage(createdCount: number): string {
  return `Job confirmed: ${createdCount} work item(s) created`;
}

export function linkedInsteadMessage(linkedInsteadCount: number): string {
  return `${linkedInsteadCount} ${linkedInsteadCount === 1 ? 'item was' : 'items were'} already written by another job and ${linkedInsteadCount === 1 ? 'was' : 'were'} linked instead of created again.`;
}

export function startStateNote(state: string, adoType: string, allowed: string[]): string {
  return `"${state}" is not a state of ${adoType} in this project (it has: ${allowed.join(', ') || 'none'}), so ${adoType} items start in their default state.`;
}

export const CONFIRM_FAILED_PREFIX = 'Confirm failed (safe to retry): ';

export function confirmFailedMessage(reason: string): string {
  return `${CONFIRM_FAILED_PREFIX}${reason}`;
}

export interface LastWrite {
  outcome: 'succeeded' | 'failed';
  at: string;
  createdCount?: number;
  linkedInsteadCount?: number;
  startStateNotes?: string[];
  /** Why it failed, in the words the audit log keeps (failed only). */
  reason?: string;
}

const CONFIRMED = /^Job confirmed: (\d+) work item\(s\) created$/;
const LINKED_INSTEAD = /^(\d+) items? (?:was|were) already written by another job and (?:was|were) linked instead of created again\.$/;
const START_STATE = / items start in their default state\.$/;

/** The latest Write's outcome from audit entries (any order), or null when the job was never written. */
export function lastWriteFrom(entries: { message: string; createdAt: Date }[]): LastWrite | null {
  const ordered = [...entries].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  let last = -1;
  for (let i = 0; i < ordered.length; i++) {
    if (CONFIRMED.test(ordered[i].message) || ordered[i].message.startsWith(CONFIRM_FAILED_PREFIX)) last = i;
  }
  if (last < 0) return null;
  const head = ordered[last];
  const at = head.createdAt.toISOString();
  if (head.message.startsWith(CONFIRM_FAILED_PREFIX)) return { outcome: 'failed', at, reason: head.message.slice(CONFIRM_FAILED_PREFIX.length) };
  const result: LastWrite = { outcome: 'succeeded', at, createdCount: Number(CONFIRMED.exec(head.message)![1]) };
  const notes: string[] = [];
  // The success entry is written first; the linked-instead line and the start-state notes follow it.
  for (const entry of ordered.slice(last + 1)) {
    const linked = LINKED_INSTEAD.exec(entry.message);
    if (linked) result.linkedInsteadCount = Number(linked[1]);
    else if (START_STATE.test(entry.message)) notes.push(entry.message);
  }
  if (notes.length > 0) result.startStateNotes = notes;
  return result;
}

/** The audit messages lastWriteFrom reads, as a database filter, so a job's whole audit log is not loaded for them. */
export const WRITE_OUTCOME_MESSAGE_FILTERS = [
  { message: { startsWith: 'Job confirmed: ' } },
  { message: { startsWith: CONFIRM_FAILED_PREFIX } },
  { message: { endsWith: 'linked instead of created again.' } },
  { message: { endsWith: 'items start in their default state.' } },
];
