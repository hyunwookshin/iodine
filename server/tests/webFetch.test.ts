import { EventEmitter } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type http from 'http';
import type https from 'https';
import { PassThrough } from 'stream';
import { describe, expect, it, vi } from 'vitest';
import { TOOL_SCHEMAS } from '../src/services/fileTools';
import { executeAgentTool } from '../src/services/agentTools';
import { planningTool } from '../src/services/planning';
import { parseConversationRecord } from '../src/services/conversationStore';
import { RUNTIME_CAPABILITIES, computeAllowedSubagentTools } from '../src/services/subagents/types';
import {
  executeWebFetch,
  extractWebContent,
  isPublicIp,
  resolveAndValidateHost,
  resolveWebFetchApproval,
  validatePublicHttpsUrl,
  type HttpsRequestFn,
  type LookupFn,
} from '../src/services/webFetch';

function makeSseRes() {
  const events: Array<{ event: string; data: Record<string, unknown> }> = [];
  const res = {
    write: vi.fn((chunk: string) => {
      const [e, d] = chunk.trim().split('\n');
      events.push({ event: e.replace('event: ', ''), data: JSON.parse(d.replace('data: ', '')) });
      return true;
    }),
  } as any;
  return { res, events };
}

function makeMockRequestFn(
  responses: Array<{
    statusCode: number;
    headers?: Record<string, string>;
    body?: string | Buffer;
    delayMs?: number;
  }>,
): { requestFn: HttpsRequestFn; calls: https.RequestOptions[] } {
  const calls: https.RequestOptions[] = [];
  let idx = 0;

  const requestFn: HttpsRequestFn = (options, callback) => {
    calls.push(options);
    const spec = responses[idx++] ?? { statusCode: 200, headers: { 'content-type': 'text/plain' }, body: 'ok' };
    const req = new EventEmitter() as http.ClientRequest & { destroyed: boolean };
    req.destroyed = false;
    (req as { destroy: () => http.ClientRequest }).destroy = () => {
      req.destroyed = true;
      return req;
    };
    (req as { end: () => http.ClientRequest }).end = () => {
      const emitResponse = () => {
        if (req.destroyed) return;
        const stream = new PassThrough() as unknown as http.IncomingMessage;
        stream.statusCode = spec.statusCode;
        stream.headers = spec.headers ?? {};
        callback(stream);
        if (spec.body !== undefined) {
          stream.push(spec.body);
        }
        stream.push(null);
      };
      if (spec.delayMs) {
        setTimeout(emitResponse, spec.delayMs);
      } else {
        queueMicrotask(emitResponse);
      }
      return req;
    };
    return req;
  };

  return { requestFn, calls };
}

const publicLookup: LookupFn = async () => [{ address: '93.184.216.34', family: 4 }];

describe('web_fetch URL & IP SSRF safeguards', () => {
  it('accepts valid public HTTPS URLs and rejects non-HTTPS, credentials, and local hosts', () => {
    expect(validatePublicHttpsUrl('https://docs.example.com/guide?v=1#top').ok).toBe(true);
    expect(validatePublicHttpsUrl('http://example.com').ok).toBe(false);
    expect(validatePublicHttpsUrl('file:///etc/passwd').ok).toBe(false);
    expect(validatePublicHttpsUrl('https://user:secret@example.com/').ok).toBe(false);
    expect(validatePublicHttpsUrl('https://token@example.com/').ok).toBe(false);
    expect(validatePublicHttpsUrl('https://localhost/admin').ok).toBe(false);
    expect(validatePublicHttpsUrl('https://app.local/').ok).toBe(false);
    expect(validatePublicHttpsUrl('https://metadata.internal/').ok).toBe(false);
    expect(validatePublicHttpsUrl('https://127.0.0.1/').ok).toBe(false);
    expect(validatePublicHttpsUrl('https://169.254.169.254/latest/meta-data/').ok).toBe(false);
    expect(validatePublicHttpsUrl('https://[::1]/').ok).toBe(false);
  });

  it('validates public unicast IPs and rejects private/loopback/link-local/mapped addresses', () => {
    expect(isPublicIp('93.184.216.34')).toBe(true);
    expect(isPublicIp('2606:2800:220:1:248:1893:25c8:1946')).toBe(true);

    for (const bad of [
      '127.0.0.1',
      '10.0.0.5',
      '172.16.0.1',
      '192.168.1.10',
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
      '::1',
      'fc00::1',
      'fe80::1',
      'fe80::1%en0',
      '::ffff:127.0.0.1',
      '::ffff:169.254.169.254',
    ]) {
      expect(isPublicIp(bad)).toBe(false);
    }
  });

  it('blocks DNS responses containing any non-public IP address', async () => {
    const mixedLookup: LookupFn = async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '10.0.0.2', family: 4 },
    ];
    await expect(resolveAndValidateHost('rebind.example.com', mixedLookup)).rejects.toThrow(/non-public/i);
  });
});

