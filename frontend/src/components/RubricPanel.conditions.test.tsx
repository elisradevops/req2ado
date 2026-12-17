import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { RubricPanel } from './RubricPanel';
import { ToastProvider } from './ToastProvider';
import * as kbApi from '../api/kb';

vi.mock('../api/kb');

// The KB page's conditions list (plan step 5, approved mockup KbConditions.dc.html): what the knowledge base states each category requires,
// the sentences and documents stating it, the check that tests each, and the profile's outdated notice, contradictions and not-graded list.

const condition = (id: string, text: string, quotes: [string, string][], overrides: Record<string, unknown> = {}) => ({
  id,
  text,
  origin: 'kb',
  quotes: quotes.map(([quote, source]) => ({ quote, source })),
  checked: true,
  ...overrides,
});

const traceable = (overrides: Record<string, unknown> = {}) => ({
  name: 'Traceable?',
  passCondition: 'Source links are identified.',
  basePassCondition: 'Source links are identified.',
  guidance: null,
  pinned: false,
  origin: 'kb',
  sources: ['Traceability.pptx', 'Style guide.docx', 'Testing.pptx'],
  mergedFrom: ['Traceable?'],
  conditions: [
    condition('c1', 'Each requirement refers to its source requirement.', [['Every requirement shall reference the system requirement it derives from.', 'Traceability.pptx']]),
    condition('c2', 'Each requirement has its own identifier.', [
      ['Requirements are numbered uniquely.', 'Style guide.docx'],
      ['Give each requirement an ID.', 'Traceability.pptx'],
    ], { origin: 'rule' }),
    condition('c3', 'Each requirement is linked to the Test Case that verifies it.', [['Link every requirement to its test.', 'Testing.pptx']]),
    condition('c4', 'The source reference sits on its own trace line.', [['Write the trace reference on a separate line.', 'Style guide.docx']]),
  ],
  checks: [
    { kind: 'judgment', question: 'Does it refer to where it comes from?', conditionId: 'c1' },
    { kind: 'judgment', question: 'Does it have its own identifier?', conditionId: 'c2' },
    { kind: 'judgment', question: 'Is it linked to the Test Case that verifies it?', conditionId: 'c3' },
    { kind: 'judgment', question: 'Is the source reference on its own line?', conditionId: 'c4' },
  ],
  checksDrafted: true,
  checksPinned: false,
  baseChecks: null,
  ...overrides,
});

const rubric = (categories: unknown[] = [traceable()], extra: Record<string, unknown> = {}) => ({
  version: 'v1',
  source: 'kb',
  builtAt: '2026-12-16T08:00:00Z',
  categories,
  removed: [],
  checkCatalog: [],
  ...extra,
});

const profile = (overrides: Record<string, unknown> = {}) => ({
  state: 'ready',
  builtAt: '2026-12-16T08:00:00Z',
  version: 'p1',
  builtWith: 'model',
  docsInKb: 4,
  docsContributing: 4,
  truncated: false,
  docs: [],
  conflicts: [],
  outdated: false,
  ungraded: [],
  ...overrides,
});

function renderPanel() {
  return render(
    <ToastProvider>
      <RubricPanel />
    </ToastProvider>,
  );
}

