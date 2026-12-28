import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { WriteBar } from './WriteBar';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const renderBar = (overrides: Partial<React.ComponentProps<typeof WriteBar>> = {}) =>
  render(<WriteBar blockedCount={0} onWrite={vi.fn()} onReject={vi.fn()} busy={false} canWriteToAdo review={REVIEW} {...overrides} />);
const REVIEW = { label: 'Continue review · 2 to fix', nextStepTitle: 'Already in Azure DevOps', onOpen: vi.fn() };

describe('WriteBar', () => {
  it('is its own panel at the end of the review, sticky to the bottom of the screen (owner decision, 2026-11-25), inset from the edges of the card above it, with a full border, rounded corners and its own shadow (DESIGN.md section 5)', () => {
    renderBar();
    const classes = screen.getByRole('region', { name: 'Review decision' }).className.split(/\s+/);
    expect(classes).toEqual(
      expect.arrayContaining(['mx-2', 'md:mx-4', 'rounded-md', 'border', 'border-hairline-strong', 'bg-surface', 'shadow-dock']),
    );
    // in reach while the tree scrolls; above the rows it docks over, and positioned so its screen-reader text cannot stretch the page
    expect(classes).toEqual(expect.arrayContaining(['sticky', 'bottom-0', 'z-10']));
    // marked as a docked bar, so toasts rise above it (ToastProvider)
    expect(screen.getByRole('region', { name: 'Review decision' })).toHaveAttribute('data-dock');
    // the flat footer it replaced: a top border only, square corners, edge to edge with the card
    expect(classes).not.toContain('border-t');
    expect(classes).not.toContain('rounded-t-md');
    expect(classes).not.toContain('border-b-0');
  });

  it('is full width on a phone, where the page gutter already insets it', () => {
    renderBar();
    expect(screen.getByRole('region', { name: 'Review decision' }).className.split(/\s+/)).toContain('max-md:mx-0');
  });

  it('says what will be written: how many items are created, skipped as duplicates and left out, and where they go', () => {
    renderBar({ toCreateCount: 21, skippedCount: 4, leftOutCount: 3, destination: 'elisradevops-project\\Customer Requirements' });
    expect(screen.getByText('21 to create · 4 skipped · 3 left out')).toBeInTheDocument();
    expect(screen.getByText('elisradevops-project\\Customer Requirements')).toBeInTheDocument();
    expect(screen.getByText(/^to\b/)).toBeInTheDocument();
  });

  it('says only the count when nothing is left out, and nothing when there is no summary to give', () => {
    const { unmount } = renderBar({ toCreateCount: 5, leftOutCount: 0 });
    expect(screen.getByText('5 to create')).toBeInTheDocument();
    unmount();
    renderBar();
    expect(screen.queryByText(/to create/)).toBeNull();
  });

  it('says how many of the items to review are reviewed, as plain text beside the summary', () => {
    renderBar({ toCreateCount: 14, leftOutCount: 1, reviewedCount: 4, reviewableCount: 12 });
    expect(screen.getByText('14 to create · 1 left out')).toHaveTextContent('14 to create · 1 left out · 4 of 12 reviewed');
    expect(screen.getByText('· 4 of 12 reviewed', { exact: false })).toBeInTheDocument();
  });

  it('says nothing about review progress when nothing is left to review', () => {
    renderBar({ toCreateCount: 3, reviewedCount: 0, reviewableCount: 0 });
    expect(screen.queryByText(/reviewed/)).toBeNull();
  });

  it('keeps clear of the home indicator on a phone', () => {
    renderBar();
    expect(screen.getByRole('region', { name: 'Review decision' }).className).toContain('env(safe-area-inset-bottom)');
  });

  it('defines the upward shadow token it uses', () => {
    const css = readFileSync(join(__dirname, '..', 'index.css'), 'utf8');
    expect(css).toMatch(/--shadow-dock:\s*[^;]*-\d+px/);
  });

  it('says in text, not only in a hover tooltip, why Write is unavailable when Azure DevOps is not set up', () => {
    renderBar({ canWriteToAdo: false });
    const reason = screen.getByText('Sign in with an Azure DevOps org URL and PAT to write');
    expect(reason).toBeVisible();
    const write = screen.getByRole('button', { name: /^Write\b.*Azure DevOps$/i });
    expect(write).toBeDisabled();
    expect(write.getAttribute('aria-describedby')).toContain(reason.id);
  });

  it('shows no such text when Azure DevOps is set up, and names the blocker count and the reason together when both apply', () => {
    const { unmount } = renderBar();
    expect(screen.queryByText(/Sign in with an Azure DevOps org URL/)).toBeNull();
    unmount();
    renderBar({ canWriteToAdo: false, blockedCount: 2 });
    // blocked: no Write at all; the review button is the way on and carries the reason
    expect(screen.queryByRole('button', { name: /^Write\b/i })).toBeNull();
    const review = screen.getByRole('button', { name: 'Continue review · 2 to fix' });
    expect((review.getAttribute('aria-describedby') ?? '').split(' ')).toContain('write-blocked-reason');
    expect(screen.getByText('Sign in with an Azure DevOps org URL and PAT to write')).toBeVisible();
  });

  it('says there is nothing left to write when no new item remains, and keeps Write available for the dialog to confirm', () => {
    const onWrite = vi.fn();
    renderBar({ nothingToWrite: true, toCreateCount: 0, leftOutCount: 3, onWrite });
    const note = screen.getByText('Nothing left to write: every item is excluded or already exists.');
    const write = screen.getByRole('button', { name: /^Write\b.*Azure DevOps$/i });
    expect(write).toBeEnabled();
    expect(write.getAttribute('aria-describedby')).toContain(note.id);
    write.click();
    expect(onWrite).toHaveBeenCalledTimes(1);
  });

  it('does not say it while Write is blocked or Azure DevOps is not set up: that reason comes first', () => {
    const { unmount } = renderBar({ nothingToWrite: true, blockedCount: 2 });
    expect(screen.queryByText(/Nothing left to write/)).toBeNull();
    unmount();
    renderBar({ nothingToWrite: true, canWriteToAdo: false });
    expect(screen.queryByText(/Nothing left to write/)).toBeNull();
  });

  it('opens the review while blocked (no Write), then puts the yellow "Write N items" beside it, the number it will create (decision 10)', () => {
    const onOpen = vi.fn();
    const { rerender } = renderBar({ blockedCount: 1, toCreateCount: 156, review: { ...REVIEW, onOpen } });
    const review = screen.getByRole('button', { name: 'Continue review · 2 to fix' });
    expect(review).not.toHaveClass('bg-signal');
    expect(screen.queryByRole('button', { name: /^Write /i })).toBeNull();
    review.click();
    expect(onOpen).toHaveBeenCalledTimes(1);
    rerender(<WriteBar blockedCount={0} onWrite={vi.fn()} onReject={vi.fn()} busy={false} canWriteToAdo toCreateCount={156} review={{ ...REVIEW, label: 'Continue review' }} />);
    expect(screen.getByRole('button', { name: 'Continue review' })).toBeInTheDocument();
    const write = screen.getByRole('button', { name: 'Write 156 items to Azure DevOps' });
    expect(write).toHaveTextContent('Write 156 items');
    // Skipped duplicates and left-out items are not written, so they never change the number on the button.
    rerender(<WriteBar blockedCount={0} onWrite={vi.fn()} onReject={vi.fn()} busy={false} canWriteToAdo review={REVIEW} toCreateCount={21} skippedCount={4} leftOutCount={3} />);
    expect(screen.getByRole('button', { name: 'Write 21 items to Azure DevOps' })).toBeInTheDocument();
    rerender(<WriteBar blockedCount={0} onWrite={vi.fn()} onReject={vi.fn()} busy={false} canWriteToAdo review={REVIEW} toCreateCount={1} />);
    expect(screen.getByRole('button', { name: 'Write 1 item to Azure DevOps' })).toBeInTheDocument();
  });
});

