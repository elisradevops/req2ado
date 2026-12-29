import {
  Ban,
  Check,
  CircleMinus,
  CopyCheck,
  GitCompare,
  Heading,
  History,
  Link,
  ListChecks,
  Paperclip,
  Plus,
  SearchX,
  SkipForward,
  Split,
  SquareArrowOutUpRight,
  Table2,
  Tag,
  TriangleAlert,
  Unlink,
  Wrench,
  type LucideIcon,
} from 'lucide-react';
import { cn } from '../../lib/cn';
import { Button } from '../../ui/Button';
import type { WizardPhaseId, WizardStepId } from '../../utils/reviewWizard';
import type { DecisionKind, MeaningTone } from './wizardLabels';

// The wizard's icons and colours (decisions 2, 4 and 14): a phase's colour is carried by its icon only, never a fill; progress is accent,
// and ok once done. Meaning colours live on the decided chips.

export const PHASE_ICON: Record<WizardPhaseId, LucideIcon> = { 1: Wrench, 2: TriangleAlert, 3: ListChecks };
// Icon colour and soft tile per phase.
export const PHASE_TONE: Record<WizardPhaseId, { icon: string; tile: string }> = {
  1: { icon: 'text-danger', tile: 'bg-danger-soft border-danger-border' },
  2: { icon: 'text-warning', tile: 'bg-warning-soft border-warning-border' },
  3: { icon: 'text-info', tile: 'bg-info-soft border-info-border' },
};
export const DONE_TONE = { icon: 'text-ok', tile: 'bg-ok-soft border-ok-border' };

// A warning kind's own icon, whichever phase it is in; other kinds take the phase's.
const KIND_ICON: Record<string, LucideIcon> = {
  missing_source_reference: Tag,
  duplicate_customer_id: Tag,
  near_duplicate_kept: GitCompare,
  item_crosses_heading: Heading,
  headings_to_check: Heading,
  requirement_holds_others: Split,
};

export function stepIcon(id: WizardStepId): LucideIcon {
  if (id === 'skips') return CopyCheck;
  if (id === 'readWrong') return Split;
  const own = KIND_ICON[id.slice(id.indexOf(':') + 1)];
  if (own) return own;
  if (id === 'imported') return History;
  if (id === 'notChecked') return SearchX;
  if (id === 'customerLinks') return Link;
  if (id === 'figures') return Table2;
  if (id === 'final') return ListChecks;
  if (id.startsWith('warn:')) return GitCompare;
  return Wrench;
}
export const DoneIcon = Check;

// The rail's short step names (prototype SHORT_NAME); a warning kind's step keeps its own title.
const SHORT: Partial<Record<WizardStepId, string>> = {
  imported: 'Imported before',
  notChecked: 'Not checked by ID',
  customerLinks: 'Customer links',
  figures: 'Figures and tables',
  skips: 'Already in Azure DevOps',
  readWrong: 'Read wrong',
  final: 'All items, riskiest first',
};
export function shortStepName(id: WizardStepId, title: string): string {
  return SHORT[id] ?? title;
}

// The status chip triples of the kit (StatusChip, DESIGN.md §7).
export const TONE_CHIP: Record<MeaningTone | 'warning', string> = {
  ok: 'bg-ok-soft text-ok-ink border border-ok-border',
  info: 'bg-info-soft text-info-ink border border-info-border',
  danger: 'bg-danger-soft text-danger-ink border border-danger-border',
  warning: 'bg-warning-soft text-warning-ink border border-warning-border',
  neutral: 'bg-surface-alt text-ink-2 border border-hairline',
};

// A progress ring with the percent in it (decision 2): accent, ok at 100%. `size` is the outer diameter in px.
export function ProgressRing({ pct, label, size = 44 }: { pct: number; label: string; size?: number }): React.ReactElement {
  const stroke = size >= 40 ? 4 : 3;
  const radius = (size - stroke) / 2;
  const length = 2 * Math.PI * radius;
  const done = pct >= 100;
  return (
    <span role="img" aria-label={`${pct}% · ${label}`} className="relative inline-grid flex-none place-items-center" style={{ width: size, height: size }}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true" className="-rotate-90">
        <circle cx={size / 2} cy={size / 2} r={radius} fill="none" strokeWidth={stroke} className="stroke-hairline" />
        <circle
          data-arc
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          strokeWidth={stroke}
          strokeLinecap="round"
          strokeDasharray={length}
          strokeDashoffset={length * (1 - Math.min(Math.max(pct, 0), 100) / 100)}
          className={cn(done ? 'stroke-ok' : 'stroke-accent', 'transition-[stroke-dashoffset] duration-base ease-out motion-reduce:transition-none')}
        />
      </svg>
      {/* "100%" does not fit inside the ring; a check says done (the name keeps the percent). */}
      {done ? (
        <Check data-done-check aria-hidden="true" className={cn('absolute text-ok', size >= 40 ? 'h-5 w-5' : 'h-4 w-4')} strokeWidth={3} />
      ) : (
        <span aria-hidden="true" className={cn('absolute font-semibold tabular-nums text-ink-1', size >= 40 ? 'text-xs' : 'text-micro')}>
          {pct}%
        </span>
      )}
    </span>
  );
}

// Each decision button's leading icon (prototype DECISION).
export const DECISION_ICON: Record<DecisionKind, LucideIcon> = {
  approve: SkipForward,
  create: Plus,
  reviewed: Check,
  keep: Check,
  approveFinal: Check,
  link: Link,
  nolink: Unlink,
  attach: Paperclip,
  notneeded: CircleMinus,
  exclude: Ban,
  excludeFinal: Ban,
  split: Split,
};

// "Details" opens the real item dialog (decisions 11, 13, 14): the tree's own icon and its aria-label.
export function DetailsButton({ title, onOpen, label = 'Details' }: { title: string; onOpen: (opener: HTMLElement) => void; label?: string }): React.ReactElement {
  return (
    <Button size="sm" variant="ghost" aria-label={`${label} for ${title}`} onClick={(event) => onOpen(event.currentTarget)}>
      <SquareArrowOutUpRight className="h-3.5 w-3.5" aria-hidden="true" />
      {label}
    </Button>
  );
}
