import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { SplitDialog } from './SplitDialog';

const TEXT = 'Pass a test before packing. bit_1\tRun a self-test.';

describe('SplitDialog', () => {
  it('suggests the held code, shows both parts and splits there', () => {
    const onSplit = vi.fn();
    render(<SplitDialog title="Requirement" text={TEXT} codes={['bit_1']} busy={false} onSplit={onSplit} onClose={vi.fn()} />);
    expect(screen.getByRole('region', { name: 'This item keeps' })).toHaveTextContent('Pass a test before packing.');
    expect(screen.getByRole('region', { name: 'New item gets' })).toHaveTextContent('Run a self-test.');
    fireEvent.click(screen.getByRole('button', { name: 'Split' }));
    expect(onSplit).toHaveBeenCalledWith(TEXT.indexOf('bit_1'), 'bit_1');
  });

  it('waits for a place to cut when no code is known', () => {
    render(<SplitDialog title="Requirement" text={TEXT} codes={[]} busy={false} onSplit={vi.fn()} onClose={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Split' })).toBeDisabled();
  });
});
