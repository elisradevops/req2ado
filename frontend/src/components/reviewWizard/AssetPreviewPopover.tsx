import { useId, useRef, useState, type ReactNode } from 'react';
import { ChevronLeft, ChevronRight, X } from 'lucide-react';
import { Popover, PopoverClose, PopoverContent, PopoverTrigger } from '../../ui/Popover';
import { Chip } from '../../ui/Chip';
import { DescriptionMarkdown } from '../../ui/Markdown';
import { FigureImage } from '../FigureImage';
import { TONE_CHIP } from './wizardVisuals';

// The preview of a figure or table in "Figures and tables to place" (plan decision 17): the row's thumbnail is the trigger of a Radix Popover
// beside it, with the image or the rendered table, "N of M" and Previous / Next over the step's open rows. Opening it never ticks the row.
// Esc, a click outside, X or scrolling the list close it, and focus goes back to the thumbnail; Previous / Next keep focus in the preview.
// Outside the wizard (the item's Figures, the figure descriptions) it previews one figure: no "N of M", no Previous / Next, no reason line.

export interface PreviewAsset {
  id: string;
  kind: 'figure' | 'table';
  title: string;
  why?: string;
  // Where it is in the file: "Page 11 · under "Grinding"" (only the parts the file gave).
  place?: string;
  tableHtml: string | null;
}

const NAV_BUTTON =
  'grid h-7 w-7 flex-none place-items-center rounded-sm text-ink-2 transition-colors duration-fast hover:bg-surface-alt hover:text-ink-1 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent';

export function AssetPreviewPopover({
  jobId,
  asset,
  open,
  position,
  onOpenChange,
  onPrevious,
  onNext,
  keepFocus = () => false,
  triggerClassName,
  children,
}: {
  jobId: string;
  asset: PreviewAsset;
  open: boolean;
  // 1-based place of this asset among the step's open rows; absent when there is no list to step through.
  position?: { index: number; count: number };
  onOpenChange: (open: boolean) => void;
  onPrevious?: () => void;
  onNext?: () => void;
  // True while another preview takes over (Previous / Next): then closing this one leaves focus where it is.
  keepFocus?: () => boolean;
  // The thumbnail button's own size and frame, when it is not the wizard row's 88 × 56 tile.
  triggerClassName?: string;
  // The thumbnail's picture.
  children: ReactNode;
}): React.ReactElement {
  const titleId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <button
          ref={triggerRef}
          type="button"
          aria-label={`View ${asset.title}`}
          title="View larger"
          className={
            triggerClassName ??
            'relative grid h-14 w-[88px] flex-none cursor-zoom-in place-items-center overflow-hidden rounded-sm border border-hairline bg-surface-alt focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent'
          }
        >
          {children}
          <span aria-hidden="true" className="absolute right-1 bottom-1 grid h-5 w-5 place-items-center rounded-sm border border-hairline-strong bg-surface text-ink-2">
            <svg viewBox="0 0 24 24" className="h-3 w-3" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M11 4a7 7 0 1 0 0 14a7 7 0 1 0 0-14 M21 21l-5-5 M11 8v6 M8 11h6" />
            </svg>
          </span>
        </button>
      </PopoverTrigger>
      <PopoverContent
          side="right"
          align="center"
          aria-labelledby={titleId}
          data-asset-preview=""
          // Radix leaves focus where it is after a click outside a non-modal popover; the preview always gives it back to its thumbnail.
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (!keepFocus()) triggerRef.current?.focus();
          }}
          className="flex max-h-[calc(100vh-32px)] w-[560px] flex-col overflow-hidden shadow-dock"
        >
          <div className="flex items-center gap-2 border-b border-hairline px-3 py-2.5">
            <Chip className={TONE_CHIP.info}>{asset.kind === 'figure' ? 'Figure' : 'Table'}</Chip>
            <span id={titleId} className="min-w-0 flex-1 break-words text-sm font-semibold text-ink-1">
              {asset.title}
            </span>
            {position && (
              <>
                <span className="font-mono text-meta text-ink-3">{`${position.index} of ${position.count}`}</span>
                <button type="button" className={NAV_BUTTON} aria-label="Previous figure or table" disabled={position.index <= 1} onClick={onPrevious}>
                  <ChevronLeft className="h-4 w-4" aria-hidden="true" />
                </button>
                <button type="button" className={NAV_BUTTON} aria-label="Next figure or table" disabled={position.index >= position.count} onClick={onNext}>
                  <ChevronRight className="h-4 w-4" aria-hidden="true" />
                </button>
              </>
            )}
            <PopoverClose className={NAV_BUTTON} aria-label="Close preview">
              <X className="h-4 w-4" aria-hidden="true" />
            </PopoverClose>
          </div>
          <div className="min-h-0 overflow-auto overscroll-contain bg-surface-alt p-3">
            <div className="overflow-hidden rounded-md border border-hairline bg-surface p-2 text-sm">
              {asset.kind === 'figure' ? (
                <FigureImage jobId={jobId} figureId={asset.id} active={open} alt={asset.title} fill />
              ) : asset.tableHtml ? (
                <DescriptionMarkdown>{asset.tableHtml}</DescriptionMarkdown>
              ) : (
                <p className="text-ink-3">The table could not be shown.</p>
              )}
            </div>
          </div>
          {(asset.place || asset.why) && (
            <div className="flex flex-col gap-0.5 border-t border-hairline px-3 py-2 text-meta text-ink-3">
              {asset.place && <p className="text-ink-2">{asset.place}</p>}
              {asset.why && <p>{asset.why}</p>}
            </div>
          )}
      </PopoverContent>
    </Popover>
  );
}

// One figure's preview outside the wizard (decision 17: the item's Figures and the figure descriptions open the same popover). The
// thumbnail keeps its own size; the zoom badge says it opens.
export function FigurePreview({ jobId, figureId, title, children }: { jobId: string; figureId: string; title: string; children: ReactNode }): React.ReactElement {
  const [open, setOpen] = useState(false);
  return (
    <AssetPreviewPopover
      jobId={jobId}
      asset={{ id: figureId, kind: 'figure', title, tableHtml: null }}
      open={open}
      onOpenChange={setOpen}
      triggerClassName="relative block flex-none cursor-zoom-in rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
    >
      {children}
    </AssetPreviewPopover>
  );
}
