import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { useRowSelection } from './useRowSelection';

function Harness({ ids, onOpen = () => {} }: { ids: string[]; onOpen?: (id: string) => void }): React.ReactElement {
  const selection = useRowSelection(ids, onOpen);
  return (
    <div>
      <output data-testid="selected">{[...selection.selected].join(',')}</output>
      {ids.map((id) => (
        <div key={id} data-testid={`row-${id}`} {...selection.rowProps(id)}>
          {id}
          <button type="button">Details {id}</button>
          <input type="checkbox" aria-label={`tick ${id}`} readOnly />
          <span data-row-control>picker {id}</span>
        </div>
      ))}
    </div>
  );
}

const selected = () => screen.getByTestId('selected').textContent;

describe('useRowSelection (decision 16)', () => {
  it('a click anywhere on a row ticks it, and a second click unticks it', () => {
    render(<Harness ids={['a', 'b']} />);
    fireEvent.click(screen.getByTestId('row-a'));
    expect(selected()).toBe('a');
    expect(screen.getByTestId('row-a')).toHaveAttribute('aria-selected', 'true');
    fireEvent.click(screen.getByTestId('row-a'));
    expect(selected()).toBe('');
  });

  it("a click on the row's own controls does not tick it", () => {
    render(<Harness ids={['a']} />);
    fireEvent.click(screen.getByRole('button', { name: 'Details a' }));
    expect(selected()).toBe('');
    fireEvent.click(screen.getByText('picker a'));
    expect(selected()).toBe('');
    fireEvent.click(screen.getByRole('checkbox', { name: 'tick a' }));
    expect(selected()).toBe('');
  });

  it('shift-click ticks the range from the last clicked row', () => {
    render(<Harness ids={['a', 'b', 'c', 'd']} />);
    fireEvent.click(screen.getByTestId('row-b'));
    fireEvent.click(screen.getByTestId('row-d'), { shiftKey: true });
    expect(selected()).toBe('b,c,d');
  });

  it('Space ticks, J and K move, Enter opens the row', () => {
    const onOpen = vi.fn();
    render(<Harness ids={['a', 'b', 'c']} onOpen={onOpen} />);
    const rowA = screen.getByTestId('row-a');
    expect(rowA).toHaveAttribute('tabindex', '0');
    expect(screen.getByTestId('row-b')).toHaveAttribute('tabindex', '-1');
    rowA.focus();
    fireEvent.keyDown(rowA, { key: 'j' });
    expect(screen.getByTestId('row-b')).toHaveFocus();
    fireEvent.keyDown(screen.getByTestId('row-b'), { key: ' ' });
    expect(selected()).toBe('b');
    fireEvent.keyDown(screen.getByTestId('row-b'), { key: 'k' });
    expect(rowA).toHaveFocus();
    fireEvent.keyDown(rowA, { key: 'Enter' });
    expect(onOpen).toHaveBeenCalledWith('a');
  });

  it('keys typed in a control of the row are left alone', () => {
    const onOpen = vi.fn();
    render(<Harness ids={['a', 'b']} onOpen={onOpen} />);
    fireEvent.keyDown(screen.getByRole('button', { name: 'Details a' }), { key: 'Enter' });
    fireEvent.keyDown(screen.getByRole('button', { name: 'Details a' }), { key: ' ' });
    expect(onOpen).not.toHaveBeenCalled();
    expect(selected()).toBe('');
  });

  it('drops a selected row once it is no longer open', () => {
    const { rerender } = render(<Harness ids={['a', 'b']} />);
    fireEvent.click(screen.getByTestId('row-a'));
    fireEvent.click(screen.getByTestId('row-b'));
    rerender(<Harness ids={['b']} />);
    expect(selected()).toBe('b');
  });
});
