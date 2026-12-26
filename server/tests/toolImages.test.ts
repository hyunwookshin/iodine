import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { executeTool } from '../src/services/fileTools';
import {
  MAX_TOOL_IMAGE_BYTES,
  anthropicToolResultContent,
  geminiImageParts,
  openaiChatImageMessage,
  openaiResponsesImageMessage,
  type ToolImage,
} from '../src/services/toolImages';

// The smallest valid PNG: 1x1, one red pixel.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==', 'base64');

let root: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'iodine-tool-images-')));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('read_file on images', () => {
  it('returns the image so agent loops can attach it', async () => {
    fs.mkdirSync(path.join(root, 'shots'));
    fs.writeFileSync(path.join(root, 'shots/login.PNG'), PNG);
    const result = await executeTool('read_file', { path: 'shots/login.PNG' }, undefined, root);
    expect(result.error).toBe(false);
    expect(result.content).toContain('is an image (image/png');
    expect(result.preview).toBe('Image: shots/login.PNG (1 KB)');
    expect(result.images).toEqual([{ path: 'shots/login.PNG', mediaType: 'image/png', data: PNG.toString('base64') }]);
  });

  it('leaves text files unchanged', async () => {
    fs.writeFileSync(path.join(root, 'notes.md'), 'hello\n');
    const result = await executeTool('read_file', { path: 'notes.md' }, undefined, root);
    expect(result.error).toBe(false);
    expect(result.images).toBeUndefined();
    expect(result.content).toContain('hello');
  });

  it('refuses images over the size limit, outside the workspace, or blocked by .NO_AGENT_ACCESS', async () => {
    fs.writeFileSync(path.join(root, 'huge.jpg'), Buffer.alloc(MAX_TOOL_IMAGE_BYTES + 1));
    const huge = await executeTool('read_file', { path: 'huge.jpg' }, undefined, root);
    expect(huge.error).toBe(true);
    expect(huge.images).toBeUndefined();

    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'iodine-tool-images-outside-'));
    try {
      fs.writeFileSync(path.join(outside, 'secret.png'), PNG);
      const escaped = await executeTool('read_file', { path: path.join(outside, 'secret.png') }, undefined, root);
      expect(escaped.error).toBe(true);
      expect(escaped.images).toBeUndefined();
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }

    fs.writeFileSync(path.join(root, '.NO_AGENT_ACCESS'), 'private/*\n');
    fs.mkdirSync(path.join(root, 'private'));
    fs.writeFileSync(path.join(root, 'private/id.png'), PNG);
    const blocked = await executeTool('read_file', { path: 'private/id.png' }, undefined, root);
    expect(blocked.error).toBe(true);
    expect(blocked.content).toContain('.NO_AGENT_ACCESS');
  });
});

describe('attaching tool images per provider', () => {
  const image: ToolImage = { path: 'a.png', mediaType: 'image/png', data: 'QUJD' };

  it('Anthropic: inside the tool result, after the text', () => {
    expect(anthropicToolResultContent('text only', undefined)).toBe('text only');
    expect(anthropicToolResultContent('see image', [image])).toEqual([
      { type: 'text', text: 'see image' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } },
    ]);
  });

  it('OpenAI: a user message after the tool outputs, for both APIs', () => {
    expect(openaiResponsesImageMessage([])).toBeNull();
    expect(openaiResponsesImageMessage([image])).toEqual({
      role: 'user',
      content: [
        { type: 'input_text', text: 'Image from read_file: a.png' },
        { type: 'input_image', image_url: 'data:image/png;base64,QUJD', detail: 'auto' },
      ],
    });
    expect(openaiChatImageMessage([])).toBeNull();
    expect(openaiChatImageMessage([image])?.content[1]).toEqual({ type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } });
  });

  it('Gemini: inline data parts next to the function response', () => {
    expect(geminiImageParts(undefined)).toEqual([]);
    expect(geminiImageParts([image])).toEqual([
      { text: 'Image from read_file: a.png' },
      { inlineData: { mimeType: 'image/png', data: 'QUJD' } },
    ]);
  });
});
