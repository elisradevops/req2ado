// Where the elapsed clock of the current run starts: this attempt's first event, or the first event of the current write.
// Null while nothing of this run has been recorded yet; an earlier attempt or write must never stand in for it.
export interface RunEvent {
  phase: string;
  at?: string;
  attempt?: number;
}

export function runStartedAt(events: readonly RunEvent[], writing: boolean, attempt: number): string | null {
  // A write that failed puts the job back to diff_ready, so the current write is what came after the last one.
  const after = writing
    ? events.reduce((latest, e) => (e.phase === 'diff_ready' && e.at ? Math.max(latest, Date.parse(e.at)) : latest), -Infinity)
    : -Infinity;
  let first: string | null = null;
  for (const e of events) {
    if (!e.at) continue;
    // Events recorded before attempts were stamped can only belong to the first one.
    const belongs = writing ? e.phase === 'writing' && Date.parse(e.at) > after : e.phase !== 'writing' && (e.attempt ?? 1) === attempt;
    if (belongs && (first === null || Date.parse(e.at) < Date.parse(first))) first = e.at;
  }
  return first;
}
