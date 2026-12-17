import { Check, X, type LucideIcon } from 'lucide-react';
import { Chip } from '../ui/Chip';
import { Tooltip } from '../ui/Tooltip';
import { kbCitationsByFile } from '../utils/kbCoverage';

export interface KbCitation {
  sourceFile: string;
  similarity: number;
  relevance: 'relevant' | 'not_relevant' | 'unknown';
  // 'always': an always-include (Full Context) file injected in full and never
  // scored against the section, so `similarity` is a placeholder, not a score.
  // Absent (older jobs) means 'retrieved'.
  inclusion?: 'retrieved' | 'always';
  // Which knowledge base the file is in, when the organisation's was read beside the user's own. Absent: only the user's own was.
  scope?: 'personal' | 'organisation';
}

const SCOPE_LABEL = { organisation: 'Organisation KB', personal: 'My KB' } as const;

interface RelevancePresentation {
  bg: string;
  color: string;
  border: string;
  // Short label rendered directly ON the chip -- a reviewer previously had
  // to hover to learn what the color meant.
  chipLabel: string;
  // Longer form used only in the hover tooltip, alongside the retrieval
  // score explanation -- kept separate from chipLabel, which needs to fit
  // inline without hovering.
  tooltipLabel: string;
  // null for "unknown" -- there's no positive/negative verdict to depict.
  Icon: LucideIcon | null;
}

// Color reflects the LLM's own relevance verdict where available (a real
// judgment call, not just "was retrieved above a similarity cutoff") --
// the app's existing semantic soft/ink/border token triples (same ones
// KbFileDetailPane.tsx already uses), not one-off hex values, so this
// chip reads consistently with the rest of the app instead of introducing
// its own color language.
const RELEVANCE_PRESENTATION: Record<KbCitation['relevance'], RelevancePresentation> = {
  relevant: {
    bg: 'var(--color-ok-soft)',
    color: 'var(--color-ok-ink)',
    border: 'var(--color-ok-border)',
    chipLabel: 'Relevant',
    tooltipLabel: 'Judged relevant',
    Icon: Check,
  },
  not_relevant: {
    bg: 'var(--color-danger-soft)',
    color: 'var(--color-danger-ink)',
    border: 'var(--color-danger-border)',
    chipLabel: 'Not relevant',
    tooltipLabel: 'Judged not relevant',
    Icon: X,
  },
  unknown: {
    bg: 'var(--color-surface-alt)',
    color: 'var(--color-ink-3)',
    border: 'var(--color-hairline-strong)',
    chipLabel: 'Unverified',
    tooltipLabel: 'Relevance not verified',
    Icon: null,
  },
};

const NEUTRAL = { bg: 'var(--color-surface-alt)', color: 'var(--color-ink-2)', border: 'var(--color-hairline-strong)' } as const;

export function KbCitationChips({ citations }: { citations: KbCitation[] | undefined }): React.ReactElement {
  return (
    <div className="flex flex-wrap gap-1">
      {kbCitationsByFile(citations ?? []).map(({ sourceFile, citations: cited }) => {
        // One chip per file: its retrieval (the relevance verdict) when it was retrieved, the always-included reason kept beside it.
        const retrieved = cited.filter((c) => c.inclusion !== 'always').sort((a, b) => b.similarity - a.similarity);
        const alsoAlways = retrieved.length > 0 && cited.some((c) => c.inclusion === 'always');
        const citation = retrieved[0] ?? cited[0];
        const judged = RELEVANCE_PRESENTATION[citation.relevance];
        // #5: a file included in full in every job is there on purpose; a "not relevant" verdict on one section is said in words, not in
        // danger colours.
        const included = cited.some((c) => c.inclusion === 'always');
        const presentation = included && citation.relevance === 'not_relevant' ? { ...judged, ...NEUTRAL } : judged;
        const Icon = presentation.Icon;
        // A malformed/missing similarity value must not render a literal
        // "NaN%" in the tooltip -- NaN.toFixed(0) returns the string "NaN",
        // not an error, so this needs its own explicit guard.
        const similarityPercent = Number.isFinite(citation.similarity) ? `${(citation.similarity * 100).toFixed(0)}%` : 'unknown';
        // An always-included file was never scored against the section, so it
        // gets its own label and no score -- showing its placeholder
        // similarity would read as a (meaningless) relevance percentage.
        const always = citation.inclusion === 'always';
        const chipLabel = always ? 'Always included' : alsoAlways ? `${presentation.chipLabel}, always included` : presentation.chipLabel;
        const tooltip = always
          ? 'Included in full in every survey (Full Context mode); not scored against this section.'
          : `${presentation.tooltipLabel} — closest-passage match: ${similarityPercent}${alsoAlways ? '. Also included in full in every survey (Full Context mode).' : ''}`;
        return (
          <Tooltip key={sourceFile} content={tooltip}>
            <Chip bg={presentation.bg} color={presentation.color} className="border" style={{ borderColor: presentation.border }}>
              {Icon && <Icon className="h-3 w-3" />}
              <bdi>
                {chipLabel} · {citation.scope ? `${SCOPE_LABEL[citation.scope]} · ` : ''}
                {citation.sourceFile}
              </bdi>
            </Chip>
          </Tooltip>
        );
      })}
    </div>
  );
}
