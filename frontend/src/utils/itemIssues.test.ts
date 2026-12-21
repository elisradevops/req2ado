import { describe, it, expect } from 'vitest';
import { itemIssues, structureFindingsFor } from './itemIssues';
import { buildKindGroups } from './warningKinds';
import { missingValuesOf } from './proposal';

describe('itemIssues', () => {
  it('is empty for a clean requirement', () => {
    expect(itemIssues({ type: 'Requirement', qualityScore: 90, groundingScore: 0.9 })).toEqual([]);
  });

  it('says a low score in one sentence with the weakest category in words', () => {
    const [issue] = itemIssues({ type: 'Requirement', qualityScore: 42, qualityCategoryScores: { testability: 35, clarity: 80 } });
    expect(issue.text).toBe('Quality 42 of 100. Weakest: testability (35).');
  });

  it('drops trailing punctuation from an organisation\'s category name', () => {
    const [issue] = itemIssues({ type: 'Requirement', qualityScore: 45, qualityCategoryScores: { 'Verifiable?': 20 } });
    expect(issue.text).toBe('Quality 45 of 100. Weakest: verifiable (20).');
  });

  it('gives an Epic or Feature no score, confidence or source-overlap issue, whatever the data holds', () => {
    for (const type of ['Epic', 'Feature']) {
      expect(itemIssues({ type, qualityScore: 5, qualityConfidence: 'low', groundingScore: 0.01, qualityCategoryScores: { capabilityClarity: 1 } })).toEqual([]);
    }
  });

  it('names the missing values of a needs-input note, and says it plainly when none are known', () => {
    const named = '<div><p><b>Needs author input</b></p><p>Unresolved value(s) in this requirement: <span data-missing-value="TBD">TBD</span>, <span data-missing-value="XXX">XXX</span>. Acceptance criteria were not proposed.</p></div>';
    expect(itemIssues({ type: 'Requirement', proposal: { kind: 'needs-input', html: named } })[0].text).toBe('Missing value in the source: TBD, XXX. Ask the author.');
    const bare = '<div><p><b>Needs author input</b></p><p>This requirement needs a value that the text does not provide. Acceptance criteria were not proposed.</p></div>';
    expect(itemIssues({ type: 'Requirement', proposal: { kind: 'needs-input', html: bare } })[0].text).toBe('The source leaves a value open. Ask the author.');
  });

  it('shows a stale score as stale, not as a low score', () => {
    const issues = itemIssues({ type: 'Requirement', qualityScore: 10, qualityStale: true });
    expect(issues.map((issue) => issue.id)).toEqual(['stale']);
  });

  it('never uses the words verdict or grounding', () => {
    const text = itemIssues({ type: 'Requirement', qualityScore: 20, qualityConfidence: 'low', groundingScore: 0.05 }).map((i) => i.text).join(' ');
    expect(text).not.toMatch(/verdict|grounding/i);
  });
});

describe('missingValuesOf', () => {
  it('reads the marked values, and falls back to the sentence of an older job', () => {
    expect(missingValuesOf('<p><span data-missing-value="TBD">TBD</span></p>')).toEqual(['TBD']);
    expect(missingValuesOf('<div><p>Unresolved value(s) in this requirement: TBD, ??. Acceptance criteria were not proposed.</p></div>')).toEqual(['TBD', '??']);
    expect(missingValuesOf(undefined)).toEqual([]);
  });
});

describe('itemIssues with a long organisation-defined category name', () => {
  it('keeps the line short and puts the full name under Why', () => {
    const long = 'Numerical limits include units, tolerances, and measurement point.';
    const [issue] = itemIssues({ type: 'Requirement', qualityScore: 45, qualityCategoryScores: { [long]: 30 } });
    expect(issue.text.length).toBeLessThan(90);
    expect(issue.text).toMatch(/^Quality 45 of 100\. Weakest: numerical limits include units, tolerances, and… \(30\)\.$/);
    expect(issue.why).toBe('The weakest check is "numerical limits include units, tolerances, and measurement point", at 30 of 100.');
  });

  it('adds no Why for a short name', () => {
    const [issue] = itemIssues({ type: 'Requirement', qualityScore: 45, qualityCategoryScores: { testability: 30 } });
    expect(issue.why).toBeUndefined();
  });
});

describe('itemIssues: a suggestion kept with the item', () => {
  it('is an issue while nobody decided on it, and not after it was accepted, rejected or parked', () => {
    const waiting = itemIssues({ type: 'Requirement', suggestion: { decision: 'pending' } });
    expect(waiting).toEqual([expect.objectContaining({ id: 'suggestion-waiting', severity: 'review', reviewable: true })]);
    for (const decision of ['accepted', 'rejected', 'discussed']) {
      expect(itemIssues({ type: 'Requirement', suggestion: { decision } })).toEqual([]);
    }
  });

  it('also applies to an Epic, which has no score to report', () => {
    expect(itemIssues({ type: 'Epic', suggestion: { decision: 'pending' } }).map((issue) => issue.id)).toEqual(['suggestion-waiting']);
  });

  it('names who suggested it: With AI review while the job ran, or the item\'s assistant', () => {
    expect(itemIssues({ type: 'Feature', suggestion: { decision: 'pending', origin: 'ai_review' } })[0].text).toBe('With AI review suggested a rewrite. Review it before moving on.');
    expect(itemIssues({ type: 'Requirement', suggestion: { decision: 'pending' } })[0].text).toBe('The assistant suggested a rewrite. Review it before moving on.');
  });
});


