import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { EvidenceStrip } from './EvidenceStrip';
import type { DryRunDiffEntry } from './DiffTree';
import { getEntrySource, type EntrySource } from '../api/jobs';

vi.mock('../api/jobs', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api/jobs')>()), getEntrySource: vi.fn() }));

const BASE: DryRunDiffEntry = {
  localId: 'e1', parentLocalId: null, type: 'Requirement', title: 'T', description: 'D', action: 'create', customerId: null,
};
const REF = { documentPath: 'folder/spec.docx', startOffset: 0, endOffset: 9, page: 4, sectionPath: ['3 Power'] };

describe('EvidenceStrip', () => {
  it('shows file, location and the honest no-excerpt line', () => {
    render(<EvidenceStrip entry={{ ...BASE, sourceRef: REF }} jobMode="survey" />);
    expect(screen.getByRole('region', { name: 'Evidence' })).toBeInTheDocument();
    expect(screen.getByText('spec.docx')).toBeInTheDocument();
    expect(screen.getByText('3 Power')).toBeInTheDocument();
    expect(screen.getByText(/original wording is in the source file/i)).toBeInTheDocument();
  });

  it('says there is no recorded location when the entry has no sourceRef', () => {
    render(<EvidenceStrip entry={BASE} jobMode="baseline" />);
    expect(screen.getByText(/no source location recorded/i)).toBeInTheDocument();
    expect(screen.queryByText(/original wording is in the source file/i)).not.toBeInTheDocument();
  });

  it('names the weakest category with its score and the checklist text', () => {
    render(
      <EvidenceStrip
        entry={{
          ...BASE,
          sourceRef: REF,
          qualityScore: 62,
          qualityCategoryScores: { clarity: 80, testability: 35 },
          qualityCategoryChecklist: { testability: 'Each requirement has a pass/fail test.' },
        }}
        jobMode="survey"
      />,
    );
    expect(screen.getByText(/Weakest area/)).toBeInTheDocument();
    expect(screen.getByText('Testability')).toBeInTheDocument();
    expect(screen.getByText('35')).toBeInTheDocument();
    expect(screen.getByText(/Each requirement has a pass\/fail test\./)).toBeInTheDocument();
  });

  it('reads the weakest area as a sentence for a screen reader, not as loose words and a number', () => {
    const { container } = render(
      <EvidenceStrip entry={{ ...BASE, qualityCategoryScores: { testability: 35, clarity: 80 } }} jobMode="survey" />,
    );
    const row = screen.getByText('Weakest area').parentElement as HTMLElement;
    expect(row.textContent).toBe('Weakest area: Testability, 35 of 100');
    // The punctuation is for assistive tech only: it must not show.
    expect(Array.from(container.querySelectorAll('.sr-only')).map((e) => e.textContent)).toEqual([': ', ', ']);
  });

  it('does not double the punctuation in the closed summary when the criterion already ends in a full stop', () => {
    render(
      <EvidenceStrip
        entry={{ ...BASE, qualityScore: 55, qualityCategoryScores: { 'Owner is present.': 10, clarity: 80 } }}
        jobMode="survey"
        collapsible
        quality={<div>panel</div>}
      />,
    );
    const summary = screen.getByTestId('quality-row').textContent ?? '';
    expect(summary).toContain('Weakest: Owner is present 10/100');
    expect(summary).not.toContain('present.');
  });

  it('shows a weakest category of 0 rather than treating it as missing', () => {
    render(<EvidenceStrip entry={{ ...BASE, qualityCategoryScores: { style: 0, clarity: 90 } }} jobMode="survey" />);
    expect(screen.getByText('Style')).toBeInTheDocument();
    expect(screen.getByText('0')).toBeInTheDocument();
  });

  it('says nothing about scoring when there are no category scores (the details pane owns that state)', () => {
    render(<EvidenceStrip entry={BASE} jobMode="baseline" />);
    expect(screen.queryByText(/not scored/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Weakest area/)).not.toBeInTheDocument();
  });

  it('shows no weakest area and no stale note for stale scores (the details pane already says so)', () => {
    render(<EvidenceStrip entry={{ ...BASE, qualityStale: true, qualityCategoryScores: { clarity: 10 } }} jobMode="survey" />);
    expect(screen.queryByText(/Weakest area/)).not.toBeInTheDocument();
    expect(screen.queryByText(/out of date/i)).not.toBeInTheDocument();
  });

  it('shows KB citations when given', () => {
    render(
      <EvidenceStrip
        entry={{ ...BASE, sourceRef: REF }}
        jobMode="survey"
        kbCitations={[{ sourceFile: 'style-guide.pdf', similarity: 0.4, relevance: 'relevant' }]}
      />,
    );
    expect(screen.getByText(/style-guide\.pdf/)).toBeInTheDocument();
  });

  it('renders no empty "Source" label or file row for citations or the scoring note without a sourceRef', () => {
    const { container } = render(
      <EvidenceStrip
        entry={{ ...BASE, qualityScore: 80 }}
        jobMode="survey"
        kbCitations={[{ sourceFile: 'style-guide.pdf', similarity: 0.4, relevance: 'relevant' }]}
      />,
    );
    expect(screen.queryByText(/^sources?$/i)).not.toBeInTheDocument();
    expect(container.querySelector('dl')).toBeNull();
    expect(screen.getByText('KB references')).toBeInTheDocument();
    expect(screen.getByText(/scored on wording only/i)).toBeInTheDocument();
  });

  describe('scoring note (SURVEY create Requirement with a fresh score only)', () => {
    const NOTE = /scored on wording only/i;

    it('shows the note and still the no-location line for a SURVEY create Requirement with a score, no source and no citations', () => {
      render(<EvidenceStrip entry={{ ...BASE, qualityScore: 80 }} jobMode="survey" />);
      expect(screen.getByText(NOTE)).toBeInTheDocument();
      expect(screen.getByText(/no source location recorded/i)).toBeInTheDocument();
    });

    it('shows no note for stale scores, and stays silent about the weakest area', () => {
      render(<EvidenceStrip entry={{ ...BASE, sourceRef: REF, qualityScore: 80, qualityStale: true, qualityCategoryScores: { clarity: 10 } }} jobMode="survey" />);
      expect(screen.queryByText(NOTE)).not.toBeInTheDocument();
      expect(screen.queryByText(/Weakest area/)).not.toBeInTheDocument();
    });

    it('shows no note for an unscored SURVEY Requirement with a source location', () => {
      render(<EvidenceStrip entry={{ ...BASE, sourceRef: REF }} jobMode="survey" />);
      expect(screen.queryByText(NOTE)).not.toBeInTheDocument();
      expect(screen.queryByText(/Weakest area/)).not.toBeInTheDocument();
    });

    it('shows no note for BASELINE or unknown mode', () => {
      const { unmount } = render(<EvidenceStrip entry={{ ...BASE, qualityScore: 80, sourceRef: REF }} jobMode="baseline" />);
      expect(screen.queryByText(NOTE)).not.toBeInTheDocument();
      unmount();
      render(<EvidenceStrip entry={{ ...BASE, qualityScore: 80, sourceRef: REF }} jobMode={null} />);
      expect(screen.queryByText(NOTE)).not.toBeInTheDocument();
    });

    it.each(['Epic', 'Feature'])('shows no note for a SURVEY %s', (type) => {
      render(<EvidenceStrip entry={{ ...BASE, type, qualityScore: 80, sourceRef: REF }} jobMode="survey" />);
      expect(screen.queryByText(NOTE)).not.toBeInTheDocument();
    });

    it('shows no note for a SURVEY Requirement with action reuse', () => {
      render(<EvidenceStrip entry={{ ...BASE, action: 'reuse', qualityScore: 80, sourceRef: REF }} jobMode="survey" />);
      expect(screen.queryByText(NOTE)).not.toBeInTheDocument();
    });
  });

  it('marks free text and inline IDs for right-to-left safety', () => {
    render(
      <EvidenceStrip
        entry={{
          ...BASE,
          sourceRef: { ...REF, sectionPath: ['דרישות הספק'] },
          qualityCategoryScores: { testability: 20 },
          qualityCategoryChecklist: { testability: 'בדיקה' },
        }}
        jobMode="survey"
      />,
    );
    const checklist = screen.getByText(/בדיקה/);
    expect(checklist.tagName).toBe('P');
    expect(checklist).toHaveAttribute('dir', 'auto');
    expect(screen.getByText('דרישות הספק').closest('bdi')).not.toBeNull();
  });
  // Owner decision 2026-12-13: a Requirement's quality in the dialog is one row (score, band, weakest area, its actions) with Details for the
  // rest; the location stays, the quote does not.
  describe('a Requirement in the item dialog: one quality row', () => {
    const scored = {
      ...BASE,
      sourceRef: REF,
      qualityScore: 40,
      qualityCategoryScores: { testability: 35, clarity: 80 },
    };
    const citations = [{ sourceFile: 'style-guide.pdf', similarity: 0.4, relevance: 'relevant' as const }];

    it('keeps the file and the location, shows no quote, and holds the scoring detail behind Details', async () => {
      render(<EvidenceStrip entry={scored} jobMode="survey" kbCitations={citations} collapsible quality={<div>panel</div>} />);
      expect(screen.getByText('spec.docx')).toBeInTheDocument();
      expect(screen.getByText('3 Power')).toBeInTheDocument();
      expect(screen.queryByText(/original wording is in the source file/i)).not.toBeInTheDocument();
      expect(screen.queryByText('panel')).not.toBeInTheDocument();
      expect(screen.queryByText('KB references')).not.toBeInTheDocument();
      const details = screen.getByRole('button', { name: /details/i });
      expect(details).toHaveAttribute('aria-expanded', 'false');
      await userEvent.click(details);
      expect(details).toHaveAttribute('aria-expanded', 'true');
      expect(screen.getByRole('region', { name: 'Quality details' })).toBeInTheDocument();
      expect(screen.getByText('panel')).toBeInTheDocument();
      expect(screen.getByText('KB references')).toBeInTheDocument();
      expect(screen.getByText(/scored on wording only/i)).toBeInTheDocument();
    });

    it('says the score, its band in words and the weakest area on the row', () => {
      render(<EvidenceStrip entry={scored} jobMode="survey" collapsible quality={<div>panel</div>} />);
      const row = screen.getByTestId('quality-row');
      expect(row).toHaveTextContent('40/100');
      expect(row).toHaveTextContent('Needs rework');
      expect(row).toHaveTextContent('Weakest: Testability 35/100');
    });

    it('names no weakest area when every criterion is at its maximum', () => {
      render(
        <EvidenceStrip entry={{ ...scored, qualityScore: 100, qualityCategoryScores: { testability: 100, clarity: 100 } }} jobMode="survey" collapsible quality={<div>panel</div>} />,
      );
      const row = screen.getByTestId('quality-row');
      expect(row).toHaveTextContent('100/100');
      expect(row).toHaveTextContent('Solid');
      expect(row).not.toHaveTextContent(/Weakest/);
    });

    it('marks a score that predates the last edit, and names no weakest area from it', () => {
      render(<EvidenceStrip entry={{ ...scored, qualityScore: 72, qualityStale: true }} jobMode="survey" collapsible quality={<div>panel</div>} />);
      const row = screen.getByTestId('quality-row');
      expect(row).toHaveTextContent('72/100');
      expect(row).toHaveTextContent('Scored before your last edit');
      expect(row).not.toHaveTextContent(/Weakest/);
    });

    describe('graded by KB conditions', () => {
      const check = (category: string, verdict: string) => ({ category, kind: 'judgment' as const, question: 'Q?', verdict: verdict as 'pass', evidence: '' });
      const graded = {
        ...scored,
        qualityScore: 83,
        qualityCategoryScores: { 'Traceable?': 67, 'Clear?': 100 },
        qualityChecks: [check('Traceable?', 'pass'), check('Traceable?', 'pass'), check('Traceable?', 'fail'), check('Clear?', 'pass')],
        qualityFailedCategories: ['Traceable?'],
      };

      it('says the overall in percent, coloured by grade, and how many categories need work without listing them (owner, 2026-12-16)', () => {
        render(<EvidenceStrip entry={graded} jobMode="survey" collapsible quality={<div>panel</div>} />);
        const row = screen.getByTestId('quality-row');
        expect(screen.getByText('83%')).toHaveClass('text-ok-ink');
        expect(screen.getByText('1 of 2 categories needs work')).toHaveClass('text-ink-2');
        expect(row).not.toHaveTextContent(/Fails|Traceable\?/);
        expect(row).not.toHaveTextContent(/\/100|of 100|Weakest/);
      });

      it('shows no quality row for an item the write will not create, and shows it once the skip is taken back', () => {
        const { rerender } = render(<EvidenceStrip entry={{ ...graded, action: 'dedup_skip' }} jobMode="survey" collapsible quality={<div>panel</div>} />);
        expect(screen.queryByTestId('quality-row')).not.toBeInTheDocument();
        rerender(<EvidenceStrip entry={{ ...graded, action: 'create' }} jobMode="survey" collapsible quality={<div>panel</div>} />);
        expect(screen.getByTestId('quality-row')).toBeInTheDocument();
      });

      it('never says every condition is met for an item graded before its failed categories were stored (job c06e2753, PWR-010)', () => {
        const { qualityFailedCategories: _stored, ...older } = graded;
        render(<EvidenceStrip entry={older} jobMode="survey" collapsible quality={<div>panel</div>} />);
        const row = screen.getByTestId('quality-row');
        expect(row).toHaveTextContent('1 of 2 categories needs work');
        expect(row).not.toHaveTextContent('Meets every condition');
      });

      it('says every condition is met when no category fails', () => {
        render(
          <EvidenceStrip
            entry={{ ...graded, qualityScore: 100, qualityCategoryScores: { 'Traceable?': 100, 'Clear?': 100 }, qualityFailedCategories: [], qualityChecks: [check('Traceable?', 'pass')] }}
            jobMode="survey"
            collapsible
            quality={<div>panel</div>}
          />,
        );
        const row = screen.getByTestId('quality-row');
        expect(row).toHaveTextContent('100%');
        expect(row).toHaveTextContent('Meets every condition');
      });

      it('names no weakest area outside the dialog either', () => {
        render(<EvidenceStrip entry={graded} jobMode="survey" />);
        expect(screen.queryByText(/Weakest area/)).not.toBeInTheDocument();
      });
    });

    it('draws the caller\'s actions on the same row', () => {
      render(<EvidenceStrip entry={{ ...BASE, sourceRef: REF }} jobMode="baseline" collapsible actions={<button type="button">Score this item</button>} />);
      expect(screen.getByTestId('quality-row')).toContainElement(screen.getByRole('button', { name: 'Score this item' }));
    });

    it('offers no Details when there is nothing to explain', () => {
      render(<EvidenceStrip entry={{ ...BASE, sourceRef: REF }} jobMode="baseline" collapsible />);
      expect(screen.queryByRole('button', { name: /details/i })).not.toBeInTheDocument();
      expect(screen.getByText('spec.docx')).toBeInTheDocument();
    });

    it('opens to the KB references alone when the item has citations but no scores', async () => {
      render(<EvidenceStrip entry={{ ...BASE, sourceRef: REF }} jobMode="baseline" kbCitations={citations} collapsible />);
      expect(screen.queryByText('KB references')).not.toBeInTheDocument();
      await userEvent.click(screen.getByRole('button', { name: /details/i }));
      expect(screen.getByText('KB references')).toBeInTheDocument();
    });

    it('fetches no quote for it', () => {
      vi.mocked(getEntrySource).mockReset();
      render(<EvidenceStrip collapsible jobId="job-1" jobMode="survey" entry={{ ...BASE, localId: 'q', sourceRef: REF }} />);
      expect(getEntrySource).not.toHaveBeenCalled();
    });
  });
});

describe('EvidenceStrip source wording', () => {
  const FALLBACK = /original wording is in the source file/i;
  const itemA = { ...BASE, localId: 'a', sourceRef: REF };
  const itemB = { ...BASE, localId: 'b', sourceRef: { ...REF, startOffset: 20, endOffset: 40 } };

  function deferred() {
    let resolve!: (value: EntrySource) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<EntrySource>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  beforeEach(() => {
    vi.mocked(getEntrySource).mockReset();
  });

  it("quotes the item's original wording, keeping its paragraph breaks and letting the text set its own direction", async () => {
    vi.mocked(getEntrySource).mockResolvedValue({ kind: 'text', text: 'The unit shall start.\n\nIt shall stop on command.', truncated: false });

    render(<EvidenceStrip entry={itemA} jobMode="baseline" jobId="job-1" />);

    const quote = await screen.findByText(/The unit shall start\./);
    expect(quote.tagName).toBe('BLOCKQUOTE');
    expect(quote).toHaveAttribute('dir', 'auto');
    expect(quote.textContent).toBe('The unit shall start.\n\nIt shall stop on command.');
    expect(quote.className).toContain('whitespace-pre-line');
    expect(quote.className).toContain('max-w-[68ch]');
    expect(screen.getByText('Source wording')).toBeInTheDocument();
    expect(screen.queryByText(FALLBACK)).not.toBeInTheDocument();
    expect(screen.queryByText('Shortened.')).not.toBeInTheDocument();
    expect(getEntrySource).toHaveBeenCalledWith('job-1', 'a', expect.any(AbortSignal));
  });

  it('says when the quote was shortened', async () => {
    vi.mocked(getEntrySource).mockResolvedValue({ kind: 'text', text: 'A long passage', truncated: true });
    render(<EvidenceStrip entry={itemA} jobMode="baseline" jobId="job-1" />);
    expect(await screen.findByText('Shortened.')).toBeInTheDocument();
  });

  it('names a table excerpt and a SURVEY section excerpt for what they are', async () => {
    vi.mocked(getEntrySource).mockResolvedValue({ kind: 'table', text: 'ID | Text\nPWR-7 | The unit shall start.', truncated: false });
    const { unmount } = render(<EvidenceStrip entry={itemA} jobMode="baseline" jobId="job-1" />);
    expect(await screen.findByText('From a table in the source')).toBeInTheDocument();
    unmount();

    vi.mocked(getEntrySource).mockResolvedValue({ kind: 'section', text: 'Input Voltage\n\nThe unit shall accept 24V.', truncated: false });
    render(<EvidenceStrip entry={itemA} jobMode="survey" jobId="job-1" />);
    expect(await screen.findByText('Written from this part of the source')).toBeInTheDocument();
  });

  it('keeps the plain line when the wording is unavailable, for example a finished job whose original is gone', async () => {
    vi.mocked(getEntrySource).mockResolvedValue({ kind: 'unavailable', reason: 'no_original' });
    render(<EvidenceStrip entry={itemA} jobMode="baseline" jobId="job-1" />);
    expect(await screen.findByText(FALLBACK)).toBeInTheDocument();
    expect(screen.queryByRole('blockquote')).not.toBeInTheDocument();
  });

  it('keeps the plain line when the request fails', async () => {
    vi.mocked(getEntrySource).mockRejectedValue(new Error('Network Error'));
    render(<EvidenceStrip entry={itemA} jobMode="baseline" jobId="job-1" />);
    expect(await screen.findByText(FALLBACK)).toBeInTheDocument();
  });

  it('shows a quiet placeholder while loading, not the fallback line and not a quote', () => {
    vi.mocked(getEntrySource).mockReturnValue(new Promise(() => {}));
    render(<EvidenceStrip entry={itemA} jobMode="baseline" jobId="job-1" />);
    expect(screen.getByTestId('source-wording-loading')).toHaveAttribute('aria-busy', 'true');
    expect(screen.queryByText(FALLBACK)).not.toBeInTheDocument();
  });

  it("never shows the previous item's wording under the next one when its answer arrives late", async () => {
    const forA = deferred();
    const forB = deferred();
    vi.mocked(getEntrySource).mockImplementation((_jobId, localId) => (localId === 'a' ? forA.promise : forB.promise));

    const { rerender } = render(<EvidenceStrip entry={itemA} jobMode="baseline" jobId="job-1" />);
    rerender(<EvidenceStrip entry={itemB} jobMode="baseline" jobId="job-1" />); // J pressed before A answered

    await act(async () => forA.resolve({ kind: 'text', text: 'Wording of item A.', truncated: false }));
    expect(screen.queryByText('Wording of item A.')).not.toBeInTheDocument();
    expect(screen.getByTestId('source-wording-loading')).toBeInTheDocument();

    await act(async () => forB.resolve({ kind: 'text', text: 'Wording of item B.', truncated: false }));
    expect(screen.getByText('Wording of item B.')).toBeInTheDocument();
    expect(screen.queryByText('Wording of item A.')).not.toBeInTheDocument();
  });

  it('asks for nothing without a job id or a source location', () => {
    render(<EvidenceStrip entry={itemA} jobMode="baseline" />);
    render(<EvidenceStrip entry={BASE} jobMode="baseline" jobId="job-1" />);
    expect(getEntrySource).not.toHaveBeenCalled();
    expect(screen.getByText(FALLBACK)).toBeInTheDocument();
  });
});

describe('EvidenceStrip for an Epic or Feature', () => {
  it('offers no "How this was scored" disclosure, even with knowledge-base citations', () => {
    render(
      <EvidenceStrip
        collapsible
        jobMode="survey"
        entry={{ ...BASE, type: 'Epic', sourceRef: REF }}
        kbCitations={[{ sourceFile: 'std.pdf', similarity: 0.8 }] as never}
      />,
    );
    expect(screen.queryByRole('button', { name: /how this was scored/i })).not.toBeInTheDocument();
  });
});

describe('EvidenceStrip quote for an Epic or Feature', () => {
  it('keeps the location in view and the section text behind a closed "Section text" disclosure', () => {
    render(<EvidenceStrip collapsible jobMode="survey" entry={{ ...BASE, type: 'Feature', sourceRef: REF }} />);
    expect(screen.getByText('spec.docx')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /section text/i })).toHaveAttribute('aria-expanded', 'false');
  });

  it('gives a Requirement no section-text disclosure and no quote', () => {
    render(<EvidenceStrip collapsible jobMode="survey" entry={{ ...BASE, type: 'Requirement', sourceRef: REF }} />);
    expect(screen.queryByRole('button', { name: /section text/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/original wording is in the source file/i)).not.toBeInTheDocument();
  });
});

describe('EvidenceStrip when the Source column owns the wording', () => {
  it('does not fetch the source itself, so a request is not sent twice', () => {
    vi.mocked(getEntrySource).mockReset();
    vi.mocked(getEntrySource).mockResolvedValue({ kind: 'text', text: 'x', truncated: false });
    render(<EvidenceStrip collapsible sourceInPane jobId="job-1" jobMode="survey" entry={{ ...BASE, localId: 'a', sourceRef: REF }} />);
    expect(getEntrySource).not.toHaveBeenCalled();
  });
});
