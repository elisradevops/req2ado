/** Consecutive lines with the same message are one line with a count: a reading reports its part on every heartbeat, which listed the same
 * "part 1 of 2" some sixty times in a failed run's list (finding 2026-12-14). The first line is kept (its time and id); the order is unchanged. */
export function foldRepeatedEntries<T extends { message: string }>(entries: readonly T[]): { entry: T; repeat: number }[] {
  const folded: { entry: T; repeat: number }[] = [];
  for (const entry of entries) {
    const last = folded.at(-1);
    if (last && last.entry.message === entry.message) last.repeat += 1;
    else folded.push({ entry, repeat: 1 });
  }
  return folded;
}
