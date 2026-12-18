import { CustomerCodeRule, isCustomerCodeOnly, parseCustomerCodeRule, withCustomerCode } from '../src/modules/pipeline/customer-code-rule';

const rule: CustomerCodeRule = {
  column: 'Status/owner',
  segments: [
    { kind: 'letters', min: 1, max: 1, case: 'upper' },
    { kind: 'separator', text: '-' },
    { kind: 'letters', min: 3, max: 3, case: 'upper' },
    { kind: 'separator', text: '-' },
    { kind: 'digits', min: 1, max: 4 },
  ],
  example: 'X-ABC-123',
  enabled: true,
};

describe('parseCustomerCodeRule', () => {
  it('accepts the rule as the study answered it, from a form field', () => {
    expect(parseCustomerCodeRule(JSON.stringify(rule))).toEqual(rule);
  });

  it('reads an absent field as no rule', () => {
    expect(parseCustomerCodeRule(undefined)).toBeNull();
    expect(parseCustomerCodeRule('')).toBeNull();
  });

  it.each([
    ['not JSON', '{nope'],
    ['not an object', '[1]'],
    ['no column', JSON.stringify({ ...rule, column: '' })],
    ['a long column', JSON.stringify({ ...rule, column: 'x'.repeat(81) })],
    ['no parts', JSON.stringify({ ...rule, segments: [] })],
    ['too many parts', JSON.stringify({ ...rule, segments: Array(13).fill({ kind: 'separator', text: '-' }) })],
    ['an unknown part', JSON.stringify({ ...rule, segments: [{ kind: 'regex', text: '.*' }] })],
    ['a switch that is not true or false', JSON.stringify({ ...rule, enabled: 'yes' })],
    ['a stray field', JSON.stringify({ ...rule, pattern: '.*' })],
  ])('refuses %s', (_name, raw) => {
    expect(() => parseCustomerCodeRule(raw)).toThrow(/customer code/i);
  });
});

describe('withCustomerCode', () => {
  it('adds the rule to a studied rulebook and changes its hash, so a result cached for another choice is never served', () => {
    const base = { version: 1, tables: { T: {} }, document: null };
    const on = withCustomerCode(base, 'abc', rule);
    const off = withCustomerCode(base, 'abc', { ...rule, enabled: false });
    expect(on.rulebook).toEqual({ ...base, customer_code: rule });
    expect(on.hash).not.toBe('abc');
    expect(on.hash).not.toBe(off.hash);
    expect(withCustomerCode(base, 'abc', rule).hash).toBe(on.hash); // the same choice, the same hash
  });

  it('replaces a rule the rulebook already held', () => {
    const merged = withCustomerCode({ customer_code: { ...rule, column: 'Other' } }, null, rule);
    expect((merged.rulebook as { customer_code: unknown }).customer_code).toEqual(rule);
  });

  it('builds a rulebook of the rule alone when nothing was studied', () => {
    const { rulebook } = withCustomerCode(null, null, rule);
    expect(isCustomerCodeOnly(rulebook)).toBe(true);
  });
});

describe('isCustomerCodeOnly', () => {
  it('is true only for a rulebook that holds nothing but the rule', () => {
    expect(isCustomerCodeOnly({ version: 1, tables: {}, document: null, customer_code: rule })).toBe(true);
    expect(isCustomerCodeOnly({ customer_code: rule })).toBe(true);
    expect(isCustomerCodeOnly({ version: 1, tables: { T: {} }, customer_code: rule })).toBe(false);
    expect(isCustomerCodeOnly({ version: 1, tables: {}, document: { labels: [] }, customer_code: rule })).toBe(false);
    expect(isCustomerCodeOnly({ version: 1, tables: {}, document: null })).toBe(false);
    expect(isCustomerCodeOnly(null)).toBe(false);
  });
});
