import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BELOW_MD } from '../hooks/useMediaQuery';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, within, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createElement, forwardRef } from 'react';
import type { ComponentType, CSSProperties, ReactNode } from 'react';
import { DiffTree } from './DiffTree';
import type { DryRunDiffEntry } from './DiffTree';

// Real react-window virtualizes by measured container height, which jsdom
// reports as 0 -- fine for every other test here (small fixtures still fit
// the FALLBACK_LIST_HEIGHT window), but scrollToItem is an imperative
// method on the real FixedSizeList instance with no observable DOM effect
// in jsdom, so the only way to assert DiffTree actually CALLS it (the bug
// this fixes: "Review item" never scrolled/highlighted its target) is to
// substitute a minimal stub exposing a spy-able scrollToItem and rendering
// every item unconditionally (no virtualization needed for these tiny
// fixtures). vi.hoisted is required here -- vi.mock factories are hoisted
// above regular imports/consts, so a plain outer `const` would throw a
// use-before-initialization error.
const { scrollToItem, itemKeyCalls } = vi.hoisted(() => ({ scrollToItem: vi.fn(), itemKeyCalls: [] as string[] }));

vi.mock('react-window', () => ({
  FixedSizeList: forwardRef<
    { scrollToItem: typeof scrollToItem },
    {
      itemCount: number;
      children: ComponentType<{ index: number; style: CSSProperties; data: unknown }>;
      itemData?: unknown;
      itemKey?: (index: number) => string;
      itemSize?: number;
    }
  >((props, ref) => {
    if (typeof ref === 'function') ref({ scrollToItem });
    else if (ref) ref.current = { scrollToItem };
    return (
      <div data-item-size={props.itemSize}>
        {Array.from({ length: props.itemCount }, (_, index) => {
          if (props.itemKey) itemKeyCalls.push(props.itemKey(index));
          return <div key={index}>{createElement(props.children, { index, style: {}, data: props.itemData })}</div>;
        })}
      </div>
    );
  }),
}));

// Stubs getBoundingClientRect on a row so @dnd-kit/core's own rect
// measurement (the active row's initial rect, and every droppable row's
// rect at drag start) is deterministic -- jsdom otherwise reports every
// element's rect as all-zero, which would make every row's collision
// distance identical.
function stubRowRect(el: HTMLElement, top = 0, height = 40): void {
  vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({
    top,
    height,
    bottom: top + height,
    left: 0,
    right: 600,
    width: 600,
    x: 0,
    y: top,
    toJSON: () => ({}),
  } as DOMRect);
}

function rowFor(title: string): HTMLElement {
  return screen.getByText(title).closest('[role="treeitem"]') as HTMLElement;
}

// @dnd-kit/core's MouseSensor drives a drag from real mousedown/mousemove/
// mouseup events -- jsdom fully supports the real MouseEvent constructor
// (unlike PointerEvent, which jsdom does not implement at all: an early
// attempt at this test file using PointerSensor + pointer events found
// `typeof PointerEvent === 'undefined'` in this project's jsdom version, so
// isPrimary/button never reached the sensor's activator and no drag ever
// started -- MouseSensor sidesteps that gap entirely, in tests and in every
// real desktop browser alike). move/end listeners attach to `document`, not
// the row itself (MouseSensor's own choice, so a row that unmounts
// mid-drag doesn't strand the gesture), so those two fire on `document`.
function fireMouseDown(el: HTMLElement, clientY: number, clientX = 100): void {
  fireEvent.mouseDown(el, { button: 0, clientX, clientY });
}
function fireMouseMove(clientY: number, clientX = 100): void {
  fireEvent.mouseMove(document, { clientX, clientY });
}
function fireMouseUp(clientY: number, clientX = 100): void {
  fireEvent.mouseUp(document, { clientX, clientY });
}

// A full drag gesture: mousedown, then a small move past the 4px
// activation-distance constraint (this is the move that fires dnd-kit's own
// onDragStart -- it does NOT also report the final position), then a second
// move to the real target position (this is the one that runs collision
// detection and updates `over`), then mouseup.
function dragRow(source: HTMLElement, opts: { fromY: number; toY: number; fromX?: number; toX?: number }): void {
  const fromX = opts.fromX ?? 100;
  const toX = opts.toX ?? 100;
  fireMouseDown(source, opts.fromY, fromX);
  fireMouseMove(opts.fromY + 10, fromX);
  fireMouseMove(opts.toY, toX);
  fireMouseUp(opts.toY, toX);
}

const ENTRIES: DryRunDiffEntry[] = [
  { localId: 'e1', parentLocalId: null, type: 'Epic', title: 'Root Epic', description: '', action: 'create', customerId: null, tags: [] },
  { localId: 'f1', parentLocalId: 'e1', type: 'Feature', title: 'Child Feature', description: '', action: 'create', customerId: null, tags: [] },
  { localId: 'orphan1', parentLocalId: 'missing-parent', type: 'Requirement', title: 'Orphan Req', description: '', action: 'create', customerId: null, tags: [] },
];

