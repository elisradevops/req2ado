import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderHook } from '@testing-library/react';

const animate = vi.fn((..._args: unknown[]) => Promise.resolve());
vi.mock('motion/react-mini', () => ({ useAnimate: () => [{ current: null }, animate] }));

const { STACKED_DIALOG, useDialogStack } = await import('./motion');

function parts() {
  return { item: document.createElement('div'), backdrop: document.createElement('div'), behind: document.createElement('div') };
}

function setMotion(reduced: boolean, waapi: boolean) {
  vi.spyOn(window, 'matchMedia').mockImplementation(
    (query: string) => ({ matches: reduced, media: query, addEventListener: () => {}, removeEventListener: () => {} }) as unknown as MediaQueryList,
  );
  if (waapi) (HTMLElement.prototype as unknown as { animate: unknown }).animate = vi.fn();
}

afterEach(() => {
  vi.restoreAllMocks();
  animate.mockClear();
  delete (HTMLElement.prototype as unknown as { animate?: unknown }).animate;
});

describe('useDialogStack (DESIGN.md §8.2 Stacked dialog, decision 15)', () => {
  it('under reduced motion moves nothing and sets the settled layering at once, both ways', async () => {
    setMotion(true, true);
    const { result } = renderHook(() => useDialogStack());
    const p = parts();
    await result.current.open(p);
    expect(animate).not.toHaveBeenCalled();
    expect(p.behind.style.transform).toBe('translateY(-10px) scale(0.94)');
    expect(p.backdrop.style.backgroundColor).toBe('rgba(11, 18, 32, 0.32)');
    expect(p.item.style.opacity).toBe('1');
    await result.current.close(p);
    expect(animate).not.toHaveBeenCalled();
    expect(p.behind.style.transform).toBe('');
    expect(p.backdrop.style.backgroundColor).toBe('rgba(11, 18, 32, 0)');
  });

  it('without the Web Animations API also moves nothing and settles', async () => {
    setMotion(false, false);
    const { result } = renderHook(() => useDialogStack());
    const p = parts();
    await result.current.open(p);
    expect(animate).not.toHaveBeenCalled();
    expect(p.behind.style.transform).toBe('translateY(-10px) scale(0.94)');
  });

  it('opens with the item rising on the overshoot curve, the review receding and the backdrop colour fading in', async () => {
    setMotion(false, true);
    const { result } = renderHook(() => useDialogStack());
    const p = parts();
    await result.current.open(p);
    expect(animate).toHaveBeenCalledWith(p.item, { transform: ['translateY(48px) scale(0.98)', 'none'] }, { duration: 0.32, ease: [0.34, 1.3, 0.64, 1] });
    expect(animate).toHaveBeenCalledWith(p.item, { opacity: [0, 1] }, { duration: 0.096, ease: 'linear' });
    expect(animate).toHaveBeenCalledWith(p.behind, { transform: ['none', 'translateY(-10px) scale(0.94)'] }, { duration: 0.32, ease: [0.22, 0.61, 0.36, 1] });
    expect(animate).toHaveBeenCalledWith(p.backdrop, { backgroundColor: ['rgba(11, 18, 32, 0)', 'rgba(11, 18, 32, 0.32)'] }, { duration: 0.24, ease: [0.22, 0.61, 0.36, 1] });
    // The settled frame stays after the motion.
    expect(p.behind.style.transform).toBe('translateY(-10px) scale(0.94)');
  });

  it('closes with the item dropping back, the review returning and the backdrop colour fading out, and resolves after them', async () => {
    setMotion(false, true);
    const { result } = renderHook(() => useDialogStack());
    const p = parts();
    let finish!: () => void;
    animate.mockImplementationOnce(() => new Promise<void>((resolve) => (finish = resolve)));
    let closed = false;
    const closing = result.current.close(p).then(() => (closed = true));
    expect(animate).toHaveBeenCalledWith(p.item, { transform: ['none', 'translateY(48px) scale(0.98)'], opacity: [1, 0] }, { duration: 0.2, ease: [0.4, 0, 1, 1] });
    expect(animate).toHaveBeenCalledWith(p.behind, { transform: ['translateY(-10px) scale(0.94)', 'none'] }, { duration: 0.28, ease: [0.22, 0.61, 0.36, 1] });
    expect(animate).toHaveBeenCalledWith(p.backdrop, { backgroundColor: ['rgba(11, 18, 32, 0.32)', 'rgba(11, 18, 32, 0)'] }, { duration: 0.2, ease: [0.4, 0, 1, 1] });
    await Promise.resolve();
    expect(closed).toBe(false);
    finish();
    await closing;
    expect(closed).toBe(true);
    expect(p.behind.style.transform).toBe('');
  });

  it('uses the easing tokens of index.css for ease-out and ease-in', () => {
    const css = readFileSync(join(__dirname, '..', 'index.css'), 'utf8');
    expect(css).toContain(`--ease-out: cubic-bezier(${STACKED_DIALOG.easeOut.join(', ')})`);
    expect(css).toContain(`--ease-in: cubic-bezier(${STACKED_DIALOG.easeIn.join(', ')})`);
  });
});
