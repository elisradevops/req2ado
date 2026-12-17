import { useEffect, useState } from 'react';
import { ChevronRight, Columns3 } from 'lucide-react';
import type { CustomerCodeColumn, CustomerCodeRule, CustomerCodeStudy } from '../api/jobs';
import { Button } from '../ui/Button';
import { Dialog } from '../ui/Dialog';
import { cn } from '../lib/cn';
import { bestChoosable, columnOf, looksLikeOwnId, rowsWithoutCode, ruleFor, shapeIndexOf, shapesOf } from '../utils/customerCode';
import { plural } from '../utils/plural';

// "Customer code column" (the approved mockup, 2026-12-17): a side panel to choose which column of the file holds the customer's requirement code.
// Every column that could is listed with how many rows have a code, the shape found and a real cell. The column that is each row's own ID is
// shown but cannot be chosen. Nothing changes until "Use this column".

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  study: CustomerCodeStudy;
  /** The current choice, or null when none was made yet (the panel starts from the best column). */
  rule: CustomerCodeRule | null;
  onUse: (rule: CustomerCodeRule) => void;
}

function Cell({ sample }: { sample: CustomerCodeColumn['samples'][number] }): React.ReactElement {
  return (
    <span dir="auto" className="block rounded-sm border border-hairline bg-canvas px-2 py-1 font-mono text-xs text-ink-2 [overflow-wrap:anywhere]">
      {sample.text.slice(0, sample.start)}
      <span className="rounded-sm bg-accent-soft px-0.5 font-semibold text-ink-1">{sample.text.slice(sample.start, sample.end)}</span>
      {sample.text.slice(sample.end)}
    </span>
  );
}

export function CustomerCodePanel({ open, onOpenChange, study, rule, onUse }: Props): React.ReactElement {
  const initial = columnOf(study, rule)?.label ?? bestChoosable(study)?.label ?? null;
  const [picked, setPicked] = useState<string | null>(initial);
  const [rowsOpen, setRowsOpen] = useState(false);
  const [shapePicked, setShapePicked] = useState(0);
  // Each opening starts from what is chosen now: a cancelled pick is not remembered.
  useEffect(() => {
    if (open) {
      setPicked(initial);
      setRowsOpen(false);
      const current = columnOf(study, rule);
      setShapePicked(current ? shapeIndexOf(current, rule) : 0);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reset only when the panel opens
  }, [open]);

  const chosen = study.details.columns.find((c) => c.label === picked) ?? null;
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="Customer code column"
      placement="right"
      footer={
        <>
          <Button variant="ghost" onClick={() => onOpenChange(false)} className="ml-auto">
            Cancel
          </Button>
          <Button
            disabled={!chosen}
            onClick={() => {
              if (!chosen) return;
              onUse(ruleFor(chosen, true, shapePicked));
              onOpenChange(false);
            }}
          >
            Use this column
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4 pb-2 text-sm" data-testid="customer-code-panel">
        <div role="radiogroup" aria-label="Where is the customer’s requirement code?" className="flex flex-col gap-2">
          <p className="text-xs font-semibold text-ink-2">Where is the customer’s requirement code?</p>
          {study.details.columns.map((column) => {
            const ownId = looksLikeOwnId(column);
            const selected = picked === column.label;
            const sample = column.samples[0];
            return (
              <label
                key={column.label}
                data-testid={`customer-code-option-${column.label}`}
                className={cn(
                  'flex items-start gap-3 rounded-md border px-3.5 py-3',
                  'cursor-pointer',
                  selected ? 'border-accent-soft-border bg-accent-soft' : 'border-hairline-strong bg-surface hover:border-ink-3',
                )}
              >
                <input
                  type="radio"
                  name="customer-code-column"
                  checked={selected}
                  onChange={() => {
                    setPicked(column.label);
                    setRowsOpen(false);
                    setShapePicked(0);
                  }}
                  className="mt-0.5 accent-accent"
                />
                <span className="flex min-w-0 flex-1 flex-col gap-1.5">
                  <span className="flex items-baseline justify-between gap-3">
                    <span dir="auto" className="font-semibold text-ink-1">
                      {column.label}
                    </span>
                    <span className="flex-none tabular-nums text-ink-3">
                      {column.with_code} of {plural(column.rows, 'row')}
                    </span>
                  </span>
                  <span className="text-ink-2">{column.shape.words}</span>
                  {sample && <Cell sample={sample} />}
                  {selected && column.other_shapes.length > 0 && (
                    <span role="radiogroup" aria-label="Which shape to read" className="mt-1 flex flex-col gap-1 border-t border-hairline pt-2 text-xs text-ink-2">
                      <span className="font-semibold">Codes in this column take more than one shape. Read:</span>
                      {shapesOf(column).map((shape, index) => (
                        <span
                          key={shape.signature + index}
                          className="flex cursor-pointer items-center gap-2"
                          onClick={(event) => {
                            event.preventDefault();
                            setShapePicked(index);
                          }}
                        >
                          <input
                            type="radio"
                            name={`customer-code-shape-${column.label}`}
                            aria-label={shape.words}
                            checked={shapePicked === index}
                            onChange={() => setShapePicked(index)}
                            className="accent-accent"
                          />
                          <span>{shape.words}</span>
                          <span className="font-mono text-ink-3">e.g. {shape.example}</span>
                          <span className="tabular-nums text-ink-3">({shape.count})</span>
                        </span>
                      ))}
                    </span>
                  )}
                  {ownId && (
                    <span className="text-xs text-ink-3">
                      The code is the whole cell, so this is probably each row’s own ID. Choose it only if these are the customer’s codes.
                    </span>
                  )}
                </span>
              </label>
            );
          })}
        </div>
        {chosen && chosen.rows - chosen.with_code > 0 && (
          <div>
            <button
              type="button"
              aria-expanded={rowsOpen}
              onClick={() => setRowsOpen((value) => !value)}
              className="flex items-center gap-1.5 rounded-sm text-sm text-ink-1 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
            >
              <ChevronRight className={cn('h-4 w-4 flex-none text-ink-3 transition-transform duration-fast ease-out', rowsOpen && 'rotate-90')} aria-hidden="true" />
              <span>
                {rowsWithoutCode(chosen.rows - chosen.with_code)}. {chosen.rows - chosen.with_code === 1 ? 'It is' : 'They are'} created without a link.
              </span>
            </button>
            {rowsOpen && (
              <ul className="mt-1 ml-5.5 divide-y divide-hairline rounded-sm border border-hairline bg-surface">
                {chosen.no_code.map((row) => (
                  <li key={row.row} className="flex gap-4 px-3 py-1.5 text-xs">
                    <span className="w-14 flex-none tabular-nums text-ink-3">Row {row.row}</span>
                    <span dir="auto" className="min-w-0 font-mono text-ink-2 [overflow-wrap:anywhere]">
                      {row.text}
                    </span>
                  </li>
                ))}
                {chosen.no_code_more > 0 && <li className="px-3 py-1.5 text-xs text-ink-3">and {chosen.no_code_more} more</li>}
              </ul>
            )}
          </div>
        )}
        <p className="flex items-start gap-2 text-xs text-ink-3">
          <Columns3 className="mt-0.5 h-3.5 w-3.5 flex-none" aria-hidden="true" />
          <span>The code is only used to find the customer’s requirement. Each row keeps its own Customer ID.</span>
        </p>
      </div>
    </Dialog>
  );
}
