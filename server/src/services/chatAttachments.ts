import type Anthropic from '@anthropic-ai/sdk';
import type OpenAI from 'openai';

/** A file the user attached to a chat message. Mirrors `ChatAttachment` in client/src/types. */
export interface ChatAttachment {
  id: string;
  name: string;
  mimeType: 'image/png' | 'image/jpeg' | 'image/gif' | 'application/pdf' | 'text/plain';
  kind: 'image' | 'pdf' | 'text';
  /** Base64 (no data: prefix) for images and PDFs; UTF-8 text for text/plain. */
  data: string;
  size: number;
}

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
  attachments?: ChatAttachment[];
}

const KIND_BY_MIME: Record<ChatAttachment['mimeType'], ChatAttachment['kind']> = {
  'image/png': 'image',
  'image/jpeg': 'image',
  'image/gif': 'image',
  'application/pdf': 'pdf',
  'text/plain': 'text',
};

export const MAX_ATTACHMENTS_PER_MESSAGE = 10;
/** Upper bound on the encoded payload of one attachment (≈ 10 MB raw as base64). */
export const MAX_ATTACHMENT_DATA_LENGTH = 14_000_000;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function isValidAttachment(value: unknown): value is ChatAttachment {
  if (!isObject(value)) return false;
  const mimeType = value.mimeType as ChatAttachment['mimeType'];
  return typeof value.id === 'string'
    && typeof value.name === 'string' && value.name.length > 0 && value.name.length <= 512
    && Object.prototype.hasOwnProperty.call(KIND_BY_MIME, mimeType)
    && value.kind === KIND_BY_MIME[mimeType]
    && typeof value.data === 'string' && value.data.length <= MAX_ATTACHMENT_DATA_LENGTH
    && typeof value.size === 'number' && Number.isFinite(value.size) && value.size >= 0;
}

/** `undefined` is valid (no attachments); anything else must be a bounded array of valid attachments. */
export function isValidAttachmentList(value: unknown): value is ChatAttachment[] | undefined {
  return value === undefined
    || (Array.isArray(value) && value.length <= MAX_ATTACHMENTS_PER_MESSAGE && value.every(isValidAttachment));
}

function textAttachmentBlock(att: ChatAttachment): string {
  return `--- Attached file: ${att.name} ---\n${att.data}\n--- End of ${att.name} ---`;
}

function dataUrl(att: ChatAttachment): string {
  return `data:${att.mimeType};base64,${att.data}`;
}

function hasAttachments(m: ChatMessage): m is ChatMessage & { attachments: ChatAttachment[] } {
  return m.role === 'user' && Array.isArray(m.attachments) && m.attachments.length > 0;
}

// Attachments go before the typed text — models read the file first, then the question about it.

export function toAnthropicMessage(m: ChatMessage): Anthropic.MessageParam {
  if (!hasAttachments(m)) return { role: m.role, content: m.content };
  const content: Anthropic.ContentBlockParam[] = m.attachments.map(att => {
    if (att.kind === 'image') {
      return { type: 'image', source: { type: 'base64', media_type: att.mimeType as 'image/png' | 'image/jpeg' | 'image/gif', data: att.data } };
    }
    if (att.kind === 'pdf') {
      return { type: 'document', title: att.name, source: { type: 'base64', media_type: 'application/pdf', data: att.data } };
    }
    return { type: 'text', text: textAttachmentBlock(att) };
  });
  // Anthropic rejects empty text blocks.
  if (m.content.trim()) content.push({ type: 'text', text: m.content });
  return { role: 'user', content };
}

export function toOpenAIChatMessage(m: ChatMessage): OpenAI.ChatCompletionMessageParam {
  if (!hasAttachments(m)) return { role: m.role, content: m.content };
  const content: OpenAI.ChatCompletionContentPart[] = m.attachments.map(att => {
    if (att.kind === 'image') return { type: 'image_url', image_url: { url: dataUrl(att) } };
    if (att.kind === 'pdf') return { type: 'file', file: { filename: att.name, file_data: dataUrl(att) } };
    return { type: 'text', text: textAttachmentBlock(att) };
  });
  if (m.content.trim()) content.push({ type: 'text', text: m.content });
  return { role: 'user', content };
}

export function toOpenAIResponsesInput(m: ChatMessage): OpenAI.Responses.ResponseInputItem {
  if (!hasAttachments(m)) return { role: m.role, content: m.content };
  const content: OpenAI.Responses.ResponseInputContent[] = m.attachments.map(att => {
    if (att.kind === 'image') return { type: 'input_image', image_url: dataUrl(att), detail: 'auto' };
    if (att.kind === 'pdf') return { type: 'input_file', filename: att.name, file_data: dataUrl(att) };
    return { type: 'input_text', text: textAttachmentBlock(att) };
  });
  if (m.content.trim()) content.push({ type: 'input_text', text: m.content });
  return { role: 'user', content };
}

export function toGeminiParts(m: ChatMessage): Record<string, unknown>[] {
  if (!hasAttachments(m)) return [{ text: m.content }];
  const parts: Record<string, unknown>[] = m.attachments.map(att => (
    att.kind === 'text'
      ? { text: textAttachmentBlock(att) }
      : { inlineData: { mimeType: att.mimeType, data: att.data } }
  ));
  if (m.content.trim()) parts.push({ text: m.content });
  return parts;
}
