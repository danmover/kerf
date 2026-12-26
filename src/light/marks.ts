// What a mark drawn on the model means: which part it is on, where on it, what it could be asking for, and the words
// that tell Claude the same. A ring picks out what is in it, an arrow pulls or points, a line across a part is a new
// edge, and a scribble takes something away. The view is looked through an Eye, so this can be tried without one.

import type { CheckItem } from "../core/checks";
import type { DirectAsk } from "../core/directEdits";
import type { EvalPart, Model } from "../core/model";
import type { QuickCommand } from "../core/quickCommands";
import type { SpotRef } from "../app/spot";
import { selectorFor, type Pick as ShapePick } from "../app/picks";
import type { ViewportApi } from "../app/viewportApi";
import type { MeshData } from "../kernel/build";
import { applyXforms, applyXformsToDir, inverseXforms, vadd, vdot, vlen, vnorm, vscale, vsub, type V3 } from "../kernel/recipe";
import { fmtNum } from "../lang/values";
import { PLANES, toLocal } from "../sketch/planes";
import { bendOf, edgesOfMesh, faceFact, type FaceFact } from "../ui/viewport/edgeFacts";
import { countThings, inWords, pickedName, thingOf, type PartLine } from "./parts";
import { boundsOf, classify, dist, insideOf, neatRing, resample, smooth, thin, wander, type Bounds, type P2 } from "./strokes";

/** How a mark looks at the model: what is under a point on the page, and where points of a part show on it. */
export type Eye = Pick<ViewportApi, "hitAt" | "sight" | "onPage">;
type Hit = NonNullable<ReturnType<Eye["hitAt"]>>;

export interface MarkContext {
  model: Pick<Model, "parts">;
  lines: PartLine[];
  meshOf: (p: EvalPart) => MeshData | undefined;
  /** what the checks have to say, worst first */
  findings: readonly CheckItem[];
}

export type MarkKind = "circle" | "arrow" | "edge" | "scribble";

/** The planes a new edge can be cut along: a sketch goes on one of them. */
export type CutPlane = "XY" | "XZ" | "YZ";

/** Something a mark offers to do, at once and without Claude (all but "claude"). */
export type Act =
  | { k: "command"; command: QuickCommand; ids: string[]; spot?: boolean }
  | { k: "faces"; ask: DirectAsk; picks: ShapePick[] }
  | { k: "round"; r: number; picks: ShapePick[] }
  /** cut the part back to a line: the new edge, then the corners of what goes behind it (in the sketch plane's own mm) */
  | { k: "trim"; block: string; plane: CutPlane; edge: P2[]; back: P2[] }
  | { k: "claude"; text: string };
export interface Offer {
  label: string;
  act: Act;
}

export interface Mark {
  kind: MarkKind;
  /** the solid it is pinned to, and every solid it is about */
  partId: string;
  ids: string[];
  name: string;
  /** as drawn and made neat, point for point, in that solid's own frame */
  raw: V3[];
  neat: V3[];
  spot: SpotRef;
  /** for Claude: what was drawn, and exactly where */
  says: string;
  /** what the checks found there */
  finding: CheckItem | null;
  offers: Offer[];
  /** a scribble over one thing takes it away without another click */
  now: Act | null;
}

/** points in a mark's line */
const N = 73;
/** how near the edge of a part still counts as on its edge, px */
const RIM = 9;
const f1 = (n: number) => fmtNum(Math.abs(n) < 0.05 ? 0 : n, 1);
const v3 = (v: V3) => `(${v.map(f1).join(", ")})`;
/** a pull of the hand as a size someone would choose: halves when it is short, whole mm otherwise */
const nice = (mm: number) => (Math.abs(mm) < 10 ? Math.round(mm * 2) / 2 : Math.round(mm));

const WORDS: [string, string][] = [
  ["to the right", "to the left"],
  ["back", "forward"],
  ["up", "down"],
];

/** Where sights through page points meet a plane of a part, in the part's own frame. */
function onPlane(eye: Eye, partId: string, pts: readonly P2[], at: V3, normal: V3): V3[] | null {
  const out: V3[] = [];
  for (const [x, y] of pts) {
    const s = eye.sight(x, y, partId);
    if (!s) return null;
    const along = vdot(s.dir, normal);
    if (Math.abs(along) < 1e-4) return null;
    const t = vdot(vsub(at, s.from), normal) / along;
    if (t < 0) return null;
    out.push(vadd(s.from, vscale(s.dir, t)));
  }
  return out;
}

