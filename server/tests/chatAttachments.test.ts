import { describe, expect, it } from 'vitest';
import {
  type ChatAttachment,
  type ChatMessage,
  isValidAttachmentList,
  MAX_ATTACHMENT_DATA_LENGTH,
  toAnthropicMessage,
  toGeminiParts,
  toOpenAIChatMessage,
  toOpenAIResponsesInput,
} from '../src/services/chatAttachments';

const png: ChatAttachment = { id: 'a', name: 'shot.png', mimeType: 'image/png', kind: 'image', data: 'iVBORw0K', size: 6 };
const pdf: ChatAttachment = { id: 'b', name: 'spec.pdf', mimeType: 'application/pdf', kind: 'pdf', data: 'JVBERi0x', size: 6 };
const txt: ChatAttachment = { id: 'c', name: 'notes.txt', mimeType: 'text/plain', kind: 'text', data: 'hello', size: 5 };

describe('isValidAttachmentList', () => {
  it('accepts undefined and well-formed attachments', () => {
    expect(isValidAttachmentList(undefined)).toBe(true);
    expect(isValidAttachmentList([png, pdf, txt])).toBe(true);
  });

  it('rejects unsupported types, mismatched kinds, and oversized data', () => {
    expect(isValidAttachmentList([{ ...png, mimeType: 'image/webp' }])).toBe(false);
    expect(isValidAttachmentList([{ ...png, kind: 'pdf' }])).toBe(false);
    expect(isValidAttachmentList([{ ...png, data: 'x'.repeat(MAX_ATTACHMENT_DATA_LENGTH + 1) }])).toBe(false);
    expect(isValidAttachmentList('nope')).toBe(false);
  });
});

describe('provider mapping', () => {
  const plain: ChatMessage = { role: 'user', content: 'hi' };
  const withFiles: ChatMessage = { role: 'user', content: 'what is this?', attachments: [png, pdf, txt] };

  it('leaves messages without attachments as plain strings', () => {
    expect(toAnthropicMessage(plain)).toEqual({ role: 'user', content: 'hi' });
    expect(toOpenAIChatMessage(plain)).toEqual({ role: 'user', content: 'hi' });
    expect(toOpenAIResponsesInput(plain)).toEqual({ role: 'user', content: 'hi' });
    expect(toGeminiParts(plain)).toEqual([{ text: 'hi' }]);
  });

  it('maps to Anthropic image/document/text blocks with the question last', () => {
    const msg = toAnthropicMessage(withFiles);
    expect(msg.content).toEqual([
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png.data } },
      { type: 'document', title: 'spec.pdf', source: { type: 'base64', media_type: 'application/pdf', data: pdf.data } },
      { type: 'text', text: expect.stringContaining('hello') },
      { type: 'text', text: 'what is this?' },
    ]);
  });

  it('omits the empty text block when only files are sent', () => {
    const msg = toAnthropicMessage({ role: 'user', content: '  ', attachments: [png] });
    expect(msg.content).toHaveLength(1);
  });

  it('maps to OpenAI chat and responses parts', () => {
    const chat = toOpenAIChatMessage(withFiles) as { content: { type: string }[] };
    expect(chat.content.map(p => p.type)).toEqual(['image_url', 'file', 'text', 'text']);
    const responses = toOpenAIResponsesInput(withFiles) as { content: { type: string; file_data?: string }[] };
    expect(responses.content.map(p => p.type)).toEqual(['input_image', 'input_file', 'input_text', 'input_text']);
    expect(responses.content[1].file_data).toBe(`data:application/pdf;base64,${pdf.data}`);
  });

  it('maps to Gemini inlineData parts', () => {
    expect(toGeminiParts(withFiles)).toEqual([
      { inlineData: { mimeType: 'image/png', data: png.data } },
      { inlineData: { mimeType: 'application/pdf', data: pdf.data } },
      { text: expect.stringContaining('notes.txt') },
      { text: 'what is this?' },
    ]);
  });
});
