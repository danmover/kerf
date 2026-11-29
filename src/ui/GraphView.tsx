// The design's dependency graph: parameters flow into layout values, parts
// and requirements. Hover a node to see what it drives and what drives it.

import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useDesign } from "../core/engine";
import { useProgressive } from "./useProgressive";
import { revealSpan, select } from "../app/view";
import type { DepNode, Model } from "../core/model";
import "../styles/syntax.css";

// theme tokens, set as styles: SVG colour attributes do not take var()
const KIND_COLOR: Record<DepNode["kind"], string> = {
  param: "var(--syn-number)",
  given: "var(--syn-op)",
  let: "var(--info)",
  fn: "var(--info)",
  feature: "var(--violet)",
  interface: "var(--cyan)",
  sketch: "var(--syn-constant)",
  component: "var(--violet)",
  part: "var(--accent)",
  frame: "var(--accent)",
  require: "var(--pass)",
  analysis: "var(--graph-analysis)",
};
const W = 168;
const H = 30;
const GX = 74;
const GY = 12;
/** past the panel's edge, nodes this near still count as in sight as it opens (a row or column half showing) */
const NEAR = 60;
/** how long the veil takes to lift (the CSS transition on .graph-veil); the lit copies stay on until it has */
const VEIL_MS = 250;
/** of the lit edges, those touching the hovered node flow (a dash moving along them), this many at most; the rest of
 * its family's edges stay still. Each flowing edge is restyled and painted again every frame on the main thread: a
 * parameter on the robot dog lights 429 edges, and all of them flowing took about 9 ms of every frame in the cloud
 * (now about 4) */
const FLOWING = 24;

interface Laid {
  node: DepNode;
  x: number;
  y: number;
}

function layout(m: Model) {
  const parents = new Map<string, string[]>();
  const ids = new Set(m.graph.nodes.map((n) => n.id));
  const edges = m.graph.edges.filter((e) => ids.has(e.from) && ids.has(e.to));
  for (const e of edges) parents.set(e.to, [...(parents.get(e.to) ?? []), e.from]);
  const depth = new Map<string, number>();
  const visiting = new Set<string>();
  const d = (id: string): number => {
    if (depth.has(id)) return depth.get(id)!;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    const ps = parents.get(id) ?? [];
    const v = ps.length ? Math.max(...ps.map(d)) + 1 : 0;
    visiting.delete(id);
    depth.set(id, v);
    return v;
  };
  for (const n of m.graph.nodes) d(n.id);
  // requirements and analyses always in the last column
  const maxD = Math.max(0, ...[...depth.values()]);
  for (const n of m.graph.nodes) if (n.kind === "require" || n.kind === "analysis") depth.set(n.id, maxD + 1);
  const cols = new Map<number, DepNode[]>();
  for (const n of m.graph.nodes) cols.set(depth.get(n.id)!, [...(cols.get(depth.get(n.id)!) ?? []), n]);
  const order: DepNode["kind"][] = ["given", "param", "interface", "let", "fn", "feature", "sketch", "component", "part", "frame", "require", "analysis"];
  const laid = new Map<string, Laid>();
  let maxRows = 0;
  for (const [c, list] of [...cols.entries()].sort((a, b) => a[0] - b[0])) {
    list.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || a.label.localeCompare(b.label));
    list.forEach((n, i) => laid.set(n.id, { node: n, x: 16 + c * (W + GX), y: 16 + i * (H + GY) }));
    maxRows = Math.max(maxRows, list.length);
  }
  const width = 32 + (Math.max(...cols.keys(), 0) + 1) * (W + GX) - GX;
  const height = 32 + maxRows * (H + GY);
  return { laid, edges, width, height, parents };
}

const edgePath = (a: Laid, b: Laid) => {
  const x1 = a.x + W;
  const y1 = a.y + H / 2;
  const x2 = b.x;
  const y2 = b.y + H / 2;
  const mx = (x1 + x2) / 2;
  return `M${x1} ${y1} C${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`;
};

