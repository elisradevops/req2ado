import { AI_LABEL_HTML, AI_LABEL_TEXT, canonicalizeForCompare, composeAdoDescriptionHtml, composeAdoDiscussionHtml, composeAdoReviewNoteHtml, composeImpactHtml, normalizeAdoStoredHtml, splitProposal, toAdoDescriptionHtml, withoutAiLabel } from '../src/modules/pipeline/description-html';

// Every written description ends with the AI label (owner decision 2026-12-14).
const written = (text: string): string => `${toAdoDescriptionHtml(text)}${AI_LABEL_HTML}`;

describe('toAdoDescriptionHtml', () => {
  it('wraps plain prose in a paragraph', () => {
    expect(toAdoDescriptionHtml('The backplane shall support 7 slots.')).toBe('<p>The backplane shall support 7 slots.</p>\n');
  });

  it('converts **bold**, *italic*, and ~~strikethrough~~ to real tags', () => {
    const html = toAdoDescriptionHtml('This is **bold**, *italic*, and ~~struck~~.');
    expect(html).toContain('<strong>bold</strong>');
    expect(html).toContain('<em>italic</em>');
    expect(html).toContain('<del>struck</del>');
  });

  it('writes a description converted from a tracker export\'s HTML as real tags, never as literal markup', () => {
    // What ingestion stores for `<div><b>Requirement (R-1):</b> It shall start.</div><ul><li>one</li><li>two</li></ul>`.
    const html = toAdoDescriptionHtml('**Requirement (R-1):** It shall start.\n\n**Notes:**\n\n- one\n- two');
    expect(html).toContain('<strong>Requirement (R-1):</strong>');
    expect(html).toContain('<ul>');
    expect((html.match(/<li>/g) ?? []).length).toBe(2);
    expect(html).not.toContain('&lt;div');
    expect(html).not.toContain('&lt;b&gt;');
  });

  it('converts an unordered list, including nested items, to real <ul>/<li>', () => {
    const html = toAdoDescriptionHtml('- Slot A\n- Slot B\n  - Sub-slot B1\n- Slot C');
    expect(html).toContain('<ul>');
    expect((html.match(/<li>/g) ?? []).length).toBe(4);
  });

  it('converts a numbered list to real <ol>/<li>', () => {
    const html = toAdoDescriptionHtml('1. First\n2. Second\n3. Third');
    expect(html).toContain('<ol>');
    expect((html.match(/<li>/g) ?? []).length).toBe(3);
  });

  it('emits no inline font-family or color -- ADO\'s own rich-text editor supplies its own defaults', () => {
    const html = toAdoDescriptionHtml('**Bold** text with a list:\n- one\n- two');
    expect(html).not.toMatch(/font-family/i);
    expect(html).not.toMatch(/color\s*:/i);
    expect(html).not.toContain('style=');
  });

  it('escapes a literal angle-bracket placeholder instead of swallowing it as a phantom HTML tag', () => {
    // Confirmed real content pattern in extracted spec text: "<TBD>" as a
    // not-yet-determined placeholder. CommonMark's raw-HTML rule would
    // otherwise treat "<TBD>" as an (unknown but syntactically valid) tag
    // and silently drop it from the rendered output.
    const html = toAdoDescriptionHtml('SBC Tiger - <TBD>, Zodiac - 12V');
    // Escaping `<` is the part THIS module is responsible for (CommonMark's
    // raw-HTML rule keys off it); marked's own text-node renderer escapes
    // the trailing `>` on top of that.
    expect(html).toContain('&lt;TBD&gt;');
  });

  it('treats a single newline as a line break (breaks: true), not a run-on sentence', () => {
    const html = toAdoDescriptionHtml('Line one.\nLine two.');
    expect(html).toContain('<br>');
  });

  it('passes a pre-rendered <table> block through as real HTML instead of escaping it to garbled text', () => {
    // Regression: ingestion's _table_to_html already produces trusted,
    // pre-escaped table HTML for ADO's rich-text field. Escaping its `<`
    // like ordinary text turned every table in every ADO work item into
    // an unreadable "&lt;table&gt;&lt;tr&gt;..." line.
    const description = 'Intro text.\n<table><tr><td>Cell A</td><td>Cell B</td></tr></table>';
    const html = toAdoDescriptionHtml(description);
    expect(html).toContain('<table><tr><td>Cell A</td><td>Cell B</td></tr></table>');
    expect(html).not.toContain('&lt;table&gt;');
  });

  it('still escapes a literal angle-bracket placeholder sitting next to a real <table> block', () => {
    const description = 'Value: <TBD>\n<table><tr><td>Cell A</td></tr></table>';
    const html = toAdoDescriptionHtml(description);
    expect(html).toContain('&lt;TBD&gt;');
    expect(html).toContain('<table><tr><td>Cell A</td></tr></table>');
  });

  it('passes a table using the real Phase 1 semantic shape (<thead>/<th>/colspan/<caption>) through completely intact', () => {
    // Regression: ingestion's _table_to_html is being rewritten away from
    // the old flat <table><tr><td> shape to real semantic HTML --
    // <thead>, <th>, colspan/rowspan, and <caption>. TABLE_BLOCK_PATTERN's
    // job is only to find the outer <table>...</table> boundaries so its
    // content bypasses angle-bracket escaping; it must not care what tags
    // live inside that boundary, or every one of these new tags would
    // regress into unreadable "&lt;thead&gt;" garbage in the real ADO item.
    const description =
      'Intro text.\n<table><caption>Slot allocation</caption><thead><tr><th colspan="2">Slot</th></tr></thead>' +
      '<tbody><tr><td>A</td><td>B</td></tr></tbody></table>';
    const html = toAdoDescriptionHtml(description);
    expect(html).toContain(
      '<table><caption>Slot allocation</caption><thead><tr><th colspan="2">Slot</th></tr></thead>' +
        '<tbody><tr><td>A</td><td>B</td></tr></tbody></table>',
    );
    expect(html).not.toContain('&lt;thead&gt;');
    expect(html).not.toContain('&lt;th');
    expect(html).not.toContain('&lt;caption&gt;');
  });

  it('tolerates attributes on the opening <table> tag itself without breaking the block match', () => {
    // A bare `<table>` pattern (no `[^>]*`) would fail to match this block
    // at all, since the opening tag no longer matches literally -- the
    // whole block (including its genuinely-safe style attribute) would
    // fall through to the general escaping path and come out as garbled
    // "&lt;table style=..." text. `style="..."` here previews Phase 2
    // (out of scope for this task's content), but the REGEX must already
    // tolerate it since it's just "some attribute on the opening tag" as
    // far as matching is concerned.
    const description = '<table style="width:100%; border-collapse:collapse"><tr><td>Cell</td></tr></table>';
    const html = toAdoDescriptionHtml(description);
    expect(html).toContain('<table style="width:100%; border-collapse:collapse"><tr><td>Cell</td></tr></table>');
    expect(html).not.toContain('&lt;table');
  });

  it('still escapes a literal angle-bracket placeholder next to a semantically-rich table block', () => {
    // Same non-regression guarantee as the earlier bare-<table> version of
    // this test, re-proven against the new richer shape: the fix to
    // tolerate attributes/nested tags inside the trusted block must not
    // accidentally widen what counts as "inside the block" and start
    // swallowing unrelated prose <TBD> as HTML.
    const description =
      'Value: <TBD>\n<table><thead><tr><th>H</th></tr></thead><tbody><tr><td>Cell A</td></tr></tbody></table>';
    const html = toAdoDescriptionHtml(description);
    expect(html).toContain('&lt;TBD&gt;');
    expect(html).toContain('<table><thead><tr><th>H</th></tr></thead><tbody><tr><td>Cell A</td></tr></tbody></table>');
  });

  it('passes a colgroup/col table with a bold cell and a line break through (the full shape _table_to_html emits)', () => {
    const description =
      '<table style="width:100%"><colgroup><col style="width:50%"><col style="width:50%"></colgroup>' +
      '<tbody><tr><td style="border:1px solid"><b>A</b></td><td>x<br>y</td></tr></tbody></table>';
    expect(toAdoDescriptionHtml(description)).toContain(description);
  });

  it('escapes a table block holding any tag or attribute ingestion never emits, so it reaches ADO as text', () => {
    for (const block of [
      '<table><tr><td><img src=x onerror=alert(1)></td></tr></table>',
      '<table onclick="alert(1)"><tr><td>x</td></tr></table>',
      '<table><tr><td><a href="javascript:alert(1)">x</a></td></tr></table>',
    ]) {
      const html = toAdoDescriptionHtml(`Intro.\n${block}`);
      expect(html).not.toContain('<table');
      expect(html).toContain('&lt;table');
    }
  });
});

