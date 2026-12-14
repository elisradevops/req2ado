import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { WritePreview } from '../api/jobs';
import { WriteSummary } from './WriteSummary';

const preview: WritePreview = {
  createdTotal: 3,
  createdLocalIds: ['a', 'b', 'c'],
  createdByType: { Feature: 1, Requirement: 2 },
  excluded: { direct: 1, viaAncestor: 0 },
  parentLinks: 2,
  existingGettingChildren: 0,
  existingWithoutNewParentLink: 0,
  traceLinks: { planned: 0, skipped: 0 },
  alreadyWritten: 0,
  figuresToAttach: 0,
  figuresUnavailable: 0,
  hasWork: true,
  figuresOnly: false,
};
const review = { edited: 0, single: 3, bulk: 0, bulkSpotChecked: 0, group: 0, earlier: 0, notReviewed: 0 };
const props = {
  warnings: { open: { fix: 0, review: 0, info: 0 }, handled: 0 },
};

describe('WriteSummary', () => {
  it('says it is checking while the preview loads', () => {
    render(<WriteSummary {...props} state={{ status: 'loading' }} />);
    expect(screen.getByRole('status')).toHaveTextContent('Checking what will be written');
  });

  it('says it could not check, and does not block the write', () => {
    render(<WriteSummary {...props} state={{ status: 'error' }} />);
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't check what will be written");
  });

  it('timeout state says the check timed out and still allows writing', () => {
    render(<WriteSummary {...props} state={{ status: 'error', reason: 'timeout' }} />);
    expect(screen.getByRole('alert')).toHaveTextContent('The check took too long. You can still write, or close this and try again.');
  });

  it('announces the outcome from the same status region once the preview is ready', () => {
    const { rerender } = render(<WriteSummary {...props} state={{ status: 'loading' }} />);
    const region = screen.getByRole('status');
    rerender(<WriteSummary {...props} state={{ status: 'ready', preview, review }} />);
    expect(screen.getByRole('status')).toBe(region);
    expect(region).toHaveTextContent('Ready: 3 items will be created.');
  });

  it('announces a write of zero items as nothing to write', () => {
    render(<WriteSummary {...props} state={{ status: 'ready', preview: { ...preview, createdTotal: 0, createdLocalIds: [], createdByType: {}, parentLinks: 0 }, review }} />);
    expect(screen.getByRole('status')).toHaveTextContent('Ready: nothing will be created, so there is nothing to write.');
  });

  it('announces a figures-only write as attaching figures, not as nothing to write', () => {
    const figs = { ...preview, createdTotal: 0, createdLocalIds: [], createdByType: {}, parentLinks: 0, figuresToAttach: 36, figuresOnly: true };
    const { rerender } = render(<WriteSummary {...props} state={{ status: 'ready', preview: figs, review }} />);
    expect(screen.getByRole('status')).toHaveTextContent('No new items will be created. 36 figures will be attached to their items in Azure DevOps.');
    expect(screen.getByRole('status')).not.toHaveTextContent(/nothing to write/);
    rerender(<WriteSummary {...props} state={{ status: 'ready', preview: { ...figs, figuresToAttach: 1 }, review }} />);
    expect(screen.getByRole('status')).toHaveTextContent('No new items will be created. 1 figure will be attached to their items in Azure DevOps.');
  });

  it('announces a retry with only links left as work to finish', () => {
    const retry = { ...preview, createdTotal: 0, createdLocalIds: [], createdByType: {}, parentLinks: 3, alreadyWritten: 4 };
    render(<WriteSummary {...props} state={{ status: 'ready', preview: retry, review }} />);
    expect(screen.getByRole('status')).toHaveTextContent('Ready: nothing new to create; 3 parent links remain.');
  });

  it('says only what it can stand behind when the check fails', () => {
    render(<WriteSummary {...props} state={{ status: 'error' }} />);
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't check what will be written. You can still write.");
    expect(screen.getByRole('alert')).not.toHaveTextContent('count above');
  });

  it('says, before writing, that every item carries the AI notice (owner decision 2026-12-14)', () => {
    render(<WriteSummary {...props} state={{ status: 'ready', preview, review }} />);
    expect(screen.getByTestId('write-ai-label')).toHaveTextContent('Each item’s description ends with “AI-generated content may be incorrect”.');
  });

  it('shows the breakdown once, and lists the exclusions apart, once, with their count', () => {
    render(<WriteSummary {...props} state={{ status: 'ready', preview, review }} />);
    expect(screen.getByTestId('write-breakdown')).toHaveTextContent('3 new work items: 1 Feature, 2 Requirements.');
    expect(screen.getByText('Review: 3 approved one by one.')).toBeInTheDocument();
    expect(screen.getByTestId('write-breakdown')).not.toHaveTextContent(/left out|excluded/);
    expect(screen.getByTestId('write-check-excluded')).toHaveTextContent('1 excluded (1 by you)');
    expect(screen.getAllByText(/new work item/)).toHaveLength(1);
  });

  // Finding 2026-12-14: where the items land, as two readable rows, in the summary itself.
  it('shows the area path and the parent (title and ID) as separate rows', () => {
    render(
      <WriteSummary
        {...props}
        state={{ status: 'ready', preview, review }}
        destination={{ areaPath: 'Compliance\\Auth\\A very long area path name that must wrap', parent: { id: 4021, title: 'Radar Subsystem' } }}
      />,
    );
    const rows = screen.getByTestId('write-destination');
    expect(within(rows).getByText('Area Path').nextElementSibling).toHaveTextContent('Compliance\\Auth\\A very long area path name that must wrap');
    expect(within(rows).getByText('Parent').nextElementSibling).toHaveTextContent('Radar Subsystem#4021');
  });

  it('keeps handled warnings out of the check list: a plain line in the summary when none is still open', () => {
    render(<WriteSummary {...props} warnings={{ open: { fix: 0, review: 0, info: 2 }, handled: 1 }} state={{ status: 'ready', preview, review }} />);
    expect(screen.queryByTestId('write-check-warnings')).toBeNull();
    expect(screen.getByTestId('write-breakdown')).toHaveTextContent('1 warning marked handled.');
  });

  it('says when there is no parent, and names generated Features and skipped trace links in the short list', () => {
    render(
      <WriteSummary
        {...props}
        state={{ status: 'ready', preview: { ...preview, traceLinks: { planned: 2, skipped: 1 } }, review }}
        destination={{ areaPath: 'Compliance\\Auth', parent: null }}
        generatedFeatures={2}
      />,
    );
    expect(within(screen.getByTestId('write-destination')).getByText('Parent').nextElementSibling).toHaveTextContent(/^None/);
    expect(screen.getByTestId('write-check-generated')).toHaveTextContent('2 generated Features: not sections of the document');
    expect(screen.getByTestId('write-check-trace-skipped')).toHaveTextContent('1 trace link skipped');
    expect(screen.getByTestId('write-breakdown')).toHaveTextContent('2 trace links will be added.');
    expect(screen.getByTestId('write-breakdown')).not.toHaveTextContent(/will not be added/);
  });

  it('shows N figures will be attached', () => {
    render(<WriteSummary {...props} state={{ status: 'ready', preview: { ...preview, figuresToAttach: 4 }, review }} />);
    expect(screen.getByText('4 figures will be attached.')).toBeInTheDocument();
  });

  it('says 1 figure will be attached in the singular', () => {
    render(<WriteSummary {...props} state={{ status: 'ready', preview: { ...preview, figuresToAttach: 1 }, review }} />);
    expect(screen.getByText('1 figure will be attached.')).toBeInTheDocument();
  });

  it('shows no figures line when there are none', () => {
    render(<WriteSummary {...props} state={{ status: 'ready', preview, review }} />);
    expect(screen.queryByText(/will be attached/)).not.toBeInTheDocument();
  });

  it('says to fix blocking warnings before writing, and does not say the write is allowed', () => {
    render(<WriteSummary {...props} warnings={{ open: { fix: 2, review: 1, info: 4 }, handled: 3 }} state={{ status: 'ready', preview, review }} />);
    expect(screen.getByText(/2 warnings to fix and 1 to check are still open\. Fix them before you write\./)).toBeInTheDocument();
    expect(screen.queryByText(/You can still write/)).not.toBeInTheDocument();
    expect(screen.getByText(/3 marked handled/)).toBeInTheDocument();
  });

  it('still allows the write when only review warnings are open', () => {
    render(<WriteSummary {...props} warnings={{ open: { fix: 0, review: 1, info: 0 }, handled: 0 }} state={{ status: 'ready', preview, review }} />);
    expect(screen.getByText(/1 to check is still open\. You can still write\./)).toBeInTheDocument();
  });

  describe('shortcut actions', () => {
    const ready = { status: 'ready' as const, preview: { ...preview, excluded: { direct: 0, viaAncestor: 0 } }, review };
    const warn = (fix: number) => ({ open: { fix, review: 0, info: 0 }, handled: 0 });

    it('shows no actions section when nothing applies', () => {
      render(<WriteSummary {...props} state={ready} onReviewUnreviewed={() => {}} onShowWarnings={() => {}} onShowExcluded={() => {}} />);
      expect(screen.queryByRole('button')).toBeNull();
    });

    it('shows no button without its callback, even when the count is above zero', () => {
      render(<WriteSummary {...props} warnings={warn(2)} state={{ ...ready, review: { ...review, notReviewed: 2 } }} />);
      expect(screen.queryByRole('button')).toBeNull();
    });

    it('offers "Review unreviewed items" beside the unreviewed count, and calls back', async () => {
      const onReviewUnreviewed = vi.fn();
      render(<WriteSummary {...props} onReviewUnreviewed={onReviewUnreviewed} state={{ ...ready, review: { ...review, notReviewed: 4 } }} />);
      const row = screen.getByTestId('write-check-review');
      expect(row).toHaveTextContent('4 not reviewed');
      await userEvent.click(within(row).getByRole('button', { name: 'Review unreviewed items' }));
      expect(onReviewUnreviewed).toHaveBeenCalledTimes(1);
      expect(screen.queryByText(/Review: .*not reviewed/)).toBeNull(); // said once, in the list
    });

    it('does not offer the review button while loading', () => {
      render(<WriteSummary {...props} onReviewUnreviewed={() => {}} state={{ status: 'loading' }} />);
      expect(screen.queryByRole('button', { name: /unreviewed/i })).toBeNull();
    });

    it('offers to go to warnings to fix, singular and plural, and calls back', async () => {
      const onShowWarnings = vi.fn();
      const { rerender } = render(<WriteSummary {...props} warnings={warn(1)} onShowWarnings={onShowWarnings} state={ready} />);
      await userEvent.click(within(screen.getByTestId('write-check-warnings')).getByRole('button', { name: 'Go to the warning to fix' }));
      expect(onShowWarnings).toHaveBeenCalledTimes(1);
      rerender(<WriteSummary {...props} warnings={warn(3)} onShowWarnings={onShowWarnings} state={ready} />);
      expect(screen.getByTestId('write-check-warnings')).toHaveTextContent('3 warnings to fix');
      expect(screen.getByRole('button', { name: 'Go to the warnings to fix' })).toBeInTheDocument();
    });

    it('offers to show excluded items (direct plus under an excluded parent), and calls back', async () => {
      const onShowExcluded = vi.fn();
      const state = { ...ready, preview: { ...preview, excluded: { direct: 1, viaAncestor: 2 } } };
      render(<WriteSummary {...props} onShowExcluded={onShowExcluded} state={state} />);
      const row = screen.getByTestId('write-check-excluded');
      expect(row).toHaveTextContent('3 excluded (1 by you, 2 under an excluded parent)');
      await userEvent.click(within(row).getByRole('button', { name: 'Show excluded items' }));
      expect(onShowExcluded).toHaveBeenCalledTimes(1);
    });

    it('draws the actions as outlined buttons', () => {
      render(<WriteSummary {...props} warnings={warn(1)} onShowWarnings={() => {}} state={ready} />);
      // class pin: jsdom has no layout
      expect(screen.getByRole('button', { name: /warning to fix/i }).className).toContain('border-field-border');
    });
  });

  it('no longer has a back-to-the-tree link', () => {
    render(<WriteSummary {...props} state={{ status: 'ready', preview, review }} />);
    expect(screen.queryByRole('button', { name: 'Back to the tree' })).toBeNull();
  });
});
