import { useState } from 'react';
import { Layers } from 'lucide-react';
import { Alert } from '../ui/Alert';
import { Button } from '../ui/Button';
import { Dialog } from '../ui/Dialog';
import { Spinner } from '../ui/Spinner';

// The items proposed to be skipped because they match existing work items, while the reviewer has not approved them. A match is a
// similarity judgment, so nothing is skipped on it alone: Write stays blocked (here and on the server) until each one is approved, created
// as a new item, or left out. Approving all of them at once is offered, with the exact count it covers, behind a confirmation.

interface Props {
  // The unapproved skips, in tree order. Exactly these are sent when the reviewer approves them all.
  localIds: string[];
  onShow: () => void;
  onApproveAll: (localIds: string[]) => Promise<void>;
}

export function DuplicateSkipApprovals({ localIds, onShow, onApproveAll }: Props): React.ReactElement | null {
  const [open, setOpen] = useState(false);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Frozen when the dialog opens: the count the reviewer confirms is the set that is sent, even if the list changes meanwhile.
  const [confirming, setConfirming] = useState<string[]>([]);
  if (localIds.length === 0) return null;

  const count = localIds.length;
  const noun = (n: number): string => (n === 1 ? 'item' : 'items');

  async function approve(): Promise<void> {
    if (working) return;
    setWorking(true);
    setError(null);
    try {
      await onApproveAll(confirming);
      setOpen(false);
    } catch {
      setError('The skips were not approved. Nothing changed. Try again.');
    } finally {
      setWorking(false);
    }
  }

  return (
    <section
      aria-label="Skips to approve"
      className="flex flex-col gap-2 rounded-md border border-warning-border bg-warning-soft p-3 text-sm"
      data-testid="duplicate-skip-approvals"
    >
      <p className="flex items-center gap-2 font-semibold text-warning-ink">
        <Layers className="h-4 w-4 flex-none" aria-hidden="true" />
        {count} {noun(count)} will not be created until you approve the skip
      </p>
      <p className="text-ink-2">
        Each one matches an existing work item. A match is a similarity judgment, not proof, so Write stays blocked until you approve each
        skip, create the item as new, or leave it out.
      </p>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" onClick={onShow}>
          Show them
        </Button>
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            setConfirming([...localIds]);
            setError(null);
            setOpen(true);
          }}
        >
          Approve all {count} skips…
        </Button>
      </div>
      <Dialog
        open={open}
        onOpenChange={(next) => !working && setOpen(next)}
        maxWidthClassName="max-w-[480px]"
        title={`Approve skipping ${confirming.length} ${noun(confirming.length)}?`}
        description={`These ${confirming.length} ${noun(confirming.length)} will not be created in Azure DevOps. The existing work items they match are not changed. You can take an approval back on each item until you write.`}
        footer={
          <>
            <span className="ml-auto" />
            <Button variant="ghost" onClick={() => setOpen(false)} disabled={working}>
              Cancel
            </Button>
            <Button onClick={() => void approve()} disabled={working}>
              {working && <Spinner />}
              Approve {confirming.length} {confirming.length === 1 ? 'skip' : 'skips'}
            </Button>
          </>
        }
      >
        {error && <Alert severity="error">{error}</Alert>}
      </Dialog>
    </section>
  );
}
