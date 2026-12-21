import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as jobsApi from '../api/jobs';
import type { DryRunDiffEntry } from './DiffTree';
import { isSameAsSource, SourcePane } from './SourcePane';

describe('isSameAsSource', () => {
  it('is true when the item text is the quote, whatever the whitespace, punctuation or markdown', () => {
    expect(isSameAsSource('**The unit** shall boot,\nwithin 5 s.', { kind: 'text', text: 'The unit shall boot, within 5 s.' })).toBe(true);
  });

  it('is false for a rewritten item, a shortened quote, or a quote that is not plain text', () => {
    expect(isSameAsSource('The unit shall boot within five seconds.', { kind: 'text', text: 'The unit shall boot within 5 s.' })).toBe(false);
    expect(isSameAsSource('Same words', { kind: 'text', text: 'Same words', truncated: true })).toBe(false);
    expect(isSameAsSource('Same words', { kind: 'section', text: 'Same words' })).toBe(false);
  });

  it('is true for a table row when one of its cells is the item text, and false when none is', () => {
    const row = 'P-SENSOR-000# | Time sync source | The system shall synchronize to Standard-XX within N ms.';
    expect(isSameAsSource('The system shall synchronize to Standard-XX within N ms.', { kind: 'table', text: row })).toBe(true);
    expect(isSameAsSource('The system shall synchronize within 5 ms.', { kind: 'table', text: row })).toBe(false);
  });

  it('compares Hebrew text by its letters too', () => {
    expect(isSameAsSource('היחידה תאתחל תוך 5 שניות.', { kind: 'text', text: 'היחידה תאתחל תוך 5 שניות' })).toBe(true);
  });
});

describe('SourcePane: the original wording beside the proposed text (owner decision, 2026-12-21)', () => {
  const entry = (over: Partial<DryRunDiffEntry> = {}): DryRunDiffEntry =>
    ({
      localId: 'r1', parentLocalId: null, type: 'Requirement', title: 'Mass', description: 'The unit shall weigh under 5 kg.', action: 'create', customerId: null,
      sourceRef: { documentPath: 'spec.docx', startOffset: 0, endOffset: 40, page: 3 },
      ...over,
    }) as DryRunDiffEntry;
  afterEach(() => vi.restoreAllMocks());

  it('quotes the original wording under the location, with what kind of passage it is', async () => {
    vi.spyOn(jobsApi, 'getEntrySource').mockResolvedValue({ kind: 'text', text: 'Unit mass: not more than 5 kg (see ICD-4).', truncated: false });
    render(<SourcePane entry={entry()} jobId="job-1" />);
    const quote = await screen.findByText('Unit mass: not more than 5 kg (see ICD-4).');
    expect(quote.tagName).toBe('BLOCKQUOTE');
    expect(screen.getByText('Source wording')).toBeInTheDocument();
    expect(screen.queryByTestId('source-same-as-proposed')).not.toBeInTheDocument();
  });

  it('puts a long quote in its own scrolling box, never a clamp, and says when it was shortened', async () => {
    vi.spyOn(jobsApi, 'getEntrySource').mockResolvedValue({ kind: 'section', text: 'Line\n'.repeat(80), truncated: true });
    render(<SourcePane entry={entry()} jobId="job-1" />);
    expect(await screen.findByText('Shortened.')).toBeInTheDocument();
    const box = document.querySelector('blockquote');
    expect(box?.className).toContain('overflow-y-auto');
    expect(box?.className).not.toMatch(/line-clamp/);
  });

  it('says so in one line, instead of repeating it, when the proposed text is the source wording', async () => {
    vi.spyOn(jobsApi, 'getEntrySource').mockResolvedValue({ kind: 'text', text: 'The unit  shall weigh under 5 kg.', truncated: false });
    render(<SourcePane entry={entry()} jobId="job-1" />);
    expect(await screen.findByTestId('source-same-as-proposed')).toHaveTextContent('The proposed text is the source wording.');
    expect(document.querySelector('blockquote')).toBeNull();
  });

  it('says where the wording is when it cannot be read, and shows a loading line meanwhile', async () => {
    let answer: (value: null) => void = () => {};
    vi.spyOn(jobsApi, 'getEntrySource').mockReturnValue(new Promise((resolve) => { answer = resolve as (value: null) => void; }) as never);
    render(<SourcePane entry={entry()} jobId="job-1" />);
    expect(screen.getByRole('status')).toHaveTextContent('Loading the source wording…');
    answer(null);
    expect(await screen.findByText('The original wording is in the source file, at the location above.')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument());
  });

  it('asks for nothing and quotes nothing for an item with no location of its own', () => {
    const spy = vi.spyOn(jobsApi, 'getEntrySource');
    render(<SourcePane entry={entry({ sourceRef: undefined })} jobId="job-1" />);
    expect(screen.getByText('No source location recorded.')).toBeInTheDocument();
    expect(spy).not.toHaveBeenCalled();
  });
});