describe('structure findings in the item issues', () => {
  it('lists the integrity findings that name the item, marked as structure, apart from quality', () => {
    const issues = itemIssues({
      type: 'Requirement',
      qualityScore: 95,
      structureFindings: [
        { kind: 'requirement_holds_others', title: 'Item holds other requirements', group: 'fix' },
        { kind: 'conflict_judgment_skipped', title: 'Near-duplicates not checked for conflicts', group: 'review' },
      ],
    });
    expect(issues.map((issue) => [issue.id, issue.severity, issue.text])).toEqual([
      ['structure-requirement_holds_others', 'fix', 'Structure: Item holds other requirements.'],
      ['structure-conflict_judgment_skipped', 'review', 'Structure: Near-duplicates not checked for conflicts.'],
    ]);
  });
});

describe('structureFindingsFor: a decided finding is shown as resolved, never as still to do (R2)', () => {
  const groups = buildKindGroups([
    { kind: 'missing_source_reference', severity: 'needs_review', raw: 'm', nodeIds: ['a'], detail: {}, acknowledged: true },
    { kind: 'near_duplicate_conflict', severity: 'needs_review', raw: 'c', nodeIds: ['a', 'b'], detail: {} },
    { kind: 'requirement_holds_others', severity: 'needs_review', raw: 'h', nodeIds: ['a'], detail: {} },
  ]);

  it('marks an accepted kind and a reviewed item resolved, but not a conflict the item was only reviewed for', () => {
    const findings = structureFindingsFor(groups, new Set(['a']), new Set()).get('a')!;
    expect(Object.fromEntries(findings.map((f) => [f.kind, f.resolved]))).toEqual({
      missing_source_reference: true,
      near_duplicate_conflict: false,
      requirement_holds_others: true,
    });
    const issues = itemIssues({ type: 'Requirement', structureFindings: findings });
    expect(issues.find((i) => i.id === 'structure-missing_source_reference')).toMatchObject({ severity: 'info', text: expect.stringMatching(/Resolved\.$/) });
    expect(issues.find((i) => i.id === 'structure-near_duplicate_conflict')?.severity).toBe('fix');
  });

  it('resolves the conflict for both items once one of them is left out', () => {
    const findings = structureFindingsFor(groups, new Set(), new Set(['b']));
    expect(findings.get('a')!.find((f) => f.kind === 'near_duplicate_conflict')?.resolved).toBe(true);
  });
});

// Owner, 2026-12-16 ("too cluttered"): ONE askable review issue for the item's quality, its overall % and how many graded categories need
// work; the categories and their conditions are listed once, in the quality details, which the issue opens (showsQuality).
describe('itemIssues of a check-graded item', () => {
  const checks = [
    { category: 'Traceable?', kind: 'judgment' as const, question: 'Id?', condition: 'Has its own identifier.', source: 'Traceability.pptx', verdict: 'pass' as const, evidence: 'PWR-010' },
    { category: 'Traceable?', kind: 'judgment' as const, question: 'Source?', condition: 'Refers to its source requirement.', source: 'Traceability.pptx', verdict: 'fail' as const, evidence: '' },
    { category: 'Traceable?', kind: 'judgment' as const, question: 'Unit?', condition: 'States a value with its unit.', source: 'Style.docx', verdict: 'pass' as const, evidence: '28 V' },
    { category: 'Measurable?', kind: 'judgment' as const, question: 'Tolerance?', condition: '', verdict: 'fail' as const, evidence: '' },
  ];

  it('raises one askable issue with how many graded categories need work (the overall % is the quality row\'s), opening the details instead of a Why', () => {
    const issues = itemIssues({
      type: 'Requirement',
      qualityScore: 33,
      qualityCategoryScores: { 'Traceable?': 67, 'Measurable?': 0, 'Clear?': 100, completeness_as_requirement: 100 },
      qualityFailedCategories: ['Traceable?', 'Measurable?'],
      qualityChecks: checks,
    });
    const quality = issues.filter((issue) => issue.id.startsWith('condition') || issue.id.startsWith('quality'));
    expect(quality).toHaveLength(1);
    expect(quality[0]).toMatchObject({ id: 'quality-conditions', severity: 'review', askable: true, showsQuality: true, text: '2 of 3 categories need work.' });
    expect(quality[0].why).toBeUndefined();
  });

  it('says one category in the singular', () => {
    const [issue] = itemIssues({ type: 'Requirement', qualityScore: 67, qualityCategoryScores: { 'Traceable?': 67 }, qualityFailedCategories: ['Traceable?'], qualityChecks: checks.slice(0, 3) });
    expect(issue.text).toBe('1 of 1 category needs work.');
  });

  it('raises nothing about quality for an item the write will not create: a skipped duplicate or a reused item', () => {
    for (const action of ['dedup_skip', 'reuse', 'create'] as const) {
      const issues = itemIssues({ type: 'Requirement', action, qualityScore: 33, qualityCategoryScores: { 'Traceable?': 67 }, qualityFailedCategories: ['Traceable?'], qualityChecks: checks.slice(0, 3) });
      expect(issues.some((issue) => issue.id === 'quality-conditions')).toBe(action === 'create');
    }
  });

  it('raises nothing about quality when every judged condition is met', () => {
    expect(itemIssues({ type: 'Requirement', qualityScore: 100, qualityCategoryScores: { 'Traceable?': 100 }, qualityFailedCategories: [], qualityChecks: [checks[0]] })).toEqual([]);
  });
});
