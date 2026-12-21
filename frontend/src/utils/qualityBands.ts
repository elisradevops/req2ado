// The one rule for how good a 0-100 grade is. The gauge's colours and words, the review tree's grade pill and the item dialog's quality row all read
// it, so a grade's colour can never disagree with the word beside it (a 76% showed amber next to "Solid" when each place had its own limits).
// These are req2ado's own display thresholds, not an ADO- or LLM-defined scale, so they are labelled as our judgment call.

export const BANDS = [
  { min: 0, max: 49, label: 'Needs rework', color: 'var(--color-danger)' },
  { min: 50, max: 74, label: 'Needs review', color: 'var(--color-warning)' },
  { min: 75, max: 100, label: 'Solid', color: 'var(--color-ok)' },
] as const;

export function bandFor(score: number): (typeof BANDS)[number] {
  return BANDS.find((band) => score <= band.max) ?? BANDS[BANDS.length - 1];
}

/** The band a score falls in (its words and colour), for every place that shows the same score. */
export function scoreBand(score: number): { label: string; color: string } {
  const band = bandFor(score);
  return { label: band.label, color: band.color };
}

export type GradeTone = 'failing' | 'partial' | 'good';

/** The tone of a grade in percent, from the same bands: below 50 failing, 50-74 partial, 75 and above good. */
export function gradeTone(percent: number): GradeTone {
  const band = bandFor(percent);
  return band === BANDS[0] ? 'failing' : band === BANDS[1] ? 'partial' : 'good';
}
