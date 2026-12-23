import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CustomerLinkStep } from './CustomerLinkStep';
import type { CustomerCandidate } from '../../../api/jobs';
import type { DryRunDiffEntry } from '../../DiffTree';
import type { WizardStep } from '../../../utils/reviewWizard';

const CUST = 'proj\\Customer';
const LEGACY = 'proj\\Legacy';

function cand(adoId: number, areaPath: string, title: string, customerId: string, parentId: number | null = null): CustomerCandidate {
  return { adoId, type: 'Requirement', title, areaPath, parentId, customerId };
}

function linked(localId: string, title: string, code: string, links: object[], extra: Partial<DryRunDiffEntry> = {}): DryRunDiffEntry {
  return { localId, parentLocalId: null, type: 'Requirement', title, description: '', action: 'create', customerId: code, traceLinks: links, ...extra } as unknown as DryRunDiffEntry;
}

const choice = (code: string, candidates: CustomerCandidate[]) => ({ origin: 'customer_code', targetCustomerId: code, resolutionStatus: 'needs_choice', candidates });

const A = [cand(101, CUST, 'Customer: boiler', 'CR-1', 9), cand(102, LEGACY, 'Old boiler', 'CR-1#')];
const B = [cand(201, CUST, 'Customer: water', 'CR-2')];
const C = [cand(301, CUST, 'Grinder A', 'CR-3'), cand(302, CUST, 'Grinder B', 'CR-3'), cand(303, LEGACY, 'Old grinder', 'CR-3')];
const D = [cand(401, CUST, 'Descale', 'CR-4'), cand(402, LEGACY, 'Old descale', 'CR-4')];

const a = linked('a', 'Boiler heats in 90 s', 'CR-1', [choice('CR-1', A)]);
const b = linked('b', 'Water level in steps', 'CR-2', [choice('CR-2', B)]);
const c = linked('c', 'Grinder stops on lid open', 'CR-3', [choice('CR-3', C)]);
const d = linked('d', 'Descale after 200 cycles', 'CR-4', [{ ...choice('CR-4', D), resolutionStatus: 'resolved', resolvedAdoId: 401 }]);
const e = linked('e', 'Cup sensor', 'CR-5', [{ ...choice('CR-5', [cand(501, CUST, 'Cup', 'CR-5')]), resolutionStatus: 'skipped' }]);
const f = linked('f', 'Milk frother', 'CR-6', [choice('CR-6', [cand(601, CUST, 'Milk', 'CR-6')])], { excluded: true });

function step(open: string[], here: string[]): WizardStep {
  const rows = [...open.map((id) => ({ id, target: 'item' as const, status: 'open' as const })), ...here.map((id) => ({ id, target: 'item' as const, status: 'here' as const }))];
  return { id: 'customerLinks', phase: 1, title: 'Choose the customer requirement to link', rows, total: rows.length, open: open.length, decided: here.length };
}

function setup(open = ['a', 'b', 'c'], here = ['d', 'e', 'f']) {
  const decide = vi.fn().mockResolvedValue(true);
  const onOpenDetails = vi.fn();
  const entries = new Map([a, b, c, d, e, f].map((x) => [x.localId, x] as const));
  const props = { entries, leftOutIds: new Set(['f']), busy: false, decide, onOpenDetails };
  const view = render(<CustomerLinkStep step={step(open, here)} {...props} />);
  return { decide, onOpenDetails, rerender: (o: string[], h: string[]) => view.rerender(<CustomerLinkStep step={step(o, h)} {...props} />) };
}

async function pickArea(area: string) {
  await userEvent.click(screen.getByRole('combobox', { name: 'Area path where the customer requirements live' }));
  await userEvent.click(screen.getByRole('option', { name: new RegExp(`^${area.replace(/\\/g, '\\\\')}`) }));
}

