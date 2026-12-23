import { describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { RunNotes, runNotesSummary } from './RunNotes';
import { buildKindGroups } from '../utils/warningKinds';
import type { WarningRecord } from '../utils/warnings';

const rec = (kind: string, nodeIds: string[], detail: Record<string, unknown> = {}): WarningRecord =>
  ({ kind, raw: `${kind}:${nodeIds.join(',')}`, severity: 'info', nodeIds, detail }) as unknown as WarningRecord;

const groups = buildKindGroups([
  rec('overview_reused', []),
  rec('enhancement_call_failed', ['a', 'b'], { pass: 'synthesis' }),
  rec('identity_check_failed', ['c']), // a fix kind: not a note
]);

describe('RunNotes (decision 8: the notes live in Run details)', () => {
  it('lists only the "for your information" kinds under "For your information · nothing to do", each with its title, line and count', () => {
    render(<RunNotes kindGroups={groups} />);
    const list = screen.getByRole('list', { name: 'For your information' });
    expect(screen.getByText('For your information · nothing to do')).toBeInTheDocument();
    const items = within(list).getAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent('Saved overview reused');
    expect(items[1]).toHaveTextContent('Enhanced wording unavailable');
    expect(items[1]).toHaveTextContent('2 items');
  });

  it('renders nothing when the run left no notes', () => {
    const { container } = render(<RunNotes kindGroups={buildKindGroups([rec('identity_check_failed', ['c'])])} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('keeps "Retry enhancement" on the enhancement notes (owner, 2026-12-23), with the batches to retry', async () => {
    const onRetry = vi.fn();
    render(<RunNotes kindGroups={groups} onRetryEnhancement={onRetry} />);
    expect(screen.getAllByRole('button', { name: 'Retry enhancement' })).toHaveLength(1);
    await userEvent.click(screen.getByRole('button', { name: 'Retry enhancement' }));
    expect(onRetry).toHaveBeenCalledWith('enhancement_call_failed', [{ pass: 'synthesis', localIds: ['a', 'b'] }]);
  });

  it('offers no retry without a handler (a finished job)', () => {
    render(<RunNotes kindGroups={groups} />);
    expect(screen.queryByRole('button', { name: 'Retry enhancement' })).toBeNull();
  });

  it('shows the retry progress and Stop while that kind retries', async () => {
    const onCancel = vi.fn();
    render(<RunNotes kindGroups={groups} onRetryEnhancement={vi.fn()} onCancelRetry={onCancel} retryProgress={{ kind: 'enhancement_call_failed', done: 1, total: 2 }} />);
    expect(screen.getByRole('status')).toHaveTextContent('Retrying: 1 of 2');
    await userEvent.click(screen.getByRole('button', { name: 'Stop' }));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('summarises the notes for the closed Run details strip (prototype)', () => {
    expect(runNotesSummary(groups)).toBe('What the run did · 2 notes for your information');
    expect(runNotesSummary(buildKindGroups([rec('overview_reused', [])]))).toBe('What the run did · 1 note for your information');
    expect(runNotesSummary([])).toBeUndefined();
  });
});
