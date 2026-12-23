// @vitest-environment happy-dom

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TIMERS_STORAGE_KEY,
  TIMER_SET_EVENT,
  formatCountdown,
  formatTimerDuration,
  useConversationTimers,
  type TimerSetDetail,
} from './useConversationTimers';

const setTimer = (detail: TimerSetDetail) =>
  act(() => { window.dispatchEvent(new CustomEvent(TIMER_SET_EVENT, { detail })); });

beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-22T12:00:00Z'));
});
afterEach(() => {
  vi.useRealTimers();
  localStorage.clear();
});

describe('useConversationTimers', () => {
  it('counts down and fires once into the conversation that set it', () => {
    const onFire = vi.fn();
    const { result } = renderHook(() => useConversationTimers({ activeConversationId: 'c1', workspacePath: '/ws', onFire }));

    setTimer({ id: 't1', seconds: 60, note: 'Check the deploy', conversationId: 'c1', workspacePath: '/ws' });
    expect(result.current.timers.map(t => t.id)).toEqual(['t1']);
    expect(JSON.parse(localStorage.getItem(TIMERS_STORAGE_KEY)!)).toHaveLength(1);

    act(() => { vi.advanceTimersByTime(59_000); });
    expect(onFire).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(2_000); });
    expect(onFire).toHaveBeenCalledTimes(1);
    expect(onFire.mock.calls[0][0]).toMatchObject({ id: 't1', note: 'Check the deploy', seconds: 60 });
    expect(result.current.timers).toEqual([]);
    expect(localStorage.getItem(TIMERS_STORAGE_KEY)).toBeNull();

    act(() => { vi.advanceTimersByTime(5_000); });
    expect(onFire).toHaveBeenCalledTimes(1);
  });

  it('holds a due timer until its conversation is active again, and while paused', () => {
    const onFire = vi.fn();
    const { result, rerender } = renderHook(
      ({ convo, paused }) => useConversationTimers({ activeConversationId: convo, workspacePath: '/ws', paused, onFire }),
      { initialProps: { convo: 'c1', paused: false } },
    );
    setTimer({ id: 't1', seconds: 10, note: 'n', conversationId: 'c1', workspacePath: '/ws' });

    rerender({ convo: 'c2', paused: false });
    expect(result.current.timers).toEqual([]);
    act(() => { vi.advanceTimersByTime(20_000); });
    expect(onFire).not.toHaveBeenCalled();

    rerender({ convo: 'c1', paused: true });
    act(() => { vi.advanceTimersByTime(1_000); });
    expect(onFire).not.toHaveBeenCalled();

    rerender({ convo: 'c1', paused: false });
    act(() => { vi.advanceTimersByTime(1_000); });
    expect(onFire).toHaveBeenCalledTimes(1);
  });

  it('can be cancelled, and survives a reload', () => {
    const onFire = vi.fn();
    const first = renderHook(() => useConversationTimers({ activeConversationId: 'c1', workspacePath: '/ws', onFire }));
    setTimer({ id: 't1', seconds: 120, note: 'a', conversationId: 'c1', workspacePath: '/ws' });
    setTimer({ id: 't2', seconds: 300, note: 'b', conversationId: 'c1', workspacePath: '/ws' });
    act(() => first.result.current.cancelTimer('t1'));
    first.unmount();

    const second = renderHook(() => useConversationTimers({ activeConversationId: 'c1', workspacePath: '/ws', onFire }));
    expect(second.result.current.timers.map(t => t.id)).toEqual(['t2']);
    act(() => { vi.advanceTimersByTime(301_000); });
    expect(onFire).toHaveBeenCalledTimes(1);
    expect(onFire.mock.calls[0][0].id).toBe('t2');
  });

  it('formats durations and countdowns', () => {
    expect(formatTimerDuration(45)).toBe('45s');
    expect(formatTimerDuration(330)).toBe('5m 30s');
    expect(formatTimerDuration(5400)).toBe('1h 30m');
    expect(formatCountdown(65_000)).toBe('1:05');
    expect(formatCountdown(3_750_000)).toBe('1:02:30');
    expect(formatCountdown(-5)).toBe('0:00');
  });
});
