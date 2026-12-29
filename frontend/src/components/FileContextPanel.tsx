import { useState } from 'react';
import type { FileContext } from '../api/jobs';
import { cn } from '../lib/cn';
import { Button } from '../ui/Button';
import { LABEL_MICRO } from '../utils/labelMicro';

const ROLE_LABEL: Record<FileContext['sheets'][number]['columns'][number]['role'], string> = {
  id: 'Requirement ID',
  title: 'Title',
  text: 'Requirement text',
  section: 'Section number',
  group: 'Section name',
  type: 'Item type',
  parent: 'Parent link',
  tags: 'Tags',
  requirement_type: 'Requirement type',
  unused: 'Not used',
};

const CARD = 'flex min-w-0 flex-col gap-3 rounded-md border border-hairline bg-surface p-4';

function counted(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** How deep a section sits: by its number ("4.1.3" is under "4.1"), else by its path of names. */
function depthOf(number: string | null, name: string | null): number {
  return number ? number.split('.').length - 1 : (name ?? '').split(' / ').length - 1;
}

function Understood({ context }: { context: FileContext }): React.ReactElement {
  const written = context.aiStatus === 'complete';
  return (
    <section className={CARD}>
      <h3 className="text-title">What the AI understood</h3>
      {!written && (
        <p className="text-sm text-ink-2">The AI summary is unavailable for this run. What follows was read from the file by code.</p>
      )}
      {context.purpose && <p dir="auto" className="break-words text-base text-ink-1">{context.purpose}</p>}
      {context.system && <p dir="auto" className="break-words text-sm text-ink-2">{context.system}</p>}
      {context.themes.length > 0 && (
        <ul className="grid gap-2 [grid-template-columns:repeat(auto-fill,minmax(min(13rem,100%),1fr))]">
          {context.themes.map((theme, i) => (
            <li key={`${i}-${theme.title}`} className="min-w-0 rounded-sm bg-canvas px-3 py-2">
              <p dir="auto" className="break-words text-sm font-semibold text-ink-1">{theme.title}</p>
              <p dir="auto" className="break-words text-sm text-ink-2">{theme.detail}</p>
              {theme.sections.length > 0 && (
                <p className="mt-1 text-xs text-ink-3">
                  {theme.sections.length === 1 ? 'Section' : 'Sections'} {theme.sections.join(', ')}
                </p>
              )}
            </li>
          ))}
        </ul>
      )}
      {context.conventions && context.sheets.length === 0 && (
        <p dir="auto" className="break-words text-sm text-ink-2">{context.conventions}</p>
      )}
      {context.notes && (
        <p dir="auto" className="break-words text-sm text-ink-2">
          <span className="font-semibold">Your notes:</span> {context.notes}
        </p>
      )}
      {written && (
        <p className="text-xs text-ink-3">
          Written by AI from {context.sheets.length > 0 ? 'the column names, the first rows' : 'the headings and the opening part of the file'}
          {context.notes ? ', your notes' : ''}
          {context.sheets.length > 0 ? ' and a sample of row titles' : ''}. Check it against the file.
        </p>
      )}
    </section>
  );
}

function Counts({ context }: { context: FileContext }): React.ReactElement {
  const rows = context.sheets.reduce((sum, s) => sum + s.rows, 0);
  const hasIds = context.sheets.some((s) => s.idPattern);
  const sections = context.sheets.reduce((sum, s) => sum + s.sections.length, 0);
  const columns = context.sheets.reduce((sum, s) => sum + s.columns.length, 0);
  const items: [number, string][] =
    context.sheets.length > 0
      ? [
          [rows, hasIds ? 'Requirement rows' : 'Rows'],
          [sections, 'Sections'],
          [columns, 'Columns'],
          [context.standards.length, 'Standards named'],
        ]
      : [
          [context.outline?.length ?? 0, 'Headings'],
          [context.tableCount ?? 0, 'Tables'],
          [context.terms.length, 'Abbreviations'],
          [context.standards.length, 'Standards named'],
        ];
  return (
    <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
      {items.map(([value, label]) => (
        <div key={label} className="flex min-w-0 flex-col-reverse rounded-md border border-hairline bg-surface px-3 py-2">
          <dt className="text-xs text-ink-3">{label}</dt>
          <dd className="text-title tabular-nums text-ink-1">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function Structure({ context }: { context: FileContext }): React.ReactElement | null {
  const sheets = context.sheets.filter((s) => s.sections.length > 0);
  if (sheets.length === 0) return null;
  const suggested = sheets.some((s) => s.sections.some((x) => x.nameOrigin === 'ai'));
  return (
    <section className={CARD}>
      <h3 className="text-title">Structure it found</h3>
      {sheets.map((sheet, i) => (
        <div key={`${i}-${sheet.name}`} className="flex flex-col">
          {context.sheets.length > 1 && (
            <p className={LABEL_MICRO}>
              <bdi>{sheet.name ?? 'Unnamed sheet'}</bdi>
            </p>
          )}
          <ul>
            {sheet.sections.map((section, j) => (
              <li
                key={`${j}-${section.number ?? section.name}`}
                className="flex flex-wrap items-baseline gap-x-3 border-t border-hairline py-1.5 text-sm first:border-t-0"
                // Indentation is the hierarchy itself; a narrow screen keeps it small.
                style={{ paddingInlineStart: `${Math.min(depthOf(section.number, section.name), 6) * 0.875}rem` }}
              >
                {section.number && <span className="flex-none font-mono text-xs text-ink-3">Section {section.number}</span>}
                <span dir="auto" className="order-last min-w-0 basis-full break-words text-ink-1 sm:order-none sm:basis-0 sm:grow">
                  {section.name}
                </span>
                {section.rows > 0 && <span className="ml-auto flex-none text-xs tabular-nums text-ink-3">{counted(section.rows, 'row')}</span>}
              </li>
            ))}
          </ul>
        </div>
      ))}
      {suggested && <p className="text-xs text-ink-3">The file numbers its sections but does not name them. These names are AI suggestions.</p>}
    </section>
  );
}

/** A text document's headings, as the file marks them. */
function Outline({ context }: { context: FileContext }): React.ReactElement | null {
  const outline = context.outline ?? [];
  if (outline.length === 0) return null;
  return (
    <section className={CARD}>
      <h3 className="text-title">Structure it found</h3>
      <ul className="max-h-96 overflow-auto" tabIndex={0} aria-label="Headings">
        {outline.map((entry, i) => (
          <li
            key={`${i}-${entry.name}`}
            className="flex items-baseline gap-x-3 border-t border-hairline py-1.5 text-sm first:border-t-0"
            style={{ paddingInlineStart: `${(entry.level - 1) * 0.875}rem` }}
          >
            {entry.number && <span className="flex-none font-mono text-xs text-ink-3">Section {entry.number}</span>}
            <span dir="auto" className="min-w-0 break-words text-ink-1">
              {entry.name}
            </span>
          </li>
        ))}
      </ul>
      <p className="text-xs text-ink-3">The headings as the file marks them. The work items can be grouped differently.</p>
    </section>
  );
}

function Columns({ context }: { context: FileContext }): React.ReactElement {
  return (
    <section className={CARD}>
      <h3 className="text-title">How your columns were read</h3>
      {context.sheets.map((sheet, i) => (
        <div key={`${i}-${sheet.name}`} className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-sm">
            {context.sheets.length > 1 && (
              <caption className={`${LABEL_MICRO} text-left`}>
                <bdi>{sheet.name ?? 'Unnamed sheet'}</bdi>
              </caption>
            )}
            <thead>
              <tr className={LABEL_MICRO}>
                {['Column in file', 'Used as', 'Read by', 'Example'].map((heading) => (
                  <th key={heading} scope="col" className={cn('py-1 pr-3 text-left font-semibold', heading === 'Example' && 'hidden sm:table-cell')}>
                    {heading}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {sheet.columns.map((column, j) => (
                <tr key={`${j}-${column.header}`} className="border-t border-hairline align-top">
                  <td className="py-1.5 pr-3 font-medium text-ink-1">
                    <bdi>{column.header}</bdi>
                  </td>
                  <td className={`py-1.5 pr-3 ${column.role === 'unused' ? 'text-ink-3' : 'text-ink-1'}`}>{ROLE_LABEL[column.role]}</td>
                  <td className="py-1.5 pr-3 text-ink-3">{column.readBy === 'ai' ? 'AI' : 'Code'}</td>
                  <td className="hidden max-w-[20rem] py-1.5 text-ink-2 sm:table-cell">
                    <span dir="auto" className="block truncate" title={column.example ?? undefined}>
                      {column.example}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {(sheet.leftOut?.length ?? 0) > 0 && (
            <p className="mt-2 text-sm text-ink-2">
              Not imported: {sheet.leftOut?.map((x) => counted(x.rows, `${x.type || 'untyped'} row`)).join(', ')}.
            </p>
          )}
        </div>
      ))}
    </section>
  );
}

function GivenText({ text }: { text: string }): React.ReactElement {
  const [copied, setCopied] = useState(false);
  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }
  return (
    <section className={CARD}>
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-title">Context given to the AI</h3>
        <Button variant="outline" size="sm" className="ml-auto" onClick={() => void copy()}>
          {copied ? 'Copied' : 'Copy'}
        </Button>
      </div>
      <p className="text-xs text-ink-3">The file-level text saved for this run, word for word. It is background only, never a source of values.</p>
      {/* focusable so a keyboard reader can scroll it */}
      <pre
        tabIndex={0}
        aria-label="Context given to the AI"
        className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-sm bg-canvas p-3 font-mono text-xs text-ink-1"
      >
        {text}
      </pre>
    </section>
  );
}

/**
 * What a With AI review run learned about the file, shown with the File read phase: the AI's reading of it, its structure and columns,
 * and the exact text the AI was given. Open, not folded: it is what the reader checks the run against.
 */
export function FileContextPanel({ context }: { context: FileContext }): React.ReactElement {
  return (
    <div className="mb-4 flex flex-col gap-3" data-testid="file-context">
      <Understood context={context} />
      <Counts context={context} />
      <Structure context={context} />
      <Outline context={context} />
      {context.sheets.length > 0 && <Columns context={context} />}
      <GivenText text={context.text} />
    </div>
  );
}
