import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { JobDetail } from './JobDetail';
import { ToastProvider } from '../components/ToastProvider';
import * as jobsApi from '../api/jobs';

// U3 (decision 10): the Review page opens the review wizard from its phase chips and from the Write bar; the notes live in Run details; the
// item dialog opened from the wizard is the page's own NodeDetailDialog, stacked above it.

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
  vi.spyOn(jobsApi, 'getSummary').mockResolvedValue({ created: 0, reused: 0, dedupSkipped: 0, flagged: 0, warnings: [] } as never);
  vi.spyOn(jobsApi, 'getEventHistory').mockResolvedValue([]);
  vi.spyOn(jobsApi, 'getFigureFile').mockResolvedValue(null);
  vi.spyOn(jobsApi, 'readExistingItems').mockResolvedValue({ items: [], missing: [] } as never);
});

function renderAt(id: string) {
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

const req = { localId: 'r1', parentLocalId: null, type: 'Requirement', title: 'Receiver lock', description: '', action: 'create', customerId: null, tags: [] };
const skip = {
  localId: 'd1',
  parentLocalId: null,
  type: 'Requirement',
  title: 'Power budget',
  description: '',
  action: 'dedup_skip',
  customerId: null,
  tags: [],
  duplicateOf: { existingAdoId: 4321, similarity: 0.97, matchedText: 'Power budget' },
};
const note = { kind: 'overview_reused', raw: 'overview_reused', severity: 'info', nodeIds: [], detail: {} };
const job = (extra: Record<string, unknown>) =>
  ({ id: 'job-wz', mode: 'survey', status: 'diff_ready', originalFilename: 'spec.docx', createdAt: new Date().toISOString(), ...extra }) as never;

describe('the Review page opens the review wizard (U3, decision 10)', () => {
  it('shows the phase chips in the heading, in place of "N still to review" and Start review', async () => {
    vi.spyOn(jobsApi, 'getJob').mockResolvedValue(job({ dryRunDiff: [req, skip] }));
    renderAt('job-wz');
    const phases = await screen.findByRole('group', { name: 'Review in three phases' });
    expect(within(phases).getAllByRole('button').map((b) => b.textContent)).toEqual(['Fixes · 1 left', 'Final review · 1 to review']);
    expect(screen.queryByText(/still to review, riskiest first/)).toBeNull();
  });

  it('never cuts a text off with an ellipsis: on every step, rail, cards, rows and chips wrap instead (owner, 2026-12-23)', async () => {
    const long = 'Permanent laser-marked part identification plate legibility after salt-fog exposure and repeated cleaning cycles';
    const asset = { kind: 'assets_unattached', raw: 'assets', severity: 'needs_review', nodeIds: [], detail: { figure_ids: ['f1'], table_ids: [], where: { f1: 'not_in_reading' }, relevance: {}, asset_places: { f1: { page: 2, section: 'Remote Control', caption: long } } } };
    const unmatched = { kind: 'customer_code_unmatched', raw: 'unmatched', severity: 'needs_review', nodeIds: ['r1'], detail: {} };
    vi.spyOn(jobsApi, 'getJob').mockResolvedValue(job({ dryRunDiff: [{ ...req, title: long }, skip, { ...req, localId: 'r2', title: long, excluded: true }], warnings: [asset, unmatched] }));
    renderAt('job-wz');
    await userEvent.click(await screen.findByRole('button', { name: /^Fixes ·/ }));
    const dialog = await screen.findByRole('dialog', { name: /^Review/ });
    const steps = within(within(dialog).getByRole('navigation', { name: /steps/i })).getAllByRole('button');
    expect(steps.length).toBeGreaterThanOrEqual(4);
    for (const step of steps) {
      await userEvent.click(step);
      expect([...dialog.querySelectorAll('.truncate, [class*="line-clamp"]')].map((el) => el.textContent)).toEqual([]);
    }
  });

  it('offers no live warning from an earlier, unfinished run once the review opens: only the finished run\'s own list (owner bug 2026-12-23)', async () => {
    const stale = 'Requirement quality scoring failed for 14 node(s): the run was cancelled: its caller is gone';
    const getJob = vi.spyOn(jobsApi, 'getJob').mockResolvedValue(job({ status: 'running', dryRunDiff: null }));
    const events = await import('../api/events');
    let connection: Parameters<typeof events.subscribeToJobEvents>[7];
    vi.mocked(events.subscribeToJobEvents).mockImplementation((...args) => {
      connection = args[7];
      args[3]?.({ phase: 'chunk_warning', branchIndex: null, branchCount: 0, blocksDone: 0, blocksTotal: 0, kbGrounded: false, kbCitations: [], message: stale, warningMessage: stale } as never);
      return () => {};
    });
    renderAt('job-wz');
    await waitFor(() => expect(connection?.reconcile).toBeTypeOf('function'));
    getJob.mockResolvedValue(job({ dryRunDiff: [req], warnings: [] }));
    await act(async () => {
      await connection!.reconcile!();
    });
    const phases = await screen.findByRole('group', { name: 'Review in three phases' });
    expect(within(phases).getAllByRole('button').map((b) => b.textContent)).toEqual(['Final review · 1 to review']);
  });

  it('shows every step\'s decision as the list\'s quiet toolbar: no "What to do" label, small buttons (owner, 2026-12-23)', async () => {
    const asset = { kind: 'assets_unattached', raw: 'assets', severity: 'needs_review', nodeIds: [], detail: { figure_ids: ['f1'], table_ids: [], where: { f1: 'not_in_reading' }, relevance: {}, asset_places: { f1: { page: 2, section: 'Remote Control', caption: 'Panel' } } } };
    const unmatched = { kind: 'customer_code_unmatched', raw: 'unmatched', severity: 'needs_review', nodeIds: ['r1'], detail: {} };
    vi.spyOn(jobsApi, 'getJob').mockResolvedValue(job({ dryRunDiff: [req, skip], warnings: [asset, unmatched] }));
    renderAt('job-wz');
    await userEvent.click(await screen.findByRole('button', { name: /^Fixes ·/ }));
    const dialog = await screen.findByRole('dialog', { name: /^Review/ });
    const steps = within(within(dialog).getByRole('navigation', { name: /steps/i })).getAllByRole('button');
    let bars = 0;
    for (const step of steps) {
      await userEvent.click(step);
      const bar = within(dialog).queryByRole('region', { name: 'Do this now' });
      if (!bar) continue;
      bars += 1;
      expect(bar).not.toHaveTextContent(/What to do/);
      for (const button of within(bar).getAllByRole('button')) expect(button).toHaveClass('text-xs');
    }
    expect(bars).toBeGreaterThanOrEqual(3);
  });

  it('opens the wizard at the phase of the chip clicked', async () => {
    vi.spyOn(jobsApi, 'getJob').mockResolvedValue(job({ dryRunDiff: [req, skip] }));
    renderAt('job-wz');
    await userEvent.click(await screen.findByRole('button', { name: /^Final review ·/ }));
    const dialog = await screen.findByRole('dialog', { name: /^Review/ });
    expect(within(dialog).getByRole('heading', { level: 2, name: 'Final items review' })).toBeInTheDocument();
  });

  it('has the Write bar open the wizard at the next open step while a fix is open, and no Write until the fixes are done', async () => {
    vi.spyOn(jobsApi, 'getJob').mockResolvedValue(job({ dryRunDiff: [req, skip] }));
    renderAt('job-wz');
    const bar = await screen.findByRole('region', { name: 'Review decision' });
    expect(within(bar).getByText(/^Next:/)).toHaveTextContent('Next: Already in Azure DevOps');
    expect(within(bar).queryByRole('button', { name: /^Write\b/ })).toBeNull();
    await userEvent.click(within(bar).getByRole('button', { name: 'Start review · 1 to fix' }));
    const dialog = await screen.findByRole('dialog', { name: /^Review/ });
    expect(within(dialog).getByRole('heading', { level: 2, name: 'Already in Azure DevOps' })).toBeInTheDocument();
  });

  it('puts Write beside the review button once nothing blocks the write', async () => {
    vi.spyOn(jobsApi, 'getJob').mockResolvedValue(job({ dryRunDiff: [req] }));
    renderAt('job-wz');
    const bar = await screen.findByRole('region', { name: 'Review decision' });
    expect(within(bar).getByRole('button', { name: 'Start review' })).toBeInTheDocument();
    expect(within(bar).getByRole('button', { name: /^Write 1 item/ })).toBeInTheDocument();
  });

  it('opens an item from the wizard in the page\'s own item dialog, stacked above the wizard; from the tree it stays a normal dialog', async () => {
    vi.spyOn(jobsApi, 'getJob').mockResolvedValue(job({ dryRunDiff: [req, skip] }));
    renderAt('job-wz');
    const tree = await screen.findByRole('tree');
    await userEvent.click(within(tree).getAllByRole('button', { name: /Details/ })[0]);
    await waitFor(() => expect(document.querySelectorAll('[data-dialog-content]')).toHaveLength(1));
    expect(document.querySelector('[data-dialog-content]')!.className).not.toContain('w-[min(1060px');
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(document.querySelectorAll('[data-dialog-content]')).toHaveLength(0));

    await userEvent.click(screen.getByRole('button', { name: 'Start review · 1 to fix' }));
    const wizard = await screen.findByRole('dialog', { name: /^Review/ });
    await userEvent.click(within(wizard).getByRole('button', { name: 'Details for Power budget' }));
    await waitFor(() => expect(document.querySelectorAll('[data-dialog-content]')).toHaveLength(2));
    const item = document.querySelectorAll('[data-dialog-content]')[1];
    expect(item.className).toContain('w-[min(1060px');
    expect(item).toHaveTextContent('Power budget');
  });
});

