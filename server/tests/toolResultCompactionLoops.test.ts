import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Drives the real Gemini and Anthropic agent loops with mocked SDKs: the model asks for eleven
// 5 KB file reads in a row, and the requests it receives show older outputs replaced by stubs.

const mocks = vi.hoisted(() => ({
  generateContentStream: vi.fn(),
  anthropicStream: vi.fn(),
  executeAgentTool: vi.fn(),
}));

vi.mock('@google/genai', () => ({
  GoogleGenAI: vi.fn().mockImplementation(() => ({ models: { generateContentStream: mocks.generateContentStream } })),
  Type: { STRING: 'STRING', NUMBER: 'NUMBER', INTEGER: 'INTEGER', BOOLEAN: 'BOOLEAN', ARRAY: 'ARRAY', OBJECT: 'OBJECT' },
}));

vi.mock('@anthropic-ai/sdk', () => ({
  default: vi.fn().mockImplementation(() => ({ messages: { stream: mocks.anthropicStream } })),
}));

vi.mock('../src/services/agentTools', () => ({ executeAgentTool: mocks.executeAgentTool }));

import { runGeminiAgentLoop } from '../src/services/geminiAgent';
import { runAgentLoop } from '../src/services/anthropicAgent';

const READS = 11;
const res = { write: vi.fn(() => true) } as never;

beforeEach(() => {
  vi.clearAllMocks();
  process.env.GEMINI_API_KEY = 'test';
  process.env.ANTHROPIC_API_KEY = 'test';
  mocks.executeAgentTool.mockImplementation(async (_name: string, args: { path: string }) => ({
    content: `CONTENT-${args.path} ${'x'.repeat(5000)}`,
    preview: 'read',
    error: false,
  }));
});

afterEach(() => {
  delete process.env.GEMINI_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
});

/** Which files' outputs are still in full in a serialized request, and which were stubbed. */
function contentState(serialized: string) {
  const files = Array.from({ length: READS }, (_, i) => `f${i}.ts`);
  return {
    full: files.filter(f => serialized.includes(`CONTENT-${f}`)),
    stubbed: files.filter(f => serialized.includes(`Output of read_file ${f} (`)),
  };
}

const expectedFinal = {
  // 11 results, 6 kept: after the 10th, the 4 oldest qualify as a batch and are elided; the 11th
  // adds only one more old result, below the batch size.
  full: Array.from({ length: 7 }, (_, i) => `f${i + 4}.ts`),
  stubbed: ['f0.ts', 'f1.ts', 'f2.ts', 'f3.ts'],
};

describe('tool result compaction in agent loops', () => {
  it('Gemini: replaces old function responses with stubs', async () => {
    const requests: string[] = [];
    mocks.generateContentStream.mockImplementation(async ({ contents }: { contents: unknown }) => {
      requests.push(JSON.stringify(contents));
      const n = requests.length - 1;
      return (async function* () {
        yield { candidates: [{ content: { parts: [n < READS ? { functionCall: { name: 'read_file', args: { path: `f${n}.ts` } } } : { text: 'Done.' }] } }] };
      })();
    });

    await runGeminiAgentLoop([{ role: 'user', content: 'read them all' }], 'gemini-4-hydrogen', res, { aborted: false });
    expect(requests).toHaveLength(READS + 1);
    // Request k carries k results. After 9, only 3 old results qualify: nothing is elided yet.
    expect(contentState(requests[9])).toEqual({ full: Array.from({ length: 9 }, (_, i) => `f${i}.ts`), stubbed: [] });
    // After 10, the 4 oldest go as one batch.
    expect(contentState(requests[10]).stubbed).toEqual(['f0.ts', 'f1.ts', 'f2.ts', 'f3.ts']);
    expect(contentState(requests[READS])).toEqual(expectedFinal);
  });

  it('Anthropic: replaces old tool results with stubs', async () => {
    const requests: string[] = [];
    mocks.anthropicStream.mockImplementation(({ messages }: { messages: unknown }) => {
      requests.push(JSON.stringify(messages));
      const n = requests.length - 1;
      const content = n < READS
        ? [{ type: 'tool_use', id: `toolu_${n}`, name: 'read_file', input: { path: `f${n}.ts` } }]
        : [{ type: 'text', text: 'Done.' }];
      return {
        async *[Symbol.asyncIterator]() { /* no deltas needed */ },
        finalMessage: async () => ({ content }),
      };
    });

    await runAgentLoop([{ role: 'user', content: 'read them all' }], 'claude-sonnet-5-5', res, { aborted: false });
    expect(requests).toHaveLength(READS + 1);
    expect(contentState(requests[READS])).toEqual(expectedFinal);
    // The tool_use / tool_result pairing is untouched; only the content changed.
    expect((requests[READS].match(/"tool_use_id"/g) ?? []).length).toBe(READS);
  });
});
