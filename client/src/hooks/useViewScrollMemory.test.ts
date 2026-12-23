// @vitest-environment happy-dom

import { renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { useViewScrollMemory } from './useViewScrollMemory';

function fakeScroller(scrollHeight: number) {
  return { current: { scrollTop: 0, scrollHeight } };
}

describe('useViewScrollMemory', () => {
  it('restores the parent position after visiting a shorter subagent view', () => {
    const ref = fakeScroller(5000);
    const { result, rerender } = renderHook(
      ({ view, bottom }) => useViewScrollMemory(ref, view, { startAtBottom: bottom }),
      { initialProps: { view: 'root:c1', bottom: false } },
    );

    ref.current.scrollTop = 3200;
    result.current();

    // Open a subagent: first visit starts at the bottom of its own content.
    ref.current.scrollHeight = 900;
    rerender({ view: 'sub-1', bottom: true });
    expect(ref.current.scrollTop).toBe(900);
    // The browser clamps a short view; that must not overwrite the parent's saved spot.
    ref.current.scrollTop = 400;
    result.current();

    ref.current.scrollHeight = 5000;
    rerender({ view: 'root:c1', bottom: false });
    expect(ref.current.scrollTop).toBe(3200);

    // Returning to the subagent restores its own position.
    rerender({ view: 'sub-1', bottom: true });
    expect(ref.current.scrollTop).toBe(400);
  });

  it('leaves the position alone for a new view without startAtBottom, and when disabled', () => {
    const ref = fakeScroller(2000);
    ref.current.scrollTop = 150;
    const { rerender } = renderHook(
      ({ view, enabled }) => useViewScrollMemory(ref, view, { enabled }),
      { initialProps: { view: 'a', enabled: true } },
    );
    rerender({ view: 'b', enabled: true });
    expect(ref.current.scrollTop).toBe(150);
    ref.current.scrollTop = 0;
    rerender({ view: 'a', enabled: false });
    expect(ref.current.scrollTop).toBe(0);
  });
});