/** Where a box round these solids shows on the page. */
function pageBox(eye: Eye, parts: readonly EvalPart[], meshOf: MarkContext["meshOf"]): Bounds | null {
  const pts: P2[] = [];
  for (const p of parts) {
    const b = boxOf(meshOf(p));
    if (!b) continue;
    const corners = Array.from({ length: 8 }, (_, i): V3 => [b[i & 1][0], b[(i >> 1) & 1][1], b[(i >> 2) & 1][2]]);
    for (const q of eye.onPage(corners, p.id)) if (q) pts.push(q);
  }
  return pts.length ? boundsOf(pts) : null;
}

const boxes = new WeakMap<MeshData, [V3, V3]>();
function boxOf(d: MeshData | undefined): [V3, V3] | null {
  if (!d?.positions.length) return null;
  let b = boxes.get(d);
  if (!b) {
    b = [
      [Infinity, Infinity, Infinity],
      [-Infinity, -Infinity, -Infinity],
    ];
    for (let i = 0; i < d.positions.length; i++) {
      b[0][i % 3] = Math.min(b[0][i % 3], d.positions[i]);
      b[1][i % 3] = Math.max(b[1][i % 3], d.positions[i]);
    }
    boxes.set(d, b);
  }
  return b;
}

const shareOf = (inner: Bounds, outer: Bounds) => {
  const w = Math.min(inner.x1, outer.x1) - Math.max(inner.x0, outer.x0);
  const h = Math.min(inner.y1, outer.y1) - Math.max(inner.y0, outer.y0);
  return w <= 0 || h <= 0 ? 0 : (w * h) / Math.max(1, inner.w * inner.h);
};

interface Found {
  /** solids of the thing */
  parts: EvalPart[];
  hits: { at: P2; hit: Hit }[];
  box: Bounds | null;
}

/** What is under some points on the page, by the thing each belongs to. */
function under(pts: readonly P2[], eye: Eye, c: MarkContext): Found[] {
  const out = new Map<string, Found>();
  for (const at of pts) {
    const hit = eye.hitAt(at[0], at[1]);
    if (!hit) continue;
    const thing = thingOf(hit.id);
    let t = out.get(thing);
    if (!t) out.set(thing, (t = { parts: c.model.parts.filter((p) => !p.hidden && thingOf(p.id) === thing), hits: [], box: null }));
    t.hits.push({ at, hit });
  }
  for (const t of out.values()) t.box = pageBox(eye, t.parts, c.meshOf);
  return [...out.values()].filter((t) => t.parts.length).sort((a, b) => b.hits.length - a.hits.length);
}

const grid = (b: Bounds, n: number, keep: (p: P2) => boolean = () => true): P2[] => Array.from({ length: n * n }, (_, i): P2 => [b.x0 + (b.w * ((i % n) + 0.5)) / n, b.y0 + (b.h * (Math.floor(i / n) + 0.5)) / n]).filter(keep);
const grown = (b: Bounds, by: number): Bounds => boundsOf([
  [b.x0 - by, b.y0 - by],
  [b.x1 + by, b.y1 + by],
]);

const nearest = (hits: Found["hits"], to: P2) => hits.reduce((a, b) => (dist(b.at, to) < dist(a.at, to) ? b : a));
const partOf = (c: MarkContext, id: string) => c.model.parts.find((p) => p.id === id)!;
/** made in this design, by itself: its shape can be changed here */
const editable = (p: EvalPart) => (p.kind === "part" || !!p.imported) && !p.locked && !p.frame && !p.insert && !p.sheet;

const spotOf = (hit: Hit, name: string): SpotRef => ({ partId: hit.id, label: name, local: hit.local, point: hit.point, normal: hit.normal, localNormal: hit.localNormal });

/** The mark's line pinned to a part: on the face it was drawn on, or facing the person when that is seen edge on. */
function pinned(raw: readonly P2[], neat: readonly P2[], hit: Hit, flat: boolean, eye: Eye, part: EvalPart): Pick2 | null {
  const mid = boundsOf(raw);
  const look = eye.sight(mid.cx, mid.cy, part.id)?.dir;
  if (!look) return null;
  const face = !flat && Math.abs(vdot(look, hit.localNormal)) > 0.34;
  for (const normal of face ? [hit.localNormal, vscale(look, -1)] : [vscale(look, -1)]) {
    const a = onPlane(eye, part.id, resample(raw, N), hit.local, normal);
    const b = onPlane(eye, part.id, resample(neat, N), hit.local, normal);
    if (a && b) return { raw: a, neat: b };
  }
  return null;
}
interface Pick2 {
  raw: V3[];
  neat: V3[];
}

