import { describe, expect, it } from 'vitest';
import { blockingSleepSeconds, formatDuration, parseTimerRequest, timerRefusalForRunningSubagents } from '../src/services/timers';

describe('timer helpers', () => {
  it('finds standalone sleeps in shell commands', () => {
    expect(blockingSleepSeconds('sleep 300')).toBe(300);
    expect(blockingSleepSeconds('sleep 5m && curl -s x')).toBe(300);
    expect(blockingSleepSeconds('echo hi; sleep 1h')).toBe(3600);
    expect(blockingSleepSeconds('sleep 1 2')).toBe(3);
    expect(blockingSleepSeconds('until curl -s x; do sleep 30; done')).toBe(30);
    expect(blockingSleepSeconds('sleep 0.5')).toBe(0.5);
    expect(blockingSleepSeconds('npm run sleep-test')).toBe(0);
    expect(blockingSleepSeconds('echo "sleep 300"')).toBe(0);
    expect(blockingSleepSeconds('git status')).toBe(0);
  });

  it('validates timer requests', () => {
    expect(parseTimerRequest({ seconds: 90.4, note: 'check' })).toEqual({ seconds: 90, note: 'check' });
    expect(parseTimerRequest({ seconds: 4, note: 'check' })).toHaveProperty('error');
    expect(parseTimerRequest({ seconds: 86401, note: 'check' })).toHaveProperty('error');
    expect(parseTimerRequest({ seconds: 'soon', note: 'check' })).toHaveProperty('error');
    expect(parseTimerRequest({ seconds: 60 })).toHaveProperty('error');
    expect((parseTimerRequest({ seconds: 60, note: 'x'.repeat(900) }) as { note: string }).note).toHaveLength(500);
  });

  it('formats durations', () => {
    expect(formatDuration(45)).toBe('45s');
    expect(formatDuration(300)).toBe('5m');
    expect(formatDuration(330)).toBe('5m 30s');
    expect(formatDuration(5400)).toBe('1h 30m');
  });
});

describe('timerRefusalForRunningSubagents', () => {
  it('allows a timer when no subagents are running', () => {
    expect(timerRefusalForRunningSubagents([])).toBeUndefined();
  });

  it('refuses while subagents run, naming them and pointing to wait_subagent', () => {
    const refusal = timerRefusalForRunningSubagents(['Server BFS (b9f0e4be)', 'Client wiring (d8277b60)']);
    expect(refusal?.error).toBe(true);
    expect(refusal?.content).toContain('Server BFS (b9f0e4be), Client wiring (d8277b60)');
    expect(refusal?.content).toContain('wait_subagent');
  });
});

