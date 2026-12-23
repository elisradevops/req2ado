import { useEffect, useState } from 'react';
import { ExternalLink, Layers, Undo2 } from 'lucide-react';
import { buildWorkItemUrl } from '../utils/adoLinks';
import { Alert } from '../ui/Alert';
import { Button } from '../ui/Button';
import { Checkbox } from '../ui/Checkbox';
import { Dialog } from '../ui/Dialog';
import { Disclosure } from '../ui/Disclosure';
import { Spinner } from '../ui/Spinner';
import { readExistingItems, type ExistingItem } from '../api/jobs';
import { FieldCompare, type ProposedFields } from './FieldCompare';

// The review's answer to "this item already exists": which work item it matches and how alike they are, and the one thing the reviewer can do
// about it, which is to create it as a new item anyway. The existing item is never changed (editing it could lose the links and attachments it
// already has), so creating anyway makes a new one, optionally linked into this job's tree and optionally related to the existing one.

export interface DuplicateOverrideOptions {
  // Link the new item to its parent in this job's tree, and its children to it.
  linkTree: boolean;
  // Also add a Related link from the new item to the one it matched.
  relateToExisting: boolean;
}

interface EntryLike {
  action: 'create' | 'reuse' | 'dedup_skip';
  existingAdoId: number | null;
  similarity: number | null;
  // A reuse whose text differs from the item it matched (W1): offered the same way, because it may be a different requirement.
  changedSinceWritten?: boolean;
  // A canonical reading's item carries its statement: only then does a changed identity match need approval.
  statement?: string | null;
  duplicateOf?: { existingAdoId: number; similarity: number | null; source?: 'changed_since_written' };
  duplicateOverride?: DuplicateOverrideOptions;
  // A proposed skip is only a proposal until the reviewer approves it (the write is blocked until then).
  skipApproved?: boolean;
  // The proposed item, and the matched item's stored text, for the side-by-side comparison (absent on older diffs).
  title?: string;
  description?: string;
  matchedText?: string | null;
  // A canonical reading's item held because an item with its Customer ID already exists (re-upload safety), with how many carry it.
  matchedBy?: 'customer_id' | 'lookup_failed' | 'content' | 'unreconciled';
  contentRelation?: 'same' | 'contained' | 'contains';
  matchedCandidates?: number;
}

interface Props {
  entry: EntryLike;
  // For the field-by-field comparison with the existing item (decision 12): the job, to read it from Azure DevOps, and this item's fields.
  jobId: string;
  proposed: ProposedFields;
  orgUrl: string | null | undefined;
  // The job's team project, for the link.
  project?: string | null;
  // The review is still open and the item has not been written.
  canDecide: boolean;
  onOverride: (options: DuplicateOverrideOptions) => Promise<void>;
  onUndo: () => Promise<void>;
  // Approves the skip (true) or takes the approval back (false). Absent: the card offers no approval (read-only views).
  onApproveSkip?: (approved: boolean) => Promise<void>;
}

// A meaning score from embeddings of the title and text together, never the share of identical words: said where the number is shown.
const percent = (similarity: number | null): string | null => (similarity === null ? null : `${Math.round(similarity * 100)}% similar in meaning`);

function ExistingLink({ id, orgUrl, project }: { id: number; orgUrl: string | null | undefined; project?: string | null }): React.ReactElement {
  if (!orgUrl) return <span className="font-mono">work item {id}</span>;
  return (
    <a href={buildWorkItemUrl(orgUrl, project, id)} target="_blank" rel="noreferrer" aria-label={`Work item ${id}, opens in Azure DevOps`} className="inline-flex items-center gap-1 font-mono font-medium text-accent-ink underline underline-offset-2">
      WI-{id}
      <ExternalLink className="h-3 w-3" aria-hidden="true" />
    </a>
  );
}

