import { useState } from 'react';
import { ExternalLink, Link2, Pencil } from 'lucide-react';
import type { CustomerCandidate } from '../api/jobs';
import { Alert } from '../ui/Alert';
import { Button } from '../ui/Button';
import { Checkbox } from '../ui/Checkbox';
import { Spinner } from '../ui/Spinner';
import { buildWorkItemUrl } from '../utils/adoLinks';
import { WorkItemTypeBadge } from './WorkItemTypeBadge';

// The item dialog's answer to "which customer requirement does this row name" (owner decision 2026-12-17): the existing items that carry the code, to
// tick when several do; what will be linked once chosen; and, for an item that already exists, the opt-in to fill its empty Customer ID. Nothing is
// chosen for the reviewer: an open choice starts with nothing ticked, and blocks the write until it is made (the server holds the same rule).

interface CustomerTraceLink {
  origin?: string;
  targetCustomerId?: string;
  resolvedAdoId?: number;
  resolutionStatus: string;
  lookup?: 'not_found' | 'failed';
  candidates?: CustomerCandidate[];
}

interface EntryLike {
  localId: string;
  action: 'create' | 'reuse' | 'dedup_skip';
  existingAdoId: number | null;
  // The row's own Customer ID (the Requirement ID column): the value offered first for a fill.
  customerId?: string | null;
  // An item that already exists: the field this project holds, and the value the reviewer chose to write into it if it is empty.
  customerIdField?: string;
  customerIdFill?: { value: string };
  traceLinks?: CustomerTraceLink[];
}

interface Props {
  entry: EntryLike;
  orgUrl: string | null | undefined;
  project?: string | null;
  // The review is still open and the item has not been written.
  canDecide: boolean;
  // The items to link for a code (empty: none), saved on the job. Absent: the choice is shown but cannot be changed here.
  onChoose?: (code: string, adoIds: number[]) => Promise<void>;
  // The value to write into the existing item's Customer ID if empty, or null to take it back. Absent: no opt-in is offered.
  onSetFill?: (value: string | null) => Promise<void>;
}

const heading = 'flex items-center gap-1.5 text-xs font-semibold text-ink-2';

