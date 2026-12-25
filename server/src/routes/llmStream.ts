import type { Response } from 'express';
import { streamProviderText, type ProviderAbortSignal } from '../services/providerText';

export function beginSseResponse(res: Response): void {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();
}

export function sendSseEvent(res: Response, event: string, data: unknown): void {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

export interface RunSseTextOptions {
  provider: string;
  model: string;
  systemPrompt: string;
  userMessage: string;
  maxTokens?: number;
  errorFallback?: string;
  onText?: (text: string, accumulated: string) => void;
  onComplete?: (accumulated: string, abortSignal: ProviderAbortSignal) => Promise<void> | void;
}

/** Run a normalized provider stream and wrap its lifecycle in the shared SSE protocol. */
export async function runSseTextGeneration(res: Response, options: RunSseTextOptions): Promise<void> {
  beginSseResponse(res);
  const abortSignal: ProviderAbortSignal = { aborted: false };
  res.on('close', () => { abortSignal.aborted = true; });

  let accumulated = '';
  try {
    await streamProviderText({
      ...options,
      abortSignal,
      onText: (text) => {
        accumulated += text;
        if (!abortSignal.aborted) {
          sendSseEvent(res, 'text_delta', { text });
          options.onText?.(text, accumulated);
        }
      },
    });

    if (!abortSignal.aborted) {
      await options.onComplete?.(accumulated, abortSignal);
      sendSseEvent(res, 'done', {});
    }
  } catch (err: unknown) {
    if (!abortSignal.aborted) {
      const message = err instanceof Error ? err.message : options.errorFallback ?? 'Generation error';
      sendSseEvent(res, 'error', { message });
    }
  } finally {
    if (!abortSignal.aborted) res.end();
  }
}
