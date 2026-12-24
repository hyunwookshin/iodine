// @vitest-environment happy-dom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRef } from 'react';
import type { SystemGraph } from '../../api/files';
import { PROVIDERS } from '../../providers';
import { InlineSystemGraph } from './InlineSystemGraph';
import { SystemGraphCanvas } from './SystemGraphCanvas';
import { SystemView, type SystemViewHandle } from './SystemView';

const graph: SystemGraph = {
  nodes: [{ id: 'api', name: 'API', x: 100, y: 100, files: [{ path: 'server/src/app.ts', line: 12, endLine: 18, label: 'app' }] }],
  edges: [],
};

afterEach(cleanup);

describe('InlineSystemGraph', () => {
  it('is hidden when no graph exists and opens Iogram on request', () => {
    const open = vi.fn();
    const { container, rerender } = render(<InlineSystemGraph graph={{ nodes: [], edges: [] }} workspacePath="/project" onOpenIogram={open} />);
    expect(container.innerHTML).toBe('');
    rerender(<InlineSystemGraph graph={graph} workspacePath="/project" onOpenIogram={open} />);
    fireEvent.click(screen.getByRole('button', { name: 'Open Iogram' }));
    expect(open).toHaveBeenCalledOnce();
  });

  it('navigates to a selected item file reference', () => {
    const navigate = vi.fn();
    const { container } = render(<InlineSystemGraph graph={graph} workspacePath="/project" onOpenIogram={vi.fn()} onNavigateToLine={navigate} />);
    const svg = container.querySelector('svg')!;
    fireEvent.mouseDown(container.querySelector('text')!, { clientX: 100, clientY: 100 });
    fireEvent.mouseUp(svg, { clientX: 100, clientY: 100 });
    fireEvent.click(screen.getByRole('button', { name: 'app' }));
    expect(navigate).toHaveBeenCalledWith('/project/server/src/app.ts', 12, 18);
  });

  it('does not mutate graph data in read-only canvas mode', () => {
    const change = vi.fn();
    const { container } = render(<SystemGraphCanvas graph={graph} selected={null} onSelectionChange={vi.fn()} onGraphChange={change} />);
    const svg = container.querySelector('svg')!;
    fireEvent.mouseDown(container.querySelector('text')!, { clientX: 100, clientY: 100 });
    fireEvent.mouseMove(svg, { clientX: 160, clientY: 160 });
    fireEvent.mouseUp(svg, { clientX: 160, clientY: 160 });
    expect(change).not.toHaveBeenCalled();
  });

  it('renders updates from the shared graph owner', () => {
    const { rerender } = render(<InlineSystemGraph graph={graph} workspacePath="/project" onOpenIogram={vi.fn()} />);
    expect(screen.getByText('API')).toBeTruthy();
    rerender(<InlineSystemGraph graph={{ nodes: [{ id: 'worker', name: 'Worker', x: 150, y: 80 }], edges: [] }} workspacePath="/project" onOpenIogram={vi.fn()} />);
    expect(screen.getByText('Worker')).toBeTruthy();
  });

  it('focuses the shared canvas when Iogram reverse lookup finds a file', async () => {
    const ref = createRef<SystemViewHandle>();
    const { container } = render(<SystemView ref={ref} workspacePath="/project" activeFilePath={null} provider={PROVIDERS[0]} model="test"
      graph={graph} graphLoaded saving={false} saveError={null} onGraphChange={vi.fn()} onSave={async () => undefined} />);
    await waitFor(() => expect(container.querySelector('svg')).toBeTruthy());
    act(() => { ref.current?.lookupByPath('/project/server/src/app.ts'); });
    expect(container.querySelector('svg g')?.getAttribute('transform')).toContain('scale(1.2)');
  });

  it('sends the open file and marks a focused graph from the graph_scope event', async () => {
    const sse = [
      `event: graph_scope\ndata: ${JSON.stringify({ anchor: 'server/src/app.ts', fileCount: 42 })}\n\n`,
      `event: text_delta\ndata: ${JSON.stringify({ text: JSON.stringify({ nodes: [{ id: 'api', name: 'Focused API', x: 10, y: 10 }], edges: [], focus: { anchor: 'spoofed', fileCount: 1 } }) })}\n\n`,
      'event: done\ndata: {}\n\n',
    ].join('');
    const fetchMock = vi.fn(async () => new Response(sse, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const change = vi.fn();
    const ref = createRef<SystemViewHandle>();
    render(<SystemView ref={ref} workspacePath="/project" activeFilePath="/project/server/src/app.ts" provider={PROVIDERS[0]} model="test"
      graph={{ nodes: [], edges: [] }} graphLoaded saving={false} saveError={null} onGraphChange={change} onSave={async () => undefined} />);

    fireEvent.click(screen.getByText('Generate'));
    await waitFor(() => expect(screen.getByTestId('graph-focus-notice')).toBeTruthy());

    const body = JSON.parse((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
    expect(body.activeFile).toBe('/project/server/src/app.ts');
    // The server's scope wins over a focus field the model wrote itself.
    expect(change.mock.calls.at(-1)![0].focus).toEqual({ anchor: 'server/src/app.ts', fileCount: 42 });
    expect(screen.getByTestId('graph-focus-notice').textContent).toContain('server/src/app.ts');
    expect(screen.getByTestId('graph-focus-notice').textContent).toContain('42 nearby files');
    vi.unstubAllGlobals();
  });
});
