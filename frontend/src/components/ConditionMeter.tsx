import { useId, useState } from 'react';
import { Check, ChevronDown, ChevronRight, HelpCircle, Minus, X } from 'lucide-react';
import { cn } from '../lib/cn';
import { categoryLabel } from '../utils/qualityCategories';

/** One thing a condition asks for, as the model read it. `needed` is false for a part the condition's own wording ("where needed") leaves out
 * for this item; `quote` is "" when no words of the item show it. */
export interface CheckPart {
  asks: string;
  quote: string;
  needed: boolean;
}

/** One result of grading by the rubric's checks (ingestion app.leveling.checks.grading): one per knowledge-base condition, with the words it
 * rests on. Every check is a question the AI model answers (owner rule, 2026-12-16): no reviewer, nothing pending in Azure DevOps. */
export interface QualityCheckResult {
  category: string;
  kind: 'judgment';
  question: string;
  // The knowledge-base condition it tests, its text and the documents stating it (absent on checks graded before conditions existed).
  conditionId?: string | null;
  condition?: string;
  source?: string;
  verdict: 'pass' | 'fail' | 'not_applicable' | 'uncertain' | 'unanswered';
  evidence: string;
  // Absent on checks graded before parts were kept.
  parts?: CheckPart[];
}

/** A category assessed without a grade (ingestion QualityCategoryStatus). */
export type QualityCategoryStatus = 'not_applicable' | 'insufficient_evidence';

export const COMPLETENESS = 'completeness_as_requirement';

/** How one condition stands, as a meter segment. */
export type SegmentState = 'met' | 'not_met' | 'not_judged';

export interface CategoryGrade {
  name: string;
  // conditions met ÷ conditions judged, in percent; null when nothing in it was judged.
  percent: number | null;
  met: number;
  judged: number;
  failed: number;
  status: QualityCategoryStatus | null;
  segments: SegmentState[];
  checks: QualityCheckResult[];
}

function segmentOf(verdict: QualityCheckResult['verdict']): SegmentState {
  if (verdict === 'pass') return 'met';
  if (verdict === 'fail') return 'not_met';
  return 'not_judged';
}

/** Every category of a check-graded item, in the order its checks come, with its grade: conditions met ÷ conditions judged (all met = 100%).
 * The server's category score is used when there is one; it is the same ratio. */
export function categoryGrades(
  checks: QualityCheckResult[],
  categoryScores: Record<string, number> | null | undefined,
  categoryStatus: Record<string, string> | null | undefined,
): CategoryGrade[] {
  const byCategory = new Map<string, QualityCheckResult[]>();
  for (const check of checks) byCategory.set(check.category, [...(byCategory.get(check.category) ?? []), check]);
  for (const name of Object.keys(categoryStatus ?? {})) if (!byCategory.has(name)) byCategory.set(name, []);
  return [...byCategory.entries()].map(([name, own]) => {
    const segments = own.map((c) => segmentOf(c.verdict));
    const met = segments.filter((s) => s === 'met').length;
    const failed = segments.filter((s) => s === 'not_met').length;
    const judged = met + failed;
    const server = categoryScores?.[name];
    const percent = server != null ? Math.round(server) : judged > 0 ? Math.round((met / judged) * 100) : null;
    return {
      name,
      percent,
      met,
      judged,
      failed,
      status: (categoryStatus?.[name] as QualityCategoryStatus | undefined) ?? null,
      segments: segments.length ? segments : ['not_judged'],
      checks: own,
    };
  });
}

type Tone = 'failing' | 'partial' | 'met' | 'none';

// A category's tone by its grade (owner, 2026-12-16: informative colour): below 50 failing, below 100 partly met, 100 met; no grade is neutral.
function toneOf(grade: CategoryGrade): Tone {
  if (grade.percent == null) return 'none';
  if (grade.percent >= 100 && grade.failed === 0) return 'met';
  return grade.percent < 50 ? 'failing' : 'partial';
}

// The grade's colour goes on its number only (owner, 2026-12-16: colour everywhere strained the eyes); the number says the grade itself.
const PERCENT_INK: Record<Tone, string> = { failing: 'text-danger-ink', partial: 'text-warning-ink', met: 'text-ok-ink', none: 'text-ink-3' };