const facePick = (partId: string, data: MeshData, face: FaceFact): ShapePick => ({ partId, kind: "face", id: face.id, at: [face.inside.x, face.inside.y, face.inside.z], range: [face.start, face.count], data });
const facesOf = (d: MeshData): FaceFact[] => Array.from({ length: Math.floor((d.faceGroups?.length ?? 0) / 3) }, (_, i) => faceFact(d, i)).filter((x): x is FaceFact => !!x);

/** A face's corners on the page (a big one by some of them). */
function faceOnPage(eye: Eye, partId: string, d: MeshData, face: FaceFact): P2[] {
  const step = 3 * Math.max(1, Math.ceil(face.count / 3 / 60));
  const pts: V3[] = [];
  for (let i = face.start; i < face.start + face.count; i += step) for (let k = 0; k < 3; k++) pts.push([0, 1, 2].map((a) => d.positions[d.indices[i + k] * 3 + a]) as V3);
  return eye.onPage(pts, partId).filter((p): p is P2 => !!p);
}

/** Faces drawn over completely, when they are a part of the shape and not all of it: a hole, a boss, a slot. */
function facesInside(eye: Eye, part: EvalPart, d: MeshData, b: Bounds): FaceFact[] {
  const all = facesOf(d);
  const inside = all.filter((x) => {
    const on = faceOnPage(eye, part.id, d, x);
    return on.length > 0 && on.every(([px, py]) => px >= b.x0 && px <= b.x1 && py >= b.y0 && py <= b.y1);
  });
  return inside.length <= all.length * 0.6 ? inside : [];
}

/** Edges in a ring that can be seen and could be rounded. */
function edgesInside(eye: Eye, part: EvalPart, d: MeshData, ring: readonly P2[]): ShapePick[] {
  const out: ShapePick[] = [];
  for (const e of edgesOfMesh(d)) {
    if (e.length < 0.5) continue;
    const mid: V3 = [e.mid.x, e.mid.y, e.mid.z];
    const [m] = eye.onPage([mid], part.id);
    if (!m || !insideOf(ring, m)) continue;
    const bend = bendOf(d, e).bend;
    if (bend === "smooth" || bend === "open") continue;
    // (an edge round the back is not what was circled)
    const seen = [
      [0, 0],
      [3, 0],
      [-3, 0],
      [0, 3],
      [0, -3],
    ].some(([x, y]) => {
      const h = eye.hitAt(m[0] + x, m[1] + y);
      return h?.id === part.id && vlen(vsub(h.local, mid)) < Math.max(1.5, e.length * 0.2);
    });
    if (seen) out.push({ partId: part.id, kind: "edge", id: e.id, at: mid, range: [e.first, e.count], data: d });
  }
  return out;
}

const worst = (c: MarkContext, ids: readonly string[]) => {
  const on = new Set(ids);
  return c.findings.find((f) => (f.status === "fail" || f.status === "warn") && f.parts?.some((p) => on.has(p))) ?? null;
};
const fixOffer = (c: MarkContext, f: CheckItem | null): Offer[] => (f ? [{ label: "Fix this", act: { k: "claude", text: `Fix this: ${inWords(c.model.parts)(f.title)}. ${f.detail}` } }] : []);

/** The spot in both frames, the way Claude reads one. */
const whereIs = (part: EvalPart, at: V3) => `${v3(at)} mm in the part's own frame, ${v3(applyXforms(at, part.xf))} mm in the assembly`;

// ---------------------------------------------------------------------------
// The four marks

