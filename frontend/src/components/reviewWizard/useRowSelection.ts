import { useCallback, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';

// Row selection for a wizard step (decision 16): a click anywhere on a row ticks it, except on the row's own controls; shift-click ticks a
// range; Space ticks, J / K (or the arrows) move, Enter opens the row. Only open rows take part, and a row that stops being open leaves the
// selection on its own. One row is in the tab order at a time.

// What counts as a control of the row: its clicks and keys belong to the control, never to the row.
const CONTROL = 'button, a, input, select, textarea, label, [role="checkbox"], [role="combobox"], [role="button"], [data-row-control]';

function onControl(event: { target: EventTarget; currentTarget: EventTarget }): boolean {
  const target = event.target as HTMLElement;
  const control = target.closest?.(CONTROL);
  return !!control && control !== event.currentTarget && (event.currentTarget as HTMLElement).contains(control);
}

export function useRowSelection(
  ids: ReadonlyArray<string>,
  onOpen: (id: string) => void,
): {
  selected: ReadonlySet<string>;
  toggle: (id: string) => void;
  setSelected: (ids: Iterable<string>) => void;
  clear: () => void;
  rowProps: (id: string) => {
    'aria-selected': boolean;
    tabIndex: number;
    ref: (node: HTMLElement | null) => void;
    onClick: (event: MouseEvent<HTMLElement>) => void;
    onKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
    onFocus: () => void;
  };
} {
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const anchor = useRef<string | null>(null);
  const nodes = useRef(new Map<string, HTMLElement>());

  // Only rows still open count.
  const selected = useMemo(() => new Set(ids.filter((id) => picked.has(id))), [ids, picked]);
  const current = focusedId !== null && ids.includes(focusedId) ? focusedId : (ids[0] ?? null);

  const toggle = useCallback((id: string) => {
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
    anchor.current = id;
  }, []);

  const move = (from: string, by: number) => {
    const at = ids.indexOf(from);
    const to = ids[Math.min(Math.max(at + by, 0), ids.length - 1)];
    if (to === undefined) return;
    setFocusedId(to);
    nodes.current.get(to)?.focus();
  };

  const rowProps = (id: string) => ({
    'aria-selected': selected.has(id),
    tabIndex: id === current ? 0 : -1,
    ref: (node: HTMLElement | null) => {
      if (node) nodes.current.set(id, node);
      else nodes.current.delete(id);
    },
    onFocus: () => setFocusedId(id),
    onClick: (event: MouseEvent<HTMLElement>) => {
      if (onControl(event)) return;
      if (event.shiftKey && anchor.current !== null && ids.includes(anchor.current)) {
        const [from, to] = [ids.indexOf(anchor.current), ids.indexOf(id)].sort((a, b) => a - b);
        setPicked((prev) => new Set([...prev, ...ids.slice(from, to + 1)]));
        anchor.current = id;
        return;
      }
      toggle(id);
    },
    onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
      if (onControl(event)) return;
      const key = event.key;
      if (key === ' ') toggle(id);
      else if (key === 'j' || key === 'J' || key === 'ArrowDown') move(id, 1);
      else if (key === 'k' || key === 'K' || key === 'ArrowUp') move(id, -1);
      else if (key === 'Enter') onOpen(id);
      else return;
      event.preventDefault();
    },
  });

  return {
    selected,
    toggle,
    setSelected: (next) => setPicked(new Set(next)),
    clear: () => setPicked(new Set()),
    rowProps,
  };
}