describe('DiffTree', () => {
  it('builds nesting from parentLocalId and renders orphans as their own roots', () => {
    render(
      <DiffTree entries={ENTRIES} selectedId={null} onSelect={vi.fn()} filterAction={null} filterText="" onToggleExclude={vi.fn()} />,
    );
    expect(screen.getByText('Root Epic')).toBeInTheDocument();
    expect(screen.getByText('Child Feature')).toBeInTheDocument();
    expect(screen.getByText('Orphan Req')).toBeInTheDocument();
  });

  it('renders a generic hierarchical index for every row, regardless of type, computed purely from tree position', () => {
    render(
      <DiffTree entries={ENTRIES} selectedId={null} onSelect={vi.fn()} filterAction={null} filterText="" onToggleExclude={vi.fn()} />,
    );
    // e1 (root Epic) -> "1"; f1 (its only child Feature) -> "1.1"; orphan1
    // (its declared parent doesn't exist, so it becomes a second root
    // Requirement) -> "2" -- purely structural, unrelated to entry.type or
    // any document-derived customerId (all null in this fixture).
    expect(screen.getByText('1')).toBeInTheDocument();
    expect(screen.getByText('1.1')).toBeInTheDocument();
    expect(screen.getByText('2')).toBeInTheDocument();
  });

  it('marks a row whose criteria proposal is waiting for review, or accepted (P9d)', () => {
    const proposal = { kind: 'criteria' as const, html: '<div data-r2a="criteria"><ul><li>x</li></ul></div>' };
    const entries: DryRunDiffEntry[] = [
      { localId: 'a', parentLocalId: null, type: 'Requirement', title: 'Pending one', description: '', action: 'create', customerId: null, tags: [], proposal },
      { localId: 'b', parentLocalId: null, type: 'Requirement', title: 'Accepted one', description: '', action: 'create', customerId: null, tags: [], proposal, proposalAccepted: true },
      { localId: 'c', parentLocalId: null, type: 'Requirement', title: 'Plain one', description: '', action: 'create', customerId: null, tags: [] },
      { localId: 'd', parentLocalId: null, type: 'Requirement', title: 'Note one', description: '', action: 'create', customerId: null, tags: [], proposal: { kind: 'needs-input' as const, html: '<div data-r2a="needs-input"></div>' } },
    ];
    render(<DiffTree entries={entries} selectedId={null} onSelect={vi.fn()} filterAction={null} filterText="" onToggleExclude={vi.fn()} />);
    expect(screen.getAllByText('criteria to review')).toHaveLength(1);
    expect(screen.getAllByText('criteria accepted')).toHaveLength(1);
    expect(screen.getByText('criteria to review')).toHaveAttribute('data-tone', 'review');
    expect(screen.getByText('criteria accepted')).toHaveAttribute('data-tone', 'done');
    expect(screen.queryAllByText(/criteria/i)).toHaveLength(2);
  });

  it('marks a new row whose drafted business impact is waiting for review, or accepted (owner decision 2026-12-15)', () => {
    const impact = { text: 'Lets the operator act.' };
    const entries: DryRunDiffEntry[] = [
      { localId: 'a', parentLocalId: null, type: 'Requirement', title: 'Pending one', description: '', action: 'create', customerId: null, tags: [], impact },
      { localId: 'b', parentLocalId: null, type: 'Requirement', title: 'Accepted one', description: '', action: 'create', customerId: null, tags: [], impact, impactAccepted: true },
      { localId: 'c', parentLocalId: null, type: 'Requirement', title: 'Matched one', description: '', action: 'reuse', existingAdoId: 7, customerId: null, tags: [], impact },
      { localId: 'd', parentLocalId: null, type: 'Requirement', title: 'Plain one', description: '', action: 'create', customerId: null, tags: [] },
    ];
    render(<DiffTree entries={entries} selectedId={null} onSelect={vi.fn()} filterAction={null} filterText="" onToggleExclude={vi.fn()} />);
    expect(screen.getAllByText('impact to review')).toHaveLength(1);
    expect(screen.getAllByText('impact accepted')).toHaveLength(1);
    // Informative colour (owner, 2026-12-16): a decision still to make is amber, a decision made is green.
    expect(screen.getByText('impact to review')).toHaveAttribute('data-tone', 'review');
    expect(screen.getByText('impact accepted')).toHaveAttribute('data-tone', 'done');
  });

  it('renders customerId as a separate badge next to the title, distinct from the row index', () => {
    const withCustomerId: DryRunDiffEntry[] = [
      { localId: 'e1', parentLocalId: null, type: 'Epic', title: 'Root Epic', description: '', action: 'create', customerId: null, tags: [] },
      { localId: 'f1', parentLocalId: 'e1', type: 'Feature', title: 'Child Feature', description: '', action: 'create', customerId: null, tags: [] },
      { localId: 'r1', parentLocalId: 'f1', type: 'Requirement', title: 'A Requirement', description: '', action: 'create', customerId: 'REQ-AV-014', tags: [] },
    ];
    render(
      <DiffTree entries={withCustomerId} selectedId={null} onSelect={vi.fn()} filterAction={null} filterText="" onToggleExclude={vi.fn()} />,
    );
    // Child Feature is the first Feature with children, so it starts open.
    // The Requirement's own index (root Epic -> child Feature -> child
    // Requirement, all only children) is "1.1.1" -- present AND distinct
    // from its customerId badge "REQ-AV-014", both rendered simultaneously.
    expect(screen.getByText('1.1.1')).toBeInTheDocument();
    expect(screen.getByText('REQ-AV-014')).toBeInTheDocument();
    // Epic/Feature never render a customerId badge (both are null here) --
    // only their own index cells ("1", "1.1") appear.
    expect(screen.queryAllByText('null')).toHaveLength(0);
  });

  it('filters to a row by an exact index match, in addition to the existing title substring match', () => {
    const { rerender } = render(
      <DiffTree entries={ENTRIES} selectedId={null} onSelect={vi.fn()} filterAction={null} filterText="" onToggleExclude={vi.fn()} />,
    );
    expect(screen.getByText('Child Feature')).toBeInTheDocument();
    expect(screen.getByText('Orphan Req')).toBeInTheDocument();

    // "1.1" is Child Feature's own index -- filtering to it hides every
    // other row, including the unrelated second-root Orphan Req.
    rerender(
      <DiffTree entries={ENTRIES} selectedId={null} onSelect={vi.fn()} filterAction={null} filterText="1.1" onToggleExclude={vi.fn()} />,
    );
    expect(screen.getByText('Child Feature')).toBeInTheDocument();
    expect(screen.queryByText('Orphan Req')).not.toBeInTheDocument();
  });

  it('calls onSelect with the localId when a row is clicked', async () => {
    const onSelect = vi.fn();
    render(
      <DiffTree entries={ENTRIES} selectedId={null} onSelect={onSelect} filterAction={null} filterText="" onToggleExclude={vi.fn()} />,
    );
    screen.getByText('Root Epic').click();
    expect(onSelect).toHaveBeenCalledWith('e1');
  });

  it('filters by text', () => {
    render(
      <DiffTree
        entries={ENTRIES}
        selectedId={null}
        onSelect={vi.fn()}
        filterAction={null}
        filterText="Orphan"
        onToggleExclude={vi.fn()}
      />,
    );
    expect(screen.getByText('Orphan Req')).toBeInTheDocument();
    expect(screen.queryByText('Root Epic')).not.toBeInTheDocument();
  });

  it('gives every row a "Write" box, checked while the item will be written; unchecking leaves it out (owner decision, 2026-11-25)', () => {
    const onToggleExclude = vi.fn();
    render(
      <DiffTree entries={ENTRIES} selectedId={null} onSelect={vi.fn()} filterAction={null} filterText="" onToggleExclude={onToggleExclude} />,
    );
    const toggles = screen.getAllByRole('checkbox', { name: /^write /i });
    expect(toggles).toHaveLength(ENTRIES.length);
    expect(toggles[0]).toBeChecked();
    toggles[0].click();
    expect(onToggleExclude).toHaveBeenCalledWith('e1', true);
  });

  it('shows the children of a left-out item unchecked and disabled: the parent decides', () => {
    const excludedEntries = [{ ...ENTRIES[0], excluded: true }, ...ENTRIES.slice(1)];
    render(
      <DiffTree entries={excludedEntries} selectedId={null} onSelect={vi.fn()} filterAction={null} filterText="" onToggleExclude={vi.fn()} />,
    );
    const [parent, child] = screen.getAllByRole('checkbox', { name: /^write /i });
    expect(parent).not.toBeChecked();
    expect(parent).toBeEnabled(); // it can be written again
    expect(child).not.toBeChecked();
    expect(child).toBeDisabled();
    expect(child).toHaveAccessibleName(/its parent is left out/);
  });

  it('shows the review marks as quiet words, never as coloured chips', () => {
    const marked = [...ENTRIES.slice(0, -1), { ...ENTRIES[ENTRIES.length - 1], derivedMarks: ['TBD', 'Should'] }];
    render(<DiffTree entries={marked} selectedId={null} onSelect={vi.fn()} filterAction={null} filterText="" onToggleExclude={vi.fn()} />);
    const marks = screen.getByTestId('row-marks');
    expect(marks).toHaveTextContent('TBD · Should');
    expect(marks.className).toMatch(/text-ink-3/);
    expect(marks.className).not.toMatch(/bg-|border-/);
  });

  it('adds a row\'s notes ("Spelling fixed", "Accepted without ID") after its marks, just as quiet', () => {
    const last = ENTRIES[ENTRIES.length - 1];
    const marked = [...ENTRIES.slice(0, -1), { ...last, derivedMarks: ['TBD'] }];
    render(
      <DiffTree entries={marked} selectedId={null} onSelect={vi.fn()} filterAction={null} filterText="" onToggleExclude={vi.fn()}
        rowNotes={{ [last.localId]: ['Accepted without ID'] }} />,
    );
    expect(screen.getByTestId('row-marks')).toHaveTextContent('TBD · Accepted without ID');
  });

  it('says on the row what a customer link will do: quiet when settled, a warning when a choice is open', () => {
    const last = ENTRIES[ENTRIES.length - 1];
    const link = { sourceLocalId: last.localId, referenceName: 'Microsoft.VSTS.Common.Affects-Forward', displayName: 'Affects', targetKind: 'crossJob' as const, targetCustomerId: 'X-ABC-124', origin: 'customer_code' as const };
    const candidate = (adoId: number) => ({ adoId, type: 'Requirement', title: `T${adoId}`, areaPath: 'Customer\\Shapes', parentId: null, customerId: 'X-ABC-124' });
    const settled = [...ENTRIES.slice(0, -1), { ...last, traceLinks: [{ ...link, resolutionStatus: 'resolved' as const, resolvedAdoId: 500 }] }];
    const { unmount } = render(<DiffTree entries={settled} selectedId={null} onSelect={vi.fn()} filterAction={null} filterText="" onToggleExclude={vi.fn()} />);
    expect(screen.getByTestId('customer-link-mark')).toHaveTextContent('Affects WI-500');
    unmount();
    const open = [...ENTRIES.slice(0, -1), { ...last, traceLinks: [{ ...link, resolutionStatus: 'needs_choice' as const, candidates: [candidate(500), candidate(731)] }] }];
    render(<DiffTree entries={open} selectedId={null} onSelect={vi.fn()} filterAction={null} filterText="" onToggleExclude={vi.fn()} />);
    expect(screen.getByTestId('customer-link-mark')).toHaveTextContent('Choose a link (2 matches)');
    // An open decision leads the marks, which wrap away from the end: it is never the one cut off behind the parent's name.
    expect(screen.getByTestId('customer-link-mark').parentElement?.firstElementChild).toBe(screen.getByTestId('customer-link-mark'));
  });

  it('says on a new Feature\'s own row that it Affects the existing item below it, a link that item carries', () => {
    const carried = { sourceLocalId: 'f1', referenceName: 'Microsoft.VSTS.Common.Affects-Forward', displayName: 'Affects', targetKind: 'crossJob' as const, origin: 'existing_item' as const, resolutionStatus: 'resolved' as const, resolvedAdoId: 612 };
    const existing = { localId: 'r1', parentLocalId: 'f1', type: 'Requirement', title: 'Existing req', description: '', action: 'dedup_skip' as const, existingAdoId: 612, customerId: null, tags: [], traceLinks: [carried] };
    render(<DiffTree entries={[...ENTRIES.slice(0, 2), existing as never]} selectedId={null} onSelect={vi.fn()} filterAction={null} filterText="" onToggleExclude={vi.fn()} />);
    const marks = screen.getAllByTestId('customer-link-mark');
    expect(marks).toHaveLength(1);
    expect(marks[0]).toHaveTextContent('Affects WI-612');
    expect(screen.getByText('Child Feature').closest('[role="treeitem"], [data-testid^="diff-row"], div')?.parentElement).toContainElement(marks[0]);
  });

  it('draws no link mark on a row with no customer link', () => {
    render(<DiffTree entries={ENTRIES} selectedId={null} onSelect={vi.fn()} filterAction={null} filterText="" onToggleExclude={vi.fn()} />);
    expect(screen.queryByTestId('customer-link-mark')).toBeNull();
  });

  it('dims an excluded row', () => {
    const excludedEntries = [{ ...ENTRIES[0], excluded: true }, ...ENTRIES.slice(1)];
    render(
      <DiffTree entries={excludedEntries} selectedId={null} onSelect={vi.fn()} filterAction={null} filterText="" onToggleExclude={vi.fn()} />,
    );
    expect(screen.getByText('Root Epic').closest('[data-excluded="true"]')).not.toBeNull();
  });

  it('renders a row with a long title without crashing (truncated single-line, not wrapped)', () => {
    const longEntry: DryRunDiffEntry = {
      localId: 'long1',
      parentLocalId: null,
      type: 'Requirement',
      title:
        'The system shall provide a comprehensive mechanism for handling multi-line wrapped titles that would previously overflow a fixed 56px row and overlap the row below it',
      description: '',
      action: 'create',
      customerId: null,
      tags: ['functional', 'interface', 'performance', 'regulatory'],
    };
    render(
      <DiffTree entries={[longEntry]} selectedId={null} onSelect={vi.fn()} filterAction={null} filterText="" onToggleExclude={vi.fn()} />,
    );
    expect(screen.getByText(longEntry.title)).toBeInTheDocument();
  });

  it('re-renders correctly when a row is edited (title changes) and when a row is added', () => {
    const onSelect = vi.fn();
    const { rerender } = render(
      <DiffTree entries={ENTRIES} selectedId={null} onSelect={onSelect} filterAction={null} filterText="" onToggleExclude={vi.fn()} />,
    );
    expect(screen.getByText('Root Epic')).toBeInTheDocument();

    const editedEntries = [{ ...ENTRIES[0], title: 'Root Epic Edited' }, ...ENTRIES.slice(1)];
    rerender(
      <DiffTree entries={editedEntries} selectedId={null} onSelect={onSelect} filterAction={null} filterText="" onToggleExclude={vi.fn()} />,
    );
    expect(screen.getByText('Root Epic Edited')).toBeInTheDocument();
    expect(screen.queryByText('Root Epic')).not.toBeInTheDocument();

    const withAddedChild: DryRunDiffEntry[] = [
      ...editedEntries,
      { localId: 'new1', parentLocalId: 'e1', type: 'Requirement', title: 'New Added Requirement', description: '', action: 'create', customerId: null, tags: [] },
    ];
    rerender(
      <DiffTree entries={withAddedChild} selectedId={null} onSelect={onSelect} filterAction={null} filterText="" onToggleExclude={vi.fn()} />,
    );
    expect(screen.getByText('New Added Requirement')).toBeInTheDocument();
  });

  it('collapses a parent node, hiding its children, and expands it back on a second click', async () => {
    render(
      <DiffTree entries={ENTRIES} selectedId={null} onSelect={vi.fn()} filterAction={null} filterText="" onToggleExclude={vi.fn()} />,
    );
    expect(screen.getByText('Child Feature')).toBeInTheDocument();

    await userEvent.click(screen.getByLabelText(/collapse root epic/i));
    expect(screen.queryByText('Child Feature')).not.toBeInTheDocument();
    expect(screen.getByText('Root Epic')).toBeInTheDocument(); // the collapsed row itself stays visible

    await userEvent.click(screen.getByLabelText(/expand root epic/i));
    expect(screen.getByText('Child Feature')).toBeInTheDocument();
  });

  it('ignores collapse state while a filter is active, so a match under a collapsed parent still shows', async () => {
    const { rerender } = render(
      <DiffTree entries={ENTRIES} selectedId={null} onSelect={vi.fn()} filterAction={null} filterText="" onToggleExclude={vi.fn()} />,
    );
    await userEvent.click(screen.getByLabelText(/collapse root epic/i));
    expect(screen.queryByText('Child Feature')).not.toBeInTheDocument();

    rerender(
      <DiffTree entries={ENTRIES} selectedId={null} onSelect={vi.fn()} filterAction={null} filterText="Child" onToggleExclude={vi.fn()} />,
    );
    expect(screen.getByText('Child Feature')).toBeInTheDocument();
  });

  it('loads with the first Feature that has children open and every other Feature collapsed', () => {
    const entries: DryRunDiffEntry[] = [
      { localId: 'e1', parentLocalId: null, type: 'Epic', title: 'Epic 1', description: '', action: 'create', customerId: null },
      { localId: 'f0', parentLocalId: 'e1', type: 'Feature', title: 'Empty Feature', description: '', action: 'create', customerId: null },
      { localId: 'f1', parentLocalId: 'e1', type: 'Feature', title: 'Feature 1', description: '', action: 'create', customerId: null },
      { localId: 'r1', parentLocalId: 'f1', type: 'Requirement', title: 'Req 1', description: '', action: 'create', customerId: null },
      { localId: 'f2', parentLocalId: 'e1', type: 'Feature', title: 'Feature 2', description: '', action: 'create', customerId: null },
      { localId: 'r2', parentLocalId: 'f2', type: 'Requirement', title: 'Req 2', description: '', action: 'create', customerId: null },
    ];
    render(<DiffTree entries={entries} selectedId={null} onSelect={() => {}} filterAction={null} filterText="" onToggleExclude={() => {}} />);

    expect(screen.getByText('Epic 1')).toBeInTheDocument();
    expect(screen.getByText('Feature 1')).toBeInTheDocument();
    expect(screen.getByText('Feature 2')).toBeInTheDocument();
    expect(screen.getByText('Req 1')).toBeInTheDocument();
    expect(screen.queryByText('Req 2')).not.toBeInTheDocument();
  });

  it('opens the Features nested inside the first open Feature, so its Requirements and their Customer IDs are on screen', () => {
    const entries: DryRunDiffEntry[] = [
      { localId: 'e1', parentLocalId: null, type: 'Epic', title: 'Epic 1', description: '', action: 'create', customerId: null },
      { localId: 'f1', parentLocalId: 'e1', type: 'Feature', title: '2 Power Requirements', description: '', action: 'create', customerId: null },
      { localId: 'f11', parentLocalId: 'f1', type: 'Feature', title: '2.1 Input Power', description: '', action: 'create', customerId: null },
      { localId: 'r1', parentLocalId: 'f11', type: 'Requirement', title: 'The PDU shall accept 18 to 32 VDC.', description: '', action: 'create', customerId: 'REQ-001' },
      { localId: 'f2', parentLocalId: 'e1', type: 'Feature', title: '3 Built-In Test', description: '', action: 'create', customerId: null },
      { localId: 'f21', parentLocalId: 'f2', type: 'Feature', title: '3.1 Power-Up Test', description: '', action: 'create', customerId: null },
      { localId: 'r2', parentLocalId: 'f21', type: 'Requirement', title: 'The PDU shall run a power-up test.', description: '', action: 'create', customerId: 'REQ-006' },
    ];
    render(<DiffTree entries={entries} selectedId={null} onSelect={() => {}} filterAction={null} filterText="" onToggleExclude={() => {}} />);

    const row = screen.getByText('The PDU shall accept 18 to 32 VDC.').closest('[role="treeitem"]') as HTMLElement;
    const id = within(row).getByTitle('Customer ID: REQ-001');
    // The ID comes before the title in the row, like a clause number.
    expect(id.compareDocumentPosition(within(row).getByText('The PDU shall accept 18 to 32 VDC.')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByText('The PDU shall run a power-up test.')).not.toBeInTheDocument(); // the next top-level Feature stays closed
  });

  it('skips a childless first Feature and opens the first Feature that has children', () => {
    const entries: DryRunDiffEntry[] = [
      { localId: 'e1', parentLocalId: null, type: 'Epic', title: 'Epic 1', description: '', action: 'create', customerId: null },
      { localId: 'f1', parentLocalId: 'e1', type: 'Feature', title: 'Feature 1', description: '', action: 'create', customerId: null },
      { localId: 'f2', parentLocalId: 'e1', type: 'Feature', title: 'Feature 2', description: '', action: 'create', customerId: null },
      { localId: 'r2', parentLocalId: 'f2', type: 'Requirement', title: 'Req 2', description: '', action: 'create', customerId: null },
    ];
    render(<DiffTree entries={entries} selectedId={null} onSelect={() => {}} filterAction={null} filterText="" onToggleExclude={() => {}} />);
    // The chevron is a pointer-only control (aria-hidden); the row carries the expanded state.
    expect(screen.queryByLabelText(/(expand|collapse) feature 1/i)).not.toBeInTheDocument();
    expect(screen.getByRole('treeitem', { name: 'Feature 1' })).not.toHaveAttribute('aria-expanded');
    expect(screen.getByRole('treeitem', { name: 'Feature 2' })).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('Req 2')).toBeInTheDocument();
  });

  it('names the review flag and the issue count separately for assistive tech (two different signals, not two bare triangles)', () => {
    const entries: DryRunDiffEntry[] = [
      { localId: 'e1', parentLocalId: null, type: 'Epic', title: 'Epic 1', description: '', action: 'create', customerId: null },
      { localId: 'f1', parentLocalId: 'e1', type: 'Feature', title: 'Feature 1', description: '', action: 'create', customerId: null },
      { localId: 'r1', parentLocalId: 'f1', type: 'Requirement', title: 'Flagged req', description: '', action: 'create', customerId: null, groundingScore: 0.1 },
    ];
    render(<DiffTree entries={entries} selectedId={null} onSelect={() => {}} filterAction={null} filterText="" onToggleExclude={() => {}} />);
    const flag = screen.getByRole('img', { name: /^check$/i, hidden: false });
    expect(flag).toHaveAttribute('title', expect.stringMatching(/low grounding/i));
  });

  it('shows a review chip on a flagged entry, not on a healthy one', () => {
    const entries: DryRunDiffEntry[] = [
      { localId: 'e1', parentLocalId: null, type: 'Epic', title: 'Epic 1', description: '', action: 'create', customerId: null },
      { localId: 'f1', parentLocalId: 'e1', type: 'Feature', title: 'Feature 1', description: '', action: 'create', customerId: null },
      { localId: 'r1', parentLocalId: 'f1', type: 'Requirement', title: 'Flagged req', description: '', action: 'create', customerId: null, groundingScore: 0.1 },
      { localId: 'r2', parentLocalId: 'f1', type: 'Requirement', title: 'Healthy req', description: '', action: 'create', customerId: null, groundingScore: 0.9 },
    ];
    render(<DiffTree entries={entries} selectedId={null} onSelect={() => {}} filterAction={null} filterText="" onToggleExclude={() => {}} />);

    // Feature 1 is the first Feature with children, so it starts open (see the test above).
    // The flagged signal is an icon (title attribute), not chip text -- see
    // the Flags cell's own comment in DiffTree.tsx for why a text chip was
    // replaced with a fixed-size icon.
    const flaggedRow = screen.getByText('Flagged req').closest('[role="row"], div')?.parentElement as HTMLElement;
    const healthyRow = screen.getByText('Healthy req').closest('[role="row"], div')?.parentElement as HTMLElement;
    expect(within(flaggedRow).getByTitle(/low grounding/i)).toBeInTheDocument();
    expect(within(healthyRow).queryByTitle(/review/i)).not.toBeInTheDocument();
    // The icon's title must name the actual reason (low grounding here), not
    // a generic message -- distinguishes this from the low-confidence-only
    // case below, which gets a different title from the same icon element.
    expect(screen.getByTitle(/low grounding/i)).toBeInTheDocument();
  });

  it('shows the full action badge on a reused row and no Check flag on it: its wording is never written', () => {
    // Regression guard, two bugs deep on this same cell:
    // 1. The flagged signal used to render as a right-aligned text chip
    //    ("⚠ Review") in the Status track, sharing it with ActionBadge --
    //    whenever the combined width exceeded the track, its LEFT edge
    //    (the ⚠ glyph and the pill's rounded corner) clipped off, confirmed
    //    live. Replaced with a fixed-size icon for exactly this reason.
    // 2. The icon was then moved INTO the Status track (still sharing it
    //    with ActionBadge) -- confirmed live this doesn't clip, but
    //    useStatusColumnWidth measures one GLOBAL width from every row's
    //    action label, so reserving icon space there widened the Status
    //    column for every row, including unflagged ones, producing a
    //    visible gap before "New" on rows with no icon at all. The icon
    //    belongs in the Flags/Signals track instead (see that cell's own
    //    comment in DiffTree.tsx) -- a per-item quality signal, not part of
    //    what Confirm will do with the item, and a track ActionBadge never
    //    shares width with.
    const entries: DryRunDiffEntry[] = [
      { localId: 'e1', parentLocalId: null, type: 'Epic', title: 'Epic 1', description: '', action: 'create', customerId: null },
      { localId: 'f1', parentLocalId: 'e1', type: 'Feature', title: 'Feature 1', description: '', action: 'create', customerId: null },
      {
        localId: 'r1',
        parentLocalId: 'f1',
        type: 'Requirement',
        title: 'Flagged reused req',
        description: '',
        action: 'reuse',
        existingAdoId: 12345,
        customerId: null,
        groundingScore: 0.1,
      },
    ];
    render(<DiffTree entries={entries} selectedId={null} onSelect={() => {}} filterAction={null} filterText="" onToggleExclude={() => {}} />);


    const row = screen.getByText('Flagged reused req').closest('[role="row"], div')?.parentElement as HTMLElement;
    // The flagged icon (title carries the reason) and the action badge's
    // full, untruncated text both present in the same row -- not a clipped
    // fragment of either.
    // The action badge is there in full; the Check flag (the reason is its tooltip) is not, because a reused item is not created. A flagged
    // item that IS created keeps its flag (the test above).
    expect(within(row).getByText('Links to WI-12345')).toBeInTheDocument();
    expect(within(row).queryByTitle(/low grounding/i)).not.toBeInTheDocument();
    expect(within(row).queryByRole('img', { name: 'Check' })).not.toBeInTheDocument();
  });

  it('shows a review chip on a low-confidence row with otherwise healthy scores', () => {
    // SWEEP.md section 7: the whole point of the UX decision -- low
    // confidence reuses the EXISTING review chip rather than getting its
    // own badge.
    const entries: DryRunDiffEntry[] = [
      { localId: 'e1', parentLocalId: null, type: 'Epic', title: 'Epic 1', description: '', action: 'create', customerId: null },
      { localId: 'f1', parentLocalId: 'e1', type: 'Feature', title: 'Feature 1', description: '', action: 'create', customerId: null },
      { localId: 'r1', parentLocalId: 'f1', type: 'Requirement', title: 'Unsure req', description: '', action: 'create', customerId: null, groundingScore: 0.9, qualityScore: 95, qualityConfidence: 'low' },
    ];
    render(<DiffTree entries={entries} selectedId={null} onSelect={() => {}} filterAction={null} filterText="" onToggleExclude={() => {}} />);


    const row = screen.getByText('Unsure req').closest('[role="row"], div')?.parentElement as HTMLElement;
    // Grounding and quality are both healthy here -- the icon's title must
    // name the confidence-specific reason, not the low-grounding/low-quality
    // wording the other flagged case gets from the same icon element.
    expect(within(row).getByTitle(/model was unsure/i)).toBeInTheDocument();
  });

  it('filterFlaggedOnly shows only flagged entries, hiding unflagged rows including ancestors', () => {
    const entries: DryRunDiffEntry[] = [
      { localId: 'e1', parentLocalId: null, type: 'Epic', title: 'Epic 1', description: '', action: 'create', customerId: null },
      { localId: 'f1', parentLocalId: 'e1', type: 'Feature', title: 'Feature 1', description: '', action: 'create', customerId: null },
      { localId: 'r1', parentLocalId: 'f1', type: 'Requirement', title: 'Flagged req', description: '', action: 'create', customerId: null, groundingScore: 0.1 },
      { localId: 'r2', parentLocalId: 'f1', type: 'Requirement', title: 'Healthy req', description: '', action: 'create', customerId: null, groundingScore: 0.9 },
    ];
    render(
      <DiffTree
        entries={entries}
        selectedId={null}
        onSelect={() => {}}
        filterAction={null}
        filterText=""
        filterFlaggedOnly
        onToggleExclude={() => {}}
      />,
    );

    expect(screen.getByText('Flagged req')).toBeInTheDocument();
    expect(screen.queryByText('Healthy req')).not.toBeInTheDocument();
    // Ancestors are unflagged themselves -- the filter hides them too,
    // it does not expand a collapsed-but-matching subtree into view.
    expect(screen.queryByText('Epic 1')).not.toBeInTheDocument();
    expect(screen.queryByText('Feature 1')).not.toBeInTheDocument();
  });

  describe('warning focus', () => {
    const FOCUS_ENTRIES: DryRunDiffEntry[] = [
      { localId: 'e1', parentLocalId: null, type: 'Epic', title: 'Epic 1', description: '', action: 'create', customerId: null },
      { localId: 'f1', parentLocalId: 'e1', type: 'Feature', title: 'Feature 1', description: '', action: 'create', customerId: null },
      { localId: 'r1', parentLocalId: 'f1', type: 'Requirement', title: 'Affected req', description: '', action: 'create', customerId: null },
      { localId: 'r2', parentLocalId: 'f1', type: 'Requirement', title: 'Unaffected req', description: '', action: 'create', customerId: null },
    ];

    it('focusNodeIds shows only the focused items, even under a collapsed ancestor', () => {
      render(
        <DiffTree
          entries={FOCUS_ENTRIES}
          selectedId={null}
          onSelect={() => {}}
          filterAction={null}
          filterText=""
          focusNodeIds={new Set(['r1'])}
          onToggleExclude={() => {}}
        />,
      );

      // Features start collapsed, but a filter in progress auto-expands.
      expect(screen.getByText('Affected req')).toBeInTheDocument();
      expect(screen.queryByText('Unaffected req')).not.toBeInTheDocument();
      expect(screen.queryByText('Feature 1')).not.toBeInTheDocument();
    });

    it('shows each focused row\'s reason as a chip, and no chip on any row when nothing is focused', () => {
      const { rerender } = render(
        <DiffTree
          entries={FOCUS_ENTRIES}
          selectedId={null}
          onSelect={() => {}}
          filterAction={null}
          filterText=""
          focusNodeIds={new Set(['r1'])}
          reasonByLocalId={{ r1: { chip: 'Original wording', tip: 'Text enhancement failed.', group: 'info' } }}
          onToggleExclude={() => {}}
        />,
      );
      expect(screen.getByText('Original wording')).toBeInTheDocument();

      rerender(
        <DiffTree entries={FOCUS_ENTRIES} selectedId={null} onSelect={() => {}} filterAction={null} filterText="" onToggleExclude={() => {}} />,
      );
      expect(screen.queryByText('Original wording')).not.toBeInTheDocument();
    });
  });

  it('ArrowDown/ArrowUp move selection between visible rows', async () => {
    const onSelect = vi.fn();
    render(
      <DiffTree entries={ENTRIES} selectedId="e1" onSelect={onSelect} filterAction={null} filterText="" onToggleExclude={vi.fn()} />,
    );
    const container = screen.getByText('Root Epic').closest('[tabindex]') as HTMLElement;
    container.focus();

    await userEvent.keyboard('{ArrowDown}');
    expect(onSelect).toHaveBeenCalledWith('f1');

    onSelect.mockClear();
    await userEvent.keyboard('{ArrowUp}');
    expect(onSelect).toHaveBeenCalledWith('e1');
  });
});

