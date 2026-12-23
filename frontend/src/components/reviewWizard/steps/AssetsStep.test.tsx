import { describe, expect, it, vi } from 'vitest';
import { cleanup, act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AssetsStep } from './AssetsStep';
import type { DryRunDiffEntry } from '../../DiffTree';
import type { WizardStep } from '../../../utils/reviewWizard';
import type { WarningRecord } from '../../../utils/warnings';

const getFigureFile = vi.fn().mockResolvedValue(null);
vi.mock('../../../api/jobs', async (importOriginal) => ({ ...(await importOriginal<object>()), getFigureFile: (...args: unknown[]) => getFigureFile(...args) }));

function item(localId: string, title: string, extra: Partial<DryRunDiffEntry> = {}): DryRunDiffEntry {
  return { localId, parentLocalId: null, type: 'Requirement', title, description: '', action: 'create', ...extra } as unknown as DryRunDiffEntry;
}

const diff = [item('k1', 'Boiler heats in 90 s'), item('k2', 'Grinder stops on lid open'), item('k3', 'Milk frother', { excluded: true }), item('k4', 'Old item', { action: 'reuse' })];

function record(resolutions: Record<string, object> = {}): WarningRecord {
  return {
    kind: 'assets_unattached',
    severity: 'info',
    nodeIds: [],
    raw: 'assets',
    detail: {
      figure_ids: ['F1', 'F2', 'F9'],
      table_ids: ['T1'],
      where: { F1: 'not_in_reading', F2: 'position_unknown', T1: 'not_in_reading' },
      relevance: { F1: 'uncertain', F2: 'uncertain', F9: 'uncertain', T1: 'uncertain' },
      table_captions: { T1: 'Grind size settings' },
      table_html: { T1: '<table><tr><th>Setting</th></tr><tr><td>Fine grind</td></tr></table>' },
      resolutions,
    },
  } as WarningRecord;
}

function step(open: string[], here: string[] = []): WizardStep {
  const rows = [...open.map((id) => ({ id, target: 'asset' as const, status: 'open' as const })), ...here.map((id) => ({ id, target: 'asset' as const, status: 'here' as const }))];
  return { id: 'figures', phase: 1, title: 'Figures and tables to place', rows, total: rows.length, open: open.length, decided: here.length };
}

function setup({ open = ['F1', 'F2', 'T1'], here = [] as string[], resolutions = {}, suggestions = { F1: 'k1', F2: null, T1: 'k3' } as Record<string, string | null> } = {}) {
  const decide = vi.fn().mockResolvedValue(true);
  render(
    <AssetsStep
      jobId="job-1"
      step={step(open, here)}
      warnings={[record(resolutions)]}
      diff={diff}
      leftOutIds={new Set(['k3'])}
      suggestions={suggestions}
      busy={false}
      decide={decide}
    />,
  );
  return { decide };
}

const goesTo = (title: string) => screen.getByRole('combobox', { name: `Goes to, for ${title}` });

