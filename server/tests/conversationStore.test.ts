import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type ConversationRecord,
  deleteConversationWithDescendants,
  listConversations,
  parseConversationRecord,
  readConversation,
  saveConversationRecord,
} from '../src/services/conversationStore';

let tmpCacheRoot: string;
const WS = '/fake/workspace/project';

function makeConv(overrides: Partial<ConversationRecord> & { id: string }): ConversationRecord {
  return {
    timestamp: Date.now(),
    history: [{ role: 'user', content: 'hi' }],
    uiMessages: [{ id: 'u1', role: 'user', content: 'hi', timestamp: 1 }],
    ...overrides,
  };
}

beforeEach(() => {
  tmpCacheRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'iodine-conv-store-'));
});

afterEach(() => {
  fs.rmSync(tmpCacheRoot, { recursive: true, force: true });
});

describe('conversationStore backward compatibility & subagent trees', () => {
  it('loads legacy conversation JSON files without any subagent fields', () => {
    const legacy = {
      id: 'legacy-chat-1',
      timestamp: 1700000000000,
      summary: 'Old project chat',
      history: [{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'world' }],
      uiMessages: [
        { id: 'm1', role: 'user', content: 'hello', timestamp: 1 },
        { id: 'm2', role: 'assistant', blocks: [{ type: 'text', content: 'world' }], isStreaming: false, timestamp: 2 },
      ],
    };
    const parsed = parseConversationRecord(legacy);
    expect(parsed).not.toBeNull();
    expect(parsed?.parentId).toBeUndefined();
    expect(parsed?.runtime).toBeUndefined();

    saveConversationRecord(WS, parsed!, tmpCacheRoot);
    const list = listConversations(WS, tmpCacheRoot);
    expect(list).toHaveLength(1);
    expect(list[0].id).toBe('legacy-chat-1');
    expect(list[0].summary).toBe('Old project chat');
  });

  it('caps listConversations to 6 roots while including all descendants of visible roots', () => {
    for (let i = 1; i <= 8; i++) {
      saveConversationRecord(WS, makeConv({ id: `root-${i}`, timestamp: i * 1000, summary: `Root ${i}` }), tmpCacheRoot);
    }
    // Add 3 children + 1 grandchild to root-8 (visible) and 1 child to root-1 (outside top 6)
    for (let c = 1; c <= 3; c++) {
      saveConversationRecord(WS, makeConv({
        id: `child-${c}`,
        parentId: 'root-8',
        rootId: 'root-8',
        depth: 1,
        runtime: 'local',
        model: 'gemini-4-hydrogen',
        status: 'completed',
        timestamp: 9000 + c,
        summary: `Child ${c}`,
      }), tmpCacheRoot);
    }
    saveConversationRecord(WS, makeConv({
      id: 'grandchild-1',
      parentId: 'child-1',
      rootId: 'root-8',
      depth: 2,
      runtime: 'local',
      model: 'gpt-6-luna',
      status: 'completed',
      timestamp: 9500,
      summary: 'Grandchild 1',
    }), tmpCacheRoot);
    saveConversationRecord(WS, makeConv({
      id: 'old-child',
      parentId: 'root-1',
      rootId: 'root-1',
      depth: 1,
      timestamp: 1500,
    }), tmpCacheRoot);

    const listed = listConversations(WS, tmpCacheRoot);
    const roots = listed.filter(r => !r.parentId);
    const subs = listed.filter(r => Boolean(r.parentId));

    expect(roots.map(r => r.id)).toEqual(['root-8', 'root-7', 'root-6', 'root-5', 'root-4', 'root-3']);
    expect(subs.map(s => s.id)).toEqual(['child-1', 'child-2', 'child-3', 'grandchild-1']);
  });

  it('cascade-deletes children and grandchildren when deleting a root', () => {
    saveConversationRecord(WS, makeConv({ id: 'root-a', timestamp: 100 }), tmpCacheRoot);
    saveConversationRecord(WS, makeConv({ id: 'child-a', parentId: 'root-a', rootId: 'root-a', depth: 1, timestamp: 110 }), tmpCacheRoot);
    saveConversationRecord(WS, makeConv({ id: 'grand-a', parentId: 'child-a', rootId: 'root-a', depth: 2, timestamp: 120 }), tmpCacheRoot);
    saveConversationRecord(WS, makeConv({ id: 'root-b', timestamp: 200 }), tmpCacheRoot);

    deleteConversationWithDescendants(WS, 'root-a', tmpCacheRoot);

    expect(readConversation(WS, 'root-a', tmpCacheRoot)).toBeNull();
    expect(readConversation(WS, 'child-a', tmpCacheRoot)).toBeNull();
    expect(readConversation(WS, 'grand-a', tmpCacheRoot)).toBeNull();
    expect(readConversation(WS, 'root-b', tmpCacheRoot)).not.toBeNull();
  });
});

