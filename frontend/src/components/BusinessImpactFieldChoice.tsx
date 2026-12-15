import { Select } from '../ui/Select';
import { InfoTip } from '../ui/Tooltip';
import type { TargetProfile } from '../api/ado';

export type TargetProfileState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'failed' }
  | { status: 'ready'; profile: TargetProfile | null };

const ABOUT =
  'A short reason each requirement matters, drafted from the document only. You review and edit it on each item; only accepted text is written, to this field of the Requirement type.';

/**
 * Where the business impact goes, read from the chosen project before anything runs (owner decision 2026-12-15): one sentence when the
 * project has none or one field for it, a choice when it has two (Justification and Impact Assessment). Also names the always-required
 * fields of the project that the app does not fill, since a write to it may be refused.
 */
export function BusinessImpactFieldChoice({
  state,
  showImpact,
  value,
  onChange,
}: {
  state: TargetProfileState;
  // SURVEY only: a Standard (BASELINE) job copies the file and drafts nothing.
  showImpact: boolean;
  value: string;
  onChange: (referenceName: string) => void;
}): React.ReactElement | null {
  if (state.status === 'idle') return null;
  if (state.status === 'loading') {
    return (
      <p className="text-xs text-ink-2" data-testid="impact-field-loading" role="status">
        Reading this project&apos;s fields…
      </p>
    );
  }
  if (state.status === 'failed' || state.profile === null) {
    return showImpact ? (
      <p className="text-xs text-ink-2" data-testid="impact-field-unread" role="status">
        This project&apos;s fields could not be read, so no business impact will be drafted for this job.
      </p>
    ) : null;
  }
  const { options } = state.profile.businessImpact;
  const gaps = state.profile.requiredGaps;
  return (
    <div className="flex flex-col gap-2" data-testid="impact-field">
      {showImpact && options.length === 0 && (
        <p className="text-xs text-ink-2">
          This project&apos;s Requirement type has no Justification or Impact Assessment field, so no business impact will be drafted.
        </p>
      )}
      {showImpact && options.length === 1 && (
        <p className="flex items-center gap-1 text-xs text-ink-2">
          <span>
            A business impact will be drafted for each requirement and written to <strong className="text-ink-1">{options[0].name}</strong> once you accept it.
          </span>
          <InfoTip content={ABOUT} />
        </p>
      )}
      {showImpact && options.length > 1 && (
        <Select
          label="Business impact goes to"
          labelExtra={<InfoTip content={ABOUT} />}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          helperText={value ? undefined : 'This project has both fields: choose one before you start.'}
          fullWidth
        >
          <option value="">Choose a field…</option>
          {options.map((option) => (
            <option key={option.referenceName} value={option.referenceName}>
              {option.name}
            </option>
          ))}
        </Select>
      )}
      {gaps.length > 0 && (
        <p className="text-xs text-warning-ink" data-testid="required-gaps" role="status">
          Required in this project but not filled by this app, with no default:{' '}
          {gaps.map((gap) => `${gap.name} (${gap.type})`).join(', ')}. Azure DevOps may refuse to create those items until the fields have a default.
        </p>
      )}
    </div>
  );
}