describe('RubricPanel: the conditions each category is graded by', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(kbApi.getKbScope).mockReturnValue('own');
    vi.mocked(kbApi.getRubric).mockResolvedValue(rubric() as never);
    vi.mocked(kbApi.getKbProfile).mockResolvedValue(profile() as never);
    vi.mocked(kbApi.rebuildProfile).mockResolvedValue({ requestedAt: '2026-12-16T09:00:00Z' });
  });

  it('lists each condition with the sentences and documents stating it, and nothing repeated on every row', async () => {
    renderPanel();
    const list = await screen.findByRole('list', { name: 'Conditions of Traceable?' });
    const items = within(list).getAllByRole('listitem');
    expect(items).toHaveLength(4);
    expect(items[0]).toHaveTextContent('Each requirement refers to its source requirement.');
    expect(items[0]).toHaveTextContent('“Every requirement shall reference the system requirement it derives from.” — Traceability.pptx');
    // Two documents state the same condition: both are shown.
    expect(items[1]).toHaveTextContent('“Requirements are numbered uniquely.” — Style guide.docx');
    expect(items[1]).toHaveTextContent('“Give each requirement an ID.” — Traceability.pptx');
    // Every condition is judged the same way (owner rule, 2026-12-16), so the rows do not repeat it (owner, 2026-12-16: "too cluttered"):
    // no method pill and no question on each row; the dialog says it once.
    for (const item of items) {
      expect(item).not.toHaveTextContent(/judged by the model|a “yes” quotes|tested by code|reviewer|azure devops|pending/i);
    }
    expect(screen.getByText(/4 conditions · from Traceability\.pptx, Style guide\.docx, Testing\.pptx/)).toBeInTheDocument();
  });

  it('marks a condition that comes from an organisation rule', async () => {
    renderPanel();
    const list = await screen.findByRole('list', { name: 'Conditions of Traceable?' });
    const items = within(list).getAllByRole('listitem');
    expect(within(items[1]).getByText('Organisation rule')).toBeInTheDocument();
    expect(within(items[0]).queryByText('Organisation rule')).not.toBeInTheDocument();
  });

  it('says a category holds at most 10 checks and names each condition listed but not checked', async () => {
    const many = Array.from({ length: 11 }, (_, i) =>
      condition(`u${i + 1}`, `Unambiguous condition ${i + 1}.`, [[`Sentence ${i + 1}.`, 'Style guide.docx']], { checked: i < 10 }),
    );
    vi.mocked(kbApi.getRubric).mockResolvedValue(
      rubric([traceable({ name: 'Unambiguous?', mergedFrom: ['Unambiguous?'], conditions: many, checks: many.slice(0, 10).map((c) => ({ kind: 'judgment', question: c.text, conditionId: c.id })) })]) as never,
    );
    renderPanel();
    expect(await screen.findByText(/11 conditions · 10 checked/)).toBeInTheDocument();
    const notice = screen.getByText(/a category holds at most 10 checks/i);
    expect(notice).toHaveTextContent('Condition 11 is listed but not checked');
    expect(notice).toHaveTextContent('Unambiguous condition 11.');
    // A long list is folded; Show all opens it.
    const list = screen.getByRole('list', { name: 'Conditions of Unambiguous?' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(5);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Show all 11 conditions' }));
    expect(within(list).getAllByRole('listitem')).toHaveLength(11);
    expect(within(list).getAllByRole('listitem')[10]).toHaveTextContent('Not checked');
  });

  it('shows the organisation’s categories with their conditions, read only', async () => {
    vi.mocked(kbApi.getRubric).mockResolvedValue(
      rubric([], { organisation: { version: 'o1', categories: [{ name: 'Traceable?', passCondition: 'Source links are identified.', conditions: traceable().conditions, checks: traceable().checks, checksDrafted: true }] } }) as never,
    );
    renderPanel();
    const list = await screen.findByRole('list', { name: 'Conditions of Traceable?' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(4);
  });

  it('has no weight field and sends no weight', async () => {
    renderPanel();
    await screen.findByRole('list', { name: 'Conditions of Traceable?' });
    expect(screen.queryByLabelText(/weight of/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/weight/i)).not.toBeInTheDocument();
    const user = userEvent.setup();
    await user.type(screen.getByLabelText('Pass condition of Traceable?'), '.');
    await user.click(screen.getByRole('button', { name: /save rubric/i }));
    expect(vi.mocked(kbApi.putRubric).mock.calls[0][0].pinned[0]).not.toHaveProperty('weight');
  });

  it('says how categories are graded: percent of conditions met, overall the plain average, no weights', async () => {
    renderPanel();
    await screen.findByRole('list', { name: 'Conditions of Traceable?' });
    expect(screen.getByText(/conditions met ÷ conditions judged/i)).toBeInTheDocument();
    expect(screen.getByText(/plain average of its graded categories/i)).toBeInTheDocument();
    expect(screen.getByText(/the AI model answers one question per condition, reading each item with its parents and children/i)).toBeInTheDocument();
  });

  it('folds the questions of a category with conditions behind Edit questions', async () => {
    renderPanel();
    await screen.findByRole('list', { name: 'Conditions of Traceable?' });
    expect(screen.queryByLabelText('Check 1 of Traceable?')).not.toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Edit questions of Traceable?' }));
    expect(screen.getByLabelText('Check 1 of Traceable?')).toHaveValue('Does it refer to where it comes from?');
  });
});

describe('RubricPanel: what the profile says about the knowledge base', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(kbApi.getKbScope).mockReturnValue('own');
    vi.mocked(kbApi.getRubric).mockResolvedValue(rubric() as never);
    vi.mocked(kbApi.getKbProfile).mockResolvedValue(profile() as never);
    vi.mocked(kbApi.rebuildProfile).mockResolvedValue({ requestedAt: '2026-12-16T09:00:00Z' });
  });

  it('says when the rubric is outdated and rebuilds it on request', async () => {
    vi.mocked(kbApi.getKbProfile).mockResolvedValue(profile({ outdated: true }) as never);
    renderPanel();
    expect(await screen.findByText(/the rubric is outdated/i)).toHaveTextContent(/jobs use the last build until you rebuild/i);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Rebuild rubric' }));
    await waitFor(() => expect(kbApi.rebuildProfile).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(/rebuilding the rubric/i)).toBeInTheDocument();
  });

  it('says nothing about being outdated when the rubric is current', async () => {
    renderPanel();
    await screen.findByRole('list', { name: 'Conditions of Traceable?' });
    expect(screen.queryByText(/outdated/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Rebuild rubric' })).not.toBeInTheDocument();
  });

  it('offers no rebuild of the organisation’s rubric to someone who is not its administrator', async () => {
    vi.mocked(kbApi.getKbScope).mockReturnValue('organisation');
    vi.mocked(kbApi.getKbScopes).mockResolvedValue({ organisationEnabled: true, isAdmin: false });
    vi.mocked(kbApi.getKbProfile).mockResolvedValue(profile({ outdated: true }) as never);
    renderPanel();
    expect(await screen.findByText(/the rubric is outdated/i)).toHaveTextContent(/an administrator can rebuild it/i);
    expect(screen.queryByRole('button', { name: 'Rebuild rubric' })).not.toBeInTheDocument();
  });

  it('lists each contradiction with every variant and the documents stating it', async () => {
    vi.mocked(kbApi.getKbProfile).mockResolvedValue(
      profile({
        conflicts: [
          { kind: 'contradiction', key: 'Singular?', variantCount: 2, variants: [
            { text: 'One requirement states one need.', sources: ['Style guide.docx'] },
            { text: 'A requirement may combine a need with its limit.', sources: ['Training.pptx'] },
          ] },
          { kind: 'glossary', key: 'FCU', variantCount: 2, variants: [] },
        ],
      }) as never,
    );
    renderPanel();
    const section = await screen.findByRole('region', { name: /contradiction for an administrator · Singular\?/i });
    expect(section).toHaveTextContent('“One requirement states one need.” — Style guide.docx');
    expect(section).toHaveTextContent('“A requirement may combine a need with its limit.” — Training.pptx');
    expect(section).toHaveTextContent(/both are graded until the documents agree/i);
    expect(screen.queryByRole('region', { name: /FCU/ })).not.toBeInTheDocument();
  });

  it('lists the sentences no category took, with why, as not graded', async () => {
    vi.mocked(kbApi.getKbProfile).mockResolvedValue(
      profile({ ungraded: [
        { quote: 'The document owner approves each baseline.', source: 'Process.docx', reason: 'about the document, not one requirement' },
        { quote: 'Prefer metric units.', source: 'Style guide.docx', reason: '' },
      ] }) as never,
    );
    renderPanel();
    const section = await screen.findByRole('region', { name: 'Not graded (2)' });
    const items = within(section).getAllByRole('listitem');
    expect(items[0]).toHaveTextContent('“The document owner approves each baseline.” — Process.docx · about the document, not one requirement');
    expect(items[1]).toHaveTextContent('“Prefer metric units.” — Style guide.docx');
    expect(section).toHaveTextContent(/never part of a grade/i);
  });

  it('states coverage as conditions graded and sentences not graded, and claims nothing about stability', async () => {
    vi.mocked(kbApi.getKbProfile).mockResolvedValue(profile({ ungraded: [{ quote: 'Prefer metric units.', source: 'Style guide.docx', reason: '' }] }) as never);
    renderPanel();
    const line = await screen.findByText(/^Coverage:/);
    expect(line).toHaveTextContent('Coverage: 4 conditions in 1 category are graded; 1 normative sentence is listed below as not graded.');
    expect(screen.queryByText(/last 3 builds|same conditions/i)).not.toBeInTheDocument();
  });

  it('still shows the rubric when the profile cannot be read', async () => {
    vi.mocked(kbApi.getKbProfile).mockRejectedValue(new Error('down'));
    renderPanel();
    expect(await screen.findByRole('list', { name: 'Conditions of Traceable?' })).toBeInTheDocument();
    expect(screen.queryByText(/^Coverage:/)).not.toBeInTheDocument();
  });
});
