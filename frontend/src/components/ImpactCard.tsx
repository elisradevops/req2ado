import { useEffect, useId, useState } from 'react';
import { Check, Sparkles } from 'lucide-react';
import { Button } from '../ui/Button';
import { LABEL_MICRO } from '../utils/labelMicro';
import { cn } from '../lib/cn';
import type { DryRunDiffEntry } from './DiffTree';

/**
 * The business impact the run drafted for a Requirement (owner decision 2026-12-15): marked AI-drafted, editable, and written to the field
 * the job chose (Justification or Impact Assessment) only once accepted. The text is plain: it is shown and edited as text, never as markup.
 */
export function ImpactCard({
  entry,
  fieldName,
  canEdit,
  lockedNote,
  onChange,
}: {
  entry: DryRunDiffEntry;
  // The Azure DevOps field the job writes it to; null when the job has none (then the card says it is not written).
  fieldName: string | null;
  canEdit: boolean;
  // Why it cannot be changed right now (written, matched, excluded, review closed); shown instead of the accept copy.
  lockedNote?: string;
  onChange?: (localId: string, change: { text?: string; accepted?: boolean }) => Promise<void> | void;
}): React.ReactElement | null {
  const headingId = useId();
  const textId = useId();
  const impact = entry.impact;
  const [draft, setDraft] = useState(impact?.text ?? '');
  const [editing, setEditing] = useState(false);
  const [pending, setPending] = useState(false);
  useEffect(() => setDraft(impact?.text ?? ''), [impact?.text]);
  if (!impact || entry.type !== 'Requirement') return null;

  const accepted = entry.impactAccepted === true;
  const interactive = canEdit && !!onChange && fieldName !== null;
  const dirty = draft.trim() !== impact.text;

  async function send(change: { text?: string; accepted?: boolean }): Promise<boolean> {
    if (!onChange || pending) return false;
    setPending(true);
    try {
      await onChange(entry.localId, change);
      return true;
    } catch {
      // The caller shows the failure; the field keeps the server's state.
      return false;
    } finally {
      setPending(false);
    }
  }

  let status: string;
  if (fieldName === null) status = 'This job has no field for the business impact, so it is not written to Azure DevOps.';
  else if (!canEdit) status = lockedNote ?? 'Not written to Azure DevOps.';
  else if (accepted) status = `Accepted — written to ${fieldName} with this item.`;
  else status = `Not written to ${fieldName} unless you accept it.`;

  // Laid out like the item's Proposed text (owner finding 2026-12-15): a field of its own, read as text, edited only after Edit.
  return (
    <section aria-labelledby={headingId} data-testid="impact-card" className="flex min-w-0 flex-col gap-2 border-t border-hairline pt-3">
      <div className="flex flex-wrap items-center gap-2">
        <h3 id={headingId} className={cn(LABEL_MICRO, 'text-ink-2')}>
          Business impact{fieldName ? ` · ${fieldName}` : ''}
        </h3>
        <span className="inline-flex items-center gap-1 rounded-sm bg-surface-alt px-1.5 py-0.5 text-xs text-ink-3" data-testid="impact-origin">
          <Sparkles className="h-3 w-3 flex-none" aria-hidden="true" />
          {impact.edited ? 'AI-drafted, edited' : 'AI-drafted'}
        </span>
        {accepted && (
          <span className="inline-flex items-center gap-1 rounded-sm bg-accent-soft px-1.5 py-0.5 text-xs font-medium text-accent-ink">
            <Check className="h-3 w-3" aria-hidden="true" /> Accepted
          </span>
        )}
      </div>
      {editing ? (
        <>
          <label htmlFor={textId} className="sr-only">
            Business impact text
          </label>
          <textarea
            id={textId}
            dir="auto"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            rows={3}
            maxLength={4000}
            autoFocus
            className="w-full max-w-[68ch] resize-y rounded-sm border border-field-border bg-surface p-2 text-read leading-relaxed text-ink-1 [overflow-wrap:anywhere]"
          />
          <div className="flex flex-wrap gap-2">
            <Button
              variant="outline"
              size="sm"
              aria-busy={pending}
              disabled={!dirty}
              onClick={async () => {
                if (await send({ text: draft })) setEditing(false);
              }}
            >
              {pending ? 'Saving…' : draft.trim() === '' ? 'Remove' : 'Save edit'}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setDraft(impact.text);
                setEditing(false);
              }}
            >
              Cancel
            </Button>
          </div>
        </>
      ) : (
        <p dir="auto" data-testid="impact-text" className="max-w-[68ch] whitespace-pre-line text-read text-ink-2 [overflow-wrap:anywhere]">
          {impact.text}
        </p>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p role="status" className="text-xs text-ink-3">
          {status}
        </p>
        {interactive && !editing && (
          <div className="flex flex-wrap gap-2">
            <Button variant="ghost" size="sm" aria-label="Edit business impact" onClick={() => setEditing(true)}>
              Edit
            </Button>
            {/* One button for both states, never disabled while saving: swapping or disabling it would drop keyboard focus. */}
            <Button variant={accepted ? 'ghost' : 'outline'} size="sm" aria-busy={pending} onClick={() => void send({ accepted: !accepted })}>
              {pending ? 'Saving…' : accepted ? 'Undo' : (
                <>
                  <Check className="h-3.5 w-3.5" aria-hidden="true" /> Accept impact
                </>
              )}
            </Button>
          </div>
        )}
      </div>
    </section>
  );
}
