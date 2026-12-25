import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { createApp } from '../../src/app';

export interface ApiServer {
  baseUrl: string;
  close(): Promise<void>;
  request(method: string, route: string, body?: unknown): Promise<Response>;
}

/** Starts the real app on an ephemeral port; `route` is relative to `/api`. */
export async function startApiServer(): Promise<ApiServer> {
  const server: Server = createApp().listen(0);
  await new Promise<void>(resolve => server.once('listening', resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}/api`;
  return {
    baseUrl,
    close: () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())),
    request: (method, route, body) => fetch(`${baseUrl}${route}`, {
      method,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  };
}
