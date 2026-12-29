import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { FileContext } from '../api/jobs';
import { FileContextPanel } from './FileContextPanel';

const context: FileContext = {
  version: 1,
  aiStatus: 'complete',
  format: 'xlsx',
  headerLanguage: 'he',
  contentLanguage: 'en',
  sheets: [
    {
      name: 'Requirements',
      rows: 2,
      idPattern: 'RR-REQ-###',
      columns: [
        { header: 'דרישה', role: 'id', readBy: 'code', example: 'RR-REQ-104' },
        { header: 'מס׳', role: 'unused', readBy: 'code', example: '1' },
      ],
      sections: [
        { number: '4', name: null, nameOrigin: null, rows: 0 },
        { number: '4.1', name: 'Self-Test', nameOrigin: 'ai', rows: 2 },
      ],
    },
  ],
  terms: [],
  standards: ['IEEE 1588'],
  purpose: 'States what the unit must do.',
  system: null,
  themes: [{ title: 'Self-test', detail: 'POST and CBIT', sections: ['4.1'] }],
  text: 'DOCUMENT\n  Spreadsheet, 2 requirements.',
  scoringText: '',
  hash: 'h',
};

describe('FileContextPanel', () => {
  it('shows what the AI understood, the structure, the columns and the exact text', () => {
    render(<FileContextPanel context={context} />);
    expect(screen.getByText('States what the unit must do.')).toBeInTheDocument();
    expect(screen.getAllByText('Section 4.1')).toHaveLength(2); // the theme and the structure
    expect(screen.getByText(/These names are AI suggestions/)).toBeInTheDocument();
    expect(screen.getByText('דרישה')).toBeInTheDocument();
    expect(screen.getByText('Not used')).toBeInTheDocument();
    expect(screen.getByLabelText('Context given to the AI').textContent).toBe(context.text);
    expect(screen.getByTestId('file-context').textContent).not.toContain('§');
  });

  it('shows an export\'s item type column and the rows that are not imported', () => {
    const sheet = {
      ...context.sheets[0]!,
      columns: [{ header: 'Work Item Type', role: 'type' as const, readBy: 'code' as const, example: 'Epic' }],
      leftOut: [{ type: 'Test Case', rows: 68 }],
    };
    render(<FileContextPanel context={{ ...context, sheets: [sheet] }} />);
    expect(screen.getByText('Item type')).toBeInTheDocument();
    expect(screen.getByText('Not imported: 68 Test Case rows.')).toBeInTheDocument();
  });

  it('copies the text exactly as sent', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    render(<FileContextPanel context={context} />);
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    expect(await screen.findByRole('button', { name: 'Copied' })).toBeInTheDocument();
    expect(writeText).toHaveBeenCalledWith(context.text);
  });

  it('says so when the AI part is missing, and claims no AI writing', () => {
    render(<FileContextPanel context={{ ...context, aiStatus: 'unavailable', purpose: null, themes: [] }} />);
    expect(screen.getByText(/The AI summary is unavailable/)).toBeInTheDocument();
    expect(screen.queryByText(/Written by AI/)).not.toBeInTheDocument();
  });

  it('shows a document by its headings, with no column table', () => {
    render(
      <FileContextPanel
        context={{ ...context, format: 'docx', sheets: [], outline: [{ number: '3', name: 'Power', level: 1 }], tableCount: 2 }}
      />,
    );
    expect(screen.getByText('Section 3')).toBeInTheDocument();
    expect(screen.getByText('Headings', { selector: 'dt' })).toBeInTheDocument();
    expect(screen.queryByText('How your columns were read')).not.toBeInTheDocument();
  });
});