function ringMark(raw: P2[], eye: Eye, c: MarkContext): Mark | null {
  const b = boundsOf(raw);
  const found = under([...grid(b, 7, (p) => insideOf(raw, p)), [b.cx, b.cy]], eye, c);
  if (!found.length) return null;
  const hits = found.reduce((n, t) => n + t.hits.length, 0);
  const wide = grown(b, b.diag * 0.07);
  // things the ring goes right round are what it means, unless they are a small matter on what it is really on
  const whole = found.filter((t) => t.box && shareOf(t.box, wide) > 0.98);
  const held = whole.reduce((n, t) => n + t.hits.length, 0);
  const area = Math.max(0, ...whole.map((t) => (t.box!.w * t.box!.h) / (b.w * b.h)));
  const round = whole.length > 0 && (held > hits * 0.25 || area > 0.12);
  const about = round ? whole : [found[0]];
  const parts = about.flatMap((t) => t.parts);
  const ids = parts.map((p) => p.id);
  const name = pickedName(c.lines, ids, c.model.parts);
  const { hit } = nearest(about.flatMap((t) => t.hits), [b.cx, b.cy]);
  const part = partOf(c, hit.id);
  const pin = pinned(raw, neatRing(raw, N - 1), hit, round, eye, part);
  if (!pin) return null;
  const finding = worst(c, ids);
  const offers = fixOffer(c, finding);
  const base = { kind: "circle" as const, partId: part.id, ids, name, ...pin, spot: spotOf(hit, name), finding, now: null };
  if (round) {
    const what = countThings(ids) > 1 ? `these: ${[...new Set(parts.map((p) => `${p.label} (\`${p.id}\`)`))].slice(0, 12).join(", ")}` : `${name} (\`${thingOf(part.id)}\`), the whole of it`;
    return { ...base, says: `a circle round ${what}.`, offers };
  }
  // a ring on a part: its size there, and what of the part's shape is in it
  const d = c.meshOf(part);
  const across = Math.max(...pin.neat.map((p) => vlen(vsub(p, pin.neat[0]))));
  let says = `a circle on ${part.label} (\`${part.id}\`), about ${f1(across)} mm across, round ${whereIs(part, hit.local)}, on a face looking ${v3(hit.normal)}.`;
  if (d && editable(part)) {
    const edges = edgesInside(eye, part, d, raw);
    const faces = facesInside(eye, part, d, b);
    if (faces.length) says += ` The faces inside it: ${selectorFor(faces.slice(0, 6).map((x) => facePick(part.id, d, x)))}.`;
    if (edges.length) says += ` The edges it goes round: ${selectorFor(edges.slice(0, 8))}.`;
    const flat = faces.length ? undefined : facesOf(d).find((x) => x.flat && x.normal.dot({ x: hit.localNormal[0], y: hit.localNormal[1], z: hit.localNormal[2] } as FaceFact["normal"]) > 0.999);
    if (faces.length && faces.some((x) => !x.flat)) offers.push({ label: "Fill it in", act: { k: "faces", ask: { k: "delete_faces" }, picks: faces.map((x) => facePick(part.id, d, x)) } });
    else if (edges.length && edges.length <= 8) offers.push({ label: edges.length === 1 ? "Round this edge" : `Round these ${edges.length} edges`, act: { k: "round", r: roundFor(d), picks: edges } });
    else if (flat && !edges.length && across > 1.5) {
      const size = Math.max(1, nice(across));
      offers.push({ label: `Put a ${fmtNum(size)} mm hole here`, act: { k: "command", command: { k: "hole", d: size, through: true, target: part.name }, ids: [part.id], spot: true } });
    }
  }
  return { ...base, says, offers };
}

/** A rounding that suits a part: 2 mm, less where the part is thin. */
function roundFor(d: MeshData): number {
  const b = boxOf(d)!;
  const least = Math.min(b[1][0] - b[0][0], b[1][1] - b[0][1], b[1][2] - b[0][2]);
  return Math.max(0.3, Math.min(2, Math.round(least * 0.2 * 2) / 2 || 0.3));
}

/** What a point on the page is to a thing: on it, on its edge, or off it. */
function placeOf(p: P2, eye: Eye, on: (id: string) => boolean): "on" | "rim" | "off" {
  const at = Array.from({ length: 8 }, (_, i): P2 => [p[0] + RIM * Math.cos((i * Math.PI) / 4), p[1] + RIM * Math.sin((i * Math.PI) / 4)]);
  const n = at.filter(([x, y]) => {
    const h = eye.hitAt(x, y);
    return !!h && on(h.id);
  }).length;
  return n === 0 ? "off" : n === 8 ? "on" : "rim";
}