describe('normalizeAdoStoredHtml', () => {
  it('reverses the exact 3 normalizations confirmed via a real ADO round-trip spike (table description)', () => {
    // Real captured data: docs/superpowers/specs/2026-08-12-table-fidelity-design.md's
    // Phase 0 findings -- one throwaway work item (ADO id 1195), a table
    // description sent through toAdoDescriptionHtml, read back via
    // GET /jobs/:id/validate, and diffed byte-for-byte against what was sent.
    const sentByUs =
      '<table><thead><tr><th colspan="3" style="text-align:center">Config</th></tr></thead><tbody><tr><td rowspan="2">GPU</td><td>60</td><td>3</td></tr><tr><td>85</td><td>2</td></tr></tbody></table>';
    const adoActuallyStored =
      '<table><thead><tr><th colspan=3 style="text-align:center;">Config</th></tr></thead><tbody><tr><td rowspan=2>GPU </td><td>60 </td><td>3 </td></tr><tr><td>85 </td><td>2 </td></tr></tbody></table>';
    expect(normalizeAdoStoredHtml(adoActuallyStored)).toBe(sentByUs);
  });

  it('reverses the same normalizations for a plain-prose description (not table-specific)', () => {
    // Real captured data from the SAME spike, a sibling item (ADO id 1194)
    // with no table at all -- proves ADO's trailing-space normalization is
    // a general write-time behavior, not something a table triggers.
    const sentByUs = '<p>ado spike fixture</p>\n';
    const adoActuallyStored = '<p>ado spike fixture </p>\n';
    expect(normalizeAdoStoredHtml(adoActuallyStored)).toBe(sentByUs);
  });

  it('is a no-op on HTML that already matches our own generator output exactly', () => {
    const html = '<p>Nothing to normalize here.</p>\n';
    expect(normalizeAdoStoredHtml(html)).toBe(html);
  });
});

