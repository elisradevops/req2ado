import { describe, expect, it } from 'vitest';
import { gradeTone, scoreBand } from './qualityBands';

describe('qualityBands', () => {
  it('gives a grade the same tone and words at every limit', () => {
    const rows: [number, string, string][] = [
      [0, 'failing', 'Needs rework'],
      [49, 'failing', 'Needs rework'],
      [50, 'partial', 'Needs review'],
      [79, 'partial', 'Needs review'], // owner, 2026-12-22: green from 80, app-wide
      [80, 'good', 'Solid'],
      [81, 'good', 'Solid'],
      [100, 'good', 'Solid'],
    ];
    for (const [score, tone, label] of rows) {
      expect(gradeTone(score)).toBe(tone);
      expect(scoreBand(score).label).toBe(label);
    }
  });
});
