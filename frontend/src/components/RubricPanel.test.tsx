import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { RubricPanel } from './RubricPanel';
import { ToastProvider } from './ToastProvider';
import * as kbApi from '../api/kb';

vi.mock('../api/kb');

const category = (overrides: Record<string, unknown> = {}) => ({
  name: 'Testable', passCondition: 'Can be verified', basePassCondition: 'Can be verified', guidance: null, pinned: false, origin: 'kb', sources: ['A.pptx'], mergedFrom: ['Testable'], ...overrides,
});
const rubric = (overrides: Record<string, unknown> = {}) => ({
  version: 'v1', source: 'kb', builtAt: '2026-10-21T10:00:00+00:00',
  categories: [category(), category({ name: 'Unambiguity', passCondition: 'One reading only', mergedFrom: ['Unambiguity', 'Clear and unambiguous'] }), category({ name: 'Essential', passCondition: 'Pinned text', basePassCondition: 'Needed', pinned: true })],
  removed: [], ...overrides,
});

function renderPanel() {
  return render(
    <ToastProvider>
      <RubricPanel />
    </ToastProvider>,
  );
}

describe('RubricPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(kbApi.getRubric).mockResolvedValue(rubric() as never);
    vi.mocked(kbApi.putRubric).mockImplementation(async (input) => rubric({ categories: input.pinned.map((p) => category({ name: p.name, passCondition: p.passCondition, pinned: true })) }) as never);
  });

  it('shows every category with its pass condition, says where the rubric comes from, and marks what is pinned', async () => {
    renderPanel();
    expect(await screen.findByText(/from your knowledge base/i)).toBeInTheDocument();
    expect(screen.getByLabelText('Pass condition of Testable')).toHaveValue('Can be verified');
    expect(screen.getByLabelText('Pass condition of Unambiguity')).toHaveValue('One reading only');
    expect(screen.getByText(/also written as: Unambiguity, Clear and unambiguous/i)).toBeInTheDocument();
    expect(screen.getByLabelText('Pin Essential')).toBeChecked();
    expect(screen.getByLabelText('Pin Testable')).not.toBeChecked();
  });

  it('says it is the built-in rubric when there is no knowledge base, and what to do about it', async () => {
    vi.mocked(kbApi.getRubric).mockResolvedValue(rubric({ source: 'default', builtAt: null, categories: [category({ origin: 'default' })] }) as never);
    renderPanel();
    expect(await screen.findByText(/built-in rubric/i)).toBeInTheDocument();
    expect(screen.getByText(/add documents to your knowledge base/i)).toBeInTheDocument();
  });

  it('nothing is saved until something changed', async () => {
    renderPanel();
    await screen.findByText(/from your knowledge base/i);
    expect(screen.getByRole('button', { name: /save rubric/i })).toBeDisabled();
  });

  it('editing a pass condition pins the category, and saving sends every pin and removal', async () => {
    renderPanel();
    const field = await screen.findByLabelText('Pass condition of Testable');
    const user = userEvent.setup();
    await user.clear(field);
    await user.type(field, 'Has a measurable acceptance criterion');
    expect(screen.getByLabelText('Pin Testable')).toBeChecked(); // editing pins it
    await user.click(screen.getByRole('button', { name: /save rubric/i }));
    await waitFor(() => expect(kbApi.putRubric).toHaveBeenCalledTimes(1));
    expect(kbApi.putRubric).toHaveBeenCalledWith({
      pinned: [
        { name: 'Testable', passCondition: 'Has a measurable acceptance criterion' },
        { name: 'Essential', passCondition: 'Pinned text' },
      ],
      removed: [],
    });
  });

  it('unpinning a category hands it back to the derived rubric (it is not sent as a pin)', async () => {
    renderPanel();
    const user = userEvent.setup();
    await user.click(await screen.findByLabelText('Pin Essential'));
    expect(screen.getByLabelText('Pass condition of Essential')).toHaveValue('Needed'); // the derived text is back on screen at once
    await user.click(screen.getByRole('button', { name: /save rubric/i }));
    await waitFor(() => expect(kbApi.putRubric).toHaveBeenCalledWith({ pinned: [], removed: [] }));
  });

  it('after unpinning, editing the text again pins it again (it is the users decision each time)', async () => {
    renderPanel();
    const user = userEvent.setup();
    await user.click(await screen.findByLabelText('Pin Essential'));
    await user.type(screen.getByLabelText('Pass condition of Essential'), ' more');
    expect(screen.getByLabelText('Pin Essential')).toBeChecked();
  });

  it('removing a category lists it as removed (with a way back) and saving sends the removal', async () => {
    renderPanel();
    const user = userEvent.setup();
    await user.click(await screen.findByLabelText('Remove Unambiguity'));
    expect(screen.queryByLabelText('Pass condition of Unambiguity')).not.toBeInTheDocument();
    expect(screen.getByText(/removed:/i)).toHaveTextContent('Unambiguity');
    await user.click(screen.getByRole('button', { name: /save rubric/i }));
    await waitFor(() => expect(kbApi.putRubric).toHaveBeenCalledWith({ pinned: [{ name: 'Essential', passCondition: 'Pinned text' }], removed: ['Unambiguity'] }));
  });

  it('restoring a removed category brings it back and leaves nothing to save', async () => {
    renderPanel();
    const user = userEvent.setup();
    await user.click(await screen.findByLabelText('Remove Unambiguity'));
    await user.click(screen.getByRole('button', { name: /restore unambiguity/i }));
    expect(screen.getByLabelText('Pass condition of Unambiguity')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /save rubric/i })).toBeDisabled();
  });

  it('adds a category of the users own, only when it has a name and a pass condition', async () => {
    renderPanel();
    const user = userEvent.setup();
    await screen.findByText(/from your knowledge base/i);
    const add = screen.getByRole('button', { name: /add category/i });
    expect(add).toBeDisabled();
    await user.type(screen.getByLabelText('New category name'), 'Safety-relevant');
    expect(add).toBeDisabled();
    await user.type(screen.getByLabelText('New category pass condition'), 'Names the hazard it mitigates');
    await user.click(add);
    expect(screen.getByLabelText('Pass condition of Safety-relevant')).toHaveValue('Names the hazard it mitigates');
    expect(screen.getByText('Your own')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /save rubric/i }));
    await waitFor(() =>
      expect(kbApi.putRubric).toHaveBeenCalledWith({
        pinned: [{ name: 'Essential', passCondition: 'Pinned text' }, { name: 'Safety-relevant', passCondition: 'Names the hazard it mitigates' }],
        removed: [],
      }),
    );
  });

  it('refuses a new category whose name the rubric already has', async () => {
    renderPanel();
    const user = userEvent.setup();
    await screen.findByText(/from your knowledge base/i);
    await user.type(screen.getByLabelText('New category name'), ' testable ');
    await user.type(screen.getByLabelText('New category pass condition'), 'x');
    expect(screen.getByRole('button', { name: /add category/i })).toBeDisabled();
    expect(screen.getByText(/already in the rubric/i)).toBeInTheDocument();
  });

  it('refuses a new category named like a wording already merged into a category (it would take that category over)', async () => {
    renderPanel();
    const user = userEvent.setup();
    await screen.findByText(/from your knowledge base/i);
    await user.type(screen.getByLabelText('New category name'), 'Clear and unambiguous');
    await user.type(screen.getByLabelText('New category pass condition'), 'x');
    expect(screen.getByRole('button', { name: /add category/i })).toBeDisabled();
    expect(screen.getByText(/already in the rubric/i)).toBeInTheDocument();
  });

  it('reset asks first and then sends empty lists', async () => {
    renderPanel();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /reset to the derived rubric/i }));
    expect(kbApi.putRubric).not.toHaveBeenCalled();
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: /^reset$/i }));
    await waitFor(() => expect(kbApi.putRubric).toHaveBeenCalledWith({ pinned: [], removed: [] }));
  });

  it('keeps the draft and says why when saving is refused', async () => {
    vi.mocked(kbApi.putRubric).mockRejectedValue(Object.assign(new Error('refused'), { isAxiosError: true, response: { status: 400, data: { message: 'category \'X\' is listed twice' } } }));
    renderPanel();
    const user = userEvent.setup();
    const field = await screen.findByLabelText('Pass condition of Testable');
    await user.type(field, ' more');
    await user.click(screen.getByRole('button', { name: /save rubric/i }));
    expect(await screen.findByText(/could not save the rubric/i)).toBeInTheDocument();
    expect(screen.getByLabelText('Pass condition of Testable')).toHaveValue('Can be verified more');
  });

  it('tells the user when the rubric cannot be loaded, and can try again', async () => {
    vi.mocked(kbApi.getRubric).mockRejectedValueOnce(new Error('down'));
    renderPanel();
    expect(await screen.findByText(/could not load the rubric/i)).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole('button', { name: /try again/i }));
    expect(await screen.findByText(/from your knowledge base/i)).toBeInTheDocument();
  });
});