type PillKind = 'not_met' | 'met' | 'uncertain' | 'other';

const PILL: Record<PillKind, { className: string; icon: string; Icon: typeof Check }> = {
  not_met: { className: 'border-danger-border bg-danger-soft text-danger-ink', icon: 'bg-danger-soft text-danger', Icon: X },
  // Only "Not met" is coloured; the rest are words in neutral ink (owner, 2026-12-16).
  met: { className: 'border-hairline-strong bg-surface text-ink-2', icon: 'bg-surface-sunken text-ink-2', Icon: Check },
  uncertain: { className: 'border-hairline-strong bg-surface text-ink-2', icon: 'bg-surface-sunken text-ink-3', Icon: HelpCircle },
  other: { className: 'border-hairline-strong bg-surface text-ink-2', icon: 'bg-surface-sunken text-ink-3', Icon: Minus },
};

function pillOf(verdict: QualityCheckResult['verdict']): { kind: PillKind; label: string } {
  switch (verdict) {
    case 'fail':
      return { kind: 'not_met', label: 'Not met' };
    case 'pass':
      return { kind: 'met', label: 'Met' };
    case 'uncertain':
      return { kind: 'uncertain', label: 'Uncertain' };
    case 'not_applicable':
      return { kind: 'other', label: 'Does not apply' };
    case 'unanswered':
      return { kind: 'other', label: 'Not answered' };
    default:
      // A verdict an older job stored (for a reviewer, or waiting on Azure DevOps): not judged by the model.
      return { kind: 'other', label: 'Not judged' };
  }
}

// Unmet first, then what is still open, then what is met.
const ORDER: Record<PillKind, number> = { not_met: 0, uncertain: 1, other: 2, met: 3 };

function Pill({ kind, children }: { kind: PillKind; children: React.ReactNode }): React.ReactElement {
  return <span className={cn('whitespace-nowrap rounded-full border px-2 py-px text-meta font-semibold', PILL[kind].className)}>{children}</span>;
}

function StatusIcon({ kind }: { kind: PillKind }): React.ReactElement {
  const { icon, Icon } = PILL[kind];
  return (
    <span aria-hidden="true" className={cn('mt-px grid h-4.5 w-4.5 flex-none place-items-center rounded-full', icon)}>
      <Icon className="h-3 w-3" strokeWidth={2.5} />
    </span>
  );
}

// What a Not met condition lacks and what it shows, for a condition asking for several things (a one-thing condition is its own text).
// A part this item does not need is not listed: there is nothing to fix there.
function partsOf(check: QualityCheckResult): { missing: CheckPart[]; shown: CheckPart[] } | null {
  const all = check.parts ?? [];
  if (check.verdict !== 'fail' || all.length < 2) return null;
  const needed = all.filter((p) => p.needed);
  return { missing: needed.filter((p) => !p.quote), shown: needed.filter((p) => p.quote) };
}

function ConditionRow({ check, index, showSource }: { check: QualityCheckResult; index: number; showSource: boolean }): React.ReactElement {
  const { kind, label } = pillOf(check.verdict);
  const detail = (kind === 'met' || kind === 'not_met') && check.evidence ? `“${check.evidence}”` : null;
  const parts = partsOf(check);
  return (
    <li aria-label={`Condition ${index + 1}`} className="flex items-start gap-2.5 border-b border-hairline py-2 last:border-b-0">
      <StatusIcon kind={kind} />
      <span dir="auto" className="min-w-0 flex-1 text-sm leading-snug text-ink-1 [overflow-wrap:anywhere]">
        {check.condition || check.question}
        {detail && <span className="block text-xs text-ink-3">{detail}</span>}
        {parts && (parts.missing.length > 0 || parts.shown.length > 0) && (
          <span className="mt-0.5 flex flex-col gap-0.5 text-xs text-ink-3">
            {parts.missing.length > 0 && (
              <span>
                <span className="font-semibold text-ink-2">Missing:</span> {parts.missing.map((p) => p.asks).join(', ')}
              </span>
            )}
            {parts.shown.length > 0 && (
              <span>
                <span className="font-semibold text-ink-2">Shown:</span> {parts.shown.map((p) => `${p.asks} “${p.quote}”`).join(' · ')}
              </span>
            )}
          </span>
        )}
        {showSource && check.source && <span className="block text-xs text-ink-3">from {check.source}</span>}
      </span>
      <Pill kind={kind}>{label}</Pill>
    </li>
  );
}

