import { describe, expect, it } from 'vitest';
import { runStartedAt } from './runStartedAt';

const at = (minute: number): string => `2026-01-01T10:${String(minute).padStart(2, '0')}:00.000Z`;

describe('runStartedAt', () => {
  const firstAttempt = [
    { phase: 'parse', at: at(0), attempt: 1 },
    { phase: 'failed', at: at(5), attempt: 1 },
  ];

  it('is null after a retry until the new attempt records an event', () => {
    expect(runStartedAt(firstAttempt, false, 2)).toBeNull();
  });

  it('starts at the new attempt, not the earlier one', () => {
    const events = [...firstAttempt, { phase: 'describe_figure', at: at(21), attempt: 2 }, { phase: 'parse', at: at(20), attempt: 2 }];
    expect(runStartedAt(events, false, 2)).toBe(at(20));
  });

  it('counts unstamped events for the first attempt only', () => {
    expect(runStartedAt([{ phase: 'parse', at: at(1) }], false, 1)).toBe(at(1));
    expect(runStartedAt([{ phase: 'parse', at: at(1) }], false, 2)).toBeNull();
  });

  it('starts a write at its first event, leaving out the review wait', () => {
    const events = [
      ...firstAttempt,
      { phase: 'diff_ready', at: at(10) },
      { phase: 'writing', at: at(40) },
      { phase: 'writing', at: at(41) },
    ];
    expect(runStartedAt(events, true, 1)).toBe(at(40));
  });

  it('ignores a failed write when the items are written again', () => {
    const events = [
      { phase: 'diff_ready', at: at(10) },
      { phase: 'writing', at: at(12) },
      { phase: 'diff_ready', at: at(13) },
    ];
    expect(runStartedAt(events, true, 1)).toBeNull();
    expect(runStartedAt([...events, { phase: 'writing', at: at(30) }], true, 1)).toBe(at(30));
  });
});
