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
  existingItemsChanged: 0,
  existingChanges: [],
  figuresUnavailable: 0,
  hasWork: true,
  figuresOnly: false,
};
const review = { edited: 0, single: 3, group: 0, earlier: 0, notReviewed: 0 };
const props = {
  warnings: { open: { fix: 0, review: 0, info: 0 }, handled: 0 },
};

describe('WriteSummary', () => {
  it('lists what may be missing, to check before writing', () => {
    render(<WriteSummary {...props} missing={['2 requirements are in no item.']} state={{ status: 'ready', preview, review }} />);
    expect(screen.getByText('2 requirements are in no item.')).toBeInTheDocument();
  });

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

  it('shows what is created, linked and changed as three numbers, each said once', () => {
    render(<WriteSummary {...props} state={{ status: 'ready', preview, review }} />);
    const created = screen.getByTestId('write-tile-created');
    expect(within(created).getByText('3')).toBeInTheDocument();
    expect(within(created).getByText('created')).toBeInTheDocument();
    expect(within(created).getByText('1 Feature, 2 Requirements')).toBeInTheDocument();
    expect(within(screen.getByTestId('write-tile-links')).getByText('2')).toBeInTheDocument();
    expect(within(screen.getByTestId('write-tile-links')).getByText('2 parent links')).toBeInTheDocument();
    expect(within(screen.getByTestId('write-tile-changed')).getByText('No existing item touched')).toBeInTheDocument();
    // The sentences the numbers replace are not said a second time.
    expect(screen.queryByText(/new work item/)).toBeNull();
    expect(screen.queryByText(/parent links will be added/)).toBeNull();
  });

  it('lists the exclusions apart, once, with their count, and keeps the review line', () => {
    render(<WriteSummary {...props} state={{ status: 'ready', preview, review }} />);
    expect(screen.getByText('Review: 3 approved one by one.')).toBeInTheDocument();
    expect(screen.getByTestId('write-breakdown')).not.toHaveTextContent(/left out|excluded/);
    expect(screen.getByTestId('write-check-excluded')).toHaveTextContent('1 excluded (1 by you)');
  });

  it('names the existing items that change in their own block, and draws none when none change', () => {
    const { rerender } = render(<WriteSummary {...props} state={{ status: 'ready', preview, review }} />);
    expect(screen.queryByTestId('write-existing')).toBeNull();
    rerender(<WriteSummary {...props} state={{ status: 'ready', preview: { ...preview, existingGettingChildren: 2, existingItemsChanged: 2, existingWithoutNewParentLink: 1 }, review }} />);
    const block = screen.getByTestId('write-existing');
    expect(within(block).getByRole('heading', { name: 'Existing items that change' })).toBeInTheDocument();
    expect(block).toHaveTextContent('2 existing items will get new children.');
    expect(block).toHaveTextContent('1 existing item keeps their current parent: no parent link is added to it.');
    expect(within(screen.getByTestId('write-tile-changed')).getByText('2')).toBeInTheDocument();
    expect(screen.getByTestId('write-breakdown')).not.toHaveTextContent(/existing item/);
  });

  it('lists each existing item that changes, with where each new link comes from and any Customer ID to fill', () => {
    const AFFECTS = 'Microsoft.VSTS.Common.Affects-Forward';
    const existingChanges = [
      { adoId: 500, title: 'Triangle Properties', links: [{ fromLocalId: 'r1', fromTitle: 'The housing shall withstand 20 G shock.', referenceName: AFFECTS }], fillCustomerId: null },
      { adoId: 612, title: 'External envelope', links: [{ fromLocalId: 'f', fromTitle: '4.2 Dimensions', referenceName: AFFECTS }], fillCustomerId: '004.2-02' },
    ];
    render(<WriteSummary {...props} state={{ status: 'ready', preview: { ...preview, existingItemsChanged: 2, existingChanges }, review }} />);
    const block = screen.getByTestId('write-existing');
    expect(within(block).getByRole('heading', { name: 'Existing items that change' })).toBeInTheDocument();
    const first = within(block).getByTestId('write-existing-500');
    expect(first).toHaveTextContent('#500');
    expect(first).toHaveTextContent('Triangle Properties');
    expect(first).toHaveTextContent('New “Affected by” link from The housing shall withstand 20 G shock.');
    const second = within(block).getByTestId('write-existing-612');
    expect(second).toHaveTextContent('New “Affected by” link from 4.2 Dimensions');
    expect(second).toHaveTextContent('Customer ID filled with 004.2-02 (empty now)');
    expect(within(screen.getByTestId('write-tile-changed')).getByText('2')).toBeInTheDocument();
  });

  it('puts each change to an existing item on its own row, a link or a fill with its own icon', () => {
    const AFFECTS = 'Microsoft.VSTS.Common.Affects-Forward';
    const existingChanges = [
      {
        adoId: 500, title: 'Triangle Properties', fillCustomerId: '004.1-01',
        links: [{ fromLocalId: 'a', fromTitle: 'The housing shall withstand 20 G shock.', referenceName: AFFECTS }, { fromLocalId: 'b', fromTitle: 'The pins shall hold alignment.', referenceName: AFFECTS }],
      },
    ];
    render(<WriteSummary {...props} state={{ status: 'ready', preview: { ...preview, existingItemsChanged: 1, existingChanges }, review }} />);
    const rows = within(screen.getByTestId('write-existing-500')).getAllByRole('listitem');
    expect(rows).toHaveLength(3);
    expect(rows[0]).toHaveTextContent('New “Affected by” link from The housing shall withstand 20 G shock.');
    expect(rows[1]).toHaveTextContent('New “Affected by” link from The pins shall hold alignment.');
    expect(rows[2]).toHaveTextContent('Customer ID filled with 004.1-01 (empty now)');
    for (const row of rows) expect(row.querySelector('svg')).not.toBeNull();
    for (const row of rows.slice(1)) expect(row.className).toMatch(/border-t/);
  });

  it('keeps the children sentence beside the list when existing items also get children', () => {
    const existingChanges = [{ adoId: 500, title: 'T', links: [{ fromLocalId: 'r', fromTitle: 'R', referenceName: 'k' }], fillCustomerId: null }];
    render(<WriteSummary {...props} state={{ status: 'ready', preview: { ...preview, existingGettingChildren: 1, existingItemsChanged: 2, existingChanges }, review }} />);
    const block = screen.getByTestId('write-existing');
    expect(block).toHaveTextContent('1 existing item will get new children.');
    expect(within(block).getByTestId('write-existing-500')).toBeInTheDocument();
  });

  it('shows a figures number only when figures are to be attached', () => {
    const { rerender } = render(<WriteSummary {...props} state={{ status: 'ready', preview, review }} />);
    expect(screen.queryByTestId('write-tile-figures')).toBeNull();
    rerender(<WriteSummary {...props} state={{ status: 'ready', preview: { ...preview, figuresToAttach: 4 }, review }} />);
    expect(within(screen.getByTestId('write-tile-figures')).getByText('4')).toBeInTheDocument();
  });

  it('says a retry with nothing new to create in one line, beside zero created', () => {
    const retry = { ...preview, createdTotal: 0, createdLocalIds: [], createdByType: {}, parentLinks: 3, alreadyWritten: 4 };
    render(<WriteSummary {...props} state={{ status: 'ready', preview: retry, review }} />);
    expect(within(screen.getByTestId('write-tile-created')).getByText('4 items already written')).toBeInTheDocument();
    expect(screen.getByTestId('write-breakdown')).toHaveTextContent('Nothing new to create; 3 parent links remain. 4 items are already written.');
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

  it('says how many new top-level items are linked under the parent when there are several, and nothing extra for one', () => {
    const { rerender } = render(
      <WriteSummary
        {...props}
        state={{ status: 'ready', preview, review }}
        destination={{ areaPath: 'Compliance\\Auth', parent: { id: 4021, title: 'Radar Subsystem', linkedRoots: 2 } }}
      />,
    );
    expect(screen.getByTestId('write-linked-roots')).toHaveTextContent('2 new top-level items are linked under it');
    rerender(
      <WriteSummary
        {...props}
        state={{ status: 'ready', preview, review }}
        destination={{ areaPath: 'Compliance\\Auth', parent: { id: 4021, title: 'Radar Subsystem', linkedRoots: 1 } }}
      />,
    );
    expect(screen.queryByTestId('write-linked-roots')).not.toBeInTheDocument();
  });

  it('says which existing top-level items stay where they are, so a reused one is never silently skipped', () => {
    render(
      <WriteSummary
        {...props}
        state={{ status: 'ready', preview, review }}
        destination={{ areaPath: 'Compliance\\Auth', parent: { id: 4021, title: 'Radar Subsystem', linkedRoots: 1, existingRoots: 1 } }}
      />,
    );
    expect(screen.getByTestId('write-linked-roots')).toHaveTextContent('1 new top-level item is linked under it. 1 existing top-level item stays where it is, not moved.');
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
    expect(within(screen.getByTestId('write-tile-links')).getByText('2 parent links, 2 trace links')).toBeInTheDocument();
    expect(screen.getByTestId('write-breakdown')).not.toHaveTextContent(/will not be added/);
  });

  it('shows the number of figures once, as a tile, and keeps the advice to check them by position', () => {
    render(<WriteSummary {...props} state={{ status: 'ready', preview: { ...preview, figuresToAttach: 4 }, review }} />);
    expect(within(screen.getByTestId('write-tile-figures')).getByText('4')).toBeInTheDocument();
    expect(within(screen.getByTestId('write-tile-figures')).getByText('figures')).toBeInTheDocument();
    expect(screen.queryByText('4 figures will be attached.')).not.toBeInTheDocument();
    expect(screen.getByText('Figures are attached by position. Check each one next to its item before you write.')).toBeInTheDocument();
  });

  it('says 1 figure in the singular', () => {
    render(<WriteSummary {...props} state={{ status: 'ready', preview: { ...preview, figuresToAttach: 1 }, review }} />);
    expect(within(screen.getByTestId('write-tile-figures')).getByText('figure')).toBeInTheDocument();
  });

  it('shows no figures tile and no figures advice when there are none', () => {
    render(<WriteSummary {...props} state={{ status: 'ready', preview, review }} />);
    expect(screen.queryByTestId('write-tile-figures')).toBeNull();
    expect(screen.queryByText(/attached by position/)).not.toBeInTheDocument();
  });

  it('gives each number its own icon, as the app draws a count', () => {
    render(<WriteSummary {...props} state={{ status: 'ready', preview: { ...preview, figuresToAttach: 2, existingGettingChildren: 1 }, review }} />);
    for (const id of ['created', 'links', 'changed', 'figures']) {
      expect(screen.getByTestId(`write-tile-${id}`).querySelector('svg')).not.toBeNull();
    }
  });

  it('heads where the items land and what to check with an icon and a name', () => {
    render(
      <WriteSummary
        {...props}
        warnings={{ open: { fix: 1, review: 0, info: 0 }, handled: 0 }}
        state={{ status: 'ready', preview, review }}
        destination={{ areaPath: 'Compliance\\Auth', parent: null }}
      />,
    );
    const landing = screen.getByRole('heading', { name: 'Where it lands' });
    expect(landing.querySelector('svg')).not.toBeNull();
    expect(screen.getByTestId('write-destination')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Check before writing' }).querySelector('svg')).not.toBeNull();
  });

  it('divides the summary into named parts, each a region with its own heading', () => {
    render(
      <WriteSummary
        {...props}
        warnings={{ open: { fix: 1, review: 0, info: 0 }, handled: 0 }}
        state={{ status: 'ready', preview: { ...preview, existingGettingChildren: 1, existingItemsChanged: 1 }, review }}
        destination={{ areaPath: 'Compliance\\Auth', parent: null }}
      />,
    );
    for (const name of ['Where it lands', 'What will be written', 'Existing items that change', 'Notes', 'Check before writing']) {
      const heading = screen.getByRole('heading', { name });
      expect(heading.closest('section')).not.toBeNull();
    }
    // Every part after the first starts with its own divider line.
    const parts = screen.getAllByRole('region');
    expect(parts.length).toBeGreaterThanOrEqual(4);
    for (const part of parts.slice(1)) expect(part.className).toMatch(/\bborder(-t)?\b/);
  });

  it('has no notes heading when there are no notes', () => {
    render(<WriteSummary {...props} state={{ status: 'loading' }} />);
    expect(screen.queryByRole('heading', { name: 'Notes' })).toBeNull();
  });

  it('keeps the three numbers in one row, and puts figures in a two-by-two block only when there are figures', () => {
    const { rerender } = render(<WriteSummary {...props} state={{ status: 'ready', preview, review }} />);
    expect(screen.getByTestId('write-tiles')).toHaveClass('grid-cols-3');
    rerender(<WriteSummary {...props} state={{ status: 'ready', preview: { ...preview, figuresToAttach: 2 }, review }} />);
    expect(screen.getByTestId('write-tiles')).toHaveClass('grid-cols-2');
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

    it('offers "Go to Final review" beside the unreviewed count, and calls back', async () => {
      const onReviewUnreviewed = vi.fn();
      render(<WriteSummary {...props} onReviewUnreviewed={onReviewUnreviewed} state={{ ...ready, review: { ...review, notReviewed: 4 } }} />);
      const row = screen.getByTestId('write-check-review');
      expect(row).toHaveTextContent('4 not reviewed');
      await userEvent.click(within(row).getByRole('button', { name: 'Go to Final review' }));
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
  it('sets the summary in two columns so the dialog is wide, not tall: where it lands, the figures and the notes beside what changes in existing items and what to check', () => {
    const existingChanges = [{ adoId: 4514, title: 'Shock survivability', links: [{ fromLocalId: 'a', fromTitle: 'Housing', referenceName: 'Microsoft.VSTS.Common.Affects-Forward' }], fillCustomerId: null }];
    render(
      <WriteSummary
        {...props}
        destination={{ areaPath: 'P\\Area', parent: null }}
        warnings={{ open: { fix: 0, review: 1, info: 0 }, handled: 0 }}
        state={{ status: 'ready', preview: { ...preview, existingItemsChanged: 1, existingChanges }, review: { ...review, notReviewed: 3 } }}
      />,
    );
    const main = screen.getByTestId('write-column-main');
    const changes = screen.getByTestId('write-column-changes');
    expect(within(main).getByTestId('write-destination')).toBeInTheDocument();
    expect(within(main).getByTestId('write-tiles')).toBeInTheDocument();
    expect(within(main).getByTestId('write-breakdown')).toBeInTheDocument();
    expect(within(changes).getByTestId('write-existing-4514')).toBeInTheDocument();
    expect(within(changes).getByTestId('write-checks')).toBeInTheDocument();
  });
});
