import { Select } from '../../ui/Select';
import type { WizardModel, WizardStepId } from '../../utils/reviewWizard';
import { shortStepName } from './wizardVisuals';

const INFO = 'information';

// The step list as one selector, for a window too narrow for the list beside the step. Same steps, same counts.
export function StepSelect({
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
    <Select
      aria-label="Review step"
      fullWidth
      wrap
      value={info?.selected ? INFO : (currentStepId ?? '')}
      onChange={(event) => (event.target.value === INFO ? info?.onSelect() : onSelectStep(event.target.value as WizardStepId))}
    >
      {model.phases.flatMap((phase) =>
        phase.steps.map((step) => (
          <option key={step.id} value={step.id}>
            {`${phase.name}: ${shortStepName(step.id, step.title)} · ${step.decided}/${step.total}`}
          </option>
        )),
      )}
      {info && <option value={INFO}>{`For your information · ${info.count === 1 ? '1 note' : `${info.count} notes`}`}</option>}
    </Select>
  );
}
