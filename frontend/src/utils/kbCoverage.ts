// Pure copy rules for how much of the user's knowledge base a run could use
// versus surfaced. "Surfaced", not "grounded" at job level: files_cited counts
// every retrieved file, including ones the relevance check judged unrelated
// (review report X12).

export interface KbCoverage {
  filesAvailable: number;
  filesCited: number;
}

const plural = (n: number, one: string, many: string): string => (n === 1 ? one : many);

// The KB files a step used: distinct files, not citations. A file can be cited twice in one step (always included, and also retrieved
// as relevant), which used to read as "Used 5 of 3 KB files".
export function distinctKbFiles(citations: ReadonlyArray<{ sourceFile: string }>): number {
  return kbCitationsByFile(citations).length;
}

// One entry per KB file (its name is the file's identity, as ingestion keys it), in first-cited order, with every citation of it: a file
// that is both always included and retrieved as relevant is listed once, and keeps both reasons.
export function kbCitationsByFile<T extends { sourceFile: string }>(citations: ReadonlyArray<T>): { sourceFile: string; citations: T[] }[] {
  const byFile = new Map<string, T[]>();
  for (const citation of citations) byFile.set(citation.sourceFile, [...(byFile.get(citation.sourceFile) ?? []), citation]);
  return [...byFile].map(([sourceFile, list]) => ({ sourceFile, citations: list }));
}

// "62%", or "62%, 100%" for a file cited more than once in one step (highest first).
export function similaritiesText(citations: ReadonlyArray<{ similarity: number }>): string {
  return [...new Set(citations.map((c) => c.similarity).filter(Number.isFinite).sort((a, b) => b - a).map((s) => `${Math.round(s * 100)}%`))].join(', ');
}

// Per-step note (live narration). Null when ingestion did not report how many
// files were available (older backend, or no KB retrieval) -- callers then
// keep their pre-coverage wording.
export function describeStepKbGrounding(
  available: number | null | undefined,
  cited: number,
  // The event's own kbGrounded flag: the note must agree with what the step
  // actually did, never contradict it.
  grounded: boolean,
): { grounded: boolean; text: string } | null {
  if (available == null) return null;
  if (grounded && cited > 0) {
    // Citations from an empty KB cannot happen; fall back to the legacy copy
    // rather than print "N of 0".
    if (available === 0) return null;
    return { grounded: true, text: `Used ${cited} of ${available} KB ${plural(available, 'file', 'files')}` };
  }
  if (available === 0) return { grounded: false, text: 'Your knowledge base has no ingested files' };
  return {
    grounded: false,
    text: `Did not use your knowledge base for this step (${available} ${plural(available, 'file', 'files')} available)`,
  };
}

// Whole-job note for results. Null for BASELINE and jobs created before
// kbCoverage existed.
export function describeJobKbCoverage(
  coverage: KbCoverage | null | undefined,
): { tone: 'ok' | 'warning' | 'none'; text: string } | null {
  if (!coverage) return null;
  const { filesAvailable, filesCited } = coverage;
  if (filesAvailable === 0) return { tone: 'none', text: 'No knowledge-base files were available to this job.' };
  if (filesCited === 0) {
    return { tone: 'warning', text:
        filesAvailable === 1
          ? 'The 1 knowledge-base file was not surfaced for this job.'
          : `None of the ${filesAvailable} knowledge-base files were surfaced for this job.`, };
  }
  return {
    tone: 'ok',
    text: `${filesCited} of ${filesAvailable} knowledge-base ${plural(filesAvailable, 'file was', 'files were')} surfaced for this job.`,
  };
}
