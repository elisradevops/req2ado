import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { NodeDetailPanel } from './NodeDetailPanel';
import { ToastProvider } from './ToastProvider';
import type { DryRunDiffEntry } from './DiffTree';

// Owner decision 2026-12-15: a check-graded item shows each category's grade by its KB conditions, not a gauge with one number.
const checked: DryRunDiffEntry = {
  localId: 'e1', parentLocalId: null, type: 'Requirement', title: 'PWR-010', description: 'The power supply shall deliver 28 V.', action: 'create', customerId: null,
  qualityScore: 83,
  qualityCategoryScores: { 'Traceable?': 67, 'Unambiguous?': 100 },
  qualityFailedCategories: ['Traceable?'],
  qualityChecks: [
    { category: 'Traceable?', kind: 'judgment', question: 'Own id?', condition: 'Each requirement has its own identifier.', source: 'Traceability.pptx', verdict: 'pass', evidence: 'PWR-010' },
    { category: 'Traceable?', kind: 'judgment', question: 'Unit?', condition: 'States a value with its unit.', source: 'Traceability.pptx', verdict: 'pass', evidence: '28 V' },
    { category: 'Traceable?', kind: 'judgment', question: 'Source?', condition: 'Refers to its source requirement.', source: 'Traceability.pptx', verdict: 'fail', evidence: '' },
    { category: 'Unambiguous?', kind: 'judgment', question: 'One reading?', condition: 'Can be read only one way.', source: 'Style.docx', verdict: 'pass', evidence: 'shall deliver' },
  ],
};

function renderPanel(entry: DryRunDiffEntry) {
  return render(
    <ToastProvider>
      <NodeDetailPanel entry={entry} jobStatus="diff_ready" jobId="job-1" />
    </ToastProvider>,
  );
}

describe('NodeDetailPanel quality of a check-graded item', () => {
  it('shows the condition meters in place of the score gauge and "Why this score?"', () => {
    renderPanel(checked);
    expect(screen.getByTestId('condition-meters')).toBeInTheDocument();
    expect(screen.getByText('1 of 2 graded categories has unmet conditions')).toBeInTheDocument();
    expect(screen.getByText('2 of 3 conditions met')).toBeInTheDocument();
    expect(screen.queryByText(/why this score/i)).not.toBeInTheDocument();
    expect(screen.queryByText('/ 100')).not.toBeInTheDocument();
  });

  it('still shows the meters when no category could be graded (no overall grade)', () => {
    renderPanel({
      ...checked,
      qualityScore: null,
      qualityCategoryScores: null,
      qualityFailedCategories: [],
      qualityCategoryStatus: { 'Feasible?': 'not_applicable' },
      qualityChecks: [{ category: 'Feasible?', kind: 'judgment', question: 'Buildable?', verdict: 'not_applicable', evidence: '' }],
    });
    expect(screen.getByText('No category could be graded yet')).toBeInTheDocument();
    expect(screen.queryByText('Not scored yet.')).not.toBeInTheDocument();
  });
});
