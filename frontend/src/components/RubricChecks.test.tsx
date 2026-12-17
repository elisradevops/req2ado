import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { RubricPanel } from './RubricPanel';
import { ToastProvider } from './ToastProvider';
import * as kbApi from '../api/kb';

vi.mock('../api/kb');

const traceable = (overrides: Record<string, unknown> = {}) => ({
  name: 'Traceable',
  passCondition: 'Derived from a system requirement',
  basePassCondition: 'Derived from a system requirement',
  guidance: null,
  pinned: false,
  origin: 'kb',
  sources: ['Guide.pptx'],
  mergedFrom: ['Traceable'],
  goodExamples: ['The FCU shall log faults (derived from SYS-12)'],
  badExamples: ['The FCU shall log faults'],
  checks: [
    { kind: 'judgment', question: 'Does it refer to where it comes from (a source or parent requirement)?' },
    { kind: 'judgment', question: 'Does it name its parent system requirement?' },
  ],
  checksDrafted: true,
  checksPinned: false,
  baseChecks: [{ kind: 'judgment', question: 'Does it refer to where it comes from (a source or parent requirement)?' }],
  ...overrides,
});
const rubric = (categories = [traceable()]) => ({
  version: 'v1',
  source: 'kb',
  builtAt: null,
  categories,
  removed: [],
});

function renderPanel() {
  return render(
    <ToastProvider>
      <RubricPanel />
    </ToastProvider>,
  );
}

describe('RubricPanel: how each category is judged', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(kbApi.getRubric).mockResolvedValue(rubric() as never);
    vi.mocked(kbApi.putRubric).mockResolvedValue(rubric() as never);
  });

  it('lists the checks with what kind each is and the examples', async () => {
    renderPanel();
    const list = await screen.findByRole('list', { name: 'Checks of Traceable' });
    expect(list).toHaveTextContent('Yes/no question');
    expect(screen.getByLabelText('Check 1 of Traceable')).toHaveValue('Does it refer to where it comes from (a source or parent requirement)?');
    expect(screen.getByLabelText('Check 2 of Traceable')).toHaveValue('Does it name its parent system requirement?');
    await userEvent.setup().click(screen.getByRole('button', { name: /examples from your documents/i }));
    expect(screen.getByText('The FCU shall log faults (derived from SYS-12)')).toBeInTheDocument();
  });

  it('says a category with no drafted checks is judged by its pass condition', async () => {
    vi.mocked(kbApi.getRubric).mockResolvedValue(
      rubric([traceable({ checksDrafted: false, checks: [{ kind: 'judgment', question: 'Derived from a system requirement' }] })]) as never,
    );
    renderPanel();
    expect(await screen.findByText(/no checks were drafted/i)).toBeInTheDocument();
  });

  it('editing a question pins the category and sends its checks', async () => {
    renderPanel();
    const user = userEvent.setup();
    const question = await screen.findByLabelText('Check 2 of Traceable');
    await user.clear(question);
    await user.type(question, 'Does it name its source?');
    expect(screen.getByLabelText('Pin Traceable')).toBeChecked();
    await user.click(screen.getByRole('button', { name: /save rubric/i }));

    const sent = vi.mocked(kbApi.putRubric).mock.calls[0][0];
    expect(sent.pinned).toEqual([
      {
        name: 'Traceable',
        passCondition: 'Derived from a system requirement',
        checks: [traceable().checks[0], { kind: 'judgment', question: 'Does it name its source?' }],
      },
    ]);
  });

  it('an empty question cannot be saved, and says why', async () => {
    renderPanel();
    const user = userEvent.setup();
    await user.clear(await screen.findByLabelText('Check 2 of Traceable'));
    expect(screen.getByText(/write the question, or remove the check/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /save rubric/i })).toBeDisabled();
    await user.type(screen.getByLabelText('Check 2 of Traceable'), 'Ok?');
    expect(screen.getByRole('button', { name: /save rubric/i })).toBeEnabled();
  });

  it('removing a check pins it; the last check cannot be removed', async () => {
    renderPanel();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Remove check 2 of Traceable' }));
    expect(screen.getByRole('button', { name: 'Remove check 1 of Traceable' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: /save rubric/i }));
    expect(vi.mocked(kbApi.putRubric).mock.calls[0][0].pinned[0].checks).toEqual([traceable().checks[0]]);
  });

  it('unpinning hands back the derived checks and sends no checks', async () => {
    vi.mocked(kbApi.getRubric).mockResolvedValue(
      rubric([
        traceable({ pinned: true, checksPinned: true, checks: [{ kind: 'judgment', question: 'Mine?' }] }),
      ]) as never,
    );
    renderPanel();
    const user = userEvent.setup();
    await user.click(await screen.findByLabelText('Pin Traceable'));
    expect(screen.getByLabelText('Check 1 of Traceable')).toHaveValue('Does it refer to where it comes from (a source or parent requirement)?'); // the derived one
    await user.click(screen.getByRole('button', { name: /save rubric/i }));
    expect(vi.mocked(kbApi.putRubric).mock.calls[0][0].pinned).toEqual([]);
  });

  it('adds only yes/no questions the model answers: no reviewer and no check made by code (owner rule, 2026-12-16)', async () => {
    renderPanel();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Add a check to Traceable' }));
    expect(screen.getByLabelText('Check 3 of Traceable')).toHaveValue('');
    expect(screen.queryByText(/reviewer/i)).toBeNull();
    expect(screen.queryByText(/checked by req2ado/i)).toBeNull();
  });

  it('a pinned category keeps its own checks when something else is saved', async () => {
    vi.mocked(kbApi.getRubric).mockResolvedValue(
      rubric([traceable({ pinned: true, checksPinned: true, checks: [{ kind: 'judgment', question: 'Mine?' }] })]) as never,
    );
    renderPanel();
    const user = userEvent.setup();
    const condition = await screen.findByLabelText('Pass condition of Traceable');
    await user.type(condition, '.');
    await user.click(screen.getByRole('button', { name: /save rubric/i }));
    expect(vi.mocked(kbApi.putRubric).mock.calls[0][0].pinned[0].checks).toEqual([{ kind: 'judgment', question: 'Mine?' }]);
  });
});

