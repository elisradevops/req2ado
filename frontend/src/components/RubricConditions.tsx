import { useState } from 'react';
import { CircleCheck, TriangleAlert } from 'lucide-react';
import type { KbProfile, RubricCheck, RubricCondition } from '../api/kb';
import { Button } from '../ui/Button';
import { Chip } from '../ui/Chip';
import { MAX_CHECKS } from './RubricChecks';

// The KB page's conditions list (plan step 5, approved mockup KbConditions.dc.html): what the knowledge base states each category requires,
// the sentences and documents stating it, and the check that tests each; and what the profile says about the knowledge base as a whole
// (outdated, contradictions, sentences no category took, coverage). Everything is said in words, never by colour alone.

const plural = (n: number, one: string, many: string): string => (n === 1 ? one : many);
// Conditions past this many are folded behind "Show all".
const SHOWN = 6;

const quoteText = (q: { quote: string; source: string }): string => `“${q.quote}” — ${q.source}`;

function sourcesOf(conditions: RubricCondition[]): string[] {
  return [...new Set(conditions.flatMap((c) => c.quotes.map((q) => q.source)))];
}

/** One category's conditions, each with the sentences and documents stating it. Every checked condition is judged the same way (a question
 * the AI model answers, said once above the categories: RubricPanel), so the rows do not repeat it (owner, 2026-12-16: "too cluttered"); only
 * a condition past the check limit is marked. `checks` is kept for callers. */
export function CategoryConditions({ name, conditions }: { name: string; conditions: RubricCondition[]; checks?: RubricCheck[] }): React.ReactElement {
  const [all, setAll] = useState(false);
  // One document states them all: the summary names it once, so the quotes do not repeat it.
  const oneSource = sourcesOf(conditions).length === 1;
  const unchecked = conditions.map((c, i) => ({ c, n: i + 1 })).filter(({ c }) => !c.checked);
  const checkedCount = conditions.length - unchecked.length;
  const shown = all || conditions.length <= SHOWN ? conditions : conditions.slice(0, SHOWN - 1);
  const summary =
    unchecked.length > 0
      ? `${conditions.length} ${plural(conditions.length, 'condition', 'conditions')} · ${checkedCount} checked`
      : `${conditions.length} ${plural(conditions.length, 'condition', 'conditions')} · from ${sourcesOf(conditions).join(', ')}`;

  return (
    <div className="flex flex-col gap-1">
      <p className="text-xs text-ink-3 [overflow-wrap:anywhere]">{summary}</p>
      {unchecked.length > 0 && (
        <p className="flex items-start gap-1.5 rounded-sm border border-warning-border bg-warning-soft px-2.5 py-1.5 text-xs text-warning-ink">
          <TriangleAlert className="mt-px h-3.5 w-3.5 flex-none" aria-hidden="true" />
          <span>
            A category holds at most {MAX_CHECKS} checks. {plural(unchecked.length, 'Condition', 'Conditions')} {unchecked.map(({ n }) => n).join(', ')}{' '}
            {plural(unchecked.length, 'is', 'are')} listed but not checked:{' '}
            {unchecked.map(({ c }) => [c.text, ...c.quotes.slice(0, 1).map((q) => `(${quoteText(q)})`)].join(' ')).join('; ')}
          </span>
        </p>
      )}
      <ol aria-label={`Conditions of ${name}`} className="flex flex-col divide-y divide-hairline rounded-sm border border-hairline bg-surface">
        {shown.map((condition) => {
          const n = conditions.indexOf(condition) + 1;
          return (
            <li key={condition.id} className="flex gap-2 px-2.5 py-2 text-sm">
              <span className="w-5 flex-none pt-px font-mono text-xs text-ink-3">{n}</span>
              <span className="flex min-w-0 flex-col gap-0.5">
                <span className="text-ink-1" dir="auto">
                  {condition.text}
                  {condition.origin === 'rule' && (
                    <Chip className="ms-1.5 bg-accent-soft text-accent-ink">Organisation rule</Chip>
                  )}
                </span>
                {condition.quotes.length > 0 && (
                  <span className="text-xs text-ink-3 [overflow-wrap:anywhere]" dir="auto">
                    {condition.quotes.map((q) => (oneSource ? `“${q.quote}”` : quoteText(q))).join(' · ')}
                  </span>
                )}
              </span>
              {!condition.checked && (
                <span className="ms-auto h-fit flex-none whitespace-nowrap rounded-full border border-warning-border bg-warning-soft px-2 py-px text-meta font-semibold text-warning-ink">
                  Not checked
                </span>
              )}
            </li>
          );
        })}
      </ol>
      {shown.length < conditions.length && (
        <div>
          <Button size="sm" variant="ghost" onClick={() => setAll(true)}>
            Show all {conditions.length} conditions
          </Button>
        </div>
      )}
    </div>
  );
}

