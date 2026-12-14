import { plural } from './plural';

interface Counts {
  blockCount?: number | null;
  sectionCount?: number | null;
  figureCount?: number | null;
  tableCount?: number | null;
}

/** What the file strip says the file holds: a document by its blocks, sections and figures; a spreadsheet (no text blocks, only tables) by
 * its sheets, never as an empty document. */
export function fileFacts(counts: Counts): string {
  // A count an older server does not send is zero, never a crash.
  const [blocks, sections, figures, tables] = [counts.blockCount, counts.sectionCount, counts.figureCount, counts.tableCount].map((n) => n ?? 0);
  if (blocks === 0 && tables > 0) return plural(tables, 'sheet');
  // Owner finding 2026-12-13: "blocks" is the parser's word, and the sections counted here are headings the parser saw, not the sections the
  // reading finds (the reading list says those). What the file holds, in plain words; a count of zero is left out.
  return [plural(blocks, 'paragraph'), plural(tables, 'table'), plural(figures, 'figure')].filter((part) => !part.startsWith('0 ')).join(' · ');
}
