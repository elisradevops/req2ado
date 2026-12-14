import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { JobLifecycleSteps, lifecyclePhases } from './JobLifecycleSteps';
import type { JobStage, NarrationEvent } from '../api/events';

function stateOf(label: string): string | null {
  return screen.getByText(label).closest('li')?.querySelector('[data-state]')?.getAttribute('data-state') ?? null;
}

describe('JobLifecycleSteps', () => {
  it('renders all 6 survey steps, 4 for baseline (no Analyze/Score)', () => {
    const survey = render(<JobLifecycleSteps mode="survey" status="running" stage="parse" latestNarrationPhase={null} />);
    expect(screen.getByText('Analyze')).toBeInTheDocument();
    expect(screen.getByText('Score')).toBeInTheDocument();
    survey.unmount();

    render(<JobLifecycleSteps mode="baseline" status="running" stage="parse" latestNarrationPhase={null} />);
    expect(screen.queryByText('Analyze')).not.toBeInTheDocument();
    expect(screen.queryByText('Score')).not.toBeInTheDocument();
    expect(screen.getAllByText('Parse').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Write').length).toBeGreaterThan(0);
  });

  it('shows a queued, non-spinning "current" step while pending', () => {
    render(<JobLifecycleSteps mode="survey" status="pending" stage={null} latestNarrationPhase={null} />);
    expect(stateOf('Parse')).toBe('awaiting');
    expect(stateOf('Write')).toBe('pending');
  });

  it('marks the running step "current" from stage alone, with no narration yet', () => {
    render(<JobLifecycleSteps mode="survey" status="running" stage="parse" latestNarrationPhase={null} />);
    expect(stateOf('Parse')).toBe('current');
    expect(stateOf('Analyze')).toBe('pending');
  });

  it('keeps the Parse step current during the whole-document overview, even before the stage event arrives', () => {
    render(<JobLifecycleSteps mode="survey" status="running" stage={null} latestNarrationPhase="primer" />);
    expect(stateOf('Parse')).toBe('current');
    expect(stateOf('Analyze')).toBe('pending');
  });

  it('does not keep Parse current for a stale overview narration once the job has moved on to analysis', () => {
    render(<JobLifecycleSteps mode="survey" status="running" stage="infer_hierarchy_start" latestNarrationPhase="primer" />);
    expect(stateOf('Analyze')).toBe('current');
  });

  it('does not regress from Score back to Analyze during detect_conflicts/regroup_roots/infer_trace_links', () => {
    // infer_trace_links included -- confirmed live: leaving it out of this
    // guard regressed the stepper backward to "Analyze" during trace/coverage
    // link resolution, the exact bug this whole condition exists to prevent.
    const cases: NarrationEvent['phase'][] = [
      'detect_conflicts',
      'regroup_roots',
      'infer_trace_links',
      'score_requirements',
      'score_requirements_done',
    ];
    for (const phase of cases) {
      const { unmount } = render(<JobLifecycleSteps mode="survey" status="running" stage="infer_hierarchy_start" latestNarrationPhase={phase} />);
      expect(stateOf('Score')).toBe('current');
      expect(stateOf('Analyze')).toBe('done');
      unmount();
    }
  });

  it('shows a phase-specific tooltip for detect_conflicts/regroup_roots/infer_trace_links instead of Score\'s static "judging quality" tip', async () => {
    const cases: [NarrationEvent['phase'], string][] = [
      ['detect_conflicts', /near-duplicate\/conflicting values/i],
      ['regroup_roots', /grouping disconnected sections/i],
      ['infer_trace_links', /trace\/coverage links/i],
    ];
    for (const [phase, expectedTip] of cases) {
      const { unmount } = render(<JobLifecycleSteps mode="survey" status="running" stage="infer_hierarchy_start" latestNarrationPhase={phase} />);
      fireEvent.focus(screen.getByLabelText('More information'));
      expect(await screen.findByText(expectedTip)).toBeInTheDocument();
      expect(screen.queryByText(/judging each drafted requirement/i)).not.toBeInTheDocument();
      unmount();
    }
  });

  it('recognizes the dedup_check NARRATION phase even before the coarser dedup_check STAGE arrives', () => {
    // Real bug this fixes (confirmed live): dedup_check is both a JobStage
    // (checked via `stage`) and its own NarrationEvent phase, with real
    // content that starts arriving before the coarser stage event catches
    // up. In that real gap, `stage` is still whatever it was during
    // scoring -- without this fix, the stepper fell through to the
    // hardcoded "Analyze" default (visibly regressing backward from
    // Score), then jumped straight to Dedup check once `stage` finally
    // updated, skipping Score entirely on the way.
    render(<JobLifecycleSteps mode="survey" status="running" stage="infer_hierarchy_start" latestNarrationPhase="dedup_check" />);
    expect(stateOf('Parse')).toBe('done');
    expect(stateOf('Analyze')).toBe('done');
    expect(stateOf('Score')).toBe('done');
    expect(stateOf('Dedup check')).toBe('current');
  });

  it('marks dedup_check as current from stage, and everything before it done', () => {
    render(<JobLifecycleSteps mode="survey" status="running" stage="dedup_check" latestNarrationPhase={null} />);
    expect(stateOf('Parse')).toBe('done');
    expect(stateOf('Analyze')).toBe('done');
    expect(stateOf('Score')).toBe('done');
    expect(stateOf('Dedup check')).toBe('current');
    expect(stateOf('Review')).toBe('pending');
  });

  it('renders Review as "awaiting" (not a bare pending number) while diff_ready', () => {
    render(<JobLifecycleSteps mode="survey" status="diff_ready" stage="diff_ready" latestNarrationPhase={null} />);
    expect(stateOf('Review')).toBe('awaiting');
    expect(stateOf('Write')).toBe('pending');
    // awaiting must render visually distinct from pending, not the same state.
    expect(stateOf('Review')).not.toBe(stateOf('Write'));
  });

  it('marks Write "current" while writing, with everything before it done', () => {
    render(<JobLifecycleSteps mode="survey" status="writing" stage="writing" latestNarrationPhase={null} />);
    expect(stateOf('Review')).toBe('done');
    expect(stateOf('Write')).toBe('current');
  });

  it('marks every step done once succeeded', () => {
    render(<JobLifecycleSteps mode="survey" status="succeeded" stage="diff_ready" latestNarrationPhase={null} />);
    for (const label of ['Parse', 'Analyze', 'Score', 'Dedup check', 'Review', 'Write']) {
      expect(stateOf(label)).toBe('done');
    }
  });

  it('marks Review done and Write explicitly "skipped" (not pending) once rejected', () => {
    render(<JobLifecycleSteps mode="survey" status="rejected" stage="diff_ready" latestNarrationPhase={null} />);
    expect(stateOf('Review')).toBe('done');
    expect(stateOf('Write')).toBe('skipped');
  });

  it.each(['failed', 'cancelled'] as const)('freezes the reached step as "failed" on %s, everything before it done', (status) => {
    render(<JobLifecycleSteps mode="survey" status={status} stage={'dedup_check' as JobStage} latestNarrationPhase={null} />);
    expect(stateOf('Parse')).toBe('done');
    expect(stateOf('Dedup check')).toBe('failed');
    expect(stateOf('Review')).toBe('pending');
  });

  it.each(['failed', 'cancelled'] as const)(
    'on a terminal %s job loaded fresh (stage never set -- SSE only connects for a still-live job), falls back to latestNarrationPhase instead of defaulting to Analyze',
    (status) => {
      // Confirmed live: a job that reached infer_trace_links (deep into
      // Score/Dedup-check territory) before dying, then viewed as an
      // already-terminal page load (stage stays null -- JobDetail.tsx's SSE
      // effect never opens for a job that's already failed/cancelled),
      // showed "failed at Analyze" -- the terminal branch checked only
      // `stage`, never `latestNarrationPhase`, unlike the running branch
      // just above it.
      render(<JobLifecycleSteps mode="survey" status={status} stage={null} latestNarrationPhase="infer_trace_links" />);
      expect(stateOf('Score')).toBe('failed');
      expect(stateOf('Analyze')).toBe('done');
    },
  );
});

describe('the Write step\'s tip', () => {
  it.each(['baseline', 'survey'] as const)('does not say writing is under way before anything is written (%s)', (mode) => {
    const write = lifecyclePhases(mode, 'diff_ready', null).phases.find((phase) => phase.key === 'write')!;
    expect(write.purpose).not.toMatch(/^Writing\b/);
    // The safety statement lives in SafetyLine alone; the step says only what it does.
    expect(write.purpose).not.toMatch(/nothing is written/i);
    expect(write.purpose).toMatch(/cannot be undone/i);
    expect(write.pendingLine).toBe('Writes approved items. Cannot be undone.');
  });
});

describe('lifecyclePhases', () => {
  it('gives SURVEY six phases and BASELINE four, in order', () => {
    expect(lifecyclePhases('survey', 'running', 'infer_hierarchy_start').phases.map((p) => p.key)).toEqual([
      'parse', 'analyze', 'score', 'dedupCheck', 'review', 'write',
    ]);
    expect(lifecyclePhases('baseline', 'running', 'parse').phases.map((p) => p.key)).toEqual(['parse', 'dedupCheck', 'review', 'write']);
  });

  it('reports the same live key and states the horizontal stepper paints', () => {
    const { liveKey, phases } = lifecyclePhases('survey', 'running', 'infer_hierarchy_start');
    expect(liveKey).toBe('analyze');
    expect(phases.map((p) => p.state)).toEqual(['done', 'current', 'pending', 'pending', 'pending', 'pending']);
  });

  it('keeps the whole-tree passes on Score, so the live phase never steps back to Analyze', () => {
    expect(lifecyclePhases('survey', 'running', 'infer_hierarchy_start', 'infer_trace_links').liveKey).toBe('score');
  });

  it('paints a rejected run\'s Write phase skipped, and carries each phase\'s purpose sentence', () => {
    const { phases } = lifecyclePhases('survey', 'rejected', 'diff_ready');
    expect(phases.find((p) => p.key === 'write')?.state).toBe('skipped');
    expect(phases.find((p) => p.key === 'review')?.purpose).toMatch(/waiting for your review/i);
    expect(phases.find((p) => p.key === 'review')?.pendingLine).toBe('Your review of the proposed items');
  });
});

// 2026-12-14: a reading that stops is shown on its own step, after a File read that completed (no more "Parse" failing).
describe('lifecyclePhases with a structure reading', () => {
  it('marks Sections failed and File read done when the reading stopped the job', async () => {
    const { lifecyclePhases } = await import('./JobLifecycleSteps');
    const { phases, liveKey } = lifecyclePhases('baseline', 'failed', null, null, { reads: true, failedStage: 'structure' });
    expect(liveKey).toBe('structure');
    expect(phases.map((p) => `${p.label}:${p.state}`)).toEqual(['File read:done', 'Sections:failed', 'Dedup check:pending', 'Review:pending', 'Write:pending']);
  });
  it('shows Sections as current while the file is read, and keeps the old steps for a job that reads no structure', async () => {
    const { lifecyclePhases } = await import('./JobLifecycleSteps');
    expect(lifecyclePhases('baseline', 'running', 'structure', null, { reads: true }).phases.map((p) => `${p.label}:${p.state}`).slice(0, 2)).toEqual(['File read:done', 'Sections:current']);
    expect(lifecyclePhases('baseline', 'failed', 'parse', null).phases.map((p) => p.label)).toEqual(['Parse', 'Dedup check', 'Review', 'Write']);
  });
});
