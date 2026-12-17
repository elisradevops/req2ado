import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { FileReading } from '../api/jobs';
import { BuildPreview, ReadingBuildPreview } from './BuildPreview';

const reading = {
  kind: 'requirements_spec', coverTitle: null, requirements: 6, withIds: 6, epics: 1, features: 2,
  outline: [{ id: 'e', parent: null, type: 'Epic', title: 'Subsystem', headingId: null, requirements: 6 }],
  outlineMore: 0, decisions: [], fixes: [], examples: [], leftOut: [], context: [],
} as FileReading;

describe('"What it will build": the customer requirement links', () => {
  it('says how many Affects links the job will try to make, as an upper bound, and which rows get none', () => {
    render(<BuildPreview reading={reading} decisions={{}} customerLinks={{ withCode: 4, withoutCode: 2 }} />);
    const line = screen.getByTestId('build-preview-customer-links');
    expect(line).toHaveTextContent('Up to 4 Affects links to customer requirements');
    expect(line).toHaveTextContent('2 rows have no code and get no link.');
  });

  it('says nothing when links are off or no row has a code', () => {
    const { rerender } = render(<BuildPreview reading={reading} decisions={{}} customerLinks={null} />);
    expect(screen.queryByTestId('build-preview-customer-links')).not.toBeInTheDocument();
    rerender(<BuildPreview reading={reading} decisions={{}} customerLinks={{ withCode: 0, withoutCode: 6 }} />);
    expect(screen.queryByTestId('build-preview-customer-links')).not.toBeInTheDocument();
  });

  it('is on the structure reading\'s card too', () => {
    render(<ReadingBuildPreview reading={false} outline={{ epics: 1, features: 0, requirements: 6, rows: [], more: 0 } as never} customerLinks={{ withCode: 1, withoutCode: 1 }} />);
    expect(screen.getByTestId('build-preview-customer-links')).toHaveTextContent('Up to 1 Affects link to customer requirements');
    expect(screen.getByTestId('build-preview-customer-links')).toHaveTextContent('1 row has no code and gets no link.');
  });
});
