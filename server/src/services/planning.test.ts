import { expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { planPath, planningCommand, planningTool, savedPlanContext } from './planning';

it.skipIf(process.platform === 'win32')('passes quoted patterns and filenames as literal arguments', () => {
  const parsed = planningCommand(`grep -n 'a|b' "my file"`);
  expect(parsed?.executable).toMatch(/^\/(usr\/)?bin\/grep$/);
  expect(parsed?.args).toEqual(['-n', 'a|b', 'my file']);
});

it('limits planning writes and preserves the approved document during execution', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'planning-'));
  const file = planPath(root);
  const run = (name: string, input = {}) => planningTool(root, name, input);
  const read = () => fs.readFileSync(file, 'utf8');
  try {
    expect(run('enter_planning_mode')?.error).toBe(false);
    for (const name of ['edit_file', 'write_file', 'git_commit', 'git_sync', 'git_commit_compose', 'run_terminal_command']) {
      expect(run(name, { path: 'src/index.ts' })?.error).toBe(true);
    }
    for (const name of ['read_file', 'open_file', 'search_files', 'list_directory']) expect(run(name)).toBeUndefined();
    const terminal = (command: string, longRunning = false) => run('run_terminal_command', { command, longRunning });
    if (process.platform !== 'win32') {
      for (const command of ['cat "my file"', "grep -rn 'a|b' src", 'ls -la', 'pwd', 'head -n 10 README.md']) {
        expect(terminal(command)).toBeUndefined();
      }
    }
    for (const command of ['git status', 'cat a > b', 'ls; touch x', 'pwd && rm x', 'ls\nrm x', 'cat $(touch x)', 'cat `touch x`', 'ls | tee x', 'find . -delete', './cat x', 'grep "unfinished']) {
      expect(terminal(command)?.error).toBe(true);
    }
    expect(terminal('ls', true)?.error).toBe(true);
    const updates: { body: string; revision: string; focus: boolean }[] = [];
    const draft = planningTool(root, 'draft_plan', { summary: 'Build', steps: [{ description: 'Test' }] }, plan => updates.push(plan));
    expect(draft?.content).not.toContain('Build');
    expect(updates[0]).toMatchObject({ body: read(), focus: true });
    const toggle = () => planningTool(root, 'set_plan_step', { step: 1, checked: true }, plan => updates.push(plan), updates[0].revision);
    expect(toggle()?.error).toBe(false);
    expect(updates[1]).toMatchObject({ body: read(), focus: false });
    expect(toggle()?.error).toBe(true);
    run('set_plan_step', { step: 1, checked: false });
    expect(run('edit_file', { path: file, old_string: 'Test', new_string: 'Verify' })?.error).toBe(false);
    const original = read();
    expect(run('exit_planning_mode')?.error).toBe(false);
    expect(run('write_file', { path: 'src/index.ts' })).toBeUndefined();
    for (const name of ['read_file', 'open_file', 'edit_file', 'write_file', 'draft_plan']) expect(run(name, { path: file })?.error).toBe(true);
    run('set_plan_step', { step: 1, checked: true });
    expect(read()).toBe(original.replace('[ ]', '[x]'));
    expect(savedPlanContext(root)).toContain(file);
    expect(savedPlanContext(root)).toContain('[x] Verify');
    run('set_plan_step', { step: 1, checked: false });
    expect(read()).toBe(original);
    run('append_plan_note', { note: 'Changed scope' });
    expect(read().slice(original.length)).toMatch(/^\n\*\*Addendum .*Z\*\* — Changed scope\n$/);
  } finally {
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});
