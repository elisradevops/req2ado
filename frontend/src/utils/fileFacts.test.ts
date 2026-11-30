import { describe, expect, it } from 'vitest';
import { fileFacts } from './fileFacts';

describe('fileFacts', () => {
  it('counts a document by its blocks, sections and figures', () => {
    expect(fileFacts({ blockCount: 29, sectionCount: 9, figureCount: 0, tableCount: 2 })).toBe('29 blocks · 9 sections · 0 figures');
  });

  it('counts a spreadsheet by its sheets, never as an empty document (UX review 2026-11-30)', () => {
    expect(fileFacts({ blockCount: 0, sectionCount: 0, figureCount: 0, tableCount: 1 })).toBe('1 sheet');
    expect(fileFacts({ blockCount: 0, sectionCount: 0, figureCount: 0, tableCount: 3 })).toBe('3 sheets');
  });

  it('says one block, section or figure in the singular', () => {
    expect(fileFacts({ blockCount: 1, sectionCount: 1, figureCount: 1, tableCount: 0 })).toBe('1 block · 1 section · 1 figure');
  });

  it('treats a count the server did not send as zero', () => {
    expect(fileFacts({ blockCount: 4, sectionCount: 1, figureCount: 0 } as never)).toBe('4 blocks · 1 section · 0 figures');
  });
});
