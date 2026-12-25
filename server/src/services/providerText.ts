import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { GoogleGenAI } from '@google/genai';
import { loadApiKey } from './anthropicAgent';
import { loadOpenAIKey } from './openaiAgent';
import { loadGeminiKey } from './geminiAgent';

export type ProviderAbortSignal = { aborted: boolean };

export interface StreamProviderTextOptions {
  provider: string;
  model: string;
  systemPrompt: string;
  userMessage: string;
  abortSignal: ProviderAbortSignal;
  maxTokens?: number;
  onText: (text: string) => void;
}

/** Stream text from one of the configured providers, normalizing SDK chunks. */
export async function streamProviderText({
  provider,
  model,
  systemPrompt,
  userMessage,
  abortSignal,
  maxTokens,
  onText,
}: StreamProviderTextOptions): Promise<void> {
  if (provider === 'openai') {
    const client = new OpenAI({ apiKey: await loadOpenAIKey() });
    const stream = await client.chat.completions.create({
      model,
      ...(maxTokens ? { max_completion_tokens: maxTokens } : {}),
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userMessage },
      ],
      stream: true,
    });
    for await (const chunk of stream) {
      if (abortSignal.aborted) break;
      const text = chunk.choices[0]?.delta?.content ?? '';
      if (text) onText(text);
    }
    return;
  }

  if (provider === 'google' || provider === 'gemini') {
    const ai = new GoogleGenAI({ apiKey: await loadGeminiKey() });
    const stream = await ai.models.generateContentStream({
      model,
      contents: [{ role: 'user', parts: [{ text: userMessage }] }],
      config: { systemInstruction: systemPrompt },
    });
    for await (const chunk of stream) {
      if (abortSignal.aborted) break;
      for (const part of chunk.candidates?.[0]?.content?.parts ?? []) {
        if (part.text) onText(part.text);
      }
    }
    return;
  }

  // Anthropic remains the fallback for unknown providers, matching the routes' prior behavior.
  const client = new Anthropic({ apiKey: await loadApiKey() });
  const stream = client.messages.stream({
    model,
    ...(maxTokens ? { max_tokens: maxTokens } : { max_tokens: 8192 }),
    system: systemPrompt,
    messages: [{ role: 'user', content: userMessage }],
  });
  for await (const event of stream) {
    if (abortSignal.aborted) break;
    if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
      onText(event.delta.text);
    }
  }
}
