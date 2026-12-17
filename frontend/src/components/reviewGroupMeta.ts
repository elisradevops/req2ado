import { CircleCheck, Layers, ListChecks, ShieldAlert } from 'lucide-react';
import type { ReviewGroup } from '../utils/reviewQueue';

// The four review groups as the page shows them (DESIGN.md §11.5.1): a name, the written rule that decides membership (the chip's
// tooltip), an icon (never colour alone, §13) and the off/on tones of the filter chip. Owner-approved 2026-12-17: every chip is neutral at rest and
// an accent tint when selected; only the icon carries the group's severity colour.
export const REVIEW_GROUP_META: Record<
  ReviewGroup,
  { title: string; rule: string; icon: typeof ListChecks; iconClass: string; offClass: string; onClass: string }
> = {
  fix: {
    title: 'Fix before writing',
    rule: 'Open "Fix before writing" warnings. Each item needs a decision before you can write.',
    icon: ShieldAlert,
    iconClass: 'text-danger',
    offClass: 'border-hairline-strong bg-surface text-ink-2',
    onClass: 'border-accent-soft-border bg-accent-soft text-accent-ink',
  },
  check: {
    title: 'Check',
    rule: 'A low quality score, a review warning, or wording that strays from the source. Look at each one.',
    icon: ListChecks,
    iconClass: 'text-warning',
    offClass: 'border-hairline-strong bg-surface text-ink-2',
    onClass: 'border-accent-soft-border bg-accent-soft text-accent-ink',
  },
  clean: {
    title: 'Clean',
    rule: 'Nothing flagged. Approve them together after looking at a sample.',
    icon: CircleCheck,
    iconClass: 'text-ok',
    offClass: 'border-hairline-strong bg-surface text-ink-2',
    onClass: 'border-accent-soft-border bg-accent-soft text-accent-ink',
  },
  structure: {
    title: 'Structure',
    rule: 'Epics and Features. They are not scored, so they come last.',
    icon: Layers,
    iconClass: 'text-ink-3',
    offClass: 'border-hairline-strong bg-surface text-ink-2',
    onClass: 'border-accent-soft-border bg-accent-soft text-accent-ink',
  },
};