function sharedSource(checks: QualityCheckResult[]): string | null {
  const sources = new Set(checks.map((c) => c.source ?? ''));
  const [only] = [...sources];
  return sources.size === 1 && only ? only : null;
}

function countsOf(grade: CategoryGrade): string {
  const uncertain = grade.checks.filter((c) => c.verdict === 'uncertain').length;
  const notApplicable = grade.checks.filter((c) => c.verdict === 'not_applicable').length;
  const parts = [
    `${grade.met} of ${grade.judged} conditions met`,
    uncertain > 0 ? `${uncertain} uncertain` : null,
    notApplicable > 0 ? `${notApplicable} ${notApplicable === 1 ? 'does' : 'do'} not apply` : null,
  ];
  return parts.filter(Boolean).join(' · ');
}

function ungradedWords(grade: CategoryGrade): string {
  if (grade.status === 'not_applicable') return 'Does not apply';
  if (grade.status === 'insufficient_evidence') return 'The text says too little';
  return 'Not judged';
}

function CategoryMeter({
  grade,
  defaultOpen = false,
  cardSource = null,
}: {
  grade: CategoryGrade;
  // Only the lowest-graded category that needs work opens by itself (owner, 2026-12-16: "too cluttered").
  defaultOpen?: boolean;
  // One document states every condition on the card: it is named once above the categories, never again here.
  cardSource?: string | null;
}): React.ReactElement {
  const tone = toneOf(grade);
  const [open, setOpen] = useState(defaultOpen);
  const expandable = grade.checks.length > 0;
  const source = cardSource ? null : sharedSource(grade.checks);
  const listed = [...grade.checks].sort((a, b) => ORDER[pillOf(a.verdict).kind] - ORDER[pillOf(b.verdict).kind]);
  return (
    <li aria-label={categoryLabel(grade.name)} data-tone={tone} className="overflow-hidden rounded-md border border-hairline bg-surface">
      <button
        type="button"
        aria-expanded={expandable ? open : undefined}
        onClick={() => setOpen((value) => !value)}
        disabled={!expandable}
        className="flex w-full items-center gap-3 px-3 py-2.5 text-left hover:bg-surface-alt focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus disabled:cursor-default disabled:hover:bg-transparent"
      >
        <span aria-hidden="true" className="w-3.5 flex-none text-ink-3">
          {expandable && (open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />)}
        </span>
        <span className="min-w-0 flex-1" dir="auto">
          <span className="text-sm font-semibold text-ink-1">{categoryLabel(grade.name)}</span>
          {grade.percent != null && <span className="ml-2 text-xs text-ink-3">{countsOf(grade)}</span>}
        </span>
        {grade.percent == null && <span className="min-w-16 max-w-36 flex-1 truncate text-right text-xs text-ink-3">{ungradedWords(grade)}</span>}
        <span className={cn('w-11 flex-none text-right text-sm font-bold tabular-nums', PERCENT_INK[tone])}>{grade.percent != null ? `${grade.percent}%` : '—'}</span>
      </button>
      {open && expandable && (
        <div className="border-t border-hairline bg-surface-alt px-3 pb-2 pl-9.5 pt-0.5">
          <ol>
            {listed.map((check, index) => (
              <ConditionRow key={check.conditionId ?? `${check.question}-${index}`} check={check} index={index} showSource={!source && !cardSource} />
            ))}
          </ol>
          {source && <p className="pb-0.5 pt-1.5 text-meta text-ink-3">All conditions from {source}</p>}
        </div>
      )}
    </li>
  );
}