function lineMark(raw: P2[], eye: Eye, c: MarkContext): Mark | null {
  const line = smooth(resample(raw, 40), 6);
  const found = under(line, eye, c);
  if (!found.length) {
    // (a short arrow off the very edge of a part passes over nothing)
    const near = under(Array.from({ length: 8 }, (_, i): P2 => [line[0][0] + RIM * Math.cos((i * Math.PI) / 4), line[0][1] + RIM * Math.sin((i * Math.PI) / 4)]), eye, c);
    return near.length ? pullMark(raw, line, near[0].hits[0].hit, eye, c) : null;
  }
  const t = found[0];
  const on = (id: string) => t.parts.some((p) => p.id === id);
  const start = placeOf(line[0], eye, on);
  const tip = placeOf(line[line.length - 1], eye, on);
  const over = t.hits.length / line.length;
  // from one side of a part to the other is a new edge for it; from rim to rim round the outside, too
  const across = start !== "on" && tip !== "on" && over > (start === "off" && tip === "off" ? 0.25 : 0.5);
  if (across || (start === "rim" && tip === "rim")) return edgeMark(raw, line, t, eye, c, across);
  const first = eye.hitAt(...line[0]) ?? (start === "rim" ? t.hits[0].hit : null);
  if (first) return pullMark(raw, line, first, eye, c);
  // from beside the model on to it: pointing at something
  const last = [...found].flatMap((x) => x.hits).sort((a, b) => dist(a.at, line[line.length - 1]) - dist(b.at, line[line.length - 1]))[0].hit;
  const thing = c.model.parts.filter((p) => !p.hidden && thingOf(p.id) === thingOf(last.id));
  const part = partOf(c, last.id);
  const pin = pinned(raw, line, last, true, eye, part);
  if (!pin) return null;
  const ids = thing.map((p) => p.id);
  const name = pickedName(c.lines, ids, c.model.parts);
  const finding = worst(c, ids);
  return { kind: "arrow", partId: part.id, ids, name, ...pin, spot: spotOf(last, name), says: `an arrow pointing at ${part.label} (\`${part.id}\`), at ${whereIs(part, last.local)}.`, finding, offers: fixOffer(c, finding), now: null };
}

/** An arrow that starts on a part pulls it: a face of it out or in, or the whole of it along. */
function pullMark(raw: P2[], line: P2[], from: Hit, eye: Eye, c: MarkContext): Mark | null {
  const part = partOf(c, from.id);
  const thing = c.model.parts.filter((p) => !p.hidden && thingOf(p.id) === thingOf(part.id));
  const ids = thing.map((p) => p.id);
  const name = pickedName(c.lines, ids, c.model.parts);
  const pin = pinned(raw, line, from, false, eye, part);
  if (!pin) return null;
  const a = line[0];
  const pull: P2 = [line[line.length - 1][0] - a[0], line[line.length - 1][1] - a[1]];
  const offers: Offer[] = [];
  const told: string[] = [];
  /** px a mm along a direction of the part's own shows as, at a point */
  const pxPerMm = (at: V3, dir: V3): P2 | null => {
    const [p, q] = eye.onPage([at, vadd(at, vscale(dir, 10))], part.id);
    return p && q ? [(q[0] - p[0]) / 10, (q[1] - p[1]) / 10] : null;
  };
  const full = Math.max(...([[1, 0, 0], [0, 1, 0], [0, 0, 1]] as V3[]).map((k) => Math.hypot(...(pxPerMm(from.local, k) ?? [0, 0]))));
  /** how far along a direction the arrow goes, and how nearly it goes that way */
  const along = (at: V3, dir: V3): { mm: number; fit: number } | null => {
    const s = pxPerMm(at, dir);
    if (!s) return null;
    const len = Math.hypot(...s);
    // (a direction seen nearly end on says nothing of how far)
    if (len < full * 0.25) return null;
    const dot = pull[0] * s[0] + pull[1] * s[1];
    return { mm: dot / len ** 2, fit: dot / (Math.hypot(...pull) * len || 1e-9) };
  };

  const d = c.meshOf(part);
  if (d && editable(part)) {
    let best: { face: FaceFact; mm: number; score: number } | null = null;
    for (const face of facesOf(d)) {
      if (!face.flat) continue;
      const n: V3 = [face.normal.x, face.normal.y, face.normal.z];
      const to = along(from.local, n);
      if (!to || Math.abs(to.fit) < 0.93) continue;
      const gap = Math.min(...segmentsNear(faceOnPage(eye, part.id, d, face), a));
      if (gap > 26) continue;
      const score = gap + (1 - Math.abs(to.fit)) * 200;
      if (!best || score < best.score) best = { face, mm: nice(to.mm), score };
    }
    if (best && best.mm) {
      const n: V3 = [best.face.normal.x, best.face.normal.y, best.face.normal.z];
      const span = extent(d, n);
      const outer = Math.abs(span[1] - vdot([best.face.inside.x, best.face.inside.y, best.face.inside.z], n)) < 0.05;
      const len = span[1] - span[0];
      const up = Math.abs(applyXformsToDir(n, part.xf)[2]) > 0.9;
      const picks = [facePick(part.id, d, best.face)];
      if (len + best.mm > 0.5 || !outer) {
        const by = fmtNum(Math.abs(best.mm));
        offers.push({ label: outer ? `Make it ${by} mm ${best.mm > 0 ? (up ? "taller" : "longer") : up ? "lower" : "shorter"}` : `Push that face ${best.mm > 0 ? "out" : "in"} ${by} mm`, act: { k: "faces", ask: { k: "push_pull", by: best.mm }, picks } });
      }
      told.push(`It starts by the face ${selectorFor(picks)} and pulls it ${fmtNum(Math.abs(best.mm))} mm ${best.mm > 0 ? "out" : "in"}.`);
    }
  }
  let move: { by: V3; words: string; fit: number } | null = null;
  for (const k of [0, 1, 2] as const) {
    const axis: V3 = [0, 0, 0];
    axis[k] = 1;
    const local = vsub(inverseXforms(axis, part.xf), inverseXforms([0, 0, 0], part.xf));
    const to = along(from.local, local);
    if (!to || Math.abs(to.fit) < 0.93 || (move && Math.abs(to.fit) <= move.fit)) continue;
    const mm = nice(to.mm);
    if (mm) move = { by: axis.map((v) => v * mm) as V3, words: `${fmtNum(Math.abs(mm))} mm ${WORDS[k][mm > 0 ? 0 : 1]}`, fit: Math.abs(to.fit) };
  }
  if (move) {
    if (countThings(c.model.parts.filter((p) => !p.hidden).map((p) => p.id)) > 1) offers.push({ label: `Move it ${move.words}`, act: { k: "command", command: { k: "move", by: move.by }, ids } });
    told.push(`That is ${move.words} in the assembly.`);
  }
  const says = `an arrow on ${part.label} (\`${part.id}\`), starting at ${whereIs(part, from.local)}. ${told.join(" ") || "It points off at a slant."}`;
  return { kind: "arrow", partId: part.id, ids, name, ...pin, spot: spotOf(from, name), says, finding: null, offers, now: null };
}

