import { useMemo } from 'react';
import type { ExistingItem } from '../api/jobs';
import { diffSideBySide, type DiffToken } from '../lib/lcsDiff';
import { cn } from '../lib/cn';
import { Chip } from '../ui/Chip';

// Compare, field by field (plan decision 12): a proposed item next to the existing work item it matches, read from Azure DevOps. Six fields;
// differing words are marked on both sides with the same word diff and mark as ComparePair (lib/lcsDiff). A field Azure DevOps did not
// return is "not read", never guessed, and never counted as differing. Text only: descriptions are read as text, never rendered as HTML.

export interface ProposedFields {
  title: string;
  description: string;
  customerId: string | null;
  type: string;
  areaPath: string | null;
  // The parent's title in this job; null when the item is top level.
  parent: string | null;
}

export type FieldStatus = 'same' | 'differs' | 'not read';

export interface FieldRow {
  label: string;
  left: string;
  // null: not read from Azure DevOps.
  right: string | null;
  status: FieldStatus;
  diff: { left: DiffToken[]; right: DiffToken[] } | null;
}

const BLOCK_END = /<\/(p|div|li|h[1-6]|tr|table|ul|ol)>|<br\s*\/?>/gi;

function textOf(value: string | null): string | null {
  if (value === null) return null;
  if (!/[<&]/.test(value) || typeof DOMParser === 'undefined') return value.trim();
  const doc = new DOMParser().parseFromString(value.replace(BLOCK_END, '$&\n'), 'text/html');
  return (doc.body.textContent ?? '')
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
}

const norm = (value: string) => value.replace(/\s+/g, ' ').trim();

export function compareFields(proposed: ProposedFields, existing: ExistingItem | null): { rows: FieldRow[]; differ: number; overlap: number | null } {
  const parentOf = (item: ExistingItem): string | null => (item.parentTitle ?? (item.parentId !== null ? `WI-${item.parentId}` : null));
  const pairs: [string, string | null, string | null][] = [
    ['Title', proposed.title, existing?.title ?? null],
    ['Description', textOf(proposed.description), textOf(existing?.description ?? null)],
    ['Customer ID', proposed.customerId, existing?.customerId ?? null],
    ['Work item type', proposed.type, existing?.type ?? null],
    ['Area path', proposed.areaPath, existing?.areaPath ?? null],
    ['Parent', proposed.parent, existing ? parentOf(existing) : null],
  ];
  let overlap: number | null = null;
  const rows = pairs.map(([label, rawLeft, right]): FieldRow => {
    const left = rawLeft ?? '';
    if (right === null) return { label, left, right, status: 'not read', diff: null };
    const sameText = norm(left) === norm(right);
    const words = diffSideBySide(left, right);
    if (label === 'Description') overlap = Math.round(words.similarity * 100);
    return { label, left, right, status: sameText ? 'same' : 'differs', diff: sameText || words.mode === 'plain' ? null : { left: words.left, right: words.right } };
  });
  return { rows, differ: rows.filter((row) => row.status === 'differs').length, overlap };
}

function Tokens({ tokens }: { tokens: DiffToken[] }): React.ReactElement {
  return (
    <>
      {tokens.map((token, index) =>
        token.op === 'same' ? (
          <span key={index}>{token.text}</span>
        ) : (
          <mark key={index} className="rounded-sm bg-warning-soft px-0.5 font-semibold text-warning-ink underline decoration-warning underline-offset-2">
            {token.text}
          </mark>
        ),
      )}
    </>
  );
}

const NOT_READ = <span className="italic text-ink-3">not read</span>;

export function FieldCompare({
  proposed,
  proposedLabel,
  existing,
  existingId,
  similarity,
}: {
  proposed: ProposedFields;
  proposedLabel: string;
  // null: the item was not read (every field shows "not read").
  existing: ExistingItem | null;
  // The matched id, for the heading when the item was not read.
  existingId?: number;
  similarity: number | null;
}): React.ReactElement {
  const { rows, differ, overlap } = useMemo(() => compareFields(proposed, existing), [proposed, existing]);
  const id = existing?.id ?? existingId;
  const name = `WI-${id ?? '?'}`;
  const meaning = similarity === null ? 'not recorded' : `${Math.round(similarity * 100)}%`;
  return (
    <div className="flex flex-col gap-2">
      <table aria-label={`Field by field: this file vs ${name}`} className="w-full table-fixed border-collapse text-xs">
        <thead>
          <tr className="text-left text-meta text-ink-3">
            <th scope="col" className="w-[120px] py-1.5 pr-2 font-semibold">
              Field
            </th>
            <th scope="col" className="py-1.5 pr-2 font-semibold">
              {proposedLabel}
            </th>
            <th scope="col" className="py-1.5 pr-2 font-semibold">
              {name} in Azure DevOps
            </th>
            <th scope="col" className="w-[76px] py-1.5 font-semibold">
              <span className="sr-only">Same or differs</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.label} aria-label={`${row.label}: ${row.status}`} className="border-t border-hairline align-top">
              <th scope="row" className="py-2 pr-2 text-left font-semibold text-ink-2">
                {row.label}
              </th>
              <td className="py-2 pr-2 break-words whitespace-pre-wrap text-ink-1">{row.right === null ? row.left || NOT_READ : row.diff ? <Tokens tokens={row.diff.left} /> : row.left}</td>
              <td className="py-2 pr-2 break-words whitespace-pre-wrap text-ink-1">{row.right === null ? NOT_READ : row.diff ? <Tokens tokens={row.diff.right} /> : row.right}</td>
              <td className="py-2">
                <Chip
                  className={cn(
                    row.status === 'same' && 'bg-ok-soft text-ok-ink',
                    row.status === 'differs' && 'bg-warning-soft text-warning-ink',
                    row.status === 'not read' && 'bg-surface-alt text-ink-2',
                  )}
                >
                  {row.status === 'same' ? 'Same' : row.status === 'differs' ? 'Differs' : 'not read'}
                </Chip>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="text-meta text-ink-3">
        Meaning similarity {meaning} · Word overlap {overlap === null ? 'not counted' : `${overlap}%`} (description) · {differ} of {rows.length} fields differ
      </p>
      <p className="text-meta text-ink-3">
        Differing words are underlined on both sides. Meaning similarity compares title and text by meaning; word overlap is the share of identical words.
      </p>
    </div>
  );
}
