import { describe, expect, it } from 'vitest';
import { foldRepeatedEntries } from './foldRepeatedEntries';

describe('foldRepeatedEntries', () => {
  it('folds a run of the same line into one, keeping the first and its count, and keeps the order and later repeats apart', () => {
    const line = (id: string, message: string) => ({ id, message, createdAt: id });
    const folded = foldRepeatedEntries([
      line('1', 'structure'),
      ...Array.from({ length: 60 }, (_, i) => line(`p${i}`, 'Finding sections and requirements: part 1 of 2')),
      line('2', 'failed'),
      line('3', 'Finding sections and requirements: part 1 of 2'),
    ]);
    expect(folded.map((f) => [f.entry.id, f.repeat])).toEqual([['1', 1], ['p0', 60], ['2', 1], ['3', 1]]);
  });

  it('is empty for no lines', () => {
    expect(foldRepeatedEntries([])).toEqual([]);
  });
});
