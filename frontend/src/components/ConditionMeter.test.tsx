import { describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { ConditionMeters, categoryGrades, type QualityCheckResult } from './ConditionMeter';

const check = (overrides: Partial<QualityCheckResult>): QualityCheckResult => ({
  category: 'Traceable?',
  kind: 'judgment',
  question: 'Does it have its own identifier?',
  conditionId: 'c1',
  condition: 'Each requirement has its own identifier.',
  source: 'Traceability.pptx',
  verdict: 'pass',
  evidence: 'PWR-010',
  ...overrides,
});

const checks: QualityCheckResult[] = [
  check({}),
  check({ conditionId: 'c2', condition: 'States a measured value with its unit.', source: 'Traceability.pptx, Style guide.docx', evidence: '28 V within 2 s' }),
  check({
    conditionId: 'c3',
    condition: 'Each requirement refers to its source requirement.',
    question: 'Does it refer to where it comes from?',
    verdict: 'fail',
    evidence: '',
  }),
  check({ category: 'Verifiable?', conditionId: 'v1', condition: 'States how it is verified.', verdict: 'pass', evidence: 'by test' }),
  check({ category: 'Verifiable?', conditionId: 'v2', condition: 'Is linked to a Test Case (Tested By).', verdict: 'not_applicable', evidence: '' }),
  check({ category: 'Unambiguous?', conditionId: 'u1', condition: 'Can be read only one way.', kind: 'judgment', verdict: 'pass', evidence: 'shall deliver' }),
  check({ category: 'Feasible?', conditionId: 'f1', condition: 'It can be built with the available technology.', verdict: 'not_applicable', evidence: '' }),
  check({ category: 'Measurable?', conditionId: 'm1', condition: 'States a tolerance.', kind: 'judgment', verdict: 'unanswered', evidence: '' }),
];

const scores = { 'Traceable?': 67, 'Verifiable?': 100, 'Unambiguous?': 100 };
const status = { 'Feasible?': 'not_applicable', 'Measurable?': 'insufficient_evidence' } as const;

function meter(name: string): HTMLElement {
  return screen.getByRole('listitem', { name: new RegExp(`^${name.replace('?', '\\?')}`) });
}

describe('categoryGrades', () => {
  it('counts conditions met of those judged per category, keeping the ones not judged apart', () => {
    const grades = categoryGrades(checks, scores, status);
    const traceable = grades.find((g) => g.name === 'Traceable?');
    expect(traceable).toMatchObject({ percent: 67, met: 2, judged: 3, failed: 1 });
    expect(traceable?.segments).toEqual(['met', 'met', 'not_met']);
    expect(grades.find((g) => g.name === 'Verifiable?')).toMatchObject({ percent: 100, met: 1, judged: 1 });
    expect(grades.find((g) => g.name === 'Verifiable?')?.segments).toEqual(['met', 'not_judged']);
    expect(grades.find((g) => g.name === 'Feasible?')).toMatchObject({ percent: null, status: 'not_applicable', segments: ['not_judged'] });
    expect(grades.find((g) => g.name === 'Measurable?')).toMatchObject({ percent: null, status: 'insufficient_evidence', segments: ['not_judged'] });
  });

  it('computes met ÷ judged when the server sent no score for a graded category', () => {
    const [grade] = categoryGrades([check({}), check({ conditionId: 'c2', verdict: 'fail' }), check({ conditionId: 'c3', verdict: 'fail' })], {}, {});
    expect(grade.percent).toBe(33);
  });
});

// Owner, 2026-12-16 ("looks so bad and unappealing"): the breakdown is a calm scorecard. Categories are grouped Needs work / Fully met /
// Not graded, each with one solid bar (met ÷ judged) and a tone by grade; conditions are listed with a status pill, unmet first, the source
// once per category when every condition shares it. No hatched segments. Every condition is judged by the model (owner rule, 2026-12-16):
// no reviewer and nothing pending in Azure DevOps.
describe('ConditionMeters', () => {
  const render89 = () => render(<ConditionMeters checks={checks} categoryScores={scores} categoryStatus={status} overall={89} />);

  it('heads a failing item with how many categories have unmet conditions, and folds the rest into one line per group', () => {
    render89();
    expect(screen.getByText('1 of 3 graded categories has unmet conditions')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Fully met · 2 categories/ })).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByRole('button', { name: /Not graded · 2 categories/ })).toHaveAttribute('aria-expanded', 'false');
  });

  // Owner, 2026-12-16 ("too cluttered, eye strain"): no coloured count line, no explanation paragraph (the ⓘ says it), no legend.
  it('has no coloured count line, no explanation paragraph and no legend', () => {
    render89();
    expect(screen.queryByTestId('condition-counts')).toBeNull();
    expect(screen.queryByTestId('condition-legend')).toBeNull();
    expect(screen.queryByText(/conditions met ÷ conditions judged/)).toBeNull();
  });

  it('heads an item that meets every judged condition positively', () => {
    render(<ConditionMeters checks={[checks[0], checks[1]]} categoryScores={{ 'Traceable?': 100 }} categoryStatus={null} overall={100} />);
    expect(screen.getByText('Every judged condition is met')).toBeInTheDocument();
  });

  it('groups the categories: needs work (lowest grade first), fully met, not graded', () => {
    render(
      <ConditionMeters
        checks={[...checks, check({ category: 'Necessary?', conditionId: 'n1', condition: 'States its rationale.', verdict: 'fail', evidence: '' })]}
        categoryScores={{ ...scores, 'Necessary?': 0 }}
        categoryStatus={status}
        overall={60}
      />,
    );
    const group = (name: string) => screen.getByRole('group', { name });
    expect(within(group('Needs work')).getAllByRole('listitem', { name: /\?$/ }).map((li) => li.getAttribute('aria-label'))).toEqual(['Necessary?', 'Traceable?']);
    expect(within(group('Fully met')).queryAllByRole('listitem', { name: /\?$/ })).toHaveLength(0); // folded
    fireEvent.click(screen.getByRole('button', { name: /Fully met/ }));
    fireEvent.click(screen.getByRole('button', { name: /Not graded/ }));
    expect(within(group('Fully met')).getAllByRole('listitem', { name: /\?$/ }).map((li) => li.getAttribute('aria-label'))).toEqual(['Verifiable?', 'Unambiguous?']);
    expect(within(group('Not graded')).getAllByRole('listitem', { name: /\?$/ }).map((li) => li.getAttribute('aria-label'))).toEqual(['Feasible?', 'Measurable?']);
  });

  it('gives each category its count, grade and a tone by grade (below 50 failing, below 100 partly met, 100 met)', () => {
    render(
      <ConditionMeters
        checks={[...checks, check({ category: 'Necessary?', conditionId: 'n1', condition: 'States its rationale.', kind: 'judgment', verdict: 'fail', evidence: '' })]}
        categoryScores={{ ...scores, 'Necessary?': 0 }}
        categoryStatus={status}
        overall={60}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /Fully met/ }));
    fireEvent.click(screen.getByRole('button', { name: /Not graded/ }));
    expect(within(meter('Traceable?')).getByText('2 of 3 conditions met')).toBeInTheDocument();
    expect(within(meter('Traceable?')).getByText('67%')).toBeInTheDocument();
    expect(meter('Traceable?')).toHaveAttribute('data-tone', 'partial');
    expect(meter('Necessary?')).toHaveAttribute('data-tone', 'failing');
    expect(meter('Unambiguous?')).toHaveAttribute('data-tone', 'met');
    expect(meter('Feasible?')).toHaveAttribute('data-tone', 'none');
    expect(within(meter('Verifiable?')).getByText('1 of 1 conditions met · 1 does not apply')).toBeInTheDocument();
  });

  it('labels categories without a grade in words, with no percentage', () => {
    render89();
    fireEvent.click(screen.getByRole('button', { name: /Not graded/ }));
    expect(within(meter('Feasible?')).getByText('Does not apply')).toBeInTheDocument();
    expect(within(meter('Measurable?')).getByText('The text says too little')).toBeInTheDocument();
    expect(within(meter('Feasible?')).queryByText(/%$/)).toBeNull();
  });

  it('puts the grade colour on the number only: no bars and no coloured edges', () => {
    render89();
    expect(screen.queryByTestId('category-bar')).toBeNull();
    expect(within(meter('Traceable?')).getByText('67%')).toHaveClass('text-warning-ink');
    expect(meter('Traceable?').className).not.toMatch(/border-l-(danger|warning|ok)/);
  });

  it('opens a category with an unmet condition and lists unmet conditions first, each with a status pill', () => {
    render89();
    const traceable = meter('Traceable?');
    expect(within(traceable).getByRole('button', { expanded: true })).toBeInTheDocument();
    const rows = within(traceable).getAllByRole('listitem', { name: /^Condition/ });
    expect(rows).toHaveLength(3);
    expect(rows[0]).toHaveTextContent('Each requirement refers to its source requirement.');
    expect(within(rows[0]).getByText('Not met')).toBeInTheDocument();
    // A "Not met" row never says "Not found in the text": that repeated the pill and gave no reason (owner, 2026-12-17).
    expect(rows[0]).not.toHaveTextContent('Not found in the text');
    expect(within(rows[1]).getByText('Met')).toBeInTheDocument();
    expect(rows[1]).toHaveTextContent('“PWR-010”');
  });

  // Owner, 2026-12-17: "Not found in the text" is no reason. A condition asking for several things says which of them the item shows and
  // which it lacks; a part this item does not need is not listed.
  it('says what a Not met condition lacks and what it shows, leaving out the parts this item does not need', () => {
    const parts = [
      { asks: 'thresholds', quote: 'shall not exceed 14.5 kg', needed: true },
      { asks: 'trigger', quote: '', needed: true },
      { asks: 'response', quote: '', needed: true },
      { asks: 'exceptions', quote: '', needed: false },
    ];
    render(<ConditionMeters checks={[check({ category: 'Complete?', condition: 'States trigger, response and thresholds where needed.', verdict: 'fail', evidence: '', parts })]} categoryScores={{ 'Complete?': 0 }} categoryStatus={null} />);
    const [row] = within(meter('Complete?')).getAllByRole('listitem', { name: /^Condition/ });
    expect(within(row).getByText('Missing:').parentElement).toHaveTextContent('Missing: trigger, response');
    expect(within(row).getByText('Shown:').parentElement).toHaveTextContent('Shown: thresholds “shall not exceed 14.5 kg”');
    expect(row).not.toHaveTextContent('exceptions');
    expect(row).not.toHaveTextContent('Not found in the text');
  });

  it('adds nothing under a Not met condition that asks for one thing, or that has no parts (an older job)', () => {
    const one = [{ asks: 'a requirement must not conflict', quote: '', needed: true }];
    render(
      <ConditionMeters
        checks={[
          check({ category: 'Complete?', conditionId: 'a', condition: 'One thing.', verdict: 'fail', evidence: '', parts: one }),
          check({ category: 'Complete?', conditionId: 'b', condition: 'No parts stored.', verdict: 'fail', evidence: '' }),
        ]}
        categoryScores={{ 'Complete?': 0 }}
        categoryStatus={null}
      />,
    );
    const rows = within(meter('Complete?')).getAllByRole('listitem', { name: /^Condition/ });
    for (const row of rows) {
      expect(row).not.toHaveTextContent(/Missing:|Shown:|Not found in the text/);
    }
  });

  // Owner, 2026-12-16 ("too cluttered"): only the lowest-graded category opens by itself; the source is named once for the whole card.
  it('opens only the lowest-graded category that needs work', () => {
    render(
      <ConditionMeters
        checks={[...checks, check({ category: 'Necessary?', conditionId: 'n1', condition: 'States its rationale.', verdict: 'fail', evidence: '' })]}
        categoryScores={{ ...scores, 'Necessary?': 0 }}
        categoryStatus={status}
        overall={60}
      />,
    );
    expect(within(meter('Necessary?')).getByRole('button', { expanded: true })).toBeInTheDocument();
    expect(within(meter('Traceable?')).getByRole('button', { expanded: false })).toBeInTheDocument();
  });

  it('names one shared document once for the whole card, not under every category', () => {
    const one = 'Standard.pdf';
    render(
      <ConditionMeters
        checks={[
          check({ verdict: 'fail', evidence: '', source: one }),
          check({ category: 'Verifiable?', conditionId: 'v1', condition: 'States how it is verified.', verdict: 'fail', evidence: '', source: one }),
        ]}
        categoryScores={{ 'Traceable?': 0, 'Verifiable?': 0 }}
        categoryStatus={null}
        overall={0}
      />,
    );
    expect(screen.getAllByText(/Standard\.pdf/)).toHaveLength(1);
    expect(screen.getByText('All conditions from Standard.pdf')).toBeInTheDocument();
  });

  it('names the source once when every condition of the category shares it, and on each row when they differ', () => {
    render(
      <ConditionMeters
        checks={[check({ verdict: 'fail', evidence: '' }), check({ conditionId: 'c2', condition: 'States its parent.', verdict: 'fail', evidence: '' })]}
        categoryScores={{ 'Traceable?': 0 }}
        categoryStatus={null}
        overall={0}
      />,
    );
    expect(screen.getByText('All conditions from Traceability.pptx')).toBeInTheDocument();
    expect(screen.queryByText(/^from Traceability\.pptx/)).toBeNull();
    cleanupAndRender89();
    expect(within(meter('Traceable?')).getAllByText(/^from /).length).toBeGreaterThan(0);
  });

  it('has no reviewer and nothing pending in Azure DevOps anywhere: the model judges every condition (owner rule, 2026-12-16)', () => {
    render89();
    fireEvent.click(screen.getByRole('button', { name: /Fully met/ }));
    fireEvent.click(within(meter('Verifiable?')).getByRole('button'));
    expect(screen.queryByText(/reviewer/i)).toBeNull();
    expect(screen.queryByText(/pending/i)).toBeNull();
    expect(screen.queryByText(/by code/i)).toBeNull();
  });

  it('shows a verdict an older job stored for a reviewer or for Azure DevOps as not judged', () => {
    render(
      <ConditionMeters
        checks={[
          check({ verdict: 'fail', evidence: '' }),
          check({ conditionId: 'p1', condition: 'Is linked to a Test Case.', verdict: 'pending_ado' as unknown as QualityCheckResult['verdict'], evidence: '' }),
          check({ conditionId: 'r1', condition: 'Trace links are complete.', verdict: 'reviewer' as unknown as QualityCheckResult['verdict'], evidence: '' }),
        ]}
        categoryScores={{ 'Traceable?': 0 }}
        categoryStatus={null}
        overall={0}
      />,
    );
    const rows = within(meter('Traceable?')).getAllByRole('listitem', { name: /^Condition/ });
    expect(rows).toHaveLength(3);
    expect(within(meter('Traceable?')).getAllByText('Not judged')).toHaveLength(2);
    expect(screen.queryByText(/reviewer|pending/i)).toBeNull();
  });

  it('marks an uncertain verdict and one that does not apply', () => {
    render(
      <ConditionMeters
        checks={[
          check({ verdict: 'fail', evidence: '' }),
          check({ conditionId: 'p1', condition: 'Is linked to a Test Case.', verdict: 'not_applicable', evidence: '' }),
          check({ conditionId: 'q1', condition: 'Terms are defined.', verdict: 'uncertain', evidence: '' }),
        ]}
        categoryScores={{ 'Traceable?': 0 }}
        categoryStatus={null}
        overall={0}
      />,
    );
    const traceable = meter('Traceable?');
    expect(within(traceable).getByText('Does not apply')).toBeInTheDocument();
    expect(within(traceable).getByText('Uncertain')).toBeInTheDocument();
  });

  it('keeps a category that meets every condition closed until asked, then shows its conditions', () => {
    render89();
    fireEvent.click(screen.getByRole('button', { name: /Fully met/ }));
    const unambiguous = meter('Unambiguous?');
    const toggle = within(unambiguous).getByRole('button', { expanded: false });
    expect(within(unambiguous).queryByText('Can be read only one way.')).toBeNull();
    fireEvent.click(toggle);
    expect(within(unambiguous).getByText('Can be read only one way.')).toBeInTheDocument();
  });

  it('falls back to the check question when a check has no KB condition', () => {
    render(<ConditionMeters checks={[check({ condition: '', conditionId: null, verdict: 'fail', source: '' })]} categoryScores={{ 'Traceable?': 0 }} categoryStatus={null} overall={0} />);
    expect(screen.getByText('Does it have its own identifier?')).toBeInTheDocument();
  });

  it('with nothing graded says so instead of a count', () => {
    render(<ConditionMeters checks={[checks[6]]} categoryScores={{}} categoryStatus={{ 'Feasible?': 'not_applicable' }} overall={null} />);
    expect(screen.getByText('No category could be graded yet')).toBeInTheDocument();
  });
});

function cleanupAndRender89(): void {
  cleanup();
  render(<ConditionMeters checks={checks} categoryScores={scores} categoryStatus={status} overall={89} />);
}