/** Hovering a node: the graph stays as it is drawn and one veil the colour of the panel fades over it (one layer on
 * the compositor), with copies of the hovered node, what it drives and what drives it, drawn on top. Dimming each
 * node instead re-rendered and restyled every one and put each on a layer of its own while it faded, which on the
 * robot dog (115 nodes) took the main thread about 230 ms per hover in the cloud. */
export function GraphView() {
  const model = useDesign((s) => s.model);
  // hot: the node under the pointer; lit: the node whose copies show (kept while the veil lifts)
  const [hot, setHot] = useState<string | null>(null);
  const [lit, setLit] = useState<string | null>(null);
  const timer = useRef(0);
  const onHot = useCallback((id: string | null) => {
    window.clearTimeout(timer.current);
    setHot(id);
    if (id) setLit(id);
    else timer.current = window.setTimeout(() => setLit(null), VEIL_MS + 20);
  }, []);
  const g = useMemo(() => (model ? layout(model) : null), [model]);
  // the nodes in sight as the panel opens are drawn with it (and come in, in a sweep from the top left); the rest,
  // out of sight, follow a batch at a time when the page is idle, so a design with hundreds of nodes opens as fast as
  // a small one. What is in sight is read from the panel once, before its first paint.
  const wrap = useRef<HTMLDivElement>(null);
  const [sight, setSight] = useState<{ w: number; h: number } | null>(null);
  useLayoutEffect(() => {
    if (!sight && wrap.current) setSight({ w: wrap.current.clientWidth || 1600, h: wrap.current.clientHeight || 600 });
  });
  const order = useMemo(() => {
    if (!g || !sight) return null;
    const inSight = (l: Laid) => l.x < sight.w + NEAR && l.y < sight.h + NEAR;
    const all = [...g.laid.values()];
    const first = all.filter(inSight);
    return { list: [...first, ...all.filter((l) => !inSight(l))], first: first.length };
  }, [g, sight]);
  const limit = useProgressive(order?.list.length ?? 0, Math.max(order?.first ?? 0, 24), 80);
  const statusOf = useMemo(() => {
    const by = new Map((model?.requirements ?? []).map((r) => [`require:${r.label}`, r.status]));
    return (node: DepNode) => {
      if (node.kind !== "require") return null;
      const s = by.get(node.id);
      return s === undefined ? null : s === "pass" ? "var(--pass)" : s === "fail" ? "var(--fail)" : "var(--accent)";
    };
  }, [model]);
  // the graph as drawn: the same elements every render, so a hover reconciles none of it
  const base = useMemo(() => {
    if (!g || !order) return null;
    const drawn = order.list.length > limit ? order.list.slice(0, limit) : order.list;
    const ids = drawn.length < order.list.length ? new Set(drawn.map((l) => l.node.id)) : null;
    return (
      <svg width={g.width} height={g.height} style={{ display: "block" }}>
        <defs>
          <marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse">
            <path d="M0 0 10 5 0 10z" style={{ fill: "var(--line-3)" }} />
          </marker>
        </defs>
        {g.edges.map((e, i) => {
          const a = g.laid.get(e.from);
          const b = g.laid.get(e.to);
          return a && b && (!ids || ids.has(e.from) || ids.has(e.to)) ? <path key={i} d={edgePath(a, b)} className="graph-edge" markerEnd="url(#arrow)" /> : null;
        })}
        {drawn.map(({ node, x, y }, i) => (
          <GraphNode key={node.id} node={node} x={x} y={y} status={statusOf(node)} onHot={onHot} enter={i < order.first} />
        ))}
      </svg>
    );
  }, [g, order, limit, statusOf, onHot]);
  const related = useMemo(() => {
    const hot = lit;
    if (!g || !hot) return null;
    const up = new Set<string>([hot]);
    const down = new Set<string>([hot]);
    const children = new Map<string, string[]>();
    for (const e of g.edges) children.set(e.from, [...(children.get(e.from) ?? []), e.to]);
    const walk = (start: string, next: Map<string, string[]>, acc: Set<string>) => {
      const st = [start];
      while (st.length) {
        const c = st.pop()!;
        for (const n of next.get(c) ?? []) if (!acc.has(n)) (acc.add(n), st.push(n));
      }
    };
    walk(hot, g.parents, up);
    walk(hot, children, down);
    return new Set([...up, ...down]);
  }, [g, lit]);

  if (!model || !g) return null;
  if (!model.graph.nodes.length)
    return (
      <div className="empty-state" style={{ margin: 16 }}>
        The graph appears once the design defines parameters, parts or requirements.
      </div>
    );

  return (
    <div className="graph-wrap" ref={wrap}>
      <div className="graph-stage" style={{ width: g.width, height: g.height }}>
        {base}
        <div className={`graph-veil ${hot ? "on" : ""}`} />
        {related && lit && (
          <svg className="graph-lit" width={g.width} height={g.height} aria-hidden>
            {(() => {
              let flowing = 0;
              return g.edges.map((e, i) => {
                if (!related.has(e.from) || !related.has(e.to)) return null;
                const a = g.laid.get(e.from);
                const b = g.laid.get(e.to);
                const flow = (e.from === lit || e.to === lit) && flowing++ < FLOWING;
                return a && b ? <path key={i} d={edgePath(a, b)} className={`graph-edge hot${flow ? " flow" : ""}`} markerEnd="url(#arrow)" /> : null;
              });
            })()}
            {[...related].map((id) => {
              const l = g.laid.get(id);
              return l ? (
                <g key={id} className={`graph-node ${id === lit ? "hot" : ""}`}>
                  <NodeBody node={l.node} x={l.x} y={l.y} status={statusOf(l.node)} hot={id === lit} />
                </g>
              ) : null;
            })}
          </svg>
        )}
      </div>
    </div>
  );
}