/** The outdated notice, with Rebuild for whoever may rebuild this knowledge base's rubric. */
export function RubricOutdatedNotice({
  canRebuild,
  rebuilding,
  requested,
  onRebuild,
}: {
  canRebuild: boolean;
  rebuilding: boolean;
  requested: boolean;
  onRebuild: () => void;
}): React.ReactElement {
  return (
    <div role="status" className="flex flex-wrap items-center gap-3 rounded-sm border border-warning-border bg-warning-soft px-3 py-2 text-sm text-warning-ink">
      <TriangleAlert className="h-4 w-4 flex-none" aria-hidden="true" />
      <span className="min-w-0 flex-1">
        {requested
          ? 'Rebuilding the rubric. This can take a few minutes; jobs use the last build until it is done.'
          : canRebuild
            ? 'The rubric is outdated: a document was added, changed or removed since it was built. Jobs use the last build until you rebuild.'
            : 'The rubric is outdated: a document was added, changed or removed since it was built. Jobs use the last build until it is rebuilt; an administrator can rebuild it.'}
      </span>
      {canRebuild && !requested && (
        <Button size="sm" onClick={onRebuild} loading={rebuilding}>
          Rebuild rubric
        </Button>
      )}
    </div>
  );
}

/** How much of the knowledge base is graded: the conditions, and the normative sentences no category took. No stability claim. */
export function RubricCoverage({ conditions, categories, ungraded }: { conditions: number; categories: number; ungraded: number }): React.ReactElement {
  return (
    <p className="flex items-start gap-1.5 text-xs text-ink-2">
      <CircleCheck className="mt-px h-3.5 w-3.5 flex-none text-ok-ink" aria-hidden="true" />
      <span>
        Coverage: {conditions} {plural(conditions, 'condition', 'conditions')} in {categories} {plural(categories, 'category', 'categories')}{' '}
        {plural(conditions, 'is', 'are')} graded;{' '}
        {ungraded === 0
          ? 'no normative sentence was left ungraded.'
          : `${ungraded} normative ${plural(ungraded, 'sentence is', 'sentences are')} listed below as not graded.`}
      </span>
    </p>
  );
}

/** Two conditions of one category the documents state differently: each variant with the documents stating it, for an administrator. */
export function RubricContradictions({ conflicts }: { conflicts: KbProfile['conflicts'] }): React.ReactElement | null {
  const contradictions = conflicts.filter((c) => c.kind === 'contradiction' && (c.variants?.length ?? 0) > 0);
  if (contradictions.length === 0) return null;
  return (
    <>
      {contradictions.map((c) => {
        const title = `Contradiction for an administrator · ${c.key}`;
        return (
          <section key={c.key} aria-label={title} className="flex flex-col gap-1 rounded-sm border border-danger-border bg-surface px-3 py-2">
            <h3 className="text-sm font-semibold text-danger-ink" dir="auto">
              {title}
            </h3>
            <ul className="flex flex-col gap-0.5 text-sm text-ink-1">
              {(c.variants ?? []).map((v) => (
                <li key={v.text} dir="auto" className="[overflow-wrap:anywhere]">
                  “{v.text}” — {v.sources.join(', ')}
                </li>
              ))}
            </ul>
            <p className="text-xs text-ink-3">Both are graded until the documents agree.</p>
          </section>
        );
      })}
    </>
  );
}

/** The normative sentences no graded category took, each with why: writing guidance only. */
export function RubricNotGraded({ ungraded }: { ungraded: NonNullable<KbProfile['ungraded']> }): React.ReactElement | null {
  if (ungraded.length === 0) return null;
  const title = `Not graded (${ungraded.length})`;
  return (
    <section aria-label={title} className="flex flex-col gap-1 rounded-sm border border-hairline bg-surface px-3 py-2">
      <h3 className="text-sm font-semibold text-ink-1">{title}</h3>
      <p className="text-xs text-ink-3">Normative sentences about no graded category: writing guidance only, never part of a grade.</p>
      <ul className="list-disc ps-5 text-sm text-ink-2">
        {ungraded.map((u, i) => (
          <li key={`${u.source}-${i}`} dir="auto" className="[overflow-wrap:anywhere]">
            {quoteText(u)}
            {u.reason ? <span className="text-ink-3"> · {u.reason}</span> : null}
          </li>
        ))}
      </ul>
    </section>
  );
}
