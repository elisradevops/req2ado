import { useState } from 'react';
import { ChevronDown, ChevronRight, Plus, X } from 'lucide-react';
import type { RubricCheck } from '../api/kb';
import { Button } from '../ui/Button';
import { Chip } from '../ui/Chip';
import { Disclosure } from '../ui/Disclosure';
import { TextField } from '../ui/TextField';
import { LABEL_MICRO } from '../utils/labelMicro';

// The most checks a category holds (ingestion `checks/model.py` MAX_CHECKS).
export const MAX_CHECKS = 10;

// Every check is a yes/no question the AI model answers about one item (owner rule, 2026-12-16): no reviewer, no check made by code.
const KIND_LABEL = 'Yes/no question';

/** How a category is judged, read only (the organisation's categories: only its administrators change them). */
export function ReadOnlyChecks({
  name,
  checks,
  drafted = true,
}: {
  name: string;
  checks: RubricCheck[];
  drafted?: boolean;
}): React.ReactElement {
  const label = 'How it is judged';
  if (!drafted) {
    // The one check is the pass condition just above: say so rather than repeat it.
    return <p className="mt-1 text-xs text-ink-3">{label}: by its pass condition, as one yes/no question.</p>;
  }
  return (
    <div className="mt-1 flex flex-col gap-1">
      <p className={LABEL_MICRO}>{label}</p>
      <ul aria-label={`Checks of ${name}`} className="flex flex-col gap-0.5">
        {checks.map((check, index) => (
          <li key={`${index}-${check.question}`} className="flex items-baseline gap-2 text-sm text-ink-1">
            <Chip className="flex-none bg-surface-sunken text-ink-2">{KIND_LABEL}</Chip>
            <span dir="auto">{check.question}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function checksAreValid(checks: RubricCheck[]): boolean {
  return checks.length > 0 && checks.length <= MAX_CHECKS && checks.every((c) => c.question.trim() !== '');
}

/**
 * How one rubric category is judged (grading redesign, owner request 2026-12-15): its fixed checks, each a yes/no question the AI model
 * answers about one item with its parents and children (owner rule, 2026-12-16); and the examples its documents give. Every job asks these
 * same checks. No weights (owner decision 2026-12-15).
 */
export function RubricChecks({
  name,
  checks,
  drafted,
  goodExamples,
  badExamples,
  onChecksChange,
  folded = false,
}: {
  name: string;
  checks: RubricCheck[];
  drafted: boolean;
  goodExamples: string[];
  badExamples: string[];
  onChecksChange: (checks: RubricCheck[]) => void;
  // The category's conditions are listed above it: the question editor opens on "Edit questions" (owner, 2026-12-16: "too cluttered").
  folded?: boolean;
}): React.ReactElement {
  const [editing, setEditing] = useState(!folded);
  const full = checks.length >= MAX_CHECKS;
  const replace = (index: number, next: RubricCheck | null) =>
    onChecksChange(next === null ? checks.filter((_, i) => i !== index) : checks.map((c, i) => (i === index ? next : c)));

  return (
    <div className="flex flex-col gap-1.5">
      {folded ? (
        <button
          type="button"
          aria-expanded={editing}
          aria-label={`Edit questions of ${name}`}
          onClick={() => setEditing((value) => !value)}
          className="flex w-fit items-center gap-1 rounded-sm text-sm font-medium text-accent-ink hover:underline focus-visible:outline-2 focus-visible:outline-focus"
        >
          {editing ? <ChevronDown aria-hidden="true" className="h-3.5 w-3.5" /> : <ChevronRight aria-hidden="true" className="h-3.5 w-3.5" />}
          Edit questions
        </button>
      ) : (
        <p className={LABEL_MICRO}>How it is judged</p>
      )}
      {editing && (
        <>
      {!drafted && <p className="text-xs text-ink-3">No checks were drafted for it: it is judged by its pass condition, as one yes/no question.</p>}
      <ol aria-label={`Checks of ${name}`} className="flex flex-col gap-1">
        {checks.map((check, index) => (
          <li key={index} className="flex items-center gap-2">
            <Chip className="flex-none bg-surface-sunken text-ink-2">{KIND_LABEL}</Chip>
            <span className="min-w-0 flex-1">
              <TextField
                aria-label={`Check ${index + 1} of ${name}`}
                value={check.question}
                onChange={(e) => replace(index, { ...check, kind: 'judgment', question: e.target.value })}
                fullWidth
                dir="auto"
              />
            </span>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => replace(index, null)}
              disabled={checks.length === 1}
              aria-label={`Remove check ${index + 1} of ${name}`}
            >
              <X className="h-3.5 w-3.5" />
            </Button>
          </li>
        ))}
      </ol>
      {checks.some((c) => c.question.trim() === '') && <p className="text-xs text-danger-ink">Write the question, or remove the check.</p>}
      <div className="flex flex-wrap items-end gap-3">
        <Button
          size="sm"
          variant="outline"
          disabled={full}
          aria-label={`Add a check to ${name}`}
          onClick={() => onChecksChange([...checks, { kind: 'judgment', question: '' }])}
        >
          <Plus className="h-3 w-3" />
          Add question
        </Button>
      </div>
        </>
      )}
      {(goodExamples.length > 0 || badExamples.length > 0) && (
        <Disclosure title="Examples from your documents" summary={<span className="text-xs text-ink-3">{goodExamples.length + badExamples.length}</span>}>
          <div className="flex flex-col gap-2 px-3.5 pb-3 text-sm">
            {goodExamples.length > 0 && (
              <div>
                <p className={LABEL_MICRO}>Meets it</p>
                <ul className="list-disc ps-5 text-ink-1">
                  {goodExamples.map((e) => (
                    <li key={e} dir="auto">
                      {e}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {badExamples.length > 0 && (
              <div>
                <p className={LABEL_MICRO}>Misses it</p>
                <ul className="list-disc ps-5 text-ink-1">
                  {badExamples.map((e) => (
                    <li key={e} dir="auto">
                      {e}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </Disclosure>
      )}
    </div>
  );
}
