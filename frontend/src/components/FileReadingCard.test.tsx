import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { RulebookView } from '../api/jobs';
import { FileReadingCard, type FileReadingRules, type FileReadingStudy } from './FileReadingCard';
import { ReadingProgress, readingHeading, startWaitsLine, timeLeftWords, type ReadingStep } from './ReadingProgress';
import { leftOutNames, pagesPhrase } from '../utils/leftOut';

const LEFT_OUT = {
  parts: [
    { text: 'Revision History', page: 2 },
    { text: 'Table of Contents', page: 2 },
    { text: 'Abbreviations', page: 2 },
  ],
  pages: [1, 2],
  blockIds: ['b1', 'b2'],
  tableIds: [],
  titleBlockId: 'b0',
};
const none = (over: Partial<RulebookView> = {}): RulebookView => ({
  id: null,
  source: 'none',
  hash: '',
  rules: [],
  warnings: [],
  rulebook: {},
  reused: false,
  skipped: null,
  details: null,
  ...over,
});
const ready = (view: RulebookView): FileReadingRules => ({ status: 'ready', view, error: null });
const studyDone: FileReadingStudy = { status: 'skipped', done: 0, total: 0, view: null, error: null };

function renderCard(over: Partial<React.ComponentProps<typeof FileReadingCard>> = {}) {
  return render(
    <FileReadingCard
      overview={{ synopsis: 'Structure: 7 sections.', caveat: null, lines: ['Structure: 7 sections, 2 levels deep.'] }}
      leftOut={LEFT_OUT}
      aiSummary={{ status: 'idle' }}
      onRewriteSummary={vi.fn()}
      rules={ready(none())}
      study={studyDone}
      onRelearn={vi.fn()}
      onSaveEdit={vi.fn().mockResolvedValue(null)}
      {...over}
    />,
  );
}

describe('FileReadingCard', () => {
  it('is one card: what is left out with its pages and how items are built in view, the overview folded', async () => {
    renderCard();
    const card = screen.getByTestId('file-reading-card');
    // Owner finding 2026-12-13 ("too much information"): the overview waits under "More about this file".
    expect(within(card).queryByText('Structure: 7 sections, 2 levels deep.')).not.toBeInTheDocument();
    await userEvent.click(within(card).getByRole('button', { name: /more about this file/i }));
    expect(within(card).getByText('Structure: 7 sections, 2 levels deep.')).toBeInTheDocument();
    const leftOut = screen.getByTestId('file-reading-left-out');
    expect(leftOut).toHaveTextContent('Left out: not requirements (pages 1–2)');
    expect(within(leftOut).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'Revision History · p2',
      'Table of Contents · p2',
      'Abbreviations · p2',
    ]);
    expect(within(card).getByText(/does not name its item types in words, so items are built from its own headings and numbering/i)).toBeInTheDocument();
    // The old non-answer is gone.
    expect(within(card).queryByText(/nothing the model could verify/i)).not.toBeInTheDocument();
  });

  it('says a model connection that did not answer is a connection to check, not an unreadable file', () => {
    renderCard({
      rules: ready(none({ warnings: [{ kind: 'prestudy_rejected', raw: 'x', detail: { reason: 'the model could not be asked (0 of 3 answers usable)' } } as never] })),
    });
    expect(screen.getByTestId('file-rules-unreachable')).toHaveTextContent(/your model connection did not answer/i);
    expect(screen.getByRole('button', { name: /read again/i })).toBeInTheDocument();
  });

  it('puts the reading list first', () => {
    renderCard({ progress: <p data-testid="progress-slot">reading</p> });
    const card = screen.getByTestId('file-reading-card');
    expect(card.firstElementChild).toBe(screen.getByTestId('progress-slot'));
  });

  it('shows nothing about front matter when nothing was left out', () => {
    renderCard({ leftOut: null });
    expect(screen.queryByTestId('file-reading-left-out')).not.toBeInTheDocument();
  });
});

