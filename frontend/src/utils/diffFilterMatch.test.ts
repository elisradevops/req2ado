import { describe, it, expect } from 'vitest';
import { matchesDiffFilter } from './diffFilterMatch';

// `query` arrives already trimmed and lower-cased, as every caller computes it.
const q = (text: string): string => text.trim().toLowerCase();

describe('matchesDiffFilter', () => {
  const req = { action: 'create', title: 'Deep telemetry watchdog shall reset the board', index: '4.3.7', customerId: 'SYS-43-07' };

  it('keeps the existing title substring and exact index matches', () => {
    expect(matchesDiffFilter(req, null, q('Watchdog'))).toBe(true);
    expect(matchesDiffFilter(req, null, q('4.3.7'))).toBe(true);
    expect(matchesDiffFilter(req, null, q('4.3'))).toBe(false);
  });

  it('finds a requirement by its full customer ID when the ID is not in the title', () => {
    expect(req.title).not.toContain('SYS-43-07');
    expect(matchesDiffFilter(req, null, q('SYS-43-07'))).toBe(true);
    expect(matchesDiffFilter(req, null, q('sys-43-07'))).toBe(true);
  });

  it('finds a requirement by a meaningful part of its ID', () => {
    expect(matchesDiffFilter(req, null, q('43-07'))).toBe(true);
    expect(matchesDiffFilter(req, null, q('SYS-43'))).toBe(true);
    expect(matchesDiffFilter(req, null, q('43-08'))).toBe(false);
  });

  it('ignores separators when the query has at least three letters or digits', () => {
    expect(matchesDiffFilter(req, null, q('SYS 43 07'))).toBe(true);
    expect(matchesDiffFilter(req, null, q('sys4307'))).toBe(true);
    expect(matchesDiffFilter(req, null, q('4307'))).toBe(true);
    // Too short to be meaningful once separators are dropped.
    expect(matchesDiffFilter({ ...req, customerId: 'A-1' }, null, q('a 1'))).toBe(false);
  });

  it('keeps leading zeros significant', () => {
    const zero = { action: 'create', title: 'Power rail check', index: '1.2.1', customerId: 'SYS-0007' };
    expect(matchesDiffFilter(zero, null, q('SYS-0007'))).toBe(true);
    expect(matchesDiffFilter(zero, null, q('0007'))).toBe(true);
    expect(matchesDiffFilter(zero, null, q('SYS-7'))).toBe(false);
  });

  it('matches IDs with dots and slashes', () => {
    const punct = { action: 'create', title: 'Harness routing', index: '4.2.1', customerId: 'SYS-04.2/A-01' };
    expect(matchesDiffFilter(punct, null, q('SYS-04.2/A-01'))).toBe(true);
    expect(matchesDiffFilter(punct, null, q('.2/a-01'))).toBe(true);
    expect(matchesDiffFilter(punct, null, q('042a01'))).toBe(true);
  });

  it('never matches on a missing customer ID', () => {
    const noId = { action: 'create', title: 'Plain title', index: '1' };
    expect(matchesDiffFilter(noId, null, q('SYS'))).toBe(false);
    expect(matchesDiffFilter({ ...noId, customerId: null }, null, q('SYS'))).toBe(false);
    expect(matchesDiffFilter({ ...noId, customerId: '' }, null, q('SYS'))).toBe(false);
  });

  it('still requires the action filter when one is set', () => {
    expect(matchesDiffFilter(req, 'reuse', q('SYS-43-07'))).toBe(false);
    expect(matchesDiffFilter(req, 'create', q('SYS-43-07'))).toBe(true);
    expect(matchesDiffFilter(req, 'create', '')).toBe(true);
  });

  it('does not change the stored ID', () => {
    const candidate = { ...req };
    matchesDiffFilter(candidate, null, q('sys4307'));
    expect(candidate.customerId).toBe('SYS-43-07');
  });
});
