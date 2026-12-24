import fs from 'fs';
import os from 'os';
import path from 'path';
import { randomUUID } from 'crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAgentLock } from '../src/services/agentLock';
import { TOOL_SCHEMAS } from '../src/services/fileTools';
import { SubagentRuntimeRegistry } from '../src/services/subagents/runtimeRegistry';
import {
  MAX_SUBAGENT_TURN_MS,
  findSubagentManager,
  formatSubagentFinishedMessage,
  getOrCreateSubagentManager,
  subscribeSubagentEvents,
  type SubagentEventName,
} from '../src/services/subagents/subagentManager';
import {
  RUNTIME_CAPABILITIES,
  type SubagentHandle,
  type SubagentSpawnParams,
  type SubagentTurnResult,
} from '../src/services/subagents/types';

let workspace: string;
let cacheRoot: string;

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'iodine-bg-ws-'));
  cacheRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'iodine-bg-cache-'));
});

afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(workspace, { recursive: true, force: true });
  fs.rmSync(cacheRoot, { recursive: true, force: true });
});

/** A local runtime whose turns stay open until the test finishes or aborts them. */
function controlledRuntime() {
  const finishers = new Map<string, (result: SubagentTurnResult) => void>();
  const aborted = new Set<string>();
  const registry = new SubagentRuntimeRegistry();
  registry.register({
    kind: 'local',
    capabilities: RUNTIME_CAPABILITIES.local,
    async spawn(params: SubagentSpawnParams): Promise<SubagentHandle> {
      return {
        id: params.id,
        kind: 'local',
        sendTurn: () => new Promise<SubagentTurnResult>(resolve => { finishers.set(params.id, resolve); }),
        abort: () => {
          aborted.add(params.id);
          finishers.get(params.id)?.({ text: '', error: 'Subagent aborted', history: [], uiMessages: [] });
        },
        dispose: () => {},
        onEvent: () => () => {},
      };
    },
  });
  const finish = (id: string, text = `done ${id}`) => finishers.get(id)!({
    text,
    history: [{ role: 'user', content: 'task' }, { role: 'assistant', content: text }],
    uiMessages: [],
  });
  return { registry, finish, aborted };
}

function managerFor(rootId: string, registry: SubagentRuntimeRegistry) {
  return getOrCreateSubagentManager({
    rootConversationId: rootId,
    workspacePath: workspace,
    cacheRoot,
    config: { maxDepth: 2, maxSubagents: 5, allowedModels: ['gemini-4-hydrogen'], autoApproveAll: true },
    allToolNames: Object.keys(TOOL_SCHEMAS),
    redactSecrets: false,
    registry,
  });
}

async function forkParallel(manager: ReturnType<typeof managerFor>, rootId: string, summary: string): Promise<string> {
  const result = await manager.forkSubagent(rootId, 0, { summary, task: `Do ${summary}`, wait: false });
  expect(result.error).toBe(false);
  return JSON.parse(result.content).subagentId as string;
}

function listen(rootId: string, notifications: boolean) {
  const events: { event: SubagentEventName; data: unknown }[] = [];
  const unsubscribe = subscribeSubagentEvents(workspace, rootId, (event, data) => { events.push({ event, data }); }, { notifications });
  const finished = () => events.filter(e => e.event === 'subagent_finished').map(e => e.data as { message: string; notices: { subagentId: string; status: string }[] });
  return { events, finished, unsubscribe };
}

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