/** How far a point is from each of a run of triangles' sides on the page. */
function segmentsNear(tris: readonly P2[], p: P2): number[] {
  const out: number[] = [Infinity];
  for (let i = 0; i + 2 < tris.length; i += 3) {
    const t = [tris[i], tris[i + 1], tris[i + 2]];
    if (insideOf(t, p)) return [0];
    for (const [a, b] of [[t[0], t[1]], [t[1], t[2]], [t[2], t[0]]]) {
      const l2 = (b[0] - a[0]) ** 2 + (b[1] - a[1]) ** 2;
      const k = l2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * (b[0] - a[0]) + (p[1] - a[1]) * (b[1] - a[1])) / l2)) : 0;
      out.push(Math.hypot(a[0] + (b[0] - a[0]) * k - p[0], a[1] + (b[1] - a[1]) * k - p[1]));
    }
  }
  return out;
}

/** How far a part reaches along a direction, from and to. */
function extent(d: MeshData, n: V3): [number, number] {
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = 0; i < d.positions.length; i += 3) {
    const v = d.positions[i] * n[0] + d.positions[i + 1] * n[1] + d.positions[i + 2] * n[2];
    lo = Math.min(lo, v);
    hi = Math.max(hi, v);
  }
  return [lo, hi];
}

/** A line across a part, or from one edge of it to another outside it: the edge the person wants there. */
function edgeMark(raw: P2[], line: P2[], t: Found, eye: Eye, c: MarkContext, cuts: boolean): Mark | null {
  const { hit } = nearest(t.hits, line[line.length >> 1]);
  const part = partOf(c, hit.id);
  const straight = wander(line) < 0.05;
  const neat = straight ? [line[0], line[line.length - 1]] : line;
  const pin = pinned(raw, neat, hit, false, eye, part);
  if (!pin) return null;
  const name = pickedName(c.lines, t.parts.map((p) => p.id), c.model.parts);
  const few = straight ? [pin.neat[0], pin.neat[N - 1]] : thin3(pin.neat);
  const look = vnorm(eye.sight(...neat[neat.length >> 1], part.id)!.dir);
  const says = `a ${straight ? "straight line" : "line"} drawn ${cuts ? "across" : "round the outside of"} ${part.label} (\`${part.id}\`): the new edge they want there. It runs through ${few.map(v3).join(", ")} mm in the part's own frame, drawn looking along ${v3(look)}. ${cuts ? "Trim the part back to it, keeping the bigger side, unless they say otherwise." : "Build the part out to it, unless they say otherwise."}`;
  const trim = cuts ? trimOffer(raw, neat, hit, eye, part, straight, c) : null;
  return { kind: "edge", partId: part.id, ids: t.parts.map((p) => p.id), name, ...pin, spot: spotOf(hit, name), says, finding: null, offers: trim ? [trim] : [], now: null };
}