describe('DiffTree selectedId navigation (jump-to-node from outside the tree)', () => {
  beforeEach(() => {
    scrollToItem.mockClear();
  });

  // Real gap this closes (user-reported): CollapsibleWarnings' "Review
  // item ->" button only ever set selectedId -- if the target's ancestor
  // chain was collapsed, the row never rendered at all and the click
  // looked like it did nothing.
  it('auto-expands a collapsed ancestor when selectedId changes to one of its descendants, then scrolls it into view', async () => {
    const { rerender } = render(
      <DiffTree entries={ENTRIES} selectedId={null} onSelect={vi.fn()} filterAction={null} filterText="" onToggleExclude={vi.fn()} />,
    );
    await userEvent.click(screen.getByLabelText(/collapse root epic/i));
    expect(screen.queryByText('Child Feature')).not.toBeInTheDocument();
    scrollToItem.mockClear(); // isolate the assertion below from any scroll the collapse click itself triggered

    rerender(<DiffTree entries={ENTRIES} selectedId="f1" onSelect={vi.fn()} filterAction={null} filterText="" onToggleExclude={vi.fn()} />);

    expect(screen.getByText('Child Feature')).toBeInTheDocument(); // ancestor (e1) auto-expanded
    expect(scrollToItem).toHaveBeenCalledWith(1, 'center'); // e1=0, f1=1 once expanded
  });

  it('scrolls to the selected row even when no ancestor needs expanding', () => {
    render(<DiffTree entries={ENTRIES} selectedId="orphan1" onSelect={vi.fn()} filterAction={null} filterText="" onToggleExclude={vi.fn()} />);

    expect(scrollToItem).toHaveBeenCalledWith(2, 'center'); // e1=0, f1=1, orphan1=2
  });

  it('does not scroll when selectedId is null', () => {
    render(<DiffTree entries={ENTRIES} selectedId={null} onSelect={vi.fn()} filterAction={null} filterText="" onToggleExclude={vi.fn()} />);

    expect(scrollToItem).not.toHaveBeenCalled();
  });

  // Real gap this closes (user-reported): "collapse/expand an Epic jumps
  // the viewport to another item below". Root cause was this same
  // scroll-into-view effect re-firing on every `rows` identity change --
  // and `rows` changes identity on EVERY collapse/expand toggle (collapsed
  // state is one of its own memo deps), not just on a real selection
  // change. Collapsing "Root Epic" here only hides "Child Feature";
  // "orphan1" (the selected row) stays visible throughout, so a fixed
  // implementation must not re-scroll to it at all.
  it('does not re-scroll to the already-selected row when an unrelated node is collapsed', async () => {
    render(
      <DiffTree entries={ENTRIES} selectedId="orphan1" onSelect={vi.fn()} filterAction={null} filterText="" onToggleExclude={vi.fn()} />,
    );
    scrollToItem.mockClear(); // isolate from the initial-mount scroll

    await userEvent.click(screen.getByLabelText(/collapse root epic/i));

    expect(screen.queryByText('Child Feature')).not.toBeInTheDocument(); // the collapse itself did happen
    expect(scrollToItem).not.toHaveBeenCalled();
  });
});

