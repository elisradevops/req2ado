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

    const input = screen.getByLabelText('Parent work item ID');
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
