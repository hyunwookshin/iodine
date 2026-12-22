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

      const toolCallEvents = events.filter(e => e.event === 'tool_call').map(e => e.data.id);
      const toolResultEvents = events.filter(e => e.event === 'tool_result').map(e => e.data.tool_use_id);
      expect(toolCallEvents).toEqual(seenIds);
      expect(toolResultEvents).toEqual(seenIds);

      // Separate requests emitting the exact same provider ID ("call_1") must NEVER collide
      const crossRequestIds: string[] = [];
      for (let reqNum = 0; reqNum < 2; reqNum++) {
        let reqTurn = 0;
        mocks.generateContentStream.mockImplementation(async () => {
          reqTurn += 1;
          if (reqTurn === 1) {
            return (async function* () {
              yield {
                candidates: [{
                  content: {
                    parts: [{ functionCall: { name: 'edit_file', args: { path: 'same.ts' }, id: 'call_1' } }],
                  },
                }],
              };
            })();
          }
          return (async function* () {
            yield { candidates: [{ content: { parts: [{ text: 'done' }] } }] };
          })();
        });
        mocks.executeAgentTool.mockImplementationOnce(async (_name, _args, _res, _sig, toolCallId) => {
          crossRequestIds.push(toolCallId);
          return { content: 'ok', preview: 'ok', error: false };
        });
        await runGeminiAgentLoop([{ role: 'user', content: `request ${reqNum}` }], 'gemini-4-helium', res, { aborted: false });
      }
      expect(crossRequestIds).toHaveLength(2);
      expect(crossRequestIds[0]).not.toBe(crossRequestIds[1]);
    } finally {
      if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevKey;
    }
  });
});