describe('RubricPanel beside the organisation knowledge base', () => {
  const ORG = { version: 'o1', categories: [{ name: 'Verifiable?', passCondition: 'A repeatable pass/fail method exists' }] };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('shows the organisation’s categories first, read only, and what every job is graded against', async () => {
    vi.mocked(kbApi.getRubric).mockResolvedValue(rubric({ organisation: ORG, conflicts: [] }) as never);
    renderPanel();
    const section = (await screen.findByRole('heading', { name: "From your organisation's knowledge base" })).closest('section')!;
    expect(within(section).getByText('Read only')).toBeInTheDocument();
    expect(within(section).getByText('Every job is graded against these. Only an administrator can change them.')).toBeInTheDocument();
    expect(within(section).getByText('Verifiable?')).toBeInTheDocument();
    expect(within(section).getByText('A repeatable pass/fail method exists')).toBeInTheDocument();
    expect(within(section).queryByRole('textbox')).toBeNull();
    expect(within(section).queryByRole('checkbox')).toBeNull();
    expect(screen.getByRole('heading', { name: 'Your own categories' })).toBeInTheDocument();
    expect(screen.getByLabelText('Pass condition of Testable')).toBeInTheDocument();
  });

  it('compares each difference, yours beside the organisation’s that is used, and marks an overridden category of the user’s', async () => {
    vi.mocked(kbApi.getRubric).mockResolvedValue(
      rubric({
        organisation: ORG,
        conflicts: [
          { kind: 'category', name: 'Testable', personal: 'Can be verified', organisation: 'A repeatable pass/fail method exists' },
          { kind: 'document', name: 'Std.pdf', personal: 'your copy', organisation: "the organisation's copy" },
          { kind: 'removed', name: 'Short', personal: null, organisation: 'Under 40 words' },
        ],
      }) as never,
    );
    renderPanel();
    const table = await screen.findByRole('table');
    expect(within(table).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['What', 'Yours', "Organisation's (used)"]);
    const rows = within(table).getAllByRole('row').slice(1).map((row) => [...row.querySelectorAll('th, td')].map((c) => c.textContent));
    expect(rows).toEqual([
      ['Category “Testable”', 'Can be verified', 'A repeatable pass/fail method exists'],
      ['File “Std.pdf”', 'Your copy, not used', "The organisation's copy"],
      ['Your removal of “Short”', 'Removed', 'Under 40 words'],
    ]);
    const testable = screen.getByLabelText('Pass condition of Testable').closest('li')!;
    expect(within(testable).getByText("Overridden by the organisation's: not used in jobs.")).toBeInTheDocument();
    const unambiguity = screen.getByLabelText('Pass condition of Unambiguity').closest('li')!;
    expect(within(unambiguity).queryByText(/Overridden/)).toBeNull();
  });

  it('says the user has no categories of their own when the organisation’s are all there is', async () => {
    vi.mocked(kbApi.getRubric).mockResolvedValue(rubric({ categories: [], organisation: ORG, conflicts: [] }) as never);
    renderPanel();
    expect(await screen.findByText('You have no categories of your own. Add one below, or add documents to your knowledge base.')).toBeInTheDocument();
  });

  it('without the organisation knowledge base shows the user’s rubric exactly as before', async () => {
    vi.mocked(kbApi.getRubric).mockResolvedValue(rubric() as never);
    renderPanel();
    await screen.findByLabelText('Pass condition of Testable');
    expect(screen.queryByRole('heading', { name: "From your organisation's knowledge base" })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Your own categories' })).toBeNull();
    expect(screen.queryByRole('table')).toBeNull();
  });
});

describe('RubricPanel order beside the organisation knowledge base', () => {
  it('puts the differences first, where "Review differences" lands, then the organisation’s categories, then the user’s own', async () => {
    vi.mocked(kbApi.getRubric).mockResolvedValue(
      rubric({
        organisation: { version: 'o1', categories: [{ name: 'Verifiable?', passCondition: 'x' }] },
        conflicts: [{ kind: 'obligation_form', name: 'must', personal: 'must', organisation: 'shall' }],
      }) as never,
    );
    renderPanel();
    await screen.findByRole('table');
    expect(screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent)).toEqual([
      'Where yours differs',
      "From your organisation's knowledge base",
      'Your own categories',
    ]);
    expect(screen.queryByText(/Your own categories:/)).toBeNull();
  });
});
