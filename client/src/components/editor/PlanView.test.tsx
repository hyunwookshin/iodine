// @vitest-environment happy-dom
import { act, renderHook, render, fireEvent, waitFor } from '@testing-library/react';
import { it, expect, vi, afterEach } from 'vitest';
import { useOpenFiles } from '../../hooks/useOpenFiles';
import { PlanView } from './PlanView';

afterEach(() => vi.unstubAllGlobals());

it('reuses the plan tab and updates a checkbox without stealing focus', async () => {
  const { result } = renderHook(useOpenFiles);
  const draft = (revision: string) => act(() => {
    window.dispatchEvent(new CustomEvent('iodine:plan', { detail: { focus: true, revision, body: '# Plan\n\n- [ ] Test' } }));
  });
  draft('1');
  draft('2');
  expect(result.current.openFiles).toHaveLength(1);
  const view = render(<PlanView {...result.current.activeFile!.plan!} />);
  const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ revision: '3', body: '- [x] Test', focus: false }) });
  vi.stubGlobal('fetch', fetch);
  fireEvent.click(view.getByRole('checkbox'));
  act(() => result.current.openSettings());
  await waitFor(() => expect(result.current.openFiles[0].plan?.revision).toBe('3'));
  expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ revision: '2', step: 1, checked: true });
  expect(result.current.activeFile?.isSettings).toBe(true);
});
