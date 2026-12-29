import { Info } from 'lucide-react';
import { cn } from '../../lib/cn';
import { Chip } from '../../ui/Chip';
import type { WizardModel, WizardPhaseId, WizardStepId } from '../../utils/reviewWizard';
import { DONE_TONE, DoneIcon, PHASE_ICON, PHASE_TONE, TONE_CHIP, shortStepName, stepIcon } from './wizardVisuals';

// The wizard's rail (decision 2): one white card per phase, 12 px apart, on the surface-alt rail. Each card: a 32 px icon tile, a
// "Phase N" eyebrow, the name, a status chip, a 4 px progress bar, then its steps under hairlines. The current step is accent-soft with a
// 3 px accent bar; the active phase's card has an accent ring.

const OPEN_CHIP: Record<WizardPhaseId, string> = { 1: TONE_CHIP.danger, 2: TONE_CHIP.warning, 3: TONE_CHIP.neutral };

export function WizardRail({
  model,
  currentStepId,
  onSelectStep,
  info,
}: {
  model: WizardModel;
  currentStepId: WizardStepId | null;
  onSelectStep: (id: WizardStepId) => void;
  info?: { count: number; selected: boolean; onSelect: () => void };
}): React.ReactElement {
  return (
    <nav aria-label="Review steps" className="flex w-[264px] flex-none flex-col gap-3 overflow-y-auto overscroll-contain border-r border-hairline bg-surface-alt p-3">
      {model.phases.map((phase) => {
        const done = phase.open === 0;
        const active = phase.steps.some((step) => step.id === currentStepId);
        const tone = done ? DONE_TONE : PHASE_TONE[phase.id];
        const Icon = done ? DoneIcon : PHASE_ICON[phase.id];
        const fraction = phase.total === 0 ? 1 : phase.decided / phase.total;
        const status = done ? 'Done' : phase.id === 3 ? `${phase.open} to review` : `${phase.open} left`;
        return (
          <section
            key={phase.id}
            role="group"
            aria-label={`Phase ${phase.id}: ${phase.name}`}
            className={cn('flex-none overflow-hidden rounded-md border bg-surface', active ? 'border-accent ring-1 ring-accent' : 'border-hairline')}
          >
            <div className="flex items-center gap-2.5 px-3 pt-3 pb-2">
              <span className={cn('grid h-8 w-8 flex-none place-items-center rounded-sm border', tone.tile)}>
                <Icon className={cn('h-4 w-4', tone.icon)} aria-hidden="true" />
              </span>
              {/* The status sits on the "Phase N" line, so the name has the full width and is never cut off (owner, 2026-12-23). */}
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="flex items-center justify-between gap-2">
                  <span className="text-meta text-ink-3">Phase {phase.id}</span>
                  <Chip className={done ? TONE_CHIP.ok : OPEN_CHIP[phase.id]}>{status}</Chip>
                </span>
                <span className="break-words text-base font-semibold text-ink-1">{phase.name}</span>
              </span>
            </div>
            <div className="mx-3 mb-2 h-1 overflow-hidden rounded-full bg-hairline" aria-hidden="true">
              <div className={cn('h-full rounded-full transition-[width] duration-base ease-out', done ? 'bg-ok' : 'bg-accent')} style={{ width: `${Math.round(fraction * 100)}%` }} />
            </div>
            <ul>
              {phase.steps.map((step) => {
                const current = step.id === currentStepId;
                const stepDone = step.open === 0;
                const StepIcon = stepDone ? DoneIcon : stepIcon(step.id);
                return (
                  <li key={step.id} className="border-t border-hairline">
                    <button
                      type="button"
                      aria-current={current ? 'step' : undefined}
                      onClick={() => onSelectStep(step.id)}
                      className={cn(
                        'hoverable-row relative flex w-full cursor-pointer items-start gap-2.5 px-3 py-2.5 text-left text-sm text-ink-1',
                        current && 'bg-accent-soft font-semibold before:absolute before:inset-y-0 before:left-0 before:w-[3px] before:bg-accent',
                      )}
                    >
                      <StepIcon className={cn('mt-0.5 h-4 w-4 flex-none', stepDone ? 'text-ok' : current ? 'text-accent-ink' : PHASE_TONE[phase.id].icon)} aria-hidden="true" />
                      <span className="min-w-0 flex-1 break-words">
                        {shortStepName(step.id, step.title)}
                      </span>
                      <span className="flex-none text-meta font-normal tabular-nums text-ink-3">
                        {step.decided}/{step.total}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>
        );
      })}
      {info && (
        <button
          type="button"
          aria-current={info.selected ? 'step' : undefined}
          onClick={info.onSelect}
          className={cn(
            'hoverable-row flex flex-none cursor-pointer items-center gap-2.5 rounded-md border bg-surface px-3 py-2.5 text-left text-sm text-ink-1',
            info.selected ? 'border-accent ring-1 ring-accent' : 'border-hairline',
          )}
        >
          <Info className="h-4 w-4 flex-none text-ink-3" aria-hidden="true" />
          <span className="min-w-0 flex-1 break-words font-semibold">For your information</span>
          <span className="flex-none text-meta tabular-nums text-ink-3">{info.count === 1 ? '1 note' : `${info.count} notes`}</span>
        </button>
      )}
    </nav>
  );
}