describe('background subagents', () => {
  it('keeps a parallel subagent running after the parent turn ends and wakes the parent when it finishes', async () => {
    const rootId = randomUUID();
    const { registry, finish, aborted } = controlledRuntime();
    const manager = managerFor(rootId, registry);
    const background = listen(rootId, true);
    const turnStream = listen(rootId, false);

    manager.beginRootTurn('Build it');
    const id = await forkParallel(manager, rootId, 'Server BFS');
    manager.endRootTurn();

    expect(aborted.has(id)).toBe(false);
    expect(manager.isSessionActive(id)).toBe(true);
    expect(managerFor(rootId, registry)).toBe(manager);
    expect(background.finished()).toEqual([]);

    finish(id);
    await flush();

    const [notice] = background.finished();
    expect(notice.notices).toEqual([{ subagentId: id, summary: 'Server BFS', status: 'completed' }]);
    expect(notice.message).toBe(`Subagent finished: "Server BFS" (${id}, completed). Call wait_subagent with its ID to collect the result.`);
    expect(turnStream.finished()).toEqual([]);
    expect(turnStream.events.some(e => e.event === 'subagent_update')).toBe(true);

    // Idle with nothing left to deliver: the manager disposes, and the next turn starts fresh.
    expect(findSubagentManager(workspace, rootId)).toBeUndefined();
    background.unsubscribe();
    turnStream.unsubscribe();
  });

  it('keeps notices until a listener connects, then delivers them once', async () => {
    const rootId = randomUUID();
    const { registry, finish } = controlledRuntime();
    const manager = managerFor(rootId, registry);
    manager.beginRootTurn('Build it');
    const id = await forkParallel(manager, rootId, 'Client wiring');
    manager.endRootTurn();
    finish(id);
    await flush();

    expect(findSubagentManager(workspace, rootId)).toBe(manager);

    // A stream that closes right away doesn't swallow the notice.
    const flaky = listen(rootId, true);
    flaky.unsubscribe();
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(flaky.finished()).toEqual([]);

    const late = listen(rootId, true);
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(late.finished()).toHaveLength(1);
    expect(late.finished()[0].notices[0].subagentId).toBe(id);
    expect(findSubagentManager(workspace, rootId)).toBeUndefined();

    const another = listen(rootId, true);
    expect(another.finished()).toEqual([]);
    late.unsubscribe();
    another.unsubscribe();
  });

  it('does not notify for results the parent collected in its turn, but does for ones it left behind', async () => {
    const rootId = randomUUID();
    const { registry, finish } = controlledRuntime();
    const manager = managerFor(rootId, registry);
    const background = listen(rootId, true);

    manager.beginRootTurn('Build it');
    const collected = await forkParallel(manager, rootId, 'Collected');
    const leftBehind = await forkParallel(manager, rootId, 'Left behind');
    finish(collected);
    finish(leftBehind);
    await flush();
    expect(background.finished()).toEqual([]);

    const waited = await manager.waitSubagent(rootId, { subagent_ids: [collected] });
    expect(JSON.parse(waited.content).results[0].response).toBe(`done ${collected}`);
    manager.endRootTurn();

    expect(background.finished()).toHaveLength(1);
    expect(background.finished()[0].notices.map(n => n.subagentId)).toEqual([leftBehind]);

    // Delivered and idle, so the manager disposed. The woken turn rebuilds it from disk and
    // collects the result by the ID the notice gave.
    expect(findSubagentManager(workspace, rootId)).toBeUndefined();
    const woken = managerFor(rootId, registry);
    woken.beginRootTurn('Subagent finished');
    const result = JSON.parse((await woken.waitSubagent(rootId, { subagent_ids: [leftBehind] })).content);
    expect(result.results).toMatchObject([{ subagentId: leftBehind, status: 'completed', response: `done ${leftBehind}` }]);
    woken.endRootTurn();
    background.unsubscribe();
  });

  it('returns early from an inline wait when the parent turn ends, and notifies later', async () => {
    const rootId = randomUUID();
    const { registry, finish } = controlledRuntime();
    const manager = managerFor(rootId, registry);
    const background = listen(rootId, true);

    manager.beginRootTurn('Build it');
    const inline = manager.forkSubagent(rootId, 0, { summary: 'Inline', task: 'Do it', wait: true });
    await flush();
    manager.endRootTurn();
    const result = await inline;
    expect(result.error).toBe(true);
    expect(result.content).toContain('keeps running');

    const id = [...result.preview.matchAll(/\[subagent:([^\]]+)\]/g)][0][1];
    finish(id);
    await flush();
    expect(background.finished()[0].notices[0].subagentId).toBe(id);
    background.unsubscribe();
  });

  it('lets wait_subagent time out, returning finished results and listing the rest as running', async () => {
    const rootId = randomUUID();
    const { registry, finish } = controlledRuntime();
    const manager = managerFor(rootId, registry);
    manager.beginRootTurn('Build it');
    const fast = await forkParallel(manager, rootId, 'Fast');
    const slow = await forkParallel(manager, rootId, 'Slow');
    finish(fast);
    await flush();

    const progress = JSON.parse((await manager.waitSubagent(rootId, { timeout_seconds: 1 })).content);
    expect(progress.results.map((r: { subagentId: string }) => r.subagentId)).toEqual([fast]);
    expect(progress.running).toEqual([{ subagentId: slow, summary: 'Slow', status: 'running' }]);

    finish(slow);
    manager.endRootTurn();
    manager.stopRunningSubagents();
  });

  it('stops running subagents on request without waking the parent', async () => {
    const rootId = randomUUID();
    const { registry, aborted } = controlledRuntime();
    const manager = managerFor(rootId, registry);
    const background = listen(rootId, true);
    manager.beginRootTurn('Build it');
    const id = await forkParallel(manager, rootId, 'Runaway');
    manager.endRootTurn();

    expect(manager.stopRunningSubagents()).toBe(1);
    await flush();
    expect(aborted.has(id)).toBe(true);
    expect(manager.getRecord(id)?.status).toBe('aborted');
    expect(background.finished()).toEqual([]);
    expect(findSubagentManager(workspace, rootId)).toBeUndefined();
    background.unsubscribe();
  });

  it('aborts a subagent turn that runs past the maximum run time', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const rootId = randomUUID();
    const { registry, aborted } = controlledRuntime();
    const manager = managerFor(rootId, registry);
    const background = listen(rootId, true);
    manager.beginRootTurn('Build it');
    const id = await forkParallel(manager, rootId, 'Endless');
    manager.endRootTurn();

    await vi.advanceTimersByTimeAsync(MAX_SUBAGENT_TURN_MS);
    expect(aborted.has(id)).toBe(true);
    const [notice] = background.finished();
    expect(notice.notices[0]).toMatchObject({ subagentId: id, status: 'aborted' });
    expect(notice.message).toContain('maximum subagent run time');
    background.unsubscribe();
  });
});

describe('formatSubagentFinishedMessage', () => {
  it('lists several subagents and shortens long errors', () => {
    const message = formatSubagentFinishedMessage([
      { subagentId: 'sub-a', summary: 'A', status: 'completed' },
      { subagentId: 'sub-b', summary: 'B', status: 'error', error: 'x'.repeat(300) },
    ]);
    expect(message.startsWith('Subagents finished:\n- "A" (sub-a, completed)\n- "B" (sub-b, error: ')).toBe(true);
    expect(message).toContain(`${'x'.repeat(200)}…`);
    expect(message.endsWith('Call wait_subagent with their IDs to collect the results.')).toBe(true);
  });
});

describe('createAgentLock', () => {
  it('keeps the lock file while any holder remains', () => {
    const file = path.join(workspace, 'agent.lock');
    const hold = createAgentLock(file);
    const turn = hold();
    const subagent = hold();
    expect(fs.readFileSync(file, 'utf-8')).toBe(String(process.pid));
    turn();
    turn();
    expect(fs.existsSync(file)).toBe(true);
    subagent();
    expect(fs.existsSync(file)).toBe(false);
  });
});