/** A node clicked: its line in the code shows, and a part's solids are picked. */
function openNode(n: DepNode) {
  const model = useDesign.getState().model;
  if (!model) return;
  const name = n.kind === "require" ? null : n.kind === "analysis" ? n.label : n.id;
  const block = model.blocks.find((b) => b.name === name);
  const req = model.requirements.find((r) => `require:${r.label}` === n.id);
  const span = block?.span ?? req?.span;
  if (span) revealSpan(span);
  if (n.kind === "part" || n.kind === "component") select(model.parts.filter((p) => p.name === n.id).map((p) => p.id));
}

/** One node: comes in with the panel when it is in sight as it opens (CSS, a sweep from the corner). It never
 * changes on a hover: the veil and the lit copies above it do. */
const GraphNode = memo(function GraphNode({ node, x, y, status, onHot, enter }: { node: DepNode; x: number; y: number; status: string | null; onHot: (id: string | null) => void; enter: boolean }) {
  return (
    <g
      className={`graph-node ${enter ? "enter" : ""}`}
      style={enter ? { animationDelay: `${Math.min(((x - 16) / (W + GX)) * 0.05 + ((y - 16) / (H + GY)) * 0.02, 0.4).toFixed(3)}s` } : undefined}
      onMouseEnter={() => onHot(node.id)}
      onMouseLeave={() => onHot(null)}
      onClick={() => openNode(node)}
    >
      <NodeBody node={node} x={x} y={y} status={status} hot={false} />
    </g>
  );
});

function NodeBody({ node, x, y, status, hot }: { node: DepNode; x: number; y: number; status: string | null; hot: boolean }) {
  const color = KIND_COLOR[node.kind];
  return (
    <>
      <rect x={x} y={y} width={W} height={H} rx={7} style={{ fill: "var(--graph-card)", stroke: hot ? color : "var(--line-2)" }} />
      <rect x={x} y={y + 7} width={3} height={H - 14} rx={1.5} style={{ fill: status ?? color }} />
      <text x={x + 12} y={y + 12.5} style={{ fill: "var(--text-3)" }} fontSize={8.5} fontFamily="IBM Plex Mono" letterSpacing="0.08em">
        {node.kind.toUpperCase()}
      </text>
      <text x={x + 12} y={y + 24} style={{ fill: "var(--text)" }} fontSize={11} fontFamily="IBM Plex Mono">
        {truncate(node.kind === "require" || node.kind === "analysis" ? node.label : node.id, 22)}
      </text>
    </>
  );
}

const truncate = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
