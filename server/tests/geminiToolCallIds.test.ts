import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  generateContentStream: vi.fn(),
  executeAgentTool: vi.fn(),
}));

vi.mock('@google/genai', () => ({
  GoogleGenAI: vi.fn().mockImplementation(() => ({
    models: { generateContentStream: mocks.generateContentStream },
  })),
  Type: { STRING: 'STRING', NUMBER: 'NUMBER', INTEGER: 'INTEGER', BOOLEAN: 'BOOLEAN', ARRAY: 'ARRAY', OBJECT: 'OBJECT' },
}));

vi.mock('../src/services/agentTools', () => ({
  executeAgentTool: mocks.executeAgentTool,
}));

import { runGeminiAgentLoop } from '../src/services/geminiAgent';

describe('Gemini tool-call ID collision prevention', () => {
  it('assigns distinct tool-call IDs even when Gemini omits or duplicates functionCall IDs in the same millisecond', async () => {
    const prevKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = 'test-key';
    try {
      let turn = 0;
      mocks.generateContentStream.mockImplementation(async () => {
        turn += 1;
        if (turn === 1) {
          return (async function* () {
            yield {
              candidates: [{
                content: {
                  parts: [
                    { functionCall: { name: 'edit_file', args: { path: 'a.ts' } } },
                    { functionCall: { name: 'edit_file', args: { path: 'b.ts' } } },
                    { functionCall: { name: 'edit_file', args: { path: 'c.ts' }, id: 'dup-id' } },
                    { functionCall: { name: 'edit_file', args: { path: 'd.ts' }, id: 'dup-id' } },
                  ],
                },
              }],
            };
          })();
        }
        return (async function* () {
          yield { candidates: [{ content: { parts: [{ text: 'All done' }] } }] };
        })();
      });

      const seenIds: string[] = [];
      mocks.executeAgentTool.mockImplementation(async (_name, _args, _res, _sig, toolCallId) => {
        seenIds.push(toolCallId);
        return { content: 'ok', preview: 'ok', error: false };
      });

      const events: Array<{ event: string; data: Record<string, unknown> }> = [];
      const res = {
        write: vi.fn((chunk: string) => {
          const [e, d] = chunk.trim().split('\n');
          events.push({ event: e.replace('event: ', ''), data: JSON.parse(d.replace('data: ', '')) });
          return true;
        }),
      } as any;

      await runGeminiAgentLoop([{ role: 'user', content: 'edit four files' }], 'gemini-4-helium', res, { aborted: false });

      expect(seenIds).toHaveLength(4);
      // Every single tool call must have a unique ID (no Date.now() or duplicate-ID collisions)
      expect(new Set(seenIds).size).toBe(4);
      expect(seenIds[2]).toBe('dup-id');
      expect(seenIds[3]).not.toBe('dup-id');

      const toolCallEvents = events.filter(e => e.event === 'tool_call').map(e => e.data.id);
      const toolResultEvents = events.filter(e => e.event === 'tool_result').map(e => e.data.tool_use_id);
      expect(toolCallEvents).toEqual(seenIds);
      expect(toolResultEvents).toEqual(seenIds);
    } finally {
      if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevKey;
    }
  });
});

