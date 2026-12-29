import { describe, expect, it, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { ReviewWizardDialog } from './ReviewWizardDialog';
import { applyReviewDecision, setWarningsAcknowledged } from '../../api/jobs';
import { buildWizardModel, type WizardModel, type WizardStep, type WizardStepId } from '../../utils/reviewWizard';
import { buildKindGroups } from '../../utils/warningKinds';
import type { WarningKindGroup } from '../../utils/warningKinds';

vi.mock('../../api/jobs', () => ({ applyReviewDecision: vi.fn(), setWarningsAcknowledged: vi.fn() }));
vi.mock('../../utils/reviewWizard', async (original) => ({ ...(await original<object>()), buildWizardModel: vi.fn() }));

// The steps are stubbed: each shows the props the dialog bound for it, and a button that makes a decision.
type StubProps = { step: WizardStep; busy: boolean; decide: (r: unknown) => Promise<boolean>; unacknowledge?: (raws: string[]) => Promise<boolean>; kindGroup?: { kind: string } };
function stub(name: string) {
  return (props: StubProps) => (
    <div data-testid={`step-${name}`} data-step={props.step.id} data-busy={String(props.busy)} data-kind={props.kindGroup?.kind ?? ''}>
      <button type="button" onClick={() => void props.decide({ decision: 'reviewed', localIds: ['a'] })}>
        Decide in {props.step.id}
      </button>
      {props.unacknowledge && (
        <button type="button" onClick={() => void props.unacknowledge!(['raw-1'])}>
          Unacknowledge in {props.step.id}
        </button>
      )}
    </div>
  );
}
vi.mock('./steps/SkipsStep', () => ({ SkipsStep: stub('skips') }));
vi.mock('./steps/ItemDecisionStep', () => ({ ItemDecisionStep: stub('item') }));
vi.mock('./steps/CustomerLinkStep', () => ({ CustomerLinkStep: stub('links') }));
vi.mock('./steps/AssetsStep', () => ({ AssetsStep: stub('assets') }));
vi.mock('./steps/FinalReviewStep', () => ({ FinalReviewStep: stub('final') }));

function step(id: WizardStepId, phase: 1 | 2 | 3, title: string, open: number, decided: number, kind?: string): WizardStep {
  const rows = [
    ...Array.from({ length: open }, (_, i) => ({ id: `${id}-o${i}`, target: 'item' as const, status: 'open' as const })),
    ...Array.from({ length: decided }, (_, i) => ({ id: `${id}-d${i}`, target: 'item' as const, status: 'here' as const })),
  ];
  return { id, phase, title, kind, rows, total: open + decided, open, decided };
}

function model(steps: WizardStep[]): WizardModel {
  const phases = ([1, 2, 3] as const).map((id) => {
    const own = steps.filter((s) => s.phase === id);
    const total = own.reduce((n, s) => n + s.total, 0);
    const decided = own.reduce((n, s) => n + s.decided, 0);
    return { id, name: ['Fixes', 'Warnings', 'Final review'][id - 1], steps: own, total, decided, open: total - decided };
  });
  const total = steps.reduce((n, s) => n + s.total, 0);
  const decided = steps.reduce((n, s) => n + s.decided, 0);
  return { phases, steps, overall: { decided, total, pct: total ? Math.round((decided / total) * 100) : 0 } };
}

const FIXES_OPEN = [
  step('skips', 1, 'Already in Azure DevOps', 2, 1),
  step('imported', 1, 'Imported before, not matched', 0, 3),
  step('warn:near_duplicate', 2, 'Same as an existing item, but another Customer ID or section', 1, 0, 'near_duplicate'),
  step('final', 3, 'Final items review', 4, 0),
];
const FIXES_DONE = [step('skips', 1, 'Already in Azure DevOps', 0, 3), ...FIXES_OPEN.slice(1)];

const kindGroups = [{ kind: 'near_duplicate', group: 'review', nodeIds: [], records: [], meta: { title: 'Same', means: 'Both are kept.' } }] as unknown as WarningKindGroup[];

function setup(steps: WizardStep[], extra: Partial<Parameters<typeof ReviewWizardDialog>[0]> = {}) {
  vi.mocked(buildWizardModel).mockReturnValue(model(steps));
  const onOpenChange = vi.fn();
  const onCloseAndWrite = vi.fn();
  const view = render(
    <ReviewWizardDialog
      open
      onOpenChange={onOpenChange}
      jobId="job-1"
      fileName="Coffee Machine SRS.docx"
      diff={[]}
      setDiff={vi.fn()}
      warnings={[]}
      setWarnings={vi.fn()}
      kindGroups={kindGroups}
      reviewedIds={new Set()}
      leftOutIds={new Set()}
      assetSuggestions={{}}
      areaPath="Proj\\Area"
      recordApprovalMethod={vi.fn()}
      onOpenDetails={vi.fn()}
      onCloseAndWrite={onCloseAndWrite}
      {...extra}
    />,
  );
  return { onOpenChange, onCloseAndWrite, view };
}

const shownStep = () => screen.getByTestId(/^step-/).getAttribute('data-step');

describe('ReviewWizardDialog', () => {
  beforeEach(() => {
    vi.mocked(applyReviewDecision).mockReset();
  });

  it('shows the file name and an overall ring whose name carries the % and the counts', () => {
    setup(FIXES_OPEN);
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText('Coffee Machine SRS.docx')).toBeInTheDocument();
    expect(within(dialog).getByText('4 of 11 decided')).toBeInTheDocument();
    expect(within(dialog).getByText('across all three phases')).toBeInTheDocument();
    expect(within(dialog).getByRole('img', { name: '36% · 4 of 11 decisions made, across all three phases' })).toBeInTheDocument();
  });

  it('opens at the given step, else at the first open step of the given phase, else at the first open step', () => {
    const first = setup(FIXES_OPEN, { initialStepId: 'final' });
    expect(shownStep()).toBe('final');
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    first.view.unmount();
    const second = setup(FIXES_OPEN, { initialPhase: 2 });
    expect(shownStep()).toBe('warn:near_duplicate');
    second.view.unmount();
    setup(FIXES_DONE);
    expect(shownStep()).toBe('warn:near_duplicate');
  });

  it('a rail click switches the step, and the step header names its phase and place', () => {
    setup(FIXES_OPEN);
    expect(screen.getByText('Fixes · Step 1 of 2')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Same as an existing item/ }));
    expect(shownStep()).toBe('warn:near_duplicate');
    expect(screen.getByText('Warnings · Step 1 of 1')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Same as an existing item, but another Customer ID or section' })).toBeInTheDocument();
    // A warning step reads what it means from its kind, and gets its kind group.
    expect(screen.getByText('Both are kept.')).toBeInTheDocument();
    expect(screen.getByTestId('step-item')).toHaveAttribute('data-kind', 'near_duplicate');
  });

  it('sends each step to its own component', () => {
    setup([step('customerLinks', 1, 'Choose the customer requirement to link', 1, 0), step('figures', 1, 'Figures and tables to place', 1, 0), ...FIXES_OPEN]);
    expect(screen.getByTestId('step-links')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Figures and tables/ }));
    expect(screen.getByTestId('step-assets')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Already in/ }));
    expect(screen.getByTestId('step-skips')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Imported before/ }));
    expect(screen.getByTestId('step-item')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /All items, riskiest first/ }));
    expect(screen.getByTestId('step-final')).toBeInTheDocument();
  });

  it('shows the notes under "For your information", outside the steps', () => {
    const notes = buildKindGroups([
      { kind: 'columns_not_imported', severity: 'auto_fixed', nodeIds: [], detail: {}, raw: 'Two columns were not read.' },
    ]);
    setup(FIXES_OPEN, { kindGroups: notes });
    fireEvent.click(screen.getByRole('button', { name: /For your information/ }));
    expect(screen.getByRole('heading', { level: 2, name: 'For your information' })).toBeInTheDocument();
    expect(screen.getByText('Two columns were not read.')).toBeInTheDocument();
    expect(screen.queryByTestId(/^step-/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Already in/ }));
    expect(screen.getByTestId('step-skips')).toBeInTheDocument();
  });

  it('a decision is sent once with its step, busy shows only in that step, and a refusal shows in that step only', async () => {
    let refuse!: (error: unknown) => void;
    vi.mocked(applyReviewDecision).mockReturnValue(new Promise((_, reject) => (refuse = reject)));
    setup(FIXES_OPEN);
    fireEvent.click(screen.getByRole('button', { name: 'Decide in skips' }));
    expect(applyReviewDecision).toHaveBeenCalledTimes(1);
    expect(applyReviewDecision).toHaveBeenCalledWith('job-1', { decision: 'reviewed', localIds: ['a'], expectedCount: 1 });
    expect(screen.getByTestId('step-skips')).toHaveAttribute('data-busy', 'true');
    fireEvent.click(screen.getByRole('button', { name: /Same as an existing item/ }));
    expect(screen.getByTestId('step-item')).toHaveAttribute('data-busy', 'false');
    fireEvent.click(screen.getByRole('button', { name: /Already in/ }));
    await act(async () => refuse(new Error('boom')));
    expect(screen.getByRole('alert')).toHaveTextContent('The decision was not saved. Nothing changed. Try again.');
    fireEvent.click(screen.getByRole('button', { name: /Same as an existing item/ }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('taking back an acknowledgement in a warning step names that step\'s kind', async () => {
    vi.mocked(setWarningsAcknowledged).mockResolvedValue({ warnings: [] } as never);
    setup(FIXES_OPEN, { initialStepId: 'warn:near_duplicate' });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Unacknowledge in warn:near_duplicate' })));
    expect(setWarningsAcknowledged).toHaveBeenCalledWith('job-1', { kind: 'near_duplicate', raws: ['raw-1'], acknowledged: false });
  });

  it('a step with nothing open says it is done, and Next goes to the next step with something open', () => {
    setup(FIXES_OPEN, { initialStepId: 'imported' });
    const done = screen.getByRole('status');
    expect(done).toHaveTextContent('Step done: Imported before, not matched. All 3 decided.');
    fireEvent.click(within(done).getByRole('button', { name: 'Next: Same as an existing item, but another Customer ID or section' }));
    expect(shownStep()).toBe('warn:near_duplicate');
  });

  it('says every step is decided when nothing is open anywhere', () => {
    setup([step('skips', 1, 'Already in Azure DevOps', 0, 2), step('final', 3, 'Final items review', 0, 1)]);
    expect(screen.getByRole('status')).toHaveTextContent('Every step is decided.');
    expect(within(screen.getByRole('status')).queryByRole('button')).not.toBeInTheDocument();
  });

  it('offers Close and write only once every Fixes step is done', () => {
    const first = setup(FIXES_OPEN);
    expect(screen.queryByRole('button', { name: 'Close and write' })).not.toBeInTheDocument();
    expect(screen.getByText('Write opens when every Fixes step is done.')).toBeInTheDocument();
    first.view.unmount();
    const { onCloseAndWrite } = setup(FIXES_DONE);
    expect(screen.getByText('Fixes done. Warnings and the final review are recommended.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Close and write' }));
    expect(onCloseAndWrite).toHaveBeenCalledTimes(1);
  });

  it('Back to the page closes the dialog', () => {
    const { onOpenChange } = setup(FIXES_OPEN);
    fireEvent.click(screen.getByRole('button', { name: 'Back to the page' }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});
