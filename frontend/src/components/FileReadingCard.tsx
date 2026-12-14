import { useState } from 'react';
import { OverviewLines } from './DocumentOverviewCard';
import { StudyFindings, type StudyStatus } from './DocumentStudyCard';
import { FileRulesCard, type RulesStatus } from './FileRulesCard';
import { Alert } from '../ui/Alert';
import { Button } from '../ui/Button';
import { Disclosure } from '../ui/Disclosure';
import { SectionCard } from '../ui/SectionCard';
import type { DocumentOverview, DocumentStudy, LeftOut, RulebookView } from '../api/jobs';
import { pagesPhrase } from '../utils/leftOut';

export interface FileReadingRules {
  status: RulesStatus;
  view: RulebookView | null;
  error: string | null;
  startedAt?: string;
  modelLabel?: string;
  modelHint?: { readWith: string; jobUses: string } | null;
}

export interface FileReadingStudy {
  status: StudyStatus;
  done: number;
  total: number;
  view: DocumentStudy | null;
  error: string | null;
  startedAt?: string;
}

interface Props {
  /** The readings Start waits for (ReadingProgress): shown first. */
  progress?: React.ReactNode;
  overview: DocumentOverview | undefined;
  leftOut: LeftOut | null | undefined;
  /** The optional AI summary (SURVEY): its text opens the card when written; while it is written one small line says so (Start never waits). */
  aiSummary: { status: 'idle' | 'pending' | 'ready' | 'none'; text?: string };
  onRewriteSummary: () => void;
  rules: FileReadingRules;
  study: FileReadingStudy;
  /** SURVEY's knowledge-base readiness, shown at the foot of the card. */
  knowledgeBase?: React.ReactNode;
  onRelearn: () => void;
  onSaveEdit: (rulebook: Record<string, unknown>) => Promise<string | null>;
}

/** With AI review's optional summary of the file: its text once written, one line while it is written (Start never waits), and "Write it
 * again". Shared by this card and the study panel, so the summary shows whichever of the two the page uses. */
export function AiSummaryBlock({ aiSummary, onRewriteSummary }: { aiSummary: Props['aiSummary']; onRewriteSummary: () => void }): React.ReactElement {
  // Whether the reviewer asked for this writing: its button then stays (inert) while it is written, so keyboard focus is not lost.
  const [asked, setAsked] = useState(false);
  return (
    <>
      {aiSummary.status === 'ready' && aiSummary.text && (
        <div className="flex flex-col gap-1">
          <p dir="auto" className="break-words text-sm text-ink-1">{aiSummary.text}</p>
          <span className="text-xs text-ink-3">AI summary, written by a model from the document’s headings, opening text and a few of its requirements. Check it against the file.</span>
        </div>
      )}
      {aiSummary.status === 'pending' && (
        <p className="text-xs text-ink-3" role="status" data-testid="ai-summary-pending">
          Writing an AI summary (optional, up to about 90 seconds). If you start now, the job runs without it.
        </p>
      )}
      {aiSummary.status === 'none' && <p className="text-xs text-ink-3">No AI summary this time. You can continue.</p>}
      {/* Offered once there is an answer to replace, not while the first one is written (it would read as one more thing to wait for). Kept,
          inert, while a writing the reviewer asked for runs: aria-disabled, not disabled, since a disabled button drops keyboard focus. */}
      {/* Plan S5: the summary is written only when asked for. */}
      {aiSummary.status === 'idle' && (
        <Button variant="outline" size="sm" className="self-start" onClick={() => { setAsked(true); onRewriteSummary(); }}>
          Write a summary
        </Button>
      )}
      {aiSummary.status !== 'idle' && (aiSummary.status !== 'pending' || asked) && (
        <Button
          variant="outline"
          size="sm"
          className={aiSummary.status === 'pending' ? 'cursor-default self-start opacity-60' : 'self-start'}
          aria-disabled={aiSummary.status === 'pending'}
          onClick={() => {
            if (aiSummary.status === 'pending') return;
            setAsked(true);
            onRewriteSummary();
          }}
        >
          Write it again
        </Button>
      )}
    </>
  );
}

