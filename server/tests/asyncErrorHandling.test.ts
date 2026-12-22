import express from 'express';
import { describe, expect, it, vi } from 'vitest';
import { errorHandler, wrapRouterAsync } from '../src/app';

function invokeExpressApp(
  app: express.Express,
  method: string,
  url: string,
): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve) => {
    const req = {
      method,
      url,
      headers: {},
      body: {},
    } as unknown as express.Request;

    let statusCode = 200;
    let body: unknown;
    const res = {
      headersSent: false,
      writableEnded: false,
      status(code: number) { statusCode = code; return this; },
      json(payload: unknown) {
        body = payload;
        this.headersSent = true;
        this.writableEnded = true;
        resolve({ status: statusCode, body });
        return this;
      },
      end() {
        this.headersSent = true;
        this.writableEnded = true;
        resolve({ status: statusCode, body });
        return this;
      },
      setHeader() { return this; },
      getHeader() { return undefined; },
    } as unknown as express.Response;

    app(req, res, () => {
      resolve({ status: 404, body: null });
    });
  });
}

describe('wrapRouterAsync + errorHandler', () => {
  it('catches rejected promises from async route handlers instead of crashing with unhandledRejection', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const router = express.Router();
      router.get('/boom', async () => {
        await Promise.resolve();
        throw new Error('async failure');
      });

      const app = express();
      app.use('/api', wrapRouterAsync(router));
      app.use(errorHandler);

      const res = await invokeExpressApp(app, 'GET', '/api/boom');
      // Give the microtask queue a tick to ensure no unhandledRejection fires.
      await new Promise(r => setTimeout(r, 10));

      expect(res.status).toBe(500);
      expect(res.body).toEqual({ error: 'async failure' });
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
      consoleSpy.mockRestore();
    }
  });

  it('returns 400 on malformed JSON SyntaxError', () => {
    const syntaxErr = Object.assign(new SyntaxError('Unexpected token'), { status: 400 });
    const status = vi.fn().mockReturnThis();
    const json = vi.fn().mockReturnThis();
    const res = { headersSent: false, status, json } as unknown as express.Response;

    errorHandler(syntaxErr, {} as express.Request, res, vi.fn());

    expect(status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith({ error: 'Invalid JSON request body' });
  });
});

