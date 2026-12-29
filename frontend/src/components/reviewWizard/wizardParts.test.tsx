import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { ProgressRing, TONE_CHIP } from './wizardVisuals';
import { WizardRail } from './WizardRail';
import { DoThisNowCard } from './DoThisNowCard';
import { DecidedList } from './DecidedList';
import type { WizardModel, WizardStep } from '../../utils/reviewWizard';

function step(id: WizardStep['id'], phase: 1 | 2 | 3, title: string, total: number, open: number): WizardStep {
  return { id, phase, title, rows: [], total, open, decided: total - open };
}

function model(): WizardModel {
  const skips = step('skips', 1, 'Already in Azure DevOps', 4, 1);
  const figures = step('figures', 1, 'Figures and tables to place', 3, 0);
  const warn = step('warn:low_grounding', 2, 'Low grounding: possible fabrication', 2, 2);
  const final = step('final', 3, 'Final items review', 5, 5);
  return {
    steps: [skips, figures, warn, final],
    phases: [
      { id: 1, name: 'Fixes', steps: [skips, figures], total: 7, decided: 6, open: 1 },
      { id: 2, name: 'Warnings', steps: [warn], total: 2, decided: 0, open: 2 },
      { id: 3, name: 'Final review', steps: [final], total: 5, decided: 0, open: 5 },
    ],
    overall: { decided: 6, total: 14, pct: 43 },
  };
}

describe('ProgressRing', () => {
  it('is an image named by its percent and counts, accent below 100 and ok at 100', () => {
    const { rerender } = render(<ProgressRing pct={43} label="6 of 14 decided" />);
    const ring = screen.getByRole('img', { name: '43% · 6 of 14 decided' });
    expect(ring).toHaveTextContent('43%');
    expect(ring.querySelector('[data-arc]')).toHaveClass('stroke-accent');
    rerender(<ProgressRing pct={100} label="14 of 14 decided" />);
    expect(screen.getByRole('img').querySelector('[data-arc]')).toHaveClass('stroke-ok');
  });
  it('shows a check at 100% instead of "100%", which does not fit inside the small ring; its name still says 100%', () => {
    render(<ProgressRing size={32} pct={100} label="1 of 1 decided in this step" />);
    const ring = screen.getByRole('img', { name: '100% · 1 of 1 decided in this step' });
    expect(ring).not.toHaveTextContent('100%');
    expect(ring.querySelector('[data-done-check]')).not.toBeNull();
  });
  it('keeps the percent below 100', () => {
    render(<ProgressRing size={32} pct={99} label="99 of 100" />);
    expect(screen.getByRole('img')).toHaveTextContent('99%');
    expect(screen.getByRole('img').querySelector('[data-done-check]')).toBeNull();
  });
});

describe('TONE_CHIP', () => {
  it('uses the status triples, neutral on the recessed surface', () => {
    expect(TONE_CHIP.ok).toContain('bg-ok-soft');
    expect(TONE_CHIP.info).toContain('bg-info-soft');
    expect(TONE_CHIP.danger).toContain('bg-danger-soft');
    expect(TONE_CHIP.neutral).toContain('bg-surface-alt');
  });
});

describe('WizardRail (decision 2)', () => {
  it('shows one card per phase with its eyebrow, name and status', () => {
    render(<WizardRail model={model()} currentStepId="skips" onSelectStep={() => {}} />);
    const fixes = screen.getByRole('group', { name: 'Phase 1: Fixes' });
    expect(within(fixes).getByText('Phase 1')).toBeInTheDocument();
    expect(within(fixes).getByText('1 left')).toBeInTheDocument();
    expect(within(screen.getByRole('group', { name: 'Phase 3: Final review' })).getByText('5 to review')).toBeInTheDocument();
  });

  it('says Done for a finished phase', () => {
    const m = model();
    m.phases[0] = { ...m.phases[0], open: 0, decided: 7 };
    render(<WizardRail model={m} currentStepId="final" onSelectStep={() => {}} />);
    expect(within(screen.getByRole('group', { name: 'Phase 1: Fixes' })).getByText('Done')).toBeInTheDocument();
  });

  it('lists the steps with decided / total, marks the current one, and selects a step on click', () => {
    const onSelectStep = vi.fn();
    render(<WizardRail model={model()} currentStepId="skips" onSelectStep={onSelectStep} />);
    const current = screen.getByRole('button', { name: /Already in Azure DevOps/ });
    expect(current).toHaveAttribute('aria-current', 'step');
    expect(current).toHaveTextContent('3/4');
    expect(screen.getByRole('button', { name: /Figures and tables/ })).not.toHaveAttribute('aria-current');
    fireEvent.click(screen.getByRole('button', { name: /Low grounding/ }));
    expect(onSelectStep).toHaveBeenCalledWith('warn:low_grounding');
  });
});