describe('canonicalizeForCompare', () => {
  it('an ampersand in an href compares equal to its escaped form', () => {
    expect(canonicalizeForCompare('<a href="http://x/?a=1&b=2">l</a>')).toBe(canonicalizeForCompare('<a href="http://x/?a=1&amp;b=2">l</a>'));
    expect(canonicalizeForCompare('<a href="x?a=1&lt;2&gt;">l</a>')).toBe(canonicalizeForCompare('<a href="x?a=1&#60;2&#62;">l</a>'));
    expect(canonicalizeForCompare('<a href="x?a=1&amp;amp;b">l</a>')).not.toBe(canonicalizeForCompare('<a href="x?a=1&amp;b">l</a>'));
  });

  const same = (stored: string, expected: string) =>
    expect(canonicalizeForCompare(normalizeAdoStoredHtml(stored))).toBe(canonicalizeForCompare(expected));
  const differs = (stored: string, expected: string) =>
    expect(canonicalizeForCompare(normalizeAdoStoredHtml(stored))).not.toBe(canonicalizeForCompare(expected));

  it('treats ADO-encoded apostrophes and a trailing space before a closing tag as equal', () => {
    same('<p>The SRUs&#39; locations are listed: </p>', "<p>The SRUs' locations are listed:</p>");
    same('<p>It&apos;s &#x27;ok&#x27; &quot;q&quot;</p>', `<p>It's 'ok' "q"</p>`);
  });

  it('treats &nbsp; and U+00A0 as a space', () => {
    same('<p>a&nbsp;b</p>', '<p>a b</p>');
    same('<p>a\u00a0b</p>', '<p>a b</p>');
  });

  it('treats a trailing semicolon and spaces in style values as equal, on table and col', () => {
    same('<table style="width:100%;border-collapse:collapse;">', '<table style="width:100%; border-collapse:collapse">');
    same('<col style="width:48.872%;">', '<col style="width:48.872%">');
  });

  it('quotes bare attribute values and collapses whitespace between tags', () => {
    same('<td colspan=3>x</td>\n <td>y</td>', '<td colspan="3">x</td><td>y</td>');
  });

  it('decodes entities in a single pass (no double decoding of &amp;lt;)', () => {
    same('<p>a &amp; b &lt; c</p>', '<p>a & b < c</p>');
    differs('<p>&amp;lt;</p>', '<p><</p>');
  });

  it('still reports a changed word, number or punctuation', () => {
    differs('<p>The SRUs&#39; locations </p>', "<p>The SRU's locations</p>");
    differs('<p>Power 28 V </p>', '<p>Power 24 V</p>');
    differs('<p>locations: </p>', '<p>locations.</p>');
    differs('<p>a b</p>', '<p>ab</p>');
  });

  it('escaped markup text does not equal a real tag', () => {
    differs('<p>&lt;b&gt;x&lt;/b&gt;</p>', '<p><b>x</b></p>');
    same('<p>&lt;b&gt;x&lt;/b&gt;</p>', '<p>&lt;b&gt;x&lt;/b&gt;</p>');
  });

  it('a quote entity inside an attribute value does not break the comparison', () => {
    same('<p title="a &quot;q&quot; b" style="color:red;">x</p>', `<p title='a "q" b' style="color:red">x</p>`);
    differs('<p title="a &quot;q&quot; b">x</p>', '<p title="a q b">x</p>');
  });

  it('whitespace inside pre is significant, outside it is not', () => {
    same('<div>  a  <pre>x  y</pre>  b </div>', '<div>a<pre>x  y</pre>b</div>');
    differs('<pre>x  y</pre>', '<pre>x y</pre>');
    differs('<pre>x\ny</pre>', '<pre>x y</pre>');
  });

  it('tag and attribute case and single quotes compare equal', () => {
    same("<P CLASS='a'>x</P>", '<p class="a">x</p>');
    same("<TD ColSpan=3>x</TD>", '<td colspan="3">x</td>');
  });

  it('a description with 200k characters of < and no > canonicalises in under 500 ms', () => {
    const start = Date.now();
    canonicalizeForCompare('<'.repeat(200000));
    canonicalizeForCompare('<p ' + '<'.repeat(200000));
    expect(Date.now() - start).toBeLessThan(500);
  });
});

