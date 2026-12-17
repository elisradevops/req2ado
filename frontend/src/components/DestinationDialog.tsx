import { useState } from 'react';
import type { ExternalParentCandidate } from '../api/ado';
import { changeJobDestination } from '../api/jobs';
import { Alert } from '../ui/Alert';
import { Button } from '../ui/Button';
import { Dialog } from '../ui/Dialog';
import { AreaPathPicker } from './AreaPathPicker';
import { ParentWorkItemPicker, type ParentPlacementMode } from './ParentWorkItemPicker';

// Plan S6: where the items land changes on the job page, without reading the file again. The parent can change until the write; the area
// path only before review is ready (owner decision D6: in review the duplicate check was made for it). The project never changes here.
export interface DestinationDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  jobId: string;
  status: string;
  project: string;
  areaPath: string;
  parent: ExternalParentCandidate | null;
  fileName: string | null;
  destinationVersion: number;
  onChanged: (result: { restarted: boolean }) => void;
}

export function areaPathEditable(status: string): boolean {
  return status === 'pending' || status === 'running' || status === 'failed' || status === 'cancelled';
}

export function DestinationDialog(props: DestinationDialogProps): React.ReactElement {
  const { open, onOpenChange, jobId, status, project, fileName, destinationVersion, onChanged } = props;
  const [areaPath, setAreaPath] = useState(props.areaPath);
  const [mode, setMode] = useState<ParentPlacementMode>(props.parent ? 'attach' : 'top_level');
  const [parent, setParent] = useState<ExternalParentCandidate | null>(props.parent);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const nextParentId = mode === 'attach' ? (parent?.id ?? null) : null;
  const parentChanged = nextParentId !== (props.parent?.id ?? null);
  const areaChanged = areaPath !== props.areaPath;
  const incomplete = mode === 'attach' && !parent;

  async function save(): Promise<void> {
    setSaving(true);
    setError(null);
    try {
      const result = await changeJobDestination(jobId, {
        destinationVersion,
        ...(parentChanged ? { parentWorkItemId: nextParentId } : {}),
        ...(areaChanged ? { areaPath } : {}),
      });
      onChanged({ restarted: result.restarted });
      onOpenChange(false);
    } catch (err: unknown) {
      const data = (err as { response?: { data?: { message?: unknown } } })?.response?.data;
      setError(typeof data?.message === 'string' ? data.message : 'Could not change where the items land. Nothing changed.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="Where the items land"
      maxWidthClassName="max-w-[600px]"
      description={
        status === 'diff_ready'
          ? 'A new parent keeps your review decisions. Approve the write again after the change.'
          : 'The file is not read again for this change.'
      }
      footer={
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button onClick={() => void save()} disabled={saving || incomplete || (!parentChanged && !areaChanged)} data-testid="save-destination">
            {saving ? 'Saving…' : 'Save'}
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-3">
        <p className="text-xs text-ink-2">
          Team project: <span className="font-medium text-ink-1">{project}</span> (fixed after Start; start a new job for another project).
        </p>
        {areaPathEditable(status) ? (
          <AreaPathPicker value={areaPath} onChange={setAreaPath} project={project} />
        ) : (
          <p className="text-xs text-ink-2" data-testid="area-path-fixed">
            Area path: <span className="font-medium text-ink-1">{props.areaPath}</span>. In review it is fixed, because the duplicate check was made for it.
          </p>
        )}
        <ParentWorkItemPicker project={project} areaPath={areaPath} fileName={fileName} mode={mode} onModeChange={setMode} value={parent} onChange={setParent} />
        {error && (
          <Alert severity="error" data-testid="destination-error">
            {error}
          </Alert>
        )}
      </div>
    </Dialog>
  );
}