describe('DoThisNowCard (decision 3; owner 2026-12-23: the list\'s quiet toolbar, the items stay the focus)', () => {
  it('shows one instruction, its hint and only the buttons given, as a quiet toolbar with no "What to do" label', () => {
    render(
      <DoThisNowCard title="Keep all 3 items as written, or exclude them" hint="To decide only some, click their rows first.">
        <button type="button">Exclude · all 3</button>
      </DoThisNowCard>,
    );
    const card = screen.getByRole('region', { name: 'Do this now' });
    expect(within(card).getByRole('heading', { level: 3, name: 'Keep all 3 items as written, or exclude them' })).toBeInTheDocument();
    const hint = within(card).getByText('To decide only some, click their rows first.');
    expect(hint).toBeVisible();
    expect(hint.className).not.toMatch(/\b(hidden|sr-only|invisible)\b/); // the test DOM has no styles: the class is what hides it in the app
    expect(within(card).getAllByRole('button')).toHaveLength(1);
    expect(card).not.toHaveTextContent(/What to do/);
    // Quiet: the list's grey toolbar surface, never the accent-tinted callout (the selected rows keep the only accent).
    expect(card).toHaveClass('bg-surface-alt');
    expect(card.className).not.toMatch(/accent/);
  });

  it('puts a step\'s count before the instruction in its heading, and its controls on their own line under it', () => {
    render(
      <DoThisNowCard eyebrow="Action 1 of 3" title="Choose where your customer requirements live" extra={<input aria-label="Area path" />}>
        <button type="button">Link</button>
      </DoThisNowCard>,
    );
    const card = screen.getByRole('region', { name: 'Do this now' });
    // The count leads the line; the heading is the instruction alone.
    expect(card.querySelector('[data-instruction]')).toHaveTextContent('Action 1 of 3 · Choose where your customer requirements live');
    expect(within(card).getByRole('heading', { level: 3, name: 'Choose where your customer requirements live' })).toBeInTheDocument();
    const controls = within(card).getByRole('group', { name: 'Options for this decision' });
    expect(within(controls).getByRole('textbox', { name: 'Area path' })).toBeVisible();
    expect(within(controls).queryByRole('button')).toBeNull();
  });
});

describe('DecidedList', () => {
  const items = [
    { id: 'a', title: 'Boiler heats in 90 s', label: 'Approve skip', tone: 'info' as const, earlier: false, onUndo: vi.fn() },
    { id: 'b', title: 'Pump holds 9 bar', label: 'Exclude', tone: 'danger' as const, earlier: true, onUndo: vi.fn() },
    { id: 'c', title: 'Safety fuse', label: 'Affects WI-3801 (Customer\\Requirements)', tone: 'ok' as const, earlier: false, onChange: vi.fn() },
  ];

  it('counts the decided rows and shows each with its meaning chip', () => {
    render(<DecidedList items={items} busy={false} />);
    expect(screen.getByRole('heading', { name: 'Decided (3)' })).toBeInTheDocument();
    expect(screen.getByText('Approve skip')).toHaveClass('bg-info-soft');
    expect(screen.getByText('Decided earlier: Exclude')).toHaveClass('bg-danger-soft');
  });

  it('offers Undo on a row decided here, none on one decided earlier, and Change where Undo cannot exist', () => {
    render(<DecidedList items={items} busy={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'Undo: Boiler heats in 90 s' }));
    expect(items[0].onUndo).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: 'Undo: Pump holds 9 bar' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Change: Safety fuse' }));
    expect(items[2].onChange).toHaveBeenCalledTimes(1);
  });

  it('disables Undo while the step is busy', () => {
    render(<DecidedList items={items} busy />);
    expect(screen.getByRole('button', { name: 'Undo: Boiler heats in 90 s' })).toBeDisabled();
  });

  it('renders nothing when nothing is decided', () => {
    const { container } = render(<DecidedList items={[]} busy={false} />);
    expect(container).toBeEmptyDOMElement();
  });
});