describe('WriteBar: conflicts are counted apart from items (R2)', () => {
  it('names items and conflicts separately, with the items a conflict covers', () => {
    renderBar({ blockedCount: 1, blockedConflicts: 1, blockedConflictItems: 2 });
    expect(screen.getByText(/to acknowledge/)).toHaveTextContent('1 item to fix and 1 conflict to acknowledge (2 items) before writing');
  });

  // Owner, 2026-12-23: "Next:" names the next open step of the review (prototype barNext), not an item.
  it('names the next open step of the review while blocked, and ties it to the review button', () => {
    renderBar({ blockedCount: 2 });
    const next = screen.getByText(/^Next:/);
    expect(next).toHaveTextContent('Next: Already in Azure DevOps');
    const described = (screen.getByRole('button', { name: 'Continue review · 2 to fix' }).getAttribute('aria-describedby') ?? '').split(' ');
    expect(described).toContain(next.id);
  });

  it('names no step when nothing blocks the write, or when no step is open', () => {
    const { unmount } = renderBar({ blockedCount: 0, toCreateCount: 5 });
    expect(screen.getByText(/5 to create/)).toBeInTheDocument();
    expect(screen.queryByText(/^Next:/)).not.toBeInTheDocument();
    unmount();
    renderBar({ blockedCount: 2, review: { ...REVIEW, nextStepTitle: null } });
    expect(screen.queryByText(/^Next:/)).not.toBeInTheDocument();
  });

  it('shows no Write while only a conflict is left to acknowledge, and says so', () => {
    renderBar({ blockedCount: 0, blockedConflicts: 1, blockedConflictItems: 2 });
    expect(screen.queryByRole('button', { name: /^Write\b/i })).toBeNull();
    expect(screen.getByText(/to acknowledge/)).toHaveTextContent('1 conflict to acknowledge (2 items) before writing');
  });
});

