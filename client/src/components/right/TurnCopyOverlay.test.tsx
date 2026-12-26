// @vitest-environment happy-dom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LONG_TURN_HEIGHT_PX, TurnCopyOverlay } from './TurnCopyOverlay';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function mockHeight(el: Element, height: number) {
  vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({
    width: 300,
    height,
    top: 0,
    left: 0,
    bottom: height,
    right: 300,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  });
}

describe('TurnCopyOverlay', () => {
  it('places the copy button outside the content body in the header row for short turns and copies text', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    const { container } = render(
      <TurnCopyOverlay headerLabel="You" timestampText="2:15 PM" align="user" copyText="hi">
        <div data-testid="user-bubble">hi</div>
      </TurnCopyOverlay>,
    );

    const wrapper = container.querySelector('[data-turn-copy-container="true"]')!;
    const content = container.querySelector('[data-turn-copy-content="true"]')!;
    mockHeight(content, 36);

    const anchor = screen.getByTestId('turn-copy-anchor');
    const btn = screen.getByTestId('turn-copy-button');

    // Mounted for keyboard reachability, visually hidden before hover
    expect(anchor.style.opacity).toBe('0');
    expect(anchor.style.pointerEvents).toBe('none');
    // Lives outside the content container so it never covers bubble text or code-block/tool controls
    expect(content.contains(btn)).toBe(false);

    // Hover reveals button at top-right header (and shifts timestamp left so they don't overlap)
    fireEvent.mouseEnter(wrapper);
    expect(anchor.style.opacity).toBe('1');
    expect(anchor.style.pointerEvents).toBe('auto');
    expect(anchor.getAttribute('data-placement')).toBe('top');
    expect(anchor.style.top).toBe('-2px');
    expect(btn.querySelector('svg')).toBeTruthy();

    fireEvent.click(btn);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('hi'));
    await waitFor(() => expect(btn.getAttribute('aria-label')).toBe('Copied message'));
  });

  it('floats the copy button below the content body for long turns so it does not cover tool or code controls', () => {
    const { container } = render(
      <TurnCopyOverlay headerLabel="Assistant" timestampText="2:16 PM" copyText="A very long assistant response">
        <button type="button" data-testid="code-copy-btn">Copy</button>
        <div>A very long assistant response</div>
      </TurnCopyOverlay>,
    );

    const wrapper = container.querySelector('[data-turn-copy-container="true"]')!;
    const content = container.querySelector('[data-turn-copy-content="true"]')!;
    mockHeight(content, LONG_TURN_HEIGHT_PX + 100);

    fireEvent.mouseEnter(wrapper);
    const anchor = screen.getByTestId('turn-copy-anchor');
    expect(anchor.style.opacity).toBe('1');
    expect(anchor.getAttribute('data-placement')).toBe('bottom');
    expect(anchor.style.top).toBe('100%');
    expect(content.contains(anchor)).toBe(false);

    fireEvent.mouseLeave(wrapper);
    expect(anchor.style.opacity).toBe('0');
    expect(anchor.style.pointerEvents).toBe('none');
  });

  it('is keyboard-reachable via focus without hovering and preserves the same button node across placement changes', () => {
    const { container } = render(
      <TurnCopyOverlay headerLabel="Assistant" timestampText="2:17 PM" copyText="Keyboard test">
        <div>Keyboard test</div>
      </TurnCopyOverlay>,
    );

    const content = container.querySelector('[data-turn-copy-content="true"]')!;
    mockHeight(content, LONG_TURN_HEIGHT_PX + 50);

    const btn = screen.getByTestId('turn-copy-button');
    const anchor = screen.getByTestId('turn-copy-anchor');
    expect(anchor.style.opacity).toBe('0');

    // Focusing via Tab reveals the button at bottom without remounting the element
    fireEvent.focus(btn);
    expect(screen.getByTestId('turn-copy-button')).toBe(btn);
    expect(anchor.style.opacity).toBe('1');
    expect(anchor.style.pointerEvents).toBe('auto');
    expect(anchor.getAttribute('data-placement')).toBe('bottom');

    fireEvent.blur(btn);
    expect(anchor.style.opacity).toBe('0');
  });

  it('does not show false Copied feedback when both Clipboard API and execCommand fail', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: vi.fn().mockRejectedValue(new Error('denied')) },
      configurable: true,
    });
    const execSpy = vi.fn().mockReturnValue(false);
    Object.defineProperty(document, 'execCommand', {
      value: execSpy,
      configurable: true,
    });

    const { container } = render(
      <TurnCopyOverlay headerLabel="You" timestampText="2:18 PM" align="user" copyText="fail me">
        <div>fail me</div>
      </TurnCopyOverlay>,
    );
    fireEvent.mouseEnter(container.querySelector('[data-turn-copy-container="true"]')!);

    const btn = screen.getByTestId('turn-copy-button');
    fireEvent.click(btn);
    await waitFor(() => expect(execSpy).toHaveBeenCalledWith('copy'));
    expect(btn.getAttribute('aria-label')).toBe('Copy message');
  });

  it('omits the copy button when disabled (streaming) or when content is empty', () => {
    const { rerender } = render(
      <TurnCopyOverlay headerLabel="Assistant" timestampText="2:19 PM" copyText="Streaming text" disabled>
        <div>Streaming text</div>
      </TurnCopyOverlay>,
    );
    expect(screen.queryByTestId('turn-copy-button')).toBeNull();

    rerender(
      <TurnCopyOverlay headerLabel="You" timestampText="2:19 PM" align="user" copyText="">
        <div>Only attachments</div>
      </TurnCopyOverlay>,
    );
    expect(screen.queryByTestId('turn-copy-button')).toBeNull();
  });
});
