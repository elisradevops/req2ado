import { useId, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { Alert } from '../ui/Alert';
import type { DocumentOverview, SpreadsheetOverviewSummary } from '../api/jobs';
import { LABEL_MICRO } from '../utils/labelMicro';
import { cn } from '../lib/cn';

const TEASER_CHARS = 150;
/** Lines shown before "Show all": enough to read what the file is, few enough that what follows (the Start button) stays near. */
export const OVERVIEW_LINES_SHOWN = 5;

/** One line that says what is inside: the AI summary's first sentence when there is one, else the structure line. */
const NOTHING_TO_SUMMARIZE = 'Too little text to summarize.';

function teaserOf(overview: DocumentOverview): string {
  // The structure line says more at a glance than a line about what the file lacks, which can come first.
  // A line that only says what the file lacks ("No Scope… section was found") is a poor one-line summary, so it comes last.
  const lines = overview.lines ?? [];
  const source =
    overview.aiSummary ||
    lines.find((line) => line.startsWith('Structure:')) ||
    lines.find((line) => line && !line.startsWith('No ')) ||
    // Every line only says what the file lacks: say that the file gave too little to summarize.
    (lines.some(Boolean) ? NOTHING_TO_SUMMARIZE : '') ||
    overview.synopsis;
  const first = source.split(/(?<=[.!?])\s/)[0] || source;
  return first.length <= TEASER_CHARS ? first : `${first.slice(0, TEASER_CHARS - 1).trimEnd()}…`;
}

function renderOverviewLine(line: string): React.ReactNode {
  const match = /^(.*?columns:\s*)(.+?)(\.)?$/.exec(line);
  if (!match) return line;
  const [, prefix, colsRaw, trailing] = match;
  const cols = colsRaw.split(/,\s*/).filter(Boolean);
  return (
    <>
      {prefix}
      {cols.map((col, idx) => (
        <span key={`${idx}-${col}`}>
          {idx > 0 && <span className="text-ink-3">, </span>}
          <bdi>{col}</bdi>
        </span>
      ))}
      {trailing ?? ''}
    </>
  );
}

const MAX_SECTION_PILLS = 12;

function SpreadsheetOverviewDetails({ summary }: { summary: SpreadsheetOverviewSummary }): React.ReactElement {
  const shownSections = summary.sections.slice(0, MAX_SECTION_PILLS);
  const moreSections = Math.max(0, summary.sections.length - shownSections.length);
  const hasSignals =
    Boolean(summary.idPattern) ||
    summary.obligationRowCount > 0 ||
    summary.standards.length > 0 ||
    summary.unresolvedCount > 0;

  return (
    <div className="flex flex-col gap-3" data-testid="spreadsheet-overview">
      <p className="text-sm text-ink-1">
        {summary.sheetName ? (
          <>
            Sheet <span className="font-medium">“{summary.sheetName}”</span>
          </>
        ) : (
          'Table'
        )}
        <span className="text-ink-3">
          {' · '}
          {summary.rowCount} data {summary.rowCount === 1 ? 'row' : 'rows'}
          {' · '}
          {summary.columnCount} {summary.columnCount === 1 ? 'column' : 'columns'}
        </span>
      </p>

      {summary.columnRoles.length > 0 && (
        <div className="flex flex-col gap-1">
          <span className="text-xs font-semibold text-ink-2">Detected columns</span>
          <div className="flex flex-wrap gap-1.5">
            {summary.columnRoles.map((col, idx) => (
              <span
                key={`${idx}-${col.header}`}
                className="inline-flex items-center gap-1.5 rounded-sm border border-hairline bg-canvas px-2 py-0.5 text-xs text-ink-1"
              >
                <span className="font-semibold text-ink-3">{col.role}</span>
                <bdi className="font-medium">{col.header}</bdi>
              </span>
            ))}
          </div>
        </div>
      )}

      {shownSections.length > 0 && (
        <div className="flex flex-col gap-1">
          <span className="text-xs font-semibold text-ink-2">Detected sections</span>
          <div className="flex flex-wrap gap-1.5">
            {shownSections.map((s) => (
              <span
                key={s.section}
                className="inline-flex items-center gap-1 rounded-sm border border-hairline bg-canvas px-2 py-0.5 font-mono text-xs text-ink-2"
              >
                <span>Section {s.section}</span>
                <span className="tabular-nums text-ink-3">({s.count})</span>
              </span>
            ))}
            {moreSections > 0 && (
              <span className="inline-flex items-center px-1.5 py-0.5 text-xs text-ink-3">+{moreSections} more</span>
            )}
          </div>
        </div>
      )}

      {hasSignals && (
        <div className="flex flex-col gap-1">
          <span className="text-xs font-semibold text-ink-2">Content signals</span>
          <div className="flex flex-wrap gap-1.5 text-xs">
            {summary.idPattern && (
              <span className="rounded-sm border border-hairline bg-canvas px-2 py-0.5 text-ink-2">
                ID pattern: <span className="font-mono font-medium text-ink-1">{summary.idPattern}</span>{' '}
                <span className="tabular-nums text-ink-3">({summary.codedRowCount})</span>
              </span>
            )}
            {summary.obligationRowCount > 0 && (
              <span className="rounded-sm border border-hairline bg-canvas px-2 py-0.5 text-ink-2">
                <span className="tabular-nums font-medium text-ink-1">{summary.obligationRowCount}</span> requirement statements
              </span>
            )}
            {summary.standards.length > 0 && (
              <span className="rounded-sm border border-hairline bg-canvas px-2 py-0.5 text-ink-2">
                Standards: <span className="font-medium text-ink-1">{summary.standards.join(', ')}</span>
              </span>
            )}
            {summary.unresolvedCount > 0 && (
              <span className="rounded-sm border border-hairline bg-canvas px-2 py-0.5 text-ink-2">
                <span className="tabular-nums font-medium text-ink-1">{summary.unresolvedCount}</span> TBD/TBC
              </span>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * The lines read off the file. The first few are shown, the rest on request, so a long list never pushes the page's next action away. Each line
 * takes its own text direction (Hebrew reads right to left) and wraps long unbroken strings.
 */
export function OverviewLines({ lines }: { lines: string[] }): React.ReactElement {
  const [all, setAll] = useState(false);
  const shown = all ? lines : lines.slice(0, OVERVIEW_LINES_SHOWN);
  return (
    <>
      <ul className="flex flex-col gap-1.5 text-sm text-ink-1">
        {shown.map((line, index) => (
          // the text can repeat, so the position is part of the key
          <li key={`${index}-${line}`} dir="auto" className="break-words">
            {renderOverviewLine(line)}
          </li>
        ))}
      </ul>
      {!all && lines.length > OVERVIEW_LINES_SHOWN && (
        <button type="button" onClick={() => setAll(true)} className="self-start text-xs font-medium text-ink-2 underline">
          Show all {lines.length} lines
        </button>
      )}
    </>
  );
}

/**
 * What the file is, kept out of the way: a job page is about the job's progress, so this card is one line until the reader opens it. Open, it
 * shows the AI summary first (labelled as a model's reading), then what was read off the file's text and structure.
 */
export function DocumentOverviewCard({ overview }: { overview: DocumentOverview }): React.ReactElement {
  const [open, setOpen] = useState(false);
  const regionId = useId();
  return (
    <div className="mb-4 rounded-md border border-hairline bg-surface">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={regionId}
        onClick={() => setOpen((value) => !value)}
        className="flex w-full items-center gap-2 px-3 py-2 text-left"
      >
        <ChevronRight className={cn('h-3.5 w-3.5 flex-none text-ink-3 transition-transform duration-fast ease-out', open && 'rotate-90')} aria-hidden="true" />
        <span className={`${LABEL_MICRO} flex-none`}>Document overview</span>
        {!open && (
          // the button is named "Document overview"; the teaser is a preview for the eye, so it is not read as part of the name
          <span data-testid="overview-teaser" aria-hidden="true" className="min-w-0 flex-1 truncate text-xs text-ink-3">
            <bdi>{teaserOf(overview)}</bdi>
          </span>
        )}
        <span className="ml-auto flex-none text-xs font-medium text-ink-2">{open ? 'Hide' : 'Show'}</span>
      </button>
      {open && (
        <div id={regionId} className="flex flex-col gap-3 border-t border-hairline px-3 pb-3 pt-2">
          {overview.aiSummary && (
            <div className="flex flex-col gap-1">
              <span className="text-xs font-semibold text-ink-2">AI summary</span>
              <p dir="auto" className="break-words text-sm text-ink-1">{overview.aiSummary}</p>
              <span className="text-xs text-ink-3">Written by a model from the document’s headings, opening text and a few of its requirements. Check it against the file.</span>
            </div>
          )}
          <div className="flex flex-col gap-1">
            {overview.aiSummary && <span className="text-xs font-semibold text-ink-2">From the file’s text and structure</span>}
            {overview.spreadsheetSummary ? (
              <SpreadsheetOverviewDetails summary={overview.spreadsheetSummary} />
            ) : overview.lines && overview.lines.length > 0 ? (
              <OverviewLines lines={overview.lines} />
            ) : (
              <p dir="auto" className="break-words text-sm text-ink-1">{overview.synopsis}</p>
            )}
          </div>
          {overview.caveat && <Alert severity="warning">{overview.caveat}</Alert>}
        </div>
      )}
    </div>
  );
}
