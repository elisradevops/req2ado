import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Popover, PopoverClose, PopoverContent, PopoverTrigger } from './Popover';

// The kit's popover (owner, 2026-12-24): radix-ui Popover with the app's frame, placed in a portal.
function Example({ className }: { className?: string }) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button type="button">Open</button>
      </PopoverTrigger>
      <PopoverContent aria-label="Example" className={className}>
        <p>Inside</p>
        <PopoverClose>Close</PopoverClose>
      </PopoverContent>
    </Popover>
  );
}

describe('ui/Popover', () => {
  it('opens from its trigger into a portal, framed like the kit, and Esc gives focus back to the trigger', async () => {
    const { container } = render(<Example />);
    const trigger = screen.getByRole('button', { name: 'Open' });
    await userEvent.click(trigger);
    const content = screen.getByRole('dialog', { name: 'Example' });
    expect(container).not.toContainElement(content);
    expect(content.className.split(/\s+/)).toEqual(expect.arrayContaining(['z-50', 'rounded-md', 'border', 'border-hairline-strong', 'bg-surface', 'shadow-popover']));
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Example' })).toBeNull();
    expect(trigger).toHaveFocus();
  });

  it('lets the caller replace a frame class, and closes from PopoverClose', async () => {
    render(<Example className="shadow-dock w-[560px]" />);
    await userEvent.click(screen.getByRole('button', { name: 'Open' }));
    const content = screen.getByRole('dialog', { name: 'Example' });
    expect(content.className).toContain('shadow-dock');
    expect(content.className).not.toContain('shadow-popover');
    await userEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog', { name: 'Example' })).toBeNull();
  });
});
