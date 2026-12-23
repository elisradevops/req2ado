import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import type { StackParts } from './motion';

const open = vi.fn((_parts: StackParts) => Promise.resolve());
let finishClose: () => void = () => {};
const close = vi.fn((_parts: StackParts) => new Promise<void>((resolve) => (finishClose = resolve)));
// One stable object, as the real hook's useMemo gives: a new one each render would re-run effects and hide ordering defects.
const stack = { open, close };
vi.mock('./motion', async (original) => ({ ...(await original<object>()), useDialogStack: () => stack }));

const { Dialog } = await import('./Dialog');

// The item dialog always opens after the review is already open (from a row's Details button).
function both(onItemChange = vi.fn()) {
  const view = (itemOpen: boolean) => (
    <>
      <Dialog open onOpenChange={vi.fn()} title="Review">
        <p>review body</p>
      </Dialog>
      <Dialog open={itemOpen} stacked onOpenChange={onItemChange} title="Item">
        <p>item body</p>
      </Dialog>
    </>
  );
  const { rerender } = render(view(false));
  rerender(view(true));
  return onItemChange;
}

describe('Dialog stacked (decision 15)', () => {
  beforeEach(() => {
    open.mockClear();
    close.mockClear();
  });

  it('on its own mount starts the stack motion with itself, its backdrop and the dialog behind it', () => {
    both();
    expect(open).toHaveBeenCalledTimes(1);
    const parts = open.mock.calls[0][0];
    expect(parts.item).toHaveTextContent('item body');
    expect(parts.behind).toHaveTextContent('review body');
    expect(parts.backdrop).not.toBeNull();
    expect(parts.backdrop!.className).toContain('z-50');
  });

  it('also starts the motion when it mounts already open (the caller renders it only while an item is open)', () => {
    const view = (withItem: boolean) => (
      <>
        <Dialog open onOpenChange={vi.fn()} title="Review">
          <p>review body</p>
        </Dialog>
        {withItem && (
          <Dialog open stacked onOpenChange={vi.fn()} title="Item">
            <p>item body</p>
          </Dialog>
        )}
      </>
    );
    const { rerender } = render(view(false));
    rerender(view(true));
    expect(open).toHaveBeenCalledTimes(1);
    expect(open.mock.calls[0][0].item).toHaveTextContent('item body');
  });

  it('is smaller and lower than the review, without the CSS entrance', () => {
    both();
    const item = open.mock.calls[0][0].item;
    expect(item.className).toContain('w-[min(1060px,calc(100vw-180px))]');
    expect(item.className).toContain('h-[min(720px,calc(100vh-160px))]');
    expect(item.className).toContain('top-[calc(50%+32px)]');
    expect(item.className).not.toContain('dialogIn');
  });

  it.each([
    ['the X', () => fireEvent.click(screen.getAllByRole('button', { name: 'Close' }).at(-1)!)],
    ['Escape', () => fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })],
  ])('%s closes through the exit motion: onOpenChange(false) only once it has finished', async (_name, act) => {
    const onItemChange = both();
    act();
    expect(close).toHaveBeenCalledTimes(1);
    expect(onItemChange).not.toHaveBeenCalled();
    finishClose();
    await vi.waitFor(() => expect(onItemChange).toHaveBeenCalledWith(false));
  });

  it('a dialog that is not stacked never runs the stack motion', () => {
    render(
      <Dialog open onOpenChange={vi.fn()} title="Item">
        <p>item body</p>
      </Dialog>,
    );
    expect(open).not.toHaveBeenCalled();
  });
});
