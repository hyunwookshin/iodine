import fs from 'fs';
import path from 'path';
import type Anthropic from '@anthropic-ai/sdk';

/**
 * Images an agent reads with `read_file`. The tool result carries the image, and each provider's
 * agent loop attaches it to the model's context in that provider's format, so agents (and
 * subagents, whose file reads go through the server) can look at screenshots and diagrams in the
 * workspace instead of the user pasting them.
 */

export type ToolImageMediaType = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';

export interface ToolImage {
  /** Path as the agent asked for it, for labels. */
  path: string;
  mediaType: ToolImageMediaType;
  /** Base64-encoded file contents. */
  data: string;
}

/** Same limit as images attached to chat messages. */
export const MAX_TOOL_IMAGE_BYTES = 5 * 1024 * 1024;

const IMAGE_TYPES: Record<string, ToolImageMediaType> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

export function imageMediaType(filePath: string): ToolImageMediaType | null {
  return IMAGE_TYPES[path.extname(filePath).toLowerCase()] ?? null;
}

/** Reads an image file for an agent. The caller has already checked the path is allowed. */
export async function readToolImage(absPath: string, displayPath: string): Promise<ToolImage | { error: string }> {
  const mediaType = imageMediaType(absPath);
  if (!mediaType) return { error: `${displayPath} is not a supported image (png, jpg, gif, webp).` };
  const { size } = await fs.promises.stat(absPath);
  if (size > MAX_TOOL_IMAGE_BYTES) {
    return { error: `${displayPath} is ${(size / 1024 / 1024).toFixed(1)} MB; images over ${MAX_TOOL_IMAGE_BYTES / 1024 / 1024} MB can't be attached.` };
  }
  const data = (await fs.promises.readFile(absPath)).toString('base64');
  return { path: displayPath, mediaType, data };
}

const label = (image: ToolImage) => `Image from read_file: ${image.path}`;

/** Anthropic accepts images inside a tool result. */
export function anthropicToolResultContent(content: string, images: readonly ToolImage[] | undefined): Anthropic.ToolResultBlockParam['content'] {
  if (!images?.length) return content;
  return [
    { type: 'text', text: content },
    ...images.map(image => ({
      type: 'image' as const,
      // Anthropic's tool results take png, jpeg, gif and webp.
      source: { type: 'base64' as const, media_type: image.mediaType, data: image.data },
    })),
  ];
}

/**
 * OpenAI tool outputs are text, so images follow the tool results as one user message, for the
 * Responses API (`input_image`)…
 */
export function openaiResponsesImageMessage(images: readonly ToolImage[]) {
  if (!images.length) return null;
  return {
    role: 'user' as const,
    content: images.flatMap(image => [
      { type: 'input_text' as const, text: label(image) },
      { type: 'input_image' as const, image_url: `data:${image.mediaType};base64,${image.data}`, detail: 'auto' as const },
    ]),
  };
}

/** …and for Chat Completions (`image_url`), after all of the turn's tool messages. */
export function openaiChatImageMessage(images: readonly ToolImage[]) {
  if (!images.length) return null;
  return {
    role: 'user' as const,
    content: images.flatMap(image => [
      { type: 'text' as const, text: label(image) },
      { type: 'image_url' as const, image_url: { url: `data:${image.mediaType};base64,${image.data}` } },
    ]),
  };
}

/** Gemini takes inline image parts next to the function responses in the same user turn. */
export function geminiImageParts(images: readonly ToolImage[] | undefined): Record<string, unknown>[] {
  return (images ?? []).flatMap(image => [
    { text: label(image) },
    { inlineData: { mimeType: image.mediaType, data: image.data } },
  ]);
}