/**
 * The wizard's one card about the file (BASELINE and SURVEY alike). Owner finding 2026-12-13 ("too much information, hard to follow"): on
 * top, the readings Start waits for, one row each (or, once read, one line of what was read); what is left out; how items are built (the
 * legacy engine only, whose rules carry warnings to act on); then the file's overview and what the model learned, folded into one "More
 * about this file" (DESIGN.md §11.2.6).
 */
export function FileReadingCard({ progress, overview, leftOut, aiSummary, onRewriteSummary, rules, study, knowledgeBase, onRelearn, onSaveEdit }: Props): React.ReactElement {
  const hasOverview = Boolean(overview?.lines?.length || overview?.synopsis);
  const rulesShown = rules.status === 'ready' || rules.status === 'error';
  const learned = study.status === 'ready' && study.view;
  return (
    <SectionCard title="This file">
      <div className="flex flex-col gap-4" data-testid="file-reading-card">
        {progress}

        <AiSummaryBlock aiSummary={aiSummary} onRewriteSummary={onRewriteSummary} />

        {overview?.caveat && <Alert severity="warning">{overview.caveat}</Alert>}

        {leftOut && leftOut.parts.length > 0 && (
          <section className="flex flex-col gap-1.5" aria-label="Left out" data-testid="file-reading-left-out">
            <h3 className="text-xs font-semibold text-ink-2">Left out: not requirements{pagesPhrase(leftOut.pages)}</h3>
            <ul className="flex flex-wrap gap-1.5">
              {leftOut.parts.map((part, index) => (
                <li key={`${part.text}-${index}`} dir="auto" className="rounded-full border border-hairline-strong bg-surface px-2 py-0.5 text-meta text-ink-2">
                  {part.text}
                  {part.page ? ` · p${part.page}` : ''}
                </li>
              ))}
            </ul>
          </section>
        )}

        {/* The legacy engine's rules carry warnings to act on (the model hint, no connection): never folded away. */}
        {rulesShown && (
          <section className="flex flex-col gap-1.5" aria-label="How items are built">
            <h3 className="text-xs font-semibold text-ink-2">How items are built</h3>
            {rules.modelLabel && rules.status !== 'cancelled' && !rules.view?.skipped && <p className="text-meta text-ink-3">Model: {rules.modelLabel}</p>}
            <FileRulesCard
              embedded
              status={rules.status}
              view={rules.view}
              error={rules.error}
              modelLabel={rules.modelLabel}
              modelHint={rules.modelHint}
              onRelearn={onRelearn}
              onSaveEdit={onSaveEdit}
            />
          </section>
        )}

        {(hasOverview || learned) && (
          <Disclosure title="More about this file">
            <div className="flex flex-col gap-4">
              {hasOverview && (
                <section className="flex flex-col gap-1.5" aria-label="Structure">
                  <h3 className="text-xs font-semibold text-ink-2">From the file’s text and structure</h3>
                  {overview?.lines && overview.lines.length > 0 ? (
                    <OverviewLines lines={overview.lines} />
                  ) : (
                    <p dir="auto" className="break-words text-sm text-ink-1">{overview?.synopsis}</p>
                  )}
                </section>
              )}
              {learned && study.view && (
                <section className="flex flex-col gap-1.5" aria-label="What the model learned">
                  <h3 className="text-xs font-semibold text-ink-2">What the model learned from reading it</h3>
                  <p className="text-xs text-ink-3">Later steps use this; it never creates items.</p>
                  <StudyFindings study={study.view} />
                </section>
              )}
            </div>
          </Disclosure>
        )}

        {knowledgeBase}
      </div>
    </SectionCard>
  );
}
