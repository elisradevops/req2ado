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

  const barColour = (): string => (screen.getByTestId('quality-summary').querySelector('span[style]') as HTMLElement).style.background;

  it('colours the percentage by grade, with the same limits as the bar beside it: below 50 red, 50-74 amber, 75 and above green', () => {
    const { rerender } = render(<QualityRow itemKey="a" score={31} conditions={{ failed: ['T?'], graded: 9 }} />);
    expect(screen.getByText('31%')).toHaveClass('text-danger-ink');
    rerender(<QualityRow itemKey="a" score={74} conditions={{ failed: ['T?'], graded: 9 }} />);
    expect(screen.getByText('74%')).toHaveClass('text-warning-ink');
    expect(barColour()).toBe('var(--color-warning)');
    rerender(<QualityRow itemKey="a" score={76} conditions={{ failed: ['T?'], graded: 9 }} />);
    expect(screen.getByText('76%')).toHaveClass('text-ok-ink');
    expect(barColour()).toBe('var(--color-ok)'); // the number and the bar beside it no longer use different limits
    rerender(<QualityRow itemKey="a" score={100} conditions={{ failed: [], graded: 9 }} />);
    expect(screen.getByText('100%')).toHaveClass('text-ok-ink');
    expect(screen.getByText('Meets every condition')).toHaveClass('text-ink-2');
  });
});