describe('RubricPanel: the organisation’s categories', () => {
  it('shows how each organisation category is judged, read only', async () => {
    vi.mocked(kbApi.getRubric).mockResolvedValue({
      ...rubric([]),
      organisation: {
        version: 'o1',
        categories: [
          { name: 'Traceable?', passCondition: 'Source links are identified.', checks: [{ kind: 'judgment', question: 'Does it refer to where it comes from?' }] },
        ],
      },
    } as never);
    renderPanel();
    const list = await screen.findByRole('list', { name: 'Checks of Traceable?' });
    expect(list).toHaveTextContent('Yes/no question');
    expect(list).toHaveTextContent('Does it refer to where it comes from?');
    expect(screen.getByText('How it is judged')).toBeInTheDocument();
    expect(screen.queryByLabelText('Check 1 of Traceable?')).not.toBeInTheDocument();
  });

  it('says an organisation category without drafted checks is judged by its pass condition, without repeating it', async () => {
    vi.mocked(kbApi.getRubric).mockResolvedValue({
      ...rubric([]),
      organisation: {
        version: 'o1',
        categories: [{ name: 'Feasible?', passCondition: 'Engineering analysis shows it.', checksDrafted: false, checks: [{ kind: 'judgment', question: 'Engineering analysis shows it.' }] }],
      },
    } as never);
    renderPanel();
    expect(await screen.findByText(/by its pass condition, as one yes\/no question/i)).toBeInTheDocument();
    expect(screen.getAllByText('Engineering analysis shows it.')).toHaveLength(1);
  });
});