/** A line in space as few points as show its shape. */
function thin3(p: V3[]): V3[] {
  const u = vnorm(vsub(p[p.length - 1], p[0]));
  const flat = p.map((q): P2 => {
    const s = vdot(vsub(q, p[0]), u);
    return [s, vlen(vsub(vsub(q, p[0]), vscale(u, s)))];
  });
  const kept = new Set(thin(flat, Math.max(0.2, vlen(vsub(p[p.length - 1], p[0])) * 0.01)));
  return p.filter((_, i) => kept.has(flat[i]));
}

/** how finely the part is looked at either side of a cut: cells along each side of the page box */
const CELLS = 40;

/** Cutting the smaller side off along a line, when it was drawn on a face that looks along one of the part's own axes. */
function trimOffer(raw: P2[], neat: P2[], hit: Hit, eye: Eye, part: EvalPart, straight: boolean, c: MarkContext): Offer | null {
  if (!editable(part)) return null;
  const plane = (Object.keys(PLANES) as CutPlane[]).find((k) => Math.abs(vdot(PLANES[k].n, hit.localNormal)) > 0.995);
  const box = pageBox(eye, [part], c.meshOf);
  if (!plane || !box) return null;
  const frame = PLANES[plane];
  const drawn = onPlane(eye, part.id, resample(neat, 24), hit.local, frame.n);
  if (!drawn) return null;
  const line = drawn.map((p) => toLocal(frame, p));
  const [a, z] = [line[0], line[line.length - 1]];
  const len = dist(a, z);
  if (len < 0.5) return null;
  // along the line, and across it
  const u: P2 = [(z[0] - a[0]) / len, (z[1] - a[1]) / len];
  const along = (p: P2): P2 => [(p[0] - a[0]) * u[0] + (p[1] - a[1]) * u[1], (p[1] - a[1]) * u[0] - (p[0] - a[0]) * u[1]];
  const line2 = line.map(along);
  const heightAt = (t: number) => {
    const i = Math.max(1, Math.min(line2.length - 1, Math.round((t / len) * (line2.length - 1))));
    return t <= 0 || t >= len ? 0 : (line2[i - 1][1] + line2[i][1]) / 2;
  };

  // the part as the page shows it, in cells, and the piece of it that touches the line on each side
  const b = grown(boundsOf([...raw, [box.x0, box.y0], [box.x1, box.y1]]), 4);
  const cells = grid(b, CELLS).map((p): P2 | null => {
    if (eye.hitAt(p[0], p[1])?.id !== part.id) return null;
    const on = onPlane(eye, part.id, [p], hit.local, frame.n);
    return on ? along(toLocal(frame, on[0])) : null;
  });
  const sideOf = (q: P2) => (q[1] > heightAt(q[0]) ? 1 : -1);
  const cell = Math.max(b.w, b.h) / CELLS;
  const [m0, m1] = onPlane(eye, part.id, [[b.cx, b.cy], [b.cx + cell, b.cy]], hit.local, frame.n) ?? [];
  if (!m0 || !m1) return null;
  const step = vlen(vsub(m1, m0));
  const piece = (side: 1 | -1): Set<number> => {
    const got = new Set<number>();
    const todo = cells.flatMap((q, i) => (q && sideOf(q) === side && q[0] > 0 && q[0] < len && Math.abs(q[1] - heightAt(q[0])) < step * 2.2 ? [i] : []));
    for (let i = todo.pop(); i !== undefined; i = todo.pop()) {
      const q = cells[i];
      if (got.has(i) || !q || sideOf(q) !== side) continue;
      got.add(i);
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const x = (i % CELLS) + dx;
        const y = Math.floor(i / CELLS) + dy;
        if (x >= 0 && y >= 0 && x < CELLS && y < CELLS) todo.push(y * CELLS + x);
      }
    }
    return got;
  };
  const [up, down] = [piece(1), piece(-1)];
  if (!up.size || !down.size || [...up].some((i) => down.has(i))) return null;
  const side = up.size <= down.size ? 1 : -1;
  const off = side > 0 ? up : down;
  // a box behind the line round what comes off, which must hold nothing that stays
  const t0 = Math.min(0, ...[...off].map((i) => cells[i]![0])) - step * 1.5;
  const t1 = Math.max(len, ...[...off].map((i) => cells[i]![0])) + step * 1.5;
  const deep = Math.max(...[...off].map((i) => cells[i]![1] * side)) + step * 1.5;
  if (cells.some((q, i) => q && !off.has(i) && sideOf(q) === side && q[0] > t0 && q[0] < t1 && q[1] * side > step && q[1] * side < deep)) return null;
  const back = ([t, h]: P2): P2 => [a[0] + u[0] * t - u[1] * h, a[1] + u[1] * t + u[0] * h];
  const edge: P2[] = straight ? [[t0, 0], [t1, 0]] : [[t0, 0], ...thin(line2.slice(1, -1), 0.4), [t1, 0]];
  return { label: "Cut it off there", act: { k: "trim", block: part.name, plane, edge: edge.map(back), back: ([[t1, deep * side], [t0, deep * side]] as P2[]).map(back) } };
}