describe('web_fetch approval, IP pinning, redirects, and limits', () => {
  it('requests one-time approval with the full URL before any DNS/network call and stops when rejected', async () => {
    const lookupFn = vi.fn(publicLookup);
    const { requestFn, calls } = makeMockRequestFn([]);
    const { res, events } = makeSseRes();

    const fullUrl = 'https://docs.example.com/api/v2?tab=auth#headers';
    const fetchPromise = executeWebFetch({ url: fullUrl }, res, { aborted: false }, 'tc-1', {
      lookupFn,
      requestFn,
    });

    // Approval prompt emitted immediately with full URL; zero DNS/HTTP calls made yet
    expect(events).toHaveLength(1);
    expect(events[0].event).toBe('web_approval');
    expect(events[0].data.url).toBe(fullUrl);
    expect(lookupFn).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);

    // Reject approval
    expect(resolveWebFetchApproval(events[0].data.id as string, false)).toBe(true);
    const result = await fetchPromise;
    expect(result.error).toBe(true);
    expect(result.preview).toMatch(/rejected/i);
    expect(lookupFn).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  it('pins TCP lookup to validated IP, omits credentials, extracts HTML to Markdown, labels untrusted data, and emits clickable source', async () => {
    const { requestFn, calls } = makeMockRequestFn([
      {
        statusCode: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: `<!doctype html><html><head><title>Iodine Docs</title><script>alert(1)</script></head><body><nav>Nav noise</nav><main><h1>Overview</h1><p>Install via <code>npm install iodine</code>.</p><pre><code>npm run dev</code></pre></main></body></html>`,
      },
    ]);
    const { res, events } = makeSseRes();

    const result = await executeWebFetch(
      { url: 'https://docs.example.com/guide' },
      res,
      { aborted: false },
      'tc-html',
      {
        lookupFn: publicLookup,
        requestFn,
        requestApproval: async () => true,
      },
    );

    expect(result.error).toBe(false);
    expect(calls).toHaveLength(1);
    expect(calls[0].rejectUnauthorized).toBe(true);
    expect(calls[0].servername).toBe('docs.example.com');
    const headers = calls[0].headers as Record<string, string>;
    expect(headers.Authorization).toBeUndefined();
    expect(headers.Cookie).toBeUndefined();

    // Verify custom lookup pins strictly to the pre-validated IP
    const pinnedLookup = calls[0].lookup as (h: string, o: unknown, cb: (e: null, addr: unknown, fam?: number) => void) => void;
    let pinnedAddr: unknown;
    pinnedLookup('evil-rebind.example.com', { all: true }, (_e, addr) => { pinnedAddr = addr; });
    expect(pinnedAddr).toEqual([{ address: '93.184.216.34', family: 4 }]);

    // HTML converted to Markdown, script removed, untrusted external data label present
    expect(result.content).toContain('[UNTRUSTED EXTERNAL DATA — Fetched from https://docs.example.com/guide]');
    expect(result.content).toContain('<untrusted_external_content source="https://docs.example.com/guide">');
    expect(result.content).toContain('Title: Iodine Docs');
    expect(result.content).toContain('# Overview');
    expect(result.content).toContain('`npm install iodine`');
    expect(result.content).not.toContain('alert(1)');

    // Clickable source event emitted
    const sourceEvent = events.find(e => e.event === 'web_source');
    expect(sourceEvent?.data).toEqual({ url: 'https://docs.example.com/guide', toolCallId: 'tc-html' });
  });

  it('requires fresh approval on redirect and emits final URL as web_source', async () => {
    const approvedUrls: string[] = [];
    const { requestFn } = makeMockRequestFn([
      { statusCode: 302, headers: { location: 'https://raw.githubusercontent.com/org/repo/main/README.md' } },
      { statusCode: 200, headers: { 'content-type': 'text/markdown; charset=utf-8' }, body: '# Repo README\n\nPlain markdown preserved.\n' },
    ]);
    const { res, events } = makeSseRes();

    const result = await executeWebFetch(
      { url: 'https://example.com/readme' },
      res,
      { aborted: false },
      'tc-redir',
      {
        lookupFn: publicLookup,
        requestFn,
        requestApproval: async url => {
          approvedUrls.push(url);
          return true;
        },
      },
    );

    expect(result.error).toBe(false);
    expect(approvedUrls).toEqual([
      'https://example.com/readme',
      'https://raw.githubusercontent.com/org/repo/main/README.md',
    ]);
    expect(result.content).toContain('# Repo README\n\nPlain markdown preserved.');
    expect(events.find(e => e.event === 'web_source')?.data).toEqual({
      url: 'https://raw.githubusercontent.com/org/repo/main/README.md',
      toolCallId: 'tc-redir',
    });
  });

  it('blocks redirect to non-public/non-HTTPS targets and enforces redirect, size, and timeout limits', async () => {
    // Redirect downgrade to HTTP blocked BEFORE asking approval for redirect target
    const approvalUrls: string[] = [];
    const { requestFn: reqHttpRedir } = makeMockRequestFn([
      { statusCode: 301, headers: { location: 'http://example.com/insecure' } },
    ]);
    const { res } = makeSseRes();
    const rDowngrade = await executeWebFetch({ url: 'https://example.com/start' }, res, { aborted: false }, 't1', {
      lookupFn: publicLookup,
      requestFn: reqHttpRedir,
      requestApproval: async url => { approvalUrls.push(url); return true; },
    });
    expect(rDowngrade.error).toBe(true);
    expect(approvalUrls).toEqual(['https://example.com/start']);

    // Redirect limit enforced
    const { requestFn: reqLoop } = makeMockRequestFn([
      { statusCode: 302, headers: { location: 'https://example.com/hop2' } },
      { statusCode: 302, headers: { location: 'https://example.com/hop3' } },
    ]);
    const rLimit = await executeWebFetch({ url: 'https://example.com/hop1' }, res, { aborted: false }, 't2', {
      lookupFn: publicLookup,
      requestFn: reqLoop,
      requestApproval: async () => true,
      maxRedirects: 1,
    });
    expect(rLimit.error).toBe(true);
    expect(rLimit.content).toMatch(/Too many redirects/i);

    // Size limit enforced
    const { requestFn: reqBig } = makeMockRequestFn([
      { statusCode: 200, headers: { 'content-type': 'text/plain' }, body: 'x'.repeat(200) },
    ]);
    const rSize = await executeWebFetch({ url: 'https://example.com/big' }, res, { aborted: false }, 't3', {
      lookupFn: publicLookup,
      requestFn: reqBig,
      requestApproval: async () => true,
      maxBytes: 64,
    });
    expect(rSize.error).toBe(true);
    expect(rSize.content).toMatch(/maximum allowed size/i);

    // Timeout enforced
    const { requestFn: reqSlow } = makeMockRequestFn([
      { statusCode: 200, headers: { 'content-type': 'text/plain' }, body: 'slow', delayMs: 200 },
    ]);
    const rTimeout = await executeWebFetch({ url: 'https://example.com/slow' }, res, { aborted: false }, 't4', {
      lookupFn: publicLookup,
      requestFn: reqSlow,
      requestApproval: async () => true,
      timeoutMs: 30,
    });
    expect(rTimeout.error).toBe(true);
    expect(rTimeout.content).toMatch(/timed out/i);
  });

  it('extracts GitHub README article HTML to Markdown and preserves plain text verbatim', () => {
    const githubHtml = `<html><head><title>repo/README</title></head><body><header>Header</header><article class="markdown-body"><h1>My Lib</h1><p>Fast &amp; safe.</p></article><footer>Footer</footer></body></html>`;
    const htmlExtracted = extractWebContent(githubHtml, 'text/html');
    expect(htmlExtracted.title).toBe('repo/README');
    expect(htmlExtracted.text).toContain('# My Lib');
    expect(htmlExtracted.text).toContain('Fast & safe.');
    expect(htmlExtracted.text).not.toContain('Header');
    expect(htmlExtracted.text).not.toContain('Footer');

    const plainExtracted = extractWebContent('line 1\r\n  indented <raw>\r\n', 'text/plain');
    expect(plainExtracted.kind).toBe('text');
    expect(plainExtracted.text).toBe('line 1\n  indented <raw>\n');
  });
});

describe('web_fetch permissions & conversation persistence', () => {
  it('allows web_fetch during planning mode and blocks it for subagents', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'iodine-plan-webfetch-'));
    try {
      expect(planningTool(tmpRoot, 'enter_planning_mode', {})?.error).toBe(false);
      // Returning undefined from planningTool means the tool is permitted to execute
      expect(planningTool(tmpRoot, 'web_fetch', { url: 'https://example.com' })).toBeUndefined();
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }

    const childTools = computeAllowedSubagentTools(Object.keys(TOOL_SCHEMAS), RUNTIME_CAPABILITIES.local, 1, 2);
    expect(childTools).not.toContain('web_fetch');

    const { res } = makeSseRes();
    const blocked = await executeAgentTool(
      'web_fetch',
      { url: 'https://example.com' },
      res,
      { aborted: false },
      'c-sub',
      true,
      { isSubagent: true },
    );
    expect(blocked.error).toBe(true);
    expect(blocked.content).toMatch(/disabled in subagents/i);
  });

  it('serializes and parses web-approval and web-source blocks in conversationStore', () => {
    const rec = parseConversationRecord({
      id: 'chat-web-1',
      timestamp: Date.now(),
      history: [{ role: 'user', content: 'check docs' }],
      uiMessages: [
        {
          id: 'a1',
          role: 'assistant',
          isStreaming: false,
          timestamp: 1,
          blocks: [
            { type: 'web-approval', id: 'wa-1', url: 'https://example.com/docs', status: 'approved' },
            { type: 'web-source', url: 'https://example.com/docs', toolCallId: 'tc-1' },
            { type: 'text', content: 'Summary of docs.' },
          ],
        },
      ],
    });
    expect(rec).not.toBeNull();
    expect((rec!.uiMessages[0] as { blocks: unknown[] }).blocks).toHaveLength(3);
  });
});

