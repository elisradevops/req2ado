import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as jobsApi from '../api/jobs';
import * as adoApi from '../api/ado';
import { DestinationDialog, areaPathEditable } from './DestinationDialog';

vi.mock('./AreaPathPicker', () => ({
  AreaPathPicker: ({ value, onChange }: { value: string; onChange: (v: string) => void }) => (
    <input aria-label="Area path" value={value} onChange={(e) => onChange(e.target.value)} />
  ),
}));

// Plan S6: the parent changes until the write; the area path only before review (D6). Nothing is read again.
describe('DestinationDialog', () => {
  afterEach(() => vi.restoreAllMocks());
  const parent = { id: 4210, title: 'Radar', type: 'Epic', areaPath: 'P\\A', state: 'New', eligible: true, ancestry: [] } as unknown as adoApi.ExternalParentCandidate;

  it('in review, the area path is fixed and says why', () => {
    vi.spyOn(adoApi, 'lookupParentWorkItems').mockResolvedValue({ candidates: [] } as any);
    render(<DestinationDialog open onOpenChange={vi.fn()} jobId="j" status="diff_ready" project="P" areaPath="P\A" parent={parent} fileName="d.docx" destinationVersion={2} onChanged={vi.fn()} />);
    expect(screen.getByTestId('area-path-fixed')).toHaveTextContent('In review it is fixed, because the duplicate check was made for it.');
    expect(areaPathEditable('diff_ready')).toBe(false);
    expect(areaPathEditable('running')).toBe(true);
  });

  it('sends only what changed with the version shown, and says the server reason when refused', async () => {
    vi.spyOn(adoApi, 'lookupParentWorkItems').mockResolvedValue({ candidates: [] } as any);
    const change = vi.spyOn(jobsApi, 'changeJobDestination').mockRejectedValueOnce({ response: { data: { message: '#4210 cannot be the parent in this area path.' } } }).mockResolvedValueOnce({ destinationVersion: 3, attempt: 1, restarted: false });
    const onChanged = vi.fn();
    render(<DestinationDialog open onOpenChange={vi.fn()} jobId="j" status="running" project="P" areaPath="P\A" parent={parent} fileName="d.docx" destinationVersion={2} onChanged={onChanged} />);
    expect(screen.getByTestId('save-destination')).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Top-level in area path' }));
    await userEvent.click(screen.getByTestId('save-destination'));
    expect(change).toHaveBeenCalledWith('j', { destinationVersion: 2, parentWorkItemId: null });
    expect(await screen.findByTestId('destination-error')).toHaveTextContent('#4210 cannot be the parent in this area path.');
    await userEvent.click(screen.getByTestId('save-destination'));
    expect(onChanged).toHaveBeenCalledWith({ restarted: false });
  });
});