describe('AssetsStep', () => {
  it('shows each open figure or table with its kind, its why and the suggested item; no suggestion leaves the picker empty', () => {
    setup();
    const f1 = screen.getByTestId('wizard-row-F1');
    expect(within(f1).getByText('Figure')).toBeInTheDocument();
    expect(within(f1).getByText('Figure F1')).toBeInTheDocument();
    expect(within(f1).getByText('No requirement or section of the reading contains it.')).toBeInTheDocument();
    expect(goesTo('Figure F1')).toHaveTextContent('Boiler heats in 90 s');
    expect(within(f1).getByText('Suggested: the item just before it in the document.')).toBeInTheDocument();
    expect(goesTo('Figure F2')).toHaveTextContent('Choose an item…');
    // A suggestion of an item left out is not offered.
    expect(goesTo('Table: Grind size settings')).toHaveTextContent('Choose an item…');
    expect(screen.getByRole('heading', { name: 'Attach all 3 figures and tables to their items, or mark them not needed' })).toBeInTheDocument();
  });

  it('Attach sends one request with only the rows that have an item, each to its own', () => {
    const { decide } = setup();
    fireEvent.click(screen.getByRole('button', { name: 'Attach to its item' }));
    expect(decide).toHaveBeenCalledTimes(1);
    expect(decide).toHaveBeenCalledWith({ decision: 'attach_asset', items: [{ assetId: 'F1', targetLocalId: 'k1' }] });
  });

  it('a choice made in a row counts toward "Attach all N"', async () => {
    const { decide } = setup();
    await userEvent.click(goesTo('Figure F2'));
    await userEvent.click(screen.getByRole('option', { name: 'Grinder stops on lid open (Requirement)' }));
    expect(screen.getByText('Chosen by you.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Attach all 2, each to its item' }));
    expect(decide).toHaveBeenCalledWith({
      decision: 'attach_asset',
      items: [
        { assetId: 'F1', targetLocalId: 'k1' },
        { assetId: 'F2', targetLocalId: 'k2' },
      ],
    });
  });

  it('Mark not needed acts on every open row, or only the selected ones', () => {
    const { decide } = setup();
    expect(screen.getByRole('button', { name: 'Mark not needed · all 3' })).toBeEnabled();
    fireEvent.click(screen.getByTestId('wizard-row-F2'));
    expect(screen.getByRole('heading', { name: 'Attach the 1 selected to their items, or mark them not needed' })).toBeInTheDocument();
    // F2 has no item, so nothing selected can be attached.
    expect(screen.getByRole('button', { name: 'Attach' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Mark not needed · 1 selected' }));
    expect(decide).toHaveBeenCalledWith({ decision: 'asset_not_needed', assetIds: ['F2'] });
  });

  it('a click on the thumbnail or the picker does not tick the row', async () => {
    setup();
    fireEvent.click(screen.getByRole('button', { name: 'View Figure F1' }));
    await userEvent.click(goesTo('Figure F2'));
    await userEvent.keyboard('{Escape}');
    expect(screen.getByTestId('wizard-row-F1')).toHaveAttribute('aria-selected', 'false');
    expect(screen.getByTestId('wizard-row-F2')).toHaveAttribute('aria-selected', 'false');
  });

  it('shows the figure large and centred in the preview (FigureImage fill), not as the 320 px card picture', async () => {
    getFigureFile.mockResolvedValue(new Blob(['png'], { type: 'image/png' }));
    const saved = { create: URL.createObjectURL, revoke: URL.revokeObjectURL };
    URL.createObjectURL = vi.fn().mockReturnValue('blob:pop');
    URL.revokeObjectURL = vi.fn();
    setup();
    await userEvent.click(screen.getByRole('button', { name: 'View Figure F1' }));
    const pop = await screen.findByRole('dialog', { name: /Figure F1/ });
    const img = await within(pop).findByRole('img', { name: 'Figure F1' });
    expect(img).toHaveClass('object-center');
    cleanup();
    Object.assign(URL, { createObjectURL: saved.create, revokeObjectURL: saved.revoke });
    getFigureFile.mockResolvedValue(null);
  });

  it('decided rows say where each went, and Undo takes it back', () => {
    const { decide } = setup({ open: ['T1'], here: ['F1', 'F2'], resolutions: { F1: { decision: 'attached', targetLocalId: 'k2' }, F2: { decision: 'not_needed' } } });
    const decided = screen.getByRole('region', { name: 'Decided (2)' });
    expect(within(decided).getByText('Attached to Grinder stops on lid open')).toBeInTheDocument();
    expect(within(decided).getByText('Mark not needed')).toBeInTheDocument();
    fireEvent.click(within(decided).getByRole('button', { name: 'Undo: Figure F2' }));
    expect(decide).toHaveBeenCalledWith({ decision: 'asset_undo', assetIds: ['F2'] });
  });
});

describe('AssetPreviewPopover', () => {
  it('opens beside the thumbnail with focus inside, and Esc closes it and returns focus to the thumbnail', async () => {
    setup();
    const thumb = screen.getByRole('button', { name: 'View Figure F1' });
    expect(thumb).toHaveAttribute('aria-haspopup', 'dialog');
    expect(thumb).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(thumb);
    const pop = await screen.findByRole('dialog', { name: 'Figure F1' });
    expect(thumb).toHaveAttribute('aria-expanded', 'true');
    expect(within(pop).getByText('1 of 3')).toBeInTheDocument();
    expect(pop.contains(document.activeElement)).toBe(true);
    expect(getFigureFile).toHaveBeenCalledWith('job-1', 'F1');
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(thumb).toHaveFocus();
    expect(screen.getByTestId('wizard-row-F1')).toHaveAttribute('aria-selected', 'false');
  });

  it('a click outside closes it and returns focus to the thumbnail', async () => {
    setup();
    const thumb = screen.getByRole('button', { name: 'View Figure F2' });
    await userEvent.click(thumb);
    await screen.findByRole('dialog', { name: 'Figure F2' });
    await userEvent.click(screen.getByRole('heading', { name: /^Attach all/ }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(thumb).toHaveFocus();
  });

  it('Previous and Next walk the open rows; a table shows its rows', async () => {
    setup();
    await userEvent.click(screen.getByRole('button', { name: 'View Figure F1' }));
    let pop = await screen.findByRole('dialog', { name: 'Figure F1' });
    expect(within(pop).getByRole('button', { name: 'Previous figure or table' })).toBeDisabled();
    await userEvent.click(within(pop).getByRole('button', { name: 'Next figure or table' }));
    await userEvent.click(within(await screen.findByRole('dialog', { name: 'Figure F2' })).getByRole('button', { name: 'Next figure or table' }));
    pop = await screen.findByRole('dialog', { name: 'Table: Grind size settings' });
    expect(within(pop).getByText('3 of 3')).toBeInTheDocument();
    expect(within(pop).getByText('Fine grind')).toBeInTheDocument();
    expect(within(pop).getByRole('button', { name: 'Next figure or table' })).toBeDisabled();
    expect(pop.contains(document.activeElement)).toBe(true);
    await userEvent.click(within(pop).getByRole('button', { name: 'Close preview' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'View Table: Grind size settings' })).toHaveFocus();
  });

  it('scrolling the list closes it; a scroll inside the preview does not', async () => {
    setup();
    await userEvent.click(screen.getByRole('button', { name: 'View Table: Grind size settings' }));
    const pop = await screen.findByRole('dialog', { name: 'Table: Grind size settings' });
    fireEvent.scroll(pop.querySelector('.overflow-auto')!);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    fireEvent.scroll(screen.getByRole('grid', { name: 'Figures and tables' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });
});

describe('AssetsStep: real thumbnails, fetched as each row scrolls into view (owner, 2026-12-24)', () => {
  // jsdom has no IntersectionObserver: a stand-in that lets the test say which rows came into view.
  const observed = new Map<Element, (entries: Array<{ isIntersecting: boolean; target: Element }>) => void>();
  class FakeObserver {
    constructor(private readonly callback: (entries: Array<{ isIntersecting: boolean; target: Element }>) => void) {}
    observe(el: Element) {
      observed.set(el, this.callback);
    }
    unobserve(el: Element) {
      observed.delete(el);
    }
    disconnect() {}
  }
  function scrollIntoView(title: string) {
    const thumb = screen.getByRole('button', { name: `View ${title}` });
    const target = [...observed.keys()].find((el) => el.contains(thumb))!;
    observed.get(target)!([{ isIntersecting: true, target }]);
  }

  it('fetches no image on step open, only the figure whose row came into view, and never one for a table', async () => {
    observed.clear();
    vi.stubGlobal('IntersectionObserver', FakeObserver);
    getFigureFile.mockClear();
    getFigureFile.mockResolvedValue(new Blob(['x'], { type: 'image/png' }));
    URL.createObjectURL = vi.fn(() => 'blob:thumb');
    URL.revokeObjectURL = vi.fn();
    setup();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(getFigureFile).not.toHaveBeenCalled();

    await act(async () => scrollIntoView('Figure F1'));
    await waitFor(() => expect(getFigureFile).toHaveBeenCalledTimes(1));
    expect(getFigureFile.mock.calls[0][1]).toBe('F1');
    await waitFor(() => expect(within(screen.getByRole('button', { name: `View ${'Figure F1'}` })).getByRole('img')).toHaveAttribute('src', 'blob:thumb'));

    // A table row has no image to fetch: it keeps the table glyph even in view.
    const tableThumb = screen.getByRole('button', { name: 'View Table: Grind size settings' });
    expect([...observed.keys()].some((el) => el.contains(tableThumb))).toBe(false);
    vi.unstubAllGlobals();
  });
});

describe('AssetsStep: where each figure or table is (owner, 2026-12-24)', () => {
  it('titles a row by its caption and says "Page N · under <section>", only what the file gave, on the row and in the preview', async () => {
    const withPlaces = record();
    withPlaces.detail = {
      ...withPlaces.detail,
      asset_places: {
        F1: { page: 11, section: 'Grinding', caption: 'Burr assembly' },
        // Boundary: a section with no page (a docx), and a figure with nothing known.
        F2: { page: null, section: 'Water', caption: null },
        T1: { page: 12, section: null, caption: 'Grind size settings' },
      },
    };
    render(<AssetsStep jobId="job-1" step={step(['F1', 'F2', 'T1'])} warnings={[withPlaces]} diff={diff} leftOutIds={new Set(['k3'])} suggestions={{}} busy={false} decide={vi.fn()} />);
    const rowF1 = screen.getByTestId('wizard-row-F1');
    expect(within(rowF1).getByText('Burr assembly')).toBeInTheDocument();
    expect(within(rowF1).getByText('Page 11 · under "Grinding"')).toBeInTheDocument();
    expect(within(screen.getByTestId('wizard-row-F2')).getByText('Figure F2')).toBeInTheDocument();
    expect(within(screen.getByTestId('wizard-row-F2')).getByText('under "Water"')).toBeInTheDocument();
    expect(within(screen.getByTestId('wizard-row-T1')).getByText('Page 12')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'View Burr assembly' }));
    const preview = await screen.findByRole('dialog', { name: 'Burr assembly' });
    expect(preview).toHaveTextContent('Page 11 · under "Grinding"');
  });
});
