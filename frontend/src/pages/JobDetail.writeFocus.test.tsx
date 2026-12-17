import { autoOpenWarnings } from '../test/openWarnings';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { JobDetail } from './JobDetail';
import { ToastProvider } from '../components/ToastProvider';
import * as jobsApi from '../api/jobs';

// Owner, 2026-12-17: when the write is approved the job's process is the focus, not the tree. The items stay one click away, in a
// disclosure that is closed by default (DESIGN.md §8.3: a disclosure fades in when the reader opens it and closes at once).

vi.mock('../api/jobs');
vi.mock('../api/chat');
vi.mock('../api/events', async () => {
  const actual = await vi.importActual<typeof import('../api/events')>('../api/events');
  return { ...actual, subscribeToJobEvents: vi.fn(() => () => {}) };
});
vi.mock('../api/config', () => ({ loadRuntimeConfig: vi.fn().mockResolvedValue({ apiBaseUrl: 'http://localhost' }) }));
vi.mock('../hooks/useChatSocket', async () => {
  const actual = await vi.importActual<typeof import('../hooks/useChatSocket')>('../hooks/useChatSocket');
  return { ...actual, useChatSocket: vi.fn() };
});

beforeEach(() => {
  // The module is auto-mocked: every call the page makes on mount needs a resolved value, as in JobDetail.test.tsx.
  vi.spyOn(jobsApi, 'getSummary').mockResolvedValue({ created: 0, reused: 0, dedupSkipped: 0, flagged: 0, warnings: [] } as never);
  vi.spyOn(jobsApi, 'getEventHistory').mockResolvedValue([]);
  vi.spyOn(jobsApi, 'getFigureFile').mockResolvedValue(null);
});

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

function renderAt(id: string) {
  stops.push(autoOpenWarnings());
  return render(
    <ToastProvider>
      <MemoryRouter initialEntries={[`/jobs/${id}`]}>
        <Routes>
          <Route path="/jobs/:id" element={<JobDetail />} />
        </Routes>
      </MemoryRouter>
    </ToastProvider>,
  );
}

const diff = [{ localId: 'r1', parentLocalId: null, type: 'Requirement', title: 'Written req', description: '', action: 'create', customerId: null, tags: [] }];
const job = (extra: Record<string, unknown>) =>
  ({ id: 'job-wf', mode: 'survey', createdAt: new Date().toISOString(), dryRunDiff: diff, ...extra }) as never;

describe('the item tree once the write is approved', () => {
  it('is folded behind "Written items" for a written job, and one click shows it', async () => {
    vi.spyOn(jobsApi, 'getJob').mockResolvedValue(job({ status: 'succeeded', createdItemCount: 1, writtenLocalIds: ['r1'], writtenItems: [{ localId: 'r1', adoId: 4242 }] }));
    renderAt('job-wf');

    const fold = await screen.findByRole('button', { name: /^Written items/ });
    expect(fold).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('Written req')).not.toBeInTheDocument();

    fireEvent.click(fold);
    expect(fold).toHaveAttribute('aria-expanded', 'true');
    await waitFor(() => expect(screen.getByText('Written req')).toBeInTheDocument());
  });

  it('is folded behind "Items being written" while the write runs', async () => {
    vi.spyOn(jobsApi, 'getJob').mockResolvedValue(job({ status: 'writing', stage: 'writing' }));
    renderAt('job-wf');

    const fold = await screen.findByRole('button', { name: /^Items being written/ });
    expect(fold).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('Written req')).not.toBeInTheDocument();
  });

  it('stays open while the job waits for review, where the tree is the work', async () => {
    vi.spyOn(jobsApi, 'getJob').mockResolvedValue(job({ status: 'diff_ready' }));
    renderAt('job-wf');

    await waitFor(() => expect(screen.getByText('Written req')).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: /^(Written items|Items being written)/ })).not.toBeInTheDocument();
  });

  it('stays open for a partly written job back in review: its remaining items still need the reviewer', async () => {
    vi.spyOn(jobsApi, 'getJob').mockResolvedValue(job({ status: 'diff_ready', createdItemCount: 1, writtenLocalIds: ['r1'], writtenItems: [{ localId: 'r1', adoId: 4242 }] }));
    renderAt('job-wf');

    await waitFor(() => expect(screen.getByText('Written req')).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: /^(Written items|Items being written)/ })).not.toBeInTheDocument();
  });
});

