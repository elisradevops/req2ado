import { describe, expect, it } from 'vitest';
import { fileFacts } from './fileFacts';

describe('fileFacts', () => {
  // Owner finding 2026-12-13: "blocks" is the parser's word, and its section count is not the reading's. Plain words, zeros left out.
  it('counts a document by its paragraphs, tables and figures, leaving out what it has none of', () => {
    expect(fileFacts({ blockCount: 29, sectionCount: 9, figureCount: 0, tableCount: 2 })).toBe('29 paragraphs · 2 tables');
    expect(fileFacts({ blockCount: 29, sectionCount: 9, figureCount: 3, tableCount: 0 })).toBe('29 paragraphs · 3 figures');
  });

  it('counts a spreadsheet by its sheets, never as an empty document (UX review 2026-11-30)', () => {
    expect(fileFacts({ blockCount: 0, sectionCount: 0, figureCount: 0, tableCount: 1 })).toBe('1 sheet');
    expect(fileFacts({ blockCount: 0, sectionCount: 0, figureCount: 0, tableCount: 3 })).toBe('3 sheets');
  });

  it('says one paragraph, table or figure in the singular', () => {
    expect(fileFacts({ blockCount: 1, sectionCount: 1, figureCount: 1, tableCount: 1 })).toBe('1 paragraph · 1 table · 1 figure');
  });

  it('treats a count the server did not send as zero', () => {
    expect(fileFacts({ blockCount: 4, sectionCount: 1, figureCount: 0 } as never)).toBe('4 paragraphs');
  });
});
