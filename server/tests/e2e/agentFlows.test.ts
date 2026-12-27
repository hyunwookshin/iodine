import fs from 'fs';
import os from 'os';
import path from 'path';
import { randomUUID } from 'crypto';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

/**
 * End-to-end tests: the real server over HTTP, a temporary workspace and home directory, and
 * the scripted model (IODINE_TEST_MODE) standing in for the LLM. Subagents are real worker
 * processes running the same script. Run alone with `npm run test:e2e --workspace=server`.
 */

const realHome = process.env.HOME;
let home: string;
let workspace: string;
let scriptFile: string;
let server: Server;
let base: string;
let planPath: (root: string) => string;

interface SseEvent { event: string; data: Record<string, unknown> }
interface ScriptRule { when: string; steps: Record<string, unknown>[] }

beforeAll(async () => {
  // HOME must be set before importing the app: some paths under ~/.iodine are fixed at import.
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'iodine-e2e-home-')));
  workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'iodine-e2e-ws-')));
  scriptFile = path.join(home, 'script.json');
  process.env.HOME = home;
  process.env.IODINE_TEST_MODE = '1';
  process.env.IODINE_SCRIPTED_MODEL_SCRIPT = scriptFile;

  const { createApp } = await import('../../src/app');
  ({ planPath } = await import('../../src/services/planning'));
  server = createApp().listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const opened = await fetch(`${base}/api/workspace/open`, json({ path: workspace }));
  expect(opened.status).toBe(200);
}, 30_000);

afterAll(async () => {
  await new Promise(resolve => server?.close(resolve));
  process.env.HOME = realHome;
  delete process.env.IODINE_TEST_MODE;
  delete process.env.IODINE_SCRIPTED_MODEL_SCRIPT;
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(workspace, { recursive: true, force: true });
});

beforeEach(() => {
  for (const entry of fs.readdirSync(workspace)) fs.rmSync(path.join(workspace, entry), { recursive: true, force: true });
});

function json(body: unknown): RequestInit {
  return { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}

function script(...rules: ScriptRule[]) {
  fs.writeFileSync(scriptFile, JSON.stringify({ rules }));
}

function write(rel: string, content: string) {
  fs.mkdirSync(path.dirname(path.join(workspace, rel)), { recursive: true });
  fs.writeFileSync(path.join(workspace, rel), content);
}

const read = (rel: string) => fs.readFileSync(path.join(workspace, rel), 'utf-8');

function parseEvents(chunk: string): SseEvent[] {
  return chunk.split('\n\n').flatMap(part => {
    let event = '';
    let data = '';
    for (const line of part.split('\n')) {
      if (line.startsWith('event: ')) event = line.slice(7).trim();
      else if (line.startsWith('data: ')) data = line.slice(6);
    }
    if (!event || !data) return [];
    try { return [{ event, data: JSON.parse(data) as Record<string, unknown> }]; } catch { return []; }
  });
}

/** Runs one chat turn of the parent agent on the scripted model and returns its events. */
async function chat(conversationId: string, content: string, extra: Record<string, unknown> = {}): Promise<SseEvent[]> {
  const res = await fetch(`${base}/api/agent/chat`, json({
    ...extra,
    conversationId,
    provider: 'scripted',
    model: 'scripted-parent',
    autoApproveAll: true,
    subagentConfig: { allowedModels: ['scripted-child'], maxDepth: 2, maxSubagents: 5 },
    messages: [{ role: 'user', content }],
  }));
  expect(res.status).toBe(200);
  const events = parseEvents(await res.text());
  const error = events.find(e => e.event === 'error');
  if (error) throw new Error(`chat turn failed: ${JSON.stringify(error.data)}`);
  return events;
}

/** The between-turns event stream the client opens for a conversation. */
function backgroundStream(conversationId: string) {
  const events: SseEvent[] = [];
  const controller = new AbortController();
  const ready = fetch(`${base}/api/agent/subagents/events?conversationId=${conversationId}`, { signal: controller.signal })
    .then(async res => {
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        buffer += decoder.decode(value, { stream: true });
        const cut = buffer.lastIndexOf('\n\n');
        if (cut >= 0) {
          events.push(...parseEvents(buffer.slice(0, cut + 2)));
          buffer = buffer.slice(cut + 2);
        }
      }
    })
    .catch(() => { /* closed */ });
  return {
    events,
    async next(event: string, timeoutMs = 20_000): Promise<SseEvent> {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const found = events.find(e => e.event === event);
        if (found) return found;
        if (Date.now() > deadline) throw new Error(`no ${event} event within ${timeoutMs} ms`);
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    },
    close() { controller.abort(); return ready; },
  };
}

const toolResults = (events: SseEvent[]) => events
  .filter(e => e.event === 'tool_result')
  .map(e => ({ name: e.data.name as string, error: e.data.error as boolean, preview: String(e.data.preview ?? '') }));