function scribbleMark(raw: P2[], eye: Eye, c: MarkContext): Mark | null {
  const b = boundsOf(raw);
  const found = under(grid(b, 8), eye, c);
  if (!found.length) return null;
  const wide = grown(b, 8);
  const pinTo = (hit: Hit) => {
    const part = partOf(c, hit.id);
    const pin = pinned(raw, raw, hit, true, eye, part);
    return pin && { part, pin };
  };
  const rubbed = found.filter((t) => t.box && t.hits.length > 1 && shareOf(t.box, wide) > (t === found[0] ? 0.4 : 0.8));
  if (rubbed.length) {
    const ids = rubbed.flatMap((t) => t.parts.map((p) => p.id));
    const name = pickedName(c.lines, ids, c.model.parts);
    const { hit } = nearest(rubbed[0].hits, [b.cx, b.cy]);
    const p = pinTo(hit);
    if (!p) return null;
    const act: Act = { k: "command", command: { k: "delete" }, ids };
    const says = `a scribble over ${rubbed.map((t) => `${t.parts[0].label} (\`${thingOf(t.parts[0].id)}\`)`).join(", ")}: take ${rubbed.length > 1 ? "them" : "it"} away.`;
    // one thing goes at once; several are asked about, since that is a lot to lose to a slip
    return { kind: "scribble", partId: p.part.id, ids, name, ...p.pin, spot: spotOf(hit, name), says, finding: null, offers: rubbed.length > 1 ? [{ label: `Take these ${rubbed.length} parts off`, act }] : [], now: rubbed.length > 1 ? null : act };
  }
  const { hit } = nearest(found[0].hits, [b.cx, b.cy]);
  const p = pinTo(hit);
  if (!p) return null;
  const { part, pin } = p;
  const ids = found[0].parts.map((x) => x.id);
  const name = pickedName(c.lines, ids, c.model.parts);
  const d = c.meshOf(part);
  const faces = d && editable(part) ? facesInside(eye, part, d, wide) : [];
  const picks = faces.map((x) => facePick(part.id, d!, x));
  const base = { kind: "scribble" as const, partId: part.id, ids, name, ...pin, spot: spotOf(hit, name), finding: null };
  if (picks.length) return { ...base, says: `a scribble over some faces of ${part.label} (\`${part.id}\`): ${selectorFor(picks.slice(0, 8))}. Take that feature away and close the part up.`, offers: [], now: { k: "faces", ask: { k: "delete_faces" }, picks } };
  return { ...base, says: `a scribble on ${part.label} (\`${part.id}\`), round ${whereIs(part, hit.local)}: they want what is there gone.`, offers: [], now: null };
}

/** What a stroke on the page means for the model under it; null when there is nothing of the design there. */
export function readMark(raw: P2[], eye: Eye, c: MarkContext): Mark | null {
  const kind = classify(raw);
  if (kind === "dot") return null;
  return kind === "ring" ? ringMark(raw, eye, c) : kind === "scribble" ? scribbleMark(raw, eye, c) : lineMark(raw, eye, c);
}

/** For Claude, with the picture of the marks: what each one is and where. */
export function marksNote(marks: readonly Pick<Mark, "says">[]): string {
  const list = marks.length === 1 ? `It is ${marks[0].says}` : `They are numbered on it. ${marks.map((m, i) => `${i + 1}: ${m.says}`).join(" ")}`;
  return `The user drew ${marks.length === 1 ? "a mark" : `${marks.length} marks`} on the model; the attached picture is what they saw. ${list}`;
}
