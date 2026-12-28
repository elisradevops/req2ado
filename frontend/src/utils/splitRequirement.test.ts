import { describe, expect, it } from 'vitest';
import { splitPreview, splitSuggestions } from './splitRequirement';

const TEXT = 'Pass a test before packing. bit_1\tRun a self-test.\n\nSee bit_1.';

describe('splitting a requirement', () => {
  it('suggests each place a held code appears', () => {
    expect(splitSuggestions(TEXT, ['bit_1', 'bit_1']).map((s) => s.label)).toEqual(['bit_1 (1 of 2)', 'bit_1 (2 of 2)']);
  });

  it('shows both parts, the code moved to the Customer ID, and nothing for a cut at an end', () => {
    const [first] = splitSuggestions(TEXT, ['bit_1']);
    expect(splitPreview(TEXT, first.at, 'bit_1')).toEqual({ first: 'Pass a test before packing.', second: 'Run a self-test.\n\nSee bit_1.' });
    expect(splitPreview(TEXT, 0, null)).toBeNull();
  });
});

describe('splitPreview inside markup', () => {
  it('offers no split the server would refuse', () => {
    const text = 'Limits <table><tr><td>one two</td></tr></table> apply.';
    expect(splitPreview(text, text.indexOf('two'), null)).toBeNull();
    expect(splitPreview(text, text.indexOf('apply'), null)).not.toBeNull();
  });
});
