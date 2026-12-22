import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { TreeQualityCell } from './TreeQualityCell';

// Owner decision 2026-12-15 (approved mockup): the tree shows ONLY the item's overall grade; red border when any condition is unmet, "—" when
// nothing is graded, and the tooltip names the failing category.
describe('TreeQualityCell', () => {
  const scores = { 'Traceable?': 67, 'Unambiguous?': 100, 'Singular?': 100, completeness_as_requirement: 100 };

  it('shows the overall grade with a red border and names the failing category', () => {
    render(<TreeQualityCell entry={{ type: 'Requirement', qualityScore: 89, qualityCategoryScores: scores, qualityFailedCategories: ['Traceable?'] }} />);
    const cell = screen.getByRole('img', { name: 'Overall quality 89%, average of 3 graded categories; Traceable? has an unmet condition' });
    expect(cell).toHaveTextContent('89%');
    expect(cell).toHaveAttribute('data-failed', 'true');
    expect(cell).toHaveAttribute('title', 'Overall quality 89%, average of 3 graded categories; Traceable? has an unmet condition');
  });

  it('names every failing category', () => {
    render(
      <TreeQualityCell
        entry={{ type: 'Requirement', qualityScore: 70, qualityCategoryScores: scores, qualityFailedCategories: ['Traceable?', 'Measurable?'] }}
      />,
    );
    expect(screen.getByRole('img', { name: /Traceable\? and Measurable\? have unmet conditions$/ })).toBeInTheDocument();
  });

  it('shows a clean grade without the red border', () => {
    render(<TreeQualityCell entry={{ type: 'Requirement', qualityScore: 100, qualityCategoryScores: { 'Traceable?': 100 }, qualityFailedCategories: [] }} />);
    const cell = screen.getByRole('img', { name: 'Overall quality 100%, every judged condition met' });
    expect(cell).toHaveAttribute('data-failed', 'false');
  });

  it('shows a dash when nothing is graded', () => {
    render(<TreeQualityCell entry={{ type: 'Requirement', qualityScore: null, qualityFailedCategories: [] }} />);
    expect(screen.getByRole('img', { name: 'Nothing graded yet' })).toHaveTextContent('—');
  });

  it('says a grade predates the last edit', () => {
    render(<TreeQualityCell entry={{ type: 'Requirement', qualityScore: 100, qualityCategoryScores: { 'Traceable?': 100 }, qualityFailedCategories: [], qualityStale: true }} />);
    expect(screen.getByRole('img', { name: /graded before your last edit$/ })).toBeInTheDocument();
  });

  it('shows nothing for an Epic or Feature, or for an item never graded by conditions', () => {
    const { container } = render(
      <>
        <TreeQualityCell entry={{ type: 'Feature', qualityScore: 80, qualityFailedCategories: ['Traceable?'] }} />
        <TreeQualityCell entry={{ type: 'Requirement', qualityScore: 80 }} />
      </>,
    );
    expect(container).toBeEmptyDOMElement();
  });
});

describe('TreeQualityCell: graded by conditions before failed categories were stored', () => {
  it('shows the overall with a red border, failing the categories below 100%', () => {
    render(
      <TreeQualityCell
        entry={{
          type: 'Requirement',
          qualityScore: 86,
          qualityChecks: [{ category: 'Traceable?', verdict: 'fail' }] as never[],
          qualityCategoryScores: { 'Complete?': 100, 'Traceable?': 0, completeness_as_requirement: 100 },
        }}
      />,
    );
    const cell = screen.getByRole('img', { name: 'Overall quality 86%, average of 2 graded categories; Traceable? has an unmet condition' });
    expect(cell).toHaveAttribute('data-failed', 'true');
  });
});

// Owner, 2026-12-16 (informative colour): the grade's colour says how far it is (below 50 red, 50-79 amber, 80 and above green; 80 from 2026-12-22) with a fill bar
// to its level, and Check is amber everywhere (the flag, the "Check" filter): an unmet condition gives the cell an amber border.
describe('TreeQualityCell: colour by grade, amber for Check', () => {
  const failing = (score: number) => (
    <TreeQualityCell
      entry={{ type: 'Requirement', qualityScore: score, qualityCategoryScores: { 'Traceable?': 0, 'Clear?': 100 }, qualityFailedCategories: ['Traceable?'] }}
    />
  );

  it('colours a low grade red and a middle grade amber, so 33% and 55% no longer look alike', () => {
    const { unmount } = render(failing(33));
    expect(screen.getByRole('img')).toHaveAttribute('data-band', 'failing');
    expect(screen.getByTestId('quality-cell-fill')).toHaveStyle({ width: '33%' });
    unmount();
    render(failing(55));
    expect(screen.getByRole('img')).toHaveAttribute('data-band', 'partial');
    expect(screen.getByTestId('quality-cell-fill')).toHaveStyle({ width: '55%' });
  });

  it('colours 80 and above green and 79 amber, the limits of the word beside a grade ("Solid" from 80), so 81% no longer looks like 50%', () => {
    const cases: [number, string][] = [[49, 'failing'], [50, 'partial'], [79, 'partial'], [80, 'good'], [81, 'good']];
    for (const [score, band] of cases) {
      const { unmount } = render(failing(score));
      expect(screen.getByRole('img')).toHaveAttribute('data-band', band);
      unmount();
    }
    render(failing(81));
    expect(screen.getByRole('img')).toHaveClass('text-ok-ink');
    expect(screen.getByRole('img')).toHaveClass('border-warning'); // still in Check: the border says so
  });

  it('shows nothing for an item the write will not create, and the grade again once it is created', () => {
    const entry = (action: string) => ({ type: 'Requirement', action, qualityScore: 31, qualityCategoryScores: { 'Traceable?': 0, 'Clear?': 100 }, qualityFailedCategories: ['Traceable?'] });
    const { container, rerender } = render(<TreeQualityCell entry={entry('dedup_skip')} />);
    expect(container).toBeEmptyDOMElement();
    rerender(<TreeQualityCell entry={entry('reuse')} />);
    expect(container).toBeEmptyDOMElement();
    rerender(<TreeQualityCell entry={entry('create')} />);
    expect(screen.getByRole('img')).toHaveTextContent('31%');
  });

  it('gives an item in Check an amber border, not a red one', () => {
    render(failing(33));
    expect(screen.getByRole('img')).toHaveClass('border-warning');
    expect(screen.getByRole('img')).not.toHaveClass('border-danger');
  });

  it('shows a grade with every condition met in green with no amber border', () => {
    render(<TreeQualityCell entry={{ type: 'Requirement', qualityScore: 100, qualityCategoryScores: { 'Clear?': 100 }, qualityFailedCategories: [] }} />);
    expect(screen.getByRole('img')).toHaveAttribute('data-band', 'met');
    expect(screen.getByRole('img')).not.toHaveClass('border-warning');
  });
});
