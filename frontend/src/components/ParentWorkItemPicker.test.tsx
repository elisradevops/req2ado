import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ParentWorkItemPicker } from './ParentWorkItemPicker';
import * as adoApi from '../api/ado';

vi.mock('../api/ado', async () => {
  const actual = await vi.importActual<typeof import('../api/ado')>('../api/ado');
  return { ...actual, lookupParentWorkItems: vi.fn() };
});

const SUBSYSTEM_CANDIDATE: adoApi.ExternalParentCandidate = {
  id: 4210,
  title: '[SUBSYSTEM]',
  type: 'Epic',
  category: 'Epic',
  areaPath: 'Proj\\Tech\\Sub',
  teamProject: 'Proj',
  state: 'Active',
  inSelectedAreaPath: true,
  eligible: true,
  ineligibleReason: null,
  ancestry: [
    { id: 10, title: 'System Requirements - SysRS', type: 'Epic' },
    { id: 11, title: 'TECHNICAL DESCRIPTION', type: 'Epic' },
  ],
};

describe('ParentWorkItemPicker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('suggests an in-scope filename-stem match with ancestry without auto-locking until clicked', async () => {
    vi.mocked(adoApi.lookupParentWorkItems).mockResolvedValue({
      mode: 'title',
      candidates: [SUBSYSTEM_CANDIDATE],
      outOfAreaPathCount: 1,
      ineligibleInScopeCount: 0,
    });
    const onModeChange = vi.fn();
    const onChange = vi.fn();

    render(
      <ParentWorkItemPicker
        project="Proj"
        areaPath="Proj\\Tech"
        fileName="[SUBSYSTEM].docx"
        mode="top_level"
        onModeChange={onModeChange}
        value={null}
        onChange={onChange}
      />,
    );

    const suggestion = await screen.findByTestId('parent-suggestion-single');
    expect(suggestion).toHaveTextContent('#4210');
    expect(suggestion).toHaveTextContent('Suggested from the file name');
    expect(suggestion).toHaveTextContent('Currently set to write top-level');
    expect(suggestion).toHaveTextContent('System Requirements - SysRS (#10) › TECHNICAL DESCRIPTION (#11)');
    expect(onChange).not.toHaveBeenCalled();

    await userEvent.click(screen.getByTestId('select-parent-4210'));
    expect(onModeChange).toHaveBeenCalledWith('attach');
    expect(onChange).toHaveBeenCalledWith(SUBSYSTEM_CANDIDATE);
  });

  it('surfaces ambiguous candidates and allows manual exact-ID lookup and rejection display', async () => {
    vi.mocked(adoApi.lookupParentWorkItems)
      .mockResolvedValueOnce({
        mode: 'title',
        candidates: [],
        outOfAreaPathCount: 1,
        ineligibleInScopeCount: 0,
      })
      .mockResolvedValueOnce({
        mode: 'id',
        item: { ...SUBSYSTEM_CANDIDATE, id: 777, type: 'Requirement', category: 'Requirement', eligible: false, ineligibleReason: 'Work item #777 is a Requirement, which cannot be the parent.' },
        error: null,
      })
      .mockResolvedValueOnce({
        mode: 'id',
        item: { ...SUBSYSTEM_CANDIDATE, id: 5500, title: 'Alternate Parent' },
        error: null,
      });
    const onModeChange = vi.fn();
    const onChange = vi.fn();

    render(
      <ParentWorkItemPicker
        project="Proj"
        areaPath="Proj\\Tech"
        fileName="OtherDoc.docx"
        mode="attach"
        onModeChange={onModeChange}
        value={null}
        onChange={onChange}
      />,
    );

    expect(await screen.findByTestId('parent-suggestion-none-in-scope')).toHaveTextContent('1 matching item in another area path');

    const input = screen.getByLabelText('Find parent');
    await userEvent.type(input, '777');
    await userEvent.click(screen.getByTestId('lookup-parent-id-btn'));
    expect(await screen.findByText(/cannot be the parent/i)).toBeInTheDocument();
    expect(screen.queryByTestId('select-parent-777')).not.toBeInTheDocument();

    await userEvent.clear(input);
    await userEvent.type(input, '5500');
    await userEvent.click(screen.getByTestId('lookup-parent-id-btn'));
    await waitFor(() => expect(screen.getByTestId('select-parent-5500')).toBeInTheDocument());
    await userEvent.click(screen.getByTestId('select-parent-5500'));
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ id: 5500, title: 'Alternate Parent' }));
  });
});