describe('CustomerLinkStep', () => {
  it('action 1 asks for the area path, with how many rows each one fills, and offers no decision yet', async () => {
    setup();
    expect(screen.getByRole('heading', { name: 'Choose where your customer requirements live' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Link/ })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('combobox', { name: 'Area path where the customer requirements live' }));
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['Choose an area path…', `${CUST} (fills 2 of 3)`, `${LEGACY} (fills 2 of 3)`]);
  });

  it('action 2 links every row the area path filled, in one request', async () => {
    const { decide } = setup();
    await pickArea(CUST);
    expect(screen.getByRole('heading', { name: 'Link the 2 filled rows' })).toBeInTheDocument();
    expect(screen.getByText('Showing the 2 rows the area path filled. 1 more wait for the next action.')).toBeInTheDocument();
    expect(screen.queryByTestId('wizard-row-c')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Link · all 2' }));
    expect(decide).toHaveBeenCalledTimes(1);
    expect(decide).toHaveBeenCalledWith({
      decision: 'customer_link',
      items: [
        { localId: 'a', code: 'CR-1', adoIds: [101] },
        { localId: 'b', code: 'CR-2', adoIds: [201] },
      ],
    });
  });

  it('action 2 narrows to the ticked rows; the picker does not tick its row', async () => {
    const { decide } = setup();
    await pickArea(CUST);
    await userEvent.click(within(screen.getByTestId('wizard-row-b')).getByRole('combobox', { name: 'Links to, for Water level in steps' }));
    await userEvent.keyboard('{Escape}');
    expect(screen.getByTestId('wizard-row-b')).toHaveAttribute('aria-selected', 'false');
    fireEvent.click(screen.getByTestId('wizard-row-a'));
    fireEvent.click(screen.getByRole('button', { name: 'Link · 1 selected' }));
    expect(decide).toHaveBeenCalledWith({ decision: 'customer_link', items: [{ localId: 'a', code: 'CR-1', adoIds: [101] }] });
  });

  it('a filled row shows its choice; a row the area could not fill says why', async () => {
    setup();
    await pickArea(CUST);
    expect(within(screen.getByTestId('wizard-row-a')).getByText('Customer ID CR-1 · Parent WI-9')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Link · all 2' }));
    await screen.findByRole('heading', { name: 'Choose for the last 3 rows' });
    expect(within(screen.getByTestId('wizard-row-c')).getByText(`2 items in ${CUST}: choose one`)).toBeInTheDocument();
  });

  it('action 3: Link sends only the rows with a choice; Don’t link sends no items for every row', async () => {
    const { decide, rerender } = setup();
    await pickArea(CUST);
    fireEvent.click(screen.getByRole('button', { name: 'Link · all 2' }));
    await screen.findByRole('heading', { name: 'Choose for the last 3 rows' });
    rerender(['c'], ['a', 'b', 'd', 'e', 'f']);
    expect(screen.getByRole('heading', { name: 'Choose for the last 1 row' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Link' })).toBeDisabled();
    await userEvent.click(screen.getByRole('combobox', { name: 'Links to, for Grinder stops on lid open' }));
    await userEvent.click(screen.getByRole('option', { name: `WI-302 · ${CUST} · Grinder B` }));
    fireEvent.click(screen.getByRole('button', { name: 'Link' }));
    expect(decide).toHaveBeenLastCalledWith({ decision: 'customer_link', items: [{ localId: 'c', code: 'CR-3', adoIds: [302] }] });
    fireEvent.click(screen.getByRole('button', { name: "Don't link" }));
    expect(decide).toHaveBeenLastCalledWith({ decision: 'customer_link', items: [{ localId: 'c', code: 'CR-3', adoIds: [] }] });
  });

  it('a decided link has Change, not Undo; Change brings the row back with its picker', async () => {
    const { decide } = setup([], ['d', 'e', 'f']);
    expect(screen.getByText('Linked to WI-401')).toHaveClass('bg-ok-soft');
    expect(screen.getByText("Don't link", { selector: 'span' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Undo: Descale after 200 cycles' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Change: Descale after 200 cycles' }));
    const row = screen.getByTestId('wizard-row-d');
    expect(within(row).getByRole('combobox', { name: 'Links to, for Descale after 200 cycles' })).toBeInTheDocument();
    await userEvent.click(within(row).getByRole('combobox', { name: 'Links to, for Descale after 200 cycles' }));
    await userEvent.click(screen.getByRole('option', { name: `WI-402 · ${LEGACY} · Old descale` }));
    fireEvent.click(screen.getByRole('button', { name: 'Link' }));
    expect(decide).toHaveBeenCalledWith({ decision: 'customer_link', items: [{ localId: 'd', code: 'CR-4', adoIds: [402] }] });
  });

  it('an excluded row is taken back with Undo', () => {
    const { decide } = setup([], ['d', 'e', 'f']);
    fireEvent.click(screen.getByRole('button', { name: 'Undo: Milk frother' }));
    expect(decide).toHaveBeenCalledWith({ decision: 'include', localIds: ['f'] });
  });
});

describe('CustomerLinkStep: several codes on one item (owner, 2026-12-24)', () => {
  it('keeps one row and says "Code 1 of N" under the code, so the reviewer knows more follow; one code says nothing', () => {
    // Boundary: two codes is the smallest "several"; a single code (a) has no note.
    const g = linked('g', 'Boiler and descale', 'CR-1', [choice('CR-1', A), choice('CR-4', D)]);
    // The first code already chosen: the row decides the second, "Code 2 of 2".
    const h = linked('h', 'Water and cup', 'CR-2', [{ ...choice('CR-2', B), resolutionStatus: 'resolved', resolvedAdoId: 201 }, choice('CR-5', [cand(501, CUST, 'Cup', 'CR-5')])]);
    const entries = new Map([a, g, h].map((x) => [x.localId, x] as const));
    render(<CustomerLinkStep step={step(['a', 'g', 'h'], [])} entries={entries} leftOutIds={new Set()} busy={false} decide={vi.fn()} onOpenDetails={vi.fn()} />);
    const rowG = screen.getByTestId('wizard-row-g');
    expect(within(rowG).getAllByText('CR-1').length).toBeGreaterThan(0);
    expect(within(rowG).getByText('Code 1 of 2')).toBeInTheDocument();
    expect(within(screen.getByTestId('wizard-row-h')).getByText('Code 2 of 2')).toBeInTheDocument();
    expect(within(screen.getByTestId('wizard-row-a')).queryByText(/^Code \d+ of \d+$/)).toBeNull();
  });
});