describe('splitProposal', () => {
  const criteria = '<div data-r2a="criteria"><p><b>Proposed acceptance criteria</b></p><ul><li>Given X, when Y, then Z</li></ul></div>';
  const needsInput = '<div data-r2a="needs-input"><p><b>Needs author input</b></p><p>Acceptance criteria were not proposed.</p></div>';

  it('returns the text untouched and no proposal when there is no generated section', () => {
    expect(splitProposal('The backplane shall support 7 slots.')).toEqual({ description: 'The backplane shall support 7 slots.', proposal: null, impact: null });
  });

  it('separates a criteria section from the author text', () => {
    const result = splitProposal(`The backplane shall support 7 slots.\n${criteria}`);
    expect(result.description).toBe('The backplane shall support 7 slots.');
    expect(result.proposal).toEqual({ kind: 'criteria', html: criteria });
  });

  it('separates a needs-input section', () => {
    const result = splitProposal(`Text TBD\n${needsInput}`);
    expect(result.description).toBe('Text TBD');
    expect(result.proposal).toEqual({ kind: 'needs-input', html: needsInput });
  });

  it('removes every generated section, keeping the first as the proposal', () => {
    const result = splitProposal(`Text.\n${criteria}\n${needsInput}`);
    expect(result.description).toBe('Text.');
    expect(result.proposal?.kind).toBe('criteria');
  });

  // Pinned to the exact shape ingestion emits (ingestion/tests/test_acceptance_criteria.py has the same literals: change both together).
  it('parses the exact section shape ingestion emits', () => {
    const emitted =
      '<div data-r2a="criteria"><p><b>Proposed acceptance criteria</b></p><ul><li>Given 7 slots, then all 7 are detected</li></ul><p><i>Assumptions</i></p><ul><li>Power is on</li></ul></div>';
    expect(splitProposal(`<p>The unit shall boot.</p>\n${emitted}`)).toEqual({ description: '<p>The unit shall boot.</p>', proposal: { kind: 'criteria', html: emitted }, impact: null });
    const note =
      '<div data-r2a="needs-input"><p><b>Needs author input</b></p><p>Unresolved value(s) in this requirement: TBD. Acceptance criteria were not proposed.</p></div>';
    expect(splitProposal(`Text TBD\n${note}`)).toEqual({ description: 'Text TBD', proposal: { kind: 'needs-input', html: note }, impact: null });
  });

  it('handles a description that is only the section', () => {
    expect(splitProposal(criteria)).toEqual({ description: '', proposal: { kind: 'criteria', html: criteria }, impact: null });
  });

  it('leaves an author table untouched', () => {
    const table = '<table><tr><td>A</td></tr></table>';
    expect(splitProposal(`${table}\n${criteria}`).description).toBe(table);
  });
});