describe('WriteBar: no review to open', () => {
  it('shows no review button when the review has no step', () => {
    renderBar({ review: undefined });
    expect(screen.queryByRole('button', { name: /review/i })).toBeNull();
    expect(screen.getByRole('button', { name: /^Write\b/ })).toBeInTheDocument();
  });
});

describe('WriteBar: external parent destination summary and blocker', () => {
  it('shows confirmed parent beside destination and blocks signal CTA when externalBlocker is active', () => {
    const onWrite = vi.fn();
    renderBar({
      toCreateCount: 12,
      destination: 'Proj\\Area',
      parentSummary: 'under #48 [SUBSYSTEM]',
      externalBlocker: {
        buttonLabel: 'Check parent Epic',
        reason: 'Work item #48 is a Requirement, which cannot be the parent of a top-level Epic.',
      },
      onWrite,
    });
    expect(screen.getByText(/under #48 \[SUBSYSTEM\]/)).toBeInTheDocument();
    const btn = screen.getByRole('button', { name: 'Check parent Epic' });
    expect(btn).not.toHaveClass('bg-signal');
    expect(btn.getAttribute('aria-describedby')).toContain('write-external-reason');
    btn.click();
    expect(onWrite).toHaveBeenCalledTimes(1);
  });
});

describe('WriteBar: top-level items under a parent', () => {
  it('says how many top-level items go under the parent, apart from the destination so a long path cannot cut it off', () => {
    renderBar({ toCreateCount: 28, destination: 'Proj\\A very long area path\\that goes on and on', parentSummary: 'under #48 [SUBSYSTEM]', topLevelCount: 2 });
    expect(screen.getByTestId('write-top-level-count')).toHaveTextContent('2 top-level items');
    expect(screen.getByTestId('write-top-level-count')).toHaveClass('flex-none');
    expect(screen.getByText(/under #48 \[SUBSYSTEM\]/)).toBeInTheDocument();
  });

  it('says nothing about a count for one top-level item', () => {
    renderBar({ toCreateCount: 12, destination: 'Proj\\Area', parentSummary: 'under #48 [SUBSYSTEM]', topLevelCount: 1 });
    expect(screen.queryByTestId('write-top-level-count')).not.toBeInTheDocument();
  });
});

// Owner-approved colour table, 2026-12-17: one yellow control (Write). A blocked Write is a neutral outline, never the black primary; Reject is a
// red-text ghost, not a red outline beside the yellow button.
describe('WriteBar colours', () => {
  it('draws the review button as a neutral outline with a leading icon, not the black primary and not the yellow control', () => {
    renderBar({ blockedCount: 2 });
    const button = screen.getByRole('button', { name: 'Continue review · 2 to fix' });
    expect(button.querySelector('svg')).not.toBeNull();
    const c = button.className;
    expect(c).toContain('border-field-border');
    expect(c).not.toContain('bg-action');
    expect(c).not.toContain('bg-signal');
  });

  it('draws Reject as red text with no border, beside the yellow Write', () => {
    renderBar({});
    const c = screen.getByRole('button', { name: /^Reject/ }).className;
    expect(c).toContain('text-danger-ink');
    expect(c).not.toMatch(/(^| )border-danger/);
  });
});