export function DuplicateMatchCard({ entry, jobId, proposed, orgUrl, project, canDecide, onOverride, onUndo, onApproveSkip }: Props): React.ReactElement | null {
  const [open, setOpen] = useState(false);
  const [linkTree, setLinkTree] = useState(true);
  const [relate, setRelate] = useState(false);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The existing item of a proposed skip, read once from Azure DevOps for the comparison; null until read, and when it could not be
  // (every field then says "not read", never a guess).
  const readId = entry.duplicateOf === undefined && entry.action === 'dedup_skip' ? entry.existingAdoId : null;
  const [existing, setExisting] = useState<ExistingItem | null>(null);
  useEffect(() => {
    if (readId === null) return undefined;
    let cancelled = false;
    readExistingItems(jobId, [readId])
      .then(({ items }) => {
        if (!cancelled) setExisting(items.find((item) => item.id === readId) ?? null);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [jobId, readId]);

  const overridden = entry.duplicateOf !== undefined;
  const changed = entry.action === 'reuse' && entry.changedSinceWritten === true && entry.existingAdoId !== null;
  const skipped = (entry.action === 'dedup_skip' && entry.existingAdoId !== null) || changed;
  if (!overridden && !skipped) return null;

  const matchId = overridden ? entry.duplicateOf!.existingAdoId : entry.existingAdoId!;
  // A similarity skip (not an identity reuse that changed): it needs the reviewer's approval before it holds.
  const proposedSkip = !overridden && !changed && entry.action === 'dedup_skip';
  // A similarity skip, and a canonical reading's changed identity match, leave the item uncreated only once approved. A changed match on
  // the legacy path is a Check notice only (W1): it stays as it was.
  const needsApproval = proposedSkip || (changed && !!entry.statement);
  const approvedSkip = needsApproval && entry.skipApproved === true;
  const alike = percent(overridden ? entry.duplicateOf!.similarity : entry.similarity);

  async function confirm(): Promise<void> {
    if (working) return;
    setWorking(true);
    setError(null);
    try {
      await onOverride({ linkTree, relateToExisting: relate });
      setOpen(false);
    } catch {
      setError('Could not create it as a new item. Try again.');
    } finally {
      setWorking(false);
    }
  }

  async function setApproval(approved: boolean): Promise<void> {
    if (working || !onApproveSkip) return;
    setWorking(true);
    setError(null);
    try {
      await onApproveSkip(approved);
    } catch {
      setError(approved ? 'The skip was not approved. Try again.' : 'The approval was not taken back. Try again.');
    } finally {
      setWorking(false);
    }
  }

  async function undo(): Promise<void> {
    if (working) return;
    setWorking(true);
    try {
      await onUndo();
    } finally {
      setWorking(false);
    }
  }

  return (
    <div className="flex flex-col gap-2 rounded-md border border-hairline-strong bg-surface-alt p-3 text-sm">
      <p className="flex items-center gap-2 font-semibold text-ink-1">
        <Layers className="h-4 w-4 flex-none text-ink-2" aria-hidden="true" />
        {overridden
          ? 'Will be created as a new item'
          : changed
            ? 'Already in Azure DevOps, with different text'
            : approvedSkip
              ? 'Skip approved: already exists in Azure DevOps'
              : 'Proposed skip: already exists in Azure DevOps'}
      </p>
      <p className="text-ink-2">
        {overridden ? 'It matched ' : 'This matches '}
        <ExistingLink id={matchId} orgUrl={orgUrl} project={project} />
        {alike ? ` (${alike})` : ''}.
        {overridden
          ? ' The existing item is not changed.'
          : changed
            ? !needsApproval
              ? ' What it says here differs from what was written there. It will not be created, and the existing item is not changed. If this is a different requirement, create it as a new item.'
              : approvedSkip
              ? ' What it says here differs from what was written there. You approved keeping the existing item: it will not be created, and the existing item is not changed.'
              : ' What it says here differs from what was written there. If you approve keeping the existing item, it will not be created and the existing item is not changed; if this is a different requirement, create it as a new item. Until you decide, Write is blocked.'
            : approvedSkip
              ? ' You approved the skip: it will not be created, and the existing item is not changed.'
              : ' If you approve the skip, it will not be created, and the existing item is not changed. Until you decide, Write is blocked.'}
      </p>
      {(alike || entry.matchedBy === 'customer_id' || entry.matchedBy === 'content') && (
        // How the match was made is for the reviewer who doubts it: the decision sentence above and the buttons below are what most need.
        <Disclosure title="How this was matched" className="bg-surface">
          {alike && <p className="text-xs text-ink-3">Similarity in meaning compares the title and text together; it is not the share of identical words.</p>}
          {entry.matchedBy === 'customer_id' && (
            <p className="text-xs text-ink-2" data-testid="matched-by-customer-id">
              Matched by its Customer ID: {entry.matchedCandidates && entry.matchedCandidates > 1 ? `${entry.matchedCandidates} items in Azure DevOps carry it.` : 'an item in Azure DevOps carries it.'}{' '}
              The document was read differently from when that item was written, so its identity could not be matched another way.
            </p>
          )}
          {entry.matchedBy === 'content' && (
            <p className="text-xs text-ink-2" data-testid="matched-by-content">
              {entry.contentRelation === 'contained'
                ? 'Matched by its exact text: the existing item contains this text together with other text, so it may have been written as part of a larger item.'
                : entry.contentRelation === 'contains'
                  ? 'Matched by its exact text: the existing item is part of this text, so this item may combine it with others.'
                  : 'Matched by its exact text: the existing item says exactly this.'}{' '}
              The document was read differently from when that item was written, so its identity could not be matched another way.
            </p>
          )}
        </Disclosure>
      )}

      {proposedSkip && (
        <FieldCompare
          proposed={proposed}
          proposedLabel={`Proposed · ${proposed.customerId ?? 'no Customer ID'}`}
          existing={existing}
          existingId={matchId}
          similarity={entry.similarity}
        />
      )}

      {overridden && entry.duplicateOverride && (
        <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-ink-3">
          <li>{entry.duplicateOverride.linkTree ? "Linked into this job's tree" : "Not linked into this job's tree"}</li>
          {entry.duplicateOverride.relateToExisting && <li>Related to work item {matchId}</li>}
        </ul>
      )}

      {error && !open && <Alert severity="error">{error}</Alert>}
      {canDecide && (
        <div className="flex flex-wrap gap-2">
          {needsApproval && onApproveSkip && (
            <Button size="sm" variant={approvedSkip ? 'ghost' : 'primary'} onClick={() => void setApproval(!approvedSkip)} disabled={working}>
              {working && <Spinner />}
              {approvedSkip ? 'Take back approval' : 'Approve skip'}
            </Button>
          )}
          {overridden ? (
            <Button size="sm" variant="outline" onClick={() => void undo()} disabled={working}>
              {working ? <Spinner /> : <Undo2 className="h-3.5 w-3.5" aria-hidden="true" />}
              Undo
            </Button>
          ) : (
            <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
              Create as new item…
            </Button>
          )}
        </div>
      )}

      <Dialog
        open={open}
        onOpenChange={(next) => !working && setOpen(next)}
        maxWidthClassName="max-w-[480px]"
        title="Create as a new item?"
        description={`A new work item is created with this content. The existing item ${matchId} is not changed, so its links and attachments stay as they are.`}
        footer={
          <>
            <span className="ml-auto" />
            <Button variant="ghost" onClick={() => setOpen(false)} disabled={working}>
              Cancel
            </Button>
            <Button onClick={() => void confirm()} disabled={working}>
              {working && <Spinner />}
              Create as new item
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-3">
          <label className="flex cursor-pointer items-start gap-2.5 text-sm text-ink-1">
            <Checkbox checked={linkTree} onCheckedChange={setLinkTree} ariaLabel="Link it into this job's tree" disabled={working} className="mt-0.5" />
            <span>
              Link it into this job's tree
              <span className="block text-xs text-ink-3">To its parent, and its children to it. Turn off to create it on its own.</span>
            </span>
          </label>
          <label className="flex cursor-pointer items-start gap-2.5 text-sm text-ink-1">
            <Checkbox checked={relate} onCheckedChange={setRelate} ariaLabel={`Also link it to work item ${matchId} as Related`} disabled={working} className="mt-0.5" />
            <span>
              Also link it to work item {matchId} as Related
              <span className="block text-xs text-ink-3">A Related link on the new item, so the two can be found from each other.</span>
            </span>
          </label>
          {error && <Alert severity="error">{error}</Alert>}
        </div>
      </Dialog>
    </div>
  );
}
