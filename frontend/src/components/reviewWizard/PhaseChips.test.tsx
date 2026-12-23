import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { PhaseChips } from './PhaseChips';
import type { WizardModel, WizardPhase, WizardStep } from '../../utils/reviewWizard';

function phase(id: 1 | 2 | 3, total: number, open: number): WizardPhase {
  const step: WizardStep = { id: id === 3 ? 'final' : id === 1 ? 'skips' : 'warn:x', phase: id, title: 't', rows: [], total, decided: total - open, open };
  return { id, name: ['', 'Fixes', 'Warnings', 'Final review'][id], steps: [step], total, decided: total - open, open };
}
function model(phases: WizardPhase[]): WizardModel {
  return { phases, steps: phases.flatMap((p) => p.steps), overall: { decided: 0, total: 0, pct: 0 } };
}

describe('PhaseChips (U3, decision 10: the page heading opens the wizard at a phase)', () => {
  it('says "Review in three phases:" and one chip per phase, with its status', () => {
    render(<PhaseChips model={model([phase(1, 4, 2), phase(2, 3, 3), phase(3, 9, 9)])} onOpen={vi.fn()} />);
    expect(screen.getByRole('group', { name: 'Review in three phases' })).toHaveTextContent(/^Review in three phases:/);
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['Fixes · 2 left', 'Warnings · 3 left', 'Final review · 9 to review']);
  });

  it('leaves out a phase the job has nothing in', () => {
    render(<PhaseChips model={model([phase(1, 4, 0), phase(3, 2, 2)])} onOpen={vi.fn()} />);
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['Fixes · Done', 'Final review · 2 to review']);
  });

  it('opens the wizard at the phase clicked', async () => {
    const onOpen = vi.fn();
    render(<PhaseChips model={model([phase(1, 4, 2), phase(2, 3, 3)])} onOpen={onOpen} />);
    await userEvent.click(screen.getByRole('button', { name: /^Warnings/ }));
    expect(onOpen).toHaveBeenCalledWith(2, expect.any(HTMLElement));
  });

  it('carries the phase colour on the icon only, ok and a check once done; the status is red ink while Fixes are open (prototype statusStyle)', () => {
    render(<PhaseChips model={model([phase(1, 4, 1), phase(2, 3, 0), phase(3, 2, 2)])} onOpen={vi.fn()} />);
    const [fixes, warnings, final] = screen.getAllByRole('button');
    expect(fixes.querySelector('svg')).toHaveClass('text-danger');
    expect(fixes.querySelector('[data-status]')).toHaveClass('text-danger-ink');
    expect(warnings.querySelector('svg')).toHaveClass('text-ok');
    expect(warnings.querySelector('svg')?.classList.toString()).toMatch(/lucide-check/);
    expect(warnings.querySelector('[data-status]')).toHaveClass('text-ok-ink');
    expect(final.querySelector('[data-status]')).toHaveClass('text-ink-2');
    expect(fixes.className).not.toMatch(/bg-danger|bg-signal|bg-action/);
  });
});