describe('splitProposal: the business impact', () => {
  // Pinned to the exact shape ingestion emits (ingestion/app/leveling/business_impact.py section_html, html.escape): change both together.
  const emitted = '<div data-r2a="impact"><p>Lets the operator isolate a failed channel &amp; keep the bus &lt;up&gt; &quot;safe&quot; &#x27;now&#x27;.</p></div>';

  it('lifts the drafted impact off the description as plain text', () => {
    const result = splitProposal(`The unit shall report faults.\n${emitted}`);
    expect(result.description).toBe('The unit shall report faults.');
    expect(result.impact).toBe('Lets the operator isolate a failed channel & keep the bus <up> "safe" \'now\'.');
    expect(result.proposal).toBeNull();
  });

  it('lifts it beside a criteria proposal, whichever comes first', () => {
    const criteria = '<div data-r2a="criteria"><p><b>Proposed acceptance criteria</b></p><ul><li>Given X</li></ul></div>';
    for (const description of [`Text.\n${criteria}\n${emitted}`, `Text.\n${emitted}\n${criteria}`]) {
      const result = splitProposal(description);
      expect(result.description).toBe('Text.');
      expect(result.proposal?.kind).toBe('criteria');
      expect(result.impact).toMatch(/^Lets the operator/);
    }
  });
});

describe('composeImpactHtml', () => {
  it('escapes the reviewer\'s text and keeps its line breaks, with no AI label', () => {
    expect(composeImpactHtml('  Keeps <b>the</b> bus up.\nAnd safe.  ')).toBe('<p>Keeps &lt;b&gt;the&lt;/b&gt; bus up.<br>And safe.</p>');
    expect(composeImpactHtml('x')).not.toContain(AI_LABEL_TEXT);
  });
});