function Group({
  title,
  grades,
  folded = false,
  openFirst = false,
  cardSource = null,
}: {
  title: string;
  grades: CategoryGrade[];
  folded?: boolean;
  openFirst?: boolean;
  cardSource?: string | null;
}): React.ReactElement | null {
  const id = useId();
  const [open, setOpen] = useState(!folded);
  if (grades.length === 0) return null;
  const list = (
    <ul className="flex flex-col gap-1.5">
      {grades.map((grade, index) => (
        <CategoryMeter key={grade.name} grade={grade} defaultOpen={openFirst && index === 0} cardSource={cardSource} />
      ))}
    </ul>
  );
  if (!folded) {
    return (
      <div role="group" aria-labelledby={id} className="flex flex-col gap-1.5">
        <p id={id} className="mt-2 text-meta font-semibold uppercase text-ink-3">
          {title}
        </p>
        {list}
      </div>
    );
  }
  // Fully met and Not graded fold to one line each until asked (owner, 2026-12-16: show first what needs work).
  return (
    <div role="group" aria-labelledby={id} className="flex flex-col gap-1.5 border-t border-hairline pt-1.5">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="flex items-center gap-1.5 rounded-sm py-1 text-left text-sm text-ink-2 hover:text-ink-1 focus-visible:outline-2 focus-visible:outline-focus"
      >
        {open ? <ChevronDown aria-hidden="true" className="h-3.5 w-3.5" /> : <ChevronRight aria-hidden="true" className="h-3.5 w-3.5" />}
        <span id={id}>{title}</span>
        <span className="text-ink-3">
          · {grades.length} {grades.length === 1 ? 'category' : 'categories'}
        </span>
      </button>
      {open && list}
    </div>
  );
}

/**
 * The quality of an item graded by its knowledge-base conditions (owner decisions 2026-12-15/16): a calm scorecard. A heading says how many
 * graded categories have unmet conditions; the categories needing work follow, lowest grade first, each with its grade in percent
 * (conditions met ÷ conditions judged) coloured by grade; fully met and not graded fold to one line each (owner, 2026-12-16: "too
 * cluttered"). Opened, a category lists its conditions with a status pill (unmet first), the item's words a met one rests on, the source once
 * when shared. Every condition is judged by the AI model from the item and its parents and children (owner rule, 2026-12-16). A category
 * with an unmet condition opens by itself. The overall grade is
 * the review tree's; it is named here only to say how it is made.
 */
export function ConditionMeters({
  checks,
  categoryScores,
  categoryStatus,
}: {
  checks: QualityCheckResult[];
  categoryScores: Record<string, number> | null | undefined;
  categoryStatus: Record<string, string> | null | undefined;
  // The overall grade is the review tree's; the quality row's ⓘ says how it is made. Kept for callers, not drawn here.
  overall?: number | null | undefined;
}): React.ReactElement {
  const grades = categoryGrades(checks, categoryScores, categoryStatus).filter((g) => g.name !== COMPLETENESS || g.checks.length > 0);
  const graded = grades.filter((g) => g.percent != null);
  const needsWork = graded.filter((g) => toneOf(g) !== 'met').sort((a, b) => (a.percent ?? 0) - (b.percent ?? 0));
  const fullyMet = graded.filter((g) => toneOf(g) === 'met');
  const ungraded = grades.filter((g) => g.percent == null);
  const cardSource = sharedSource(checks);
  const heading =
    graded.length === 0
      ? 'No category could be graded yet'
      : needsWork.length === 0
        ? 'Every judged condition is met'
        : `${needsWork.length} of ${graded.length} graded categories ${needsWork.length === 1 ? 'has' : 'have'} unmet conditions`;
  return (
    <section aria-label="Quality by knowledge-base conditions" className="flex flex-col gap-1" data-testid="condition-meters">
      <p className="text-sm font-semibold text-ink-1">{heading}</p>
      {cardSource && <p className="text-meta text-ink-3">All conditions from {cardSource}</p>}
      <Group title="Needs work" grades={needsWork} openFirst cardSource={cardSource} />
      <Group title="Fully met" grades={fullyMet} folded cardSource={cardSource} />
      <Group title="Not graded" grades={ungraded} folded cardSource={cardSource} />
    </section>
  );
}
