import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { StepsFold } from './StepsFold';

// Owner, 2026-12-17: in review the finished steps are one line, not a strip of their own. The tabs stay in the page (hidden) so the review
// panel's aria-labelledby still resolves, and one click shows them.
describe('StepsFold', () => {
  it('is one closed line that says where the run stands, with its content kept but hidden', () => {
    render(<StepsFold summary="5 of 7 steps done · Review now"><button role="tab" id="phase-tab-review">Review</button></StepsFold>);
    const toggle = screen.getByRole('button', { name: /^Steps/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle).toHaveTextContent('5 of 7 steps done · Review now');
    expect(document.getElementById('phase-tab-review')).not.toBeNull(); // still there for aria-labelledby
    expect(screen.queryByRole('tab', { name: 'Review' })).toBeNull(); // but not shown or read
  });

  it('shows the steps on one click and hides them again on the next', () => {
    render(<StepsFold summary="x"><button role="tab">Review</button></StepsFold>);
    const toggle = screen.getByRole('button', { name: /^Steps/ });
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('tab', { name: 'Review' })).toBeInTheDocument();
    fireEvent.click(toggle);
    expect(screen.queryByRole('tab', { name: 'Review' })).toBeNull();
  });
});
