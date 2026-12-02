import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { composeAdoDescriptionHtml } from '../src/modules/pipeline/description-html';
import { attachableFigureIds } from '../src/modules/pipeline/write-plan';

// What Azure DevOps receives for a Candidate C job's items, from exactly what ingestion writes for them: the shared vector is produced
// and drift-checked by ingestion/tests/test_structure_format_parity.py (a synthetic Word file with a descriptive table, a table of
// requirements with an image in a cell, a figure after a requirement and a figure another section refers to). No Azure DevOps call: the
// description HTML and the figures each item would upload are computed by the write path's own functions.

interface VectorItem {
  title: string;
  type: string;
  customer_id: string | null;
  statement: string | null;
  description: string;
  figure_ids: string[];
  uncaptioned_figure_ids: string[];
  table_ids: string[];
}

const vector = JSON.parse(readFileSync(join(__dirname, '..', '..', 'shared', 'test-vectors', 'candidate-c-written-descriptions.json'), 'utf8')) as {
  items: VectorItem[];
};
const item = (title: string): VectorItem => {
  const found = vector.items.find((candidate) => candidate.title === title || candidate.customer_id === title);
  if (!found) throw new Error(`no item ${title} in the vector`);
  return found;
};
const html = (title: string): string => composeAdoDescriptionHtml({ description: item(title).description });
const figures = (title: string): string[] =>
  attachableFigureIds({ localId: title, figureIds: item(title).figure_ids, uncaptionedFigureIds: item(title).uncaptioned_figure_ids } as any);

describe('a Candidate C job as Azure DevOps receives it', () => {
  it('writes a section\'s descriptive table as a real table, with every value', () => {
    const power = html('Power');
    expect(power).toContain('<table');
    expect(power).toContain('18 V to 32 V');
    expect(power).toContain('-40 °C to 70 °C');
    expect(power).not.toContain('&lt;table');
  });

  it('writes each requirement\'s own statement, never a whole table of requirements copied into it', () => {
    for (const code of ['BAT-2', 'BAT-3']) {
      expect(html(code)).toContain(item(code).statement as string);
      expect(html(code)).not.toContain('<table');
    }
  });

  it('uploads each figure with the items that own it; a section with no requirement is not an item', () => {
    expect(figures('PSU-1')).toEqual(['f2']); // the figure PSU-1 refers to
    expect(vector.items.some((candidate) => candidate.title === 'Layout')).toBe(false); // no requirement in it: not written
    expect(figures('Power')).toEqual(['f0']);
    expect(figures('BAT-3')).toEqual(['f1']); // the image in the table row that is BAT-3's statement
  });

  it('never titles a requirement with its bare Customer ID', () => {
    for (const entry of vector.items.filter((candidate) => candidate.customer_id)) expect(entry.title).not.toBe(entry.customer_id);
  });
});
