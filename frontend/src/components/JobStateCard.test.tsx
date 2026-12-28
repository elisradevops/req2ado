import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { JobStateCard, StructureReadingPanel, describeJobState, type JobStateCardProps } from './JobStateCard';

// Plan S4: one primary state for a job before review, from the job row and the live structure progress.
const base: JobStateCardProps = {
  status: 'running',
  failure: null,
  onRetry: vi.fn().mockResolvedValue(undefined),
  loadModels: vi.fn().mockResolvedValue(['fast-model']),
};
const view = { status: 'running', queued: true, stage: 'structure', structure: null, failure: null };

describe('JobStateCard', () => {
  it('says the job is queued, or still being put in the queue, from the job row', () => {
    expect(describeJobState({ ...view, status: 'pending', queued: true }).heading).toBe('Queued');
    expect(describeJobState({ ...view, status: 'pending', queued: false }).heading).toBe('Starting');
  });

  // Finding 2026-12-14: the reading is the Sections phase of the page's rail, shown in its detail panel, with the rail's name for it.
  it('shows the structure reading as the Sections phase: real counts, one bar, and the time left named by the phase', () => {
    render(<StructureReadingPanel phaseLabel="Sections" structure={{ done: 2, total: 6, sectionsFound: 18, requirementsFound: 138, secondsLeft: 150 }} />);
    expect(screen.getByRole('heading', { name: 'Sections' })).toBeInTheDocument();
    expect(screen.getByTestId('structure-reading-line')).toHaveTextContent('Finding sections and requirements: part 3 of 6');
    expect(screen.getByRole('status')).toHaveTextContent('18 sections · 138 requirements in the parts read so far');
    expect(screen.getByTestId('structure-reading-time')).toHaveTextContent('Sections: about 4 min left');
    expect(screen.getAllByRole('progressbar')).toHaveLength(1);
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuetext', 'Sections: 2 of 6 parts read');
  });

  it('a reopened page that knows only from the job row that the file is being read keeps the same heading and says it is loading', () => {
    render(<StructureReadingPanel phaseLabel="Sections" structure={null} stageFromRow />);
    expect(screen.getByTestId('structure-reading-line')).toHaveTextContent(/^Finding sections and requirements$/);
    expect(screen.getByTestId('structure-reading')).toHaveTextContent('Loading how far the reading is.');
    expect(screen.queryByText(/Waiting for the model/)).toBeNull();
  });

  it('before the first part: no bar and no guessed figure, the time since the job started instead', () => {
    render(<StructureReadingPanel phaseLabel="Sections" structure={null} startedAt={new Date(Date.now() - 65_000).toISOString()} />);
    expect(screen.getByTestId('structure-reading-line')).toHaveTextContent(/^Finding sections and requirements$/);
    expect(screen.getByTestId('structure-reading')).toHaveTextContent('Starts when the model takes the first part.');
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(screen.getByTestId('structure-reading-time')).toHaveTextContent(/^.+ since the job started$/);
  });

  it('a failed reading says which part, what was kept and what Retry repeats, and retries the same job', async () => {
    const onRetry = vi.fn().mockResolvedValue(undefined);
    render(
      <JobStateCard
        {...base}
        status="failed"
        failure={{ failureClass: 'structure_read_failed', failedStage: 'structure', failureMessage: "The model's answer for part 3 could not be used, even when asked again." }}
        onRetry={onRetry}
      />,
    );
    expect(screen.getByTestId('job-state-heading')).toHaveTextContent('Analysis stopped: could not read part 3 of the file');
    expect(screen.getByTestId('job-state')).toHaveTextContent('Kept: the file. Not kept: the parts already read');
    expect(screen.getByTestId('job-state')).toHaveTextContent('No tree was built.');
    await userEvent.click(screen.getByRole('button', { name: 'Retry reading' }));
    expect(onRetry).toHaveBeenCalledWith(undefined);
  });

  it('retries with another model the reviewer picks', async () => {
    const onRetry = vi.fn().mockResolvedValue(undefined);
    render(<JobStateCard {...base} status="failed" failure={{ failureClass: 'structure_part_too_slow', failedStage: 'structure', failureMessage: 'Part 2 was too slow.' }} onRetry={onRetry} />);
    await userEvent.click(screen.getByRole('button', { name: 'Choose another model' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Retry with fast-model' }));
    expect(onRetry).toHaveBeenCalledWith('fast-model');
  });

  it('moves focus to the state heading when the job stops while the page is open; Retry is next in tab order', async () => {
    const { rerender } = render(<JobStateCard {...base} />);
    rerender(<JobStateCard {...base} status="failed" failure={{ failureClass: 'unknown', failureMessage: 'boom' }} />);
    expect(screen.getByTestId('job-state-heading')).toHaveFocus();
    await userEvent.tab();
    expect(screen.getByRole('button', { name: 'Retry' })).toHaveFocus();
  });

  it('a stopped job says so and offers Retry', () => {
    render(<JobStateCard {...base} status="cancelled" />);
    expect(screen.getByTestId('job-state-heading')).toHaveTextContent('Analysis stopped');
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('shows the server reason when Retry is refused', async () => {
    const onRetry = vi.fn().mockRejectedValue({ response: { data: { message: 'The original file is no longer kept: upload it again.' } } });
    render(<JobStateCard {...base} status="failed" failure={{ failureClass: 'unknown', failureMessage: 'x' }} onRetry={onRetry} />);
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The original file is no longer kept: upload it again.');
  });

  it('shows nothing while the job is queued or runs: the page rail and its panel do, so the page never shows two step lists', () => {
    const { container, rerender } = render(<JobStateCard {...base} status="pending" />);
    expect(container).toBeEmptyDOMElement();
    rerender(<JobStateCard {...base} status="running" />);
    expect(container).toBeEmptyDOMElement();
    rerender(<JobStateCard {...base} status="failed" failure={{ failureClass: 'unknown', failureMessage: 'x' }} />);
    expect(screen.getByTestId('job-state')).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Phases' })).toBeNull();
  });

  it('P0: names a run stopped because the area path changed during the duplicate check, and what Retry does', () => {
    render(<JobStateCard {...base} status="failed" failure={{ failureClass: 'destination_changed', failureMessage: 'x' }} />);
    expect(screen.getByTestId('job-state-heading')).toHaveTextContent('Analysis stopped: the area path changed during the duplicate check');
    expect(screen.getByText(/Retry runs the analysis for the new area path/)).toBeInTheDocument();
  });
});

describe('StructureReadingPanel — what the open call is doing', () => {
  it('says what is being read, why it is asked again, and how much of the text is read', () => {
    render(
      <StructureReadingPanel
        phaseLabel="Sections"
        structure={{ done: 1, total: 4, sectionsFound: 6, requirementsFound: 0, fromHeading: '3.2 Video input', toHeading: '3.6 Audio', sectionTitles: ['1 Scope', '2 Documents'], readingTry: 2, retryReason: 'end_not_found', charsRead: 1600, charsTotal: 10000, callSeconds: 272, overrun: true }}
      />,
    );
    const panel = screen.getByTestId('structure-reading');
    expect(panel).toHaveTextContent('Reading “3.2 Video input” to “3.6 Audio”');
    expect(panel).toHaveTextContent('Second try: the first answer did not match the file’s text.');
    expect(panel).toHaveTextContent('6 sections · 0 requirements in the parts read so far');
    expect(panel).toHaveTextContent('Latest sections: 1 Scope · 2 Documents');
    expect(panel).toHaveTextContent('16% of the text read · 4m 32s on this part · Sections: taking longer than estimated');
  });
});
