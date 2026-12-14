import { describe, expect, it } from 'vitest';
import { isSseEngine } from './structureEngine';

describe('isSseEngine', () => {
  it('reads anything but the legacy rollback as the Semantic Structure Engine, the earlier name included', () => {
    expect(isSseEngine({ engine: 'sse' })).toBe(true);
    expect(isSseEngine({ engine: 'candidate_c' })).toBe(true); // an older server's name for it
    expect(isSseEngine({ engine: 'legacy' })).toBe(false);
    expect(isSseEngine(null)).toBe(false);
  });
});
