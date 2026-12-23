import { Button } from '../../ui/Button';
import { cn } from '../../lib/cn';
import { PHASE_NAMES, type WizardModel, type WizardPhaseId } from '../../utils/reviewWizard';
import { phaseChipStatus } from './wizardLabels';
import { DONE_TONE, DoneIcon, PHASE_ICON, PHASE_TONE } from './wizardVisuals';

// The Review page's way into the wizard at a phase (decision 10: "N still to review [Start review]" becomes the phase chips). Prototype: "Review
// in three phases:" then one chip per phase, "<Phase> · <status>". The phase colour is on the icon only (decision 14); the status is red ink
// while the Fixes are open, ok ink once a phase is done.
export function PhaseChips({ model, onOpen }: { model: WizardModel; onOpen: (phase: WizardPhaseId, opener: HTMLElement) => void }): React.ReactElement {
  return (
    <div role="group" aria-label="Review in three phases" className="mt-2 flex flex-wrap items-center gap-2" data-testid="review-phases">
      <span className="text-sm text-ink-2">Review in three phases:</span>
      {model.phases.map((phase) => {
        const done = phase.open === 0;
        const Icon = done ? DoneIcon : PHASE_ICON[phase.id];
        return (
          <Button key={phase.id} size="sm" variant="outline" onClick={(event) => onOpen(phase.id, event.currentTarget)}>
            <Icon className={cn('h-3.5 w-3.5 flex-none', done ? DONE_TONE.icon : PHASE_TONE[phase.id].icon)} aria-hidden="true" />
            {PHASE_NAMES[phase.id]} ·{' '}
            <span data-status className={cn('whitespace-nowrap font-semibold', done ? 'text-ok-ink' : phase.id === 1 ? 'text-danger-ink' : 'text-ink-2')}>
              {phaseChipStatus(phase)}
            </span>
          </Button>
        );
      })}
    </div>
  );
}
