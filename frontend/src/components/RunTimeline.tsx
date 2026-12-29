import { useMemo, useState } from 'react';
import { CheckCircle2, ChevronDown, ChevronRight, Clock, XCircle } from 'lucide-react';
import type { AuditEntry, JobEventRecord } from '../api/jobs';
import { formatDateTime } from '../utils/formatDateTime';
import { cn } from '../lib/cn';

export interface RunTimelineProps {
  events: JobEventRecord[];
  fallbackAudit?: AuditEntry[];
  className?: string;
}

type StageStatus = 'completed' | 'failed' | 'cancelled';

interface RunStage {
  key: string;
  label: string;
  status: StageStatus;
  summary: string | null;
  errorText: string | null;
  durationMs: number | null;
}

interface RunAttempt {
  attemptNumber: number;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  status: StageStatus;
  stages: RunStage[];
  rawEntries: AuditEntry[];
}

function formatDuration(ms: number): string {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

function formatClock(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
}

function translateFailureMessage(raw: string, detail?: Record<string, unknown> | null): string {
  const part = typeof detail?.part === 'number' ? detail.part : null;
  const partSuffix = part != null ? ` in part ${part}` : '';
  const combined = `${raw} ${String(detail?.errorMessage ?? '')} ${String(detail?.problems ?? '')}`;
  if (/start_not_found|title_not_found/.test(combined)) {
    return `The model's response could not be matched back to the exact text${partSuffix}.`;
  }
  if (/overlap_unresolved/.test(combined)) {
    return `The model assigned overlapping text spans${partSuffix}.`;
  }
  if (/part_too_slow/.test(combined)) {
    return `Part ${part ?? 'of the file'} exceeded the model timeout limit — try a faster model.`;
  }
  if (typeof detail?.errorMessage === 'string' && detail.errorMessage.trim()) {
    return detail.errorMessage.trim();
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === 'failed') {
    return 'The run stopped before completing this step.';
  }
  return trimmed;
}

function summarizeParseEntries(entries: AuditEntry[]): string | null {
  const parts: string[] = [];
  for (const e of entries) {
    const m = e.message;
    const finished = /Finished parsing the document.*?(\d+)\s+block\(s\),\s*(\d+)\s+table\(s\),\s*(\d+)\s+figure\(s\)/i.exec(m);
    if (finished) {
      const blocks = Number(finished[1]);
      const tables = Number(finished[2]);
      const figures = Number(finished[3]);
      if (blocks > 0) parts.push(`${blocks} ${blocks === 1 ? 'block' : 'blocks'}`);
      if (tables > 0) parts.push(`${tables} ${tables === 1 ? 'table' : 'tables'}`);
      if (figures > 0) parts.push(`${figures} ${figures === 1 ? 'figure' : 'figures'}`);
    }
    const tableRow = /Detected a table.*?--\s*(\d+)\s+row\(s\)/i.exec(m);
    if (tableRow) {
      const rows = Number(tableRow[1]);
      parts.push(`${rows} ${rows === 1 ? 'row' : 'rows'}`);
    }
  }
  if (parts.length === 0) return null;
  return Array.from(new Set(parts)).join(' · ');
}

function stageKeyOf(entry: { phase?: string; message: string }): 'parse' | 'structure' | 'diff' | 'terminal' {
  const phase = (entry.phase ?? '').toLowerCase();
  const msg = entry.message.trim().toLowerCase();
  if (phase === 'failed' || phase === 'cancelled' || msg === 'failed' || msg === 'cancelled') return 'terminal';
  if (phase === 'parse' || msg === 'parse' || msg.includes('parsing the document') || msg.includes('detected a table') || msg.includes('reading the file')) {
    return 'parse';
  }
  if (
    phase === 'structure' ||
    phase === 'level' ||
    msg === 'structure' ||
    msg.includes('finding sections and requirements')
  ) {
    return 'structure';
  }
  return 'diff';
}

function buildAttempts(events: JobEventRecord[], fallbackAudit: AuditEntry[]): RunAttempt[] {
  const source: (AuditEntry & { phase?: string; detail?: Record<string, unknown> | null; severity?: string })[] =
    events.length > 0 ? events : fallbackAudit;
  if (source.length === 0) return [];

  const groups: typeof source[] = [];
  let current: typeof source = [];
  let sawTerminal = false;

  for (const item of source) {
    const key = stageKeyOf(item);
    const isStart = key === 'parse' && (item.message.trim().toLowerCase() === 'parse' || (item.phase ?? '').toLowerCase() === 'parse');
    if (sawTerminal && isStart && current.length > 0) {
      groups.push(current);
      current = [];
      sawTerminal = false;
    }
    current.push(item);
    if (key === 'terminal') sawTerminal = true;
  }
  if (current.length > 0) groups.push(current);

  return groups.map((group, idx) => {
    const startedAt = group[0].createdAt;
    const endedAt = group[group.length - 1].createdAt;
    const durationMs = Math.max(0, new Date(endedAt).getTime() - new Date(startedAt).getTime());

    const terminal = [...group].reverse().find((e) => stageKeyOf(e) === 'terminal');
    const isCancelled =
      terminal != null &&
      ((terminal.phase ?? '').toLowerCase() === 'cancelled' || terminal.message.trim().toLowerCase() === 'cancelled');
    const status: StageStatus = terminal ? (isCancelled ? 'cancelled' : 'failed') : 'completed';

    const byStage = new Map<'parse' | 'structure' | 'diff', typeof source>();
    for (const entry of group) {
      const k = stageKeyOf(entry);
      if (k === 'terminal') continue;
      const list = byStage.get(k) ?? [];
      list.push(entry);
      byStage.set(k, list);
    }

    const stages: RunStage[] = [];
    const stageOrder: ('parse' | 'structure' | 'diff')[] = ['parse', 'structure', 'diff'];
    const labels: Record<'parse' | 'structure' | 'diff', string> = {
      parse: 'Document parsed',
      structure: 'Structure & requirements',
      diff: 'Diff & quality checks',
    };

    const presentKeys = stageOrder.filter((k) => (byStage.get(k)?.length ?? 0) > 0);
    const failedKey = status !== 'completed' ? presentKeys[presentKeys.length - 1] ?? null : null;

    for (const k of presentKeys) {
      const list = byStage.get(k)!;
      const startMs = new Date(list[0].createdAt).getTime();
      const endMs = new Date(list[list.length - 1].createdAt).getTime();
      const stageDur = Number.isFinite(startMs) && Number.isFinite(endMs) ? Math.max(0, endMs - startMs) : null;
      const isFailedStage = k === failedKey;
      const stageStatus: StageStatus = isFailedStage ? status : 'completed';

      let summary: string | null = null;
      if (k === 'parse') {
        summary = summarizeParseEntries(list);
      } else if (k === 'structure') {
        const partMatches = list
          .map((e) => /part\s+(\d+)\s+of\s+(\d+)/i.exec(e.message))
          .filter((m): m is RegExpExecArray => m !== null);
        if (partMatches.length > 0) {
          const totalParts = Math.max(...partMatches.map((m) => Number(m[2])));
          summary = `${totalParts} ${totalParts === 1 ? 'part' : 'parts'}`;
        }
      }

      const errorText = isFailedStage && terminal ? translateFailureMessage(terminal.message, terminal.detail) : null;

      stages.push({
        key: k,
        label: labels[k],
        status: stageStatus,
        summary,
        errorText,
        durationMs: stageDur,
      });
    }

    return {
      attemptNumber: idx + 1,
      startedAt,
      endedAt,
      durationMs,
      status,
      stages,
      rawEntries: group,
    };
  });
}

function StageIcon({ status }: { status: StageStatus }): React.ReactElement {
  if (status === 'completed') return <CheckCircle2 className="h-4 w-4 flex-none text-emerald-600" aria-hidden="true" />;
  if (status === 'failed') return <XCircle className="h-4 w-4 flex-none text-red-600" aria-hidden="true" />;
  return <Clock className="h-4 w-4 flex-none text-ink-3" aria-hidden="true" />;
}

export function RunTimeline({ events, fallbackAudit = [], className }: RunTimelineProps): React.ReactElement | null {
  const attempts = useMemo(() => buildAttempts(events, fallbackAudit), [events, fallbackAudit]);
  const newestFirst = useMemo(() => [...attempts].reverse(), [attempts]);
  const [openAttempts, setOpenAttempts] = useState<Record<number, boolean>>({});
  const [showTechLog, setShowTechLog] = useState(false);

  if (attempts.length === 0) return null;

  const allRaw = attempts.flatMap((a) => a.rawEntries);

  return (
    <div className={cn('flex flex-col gap-3', className)} data-testid="run-timeline">
      {newestFirst.map((attempt, index) => {
        const isLatest = index === 0;
        const expanded = openAttempts[attempt.attemptNumber] ?? isLatest;
        const statusLabel = attempt.status === 'failed' ? 'Failed' : attempt.status === 'cancelled' ? 'Cancelled' : 'Completed';
        const statusColor =
          attempt.status === 'failed' ? 'text-red-700' : attempt.status === 'cancelled' ? 'text-ink-3' : 'text-emerald-700';

        return (
          <div key={attempt.attemptNumber} className="rounded-md border border-hairline bg-canvas">
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => setOpenAttempts((prev) => ({ ...prev, [attempt.attemptNumber]: !expanded }))}
              className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs"
            >
              {expanded ? (
                <ChevronDown className="h-3.5 w-3.5 flex-none text-ink-3" aria-hidden="true" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5 flex-none text-ink-3" aria-hidden="true" />
              )}
              <span className="font-semibold text-ink-1">Attempt {attempt.attemptNumber}</span>
              <span className={cn('font-medium', statusColor)}>{statusLabel}</span>
              <span className="ml-auto flex-none font-mono tabular-nums text-ink-3">
                {formatClock(attempt.startedAt)} – {formatClock(attempt.endedAt)} ({formatDuration(attempt.durationMs)})
              </span>
            </button>

            {expanded && (
              <div className="flex flex-col gap-2 border-t border-hairline px-3 py-2.5">
                {attempt.stages.map((stage) => (
                  <div key={stage.key} className="flex items-start gap-2.5 text-xs">
                    <StageIcon status={stage.status} />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-baseline gap-2">
                        <span className="font-medium text-ink-1">{stage.label}</span>
                        {stage.summary && <span className="text-ink-3">{stage.summary}</span>}
                        {stage.durationMs != null && stage.durationMs > 0 && (
                          <span className="ml-auto flex-none font-mono tabular-nums text-ink-3">
                            {formatDuration(stage.durationMs)}
                          </span>
                        )}
                      </div>
                      {stage.errorText && <p className="mt-0.5 text-red-700">{stage.errorText}</p>}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        );
      })}

      <div className="flex flex-col gap-1.5">
        <button
          type="button"
          aria-expanded={showTechLog}
          onClick={() => setShowTechLog((v) => !v)}
          className="self-start text-xs font-medium text-ink-3 underline hover:text-ink-1"
        >
          {showTechLog ? 'Hide technical log' : `Show technical log (${allRaw.length} events)`}
        </button>
        {showTechLog && (
          <div className="max-h-56 overflow-y-auto rounded-md border border-hairline bg-canvas p-2.5">
            {allRaw.map((entry) => (
              <p key={entry.id} className="flex gap-2.5 text-xs">
                <span className="flex-none text-ink-3">{formatDateTime(entry.createdAt)}</span>
                <span className="font-mono text-ink-2 [overflow-wrap:anywhere]">{entry.message}</span>
              </p>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
