// Every step's table stacks the same way when the step is too narrow for its columns, as in a window placed beside another (owner,
// 2026-12-29: at 900 px the item's name was squeezed to 31 px): the name takes the line beside the tick box, the other cells follow
// under it, sharing a line where they fit, and the column headings are left to screen readers. The width is the step's own (`@container/step`).
export const ROW_STACKS = [
  '@max-[720px]/step:flex-wrap @max-[720px]/step:items-start @max-[720px]/step:gap-y-1.5 @max-[720px]/step:[&>[role=gridcell]]:w-auto',
  '@max-[720px]/step:[&>[role=gridcell]:nth-child(2)]:flex-[0_0_calc(100%-27px)]',
  '@max-[720px]/step:[&>[role=gridcell]:nth-child(n+3)]:flex-[0_1_auto] @max-[720px]/step:[&>[role=gridcell]:nth-child(3)]:ml-[27px]',
].join(' ');

export const HEADINGS_HIDE = '@max-[720px]/step:sr-only';