describe('DiffTree requirement ID search', () => {
  beforeEach(() => {
    scrollToItem.mockClear();
  });

  // Two branches with the same requirement title, and one requirement whose ID is not in its title. Feature f2 has children but is
  // not the first such Feature, so it starts collapsed.
  const ID_ENTRIES: DryRunDiffEntry[] = [
    { localId: 'e1', parentLocalId: null, type: 'Epic', title: 'System', description: '', action: 'create', customerId: null, tags: [] },
    { localId: 'f1', parentLocalId: 'e1', type: 'Feature', title: 'Module Group 2.1', description: '', action: 'create', customerId: null, tags: [] },
    { localId: 'r1', parentLocalId: 'f1', type: 'Requirement', title: 'Power-up self test', description: '', action: 'create', customerId: 'SYS-21-03', tags: [] },
    { localId: 'f2', parentLocalId: 'e1', type: 'Feature', title: 'Module Group 4.3', description: '', action: 'create', customerId: null, tags: [] },
    { localId: 'r2', parentLocalId: 'f2', type: 'Requirement', title: 'Power-up self test', description: '', action: 'create', customerId: 'SYS-42-03', tags: [] },
    { localId: 'r3', parentLocalId: 'f2', type: 'Requirement', title: 'Deep telemetry watchdog', description: '', action: 'create', customerId: 'SYS-43-07', tags: [] },
  ];

  const tree = (filterText: string, selectedId: string | null = null) => (
    <DiffTree entries={ID_ENTRIES} selectedId={selectedId} onSelect={vi.fn()} filterAction={null} filterText={filterText} onToggleExclude={vi.fn()} />
  );

  it('finds a requirement by full or partial ID and keeps the ID as stored', () => {
    const { rerender } = render(tree('SYS-43-07'));
    expect(screen.getByText('Deep telemetry watchdog')).toBeInTheDocument();
    expect(screen.queryByText('Power-up self test')).not.toBeInTheDocument();
    expect(screen.getByText('SYS-43-07')).toBeInTheDocument();

    rerender(tree('43-07'));
    expect(screen.getByText('Deep telemetry watchdog')).toBeInTheDocument();
    expect(screen.queryByText('Module Group 2.1')).not.toBeInTheDocument();
  });

  it('names the parent of each match so two same-titled requirements can be told apart', () => {
    render(tree('Power-up'));
    const rows = screen.getAllByText('Power-up self test').map((el) => el.closest('[role="treeitem"]') as HTMLElement);
    expect(rows).toHaveLength(2);
    expect(within(rows[0]).getByTestId('row-parent-context')).toHaveTextContent('in Module Group 2.1');
    expect(within(rows[1]).getByTestId('row-parent-context')).toHaveTextContent('in Module Group 4.3');
    // The screen-reader description carries it too.
    const descId = rows[1].getAttribute('aria-describedby');
    expect(descId && document.getElementById(descId)?.textContent).toContain('in Module Group 4.3');
  });

  it('says so when the filter matches nothing, instead of a blank tree', () => {
    const { rerender } = render(tree('SYS-99-99'));
    expect(screen.queryAllByRole('treeitem')).toHaveLength(0);
    expect(screen.getByTestId('tree-filter-empty')).toHaveTextContent('Nothing matches "SYS-99-99".');
    expect(screen.getByTestId('tree-filter-empty')).toHaveAttribute('role', 'status');
    rerender(tree('SYS-43'));
    expect(screen.getByTestId('tree-filter-empty')).toBeEmptyDOMElement();
  });

  it('shows no parent context while browsing unfiltered', () => {
    render(tree(''));
    expect(screen.queryByTestId('row-parent-context')).not.toBeInTheDocument();
  });

  // Real gap this closes: select a match while filtered, then clear the filter. The match sat under a collapsed Feature, and the
  // scroll effect had already scrolled to that id at its filtered position, so the tree stayed where it was and the row was hidden.
  it('opens the branch and scrolls to the selected match when the filter is cleared', () => {
    const { rerender } = render(tree('SYS-43-07'));
    rerender(tree('SYS-43-07', 'r3'));
    expect(scrollToItem).toHaveBeenLastCalledWith(0, 'center');
    scrollToItem.mockClear();

    rerender(tree('', 'r3'));

    // e1=0, f1=1, r1=2, f2=3, r2=4, r3=5 once f2 is open.
    expect(screen.getByText('Deep telemetry watchdog')).toBeInTheDocument();
    expect(scrollToItem).toHaveBeenLastCalledWith(5, 'center');
  });
});

const baseEntry: DryRunDiffEntry = {
  localId: 'n0',
  parentLocalId: null,
  type: 'Requirement',
  title: 'Sys Req',
  description: 'd',
  action: 'create',
  customerId: null,
};

