import { useEffect, useMemo, useRef, useState } from 'react';
import type { GraphEdge, GraphFileRef, GraphNode, SystemGraph } from '../../api/files';
import { SystemGraphCanvas, type GraphSelection, type SystemGraphCanvasHandle } from './SystemGraphCanvas';

const NODE_W = 132, NODE_H = 54;
// Estimated canvas width — close enough for centering; actual SVG may differ slightly.
const EMBED_W = 330, EMBED_H = 180;

const EMBED_SCALE = 0.85;

function computeInitialView(nodes: SystemGraph['nodes']) {
  if (!nodes.length) return { initialPan: { x: 60, y: 60 }, initialScale: EMBED_SCALE };
  const cx = nodes.reduce((sum, n) => sum + (n.x ?? 0), 0) / nodes.length;
  const cy = nodes.reduce((sum, n) => sum + (n.y ?? 0), 0) / nodes.length;
  return {
    initialScale: EMBED_SCALE,
    initialPan: { x: EMBED_W / 2 - cx * EMBED_SCALE, y: EMBED_H / 2 - cy * EMBED_SCALE },
  };
}

interface InlineSystemGraphProps {
  graph: SystemGraph;
  workspacePath: string | null;
  onOpenIogram: () => void;
  onNavigateToLine?: (filePath: string, line: number, endLine?: number) => void;
  /** Node name currently active in the full System View (from activeSystemNode state). */
  activeSystemNode?: string | null;
  collapsed?: boolean;
  onCollapsedChange?: (collapsed: boolean) => void;
}

export function InlineSystemGraph({
  graph,
  workspacePath,
  onOpenIogram,
  onNavigateToLine,
  activeSystemNode,
  collapsed: controlledCollapsed,
  onCollapsedChange,
}: InlineSystemGraphProps) {
  const [selected, setSelected] = useState<GraphSelection>(null);
  const [internalCollapsed, setInternalCollapsed] = useState(true);
  const canvasRef = useRef<SystemGraphCanvasHandle>(null);

  const isControlled = controlledCollapsed !== undefined;
  const collapsed = isControlled ? controlledCollapsed : internalCollapsed;

  const setCollapsed = (valueOrUpdater: boolean | ((prev: boolean) => boolean)) => {
    const next = typeof valueOrUpdater === 'function' ? valueOrUpdater(collapsed) : valueOrUpdater;
    if (!isControlled) {
      setInternalCollapsed(next);
    }
    onCollapsedChange?.(next);
  };

  // Sync selection + pan whenever the active system node changes externally.
  // Intentionally does NOT auto-expand — the panel stays collapsed unless the
  // user toggles it (the full Iogram tab is available for a larger view).
  useEffect(() => {
    if (!activeSystemNode) return;
    const node = graph.nodes.find(n => n.name === activeSystemNode);
    if (!node) return;
    const sel: GraphSelection = { type: 'node', id: node.id };
    setSelected(sel);
    requestAnimationFrame(() => canvasRef.current?.panToItem(sel));
  }, [activeSystemNode, graph.nodes]);

  // Compute initial pan/scale synchronously from node positions.
  // useMemo so it only recalculates when the node set actually changes.
  const { initialPan, initialScale } = useMemo(() => computeInitialView(graph.nodes), [graph.nodes]);

  if (!graph.nodes.length && !graph.edges.length) return null;
  const item: GraphNode | GraphEdge | null = selected === null ? null : selected.type === 'node'
    ? graph.nodes.find(node => node.id === selected.id) ?? null
    : graph.edges[selected.idx] ?? null;
  const title = selected?.type === 'node' ? (item as GraphNode | null)?.name : item ? `${(item as GraphEdge).source} → ${(item as GraphEdge).target}` : '';
  const files = item?.files ?? [];
  const openFile = (file: GraphFileRef) => {
    if (!onNavigateToLine) return;
    const path = file.path.startsWith('/') ? file.path : `${workspacePath ?? ''}/${file.path}`;
    onNavigateToLine(path, file.line ?? 1, file.endLine);
  };
  return <section aria-label="Iogram architecture graph" style={{ borderTop: '1px solid var(--color-border)', padding: '7px 10px 0', flexShrink: 0 }}>
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: collapsed ? 7 : 5 }}>
      <button type="button" onClick={() => setCollapsed(c => !c)} style={{ display: 'flex', alignItems: 'center', gap: 5, background: 'none', border: 'none', cursor: 'pointer', padding: 0 }}>
        <span style={{ fontSize: 9, color: 'var(--color-text-secondary)', transition: 'transform 150ms', transform: collapsed ? 'rotate(-90deg)' : 'rotate(0deg)', display: 'inline-block' }}>▼</span>
        <span style={{ fontSize: 11, fontWeight: 600, color: 'var(--color-text-primary)' }}>◈ Iogram</span>
      </button>
      <button type="button" onClick={onOpenIogram} style={{ background: 'var(--tone-accent-bg)', color: 'var(--tone-accent-fg)', border: 'none', borderRadius: 'var(--radius-pill)', cursor: 'pointer', fontSize: 10, fontWeight: 600, padding: '3px 9px' }}>Open Iogram</button>
    </div>
    <div style={{ overflow: 'hidden', maxHeight: collapsed ? 0 : 300, transition: 'max-height 200ms ease', paddingBottom: collapsed ? 0 : 7 }}>
      <SystemGraphCanvas ref={canvasRef} graph={graph} selected={selected} onSelectionChange={setSelected} initialPan={initialPan} initialScale={initialScale} style={{ width: '100%', height: 180, display: 'block', border: '1px solid var(--color-border)', borderRadius: 5 }} />
      {item && <div style={{ minHeight: 24, padding: '5px 1px 0', display: 'flex', alignItems: 'center', gap: 6, overflowX: 'auto' }}>
        <span style={{ fontSize: 10, color: 'var(--color-text-secondary)', whiteSpace: 'nowrap' }}>{title}</span>
        {files.map((file, index) => <button key={`${file.path}-${index}`} type="button" onClick={() => openFile(file)} style={{ background: 'var(--tone-neutral-bg)', border: 'none', borderRadius: 'var(--radius-xs)', color: 'var(--tone-neutral-fg)', cursor: 'pointer', fontSize: 10, padding: '2px 6px', whiteSpace: 'nowrap' }}>{file.label ?? file.path.split('/').pop()}</button>)}
        {!files.length && <span style={{ fontSize: 10, color: 'var(--color-text-secondary)' }}>No file references</span>}
      </div>}
    </div>
  </section>;
}