/** Saved subagent records of this test's temporary home, by summary. */
function subagentRecord(summary: string): Record<string, unknown> {
  const roots = fs.readdirSync(path.join(home, '.iodine'));
  for (const dir of roots) {
    const conversations = path.join(home, '.iodine', dir, 'conversations');
    if (!fs.existsSync(conversations)) continue;
    for (const file of fs.readdirSync(conversations)) {
      const record = JSON.parse(fs.readFileSync(path.join(conversations, file), 'utf-8')) as Record<string, unknown>;
      if (record.summary === summary) return record;
    }
  }
  throw new Error(`no saved subagent "${summary}"`);
}

async function eventually(check: () => void, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try { return check(); } catch (err) {
      if (Date.now() > deadline) throw err;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
}

describe('end-to-end agent flows (scripted model)', () => {
  it('edits a file and reverts the edit', async () => {
    write('src/a.ts', 'export const v = 1;\n');
    script({ when: 'bump v', steps: [
      { tool: { name: 'edit_file', input: { path: 'src/a.ts', old_string: 'v = 1', new_string: 'v = 2' } } },
      { text: 'Bumped.' },
    ] });

    const events = await chat(randomUUID(), 'bump v');
    expect(toolResults(events)).toEqual([expect.objectContaining({ name: 'edit_file', error: false })]);
    expect(read('src/a.ts')).toBe('export const v = 2;\n');

    const toolCallId = events.find(e => e.event === 'tool_call')!.data.id;
    const reverted = await fetch(`${base}/api/agent/revert`, json({ toolCallId }));
    expect(reverted.status).toBe(200);
    expect(read('src/a.ts')).toBe('export const v = 1;\n');
  });

  it('enforces planning mode: plan file only while planning, workspace files read-only', async () => {
    write('src/a.ts', 'original\n');
    const plan = planPath(workspace);
    script({ when: 'plan it', steps: [
      { tool: { name: 'write_file', input: { path: plan, content: '# sneaky plan' } } },
      { tool: { name: 'enter_planning_mode', input: {} } },
      { tool: { name: 'write_file', input: { path: 'src/a.ts', content: 'changed while planning' } } },
      { tool: { name: 'draft_plan', input: { summary: 'Do it', steps: [{ description: 'Change a.ts' }] } } },
      { tool: { name: 'exit_planning_mode', input: {} } },
    ] });

    const results = toolResults(await chat(randomUUID(), 'plan it'));
    expect(results.map(r => [r.name, r.error])).toEqual([
      ['write_file', true],
      ['enter_planning_mode', false],
      ['write_file', true],
      ['draft_plan', false],
      ['exit_planning_mode', false],
    ]);
    expect(read('src/a.ts')).toBe('original\n');
    expect(fs.readFileSync(plan, 'utf-8')).toContain('Change a.ts');
  });

  it('does not let the parent fork subagents in Mentor mode', async () => {
    script({ when: 'delegate this', steps: [
      { tool: { name: 'fork_subagent', input: { summary: 'Mentor worker', task: 'MENTOR_TASK', model: 'scripted-child' } } },
      { text: 'Tried.' },
    ] });
    const turn = await chat(randomUUID(), 'delegate this', { tutorMode: true });
    expect(toolResults(turn)).toEqual([expect.objectContaining({ name: 'fork_subagent', error: true, preview: 'Tool not permitted' })]);
    expect(() => subagentRecord('Mentor worker')).toThrow();
  });

  it('keeps a parallel subagent running after the turn and wakes the parent when it finishes', async () => {
    write('src/b.ts', 'export const b = 1;\n');
    script(
      { when: 'start background work', steps: [
        { tool: { name: 'fork_subagent', input: { summary: 'Bg worker', task: 'BG_TASK', model: 'scripted-child', wait: false } } },
        { text: 'Started; it will report back.' },
      ] },
      { when: 'BG_TASK', steps: [
        { waitFor: { file: 'go.flag' } },
        { tool: { name: 'edit_file', input: { path: 'src/b.ts', old_string: 'b = 1', new_string: 'b = 2' } } },
        { text: 'Edited b.ts.' },
      ] },
      { when: '^Subagent finished', steps: [
        { tool: { name: 'wait_subagent', input: { subagent_ids: ['${user:/\\((sub-[0-9a-f-]+),/}'] } } },
        { text: 'Collected.' },
      ] },
    );
    const conversationId = randomUUID();
    const stream = backgroundStream(conversationId);
    try {
      const turn = await chat(conversationId, 'start background work');
      expect(toolResults(turn)).toEqual([expect.objectContaining({ name: 'fork_subagent', error: false })]);
      expect(turn.at(-1)?.event).toBe('done');

      // The turn is over, the subagent is still waiting for the go signal.
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(read('src/b.ts')).toBe('export const b = 1;\n');
      expect(stream.events.some(e => e.event === 'subagent_finished')).toBe(false);

      write('go.flag', 'go');
      const finished = await stream.next('subagent_finished');
      const message = String(finished.data.message);
      expect(message).toMatch(/^Subagent finished: "Bg worker" \(sub-[0-9a-f-]+, completed\)/);
      expect(read('src/b.ts')).toBe('export const b = 2;\n');

      // The client sends the notice as the next message; the parent collects the result.
      const woken = toolResults(await chat(conversationId, message));
      expect(woken).toEqual([expect.objectContaining({ name: 'wait_subagent', error: false, preview: 'Collected 1 subagent result' })]);
    } finally {
      await stream.close();
    }
  }, 60_000);

  it('blocks a second subagent editing a file another is mid-turn on, until it acknowledges', async () => {
    write('src/shared.ts', 'export const count = 0;\n');
    script(
      { when: 'run the race', steps: [
        { tools: [
          { name: 'fork_subagent', input: { summary: 'Racer A', task: 'RACE_A', model: 'scripted-child', wait: false } },
          { name: 'fork_subagent', input: { summary: 'Racer B', task: 'RACE_B', model: 'scripted-child', wait: false } },
        ] },
        { tool: { name: 'wait_subagent', input: {} } },
        { text: 'Both done.' },
      ] },
      { when: 'RACE_A', steps: [
        { tool: { name: 'edit_file', input: { path: 'src/shared.ts', old_string: 'count = 0', new_string: 'count = 1' } } },
        { tool: { name: 'write_file', input: { path: 'flags/a-edited', content: 'x' } } },
        // Stay mid-turn until B is done, so A's marker stays on shared.ts.
        { waitFor: { file: 'flags/b-done' } },
        { text: 'A done.' },
      ] },
      { when: 'RACE_B', steps: [
        { waitFor: { file: 'flags/a-edited' } },
        { tool: { name: 'edit_file', input: { path: 'src/shared.ts', old_string: 'count = 1', new_string: 'count = 2' } } },
        { tool: { name: 'edit_file', input: {
          path: 'src/shared.ts', old_string: 'count = 1', new_string: 'count = 2',
          acknowledge_modified_by: '${last:/Last modifying agent: "([^"]+)"/}',
        } } },
        { tool: { name: 'write_file', input: { path: 'flags/b-done', content: 'x' } } },
        { text: 'B done.' },
      ] },
    );

    const results = toolResults(await chat(randomUUID(), 'run the race'));
    expect(results.map(r => [r.name, r.error])).toEqual([['fork_subagent', false], ['fork_subagent', false], ['wait_subagent', false]]);
    expect(read('src/shared.ts')).toBe('export const count = 2;\n');

    // B's first edit was blocked by A, mid-turn; its acknowledged retry went through.
    const blocks = ((subagentRecord('Racer B').uiMessages as { blocks?: { type: string; name?: string; error?: boolean; result?: string }[] }[])
      .flatMap(m => m.blocks ?? []).filter(b => b.type === 'tool'));
    expect(blocks.map(b => [b.name, b.error])).toEqual([['edit_file', true], ['edit_file', false], ['write_file', false]]);
    expect(blocks[0].result).toMatch(/^Blocked \(edit_file\): "src\/shared\.ts" modified by Racer A \(/);
  }, 60_000);

  it('lets a subagent read an image file, which comes back attached rather than as text', async () => {
    // 1x1 red PNG.
    fs.mkdirSync(path.join(workspace, 'shots'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'shots/ui.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==', 'base64'));
    script(
      { when: 'look at the screenshot', steps: [
        { tool: { name: 'fork_subagent', input: { summary: 'Image reader', task: 'READ_IMAGE', model: 'scripted-child', wait: true } } },
      ] },
      { when: 'READ_IMAGE', steps: [{ tool: { name: 'read_file', input: { path: 'shots/ui.png' } } }, { text: 'Seen.' }] },
    );

    const results = toolResults(await chat(randomUUID(), 'look at the screenshot'));
    expect(results).toEqual([expect.objectContaining({ name: 'fork_subagent', error: false })]);
    const blocks = ((subagentRecord('Image reader').uiMessages as { blocks?: { type: string; name?: string; error?: boolean; result?: string }[] }[])
      .flatMap(m => m.blocks ?? []).filter(b => b.type === 'tool'));
    expect(blocks).toEqual([expect.objectContaining({ name: 'read_file', error: false, result: 'Image: shots/ui.png (1 KB)' })]);
  }, 60_000);

  it('stops a running background subagent on request without waking the parent', async () => {
    script(
      { when: 'start a stuck job', steps: [
        { tool: { name: 'fork_subagent', input: { summary: 'Stuck job', task: 'STUCK_TASK', model: 'scripted-child', wait: false } } },
      ] },
      { when: 'STUCK_TASK', steps: [{ waitFor: { file: 'never.flag', timeoutMs: 60_000 } }] },
    );
    const conversationId = randomUUID();
    const stream = backgroundStream(conversationId);
    try {
      await chat(conversationId, 'start a stuck job');
      await eventually(() => expect(subagentRecord('Stuck job').status).toBe('running'));

      const stopped = await (await fetch(`${base}/api/agent/subagents/stop`, json({ conversationId }))).json();
      expect(stopped).toEqual({ stopped: 1 });
      await eventually(() => expect(subagentRecord('Stuck job').status).toBe('aborted'));

      await new Promise(resolve => setTimeout(resolve, 500));
      expect(stream.events.some(e => e.event === 'subagent_finished')).toBe(false);
    } finally {
      await stream.close();
    }
  }, 60_000);
});