it('a page opened on a written job draws the fold still', async () => {
  vi.spyOn(jobsApi, 'getJob').mockResolvedValue(job({ status: 'succeeded', createdItemCount: 1, writtenLocalIds: ['r1'], writtenItems: [{ localId: 'r1', adoId: 4242 }] }));
  renderAt('job-wf');
  const fold = await screen.findByTestId('tree-fold');
  expect(fold.className).not.toMatch(/animate-/);
});

// Owner, 2026-12-17: in review the stepper is one closed "Steps" line; the item tree is the work.
describe('the stepper in review', () => {
  it('is one closed line for a job waiting for review, and one click shows the steps', async () => {
    vi.spyOn(jobsApi, 'getJob').mockResolvedValue(job({ status: 'diff_ready' }));
    renderAt('job-wf');
    const toggle = await screen.findByRole('button', { name: /^Steps/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle).toHaveTextContent(/steps done/);
    expect(screen.queryByRole('tab', { name: /^Review/ })).toBeNull();
    fireEvent.click(toggle);
    expect(await screen.findByRole('tab', { name: /^Review/ })).toBeInTheDocument();
  });

  it('stays a strip for a written job, where the steps are the record', async () => {
    vi.spyOn(jobsApi, 'getJob').mockResolvedValue(job({ status: 'succeeded', createdItemCount: 1, writtenLocalIds: ['r1'], writtenItems: [{ localId: 'r1', adoId: 1 }] }));
    renderAt('job-wf');
    expect(await screen.findByRole('tab', { name: /^Write/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Steps/ })).toBeNull();
  });
});

// Owner, 2026-12-17: "Run details" and "Requirement fields (optional)" are two closed strips; they share one row instead of taking one each.
describe('the closed strips in review', () => {
  it('puts Run details and Requirement fields in one row', async () => {
    vi.spyOn(jobsApi, 'getJob').mockResolvedValue(job({ status: 'diff_ready', adoProject: 'P', areaPath: 'P\\A' }));
    renderAt('job-wf');
    const runDetails = await screen.findByRole('button', { name: /^Run details/ });
    const fields = await screen.findByTestId('requirement-fields-panel');
    const row = runDetails.closest('[data-testid="review-details-row"]');
    expect(row).not.toBeNull();
    expect(row).toContainElement(fields);
  });
});

// Owner-approved colour table, 2026-12-17.
describe('review actions and filter chips', () => {
  const flagged = { localId: 'r2', parentLocalId: null, type: 'Requirement', title: 'Flagged req', description: '', action: 'create', customerId: null, tags: [], qualityScore: 20 };
  it('draws "Review in risk order" as the one accent outline, with an icon', async () => {
    vi.spyOn(jobsApi, 'getJob').mockResolvedValue(job({ status: 'diff_ready', dryRunDiff: [flagged] }));
    renderAt('job-wf');
    const button = await screen.findByRole('button', { name: /^Review in risk order/ });
    expect(button.className).toContain('border-accent');
    expect(button.className).toContain('text-accent-ink');
    expect(button.querySelector('svg')).not.toBeNull();
  });

  it('marks a selected group chip with a check, in addition to its tint', async () => {
    vi.spyOn(jobsApi, 'getJob').mockResolvedValue(job({ status: 'diff_ready', dryRunDiff: [flagged] }));
    renderAt('job-wf');
    const chip = await screen.findByRole('button', { name: /^Check/ });
    const before = chip.querySelectorAll('svg').length;
    expect(chip.className).not.toContain('bg-warning-soft');
    fireEvent.click(chip);
    expect(chip).toHaveAttribute('aria-pressed', 'true');
    expect(chip.querySelectorAll('svg').length).toBe(before + 1);
    expect(chip.className).toContain('bg-accent-soft');
  });
});