describe('a Write the gate still blocks (U3b)', () => {
  // Reached only when the wizard's Fixes phase has nothing open while the gate still blocks: here a link to choose with no candidates, which
  // the gate counts and the wizard's link step does not list (finding for the owner). Write never opens; the reason is said.
  it('a customer link with nothing to choose holds nothing: no Fixes row, and "Close and write" opens the write dialog (Q1: one rule)', async () => {
    const link = { sourceLocalId: 'r1', referenceName: 'Microsoft.VSTS.Common.Affects-Forward', displayName: 'Affects', targetKind: 'crossJob', targetCustomerId: 'X-1', origin: 'customer_code', resolutionStatus: 'needs_choice', candidates: [] };
    vi.spyOn(jobsApi, 'getJob').mockResolvedValue(job({ dryRunDiff: [{ ...req, traceLinks: [link] }] }));
    renderAt('job-wz');
    const bar = await screen.findByRole('region', { name: 'Review decision' });
    expect(within(bar).getByRole('button', { name: /^Write/ })).toBeInTheDocument();
    await userEvent.click(within(bar).getByRole('button', { name: /review/ }));
    const wizard = await screen.findByRole('dialog', { name: /^Review/ });
    expect(within(within(wizard).getByRole('navigation', { name: 'Review steps' })).queryByRole('button', { name: /^Customer links/ })).toBeNull();
    await userEvent.click(within(wizard).getByRole('button', { name: 'Close and write' }));
    expect(await screen.findByRole('dialog', { name: /^write (these|\d+) items? to azure devops\?$/i })).toBeInTheDocument();
    expect(screen.getByTestId('review-queue-status')).not.toHaveTextContent('Write is blocked');
  });
});

describe('a review with nothing to decide (every item reused)', () => {
  it('shows no phase chips and no review button, and still offers Write', async () => {
    const reused = { ...req, action: 'reuse' };
    vi.spyOn(jobsApi, 'getJob').mockResolvedValue(job({ dryRunDiff: [reused] }));
    renderAt('job-wz');
    const bar = await screen.findByRole('region', { name: 'Review decision' });
    expect(within(bar).queryByRole('button', { name: /review/i })).toBeNull();
    expect(within(bar).getByRole('button', { name: /^Write\b/ })).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Review in three phases' })).toBeNull();
  });
});

describe('the notes live in Run details (decision 8)', () => {
  it('says how many notes the run left on the closed strip, and lists them inside', async () => {
    vi.spyOn(jobsApi, 'getJob').mockResolvedValue(job({ dryRunDiff: [req], warnings: [note] }));
    renderAt('job-wz');
    const strip = await screen.findByRole('button', { name: /Run details/ });
    expect(strip).toHaveTextContent('What the run did · 1 note for your information');
    await userEvent.click(strip);
    expect(within(screen.getByRole('list', { name: 'For your information' })).getByText('Saved overview reused')).toBeInTheDocument();
  });
});
