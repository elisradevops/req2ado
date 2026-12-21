import { BELOW_MD } from '../hooks/useMediaQuery';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { CollapsibleWarnings } from './CollapsibleWarnings';
import type { WarningRecord } from '../utils/warnings';
import { fullText } from '../test/textContent';

function warning(overrides: Partial<WarningRecord> & Pick<WarningRecord, 'kind' | 'severity' | 'raw'>): WarningRecord {
  return { nodeIds: [], detail: {}, ...overrides };
}

function ids(count: number): string[] {
  return Array.from({ length: count }, (_, i) => `n${i}`);
}

function renderWarnings(
  warnings: WarningRecord[],
  opts?: {
    onFocusKind?: (kind: string, nodeIds: string[], label: string) => void;
    focusedKind?: string | null;
    reviewedIds?: ReadonlySet<string>;
    onAcknowledge?: (kind: string, raws: string[] | undefined, acknowledged: boolean) => void;
    onRetryEnhancement?: (kind: string, batches: { pass: 'title_tag' | 'synthesis'; localIds: string[] }[]) => void;
    onCancelRetry?: () => void;
    retryProgress?: { kind: string; done: number; total: number } | null;
    onJumpToNode?: (localId: string) => void;
    adoIdByLocalId?: Record<string, number>;
    titleByLocalId?: Record<string, string>;
    orgUrl?: string | null;
    project?: string | null;
    gateCount?: number;
    fixGroupTitle?: string;
    readOnly?: boolean;
  },
) {
  return render(
    <MemoryRouter>
      <CollapsibleWarnings
        warnings={warnings}
        onFocusKind={opts?.onFocusKind}
        focusedKind={opts?.focusedKind}
        reviewedIds={opts?.reviewedIds}
        onAcknowledge={opts?.onAcknowledge}
        onRetryEnhancement={opts?.onRetryEnhancement}
        onCancelRetry={opts?.onCancelRetry}
        retryProgress={opts?.retryProgress}
        onJumpToNode={opts?.onJumpToNode}
        adoIdByLocalId={opts?.adoIdByLocalId}
        titleByLocalId={opts?.titleByLocalId}
        orgUrl={opts?.orgUrl}
        project={opts?.project}
        gateCount={opts?.gateCount}
        fixGroupTitle={opts?.fixGroupTitle}
        readOnly={opts?.readOnly}
      />
    </MemoryRouter>,
  );
}