describe('composeAdoDescriptionHtml', () => {
  const criteria = '<div data-r2a="criteria"><p><b>Proposed acceptance criteria</b></p><ul><li>Given X</li></ul></div>';

  it('writes only the description when a proposal exists but was not accepted', () => {
    expect(composeAdoDescriptionHtml({ description: 'Text.', proposal: { kind: 'criteria', html: criteria } })).toBe(written('Text.'));
    expect(composeAdoDescriptionHtml({ description: 'Text.', proposal: { kind: 'criteria', html: criteria }, proposalAccepted: false })).toBe(written('Text.'));
  });

  it('appends the proposal as real HTML (not escaped) once accepted', () => {
    const html = composeAdoDescriptionHtml({ description: 'Text.', proposal: { kind: 'criteria', html: criteria }, proposalAccepted: true });
    expect(html).toBe(`${toAdoDescriptionHtml('Text.')}${criteria}${AI_LABEL_HTML}`);
    expect(html).not.toContain('&lt;div');
  });

  it('never writes a needs-input note, even if flagged accepted', () => {
    const html = composeAdoDescriptionHtml({ description: 'Text.', proposal: { kind: 'needs-input', html: '<div data-r2a="needs-input"></div>' }, proposalAccepted: true });
    expect(html).toBe(written('Text.'));
  });

  it('strips a generated section still inside the description of an older diff (no proposal field) and never writes it', () => {
    const html = composeAdoDescriptionHtml({ description: `Text.\n${criteria}` });
    expect(html).toBe(written('Text.'));
    expect(html).not.toContain('data-r2a="criteria"');
    expect(html).not.toContain('&lt;div');
  });
});

describe('composeAdoDescriptionHtml — text that only looks like a generated section (P9d review)', () => {
  const lookalike = 'Pasted: <div data-r2a="criteria"><p>x</p></div>';

  it('keeps it when the entry carries an explicit null proposal (a current diff with no proposal)', () => {
    expect(composeAdoDescriptionHtml({ description: lookalike, proposal: null })).toBe(written(lookalike));
  });

  it('keeps it for a manually added entry', () => {
    expect(composeAdoDescriptionHtml({ description: lookalike, isManual: true })).toBe(written(lookalike));
  });
});

describe('the AI label on every written item (owner decision 2026-12-14)', () => {
  it('ends every written description with exactly this text, once, whatever the entry', () => {
    expect(AI_LABEL_TEXT).toBe('AI-generated content may be incorrect');
    const criteria = { kind: 'criteria' as const, html: '<div data-r2a="criteria"><ul><li>Given X</li></ul></div>' };
    for (const entry of [{ description: 'Text.' }, { description: 'Mine.', isManual: true }, { description: 'Text.', proposal: criteria, proposalAccepted: true }, { description: '' }]) {
      const html = composeAdoDescriptionHtml(entry);
      expect(html.endsWith(AI_LABEL_HTML)).toBe(true);
      expect(html.split(AI_LABEL_TEXT)).toHaveLength(2);
    }
  });

  it('comes off exactly as ADO stores it, leaving the item text and an author sentence that merely says the same', () => {
    const stored = normalizeAdoStoredHtml('<p>The unit shall boot. </p>\n<p data-r2a="ai-label">AI-generated content may be incorrect </p>');
    expect(withoutAiLabel(stored)).toBe('<p>The unit shall boot.</p>');
    expect(withoutAiLabel(`<p>${AI_LABEL_TEXT}</p>`)).toBe(`<p>${AI_LABEL_TEXT}</p>`);
    expect(withoutAiLabel(`${written('A')}<p>B</p>`)).toBe(`${written('A')}<p>B</p>`); // only a label at the very end is req2ado's
  });
});

describe('composeAdoDiscussionHtml', () => {
  it('renders each entry as a "To be discussed" block with the proposed title and description', () => {
    const html = composeAdoDiscussionHtml([
      { id: 'a', proposedTitle: 'New title', proposedDescription: 'New desc', createdAt: '2026-01-01T00:00:00.000Z' },
      { id: 'b', proposedDescription: 'Only desc', createdAt: '2026-01-02T00:00:00.000Z' },
    ]);
    expect(html.match(/To be discussed/g)).toHaveLength(2);
    expect(html).toContain('Proposed title');
    expect(html).toContain('New title');
    expect(html).toContain('Proposed description');
    expect(html).toContain('Only desc');
    expect(html.match(/Proposed title/g)).toHaveLength(1);
  });

  it('HTML-escapes the proposed text', () => {
    const html = composeAdoDiscussionHtml([
      { id: 'a', proposedTitle: '<script>alert(1)</script> & "q"', proposedDescription: '<b>x</b>', createdAt: 'now' },
    ]);
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<b>x</b>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('&amp;');
  });
});