// Plan S5: one field finds a parent by exact ID ("4210" or "#4210") or by title words; the file name is a suggestion chip.
describe('ParentWorkItemPicker: find by ID or title', () => {
  it('finds "#4210" as an exact ID and title words as a search, and the filename chip searches its stem', async () => {
    const { render, screen } = await import('@testing-library/react');
    const userEvent = (await import('@testing-library/user-event')).default;
    const ado = await import('../api/ado');
    const { ParentWorkItemPicker } = await import('./ParentWorkItemPicker');
    const item = { id: 4210, title: 'Radar', type: 'Epic', areaPath: 'P\\A', state: 'New', eligible: true, ancestry: [] };
    const lookup = vi.spyOn(ado, 'lookupParentWorkItems').mockImplementation(async (params: any) =>
      params.id ? ({ item } as any) : ({ candidates: params.title === 'Radar spec' ? [item] : [], outOfAreaPathCount: 0, ineligibleInScopeCount: 0 } as any),
    );
    render(<ParentWorkItemPicker project="P" areaPath="P\A" fileName="Radar spec.docx" mode="attach" onModeChange={vi.fn()} value={null} onChange={vi.fn()} />);
    await userEvent.type(screen.getByLabelText('Find parent'), '#4210{Enter}');
    expect(lookup).toHaveBeenCalledWith({ project: 'P', areaPath: 'P\\A', id: 4210 }, expect.any(AbortSignal));
    await userEvent.clear(screen.getByLabelText('Find parent'));
    await userEvent.type(screen.getByLabelText('Find parent'), 'Nothing like it{Enter}');
    // Typed words match anywhere in a title; the file-name chip (below) stays an exact title search.
    expect(lookup).toHaveBeenCalledWith({ project: 'P', areaPath: 'P\\A', title: 'Nothing like it', match: 'words' }, expect.any(AbortSignal));
    // An empty result is a plain answer naming the rule, not an error (owner finding 2026-12-15).
    const none = await screen.findByTestId('parent-title-none');
    expect(none).toHaveTextContent('No Epic in this area path has every word of “Nothing like it” in its title.');
    expect(screen.queryByTestId('parent-lookup-error')).not.toBeInTheDocument();
    await userEvent.click(screen.getByTestId('parent-filename-chip'));
    expect(await screen.findByTestId('parent-title-matches')).toHaveTextContent('One match for “Radar spec” in this area path');
  });
});

describe('ParentWorkItemPicker: typed search answers', () => {
  it('shows the newest search only, when an older one answers late', async () => {
    const { render, screen } = await import('@testing-library/react');
    const userEvent = (await import('@testing-library/user-event')).default;
    const ado = await import('../api/ado');
    const { ParentWorkItemPicker } = await import('./ParentWorkItemPicker');
    const epic = (id: number, title: string) => ({ id, title, type: 'Epic', areaPath: 'P\\A', state: 'New', eligible: true, ancestry: [] });
    let releaseSlow: () => void = () => {};
    vi.spyOn(ado, 'lookupParentWorkItems').mockImplementation(async (params: any) => {
      if (params.title === 'slow') {
        await new Promise<void>((resolve) => { releaseSlow = resolve; });
        return { candidates: [epic(1, 'Slow answer')], outOfAreaPathCount: 0, ineligibleInScopeCount: 0 } as any;
      }
      return { candidates: [epic(2, 'Fast answer')], outOfAreaPathCount: 0, ineligibleInScopeCount: 0 } as any;
    });
    render(<ParentWorkItemPicker project="P" areaPath="P\A" fileName={null} mode="attach" onModeChange={vi.fn()} value={null} onChange={vi.fn()} />);
    const field = screen.getByLabelText('Find parent');
    await userEvent.type(field, 'slow{Enter}');
    await userEvent.clear(field);
    await userEvent.type(field, 'fast{Enter}');
    expect(await screen.findByText('Fast answer')).toBeInTheDocument();
    releaseSlow();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByText('Slow answer')).not.toBeInTheDocument();
  });

  it('says why matching items are not offered: other area paths, or not an Epic', async () => {
    const { render, screen } = await import('@testing-library/react');
    const userEvent = (await import('@testing-library/user-event')).default;
    const ado = await import('../api/ado');
    const { ParentWorkItemPicker } = await import('./ParentWorkItemPicker');
    vi.spyOn(ado, 'lookupParentWorkItems').mockResolvedValue({ mode: 'title', candidates: [], outOfAreaPathCount: 2, ineligibleInScopeCount: 30 } as any);
    render(<ParentWorkItemPicker project="P" areaPath="P\A" fileName={null} mode="attach" onModeChange={vi.fn()} value={null} onChange={vi.fn()} />);
    await userEvent.type(screen.getByLabelText('Find parent'), 'power{Enter}');
    const none = await screen.findByTestId('parent-title-none');
    expect(none).toHaveTextContent('2 Epics with these words are in other area paths');
    expect(none).toHaveTextContent('30 items with these words are not Epics, so they cannot hold this document');
  });
});