export function CustomerLinksCard({ entry, orgUrl, project, canDecide, onChoose, onSetFill }: Props): React.ReactElement | null {
  const canChoose = canDecide && !!onChoose;
  const canFill = canDecide && !!onSetFill;
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<ReadonlySet<string>>(new Set());
  const [ticked, setTicked] = useState<Record<string, ReadonlySet<number>>>({});

  const mine = (entry.traceLinks ?? []).filter((link) => link.origin === 'customer_code' && link.targetCustomerId);
  const codes = [...new Set(mine.map((link) => link.targetCustomerId as string))];
  const exists = entry.action !== 'create';
  const showLinks = !exists && codes.length > 0;
  const fillOptions = exists && entry.customerIdField ? fillValues(entry) : [];
  if (!showLinks && fillOptions.length === 0) return null;

  async function run(call: () => Promise<void>, failure: string): Promise<boolean> {
    if (working) return false;
    setWorking(true);
    setError(null);
    try {
      await call();
      return true;
    } catch {
      setError(failure);
      return false;
    } finally {
      setWorking(false);
    }
  }

  async function choose(code: string, adoIds: number[]): Promise<void> {
    if (await run(() => onChoose?.(code, adoIds) ?? Promise.resolve(), 'Could not save the choice. Try again.')) setEditing((was) => new Set([...was].filter((c) => c !== code)));
  }

  const idLink = (adoId: number): React.ReactElement =>
    orgUrl ? (
      <a href={buildWorkItemUrl(orgUrl, project, adoId)} target="_blank" rel="noreferrer" className="font-mono text-xs text-accent underline underline-offset-2">
        WI-{adoId}
      </a>
    ) : (
      <span className="font-mono text-xs">WI-{adoId}</span>
    );

  function codeSection(code: string): React.ReactElement {
    const links = mine.filter((link) => link.targetCustomerId === code);
    const candidates = links.find((link) => (link.candidates?.length ?? 0) > 0)?.candidates ?? [];
    const resolvedIds = links.filter((link) => link.resolutionStatus === 'resolved' && link.resolvedAdoId != null).map((link) => link.resolvedAdoId as number);
    const open = links.some((link) => link.resolutionStatus === 'needs_choice') || editing.has(code);
    const current = ticked[code] ?? new Set(open && editing.has(code) ? resolvedIds : []);
    const toggle = (adoId: number, on: boolean): void =>
      setTicked((was) => {
        const next = new Set(was[code] ?? current);
        if (on) next.add(adoId);
        else next.delete(adoId);
        return { ...was, [code]: next };
      });

    if (open && candidates.length > 0) {
      const chosen = candidates.filter((candidate) => current.has(candidate.adoId)).map((candidate) => candidate.adoId);
      return (
        <div key={code} className="flex flex-col gap-2">
          <p className="max-w-[60ch] text-ink-1">
            <span className="font-mono text-xs">{code}</span> matches {candidates.length} items outside this job&rsquo;s area path. Tick the ones this requirement should Affect.
          </p>
          <div className="flex flex-col gap-2">
            {candidates.map((candidate) => (
              <label
                key={candidate.adoId}
                data-testid={`customer-candidate-${candidate.adoId}`}
                className={`flex cursor-pointer items-start gap-2.5 rounded-md border p-2.5 ${current.has(candidate.adoId) ? 'border-accent-soft-border bg-accent-soft' : 'border-hairline-strong bg-surface'}`}
              >
                <Checkbox
                  checked={current.has(candidate.adoId)}
                  onCheckedChange={(on) => toggle(candidate.adoId, on)}
                  disabled={!canChoose || working}
                  ariaLabel={`Link to work item ${candidate.adoId}, ${candidate.title}`}
                  className="mt-0.5"
                />
                <span className="flex min-w-0 flex-1 flex-col gap-1">
                  <span className="flex flex-wrap items-center gap-2">
                    <WorkItemTypeBadge type={candidate.type} iconOnly />
                    {idLink(candidate.adoId)}
                    <span className="font-semibold text-ink-1 [overflow-wrap:anywhere]">{candidate.title}</span>
                  </span>
                  <span className="flex flex-wrap gap-x-4 gap-y-0.5 text-xs text-ink-2">
                    <span>
                      Customer ID <span className="font-mono">{candidate.customerId}</span>
                    </span>
                    <span>
                      Area <span className="font-mono">{candidate.areaPath}</span>
                    </span>
                    <span>Parent {candidate.parentId != null ? <span className="font-mono">WI-{candidate.parentId}</span> : 'none'}</span>
                  </span>
                </span>
                {orgUrl && (
                  <a
                    href={buildWorkItemUrl(orgUrl, project, candidate.adoId)}
                    target="_blank"
                    rel="noreferrer"
                    aria-label={`Open work item ${candidate.adoId} in Azure DevOps`}
                    className="flex flex-none items-center gap-1 text-xs text-accent underline underline-offset-2"
                  >
                    Open
                    <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                  </a>
                )}
              </label>
            ))}
          </div>
          {canChoose && (
            <div className="flex gap-2">
              <Button size="sm" disabled={working || chosen.length === 0} onClick={() => void choose(code, chosen)}>
                {working && <Spinner />}
                Link selected ({chosen.length})
              </Button>
              <Button size="sm" variant="ghost" disabled={working} onClick={() => void choose(code, [])}>
                Don&rsquo;t link
              </Button>
            </div>
          )}
        </div>
      );
    }

    if (resolvedIds.length > 0) {
      return (
        <div key={code} className="flex flex-col gap-1.5">
          {resolvedIds.map((adoId) => {
            const found = candidates.find((candidate) => candidate.adoId === adoId);
            return (
              <div key={adoId} data-testid={`customer-linked-${adoId}`} className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md border border-hairline bg-surface p-2.5">
                <Link2 className="h-4 w-4 flex-none text-ink-3" aria-hidden="true" />
                <span className="font-semibold text-ink-1">Affects</span>
                {idLink(adoId)}
                {found && <span className="min-w-0 text-ink-1 [overflow-wrap:anywhere]">{found.title}</span>}
                <span className="font-mono text-xs text-ink-3">{code}</span>
              </div>
            );
          })}
          {canChoose && candidates.length > 1 && (
            <div>
              <Button size="sm" variant="ghost" onClick={() => setEditing((was) => new Set(was).add(code))}>
                Change
              </Button>
            </div>
          )}
        </div>
      );
    }

    if (links.some((link) => link.resolutionStatus === 'skipped')) {
      return (
        <div key={code} className="flex flex-wrap items-center gap-2 text-ink-2">
          <span>
            <span className="font-mono text-xs">{code}</span>: not linked.
          </span>
          {canChoose && candidates.length > 0 && (
            <Button size="sm" variant="ghost" onClick={() => setEditing((was) => new Set(was).add(code))}>
              Choose again
            </Button>
          )}
        </div>
      );
    }

    return (
      <p key={code} data-testid="customer-lookup-note" className="text-ink-2">
        {links.some((link) => link.lookup === 'failed') ? (
          <>
            Azure DevOps could not be asked about <span className="font-mono text-xs">{code}</span>, so this item is created without a link.
          </>
        ) : (
          <>
            <span className="font-mono text-xs">{code}</span> is not in Azure DevOps. This item is created without a link.
          </>
        )}
      </p>
    );
  }

  return (
    <div className="flex flex-col gap-3 rounded-md border border-hairline-strong bg-surface-alt p-3 text-sm">
      {showLinks && (
        <section aria-labelledby={`customer-links-${entry.localId}`} className="flex flex-col gap-2">
          <h3 id={`customer-links-${entry.localId}`} className={heading}>
            <Link2 className="h-3.5 w-3.5 flex-none" aria-hidden="true" />
            Links to the customer&rsquo;s requirement
          </h3>
          {codes.map(codeSection)}
        </section>
      )}
      {fillOptions.length > 0 && (
        <section aria-labelledby={`customer-fill-${entry.localId}`} className={`flex flex-col gap-2 ${showLinks ? 'border-t border-hairline pt-3' : ''}`}>
          <h3 id={`customer-fill-${entry.localId}`} className={heading}>
            <Pencil className="h-3.5 w-3.5 flex-none" aria-hidden="true" />
            Customer ID of the existing item
          </h3>
          <label className="flex cursor-pointer items-start gap-2.5 font-medium text-ink-1">
            <Checkbox
              checked={!!entry.customerIdFill}
              onCheckedChange={(on) => void run(() => onSetFill?.(on ? fillOptions[0].value : null) ?? Promise.resolve(), 'Could not save the choice. Try again.')}
              disabled={!canFill || working}
              ariaLabel="Fill its empty Customer ID"
              className="mt-0.5"
            />
            <span>Fill its empty Customer ID</span>
          </label>
          {entry.customerIdFill && (
            <fieldset className="ml-6 flex flex-col gap-1.5 border-0 p-0">
              <legend className="mb-1 text-xs font-semibold text-ink-2">Value to write</legend>
              {fillOptions.map((option) => (
                <label key={option.value} className="flex cursor-pointer items-center gap-2">
                  <input
                    type="radio"
                    name={`fill-${entry.localId}`}
                    checked={entry.customerIdFill?.value === option.value}
                    disabled={!canFill || working}
                    onChange={() => void run(() => onSetFill?.(option.value) ?? Promise.resolve(), 'Could not save the choice. Try again.')}
                    className="accent-accent"
                  />
                  <span>
                    {option.label} <span className="font-mono text-xs">{option.value}</span>
                  </span>
                </label>
              ))}
              <p className="text-xs text-ink-3">Written only if the field is still empty when you write.</p>
            </fieldset>
          )}
        </section>
      )}
      {error && <Alert severity="error">{error}</Alert>}
    </div>
  );
}

// The values the reviewer can fill in: the row's own ID first, then each customer code the row names.
function fillValues(entry: EntryLike): { label: string; value: string }[] {
  const options: { label: string; value: string }[] = [];
  if (entry.customerId) options.push({ label: 'Requirement ID', value: entry.customerId });
  for (const link of entry.traceLinks ?? []) {
    if (link.origin === 'customer_code' && link.targetCustomerId && !options.some((option) => option.value === link.targetCustomerId)) {
      options.push({ label: 'Customer code', value: link.targetCustomerId });
    }
  }
  return options;
}
