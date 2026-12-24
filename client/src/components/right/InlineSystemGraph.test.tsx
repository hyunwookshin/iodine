// @vitest-environment happy-dom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRef, type ComponentProps } from 'react';
import type { IogramSummary, SystemGraph } from '../../api/files';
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
    const { container } = render(<SystemView ref={ref} {...systemViewProps()} graph={graph} />);
    await waitFor(() => expect(container.querySelector('svg')).toBeTruthy());
    act(() => { ref.current?.lookupByPath('/project/server/src/app.ts'); });
    expect(container.querySelector('svg g')?.getAttribute('transform')).toContain('scale(1.2)');
  });

  it('seeds generation with the open files and saves the result as a new iogram', async () => {
    const sse = [
      `event: graph_scope\ndata: ${JSON.stringify({ tier: 'open', seedCount: 1, anchor: 'server/src/app.ts', fileCount: 42 })}\n\n`,
      `event: text_delta\ndata: ${JSON.stringify({ text: JSON.stringify({ title: 'Server app', nodes: [{ id: 'api', name: 'Focused API', x: 10, y: 10 }], edges: [], focus: { anchor: 'spoofed', fileCount: 1 } }) })}\n\n`,
      'event: done\ndata: {}\n\n',
    ].join('');
    const fetchMock = vi.fn(async () => new Response(sse, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const onCreate = vi.fn(async () => undefined);
    const context = { openFiles: [{ path: '/project/server/src/app.ts', active: true }] };
    render(<SystemView {...systemViewProps()} getContextInput={async () => context} onCreate={onCreate} />);

    fireEvent.click(screen.getByRole('button', { name: 'Generate' }));
    await waitFor(() => expect(onCreate).toHaveBeenCalled());

    const body = JSON.parse((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
    expect(body.openFiles).toEqual(context.openFiles);
    // The server's scope wins over a focus field the model wrote itself; the title moves to the record.
    const [created, title] = onCreate.mock.calls[0] as unknown as [SystemGraph, string];
    expect(created.focus).toEqual({ anchor: 'server/src/app.ts', fileCount: 42 });
    expect('title' in created).toBe(false);
    expect(title).toBe('Server app');
    expect(screen.getByTestId('graph-focus-notice').textContent).toContain('42 nearby files');
    vi.unstubAllGlobals();
  });
});

describe('Iogram menu', () => {
  const iograms: IogramSummary[] = [
    { id: 'newest', title: 'Client UI', createdAt: 3, updatedAt: 3, nodeCount: 4 },
    { id: 'older', title: 'Subagents', createdAt: 2, updatedAt: 2, nodeCount: 1 },
  ];

  it('lists iograms with the suggestion first when no file is open, and picks or deletes them', () => {
    const onSelect = vi.fn();
    const onDelete = vi.fn();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    render(<SystemView {...systemViewProps()} selected={null} iograms={iograms} contextTier="commits"
      suggestion={{ id: 'older', covers: true }} onSelect={onSelect} onDelete={onDelete} />);

    const menu = screen.getByTestId('iogram-menu');
    expect(menu.textContent).toContain('No file is open. Suggested from your last 5 commits.');
    const rows = menu.querySelectorAll('[data-testid^="iogram-row-"]');
    expect([...rows].map(row => row.getAttribute('data-testid'))).toEqual(['iogram-row-older', 'iogram-row-newest']);
    expect(rows[0].classList.contains('iogram-row-suggested')).toBe(true);
    expect(rows[0].getAttribute('data-suggested')).toBe('true');
    expect(rows[1].classList.contains('iogram-row-suggested')).toBe(false);
    expect(rows[0].querySelector('.iogram-row-title')?.textContent).toBe('Subagents');
    expect(rows[0].querySelector('.iogram-row-suggested-badge')?.textContent).toBe('Suggested');
    expect(rows[0].querySelector('.iogram-row-meta')?.textContent).toContain('1 component');

    fireEvent.click(screen.getByText('Subagents'));
    expect(onSelect).toHaveBeenCalledWith('older');
    fireEvent.click(screen.getByRole('button', { name: 'Delete Client UI' }));
    expect(onDelete).toHaveBeenCalledWith('newest');
    vi.restoreAllMocks();
  });

  it('offers to generate when open files have no matching iogram', () => {
    render(<SystemView {...systemViewProps()} selected={null} iograms={iograms} contextTier="open" suggestion={{ id: 'older', covers: false }} />);
    expect(screen.getByTestId('iogram-menu').textContent).toContain('None of your iograms covers the files you have open.');
    expect(screen.getByRole('button', { name: 'Generate for open files' })).toBeTruthy();
    expect(screen.queryByText('Suggested')).toBeNull();
  });

  it('offers the Git button even with no file open, and generates from it', async () => {
    const sse = `event: text_delta\ndata: ${JSON.stringify({ text: JSON.stringify({ nodes: [{ id: 'x', name: 'X' }], edges: [] }) })}\n\nevent: done\ndata: {}\n\n`;
    const fetchMock = vi.fn(async () => new Response(sse, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const getContextInput = vi.fn(async () => ({ openFiles: [] }));
    const onCreate = vi.fn(async () => undefined);
    const { rerender } = render(<SystemView {...systemViewProps()} selected={null} iograms={iograms} contextTier="commits"
      suggestion={null} gitSource="lastCommit" getContextInput={getContextInput} onCreate={onCreate} />);

    expect(screen.queryByRole('button', { name: 'Generate for open files' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Generate for last commit' }));
    await waitFor(() => expect(onCreate).toHaveBeenCalled());
    const body = JSON.parse((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
    expect(body).toEqual({ model: 'test', provider: PROVIDERS[0].id, gitSource: 'lastCommit' });
    expect(getContextInput).not.toHaveBeenCalled();

    // Hides the Git CTA cleanly when no usable files / non-git workspace (gitSource === null).
    rerender(<SystemView {...systemViewProps()} selected={null} iograms={[]} contextTier={null} suggestion={null} gitSource={null} />);
    const emptyMenu = screen.getByTestId('iogram-menu');
    expect(within(emptyMenu).queryByRole('button', { name: /Generate for (changes|last commit)/ })).toBeNull();
    expect(within(emptyMenu).queryByRole('button', { name: 'Generate' })).toBeNull();
    expect(emptyMenu.textContent).toContain('No iograms yet. Open a file and Generate to build one.');
    vi.unstubAllGlobals();
  });

  it('refreshes the menu when Git generation receives a 409 conflict', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ error: 'Git changes have shifted. Check the iogram menu and try again.' }), { status: 409 }));
    vi.stubGlobal('fetch', fetchMock);
    const onShowMenu = vi.fn();
    render(<SystemView {...systemViewProps()} selected={null} iograms={iograms} contextTier="open"
      suggestion={null} gitSource="changes" onShowMenu={onShowMenu} />);

    fireEvent.click(screen.getByRole('button', { name: 'Generate for changes' }));
    await waitFor(() => expect(onShowMenu).toHaveBeenCalledOnce());
    expect(screen.getByText('Git changes have shifted. Check the iogram menu and try again.')).toBeTruthy();
    vi.unstubAllGlobals();
  });

  it('keeps the open-files action next to the Git one, and disables both while analyzing', async () => {
    let finish!: (response: Response) => void;
    const fetchMock = vi.fn(() => new Promise<Response>(resolve => { finish = resolve; }));
    vi.stubGlobal('fetch', fetchMock);
    const context = { openFiles: [{ path: '/project/src/a.ts', active: true }] };
    render(<SystemView {...systemViewProps()} selected={null} iograms={iograms} contextTier="open"
      suggestion={{ id: 'older', covers: false }} gitSource="changes" getContextInput={async () => context} />);

    fireEvent.click(screen.getByRole('button', { name: 'Generate for open files' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const body = JSON.parse((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
    expect(body.openFiles).toEqual(context.openFiles);
    expect(body.gitSource).toBeUndefined();

    // The toolbar's Generate and the menu's open-files action both show the analyzing state.
    const analyzing = screen.getAllByRole('button', { name: '… Analyzing' }) as HTMLButtonElement[];
    expect(analyzing).toHaveLength(2);
    expect(analyzing.every(button => button.disabled)).toBe(true);
    expect((screen.getByRole('button', { name: 'Generate for changes' }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => { finish(new Response('event: done\ndata: {}\n\n', { status: 200 })); });
    await waitFor(() => expect((screen.getByRole('button', { name: 'Generate for changes' }) as HTMLButtonElement).disabled).toBe(false));
    vi.unstubAllGlobals();
  });

  it('shows the selected iogram with a way back to the menu', () => {
    const onShowMenu = vi.fn();
    render(<SystemView {...systemViewProps()} graph={graph} iograms={iograms} selected={iograms[1]} onShowMenu={onShowMenu} />);
    expect(screen.queryByTestId('iogram-menu')).toBeNull();
    expect(screen.getByText('Subagents')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Iograms \(2\)/ }));
    expect(onShowMenu).toHaveBeenCalled();
  });
});

function systemViewProps(): ComponentProps<typeof SystemView> {
  return {
    workspacePath: '/project',
    provider: PROVIDERS[0],
    model: 'test',
    graph: { nodes: [], edges: [] },
    graphKey: 1,
    graphLoaded: true,
    saving: false,
    saveError: null,
    onGraphChange: vi.fn(),
    onSave: async () => undefined,
    iograms: [],
    selected: { id: 'shown', title: 'Shown', createdAt: 1, updatedAt: 1, nodeCount: 1 },
    suggestion: null,
    contextTier: 'open',
    getContextInput: async () => ({ openFiles: [] }),
    onCreate: async () => undefined,
    onSelect: vi.fn(),
    onShowMenu: vi.fn(),
    onDelete: vi.fn(),
  };
}
