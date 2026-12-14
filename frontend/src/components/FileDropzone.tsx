import { useRef, useState } from 'react';
import { CircleCheck, TriangleAlert } from 'lucide-react';
import { cn } from '../lib/cn';
import { DropBoxPrompt } from './DropBoxPrompt';
import { Spinner } from '../ui/Spinner';
import { JOB_FILE_EXTENSIONS, JOB_FILE_TYPE_LABELS } from '../utils/extension';

const ACCEPTED_EXTENSIONS = JOB_FILE_EXTENSIONS;
const SUPPORTED_TYPES = JOB_FILE_TYPE_LABELS;

// Idle/dragging were the only two states this ever had -- the multi-second
// gap between a drop and either a toast (failure) or the parsed stat tiles
// filling in (success) previously had zero visual feedback inside the
// dropzone itself, the exact "I dropped a file and nothing happened" gap
// this fixes. `parsing`/`parsed`/`error` are controlled by the caller
// (NewJobWizard.tsx owns the real previewJob() call and its outcome);
// `isDragging` stays internal since it's pure pointer/drag-event UI state
// with no meaning outside this component.
export type FileDropzoneStatus = 'idle' | 'parsing' | 'parsed' | 'error';

function formatMegabytes(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  return `${mb >= 10 ? Math.round(mb) : Math.round(mb * 10) / 10} MB`;
}

export function FileDropzone({
  onFileSelected,
  status = 'idle',
  fileName,
  errorMessage,
  maxBytes,
}: {
  onFileSelected: (file: File) => void;
  // Plan S7 (D5): the server's upload limit (GET /jobs/config). Unknown (undefined) states no size and lets the server decide.
  maxBytes?: number | null;
  status?: FileDropzoneStatus;
  // Only meaningful for 'parsing'/'parsed'/'error' -- idle has no file yet.
  fileName?: string | null;
  errorMessage?: string | null;
}): React.ReactElement {
  const [isDragging, setIsDragging] = useState(false);
  const [tooLarge, setTooLarge] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const limitWords = maxBytes ? `up to ${formatMegabytes(maxBytes)}` : undefined;

  function handleFiles(files: FileList | null): void {
    const file = files?.[0];
    if (!file) return;
    if (maxBytes && file.size > maxBytes) {
      // Refused here with the same limit the server applies, before the file is sent.
      setTooLarge(`${file.name} is ${formatMegabytes(file.size)}; files ${limitWords} can be used. Nothing was uploaded.`);
      return;
    }
    setTooLarge(null);
    onFileSelected(file);
  }

  return (
    <div
      role="button"
      tabIndex={0}
      aria-label="Choose a requirements document"
      aria-busy={status === 'parsing'}
      onClick={() => inputRef.current?.click()}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          inputRef.current?.click();
        }
      }}
      onDragOver={(event) => {
        event.preventDefault();
        setIsDragging(true);
      }}
      onDragLeave={() => setIsDragging(false)}
      onDrop={(event) => {
        event.preventDefault();
        setIsDragging(false);
        handleFiles(event.dataTransfer.files);
      }}
      data-dragging={isDragging || undefined}
      className={cn(
        'group flex flex-1 cursor-pointer flex-col items-center justify-center gap-2 rounded-md border-[1.5px] border-dashed bg-surface p-8 text-center transition-colors duration-fast ease-out',
        isDragging && 'border-accent bg-accent-soft',
        // `.liftable` (§6/§7, Surface category -- this component is named
        // explicitly in its table) supplies the shared hover lift/shadow;
        // the old hand-spelled raw-hex background tint is gone, not
        // replaced -- `.liftable` communicates hover via elevation, not a
        // background shift, same as every other migrated Surface element.
        // Scoped to idle/parsed only, matching where hover already applied
        // -- parsing/error deliberately stay non-interactive-looking.
        !isDragging && status === 'idle' && 'liftable border-hairline-strong hover:border-accent-soft-border',
        !isDragging && status === 'parsing' && 'cursor-wait border-hairline-strong',
        !isDragging && status === 'parsed' && 'liftable border-ok-border bg-ok-soft/40 hover:border-accent-soft-border',
        !isDragging && status === 'error' && 'border-danger-border bg-danger-soft/40',
      )}
    >
      {status === 'parsing' ? (
        <>
          <Spinner className="h-6 w-6 text-accent" />
          <span className="text-sm font-semibold">Parsing {fileName ?? 'document'}…</span>
          <span className="text-xs text-ink-3">This only reads the document's structure — no analysis yet.</span>
        </>
      ) : status === 'parsed' ? (
        <>
          <CircleCheck className="h-6 w-6 text-ok" />
          <span className="text-sm font-semibold">{fileName}</span>
          <span className="text-xs text-ink-3">Parsed — drop another file here to replace it</span>
        </>
      ) : status === 'error' ? (
        <>
          <TriangleAlert className="h-6 w-6 text-danger" />
          <span className="text-sm font-semibold text-danger-ink">{errorMessage ?? 'Failed to parse this document'}</span>
          <span className="text-xs text-ink-3">Drop it again, or try a different file</span>
        </>
      ) : (
        <DropBoxPrompt title="Drop your requirements document" dragging={isDragging} choose="Choose a file" hint={limitWords} extensions={SUPPORTED_TYPES} />
      )}
      {tooLarge && (
        <span role="alert" className="text-xs font-medium text-danger-ink" data-testid="file-too-large">
          {tooLarge}
        </span>
      )}
      <input
        ref={inputRef}
        type="file"
        hidden
        aria-label="Upload requirements document"
        accept={ACCEPTED_EXTENSIONS}
        onChange={(event) => handleFiles(event.target.files)}
      />
    </div>
  );
}
