import { describe, expect, it } from 'vitest';
import { gradeTone, scoreBand } from './qualityBands';

describe('qualityBands', () => {
  it('gives a grade the same tone and words at every limit', () => {
    const rows: [number, string, string][] = [
      [0, 'failing', 'Needs rework'],
      [49, 'failing', 'Needs rework'],
      [50, 'partial', 'Needs review'],
      [74, 'partial', 'Needs review'],
      [75, 'good', 'Solid'],
      [76, 'good', 'Solid'],
      [100, 'good', 'Solid'],
    ];
    for (const [score, tone, label] of rows) {
      expect(gradeTone(score)).toBe(tone);
      expect(scoreBand(score).label).toBe(label);
    }
  });
});