// Owner finding 2026-12-13: the readings reported in three places, and "step 2 of 2" had no step 1.
describe('ReadingProgress', () => {
  const step = (key: string, label: string, state: ReadingStep['state'], over: Partial<ReadingStep> = {}): ReadingStep => ({ key, label, state, holdsStart: true, ...over });

  // Plan S0 (B16): after a failure the heading stayed "Reading the file: 1 of 2 done", so the page looked busy.
  it('heads a failed reading as failed, never as still reading', () => {
    render(
      <ReadingProgress
        steps={[step('study', 'Studying the document', 'done'), step('structure', 'Finding sections and requirements', 'failed', { detail: 'The answer could not be used. Nothing was kept.' })]}
        summary="unused"
      />,
    );
    expect(screen.getByRole('status')).toHaveTextContent('Reading failed: “Finding sections and requirements” did not finish (1 of 2 done)');
    expect(screen.getByRole('status')).not.toHaveTextContent('Reading the file');
    expect(screen.queryByTestId('reading-bar')).toBeNull();
    expect(screen.queryByTestId('reading-time')).toBeNull();
  });

  it('names a failure Start needs at once, even while another reading still runs', () => {
    const steps = [step('study', 'Studying the document', 'working'), step('structure', 'Finding sections and requirements', 'failed')];
    expect(readingHeading(steps)).toEqual({ text: 'Reading failed: “Finding sections and requirements” did not finish (0 of 2 done)', tone: 'failed' });
  });

  it('keeps reading while only a step Start does not need has failed, and names it once all have ended', () => {
    const studyFailed = step('study', 'Studying the document', 'failed', { holdsStart: false });
    expect(readingHeading([studyFailed, step('structure', 'Finding sections and requirements', 'working')]).tone).toBe('reading');
    expect(readingHeading([studyFailed, step('structure', 'Finding sections and requirements', 'done')])).toEqual({
      text: 'Reading failed: “Studying the document” did not finish (1 of 2 done)',
      tone: 'failed',
    });
  });

  it('heads a reading the reviewer stopped, or one that ended early, as stopped', () => {
    const stoppedByYou = step('structure', 'Finding sections and requirements', 'failed', { stoppedByUser: true });
    expect(readingHeading([step('study', 'Studying the document', 'done'), stoppedByYou])).toEqual({
      text: 'Reading stopped: you stopped “Finding sections and requirements” (1 of 2 done)',
      tone: 'stopped',
    });
    const endedEarly = step('study', 'Studying the document', 'stopped', { holdsStart: false });
    expect(readingHeading([endedEarly, step('structure', 'Finding sections and requirements', 'done')])).toEqual({
      text: 'Reading stopped: “Studying the document” ended early (1 of 2 done)',
      tone: 'stopped',
    });
  });

  it('lists every reading with what it does now, one count in the status region and one timer outside it', () => {
    render(
      <ReadingProgress
        steps={[step('study', 'Studying the document', 'done', { detail: 'its terms and conventions' }), step('structure', 'Finding sections and requirements', 'working', { detail: 'part 2 of 5' })]}
        startedAt={new Date().toISOString()}
        summary="unused"
      />,
    );
    expect(screen.getAllByRole('status')).toHaveLength(1);
    expect(screen.getByRole('status')).toHaveTextContent('Reading the file: 1 of 2 done');
    const row = screen.getByTestId('reading-step-structure');
    expect(row).toHaveTextContent('Finding sections and requirements');
    expect(row).toHaveTextContent(': Working'); // the state in words for a screen reader, not the icon alone
    expect(row).toHaveTextContent('part 2 of 5');
    expect(screen.getByTestId('reading-step-study')).toHaveAttribute('data-state', 'done');
    expect(screen.getByTestId('reading-time')).toHaveTextContent(/so far/); // no speed measured yet: the time so far, not a guess
  });

  // NN/g (Progress Indicators Make a Slow System Less Insufferable): a wait over 10 s shows how much is done, the steps, the time left with
  // extra time allowed, and a way to stop; a looped spinner is for 2 to 10 s only.
  it('shows one bar for every reading, the time left once known with extra time allowed, and no spinner', async () => {
    const stop = vi.fn();
    render(
      <ReadingProgress
        steps={[
          step('study', 'Studying the document', 'done'),
          step('structure', 'Finding sections and requirements', 'working', { parts: { done: 2, total: 6 }, secondsLeft: 200, action: { label: 'Stop', onClick: stop } }),
        ]}
        startedAt={new Date().toISOString()}
        summary="unused"
      />,
    );
    const bar = screen.getByRole('progressbar', { name: 'How much of the file is read' });
    expect(bar).toHaveAttribute('aria-valuenow', String(Math.round((1 + 2) / (1 + 6) * 100)));
    expect(screen.getByTestId('reading-time')).toHaveTextContent('about 5 min left'); // 200 s and a quarter more, rounded up
    expect(document.querySelector('.animate-spin')).toBeNull();
    await userEvent.click(within(screen.getByTestId('reading-step-structure')).getByRole('button', { name: 'Stop' }));
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('says the time left the way people say it', () => {
    expect([timeLeftWords(30), timeLeftWords(47), timeLeftWords(48), timeLeftWords(600)]).toEqual(['less than a minute', 'less than a minute', 'about 1 min', 'about 13 min']);
  });

  it('becomes one line once every reading is done, with what needs the reviewer under it', () => {
    render(<ReadingProgress steps={[step('study', 'Studying the document', 'done')]} summary="File read: 4 requirements under 2 Epics and 2 Features." note="1 figure or table is in no item." />);
    expect(screen.queryByTestId('reading-progress')).not.toBeInTheDocument();
    expect(screen.getByTestId('reading-done')).toHaveTextContent('File read: 4 requirements under 2 Epics and 2 Features.');
    expect(screen.getByTestId('reading-note')).toHaveTextContent('1 figure or table is in no item.');
  });

  it('offers the failed reading its way out', async () => {
    const retry = vi.fn();
    render(<ReadingProgress steps={[step('structure', 'Finding sections and requirements', 'failed', { detail: 'Upstream model unavailable.', action: { label: 'Read again', onClick: retry } })]} summary="" />);
    await userEvent.click(within(screen.getByTestId('reading-step-structure')).getByRole('button', { name: 'Read again' }));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('tells the Start bar what is left, what failed, or nothing', () => {
    const waiting = [step('study', 'Studying the document', 'done'), step('structure', 'Finding sections and requirements', 'working')];
    expect(startWaitsLine(waiting)).toBe('Start opens when the file is read.'); // no speed measured yet: no time promised
    const timed = [step('study', 'Studying the document', 'done'), step('structure', 'Finding sections and requirements', 'working', { secondsLeft: 400 })];
    expect(startWaitsLine(timed)).toBe('Start opens when the file is read (about 9 min left).');
    expect(startWaitsLine([step('structure', 'Finding sections and requirements', 'failed')])).toBe('Start needs finding sections and requirements: try again above.');
    // A failed document study does not hold Start: the job reads without it.
    expect(startWaitsLine([step('study', 'Studying the document', 'failed', { holdsStart: false })])).toBeNull();
    expect(startWaitsLine([step('study', 'Studying the document', 'done')])).toBeNull();
  });
});

describe('the left-out wording', () => {
  it('quotes the document’s own headings and counts the rest', () => {
    expect(leftOutNames(LEFT_OUT)).toBe('“Revision History”, “Table of Contents” and “Abbreviations”');
    expect(leftOutNames({ ...LEFT_OUT, parts: [...LEFT_OUT.parts, { text: 'A', page: 3 }, { text: 'B', page: 3 }] })).toBe(
      '“Revision History”, “Table of Contents”, “Abbreviations”, “A” and 1 more',
    );
    expect(pagesPhrase([])).toBe('');
    expect(pagesPhrase([1])).toBe(' (page 1)');
  });
});