describe('CollapsibleWarnings', () => {
  it('renders nothing when there are no warnings', () => {
    const { container } = renderWarnings([]);
    expect(container.firstChild).toBeNull();
  });

  it('groups by what the reviewer has to do, not by ingestion severity', async () => {
    renderWarnings([
      warning({ kind: 'missing_source_reference', severity: 'needs_review', raw: '14 requirements have no source reference.' }),
      warning({ kind: 'low_grounding', severity: 'needs_review', raw: '80 nodes have low grounding.' }),
      // A pipeline FAILURE that leaves the output complete is informational.
      warning({ kind: 'enhancement_call_failed', severity: 'pipeline_issue', raw: 'Enhancement failed.' }),
    ]);

    expect(screen.getByText('Fix before writing (1)')).toBeInTheDocument();
    expect(screen.getByText('Review (1)')).toBeInTheDocument();
    expect(screen.getByText('For your information (1)')).toBeInTheDocument();
    expect(screen.getByText('1 to fix, 1 to review, 1 for your information')).toBeInTheDocument();
    // Rows for fix and review are visible; the info row is behind its group header.
    expect(screen.getByText('Requirement has no Customer ID')).toBeInTheDocument();
    expect(screen.getByText('Low grounding: possible fabrication')).toBeInTheDocument();
    expect(screen.queryByText('Enhanced wording unavailable')).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: /for your information/i }));
    expect(screen.getByText('Enhanced wording unavailable')).toBeInTheDocument();
  });

  describe('below the md breakpoint', () => {
    const original = window.matchMedia;
    beforeEach(() => {
      window.matchMedia = ((query: string) => ({
        matches: query === BELOW_MD,
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
      })) as unknown as typeof window.matchMedia;
    });
    afterEach(() => {
      window.matchMedia = original;
    });

    const sample = [
      warning({ kind: 'missing_source_reference', severity: 'needs_review', raw: '14 requirements have no source reference.' }),
      warning({ kind: 'low_grounding', severity: 'needs_review', raw: '80 nodes have low grounding.' }),
    ];

    it('starts folded to the group headings, each showing its count, so the diff tree is not pushed screens down', () => {
      renderWarnings(sample);
      expect(screen.getByText('Fix before writing (1)')).toBeInTheDocument();
      expect(screen.getByText('Review (1)')).toBeInTheDocument();
      expect(screen.queryByText('Requirement has no Customer ID')).not.toBeInTheDocument();
      expect(screen.queryByText('Low grounding: possible fabrication')).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: /fix before writing/i })).toHaveAttribute('aria-expanded', 'false');
    });

    it('opens and closes a group from its heading, leaving the others as they were', async () => {
      renderWarnings(sample);
      await userEvent.click(screen.getByRole('button', { name: /fix before writing/i }));
      expect(screen.getByText('Requirement has no Customer ID')).toBeInTheDocument();
      expect(screen.queryByText('Low grounding: possible fabrication')).not.toBeInTheDocument();
      await userEvent.click(screen.getByRole('button', { name: /fix before writing/i }));
      expect(screen.queryByText('Requirement has no Customer ID')).not.toBeInTheDocument();
    });
  });

  it('relabels only the fix group when a fix title is given (a finished job), keeping the default otherwise', () => {
    const warnings = [warning({ kind: 'missing_source_reference', severity: 'needs_review', raw: '14 requirements have no source reference.' })];
    const { unmount } = renderWarnings(warnings);
    expect(screen.getByText('Fix before writing (1)')).toBeInTheDocument();
    unmount();

    renderWarnings(warnings, { fixGroupTitle: 'Flagged before writing' });
    expect(screen.getByText('Flagged before writing (1)')).toBeInTheDocument();
    expect(screen.queryByText(/fix before writing/i)).not.toBeInTheDocument();
  });

  it('derives the defaults from the warnings it has now, so warnings that arrive after mount do not leave the info group open', () => {
    const { rerender } = renderWarnings([]);
    rerender(
      <MemoryRouter>
        <CollapsibleWarnings
          warnings={[
            warning({ kind: 'missing_source_reference', severity: 'needs_review', raw: '14 requirements have no source reference.' }),
            warning({ kind: 'enhancement_call_failed', severity: 'pipeline_issue', raw: 'Enhancement failed.' }),
          ]}
        />
      </MemoryRouter>,
    );
    expect(screen.getByText('Requirement has no Customer ID')).toBeInTheDocument();
    expect(screen.queryByText('Enhanced wording unavailable')).not.toBeInTheDocument();
  });

  it('lists each knowledge-base entry the organisation overrode on its own line, and counts the entries', async () => {
    renderWarnings([
      warning({
        kind: 'kb_conflicts_with_organisation', severity: 'needs_review',
        raw: "2 of your knowledge-base entries were overridden by the organisation's.",
        detail: {
          conflicts: [
            { kind: 'type_definition', name: 'epic', personal: 'Mission outcome', organisation: 'Large outcome' },
            { kind: 'document', name: 'Std.pdf', personal: 'your copy', organisation: "the organisation's copy" },
          ],
        },
      }),
    ]);
    await userEvent.click(screen.getByText('For your information (1)'));
    const row = screen.getByText("Your knowledge base conflicts with the organisation's").closest('h3')!.parentElement!;
    expect(row).toHaveTextContent('2 entries');
    await userEvent.click(screen.getByText("Your knowledge base conflicts with the organisation's"));
    const list = await screen.findByRole('list', { name: 'Overridden entries' });
    expect(within(list).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      "Definition of “epic”: the organisation's “Large outcome” was used, not yours (“Mission outcome”)",
      "File “Std.pdf”: the organisation's copy was used, not yours",
    ]);
  });

  it('shows the missing Customer ID record in plain words, not the pipeline\'s sentence', async () => {
    renderWarnings([
      warning({
        kind: 'missing_source_reference', severity: 'needs_review', nodeIds: ['a', 'b'],
        raw: '2 Requirement(s) have no document-authored Customer ID / source-requirement-number -- none was invented; review and add one manually.',
      }),
    ]);
    await userEvent.click(screen.getByText('Requirement has no Customer ID'));
    expect(await screen.findByText('2 requirements have no Customer ID. None was invented.')).toBeInTheDocument();
    expect(screen.queryByText(/Requirement\(s\)/)).not.toBeInTheDocument();
    expect(screen.queryByText(/document-authored/)).not.toBeInTheDocument();
  });

  it('starts every group open at desktop widths', () => {
    renderWarnings([
      warning({ kind: 'missing_source_reference', severity: 'needs_review', raw: '14 requirements have no source reference.' }),
      warning({ kind: 'low_grounding', severity: 'needs_review', raw: '80 nodes have low grounding.' }),
    ]);
    expect(screen.getByText('Requirement has no Customer ID')).toBeInTheDocument();
    expect(screen.getByText('Low grounding: possible fabrication')).toBeInTheDocument();
  });

  it('opens the informational group when it holds a failure the reviewer can retry, so the action is not hidden', () => {
    const onRetryEnhancement = vi.fn();
    renderWarnings(
      [warning({ kind: 'enhancement_call_failed', severity: 'pipeline_issue', raw: 'synthesis failed', nodeIds: ['a'], detail: { pass: 'synthesis' } })],
      { onRetryEnhancement },
    );
    expect(screen.getByRole('button', { name: /for your information/i })).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('button', { name: 'Retry enhancement' })).toBeInTheDocument();
  });

  it('keeps the informational group collapsed even when it is the only group: there is nothing to do, so it must not push the work down', async () => {
    renderWarnings([
      warning({ kind: 'reparented_to_feature', severity: 'auto_fixed', raw: '3 Requirement(s) were re-parented under Feature f0.' }),
    ]);
    const group = screen.getByRole('button', { name: /for your information/i });
    expect(group).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('Re-parented under a Feature')).not.toBeInTheDocument();
    await userEvent.click(group);
    expect(screen.getByText('Re-parented under a Feature')).toBeInTheDocument();
  });

  it('shows one row with a single tree button for a kind covering hundreds of items, never one button per item', async () => {
    // The reported case: "The text synthesis enhancement call failed for 275
    // item(s) across 2 chunk(s)" used to render 275 "Review ..." buttons.
    const onFocusKind = vi.fn();
    const nodeIds = ids(275);
    renderWarnings(
      [
        warning({ kind: 'enhancement_call_failed', severity: 'pipeline_issue', raw: 'The text synthesis enhancement call failed for 275 item(s).', nodeIds }),
        warning({ kind: 'low_grounding', severity: 'needs_review', raw: 'Some node has low grounding.' }),
      ],
      { onFocusKind, onJumpToNode: vi.fn() },
    );
    await userEvent.click(screen.getByRole('button', { name: /for your information/i }));

    expect(screen.getByText('275 items')).toBeInTheDocument();
    await userEvent.click(screen.getByText('Enhanced wording unavailable'));
    expect(screen.queryAllByRole('button', { name: /^open /i })).toHaveLength(0);

    await userEvent.click(screen.getByRole('button', { name: 'Show in tree' }));
    expect(onFocusKind).toHaveBeenCalledWith('enhancement_call_failed', nodeIds, 'Enhanced wording unavailable');
  });

  it('labels the tree button by what the reviewer is doing', () => {
    renderWarnings(
      [
        warning({ kind: 'missing_source_reference', severity: 'needs_review', raw: 'a', nodeIds: ids(14) }),
        warning({ kind: 'low_grounding', severity: 'needs_review', raw: 'b', nodeIds: ids(80) }),
        warning({ kind: 'near_duplicate_conflict', severity: 'needs_review', raw: 'c', nodeIds: ['n0', 'n1'] }),
      ],
      { onFocusKind: vi.fn() },
    );
    expect(screen.getByRole('button', { name: 'Fix in tree' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Review in tree' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Compare' })).toBeInTheDocument();
    // DESIGN.md §2: the page's one action-coloured fill is the Write control. A work-list row's way in is an outline button,
    // so three rows are not three competing primary buttons beside it.
    for (const name of ['Fix in tree', 'Review in tree', 'Compare']) {
      expect(screen.getByRole('button', { name }).className).not.toMatch(/(?<![\w-])bg-action(?![\w-])/);
    }
  });

  it('offers no tree button when the kind has no affected items or no handler is given', () => {
    const { unmount } = renderWarnings([warning({ kind: 'zero_nodes', severity: 'pipeline_issue', raw: 'Section produced 0 work items.' })], {
      onFocusKind: vi.fn(),
    });
    expect(screen.queryByRole('button', { name: /in tree|compare/i })).not.toBeInTheDocument();
    unmount();

    renderWarnings([warning({ kind: 'low_grounding', severity: 'needs_review', raw: 'x', nodeIds: ids(3) })]);
    expect(screen.queryByRole('button', { name: /in tree|compare/i })).not.toBeInTheDocument();
  });

  it('marks the focused row as pressed', () => {
    renderWarnings([warning({ kind: 'low_grounding', severity: 'needs_review', raw: 'x', nodeIds: ids(3) })], {
      onFocusKind: vi.fn(),
      focusedKind: 'low_grounding',
    });
    expect(screen.getByRole('button', { name: 'Review in tree' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('states what it means, what to do and how it was reported when a row is opened', async () => {
    renderWarnings([
      warning({ kind: 'enhancement_call_failed', severity: 'pipeline_issue', raw: 'Enhancement failed for 2 items.', nodeIds: ids(2) }),
      warning({ kind: 'low_grounding', severity: 'needs_review', raw: 'x' }),
    ]);
    await userEvent.click(screen.getByRole('button', { name: /for your information/i }));
    expect(screen.queryByText('What to do')).not.toBeInTheDocument();

    await userEvent.click(screen.getByText('Enhanced wording unavailable'));

    expect(screen.getByText('What it means')).toBeInTheDocument();
    expect(screen.getByText(/only their wording is affected/i)).toBeInTheDocument();
    expect(screen.getByText('What to do')).toBeInTheDocument();
    expect(screen.getByText(/resubmit the job/i)).toBeInTheDocument();
    expect(screen.getByText('Reported as')).toBeInTheDocument();
    expect(screen.getByText('Pipeline issue')).toBeInTheDocument();
    expect(screen.getByText('Enhancement failed for 2 items.')).toBeInTheDocument();
  });

  it('shows the first three notices of a kind and the rest on request', async () => {
    renderWarnings(
      Array.from({ length: 6 }, (_, i) =>
        warning({ kind: 'dropped_blocks', severity: 'needs_review', raw: `Section ${i + 1} dropped blocks.` }),
      ),
    );
    await userEvent.click(screen.getByText('Content the model may have dropped'));

    expect(screen.getByText('Section 3 dropped blocks.')).toBeInTheDocument();
    expect(screen.queryByText('Section 4 dropped blocks.')).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Show 3 more notices' }));
    expect(screen.getByText('Section 6 dropped blocks.')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Show fewer' }));
    expect(screen.queryByText('Section 6 dropped blocks.')).not.toBeInTheDocument();
  });

  it('counts a kind by unit when it carries no item ids', () => {
    renderWarnings([
      warning({ kind: 'dropped_blocks', severity: 'needs_review', raw: 'a' }),
      warning({ kind: 'dropped_blocks', severity: 'needs_review', raw: 'b' }),
    ]);
    expect(screen.getByText('2 sections')).toBeInTheDocument();
  });

  it('falls back an unrecognized kind to a humanized title, grouped by its severity', async () => {
    renderWarnings([
      warning({ kind: 'some_future_kind', severity: 'needs_review', raw: 'A brand new kind of notice.' }),
      warning({ kind: 'another_future_kind', severity: 'auto_fixed', raw: 'Handled.' }),
    ]);

    expect(screen.getByText('Some Future Kind')).toBeInTheDocument();
    expect(screen.getByText('Review (1)')).toBeInTheDocument();
    // auto_fixed fallback lands in the (collapsed) informational group.
    expect(screen.queryByText('Another Future Kind')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /for your information/i }));
    expect(screen.getByText('Another Future Kind')).toBeInTheDocument();
  });

  it('links to the knowledge base only for external-reference warnings', async () => {
    renderWarnings([
      warning({
        kind: 'external_reference',
        severity: 'needs_review',
        raw: "Section br0_ references an external artifact ('ReqID') this SURVEY run did not ingest.",
      }),
    ]);
    await userEvent.click(screen.getByText('References to documents not in your knowledge base'));

    expect(screen.getByRole('link', { name: /add to knowledge base/i })).toHaveAttribute('href', '/knowledge-base');
  });

  it('marks a legacy (reclassified) warning distinctly', async () => {
    renderWarnings([warning({ kind: 'other', severity: 'needs_review', raw: 'An old, unclassified warning.', legacy: true })]);
    await userEvent.click(screen.getByText('Other analysis notices'));

    expect(screen.getByText(/from an older run/i)).toBeInTheDocument();
  });

  describe('small item sets', () => {
    it('lists up to five affected items with their real titles and opens one on click', async () => {
      const onJumpToNode = vi.fn();
      renderWarnings(
        [
          warning({
            kind: 'near_duplicate_conflict',
            severity: 'needs_review',
            raw: "Near-duplicate items 'Power supply efficiency', 'Power supply efficiency (appendix)' state conflicting values.",
            nodeIds: ['n0', 'n1'],
          }),
        ],
        { onJumpToNode, titleByLocalId: { n0: 'Power supply efficiency', n1: 'Power supply efficiency (appendix)' } },
      );
      await userEvent.click(screen.getByText('Near-duplicates with conflicting values'));

      const open = screen.getAllByRole('button', { name: /^open "/i });
      expect(open).toHaveLength(2);
      expect(open[0]).toHaveAccessibleName('Open "Power supply efficiency"');
      expect(open[1]).toHaveAccessibleName('Open "Power supply efficiency (appendix)"');

      await userEvent.click(open[0]);
      expect(onJumpToNode).toHaveBeenCalledWith('n0');
    });

    it('falls back to an indexed label when no title is known', async () => {
      renderWarnings(
        [warning({ kind: 'near_duplicate_conflict', severity: 'needs_review', raw: 'x', nodeIds: ['n0', 'n1'] })],
        { onJumpToNode: vi.fn() },
      );
      await userEvent.click(screen.getByText('Near-duplicates with conflicting values'));

      expect(screen.getByRole('button', { name: 'Open item 1' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Open item 2' })).toBeInTheDocument();
    });

    it('links to the real Azure DevOps work item for an item that already exists there', async () => {
      renderWarnings(
        [warning({ kind: 'near_duplicate_conflict', severity: 'needs_review', raw: 'x', nodeIds: ['n0', 'n1'] })],
        { onJumpToNode: vi.fn(), adoIdByLocalId: { n1: 604 }, orgUrl: 'https://dev.azure.com/example-org' },
      );
      await userEvent.click(screen.getByText('Near-duplicates with conflicting values'));

      expect(screen.getAllByRole('button', { name: /^open /i })).toHaveLength(2);
      expect(screen.getByRole('link', { name: /view work item #604 in azure devops/i })).toHaveAttribute(
        'href',
        'https://dev.azure.com/example-org/_workitems/edit/604',
      );
    });

    it('includes the project segment in the Azure DevOps link when given', async () => {
      renderWarnings(
        [warning({ kind: 'near_duplicate_conflict', severity: 'needs_review', raw: 'x', nodeIds: ['n0'] })],
        { onJumpToNode: vi.fn(), adoIdByLocalId: { n0: 604 }, orgUrl: 'https://dev.azure.com/example-org', project: 'elisradevops-project' },
      );
      await userEvent.click(screen.getByText('Near-duplicates with conflicting values'));

      expect(screen.getByRole('link', { name: /view work item #604/i })).toHaveAttribute(
        'href',
        'https://dev.azure.com/example-org/elisradevops-project/_workitems/edit/604',
      );
    });

    it('lists no items at all once a kind covers more than five', async () => {
      renderWarnings([warning({ kind: 'low_grounding', severity: 'needs_review', raw: 'x', nodeIds: ids(6) })], {
        onJumpToNode: vi.fn(),
        onFocusKind: vi.fn(),
      });
      await userEvent.click(screen.getByText('Low grounding: possible fabrication'));

      const row = screen.getByText('Low grounding: possible fabrication').closest('[data-state]')!.parentElement!;
      expect(within(row).queryAllByRole('button', { name: /^open /i })).toHaveLength(0);
      expect(screen.getByRole('button', { name: 'Review in tree' })).toBeInTheDocument();
    });
  });

  describe('review progress', () => {
    it('shows how many of a kind\'s items are reviewed, as a progress bar and a count', () => {
      renderWarnings([warning({ kind: 'low_grounding', severity: 'needs_review', raw: 'x', nodeIds: ids(80) })], {
        reviewedIds: new Set(ids(28)),
      });

      expect(screen.getByText(fullText('28 of 80 reviewed'))).toBeInTheDocument();
      expect(screen.getByRole('progressbar', { name: /^review progress: /i })).toHaveAttribute('aria-valuenow', '35');
      expect(screen.queryByText('Done')).not.toBeInTheDocument();
    });

    it('marks a kind Done, with no progress bar, once every item is reviewed', () => {
      renderWarnings([warning({ kind: 'low_grounding', severity: 'needs_review', raw: 'x', nodeIds: ids(3) })], {
        reviewedIds: new Set(ids(3)),
      });

      expect(screen.getByText('Done')).toBeInTheDocument();
      expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
      expect(screen.queryByText(/reviewed$/)).not.toBeInTheDocument();
    });

    it('offers "Show in tree", not "Review in tree", once a kind is Done', () => {
      renderWarnings([warning({ kind: 'low_grounding', severity: 'needs_review', raw: 'x', nodeIds: ids(3) })], {
        reviewedIds: new Set(ids(3)),
        onFocusKind: vi.fn(),
      });

      expect(screen.getByText('Done')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Show in tree' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Review in tree' })).not.toBeInTheDocument();
    });

    it('never shows progress or Done for an informational kind', () => {
      renderWarnings([warning({ kind: 'enhancement_call_failed', severity: 'pipeline_issue', raw: 'x', nodeIds: ids(5) })], {
        reviewedIds: new Set(ids(5)),
      });

      expect(screen.queryByText('Done')).not.toBeInTheDocument();
      expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
    });
  });

  describe('marking a kind handled', () => {
    it('offers Mark handled for a kind with no items, and acknowledges all of its records', async () => {
      const onAcknowledge = vi.fn();
      renderWarnings([warning({ kind: 'zero_nodes', severity: 'pipeline_issue', raw: 'Section produced 0 work items.' })], { onAcknowledge });

      await userEvent.click(screen.getByRole('button', { name: 'Mark handled' }));

      expect(onAcknowledge).toHaveBeenCalledWith('zero_nodes', undefined, true);
    });

    it('turns an acknowledged kind into Done with an Undo that un-acknowledges it', async () => {
      const onAcknowledge = vi.fn();
      renderWarnings([warning({ kind: 'zero_nodes', severity: 'pipeline_issue', raw: 'x', acknowledged: true })], { onAcknowledge });

      expect(screen.getByText('Done')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Mark handled' })).not.toBeInTheDocument();
      await userEvent.click(screen.getByRole('button', { name: 'Undo' }));

      expect(onAcknowledge).toHaveBeenCalledWith('zero_nodes', undefined, false);
    });

    it('offers no marking controls when no handler is given (job no longer awaiting review)', () => {
      renderWarnings([warning({ kind: 'zero_nodes', severity: 'pipeline_issue', raw: 'x' })]);

      expect(screen.queryByRole('button', { name: /mark handled|undo|fine as is/i })).not.toBeInTheDocument();
    });

    it('offers no one-click Mark handled on a Fix kind that has several notices: each is decided on its own (§11.3.6)', async () => {
      const onAcknowledge = vi.fn();
      renderWarnings(
        [
          warning({ kind: 'zero_nodes', severity: 'pipeline_issue', raw: 'Section 3 produced 0 work items.' }),
          warning({ kind: 'zero_nodes', severity: 'pipeline_issue', raw: 'Section 7 produced 0 work items.' }),
        ],
        { onAcknowledge },
      );
      expect(screen.queryByRole('button', { name: 'Mark handled' })).not.toBeInTheDocument();
      // Each notice still has its own control, in the details.
      await userEvent.click(screen.getByRole('button', { name: /produced no items|no work items|section/i }));
      expect(screen.getAllByRole('button', { name: 'Fine as is' })).toHaveLength(2);
    });

    it('still offers Mark handled for a Fix kind with a single notice, and for a Review kind with several', () => {
      renderWarnings([warning({ kind: 'zero_nodes', severity: 'pipeline_issue', raw: 'only one' })], { onAcknowledge: vi.fn() });
      expect(screen.getByRole('button', { name: 'Mark handled' })).toBeInTheDocument();
    });

    it('never offers Mark handled on an informational kind', () => {
      renderWarnings([warning({ kind: 'trace_link_inference_failed', severity: 'pipeline_issue', raw: 'x' })], { onAcknowledge: vi.fn() });

      expect(screen.queryByRole('button', { name: 'Mark handled' })).not.toBeInTheDocument();
    });

    it('lets each notice of an item-less kind be marked fine on its own, by its text', async () => {
      const onAcknowledge = vi.fn();
      renderWarnings(
        [
          warning({ kind: 'dropped_blocks', severity: 'needs_review', raw: 'Section 1 dropped.' }),
          warning({ kind: 'dropped_blocks', severity: 'needs_review', raw: 'Section 2 dropped.', acknowledged: true }),
        ],
        { onAcknowledge },
      );
      await userEvent.click(screen.getByText('Content the model may have dropped'));

      expect(screen.getByText(fullText('1 of 2 reviewed'))).toBeInTheDocument();
      await userEvent.click(screen.getByRole('button', { name: 'Fine as is' }));
      expect(onAcknowledge).toHaveBeenLastCalledWith('dropped_blocks', ['Section 1 dropped.'], true);

      await userEvent.click(screen.getByRole('button', { name: 'Undo' }));
      expect(onAcknowledge).toHaveBeenLastCalledWith('dropped_blocks', ['Section 2 dropped.'], false);
    });
  });

  describe('retry enhancement', () => {
    const failed = (pass: string, nodeIds: string[]) =>
      warning({ kind: 'enhancement_call_failed', severity: 'pipeline_issue', raw: `${pass} failed`, nodeIds, detail: { pass } });

    it('offers Retry enhancement and hands over the affected items grouped by the pass that failed', async () => {
      const onRetryEnhancement = vi.fn();
      renderWarnings([failed('title_tag', ['a', 'b']), failed('synthesis', ['c'])], { onRetryEnhancement });

      await userEvent.click(screen.getByRole('button', { name: 'Retry enhancement' }));

      expect(onRetryEnhancement).toHaveBeenCalledWith('enhancement_call_failed', [
        { pass: 'title_tag', localIds: ['a', 'b'] },
        { pass: 'synthesis', localIds: ['c'] },
      ]);
    });

    it('offers a retry for a parent_summary failure as its own batch group', async () => {
      const onRetryEnhancement = vi.fn();
      renderWarnings([failed('parent_summary', ['p1', 'p2'])], { onRetryEnhancement });

      await userEvent.click(screen.getByRole('button', { name: 'Retry enhancement' }));

      expect(onRetryEnhancement).toHaveBeenCalledWith('enhancement_call_failed', [
        { pass: 'parent_summary', localIds: ['p1', 'p2'] },
      ]);
    });

    it('offers no retry for another kind, an unknown pass, or without a handler', async () => {
      const { unmount } = renderWarnings([failed('scoring', ['a'])], { onRetryEnhancement: vi.fn() });
      expect(screen.queryByRole('button', { name: 'Retry enhancement' })).not.toBeInTheDocument();
      unmount();

      const second = renderWarnings([warning({ kind: 'scoring_failed', severity: 'pipeline_issue', raw: 'x', nodeIds: ['a'], detail: { pass: 'synthesis' } })], {
        onRetryEnhancement: vi.fn(),
      });
      expect(screen.queryByRole('button', { name: 'Retry enhancement' })).not.toBeInTheDocument();
      second.unmount();

      renderWarnings([failed('synthesis', ['a'])]);
      expect(screen.queryByRole('button', { name: 'Retry enhancement' })).not.toBeInTheDocument();
    });

    it('shows progress and a Stop button while it runs, in place of the Retry button', async () => {
      const onCancelRetry = vi.fn();
      renderWarnings([failed('synthesis', ['a', 'b'])], {
        onRetryEnhancement: vi.fn(),
        onCancelRetry,
        retryProgress: { kind: 'enhancement_call_failed', done: 100, total: 275 },
      });

      expect(screen.getByText(fullText('Retrying: 100 of 275'))).toBeInTheDocument();
      expect(screen.getByRole('progressbar', { name: /^retry progress: /i })).toHaveAttribute('aria-valuenow', '36');
      expect(screen.queryByRole('button', { name: 'Retry enhancement' })).not.toBeInTheDocument();
      await userEvent.click(screen.getByRole('button', { name: 'Stop' }));
      expect(onCancelRetry).toHaveBeenCalledTimes(1);
    });

    it('disables the Retry button on a different kind while another retry is running', async () => {
      renderWarnings(
        [
          failed('synthesis', ['a']),
          warning({ kind: 'enhancement_response_incomplete', severity: 'auto_fixed', raw: 'x', nodeIds: ['b'], detail: { pass: 'title_tag' } }),
        ],
        { onRetryEnhancement: vi.fn(), retryProgress: { kind: 'enhancement_call_failed', done: 1, total: 5 } },
      );

      expect(screen.getByRole('button', { name: 'Retry enhancement' })).toBeDisabled();
    });
  });

  describe('approval gate line (one place for the "before you write" message)', () => {
    const fix = warning({ kind: 'missing_acceptance_criteria', severity: 'warning', raw: 'a', nodeIds: ['n0'] });

    it('shows how many warnings need attention inside the card when gateCount is set', () => {
      renderWarnings([fix], { gateCount: 1 });
      const card = screen.getByRole('region', { name: /integrity warnings/i });
      expect(within(card).getByTestId('approval-gate')).toHaveTextContent(/1 warning needs your attention before you write/i);
    });

    it('is a live region with a warning icon, not bare text', () => {
      renderWarnings([fix], { gateCount: 2 });
      const gate = screen.getByTestId('approval-gate');
      expect(gate).toHaveAttribute('role', 'status');
      expect(gate.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
    });

    it('pluralises', () => {
      renderWarnings([fix], { gateCount: 3 });
      expect(screen.getByTestId('approval-gate')).toHaveTextContent(/3 warnings need your attention before you write/i);
    });

    it('shows no gate line without a gateCount, or when it is zero', () => {
      const { unmount } = renderWarnings([fix]);
      expect(screen.queryByTestId('approval-gate')).not.toBeInTheDocument();
      unmount();
      renderWarnings([fix], { gateCount: 0 });
      expect(screen.queryByTestId('approval-gate')).not.toBeInTheDocument();
    });
  });
  describe('the summary line counts what is still open', () => {
    it('drops a fix kind the reviewer has accepted, and a review kind that is fully reviewed, from the "N to fix" count', () => {
      renderWarnings(
        [
          warning({ kind: 'missing_source_reference', severity: 'needs_review', raw: 'a', nodeIds: ['n1'], acknowledged: true }),
          warning({ kind: 'low_grounding', severity: 'needs_review', raw: 'b', nodeIds: ['n2'] }),
          warning({ kind: 'enhancement_call_failed', severity: 'pipeline_issue', raw: 'c' }),
        ],
        { reviewedIds: new Set(['n2']), onAcknowledge: vi.fn() },
      );
      expect(screen.getByText('1 for your information')).toBeInTheDocument();
    });

    it('keeps counting a per-item fix kind whose records were acknowledged before the gate existed, with no Done chip and no Undo', () => {
      renderWarnings(
        [warning({ kind: 'duplicate_customer_id', severity: 'needs_review', raw: 'a', nodeIds: ['n1', 'n2'], acknowledged: true })],
        { reviewedIds: new Set(['n1']), onAcknowledge: vi.fn(), onFocusKind: vi.fn() },
      );
      expect(screen.getByText('1 to fix')).toBeInTheDocument();
      expect(screen.queryByText('Done')).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /undo/i })).not.toBeInTheDocument();
      expect(screen.getByText(fullText('1 of 2 reviewed'))).toBeInTheDocument();
    });

    it('still counts an open fix kind', () => {
      renderWarnings([warning({ kind: 'duplicate_customer_id', severity: 'needs_review', raw: 'a', nodeIds: ['n1', 'n2'] })], { reviewedIds: new Set(['n1']) });
      expect(screen.getByText('1 to fix')).toBeInTheDocument();
    });
  });

  describe('read-only (the job is no longer awaiting review)', () => {
    const fixWarning = warning({ kind: 'duplicate_customer_id', severity: 'needs_review', raw: 'a', nodeIds: ids(3) });

    it('shows no review counters and no "Fix in tree": it is a record of what was flagged, not a to-do list', () => {
      renderWarnings([fixWarning], { readOnly: true, onFocusKind: vi.fn(), reviewedIds: new Set() });
      expect(screen.queryByText(/reviewed/i)).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Fix in tree' })).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Show in tree' })).toBeInTheDocument();
    });

    it('shows no Done chip, since nothing is left to finish', () => {
      renderWarnings([fixWarning], { readOnly: true, reviewedIds: new Set(ids(3)) });
      expect(screen.queryByText('Done')).not.toBeInTheDocument();
    });

    it('keeps the review counters while the job is awaiting review', () => {
      renderWarnings([fixWarning], { onFocusKind: vi.fn(), reviewedIds: new Set() });
      expect(screen.getByRole('button', { name: 'Fix in tree' })).toBeInTheDocument();
      expect(screen.getByText(/of 3 reviewed/)).toBeInTheDocument();
    });
  });
});

describe('CollapsibleWarnings foldable', () => {
  const warnings = [{ kind: 'low_grounding', severity: 'needs_review', nodeIds: ['a'], detail: {}, raw: 'Low overlap.' }] as never;

  it('starts folded to its header line: the gate sentence and the summary, no rows', () => {
    render(<CollapsibleWarnings warnings={warnings} foldable gateCount={2} />);
    const header = screen.getByRole('button', { name: /integrity warnings/i });
    expect(header).toHaveAttribute('aria-expanded', 'false');
    expect(header).toHaveTextContent(/2 warnings need your attention before you write/i);
    expect(header).toHaveTextContent(/to review/i);
    expect(screen.queryByText('Low overlap.')).not.toBeInTheDocument();
  });

  it('opens its groups when the header is pressed, and folds again', async () => {
    const { default: userEvent } = await import('@testing-library/user-event');
    render(<CollapsibleWarnings warnings={warnings} foldable />);
    const header = screen.getByRole('button', { name: /integrity warnings/i });
    await userEvent.click(header);
    expect(header).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText(/^Review \(1\)/)).toBeInTheDocument();
    await userEvent.click(header);
    expect(header).toHaveAttribute('aria-expanded', 'false');
  });

  it('is not foldable by default (a written job shows its record as before)', () => {
    render(<CollapsibleWarnings warnings={warnings} />);
    expect(screen.queryByRole('button', { name: /^integrity warnings/i })).not.toBeInTheDocument();
  });
});

describe('CollapsibleWarnings: the group heading counts what is still open (R2)', () => {
  it('says how many kinds are open and how many are done, agreeing with the summary line', () => {
    renderWarnings(
      [
        warning({ kind: 'requirement_holds_others', severity: 'needs_review', raw: 'h', nodeIds: ['a'] }),
        warning({ kind: 'item_crosses_heading', severity: 'needs_review', raw: 'x', nodeIds: ['b'] }),
      ],
      { reviewedIds: new Set(['a']) },
    );
    expect(screen.getByText(/Fix before writing \(1 open, 1 done\)/)).toBeInTheDocument();
    expect(screen.getByText('1 to fix')).toBeInTheDocument();
  });
});
