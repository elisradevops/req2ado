import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { TreeFold } from './TreeFold';

const fold = (folded: boolean) => (
  <TreeFold folded={folded} title="Written items" summary="3 items · open to see each one">
    <p>the tree</p>
  </TreeFold>
);

describe('TreeFold', () => {
  it('draws its children as they are when it is not folded', () => {
    render(fold(false));
    expect(screen.getByText('the tree')).toBeInTheDocument();
    expect(screen.queryByTestId('tree-fold')).toBeNull();
  });

  it('is a closed disclosure when folded: nothing of the tree on the page until it is opened', () => {
    render(fold(true));
    const toggle = screen.getByRole('button', { name: /^Written items/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('the tree')).toBeNull();
    fireEvent.click(toggle);
    expect(screen.getByText('the tree')).toBeInTheDocument();
  });

  it('is drawn still when it is there on first paint', () => {
    const { rerender } = render(fold(true));
    expect(screen.getByTestId('tree-fold').className).not.toMatch(/animate-/);
    rerender(fold(true)); // a later render must not start an entrance on an element that is already there
    expect(screen.getByTestId('tree-fold').className).not.toMatch(/animate-/);
  });

  it('fades in once when a tree that was open becomes folded, and keeps that class, not a second animation, on later renders', () => {
    const { rerender } = render(fold(false));
    rerender(fold(true));
    const node = screen.getByTestId('tree-fold');
    expect(node.className).toMatch(/fadeIn_var\(--duration-medium\)/);
    rerender(fold(true));
    expect(screen.getByTestId('tree-fold')).toBe(node); // the same element: the animation is not restarted
  });
});
