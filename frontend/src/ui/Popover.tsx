import type { ComponentProps } from 'react';
import { Popover as RadixPopover } from 'radix-ui';
import { cn } from '../lib/cn';

// The kit's popover (owner, 2026-12-24): radix-ui Popover with the app's frame, always in a portal. Root, Trigger and Close are Radix's own;
// the content adds the frame and the usual placement, and a caller's class wins over a frame class (cn).
export const Popover = RadixPopover.Root;
export const PopoverTrigger = RadixPopover.Trigger;
export const PopoverClose = RadixPopover.Close;

export function PopoverContent({ className, sideOffset = 8, collisionPadding = 16, children, ...props }: ComponentProps<typeof RadixPopover.Content>): React.ReactElement {
  return (
    <RadixPopover.Portal>
      <RadixPopover.Content
        sideOffset={sideOffset}
        collisionPadding={collisionPadding}
        {...props}
        className={cn('z-50 rounded-md border border-hairline-strong bg-surface shadow-popover', className)}
      >
        {children}
      </RadixPopover.Content>
    </RadixPopover.Portal>
  );
}