// The req2ado review note written to the item's ADO Discussion (plan step 4, owner 2026-12-16): each category with an unmet condition, its
// percentage (met / judged), and the unmet conditions with the documents they come from. Nothing else of the item is touched.
describe('composeAdoReviewNoteHtml', () => {
  const row = (category: string, verdict: string, condition: string, source = 'Traceability.pptx') =>
    ({ category, kind: 'judgment', question: `Does it ${condition}?`, codeId: null, verdict, evidence: '', conditionId: 'c', condition, source }) as const;

  it('names the category, its percentage and "2 of 3", and the unmet condition with its source document', () => {
    const html = composeAdoReviewNoteHtml({
      qualityFailedCategories: ['Traceable?'],
      qualityCategoryScores: { 'Traceable?': 67, 'Clear?': 100 },
      qualityChecks: [row('Traceable?', 'pass', 'has an id'), row('Traceable?', 'pass', 'is unique'), row('Traceable?', 'fail', 'refers to its source'), row('Clear?', 'pass', 'one reading')],
    });
    expect(html).toContain("req2ado review — Traceable? 67% (2 of 3): missing 'refers to its source' (from Traceability.pptx)");
    expect(html).not.toContain('Clear?');
  });

  it('lists every unmet condition of a category, and falls back to the question when a check has no condition text', () => {
    const personWritten = { category: 'Testable?', kind: 'judgment', question: 'Can it be verified?', codeId: null, verdict: 'fail', evidence: '' };
    const html = composeAdoReviewNoteHtml({
      qualityFailedCategories: ['Testable?'],
      qualityCategoryScores: { 'Testable?': 0 },
      qualityChecks: [row('Testable?', 'fail', 'states a measurable value', 'Rules.docx'), personWritten],
    })!;
    expect(html).toContain("Testable? 0% (0 of 2): missing 'states a measurable value' (from Rules.docx); missing 'Can it be verified?'");
  });

  it('leaves not-applicable, unanswered and not-judged checks out of "N of M"', () => {
    const html = composeAdoReviewNoteHtml({
      qualityFailedCategories: ['Traceable?'],
      qualityCategoryScores: { 'Traceable?': 50 },
      qualityChecks: [row('Traceable?', 'pass', 'a'), row('Traceable?', 'fail', 'b'), row('Traceable?', 'not_applicable', 'c'), row('Traceable?', 'unanswered', 'd'), row('Traceable?', 'uncertain', 'e')],
    });
    expect(html).toContain('Traceable? 50% (1 of 2)');
  });

  it('escapes the text', () => {
    const html = composeAdoReviewNoteHtml({
      qualityFailedCategories: ['A<b>'],
      qualityCategoryScores: { 'A<b>': 0 },
      qualityChecks: [row('A<b>', 'fail', 'x & <y>', 'a"b.docx')],
    })!;
    expect(html).not.toContain('<b>A');
    expect(html).toContain('A&lt;b&gt;');
    expect(html).toContain('x &amp; &lt;y&gt;');
  });

  it('is null when every condition is met, when the item was not graded by checks, or when the grade is stale', () => {
    const graded = { qualityFailedCategories: ['T'], qualityCategoryScores: { T: 0 }, qualityChecks: [row('T', 'fail', 'x')] };
    expect(composeAdoReviewNoteHtml({ ...graded, qualityFailedCategories: [] })).toBeNull();
    expect(composeAdoReviewNoteHtml({ qualityScore: 40, qualityCategoryScores: { clarity: 40 } } as never)).toBeNull();
    expect(composeAdoReviewNoteHtml({ ...graded, qualityStale: true })).toBeNull();
  });
});