describe('DiffTree signal counts', () => {
  // Trace link CHIPS (full displayName/target detail) moved to
  // NodeDetailPanel's own TraceLinkChips rendering (see its test file) --
  // DiffTree rows now show only a compact count, part of "pure information,
  // details live in the dialog" per the table redesign.
  it('shows a compact trace-link count badge, not the full chip detail', () => {
    const entries: DryRunDiffEntry[] = [
      {
        ...baseEntry,
        traceLinks: [
          { sourceLocalId: 'n0', referenceName: 'Elisra.CoveredBy-Forward', displayName: 'Covered by', targetKind: 'crossJob', targetCustomerId: 'REQ-SYS-012', resolvedAdoId: 555, resolutionStatus: 'resolved' },
        ],
      },
    ];

    render(<DiffTree entries={entries} selectedId={null} onSelect={() => {}} filterAction={null} filterText="" onToggleExclude={() => {}} />);

    expect(screen.getByTitle('1 trace link')).toBeInTheDocument();
    expect(screen.queryByText(/Covered by/i)).not.toBeInTheDocument();
  });

  it('shows a compact quality-issue count badge, not the full chip detail', () => {
    const entries: DryRunDiffEntry[] = [
      { ...baseEntry, qualityIssues: ['ambiguous', 'vague_term'] },
    ];

    render(<DiffTree entries={entries} selectedId={null} onSelect={() => {}} filterAction={null} filterText="" onToggleExclude={() => {}} />);

    expect(screen.getByTitle('2 quality issues')).toBeInTheDocument();
    expect(screen.queryByText(/Ambiguous/i)).not.toBeInTheDocument();
  });

  it('keeps the same-tier chip on the title line at desktop widths', () => {
    const entries: DryRunDiffEntry[] = [
      { ...baseEntry, localId: 'p', title: 'Parent req' },
      { ...baseEntry, localId: 'c', parentLocalId: 'p', title: 'Child req' },
    ];
    render(<DiffTree entries={entries} selectedId={null} onSelect={() => {}} filterAction={null} filterText="" onToggleExclude={() => {}} />);
    expect(within(screen.getByText('Child req').closest('[data-testid="title-line"]') as HTMLElement).getByText('Requirement under a Requirement')).toBeInTheDocument();
    expect(screen.getByText('Requirement under a Requirement')).toHaveAttribute('data-tone', 'info');
  });

  it('marks a Feature generated for the hierarchy on its row, and only that one (P0: never taken for a section of the document)', () => {
    const entries: DryRunDiffEntry[] = [
      { ...baseEntry, localId: 'e', title: 'Subsystem 1', type: 'Epic' },
      { ...baseEntry, localId: 'synth_feature_e', parentLocalId: 'e', title: 'Subsystem 1', type: 'Feature', mappingArtifact: true },
      { ...baseEntry, localId: 'f', parentLocalId: 'e', title: 'Module group', type: 'Feature' },
    ];
    render(<DiffTree entries={entries} selectedId={null} onSelect={() => {}} filterAction={null} filterText="" onToggleExclude={() => {}} />);
    expect(screen.getAllByTestId('row-generated')).toHaveLength(1);
    expect(within(screen.getByTestId('row-generated').closest('[role=treeitem]') as HTMLElement).getByText('Subsystem 1', { selector: 'p' })).toBeInTheDocument();
    expect(within(screen.getByText('Module group').closest('[role=treeitem]') as HTMLElement).queryByTestId('row-generated')).toBeNull();
    // Said plainly, not the jargon "Generated" (#8).
    expect(screen.getByTestId('row-generated')).toHaveTextContent('Not in the document');
    // A structural note, not a decision: the info tone (owner, 2026-12-16).
    expect(screen.getByTestId('row-generated')).toHaveAttribute('data-tone', 'info');
  });

  // #9 (owner finding 2026-12-15): the sticky write bar covered the last rows of the tree. WriteBar publishes its height as --dock-h.
  it('keeps the tree above the sticky write bar: its height leaves the bar\'s room', () => {
    render(<DiffTree entries={[{ ...baseEntry, localId: 'a', title: 'A' }]} selectedId={null} onSelect={() => {}} filterAction={null} filterText="" onToggleExclude={() => {}} />);
    expect(screen.getByRole('tree').getAttribute('style') ?? '').toContain('var(--dock-h, 0px)');
  });

  it('names each row\'s type in words beside its icon at desktop widths (#8: the crown and trophy alone said nothing)', () => {
    const entries: DryRunDiffEntry[] = [
      { ...baseEntry, localId: 'e', title: 'Power', type: 'Epic' },
      { ...baseEntry, localId: 'f', parentLocalId: 'e', title: 'Supply', type: 'Feature' },
      { ...baseEntry, localId: 'r', parentLocalId: 'f', title: 'Receiver lock', type: 'Requirement' },
    ];
    render(<DiffTree entries={entries} selectedId={null} onSelect={() => {}} filterAction={null} filterText="" onToggleExclude={() => {}} />);
    for (const [title, type] of [['Power', 'Epic'], ['Supply', 'Feature'], ['Receiver lock', 'Requirement']]) {
      const line = screen.getByText(title, { selector: 'p' }).closest('[data-testid="title-line"]') as HTMLElement;
      expect(within(line).getByTestId('row-type-word')).toHaveTextContent(type);
    }
  });

  it('exposes the real depth to assistive technology on every row', () => {
    const entries: DryRunDiffEntry[] = [
      { ...baseEntry, localId: 'a', title: 'Top', type: 'Epic' },
      { ...baseEntry, localId: 'b', parentLocalId: 'a', title: 'Child', type: 'Requirement' },
    ];
    render(<DiffTree entries={entries} selectedId={null} onSelect={() => {}} filterAction={null} filterText="" onToggleExclude={() => {}} />);
    expect(screen.getByText('Top').closest('[role=treeitem]')).toHaveAttribute('aria-level', '1');
    expect(screen.getByText('Child').closest('[role=treeitem]')).toHaveAttribute('aria-level', '2');
  });

  it('keeps the criteria chip a tab stop at desktop widths on the selected row, and out of the tab order on the others', () => {
    const entries: DryRunDiffEntry[] = [{ ...baseEntry, localId: 'a', title: 'Has criteria', proposal: { kind: 'criteria' } as any, proposalAccepted: false }];
    const view = (selectedId: string | null) => (
      <DiffTree entries={entries} selectedId={selectedId} onSelect={() => {}} filterAction={null} filterText="" onToggleExclude={() => {}} />
    );
    const { rerender } = render(view('a'));
    expect(screen.getByText('criteria to review')).toHaveAttribute('tabindex', '0');
    rerender(view(null));
    expect(screen.getByText('criteria to review')).toHaveAttribute('tabindex', '-1');
  });

  it('puts a new item\'s criteria chip in the Status column at desktop widths, not after the title (R7)', () => {
    const entries: DryRunDiffEntry[] = [{ ...baseEntry, localId: 'a', title: 'Has criteria', proposal: { kind: 'criteria' } as any, proposalAccepted: false }];
    render(<DiffTree entries={entries} selectedId={null} onSelect={() => {}} filterAction={null} filterText="" onToggleExclude={() => {}} />);
    const chip = screen.getByText('criteria to review');
    expect(chip.closest('[data-col="status"]')).not.toBeNull();
    expect(chip.closest('[data-testid="title-line"]')).toBeNull();
  });

  it('keeps a matched new item\'s criteria chip on the title line, so the Status column only ever holds one mark', () => {
    const entries: DryRunDiffEntry[] = [
      { ...baseEntry, localId: 'a', title: 'Matched', proposal: { kind: 'criteria' } as any, proposalAccepted: false, duplicateOf: { existingAdoId: 7 } as any },
    ];
    render(<DiffTree entries={entries} selectedId={null} onSelect={() => {}} filterAction={null} filterText="" onToggleExclude={() => {}} />);
    expect(screen.getByText('criteria to review').closest('[data-testid="title-trailing"]')).not.toBeNull();
  });

  it('gives the desktop title a minimum and puts what follows it in a group that drops whole marks instead of squeezing the title (R7)', () => {
    const entries: DryRunDiffEntry[] = [
      { ...baseEntry, localId: 'p', title: 'Parent req' },
      { ...baseEntry, localId: 'c', parentLocalId: 'p', title: 'Child req', customerId: 'REQ-1' },
    ];
    render(<DiffTree entries={entries} selectedId={null} onSelect={() => {}} filterAction={null} filterText="" onToggleExclude={() => {}} />);
    const title = screen.getByText('Child req');
    // a minimum in rem, capped by the cell, so it scales with text size and never pushes past a narrow cell
    expect(title.className).toMatch(/min-w-\[min\(\d+rem,\d+%\)\]/);
    const trailing = screen.getByText('Requirement under a Requirement').closest('[data-testid="title-trailing"]') as HTMLElement;
    expect(trailing).not.toBeNull();
    // whole marks wrap onto a line that is cut away (never half a chip), bounded in rem, not px
    expect(trailing).toHaveClass('flex-wrap', 'overflow-hidden', 'min-w-0');
    expect(trailing.className).not.toMatch(/h-\[\d+px\]/);
    // the customer id leads the title (it was the first mark cut away at the end of a long title), so it is never in the trailing group
    expect(within(trailing).queryByText('REQ-1')).toBeNull();
    expect(screen.getByText('REQ-1').compareDocumentPosition(title) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(title.compareDocumentPosition(trailing) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('lets a mark that is wider than the group drop out whole: a first-line placeholder gives even the first mark a line to wrap away from (it was cut in half, "o Customer ID")', () => {
    const entries: DryRunDiffEntry[] = [{ ...baseEntry, localId: 'c', title: 'Child req', customerId: 'REQ-1' }];
    render(<DiffTree entries={entries} selectedId={null} onSelect={() => {}} filterAction={null} filterText="" onToggleExclude={() => {}} />);
    const trailing = screen.getByTestId('title-trailing');
    // a zero-width, full-height pseudo item on line 1, pulled back over the gap so it costs no width
    expect(trailing).toHaveClass('before:h-6', 'before:w-0', 'before:flex-none', 'before:-mr-2');
    // the group is still removed from layout when it has no marks (the pseudo item does not make it non-empty)
    expect(trailing).toHaveClass('empty:hidden');
  });

  it('keeps the external-link glyph on the details button at desktop widths, and no review triangle on line 2', () => {
    render(<DiffTree entries={[{ ...baseEntry, qualityIssues: ['ambiguous'] }]} selectedId={null} onSelect={() => {}} filterAction={null} filterText="" onToggleExclude={() => {}} />);
    const button = screen.getByRole('button', { name: /details for sys req/i });
    expect(button.querySelector('.lucide-square-arrow-out-up-right')).not.toBeNull();
    expect(screen.queryByTestId('narrow-flag')).toBeNull();
  });

  it('keeps single-line 40px rows at desktop widths', () => {
    const { container } = render(
      <DiffTree entries={[baseEntry]} selectedId={null} onSelect={() => {}} filterAction={null} filterText="" onToggleExclude={() => {}} />,
    );
    expect(container.querySelector('[data-item-size]')).toHaveAttribute('data-item-size', '40');
  });

  it('sizes the scroller to its rows, not to a fixed 230px of empty card (review finding V4)', () => {
    render(<DiffTree entries={[baseEntry]} selectedId={null} onSelect={() => {}} filterAction={null} filterText="" onToggleExclude={() => {}} />);
    // 1 row is padded to 3 so the card never collapses; capped by the viewport, never taller than the rows
    // (jsdom reorders min()/max() when reading it back, so assert the row-based bound, not the whole string)
    expect(screen.getByRole('tree').style.height).toContain('120px');
  });

  it('keeps the scroller height when a filter hides rows, so the card does not jump while typing', () => {
    const entries = Array.from({ length: 6 }, (_, i) => ({ ...baseEntry, localId: `n${i}`, title: i === 0 ? 'Alpha' : `Beta ${i}` }));
    render(<DiffTree entries={entries} selectedId={null} onSelect={() => {}} filterAction={null} filterText="alpha" onToggleExclude={() => {}} />);
    expect(screen.getByRole('tree').style.height).toContain('240px');
  });

  it('lets the browser pick each row title\'s direction, so a Hebrew title reads right to left', () => {
    render(<DiffTree entries={[{ ...baseEntry, title: 'ממשק משתמש (UI) למערכת' }]} selectedId={null} onSelect={() => {}} filterAction={null} filterText="" onToggleExclude={() => {}} />);
    expect(screen.getByText('ממשק משתמש (UI) למערכת')).toHaveAttribute('dir', 'auto');
  });

  it('sets the column header in ink-2: ink-3 on the header tint is 4.1:1', () => {
    render(<DiffTree entries={[baseEntry]} selectedId={null} onSelect={() => {}} filterAction={null} filterText="" onToggleExclude={() => {}} />);
    const header = screen.getByText('Item').parentElement!;
    expect(header).toHaveClass('text-ink-2');
    expect(header).not.toHaveClass('text-ink-3');
  });

  it('draws no "New" pill on a routine row in the desktop status column, but keeps the word for screen readers (V6)', () => {
    render(<DiffTree entries={[baseEntry]} selectedId={null} onSelect={() => {}} filterAction={null} filterText="" onToggleExclude={() => {}} />);
    expect(screen.getByText('New')).toHaveClass('sr-only');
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

    const props = { selectedId: null, onSelect: () => {}, filterAction: null, filterText: '', onToggleExclude: () => {} } as const;

    it('lets the browser pick each row title\'s direction on the phone layout too', () => {
      render(<DiffTree entries={[{ ...baseEntry, title: 'ממשק משתמש (UI) למערכת' }]} {...props} />);
      expect(screen.getByText('ממשק משתמש (UI) למערכת')).toHaveAttribute('dir', 'auto');
    });

    it('gives each row two lines of height (64px), with the status as quiet text beneath the title, not a pill', () => {
      const entries: DryRunDiffEntry[] = [
        { ...baseEntry, localId: 'a', action: 'reuse', existingAdoId: 3025 },
        { ...baseEntry, localId: 'b', action: 'dedup_skip', existingAdoId: 3033 },
      ];
      const { container } = render(<DiffTree entries={entries} {...props} />);
      expect(container.querySelector('[data-item-size]')).toHaveAttribute('data-item-size', '64');
      expect(screen.getByText('Links to WI-3025')).not.toHaveClass('rounded-full');
      expect(screen.getByText('Dup of WI-3033')).toHaveClass('text-ink-3');
      expect(screen.getByText('Dup of WI-3033')).toHaveAttribute('title', 'Near-duplicate of WI-3033');
    });

    it('puts what follows the title (same tier, etc.) on line 2 in the same flow as the status, so no chip is cut on the title line', () => {
      const entries: DryRunDiffEntry[] = [
        { ...baseEntry, localId: 'p', title: 'Parent req' },
        { ...baseEntry, localId: 'c', parentLocalId: 'p', title: 'Child req' },
      ];
      render(<DiffTree entries={entries} {...props} />);
      const chip = screen.getByText('Requirement under a Requirement');
      expect(chip.parentElement).toHaveClass('flex-wrap');
      expect(within(chip.parentElement as HTMLElement).getByText('New')).toBeInTheDocument();
      expect(screen.getByText('Child req')).not.toContainElement(chip);
    });

    it('promotes rows that need a decision: a labelled triangle and a warm tint, no tint for a nested same-type item (valid), nothing for a clean row', () => {
      const entries: DryRunDiffEntry[] = [
        { ...baseEntry, localId: 'clean', title: 'Clean one' },
        { ...baseEntry, localId: 'issue', title: 'Issue one', qualityIssues: ['ambiguous'] },
        { ...baseEntry, localId: 'tier', parentLocalId: 'clean', title: 'Tier one' },
      ];
      render(<DiffTree entries={entries} {...props} />);
      const rowOf = (title: string): HTMLElement => screen.getByText(title).closest('[role=treeitem]') as HTMLElement;
      expect(rowOf('Clean one')).not.toHaveClass('max-md:bg-warning-soft');
      expect(rowOf('Clean one')).not.toHaveClass('max-md:bg-danger-soft');
      expect(within(rowOf('Issue one')).getByTestId('narrow-flag')).toHaveAttribute('aria-label', 'Check');
      expect(rowOf('Issue one')).toHaveClass('max-md:bg-warning-soft');
      expect(rowOf('Tier one')).not.toHaveClass('max-md:bg-danger-soft');
      expect(rowOf('Tier one')).not.toHaveClass('max-md:bg-warning-soft');
      expect(within(rowOf('Clean one')).queryByTestId('narrow-flag')).toBeNull();
    });

    it('sizes the two-line row in rem, so a larger text-size setting gets a taller row instead of clipped text', () => {
      document.documentElement.style.fontSize = '20px';
      try {
        const { container } = render(<DiffTree entries={[baseEntry]} {...props} />);
        expect(container.querySelector('[data-item-size]')).toHaveAttribute('data-item-size', '80');
      } finally {
        document.documentElement.style.fontSize = '';
      }
    });

    it('puts the customer id and the excluded-ancestor mark on line 2 as well, so none of them is cut on the title line', () => {
      const entries: DryRunDiffEntry[] = [
        { ...baseEntry, localId: 'p', title: 'Parent', excluded: true },
        { ...baseEntry, localId: 'c', parentLocalId: 'p', title: 'Child', customerId: 'REQ-SYS-0012' },
      ];
      render(<DiffTree entries={entries} {...props} />);
      const id = screen.getByText('REQ-SYS-0012');
      expect(id.parentElement).toHaveClass('flex-wrap');
      expect(id).toHaveClass('max-w-full');
      expect(screen.getByText('Child')).not.toContainElement(id);
    });

    it('does not tint the selected row (the tint utility would hide the selected fill), only its unselected neighbours', () => {
      const entries: DryRunDiffEntry[] = [
        { ...baseEntry, localId: 'a', title: 'Flagged selected', qualityIssues: ['ambiguous'] },
        { ...baseEntry, localId: 'b', title: 'Flagged other', qualityIssues: ['ambiguous'] },
      ];
      render(<DiffTree entries={entries} {...props} selectedId="a" />);
      expect(screen.getByText('Flagged selected').closest('[role=treeitem]')).not.toHaveClass('max-md:bg-warning-soft');
      expect(screen.getByText('Flagged other').closest('[role=treeitem]')).toHaveClass('max-md:bg-warning-soft');
      // and the tint gives way to the row hover fill on a narrow window that has a pointer
      expect(screen.getByText('Flagged other').closest('[role=treeitem]')).toHaveClass('max-md:hover:bg-surface-alt');
    });

    it('takes the criteria and reason chips out of the tab order, since they may sit on the hidden wrapped line', () => {
      const entries: DryRunDiffEntry[] = [
        { ...baseEntry, localId: 'a', title: 'Has criteria', proposal: { kind: 'criteria' } as any, proposalAccepted: false },
      ];
      render(<DiffTree entries={entries} {...props} />);
      expect(screen.getByText('criteria to review')).toHaveAttribute('tabindex', '-1');
    });

    it('dims the title of a skipped near-duplicate and shows the info glyph, not the external-link glyph, on the details button', () => {
      const entries: DryRunDiffEntry[] = [{ ...baseEntry, action: 'dedup_skip', existingAdoId: 3033, title: 'Dup one' }];
      render(<DiffTree entries={entries} {...props} />);
      expect(screen.getByText('Dup one')).toHaveClass('text-ink-2');
      const button = screen.getByRole('button', { name: /details for dup one/i });
      expect(button.querySelector('.lucide-info')).not.toBeNull();
      expect(button.querySelector('.lucide-square-arrow-out-up-right')).toBeNull();
    });

    it('caps the indent guides at three levels', () => {
      // (Features start collapsed, so the chain below avoids them)
      const entries: DryRunDiffEntry[] = [
        { ...baseEntry, localId: 'a', title: 'L0', type: 'Epic' },
        { ...baseEntry, localId: 'b', parentLocalId: 'a', title: 'L1', type: 'Requirement' },
        { ...baseEntry, localId: 'c', parentLocalId: 'b', title: 'L2', type: 'Requirement' },
        { ...baseEntry, localId: 'd', parentLocalId: 'c', title: 'L3', type: 'Requirement' },
        { ...baseEntry, localId: 'e', parentLocalId: 'd', title: 'L4', type: 'Requirement' },
        { ...baseEntry, localId: 'f', parentLocalId: 'e', title: 'L5', type: 'Requirement' },
      ];
      render(<DiffTree entries={entries} {...props} />);
      const guides = (title: string): number => (screen.getByText(title).closest('[role=treeitem]') as HTMLElement).querySelectorAll('span.w-px').length;
      expect(guides('L5')).toBe(3);
    });

    it('shows the work-item type as icon and colour only, keeping the name for screen readers', () => {
      render(<DiffTree entries={[baseEntry]} selectedId={null} onSelect={() => {}} filterAction={null} filterText="" onToggleExclude={() => {}} />);
      expect(screen.getAllByText(baseEntry.type)[0]).toHaveClass('sr-only');
    });
  });

  it('shows a compact table-count badge when tableIds is present', () => {
    const entries: DryRunDiffEntry[] = [{ ...baseEntry, tableIds: ['t3', 't7'] }];

    render(<DiffTree entries={entries} selectedId={null} onSelect={() => {}} filterAction={null} filterText="" onToggleExclude={() => {}} />);

    expect(screen.getByTitle('2 tables')).toBeInTheDocument();
  });

  it('shows a single combined figure-count badge (captioned + uncaptioned), neutral-tinted when every figure has a caption', () => {
    const entries: DryRunDiffEntry[] = [{ ...baseEntry, figureIds: ['f0', 'f1'] }];

    render(<DiffTree entries={entries} selectedId={null} onSelect={() => {}} filterAction={null} filterText="" onToggleExclude={() => {}} />);

    const badge = screen.getByTitle('2 figures');
    expect(badge).toBeInTheDocument();
    expect(badge.className).not.toContain('text-warning');
  });

  it('tints the figure-count badge amber and gives a breakdown tooltip when at least one figure is uncaptioned', () => {
    const entries: DryRunDiffEntry[] = [{ ...baseEntry, figureIds: ['f0'], uncaptionedFigureIds: ['f1'] }];

    render(<DiffTree entries={entries} selectedId={null} onSelect={() => {}} filterAction={null} filterText="" onToggleExclude={() => {}} />);

    const badge = screen.getByTitle('2 figures, 1 without a description');
    expect(badge).toBeInTheDocument();
    expect(badge.className).toContain('text-warning');
  });

  it('excludes insignificant figures from the figure-count badge -- they are hidden from the item detail view entirely, so counting them here would overstate what a reviewer can actually find', () => {
    const entries: DryRunDiffEntry[] = [
      { ...baseEntry, figureIds: ['f0'], uncaptionedFigureIds: ['f1', 'f2', 'f3'], insignificantFigureIds: ['f2', 'f3'] },
    ];

    render(<DiffTree entries={entries} selectedId={null} onSelect={() => {}} filterAction={null} filterText="" onToggleExclude={() => {}} />);

    // 1 captioned (f0) + 1 genuinely-uncaptioned (f1) = 2, NOT 4 (which
    // would include the 2 insignificant figures nobody will ever see).
    const badge = screen.getByTitle('2 figures, 1 without a description');
    expect(badge).toBeInTheDocument();
  });

  it('DiffTree badge uses attachFigureIds', () => {
    const entries: DryRunDiffEntry[] = [
      { ...baseEntry, figureIds: ['f0'], uncaptionedFigureIds: ['f1', 'f2'], attachFigureIds: ['f0', 'f1'] },
    ];

    render(<DiffTree entries={entries} selectedId={null} onSelect={() => {}} filterAction={null} filterText="" onToggleExclude={() => {}} />);

    // The server list wins: f2 is not marked insignificant, but the server did not list it.
    expect(screen.getByTitle('2 figures, 1 without a description')).toBeInTheDocument();
  });

  it('hides the figure-count badge entirely when every uncaptioned figure is insignificant and none are captioned', () => {
    const entries: DryRunDiffEntry[] = [
      { ...baseEntry, uncaptionedFigureIds: ['f1', 'f2'], insignificantFigureIds: ['f1', 'f2'] },
    ];

    render(<DiffTree entries={entries} selectedId={null} onSelect={() => {}} filterAction={null} filterText="" onToggleExclude={() => {}} />);

    expect(screen.queryByTitle(/figure\(s\)/)).not.toBeInTheDocument();
  });

  it('shows no table/figure badges when neither tableIds nor figureIds/uncaptionedFigureIds is present', () => {
    render(<DiffTree entries={[baseEntry]} selectedId={null} onSelect={() => {}} filterAction={null} filterText="" onToggleExclude={() => {}} />);

    expect(screen.queryByTitle(/table\(s\)/)).not.toBeInTheDocument();
    expect(screen.queryByTitle(/figure\(s\)/)).not.toBeInTheDocument();
  });

  it('calls onOpenDetails (not just onSelect) when the details button is clicked', async () => {
    const onSelect = vi.fn();
    const onOpenDetails = vi.fn();
    render(
      <DiffTree entries={[baseEntry]} selectedId={null} onSelect={onSelect} onOpenDetails={onOpenDetails} filterAction={null} filterText="" onToggleExclude={() => {}} />,
    );

    await screen.getByRole('button', { name: /details for sys req/i }).click();
    expect(onSelect).toHaveBeenCalledWith('n0');
    expect(onOpenDetails).toHaveBeenCalledWith('n0');
  });

  it('falls back to onSelect when onOpenDetails is omitted', () => {
    const onSelect = vi.fn();
    render(<DiffTree entries={[baseEntry]} selectedId={null} onSelect={onSelect} filterAction={null} filterText="" onToggleExclude={() => {}} />);

    screen.getByText('Sys Req').click();
    expect(onSelect).toHaveBeenCalledWith('n0');
  });
});

// DESIGN.md §11.5 -- reparent/reorder via @dnd-kit/core.
const MOVE_ENTRIES: DryRunDiffEntry[] = [
  { localId: 'e1', parentLocalId: null, type: 'Epic', title: 'Epic 1', description: '', action: 'create', customerId: null },
  { localId: 'e2', parentLocalId: null, type: 'Epic', title: 'Epic 2', description: '', action: 'create', customerId: null },
  { localId: 'f1', parentLocalId: 'e1', type: 'Feature', title: 'Feature 1', description: '', action: 'create', customerId: null },
  { localId: 'f2', parentLocalId: 'e1', type: 'Feature', title: 'Feature 2', description: '', action: 'create', customerId: null },
  { localId: 'r1', parentLocalId: 'f1', type: 'Requirement', title: 'Req 1', description: '', action: 'create', customerId: null },
];

// Matches buildFlatRows' real visual order for MOVE_ENTRIES (see the
// itemKey test below): e1, f1, r1, f2, e2. Stubs every row's rect at its
// real stacked position (ROW_HEIGHT=40 apart) -- @dnd-kit/core's
// closestCenter collision detection needs the SOURCE row's rect (its
// initial, pre-drag position) as well as every candidate droppable's, not
// just the one row native HTML5 drag's own offset math used.
function stubMoveEntryRects(): void {
  stubRowRect(rowFor('Epic 1'), 0);
  stubRowRect(rowFor('Feature 1'), 40);
  stubRowRect(rowFor('Req 1'), 80);
  stubRowRect(rowFor('Feature 2'), 120);
  stubRowRect(rowFor('Epic 2'), 160);
}

describe('DiffTree drag-and-drop (reparent/reorder)', () => {
  beforeEach(async () => {
    itemKeyCalls.length = 0;
    // A completed real drag in an EARLIER test schedules a document-level
    // click-stopPropagation listener that @dnd-kit/core's own detach() only
    // removes 50ms later (see the "does not swallow a click on an
    // UNRELATED row" test's own comment on this same mechanism) -- and
    // jsdom's `document` is shared across every test in this file, not
    // reset per test. Several tests in this block now click a Feature's
    // own expand toggle (Feature starts collapsed by default) as their
    // FIRST interaction, which otherwise risks landing inside a still-live
    // leftover window from the previous test's drag and being silently
    // swallowed. Waiting it out here, once per test, keeps every test's
    // assertions about ITS OWN click from depending on dnd-kit's internal
    // cleanup timing.
    await new Promise((resolve) => setTimeout(resolve, 60));
  });

  it('does not render draggable rows or the grip column when canMove is false/omitted', () => {
    render(
      <DiffTree entries={MOVE_ENTRIES} selectedId={null} onSelect={vi.fn()} filterAction={null} filterText="" onToggleExclude={vi.fn()} />,
    );
    // canMove omitted -> useDraggable's attributes are never spread at all.
    expect(rowFor('Epic 1')).not.toHaveAttribute('aria-roledescription');
    // Epic 1 has children, so a chevron <svg> legitimately renders --
    // check specifically for the grip's own title, not "any svg".
    expect(rowFor('Epic 1').querySelector('[title="Drag to move"]')).toBeNull();
  });

  it('renders draggable rows when canMove is true', () => {
    render(
      <DiffTree
        entries={MOVE_ENTRIES}
        selectedId={null}
        onSelect={vi.fn()}
        filterAction={null}
        filterText=""
        onToggleExclude={vi.fn()}
        canMove
        onMove={vi.fn()}
      />,
    );
    // @dnd-kit/core's useDraggable attributes, not a native draggable="true"
    // -- see the module comment on computeDropPosition for why this
    // replaced native HTML5 DnD.
    expect(rowFor('Epic 1')).toHaveAttribute('aria-roledescription', 'draggable');
  });

  // Real bug this guarded against under native HTML5 drag (kept as a
  // regression test -- harmless, and still true, under @dnd-kit/core):
  // dragging over selectable text without opting out of selection first is
  // unreliable in some browsers. select-none costs nothing to keep.
  it('disables text selection on draggable rows (select-none)', () => {
    render(
      <DiffTree entries={MOVE_ENTRIES} selectedId={null} onSelect={vi.fn()} filterAction={null} filterText="" onToggleExclude={vi.fn()} canMove onMove={vi.fn()} />,
    );
    expect(rowFor('Epic 1').className).toContain('select-none');
  });

  it('does not disable text selection when canMove is false -- rows are read-only, not draggable', () => {
    render(
      <DiffTree entries={MOVE_ENTRIES} selectedId={null} onSelect={vi.fn()} filterAction={null} filterText="" onToggleExclude={vi.fn()} />,
    );
    expect(rowFor('Epic 1').className).not.toContain('select-none');
  });

  it('reparents on a valid drop in the middle of a target row (inside)', () => {
    const onMove = vi.fn();
    render(
      <DiffTree
        entries={MOVE_ENTRIES}
        selectedId={null}
        onSelect={vi.fn()}
        filterAction={null}
        filterText=""
        onToggleExclude={vi.fn()}
        canMove
        onMove={onMove}
      />,
    );
    // Feature 1 is the first Feature with children, so it starts open and Req 1 (used by
    // stubMoveEntryRects' own row-position stubbing) renders.
    stubMoveEntryRects();
    const source = rowFor('Feature 1'); // top=40, center=60
    // Feature 1's center (60) moved to Epic 2's own center (top=160,
    // height=40 -> center=180) -> dead center of the target -> 'inside'.
    dragRow(source, { fromY: 0, toY: 180 - 60 });

    expect(onMove).toHaveBeenCalledWith('f1', { parentLocalId: 'e2' });
  });

  it('reorders (before) when dropped in the top quarter of a sibling row', () => {
    const onMove = vi.fn();
    render(
      <DiffTree
        entries={MOVE_ENTRIES}
        selectedId={null}
        onSelect={vi.fn()}
        filterAction={null}
        filterText=""
        onToggleExclude={vi.fn()}
        canMove
        onMove={onMove}
      />,
    );
    // Feature 1 is the first Feature with children, so it starts open and Req 1 (used by
    // stubMoveEntryRects' own row-position stubbing) renders.
    stubMoveEntryRects();
    const source = rowFor('Feature 2'); // top=120, center=140
    // Feature 2's center (140) moved to y=42 -- Feature 1 spans
    // top=40..80, so 42 sits at relative 0.05 of its height -> 'before'.
    dragRow(source, { fromY: 0, toY: 42 - 140 });

    expect(onMove).toHaveBeenCalledWith('f2', { parentLocalId: 'e1', anchorLocalId: 'f1', placement: 'before' });
  });

  it('rejects a tier violation client-side -- no onMove call', () => {
    const onMove = vi.fn();
    render(
      <DiffTree
        entries={MOVE_ENTRIES}
        selectedId={null}
        onSelect={vi.fn()}
        filterAction={null}
        filterText=""
        onToggleExclude={vi.fn()}
        canMove
        onMove={onMove}
      />,
    );
    stubMoveEntryRects();
    const source = rowFor('Epic 1'); // Epic cannot nest under a Requirement, top=0, center=20
    // Req 1 spans top=80..120 -> center=100.
    dragRow(source, { fromY: 0, toY: 100 - 20 });

    expect(onMove).not.toHaveBeenCalled();
  });

  it('rejects moving a node into its own descendant -- no onMove call', () => {
    const onMove = vi.fn();
    render(
      <DiffTree
        entries={MOVE_ENTRIES}
        selectedId={null}
        onSelect={vi.fn()}
        filterAction={null}
        filterText=""
        onToggleExclude={vi.fn()}
        canMove
        onMove={onMove}
      />,
    );
    stubMoveEntryRects();
    const source = rowFor('Epic 1'); // top=0, center=20
    // Req 1 (top=80..120, center=100) is a descendant of Epic 1 via Feature 1.
    dragRow(source, { fromY: 0, toY: 100 - 20 });

    expect(onMove).not.toHaveBeenCalled();
  });

  it('does not open the details dialog after a completed drag-drop', () => {
    const onMove = vi.fn();
    const onOpenDetails = vi.fn();
    render(
      <DiffTree
        entries={MOVE_ENTRIES}
        selectedId={null}
        onSelect={vi.fn()}
        onOpenDetails={onOpenDetails}
        filterAction={null}
        filterText=""
        onToggleExclude={vi.fn()}
        canMove
        onMove={onMove}
      />,
    );
    // Feature 1 is the first Feature with children, so it starts open and Req 1 (used by
    // stubMoveEntryRects' own row-position stubbing) renders.
    stubMoveEntryRects();
    const source = rowFor('Feature 1'); // top=40, center=60
    dragRow(source, { fromY: 0, toY: 180 - 60 }); // onto Epic 2's center -> 'inside'
    // A completed cross-row drag does not naturally fire a click in a real
    // browser (mousedown/mouseup land on different elements), and
    // @dnd-kit/core's own MouseSensor (via the shared AbstractPointerSensor
    // base class both it and PointerSensor extend) additionally swallows a
    // trailing click once a real drag has activated -- this asserts the
    // row's own defensive guard on top of that, by firing one anyway.
    fireEvent.click(rowFor('Epic 2'));

    expect(onOpenDetails).not.toHaveBeenCalled();
  });

  // CR: reparent review fix -- the drag-completion click guard was
  // previously a single shared boolean, not scoped to the dropped-on row.
  // That meant the NEXT click on ANY row anywhere in the tree (not just
  // the one that received the drop) was silently swallowed -- a reviewer
  // dragging an item, then clicking a completely different row to inspect
  // it, would find the first click did nothing.
  it('does not swallow a click on an UNRELATED row after a completed drag-drop elsewhere', async () => {
    const onSelect = vi.fn();
    const onOpenDetails = vi.fn();
    render(
      <DiffTree
        entries={MOVE_ENTRIES}
        selectedId={null}
        onSelect={onSelect}
        onOpenDetails={onOpenDetails}
        filterAction={null}
        filterText=""
        onToggleExclude={vi.fn()}
        canMove
        onMove={vi.fn()}
      />,
    );
    stubMoveEntryRects();
    const source = rowFor('Feature 1'); // top=40, center=60
    dragRow(source, { fromY: 0, toY: 180 - 60 }); // onto Epic 2's center -> 'inside'

    // @dnd-kit/core's own MouseSensor additionally installs a document-level
    // capture-phase click suppressor for ~50ms after a real drag activates
    // (its own fix for the same "drag ends, browser still fires a trailing
    // click" problem this row's justCompletedDragRef guards against) --
    // waiting it out here isolates THIS test to this row's own guard,
    // rather than asserting on dnd-kit's internal timing.
    await new Promise((resolve) => setTimeout(resolve, 60));

    // A click on a DIFFERENT row (not the one the drop landed on) right
    // after the drag must behave like a normal click.
    fireEvent.click(rowFor('Req 1'));

    expect(onSelect).toHaveBeenCalledWith('r1');
    expect(onOpenDetails).toHaveBeenCalledWith('r1');
  });

  it('uses localId (not row index) as the FixedSizeList itemKey', () => {
    render(
      <DiffTree entries={MOVE_ENTRIES} selectedId={null} onSelect={vi.fn()} filterAction={null} filterText="" onToggleExclude={vi.fn()} canMove onMove={vi.fn()} />,
    );
    // Feature 1 is the first Feature with children, so it starts open and Req 1 renders in this test's real visual order.
    // useContainerHeight's mount effect calls setHeight once (jsdom's
    // getBoundingClientRect always reports 0), so the list legitimately
    // renders twice -- dedupe rather than assert an exact render count,
    // which isn't what this test is about.
    expect(Array.from(new Set(itemKeyCalls))).toEqual(['e1', 'f1', 'r1', 'f2', 'e2']);
  });

  it('shows a "same tier" badge when a node\'s parent shares its own category', () => {
    const sameTier = [...MOVE_ENTRIES, { localId: 'e3', parentLocalId: 'e1', type: 'Epic', title: 'Epic 3', description: '', action: 'create' as const, customerId: null }];
    render(<DiffTree entries={sameTier} selectedId={null} onSelect={vi.fn()} filterAction={null} filterText="" onToggleExclude={vi.fn()} />);

    // Said as a plain fact, not as the jargon "same tier" or "Nested" (#8): an Epic under an Epic.
    expect(screen.getByText('Epic under an Epic')).toBeInTheDocument();
    expect(screen.queryByText(/^Nested /)).not.toBeInTheDocument();
    // The tooltip reads as a sentence: "an Epic", no contraction, no slash.
    const tip = screen.getByText('Epic under an Epic').closest('[title]')?.getAttribute('title') ?? '';
    expect(tip).toMatch(/^Parent is also an Epic\./);
    expect(tip).not.toMatch(/can't|\/|a Epic/);
    expect(screen.queryByText(/same tier/i)).not.toBeInTheDocument();
  });

  it('does not show a "same tier" badge when the parent is a different category', () => {
    render(<DiffTree entries={MOVE_ENTRIES} selectedId={null} onSelect={vi.fn()} filterAction={null} filterText="" onToggleExclude={vi.fn()} />);

    expect(screen.queryByText(/ under an? /)).not.toBeInTheDocument();
  });

  it('warns when a non-excluded node has an excluded ancestor', () => {
    const withExcludedAncestor = MOVE_ENTRIES.map((entry) => (entry.localId === 'e1' ? { ...entry, excluded: true } : entry));
    render(
      <DiffTree entries={withExcludedAncestor} selectedId={null} onSelect={vi.fn()} filterAction={null} filterText="" onToggleExclude={vi.fn()} />,
    );

    // f1/f2/r1 are all descendants of the excluded e1 -- each gets the warning.
    expect(screen.getAllByTitle(/ancestor of this item is excluded/i)).toHaveLength(3);
  });

  it('does not warn on the excluded node itself (only its non-excluded descendants)', () => {
    const withExcludedAncestor = MOVE_ENTRIES.map((entry) => (entry.localId === 'e1' ? { ...entry, excluded: true } : entry));
    render(
      <DiffTree entries={withExcludedAncestor} selectedId={null} onSelect={vi.fn()} filterAction={null} filterText="" onToggleExclude={vi.fn()} />,
    );

    expect(rowFor('Epic 1').querySelector('[title*="ancestor of this item is excluded"]')).toBeNull();
  });

  // Investigation finding: dragging a reuse/dedup_skip row to a new parent
  // persists with the same accepted-move feedback as any other row, but
  // confirm() never actually re-parents it in ADO (JobsService's toLink
  // filter). Nothing previously told a reviewer that -- this badge does.
  it('shows an "already in ADO" badge on a reuse-matched row, naming its real WI id', () => {
    const reuseEntries = [{ ...MOVE_ENTRIES[0] }, { ...MOVE_ENTRIES[2], action: 'reuse' as const, existingAdoId: 777 }];
    render(<DiffTree entries={reuseEntries} selectedId={null} onSelect={vi.fn()} filterAction={null} filterText="" onToggleExclude={vi.fn()} />);

    expect(rowFor('Feature 1').querySelector('[title*="Already exists in Azure DevOps as WI-777"]')).not.toBeNull();
  });

  it('shows an "already in ADO" badge on a dedup_skip row, worded as a probable match rather than a certainty', () => {
    const dedupEntries = [{ ...MOVE_ENTRIES[0] }, { ...MOVE_ENTRIES[2], action: 'dedup_skip' as const, existingAdoId: 888 }];
    render(<DiffTree entries={dedupEntries} selectedId={null} onSelect={vi.fn()} filterAction={null} filterText="" onToggleExclude={vi.fn()} />);

    expect(rowFor('Feature 1').querySelector('[title*="Matched to a probable duplicate in Azure DevOps (WI-888)"]')).not.toBeNull();
  });

  it('does not show the "already in ADO" badge on a create row', () => {
    render(<DiffTree entries={MOVE_ENTRIES} selectedId={null} onSelect={vi.fn()} filterAction={null} filterText="" onToggleExclude={vi.fn()} />);

    expect(rowFor('Feature 1').querySelector('[title*="Already exists in Azure DevOps"]')).toBeNull();
    expect(rowFor('Feature 1').querySelector('[title*="Matched to a probable duplicate"]')).toBeNull();
  });
});

describe('DiffTree disclosure motion (DESIGN.md section 8.3)', () => {
  const base = (localId: string, parentLocalId: string | null, type: string, title: string): DryRunDiffEntry => ({
    localId, parentLocalId, type, title, description: '', action: 'create', customerId: null,
  }) as DryRunDiffEntry;
  const entries = [
    base('e1', null, 'Epic', 'Epic 1'),
    base('f1', 'e1', 'Feature', 'Feature 1'),
    base('r0', 'f1', 'Requirement', 'Opened req'),
    base('f2', 'e1', 'Feature', 'Feature 2'),
    base('r1', 'f2', 'Requirement', 'Hidden req'),
  ];
  const renderTree = () => render(<DiffTree entries={entries} selectedId={null} onSelect={() => {}} filterAction={null} filterText="" onToggleExclude={() => {}} />);

  it('turns one chevron instead of swapping icons, so the disclosure state is a transform', () => {
    renderTree();
    const open = screen.getByLabelText('Collapse Feature 1').querySelector('svg')!;
    const closed = screen.getByLabelText('Expand Feature 2').querySelector('svg')!;
    expect(open).toHaveClass('rotate-90');
    expect(closed).not.toHaveClass('rotate-90');
    expect(open).toHaveClass('transition-transform');
  });

  it('moves no row when it expands or collapses: rows appear and leave at once', () => {
    renderTree();
    fireEvent.click(screen.getByLabelText('Expand Feature 2'));
    expect(screen.getByText('Hidden req').closest('[role="treeitem"]')!.className).not.toMatch(/animate-|fadeIn/);
    fireEvent.click(screen.getByLabelText('Collapse Feature 1'));
    expect(screen.queryByText('Opened req')).not.toBeInTheDocument();
    expect(document.querySelector('[role="treeitem"][class*="animate-"]')).toBeNull();
  });
});

describe('DiffTree expand all / collapse all', () => {
  const base = (localId: string, parentLocalId: string | null, type: string, title: string): DryRunDiffEntry => ({
    localId, parentLocalId, type, title, description: '', action: 'create', customerId: null,
  }) as DryRunDiffEntry;
  const entries = [
    base('e1', null, 'Epic', 'Epic 1'),
    base('f1', 'e1', 'Feature', 'Feature 1'),
    base('r0', 'f1', 'Requirement', 'Opened req'),
    base('f2', 'e1', 'Feature', 'Feature 2'),
    base('r1', 'f2', 'Requirement', 'Hidden req'),
  ];
  const tree = (collapseRequest: { mode: 'expand' | 'collapse'; seq: number } | null) => (
    <DiffTree entries={entries} selectedId={null} onSelect={() => {}} filterAction={null} filterText="" onToggleExclude={() => {}} collapseRequest={collapseRequest} />
  );

  it('opens every branch on "expand all", and closes everything that has children on "collapse all", then again, once per request', () => {
    const { rerender } = render(tree(null));
    expect(screen.queryByText('Hidden req')).not.toBeInTheDocument(); // Feature 2 starts closed
    rerender(tree({ mode: 'expand', seq: 1 }));
    expect(screen.getByText('Hidden req')).toBeInTheDocument();
    expect(screen.getByText('Opened req')).toBeInTheDocument();
    rerender(tree({ mode: 'collapse', seq: 2 }));
    expect(screen.getByText('Epic 1')).toBeInTheDocument();
    expect(screen.queryByText('Feature 1')).not.toBeInTheDocument();
    expect(screen.queryByText('Opened req')).not.toBeInTheDocument();
    // A reviewer's own toggle after it is kept: the same request is not applied twice.
    fireEvent.click(screen.getByLabelText('Expand Epic 1'));
    rerender(tree({ mode: 'collapse', seq: 2 }));
    expect(screen.getByText('Feature 1')).toBeInTheDocument();
    rerender(tree({ mode: 'expand', seq: 3 }));
    expect(screen.getByText('Hidden req')).toBeInTheDocument();
  });
});

describe('DiffTree: what the box means, and which rows are reviewed', () => {
  const row = (localId: string, over: Partial<DryRunDiffEntry> = {}): DryRunDiffEntry =>
    ({ localId, parentLocalId: null, type: 'Requirement', title: `Req ${localId}`, description: '', action: 'create', customerId: null, qualityScore: 20, ...over }) as DryRunDiffEntry;
  const renderRows = (entries: DryRunDiffEntry[]) =>
    render(<DiffTree entries={entries} selectedId={null} onSelect={() => {}} filterAction={null} filterText="" onToggleExclude={() => {}} />);

  it('names the checkbox column "Write" in the header, so a checked box is not read as "approved"', () => {
    renderRows([row('a')]);
    expect(screen.getByText('Write', { selector: 'span' })).toBeInTheDocument();
  });

  it('marks a reviewed row with a Reviewed check and dims its Check flag, and leaves an unreviewed row as it was', () => {
    renderRows([row('a', { reviewed: true }), row('b')]);
    const reviewed = rowFor('Req a');
    const open = rowFor('Req b');
    expect(within(reviewed).getByRole('img', { name: 'Reviewed' })).toBeInTheDocument();
    expect(within(reviewed).getByRole('img', { name: 'Check' })).toHaveClass('opacity-50');
    expect(within(open).queryByRole('img', { name: 'Reviewed' })).not.toBeInTheDocument();
    expect(within(open).getByRole('img', { name: 'Check' })).not.toHaveClass('opacity-50');
  });
});

describe('DiffTree row control target sizes (DESIGN.md §5 24px floor)', () => {
  it('gives the collapse and details buttons a 24px box', () => {
    const src = readFileSync(join(__dirname, 'DiffTree.tsx'), 'utf8');
    expect(src).toContain('-ml-1 grid h-6 w-6 flex-none place-items-center');
    expect(src).toContain('grid h-6 w-6 place-items-center rounded-sm text-ink-3');
  });
});

describe('DiffTree written items', () => {
  const entries = [
    { localId: 'e1', parentLocalId: null, type: 'Epic', title: 'Epic one', action: 'create', existingAdoId: null, quality: null },
    { localId: 'r1', parentLocalId: 'e1', type: 'Requirement', title: 'Written req', action: 'create', existingAdoId: null, quality: null },
  ] as unknown as DryRunDiffEntry[];

  it('shows the Azure DevOps id of a written item as a link in the Status column', () => {
    render(
      <DiffTree entries={entries} selectedId={null} onSelect={() => {}} filterAction={null} filterText="" onToggleExclude={() => {}}
        orgUrl="https://ado.example/tfs/col" project="Proj" writtenAdoIds={{ r1: 4821 }} />,
    );
    const link = screen.getByRole('link', { name: /4821/ });
    expect(link).toHaveAttribute('href', expect.stringContaining('/_workitems/edit/4821'));
    expect(link.closest('[data-col="status"]')).not.toBeNull();
  });

  it('shows no id for items that were not written', () => {
    render(<DiffTree entries={entries} selectedId={null} onSelect={() => {}} filterAction={null} filterText="" onToggleExclude={() => {}} writtenAdoIds={{}} />);
    expect(screen.queryByRole('link', { name: /#\d+/ })).toBeNull();
  });
});

describe('DiffTree in a narrow tree (the details pane takes the width)', () => {
  const entries = [
    { localId: 'e1', parentLocalId: null, type: 'Epic', title: 'Epic one', action: 'create', existingAdoId: null, quality: null },
    { localId: 'r1', parentLocalId: 'e1', type: 'Requirement', title: 'Time sync source', action: 'create', existingAdoId: null, customerId: 'P-SENSOR-0001', quality: null },
  ] as unknown as DryRunDiffEntry[];

  function renderAtTreeWidth(width: number) {
    const original = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.getAttribute('role') === 'tree') return { width, height: 400, top: 0, left: 0, right: width, bottom: 400, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
      return original.call(this);
    });
    return render(<DiffTree entries={entries} selectedId={null} onSelect={() => {}} filterAction={null} filterText="" onToggleExclude={() => {}} />);
  }
  const itemSize = (container: HTMLElement) => container.querySelector('[data-item-size]')?.getAttribute('data-item-size');
  afterEach(() => vi.restoreAllMocks());

  it('draws the type as its icon only in a wide row too, with no visible label (the approved mockup, 2026-11-25)', () => {
    renderAtTreeWidth(1200);
    const row = screen.getByText('Time sync source').closest('[role="treeitem"]') as HTMLElement;
    const badge = row.querySelector('[title="Requirement"]') as HTMLElement;
    expect(badge.className).toContain('border-0');
    expect(within(badge).getByText('Requirement')).toHaveClass('sr-only'); // read by assistive tech, not drawn
  });

  it('uses the two-line row below 800px of tree width, so the Customer ID is readable instead of "P…"', () => {
    const { container } = renderAtTreeWidth(696);
    const row = screen.getByText('Time sync source').closest('[role="treeitem"]') as HTMLElement;
    expect(itemSize(container)).toBe('64');
    expect(within(row).getByText('P-SENSOR-0001')).toBeInTheDocument();
    expect(row.querySelector('[data-col="status"]')).toBeNull();
  });

  it('also switches the column template and hides the wide-only cells, so the title keeps its width on a window wider than md', () => {
    const { container } = renderAtTreeWidth(696);
    const wrapper = container.firstElementChild as HTMLElement;
    expect(wrapper.className).toContain('[--diff-cols:32px_minmax(0,1fr)_44px]');
    expect(wrapper.className).not.toContain('--index-w');
    for (const label of ['Index', 'Flags']) expect(screen.getByText(label).className).toMatch(/(^| )hidden( |$)/);
    const row = screen.getByText('Time sync source').closest('[role="treeitem"]') as HTMLElement;
    expect(row.firstElementChild!.className).toMatch(/(^| )hidden( |$)/);
  });

  it('gives the Status column no width and no header when no row draws anything in it', () => {
    const { container } = renderAtTreeWidth(856);
    const wrapper = container.firstElementChild as HTMLElement;
    expect(wrapper.style.getPropertyValue('--status-w')).toBe('0px');
    expect(screen.queryByText('Status')).not.toBeInTheDocument();
  });

  it('keeps the seven-column template and the wide cells when the tree is wide enough', () => {
    const { container } = renderAtTreeWidth(856);
    const wrapper = container.firstElementChild as HTMLElement;
    expect(wrapper.className).toContain('--index-w');
    expect(screen.getByText('Index').className).not.toMatch(/(^| )hidden( |$)/);
  });

  it('keeps the one-line 40px row when the tree is wide enough', () => {
    const { container } = renderAtTreeWidth(856);
    const row = screen.getByText('Time sync source').closest('[role="treeitem"]') as HTMLElement;
    expect(itemSize(container)).toBe('40');
    expect(row.querySelector('[data-col="status"]')).not.toBeNull();
  });
});
