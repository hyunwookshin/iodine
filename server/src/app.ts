import path from 'path';
import express, { type ErrorRequestHandler, type RequestHandler, type Router } from 'express';
import cors from 'cors';
import filesRouter from './routes/files';
import deleteRouter from './routes/delete';
import createRouter from './routes/create';
import agentRouter from './routes/agent';
import terminalCommandsRouter from './routes/terminalCommands';
import webFetchRouter from './routes/webFetch';
import aiSummaryRouter from './routes/aiSummary';
import buildConfigRouter from './routes/buildConfig';
import projectRouter from './routes/project';
import proactiveRouter from './routes/proactive';
import conversationsRouter from './routes/conversations';
import ttsRouter from './routes/tts';
import sttRouter from './routes/stt';
import meetingRouter from './routes/meeting';
import antigravityRouter from './routes/antigravity';
import claudeCodeRouter from './routes/claudeCode';
import subagentQuotaRouter from './routes/subagentQuota';

/**
 * Express 4 does not catch rejected promises returned by async route handlers.
 * Wrap every non-error handler registered on a Router so unhandled rejections
 * always forward to Express's error middleware instead of crashing the process.
 */
export function wrapRouterAsync(router: Router): Router {
  const stack = (router as unknown as { stack?: Array<{ handle?: Function; route?: { stack?: Array<{ handle?: Function }> } }> }).stack;
  if (!Array.isArray(stack)) return router;

  const wrapHandler = (fn: Function): Function => {
    // Preserve 4-arg error handlers and avoid double-wrapping.
    if (fn.length === 4 || (fn as { __asyncWrapped?: boolean }).__asyncWrapped) return fn;
    const wrapped: RequestHandler = (req, res, next) => {
      try {
        const result = (fn as RequestHandler)(req, res, next) as unknown;
        if (result && typeof (result as Promise<unknown>).catch === 'function') {
          (result as Promise<unknown>).catch(next);
        }
      } catch (err) {
        next(err);
      }
    };
    (wrapped as { __asyncWrapped?: boolean }).__asyncWrapped = true;
    return wrapped;
  };

  for (const layer of stack) {
    if (layer.route && Array.isArray(layer.route.stack)) {
      for (const routeLayer of layer.route.stack) {
        if (typeof routeLayer.handle === 'function') {
          routeLayer.handle = wrapHandler(routeLayer.handle);
        }
      }
    } else if (typeof layer.handle === 'function') {
      // Nested router
      if ('stack' in layer.handle && Array.isArray((layer.handle as { stack?: unknown }).stack)) {
        wrapRouterAsync(layer.handle as unknown as Router);
      } else {
        layer.handle = wrapHandler(layer.handle);
      }
    }
  }
  return router;
}

export const errorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
  const isMalformedJson = err instanceof SyntaxError && 'status' in err && (err as { status?: number }).status === 400;
  if (res.headersSent) {
    if (!res.writableEnded) res.end();
    return;
  }
  if (isMalformedJson) {
    res.status(400).json({ error: 'Invalid JSON request body' });
    return;
  }
  console.error('[Server Error]', err);
  const message = err instanceof Error ? err.message : 'Internal server error';
  res.status(500).json({ error: message });
};

export function createApp() {
  const app = express();

  app.use(cors({ origin: ['http://localhost:5173', 'http://127.0.0.1:5173'] }));
  // Generous because chat history carries base64 attachments and is resent every turn.
  app.use(express.json({ limit: '50mb' }));

  app.use('/api', wrapRouterAsync(filesRouter));
  app.use('/api', wrapRouterAsync(deleteRouter));
  app.use('/api', wrapRouterAsync(createRouter));
  app.use('/api', wrapRouterAsync(agentRouter));
  app.use('/api', wrapRouterAsync(terminalCommandsRouter));
  app.use('/api', wrapRouterAsync(webFetchRouter));
  app.use('/api', wrapRouterAsync(aiSummaryRouter));
  app.use('/api', wrapRouterAsync(buildConfigRouter));
  app.use('/api/project', wrapRouterAsync(projectRouter));
  app.use('/api', wrapRouterAsync(proactiveRouter));
  app.use('/api', wrapRouterAsync(conversationsRouter));
  app.use('/api', wrapRouterAsync(ttsRouter));
  app.use('/api', wrapRouterAsync(sttRouter));
  app.use('/api', wrapRouterAsync(meetingRouter));
  app.use('/api', wrapRouterAsync(antigravityRouter));
  app.use('/api', wrapRouterAsync(claudeCodeRouter));
  app.use('/api', wrapRouterAsync(subagentQuotaRouter));

  // In production (npm install -g iodine), serve the pre-built Vite client.
  // __dirname is server/dist/, so ../../client/dist resolves to the package root's client/dist.
  if (process.env.NODE_ENV === 'production') {
    const clientDist = path.join(__dirname, '..', '..', 'client', 'dist');
    app.use(express.static(clientDist));
    app.get('*', (_req, res) => res.sendFile(path.join(clientDist, 'index.html')));
  }

  app.use(errorHandler);

  return app;
}
