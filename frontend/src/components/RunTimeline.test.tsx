import { render, screen, fireEvent } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { RunTimeline } from './RunTimeline';
import type { JobEventRecord } from '../api/jobs';

const baseEvents: JobEventRecord[] = [
  {
    id: '1',
    jobId: 'j1',
    phase: 'parse',
    message: 'parse',
    detail: null,
    severity: 'info',
    createdAt: '2026-12-27T10:21:00.000Z',
  },
  {
    id: '2',
    jobId: 'j1',
    phase: 'parse',
    message: 'Finished parsing the document -- 0 block(s), 1 table(s), 0 figure(s)',
    detail: null,
    severity: 'info',
    createdAt: '2026-12-27T10:23:00.000Z',
  },
  {
    id: '3',
    jobId: 'j1',
    phase: 'parse',
    message: 'Detected a table t0 (table 1 of 1) -- 21 row(s) (not ID-shaped, will go through LLM analysis)',
    detail: null,
    severity: 'info',
    createdAt: '2026-12-27T10:23:01.000Z',
  },
  {
    id: '4',
    jobId: 'j1',
    phase: 'structure',
    message: 'Finding sections and requirements: part 1 of 2',
    detail: null,
    severity: 'info',
    createdAt: '2026-12-27T10:23:10.000Z',
  },
  {
    id: '5',
    jobId: 'j1',
    phase: 'structure',
    message: 'Finding sections and requirements: part 2 of 2',
    detail: null,
    severity: 'info',
    createdAt: '2026-12-27T10:24:00.000Z',
  },
  {
    id: '6',
    jobId: 'j1',
    phase: 'failed',
    message: 'failed',
    detail: { problems: 'start_not_found', part: 2 },
    severity: 'error',
    createdAt: '2026-12-27T10:24:05.000Z',
  },
  {
    id: '7',
    jobId: 'j1',
    phase: 'parse',
    message: 'parse',
    detail: null,
    severity: 'info',
    createdAt: '2026-12-27T10:27:00.000Z',
  },
  {
    id: '8',
    jobId: 'j1',
    phase: 'structure',
    message: 'Finding sections and requirements: part 2 of 2',
    detail: null,
    severity: 'info',
    createdAt: '2026-12-27T10:28:00.000Z',
  },
  {
    id: '9',
    jobId: 'j1',
    phase: 'failed',
    message: 'failed',
    detail: { problems: 'start_not_found,title_not_found', part: 2 },
    severity: 'error',
    createdAt: '2026-12-27T10:29:00.000Z',
  },
];

describe('RunTimeline', () => {
  it('groups events into attempts, expands only the latest, and translates failure codes', () => {
    render(<RunTimeline events={baseEvents} />);
    expect(screen.getByText('Attempt 2')).toBeInTheDocument();
    expect(screen.getByText('Attempt 1')).toBeInTheDocument();
    expect(
      screen.getByText("The model's response could not be matched back to the exact text in part 2."),
    ).toBeInTheDocument();
    // Technical log is collapsed by default
    expect(screen.queryByText(/not ID-shaped/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByText(/Show technical log/));
    expect(screen.getByText(/not ID-shaped/)).toBeInTheDocument();
  });

  it('returns null when there are no events', () => {
    const { container } = render(<RunTimeline events={[]} />);
    expect(container.firstChild).toBeNull();
  });
});
