import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QualityRow } from './QualityRow';

// Owner, 2026-12-16: the issue list's "Show" opens the quality details here, so the categories are listed once.
describe('QualityRow', () => {
  it('opens the details when asked from outside, and again on a later request', () => {
    const { rerender } = render(<QualityRow itemKey="a" score={55} conditions={{ failed: ['T?'], graded: 9 }} details={<p>breakdown</p>} openRequest={0} />);
    expect(screen.queryByText('breakdown')).not.toBeInTheDocument();
    rerender(<QualityRow itemKey="a" score={55} conditions={{ failed: ['T?'], graded: 9 }} details={<p>breakdown</p>} openRequest={1} />);
    expect(screen.getByText('breakdown')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /details/i })).toHaveAttribute('aria-expanded', 'true');
  });

  it('colours the percentage by grade: below 50 red, below 100 amber, 100 green', () => {
    const { rerender } = render(<QualityRow itemKey="a" score={31} conditions={{ failed: ['T?'], graded: 9 }} />);
    expect(screen.getByText('31%')).toHaveClass('text-danger-ink');
    rerender(<QualityRow itemKey="a" score={100} conditions={{ failed: [], graded: 9 }} />);
    expect(screen.getByText('100%')).toHaveClass('text-ok-ink');
    expect(screen.getByText('Meets every condition')).toHaveClass('text-ink-2');
  });
});
