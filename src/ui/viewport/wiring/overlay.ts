// Draws the design's wiring in the 3D view: every cable from the wire list
// along its routed path, with the wires inside it in their colours, a real
// connector body at each end and the headers and terminals it plugs into.
// Plugs and headers move with their parts; a cable stretches between its two
// ends when the view is exploded. A cable to a moving part runs through drag
// chains and loops (flex.ts) that flex as the machine moves. A picked cable
// stands out and the rest fade. Either covers over the wiring fade so it shows
// (see-through), or every part stays solid and the cables behind them are
// drawn faintly through them (solid), so the whole machine and all its wiring
// show at once. In the model view the cables are simply there, as part of
// the machine, and any can be clicked; in the wiring tab the design can
// ghost back so the harness stands out, cables can be filtered and a whole
// circuit lit, and a cable's plugs can be shown going into their sockets.

import * as THREE from "three";
import type { SceneOverlay, OverlayHit } from "../scene";
import type { V3 } from "../../../kernel/recipe";
import { xformMatrix } from "../../../kernel/recipe";
import type { EvalPart } from "../../../core/model";
import { PLUG_BACK, contactX, leadLength, placeFrame, type Harness, type HarnessWire, type PlugEnd, type Splice } from "../../../machine/harness/harness";
import type { RoutedWire } from "../../../machine/harness/route";
import type { Tie, WiringFindings } from "../../../machine/harness/clash";
import { endAxes, slotPoint, type FlexLink, type PieceEnd, type TravelPlan } from "../../../machine/harness/travel";
import { MeshBuilder, norm } from "./builder";
import { plugBody, socketBody } from "./bodies";
import { FlexDrawing } from "./flex";
import { MergedWiring, type Piece } from "./merged";
import { onRay, prepareRay, treeStale } from "../fastPick";

interface Host {
  partGroup(id: string): THREE.Group | undefined;
  requestRender(): void;
}

/**
 * How the wiring sits with the parts: in the model view as part of the machine; in the wiring view with every part
 * solid and the hidden cables showing through them (solid), with covers over the wiring faded (see), or with the
 * whole design ghosted back so the harness stands out (ghost).
 */
export type WiringMode = "model" | "solid" | "see" | "ghost";

/** What a hit on the wiring is: a cable, the plug at one of its ends, or a drag chain or loop (wire ""). */
export interface WireHit extends OverlayHit {
  wire: string;
  end: 0 | 1 | null;
  link?: string;
}

interface Follow {
  partId: string;
  /** where the design placed the part (its xf, as text) when it was first followed: followed afresh once that changes */
  at: string;
  /** the part's placement when the harness was built */
  base: THREE.Matrix4;
  inv: THREE.Matrix4;
  /** placement now (with explode and motion), relative to base */
  delta: THREE.Matrix4;
  key: string;
}

/** A run of a cable between two plugs, or between a plug and a chain or loop, or between two of those. */
interface Seg {
  cable: THREE.Mesh;
  /** which plug of the cable each end of the run is (null where it leaves a chain or loop, or a splice) */
  plugAt: [0 | 1 | null, 0 | 1 | null];
  base: Float32Array;
  span: Float32Array;
  /** the run's two ends in the assembly, to measure how far each has moved */
  origins: [THREE.Vector3, THREE.Vector3];
  follows: [Follow, Follow];
  key: string;
}

interface WireObj {
  w: HarnessWire;
  segs: Seg[];
  /** plug origins in the assembly */
  origins: [THREE.Vector3, THREE.Vector3];
  plugs: [THREE.Group, THREE.Group];
  plugFollows: [Follow, Follow];
  mats: THREE.MeshStandardMaterial[];
  /** the cable's own material (its wires' colours, or a tint) */
  cableMat: THREE.MeshStandardMaterial;
  /** pin 1 marks on its plugs, shown while it is picked */
  marks: THREE.Object3D[];
  /** how far each plug stands out of its socket, mm along its way in (0: seated) */
  seat: [number, number];
  /** a plug being pushed home: when it started */
  seating: number | null;
  key: string;
  /** what it was built from (see set) */
  from: string;
}

/** A cable waiting its turn to be built (see build): what it is built from, its runs and the parts its plugs follow. */
interface Todo {
  w: HarnessWire;
  from: string;
  runs: { id: string; a: { end: SegEnd; follow: Follow }; b: { end: SegEnd; follow: Follow }; route?: RoutedWire }[];
  plugFollows: [Follow, Follow];
}

interface FlexObj {
  d: FlexDrawing;
  parent: Follow;
  child: Follow;
  /** the two placements it was last drawn between */
  key: string;
}

/** One end of a run: a plug, or where it leaves a chain or loop (its slot point and the way it leaves). */
type SegEnd = { plug: PlugEnd } | { at: V3; dir: V3; across: V3 };

interface SocketObj {
  group: THREE.Group;
  follow: Follow;
}

const DIM = 0.16;
/** how far a plug starts out of its socket when it is shown going in, mm, and how long that takes, ms */
const SEAT_FROM = 16;
const SEAT_MS = 900;
/** made parts in the ghosted look */
const GHOST = 0.09;
const PIN1_COLOR = "#ffcf4a";
/** how strongly a cable hidden behind a solid part shows through it */
const XRAY = 0.42;
/** heat-shrink over a splice, and a black nylon cable tie */
const SLEEVE_COLOR = "#26282c";
const TIE_COLOR = "#1a1a1a";
/** how long the wiring is still before it is drawn together, ms, and how long a frame may spend copying it, ms */
const MERGE_AFTER_MS = 300;
const MERGE_STEP_MS = 2;
/** how far a part's placement moves before its plugs and cables follow (each number of its matrix) */
const FOLLOW_EPS = 5e-4;

export class WiringOverlay implements SceneOverlay {
  readonly object = new THREE.Group();
  readonly replaces = new Set<string>();
  /** parts that fade so the wiring under them shows (see-through look) */
  private fade = new Map<string, number>();
  /** how the wiring sits with the parts */
  private mode: WiringMode = "see";
  /** every made part, faded, for the ghosted look */
  private ghostAll = new Map<string, number>();
  /** the cables drawn (a filter, or the build order so far); null draws them all */
  private shown: Set<string> | null = null;
  /** cables lit together (a traced circuit): the rest fade */
  private lit: Set<string> | null = null;
  /** a colour per cable in place of its wires' own (by kind, by load), or null */
  private tint: ((wire: string) => string | null) | null = null;
  private markMat = new THREE.MeshBasicMaterial({ color: PIN1_COLOR, depthTest: false, transparent: true });
  /** each wiring mesh's copy that draws only where something is in front of it */
  private xrays: { src: THREE.Mesh; copy: THREE.Mesh; wire?: string }[] = [];
  private xrayMat = new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, opacity: XRAY, depthWrite: false, depthFunc: THREE.GreaterDepth, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -4 });
  private wires = new Map<string, WireObj>();
  /** cables built and no longer drawn, kept aside out of the view in case they are drawn again (see set) */
  private spare = new Map<string, WireObj>();
  /** cables still to be built, from `next` on, a few a frame (see build) */
  private todo: Todo[] = [];
  private next = 0;
  /** how long cables may be built in the task that asks for them, and in each frame after it, ms (a cable at least) */
  buildNowMs = 6;
  buildFrameMs = 4;
  /** pieces built since the last frame, to be put where the parts they follow are now (see tick) */
  private unplaced = false;
  private flexes: FlexObj[] = [];
  /** headers and terminals, and cable ties, each on its part */
  private sockets: SocketObj[] = [];
  private ties: SocketObj[] = [];
  /** cable ties still to be made, a part's at a time with the cables (see build) */
  private tieTodo: { id: string; ties: Tie[]; follow: Follow }[] = [];
  /** what the chains and loops, the headers and the ties drawn now were built from (see set) */
  private flexFrom = "";
  private socketFrom = "";
  private tieFrom = "";
  private follows = new Map<string, Follow>();
  private byWire = new Map<string, HarnessWire>();
  private plastic = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.55, metalness: 0 });
  private metal = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.32, metalness: 0.55 });
  /** every cable while the wiring is drawn together (as each cable's own is at rest) */
  private cables = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.42, metalness: 0 });
  /** the wiring drawn together while it is at rest (see merged.ts), and since when nothing of it has moved */
  private merged = new MergedWiring();
  private stillSince = 0;
  /** what moves while the rest is drawn together (cables, plugs, headers, ties), each drawn by itself (see tick) */
  private apart: THREE.Object3D[] = [];
  /** placements followed so far, each a new one (what a follow's key is) */
  private moves = 0;
  private readonly delta = new THREE.Matrix4();
  private picked: string | null = null;
  private hovered: string | null = null;
  private pickedLink: string | null = null;
  private planes: THREE.Plane[] | null = null;
  onPick?: (hit: WireHit | null, additive: boolean) => void;
  onHover?: (hit: WireHit | null) => void;

  /**
   * `mode`: how the wiring sits with the parts from the start. A model view's cables made in the see-through look and
   * set to the model's a moment later faded every cover for that moment: the photoreal picture, which leaves faded
   * parts out, started again twice (the robot dog's 184 screws, as its cables first came in).
   */
  constructor(
    private host: Host,
    mode: WiringMode = "see",
  ) {
    this.mode = mode;
    this.object.name = "wiring";
    // Never moved itself: its pieces' places are worked out again only when they move (tick flags them), not for
    // every piece at every draw.
    this.object.matrixAutoUpdate = false;
    // what each piece is drawn with at rest, kept by the copies made of these for each cable's plugs
    this.plastic.userData.kind = "plastic";
    this.metal.userData.kind = "metal";
  }

  /** how many cables are drawn, or waiting their turn to be built */
  get size() {
    return this.wires.size + this.waiting;
  }

  /** how many cables are waiting their turn to be built */
  get waiting() {
    return this.todo.length - this.next;
  }

  get ghosts(): ReadonlyMap<string, number> {
    return this.mode === "see" ? this.fade : this.mode === "ghost" ? this.ghostAll : NO_GHOSTS;
  }

  /** How the wiring sits with the parts (see WiringMode). Call the scene's overlaysChanged() after. */
  setMode(mode: WiringMode) {
    if (mode === this.mode) return;
    this.mode = mode;
    this.applyLook();
    this.host.requestRender();
  }

  /** Solid: parts stay as they are and hidden cables show through them; otherwise covers over the wiring fade. Call the scene's overlaysChanged() after. */
  setSolid(on: boolean) {
    this.setMode(on ? "solid" : "see");
  }

  /** Draw only these cables (null: all of them). */
  setShown(ids: ReadonlySet<string> | null) {
    if (sameSet(ids, this.shown)) return;
    this.shown = ids ? new Set(ids) : null;
    this.applyLook();
    this.host.requestRender();
  }

  /** Light these cables together, the rest faded (null: none). */
  setLit(ids: ReadonlySet<string> | null) {
    if (sameSet(ids, this.lit)) return;
    this.lit = ids && ids.size ? new Set(ids) : null;
    this.applyLook();
    this.host.requestRender();
  }

  /** Colour each cable by `tint` (a CSS colour, or null to keep its wires' own), or every cable in its own colours. */
  setTint(tint: ((wire: string) => string | null) | null) {
    this.tint = tint;
    for (const o of this.wires.values()) {
      const c = tint?.(o.w.id) ?? null;
      // (its wires' own colours or not is another shader; a colour alone is not)
      if (o.cableMat.vertexColors !== !c) o.cableMat.needsUpdate = true;
      o.cableMat.vertexColors = !c;
      o.cableMat.color.set(c ?? "#ffffff");
    }
    this.applyLook();
    this.host.requestRender();
  }

  /** Show a cable's plugs going into their sockets (both ends), from SEAT_FROM mm out. */
  seatIn(id: string) {
    const o = this.wireNow(id);
    if (!o) return;
    o.seat = [SEAT_FROM, SEAT_FROM];
    o.seating = performance.now();
    o.key = "";
    this.host.requestRender();
  }

  /** The cable's box in the assembly as it is drawn now (plugs included), for the camera to frame it. */
  wireBox(id: string): THREE.Box3 | null {
    const o = this.wireNow(id);
    if (!o) return null;
    const box = new THREE.Box3();
    for (const sg of o.segs) {
      sg.cable.geometry.computeBoundingBox();
      if (sg.cable.geometry.boundingBox) box.union(sg.cable.geometry.boundingBox.clone().applyMatrix4(sg.cable.matrixWorld));
    }
    for (const g of o.plugs) box.expandByObject(g);
    return box.isEmpty() ? null : box;
  }

  /** One end's plug: its box in the assembly, and the way it goes in (for a close-up of it). */
  plugView(id: string, end: 0 | 1): { box: THREE.Box3; out: THREE.Vector3; across: THREE.Vector3; latch: THREE.Vector3 } | null {
    const o = this.wireNow(id);
    if (!o) return null;
    const g = o.plugs[end];
    const box = new THREE.Box3().expandByObject(g);
    const f = o.w.ends[end].frame;
    const d = o.plugFollows[end].delta;
    const at = new THREE.Vector3(...f.o).applyMatrix4(d);
    if (box.isEmpty()) box.setFromCenterAndSize(at, new THREE.Vector3(6, 6, 6));
    // the socket's surroundings too
    box.expandByPoint(at.clone().addScaledVector(new THREE.Vector3(...f.z).transformDirection(d), -4));
    box.expandByScalar(Math.max(4, box.getSize(new THREE.Vector3()).length() * 0.35));
    return { box, out: new THREE.Vector3(...f.z).transformDirection(d), across: new THREE.Vector3(...f.x).transformDirection(d), latch: new THREE.Vector3(...f.y).transformDirection(d) };
  }

  /**
   * Draw a harness. Covers (removable parts) fade so the plugs under them show,
   * and so, less, do made parts that a plug sits inside (an electronics box, a
   * carriage around the hotend's leads). `boxOf` is a part's box in its own frame.
   * True when anything drawn changed.
   */
  set(h: Harness, routes: Map<string, RoutedWire> | null, parts: EvalPart[], boxOf?: (p: EvalPart) => [V3, V3] | undefined, plan?: TravelPlan | null, findings?: WiringFindings | null): boolean {
    // A design is read again at every edit, and its wiring comes back the same from most; the wiring tab draws the
    // cables the model view draws and the rest. A cable built from exactly what it is built from now stays as it is,
    // and the others are built a few a frame (see build): building every cable of the robot dog's harness held the
    // page for a quarter of a second as the wiring tab opened.
    const byId = new Map(parts.map((p) => [p.id, p]));
    const placed = (id: string) => {
      const p = byId.get(id);
      return p ? text(p.xf) : "-";
    };
    // (how long the planning took is not what was planned)
    const planText = plan ? text(plan, () => JSON.stringify({ ...plan, ms: 0 })) : "";
    this.byWire = new Map(h.wires.map((w) => [w.id, w]));
    const fade = new Map<string, number>();
    const ghostAll = new Map<string, number>();
    for (const p of parts) if (p.removable) fade.set(p.id, 0.14);
    // the ghosted look fades every part the cables do not plug into: frame, covers, brackets. The boards, motors and
    // sensors the plugs go into stay
    const ends = h.wires.flatMap((w) => w.ends);
    const plugged = new Set(ends.map((e) => e.partId));
    for (const p of parts) if (!plugged.has(p.id) && !p.hidden) ghostAll.set(p.id, GHOST);
    for (const p of parts) {
      const box = p.kind === "component" || p.removable || p.hidden ? undefined : boxOf?.(p);
      if (!box) continue;
      const [lo, hi] = worldBox(xformMatrix(p.xf), box);
      if (ends.some((e) => e.partId !== p.id && e.frame.o.every((v, k) => v > lo[k] + 1 && v < hi[k] - 1))) fade.set(p.id, 0.3);
    }
    let changed = !sameMap(fade, this.fade) || !sameMap(ghostAll, this.ghostAll);
    this.fade = fade;
    this.ghostAll = ghostAll;
    // the parts followed: the same follow while a part is placed where it was (its pieces are built there)
    const old = this.follows;
    this.follows = new Map();
    const follow = (id: string): Follow => {
      let f = this.follows.get(id);
      if (f) return f;
      const at = placed(id);
      const was = old.get(id);
      if (was && was.at === at) f = was;
      else {
        const p = byId.get(id);
        const base = new THREE.Matrix4().fromArray(p ? xformMatrix(p.xf) : new THREE.Matrix4().toArray());
        f = { partId: id, at, base, inv: base.clone().invert(), delta: new THREE.Matrix4(), key: "" };
      }
      this.follows.set(id, f);
      return f;
    };
    const links = new Map((plan?.links ?? []).map((l) => [l.id, l]));
    const rep = new Map((plan?.carriers ?? []).map((c) => [c.id, c.rep]));
    // a link's fixed end moves with the part it is fastened to, or its carrier; the moving end with its part
    const fixedPart = (l: FlexLink) => l.fixedOn ?? (l.parent ? (rep.get(l.parent) ?? "") : "");
    const keep = new Map<string, WireObj>();
    const todo: Todo[] = [];
    // (cables still waiting their turn from before wait on, where they are to be built from the same)
    const waiting = new Map(this.todo.slice(this.next).map((t) => [t.w.id, t]));
    for (const w of h.wires) {
      const pieces = plan?.pieces[w.id];
      const segEnd = (e: PieceEnd): { end: SegEnd; follow: Follow } => {
        if ("plug" in e) {
          const p = w.ends[e.plug];
          // a wire joined into another's splice starts inside the sleeve, with no plug of its own
          if (p.splice && p.splice.host !== w.id) return { end: { at: p.splice.from, dir: p.splice.dir, across: p.splice.across }, follow: follow(p.partId) };
          return { end: { plug: p }, follow: follow(p.partId) };
        }
        const l = links.get(e.link)!;
        return { end: { at: slotPoint(plan!, l, e.end, w.id), dir: e.end === "F" ? l.outF : l.outG, across: endAxes(l, e.end).e1 }, follow: follow(e.end === "F" ? fixedPart(l) : l.movingOn) };
      };
      const runs = (pieces ? pieces.map((pc) => ({ id: pc.id, a: segEnd(pc.a), b: segEnd(pc.b) })) : [{ id: w.id, a: segEnd({ plug: 0 }), b: segEnd({ plug: 1 }) }]).map((r) => ({ ...r, route: routes?.get(r.id) }));
      const plugFollows: [Follow, Follow] = [follow(w.ends[0].partId), follow(w.ends[1].partId)];
      // what it is built from: the wire, its splices as they are now (the router moves them in the harness itself:
      // runtime.ts placeSplices) and the sleeves of those it hosts, its routes, the plan it runs through chains and
      // loops by, and where the parts it follows were placed
      const followed = new Set([...plugFollows, ...runs.flatMap((r) => [r.a.follow, r.b.follow])]);
      const from = [text(w), ...w.ends.map((e) => (e.splice ? `${JSON.stringify(e.splice)} ${e.splice.host === w.id ? sleeveR(e.splice, this.byWire, w) : ""}` : "-")), ...runs.map((r) => (r.route ? routeKey(r.route) : "-")), pieces ? planText : "", ...[...followed].map((f) => `${f.partId}@${f.at}`)].join("\n");
      const had = this.wires.get(w.id) ?? this.spare.get(w.id);
      if (had && had.from === from) {
        // (following the parts by their follows as they are now: the same places)
        had.plugFollows = plugFollows;
        had.segs.forEach((sg, k) => (sg.follows = [runs[k].a.follow, runs[k].b.follow]));
        if (this.spare.delete(w.id)) {
          // drawn again as it was: put where its parts are now at the next frame
          this.attach(had);
          had.key = "";
          for (const sg of had.segs) sg.key = "";
          changed = true;
        }
        keep.set(w.id, had);
        this.wires.delete(w.id);
        continue;
      }
      todo.push({ w, from, runs, plugFollows });
      if (waiting.get(w.id)?.from !== from) changed = true;
    }
    // The cables no longer drawn are kept aside, out of the view (the wiring tab closed: its own cables are there again
    // as they were when it opens again); those drawn otherwise now go, and so do the ones kept aside before and not
    // drawn again.
    for (const o of this.spare.values()) this.dropWire(o);
    this.spare = new Map();
    for (const o of this.wires.values()) {
      if (this.byWire.has(o.w.id)) this.dropWire(o);
      else {
        this.stow(o);
        this.spare.set(o.w.id, o);
      }
    }
    if (this.wires.size) changed = true;
    this.wires = keep;
    this.todo = todo;
    this.next = 0;
    // the drag chains and service loops, with the cables of this harness inside them
    const flexFrom = (plan?.links ?? []).map((l) => [planText, l.id, placed(fixedPart(l)), placed(l.movingOn), ...h.wires.filter((w) => l.wires.includes(w.id)).map((w) => text(w))].join("\n")).join("\n\n");
    if (flexFrom !== this.flexFrom) {
      for (const f of this.flexes) {
        f.d.dispose();
        this.object.remove(f.d.group, f.d.moving);
      }
      this.flexes = [];
      for (const l of plan?.links ?? []) {
        const d = new FlexDrawing(l, plan!, h.wires.filter((w) => l.wires.includes(w.id)));
        d.update(l.G0);
        this.object.add(d.group, d.moving);
        this.flexes.push({ d, parent: follow(fixedPart(l)), child: follow(l.movingOn), key: "" });
      }
      this.flexFrom = flexFrom;
      changed = true;
    } else
      for (const f of this.flexes) {
        follow(f.parent.partId);
        follow(f.child.partId);
      }
    // headers and terminals, one mesh pair per part, in the part's frame
    const socketParts = [...new Set(h.sockets.map((s) => s.partId))];
    const socketFrom = [text(h.sockets), ...socketParts.map((id) => `${id}@${placed(id)}`)].join("\n");
    if (socketFrom !== this.socketFrom) {
      this.dropFixed(this.sockets);
      this.sockets = [];
      const byPart = new Map<string, Harness["sockets"]>();
      for (const s of h.sockets) byPart.set(s.partId, [...(byPart.get(s.partId) ?? []), s]);
      for (const [id, list] of byPart) {
        const f = follow(id);
        const p = new MeshBuilder();
        const m = new MeshBuilder();
        for (const s of list) socketBody(p, m, placeFrame(f.base.toArray(), s.local), s.kind, s.ways, s.pitch, s.used);
        const group = new THREE.Group();
        group.matrixAutoUpdate = false;
        if (p.vertexCount) group.add(still(new THREE.Mesh(p.build(), this.plastic)));
        if (m.vertexCount) group.add(still(new THREE.Mesh(m.build(), this.metal)));
        this.object.add(group);
        this.sockets.push({ group, follow: f });
      }
      this.socketFrom = socketFrom;
      changed = true;
    } else for (const s of this.sockets) follow(s.follow.partId);
    // cable ties round the bundles, on the parts they are tied to: made a part's at a time with the cables (see build).
    // All made here, the robot dog's 42 held up the router's answer with everything else it brings (87 ms on dan's PC).
    const tieFrom = (findings?.ties ?? []).map((t) => [text(t), placed(t.part), ...t.wires.map((id) => this.byWire.get(id)?.d ?? "-")].join(" ")).join("\n");
    if (tieFrom !== this.tieFrom) {
      this.dropFixed(this.ties);
      this.ties = [];
      const byPart = new Map<string, Tie[]>();
      for (const t of findings?.ties ?? []) byPart.set(t.part, [...(byPart.get(t.part) ?? []), t]);
      this.tieTodo = [...byPart].map(([id, ties]) => ({ id, ties, follow: follow(id) }));
      this.tieFrom = tieFrom;
      changed = true;
    } else {
      for (const s of this.ties) follow(s.follow.partId);
      for (const j of this.tieTodo) j.follow = follow(j.id);
    }
    if (!changed) return false;
    // what was drawn together is not what is drawn now: each piece draws itself until it is again
    this.unmerge();
    this.stillSince = performance.now();
    this.unplaced = true;
    // as many cables as fit in a moment now, the rest a few a frame
    if (!this.build(this.buildNowMs)) {
      this.addXrays();
      if (this.tint) this.setTint(this.tint);
      this.applyLook();
      this.host.requestRender();
    }
    return true;
  }

  /**
   * Build the cables waiting their turn, for about `ms` milliseconds (one at least), and draw them as the rest are
   * drawn. False when none were waiting.
   */
  private build(ms: number): boolean {
    if (this.next >= this.todo.length && !this.tieTodo.length) return false;
    const end = performance.now() + ms;
    do {
      const j = this.tieTodo.shift();
      if (j) this.makeTies(j);
      else {
        const t = this.todo[this.next++];
        this.wires.set(t.w.id, this.buildWire(t.w, t.runs, t.plugFollows, t.from));
      }
    } while ((this.tieTodo.length || this.next < this.todo.length) && performance.now() < end);
    if (this.next >= this.todo.length) {
      this.todo = [];
      this.next = 0;
    }
    this.built();
    return true;
  }

  /** Cables just built: their see-through copies, their colours and look, and their places at the next frame. */
  private built() {
    this.addXrays();
    this.unplaced = true;
    if (this.tint) this.setTint(this.tint);
    else {
      this.applyLook();
      this.host.requestRender();
    }
  }

  /** One part's cable ties, made and put on it. */
  private makeTies(j: { ties: Tie[]; follow: Follow }) {
    const b = new MeshBuilder();
    for (const t of j.ties) {
      const ws = t.wires.map((id) => this.byWire.get(id)).filter((x): x is HarnessWire => !!x);
      if (!ws.length) continue;
      const r = Math.max(...ws.map((x) => x.d / 2)) * Math.sqrt(ws.length) * 0.75 + 0.5;
      const d = norm(t.dir);
      const u = norm(Math.abs(d[2]) < 0.9 ? [d[1], -d[0], 0] : [0, d[2], -d[1]]);
      const v: V3 = [d[1] * u[2] - d[2] * u[1], d[2] * u[0] - d[0] * u[2], d[0] * u[1] - d[1] * u[0]];
      const ring: V3[] = [];
      const nrm: V3[] = [];
      const bin: V3[] = [];
      for (let k = 0; k <= 24; k++) {
        const a = (k / 24) * Math.PI * 2;
        const c = Math.cos(a);
        const sn = Math.sin(a);
        ring.push([t.at[0] + (u[0] * c + v[0] * sn) * r, t.at[1] + (u[1] * c + v[1] * sn) * r, t.at[2] + (u[2] * c + v[2] * sn) * r]);
        nrm.push([u[0] * c + v[0] * sn, u[1] * c + v[1] * sn, u[2] * c + v[2] * sn]);
        bin.push(d);
      }
      b.tube(ring, nrm, bin, 0.45, TIE_COLOR, 5, ring.map(() => 0));
    }
    if (!b.vertexCount) return;
    const group = new THREE.Group();
    group.matrixAutoUpdate = false;
    group.add(still(new THREE.Mesh(b.build(), this.plastic)));
    this.object.add(group);
    this.ties.push({ group, follow: j.follow });
  }

  /** A cable drawn, built now if it was still waiting its turn (it is wanted at once: framed, its plugs shown). */
  private wireNow(id: string): WireObj | undefined {
    const had = this.wires.get(id);
    if (had) return had;
    const k = this.todo.findIndex((t, i) => i >= this.next && t.w.id === id);
    if (k < 0) return undefined;
    const [t] = this.todo.splice(k, 1);
    const o = this.buildWire(t.w, t.runs, t.plugFollows, t.from);
    this.wires.set(id, o);
    this.built();
    this.place(o);
    return o;
  }

  /** A cable out of the view, kept as it is. */
  private stow(o: WireObj) {
    for (const sg of o.segs) this.object.remove(sg.cable);
    for (const g of o.plugs) this.object.remove(g);
  }

  /** And back in it. */
  private attach(o: WireObj) {
    for (const sg of o.segs) this.object.add(sg.cable);
    for (const g of o.plugs) this.object.add(g);
  }

  private dropWire(o: WireObj) {
    for (const sg of o.segs) {
      sg.cable.geometry.dispose();
      this.object.remove(sg.cable);
    }
    for (const g of o.plugs) {
      for (const c of g.children) (c as THREE.Mesh).geometry?.dispose();
      this.object.remove(g);
    }
    for (const m of o.mats) m.dispose();
  }

  private dropFixed(list: SocketObj[]) {
    for (const s of list) {
      for (const c of s.group.children) (c as THREE.Mesh).geometry?.dispose();
      this.object.remove(s.group);
    }
  }

  /** A see-through copy of every wiring mesh, drawn only where a part is in front of it (the solid look): made for each new one. */
  private addXrays() {
    const list: { src: THREE.Mesh; copy: THREE.Mesh; wire?: string }[] = [];
    this.object.traverse((o) => {
      const src = o as THREE.Mesh;
      if (!src.isMesh || src.userData.xray || src.userData.pin1 || src.userData.merged) return;
      let copy = src.userData.xrayCopy as THREE.Mesh | undefined;
      if (!copy) {
        copy = new THREE.Mesh(src.geometry, this.xrayMat);
        copy.userData.xray = true;
        copy.renderOrder = 6;
        copy.raycast = () => undefined;
        copy.matrixAutoUpdate = false;
        src.add(copy);
        src.userData.xrayCopy = copy;
      }
      list.push({ src, copy, wire: src.userData.wire as string | undefined });
    });
    this.xrays = list;
  }

  /** Copies follow their meshes' geometry, which chains and loops replace as they flex. */
  private syncXrays() {
    for (const x of this.xrays) if (x.copy.geometry !== x.src.geometry) x.copy.geometry = x.src.geometry;
  }

  private buildWire(w: HarnessWire, runs: Todo["runs"], plugFollows: [Follow, Follow], from: string): WireObj {
    const cableMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.42, metalness: 0 });
    cableMat.userData.kind = "cable";
    const segs = runs.map((r) => this.buildSeg(w, r.a.end, r.b.end, r.route, [r.a.follow, r.b.follow], cableMat));
    const marks: THREE.Object3D[] = [];
    const plugMats = [this.plastic.clone(), this.metal.clone()];
    const plugs = w.ends.map((e, k) => {
      const p = new MeshBuilder();
      const m = new MeshBuilder();
      // a wire joined into another's splice has no plug; the splice's host draws the sleeve with its plug
      if (!e.splice || e.splice.host === w.id) plugBody(p, m, e.frame, { spec: e.spec, wires: w.wires });
      if (e.splice?.host === w.id) {
        const sp = e.splice;
        const r = sleeveR(sp, this.byWire, w);
        const b: V3 = [sp.dir[1] * sp.across[2] - sp.dir[2] * sp.across[1], sp.dir[2] * sp.across[0] - sp.dir[0] * sp.across[2], sp.dir[0] * sp.across[1] - sp.dir[1] * sp.across[0]];
        p.tube([sp.from, sp.to], [sp.across, sp.across], [b, b], r, SLEEVE_COLOR, 14, [0, 0]);
      }
      const g = new THREE.Group();
      g.matrixAutoUpdate = false;
      // pin 1, marked on the back of the housing beside its contact, as the real part has it moulded
      if ((!e.splice || e.splice.host === w.id) && HOUSINGS.has(e.spec.kind)) {
        const mark = pin1Mark(e, this.markMat);
        mark.visible = false;
        marks.push(mark);
        g.add(mark);
      }
      for (const [b, mat] of [
        [p, plugMats[0]],
        [m, plugMats[1]],
      ] as const) {
        if (!b.vertexCount) continue;
        const mesh = new THREE.Mesh(b.build(), mat);
        mesh.userData.wire = w.id;
        mesh.userData.end = k;
        mesh.matrixAutoUpdate = false;
        g.add(mesh);
      }
      this.object.add(g);
      return g;
    }) as [THREE.Group, THREE.Group];
    const [A, B] = w.ends;
    return {
      w,
      segs,
      origins: [new THREE.Vector3(...A.frame.o), new THREE.Vector3(...B.frame.o)],
      plugs,
      plugFollows,
      mats: [cableMat, ...plugMats],
      cableMat,
      marks,
      seat: [0, 0],
      seating: null,
      key: "",
      from,
    };
  }

  /** One run of a cable: its wires spread to the contacts at a plug, bundled and twisted elsewhere. */
  private buildSeg(w: HarnessWire, A: SegEnd, B: SegEnd, r: RoutedWire | undefined, follows: [Follow, Follow], mat: THREE.Material): Seg {
    const lead = leadLength(w);
    const back = (e: SegEnd) => ("plug" in e ? add(e.plug.frame.o, e.plug.frame.z, PLUG_BACK[e.plug.spec.kind]) : e.at);
    const dir = (e: SegEnd) => ("plug" in e ? (e.plug.splice?.dir ?? e.plug.frame.z) : e.dir);
    // the splice's host runs from its plug's lead through the sleeve
    const via = (e: SegEnd): V3[] => ("plug" in e && e.plug.splice ? [e.plug.splice.from, e.plug.splice.to] : []);
    const backA = back(A);
    const backB = back(B);
    const route = r?.points ?? [add(backA, dir(A), lead), add(backB, dir(B), lead)];
    const centre = sample([backA, ...via(A), ...route, ...via(B).reverse(), backB], w.d);
    const startX = "plug" in A ? A.plug.frame.x : A.across;
    const { pts, frames } = transport(centre, startX);
    const L = pts.length ? arcLength(pts) : 0;
    const s = cumulative(pts);
    const n = w.wires.length;
    const builder = new MeshBuilder();
    const span = s.map((v) => (L ? v / L : 0));
    // the far end's contact row, as an angle in the cable's own frame where it arrives
    const last = frames[frames.length - 1];
    const phiB = "plug" in B ? Math.atan2(dot(B.plug.frame.x, last.b), dot(B.plug.frame.x, last.n)) : 0;
    const radius = n === 1 ? 0 : w.wires[0].d * [0, 0, 0.5, 0.58, 0.71, 0.85, 1, 1.15][Math.min(n, 7)];
    const twist = n > 1 ? (Math.PI * 2) / (n > 2 ? 70 : 45) : 0;
    w.wires.forEach((wi, i) => {
      const xa = "plug" in A ? contactX(A.plug.spec, i, n) : 0;
      const xb = "plug" in B ? contactX(B.plug.spec, i, n) : 0;
      const out: V3[] = [];
      for (let k = 0; k < pts.length; k++) {
        const sk = s[k];
        // spread to the contacts only at a plug; at a chain or loop the wires stay bundled
        const wa = "plug" in A ? 1 - smoothstep(lead, lead + 14, sk) : 0;
        const wb = "plug" in B ? smoothstep(L - lead - 14, L - lead, sk) : 0;
        const wm = Math.max(0, 1 - wa - wb);
        const tot = wa + wb + wm || 1;
        const th = (i / n) * Math.PI * 2 + twist * sk;
        const u = (wa * xa + wb * xb * Math.cos(phiB) + wm * radius * Math.cos(th)) / tot;
        const v = (wb * xb * Math.sin(phiB) + wm * radius * Math.sin(th)) / tot;
        const f = frames[k];
        out.push([pts[k][0] + f.n[0] * u + f.b[0] * v, pts[k][1] + f.n[1] * u + f.b[1] * v, pts[k][2] + f.n[2] * u + f.b[2] * v]);
      }
      // each wire gets its own frames, since its offset path bends differently from the centre line
      const own = transport(out, startX).frames;
      builder.tube(out, own.map((f) => f.n), own.map((f) => f.b), wi.d / 2, wi.color, wi.d > 2 ? 10 : 7, span);
    });
    const geo = builder.build();
    const cable = new THREE.Mesh(geo, mat);
    cable.userData.wire = w.id;
    cable.matrixAutoUpdate = false;
    this.object.add(cable);
    const pos = geo.getAttribute("position") as THREE.BufferAttribute;
    const plugOf = (e: SegEnd): 0 | 1 | null => ("plug" in e && !(e.plug.splice && e.plug.splice.host !== w.id) ? (w.ends[0] === e.plug ? 0 : 1) : null);
    return {
      cable,
      plugAt: [plugOf(A), plugOf(B)],
      base: (pos.array as Float32Array).slice(),
      span: (geo.getAttribute("span") as THREE.BufferAttribute).array as Float32Array,
      origins: [new THREE.Vector3(...backA), new THREE.Vector3(...backB)],
      follows,
      key: "",
    };
  }

  /** The picked cable stands out, the others fade; a hovered one brightens. */
  setFocus(picked: string | null, hovered: string | null, link: string | null = null) {
    if (picked === this.picked && hovered === this.hovered && link === this.pickedLink) return;
    this.picked = picked;
    this.hovered = hovered;
    this.pickedLink = link;
    this.applyLook();
    this.host.requestRender();
  }

  /** a cable fades when another is picked, or when a chain or loop it is not in is picked */
  private dimmed(wire: string) {
    if (this.picked) return this.picked !== wire && !this.lit?.has(wire);
    if (this.lit) return !this.lit.has(wire);
    if (this.pickedLink) return !this.flexes.find((f) => f.d.link.id === this.pickedLink)?.d.link.wires.includes(wire);
    return false;
  }

  private applyLook() {
    // in the wiring view the cables glow a little in their colour, so they read against the faded design
    const glow = this.mode !== "model";
    for (const o of this.wires.values()) {
      const dim = this.dimmed(o.w.id);
      const lit = this.picked === o.w.id || this.hovered === o.w.id;
      const tint = glow ? (this.tint?.(o.w.id) ?? null) : null;
      const shown = !this.shown || this.shown.has(o.w.id);
      for (const sg of o.segs) sg.cable.visible = shown;
      for (const g of o.plugs) g.visible = shown;
      for (const mk of o.marks) mk.visible = shown && this.picked === o.w.id;
      for (const m of o.mats) {
        // Readied again (a shader looked up afresh at its next draw) only when see-through comes or goes: that is
        // another shader, while the rest is not (three.js sees to another number of planes cutting it by itself).
        // Each cable has materials of its own, so readying every one again at every look (a hover, a pick, the
        // wiring view opening) held the page up for a tenth of a second on the robot dog's harness each time.
        if (m.transparent !== dim) m.needsUpdate = true;
        m.transparent = dim;
        m.opacity = dim ? DIM : 1;
        m.depthWrite = !dim;
        if (lit) m.emissive.setRGB(0.16, 0.16, 0.19);
        else if (glow && m === o.cableMat) {
          if (tint) m.emissive.set(tint).multiplyScalar(0.3);
          else m.emissive.setRGB(0.05, 0.05, 0.06);
        } else m.emissive.setRGB(0, 0, 0);
        m.clippingPlanes = this.planes;
      }
      for (const sg of o.segs) sg.cable.renderOrder = dim ? 2 : 0;
    }
    for (const f of this.flexes) f.d.setLook((wire) => (wire ? this.dimmed(wire) : false), this.planes);
    this.plastic.clippingPlanes = this.planes;
    this.metal.clippingPlanes = this.planes;
    if ((this.xrayMat.clippingPlanes?.length ?? 0) !== (this.planes?.length ?? 0)) this.xrayMat.needsUpdate = true;
    this.xrayMat.clippingPlanes = this.planes;
    // a faded cable does not show through: only the ones in focus do
    for (const x of this.xrays) x.copy.visible = this.mode === "solid" && !(x.wire && (this.dimmed(x.wire) || (this.shown && !this.shown.has(x.wire))));
    // Drawn together while every cable looks alike; a hovered cable, all else alike, is left out and draws itself, lit
    // (each of the robot dog's 314 pieces drew itself while one was hovered, and all were copied together again
    // after); otherwise each draws itself, as just set.
    if (this.alike()) {
      if (this.merged.whole) this.showMerged();
    } else if (this.hovered && this.alikeBut() && this.leaveOutWire(this.hovered)) this.showMerged();
    else this.unmerge();
  }

  /** As alike, but for a hovered cable. */
  private alikeBut(): boolean {
    return this.wires.size > 0 && this.mode !== "solid" && !this.tint && !this.picked && !this.pickedLink && !this.lit && !this.shown;
  }

  /** A cable's pieces (its runs and plugs) left out of what is drawn together, to draw themselves (see leaveOut). */
  private leaveOutWire(id: string): boolean {
    const o = this.wires.get(id);
    if (!o || !this.merged.whole) return false;
    const units: THREE.Object3D[] = [...o.segs.map((sg) => sg.cable), ...o.plugs];
    if (!this.merged.leaveOut(units.flatMap((u) => ((u as THREE.Mesh).isMesh ? [u] : u.children)))) return false;
    for (const u of units) if (!this.apart.includes(u)) this.apart.push(u);
    return true;
  }

  /** Every cable drawn alike and all of them shown: nothing picked, hovered, lit or filtered, no colours of their own, nothing shown through parts. */
  private alike(): boolean {
    return this.wires.size > 0 && this.mode !== "solid" && !this.tint && !this.picked && !this.hovered && !this.pickedLink && !this.lit && !this.shown;
  }

  /** The pieces drawn together: each cable run, plug, header and tie, with the material it has at rest. */
  private pieces(): Piece[] {
    const out: Piece[] = [];
    const base = (m: THREE.Mesh): THREE.Material | null => {
      const k = (m.material as THREE.Material).userData.kind;
      return k === "plastic" ? this.plastic : k === "metal" ? this.metal : k === "cable" ? this.cables : null;
    };
    const add = (m: THREE.Object3D) => {
      const mesh = m as THREE.Mesh;
      if (!mesh.isMesh || mesh.userData.pin1 || mesh.userData.xray) return;
      const mat = base(mesh);
      if (mat) out.push({ mesh, mat });
    };
    for (const o of this.wires.values()) {
      for (const sg of o.segs) add(sg.cable);
      for (const g of o.plugs) g.children.forEach(add);
    }
    for (const s of [...this.sockets, ...this.ties]) s.group.children.forEach(add);
    return out;
  }

  /** The wiring drawn together in place of its pieces, which stay (hidden) to be picked. */
  private showMerged() {
    const c = this.cables;
    const glow = this.mode !== "model";
    c.emissive.setRGB(glow ? 0.05 : 0, glow ? 0.05 : 0, glow ? 0.06 : 0);
    if ((c.clippingPlanes?.length ?? 0) !== (this.planes?.length ?? 0)) c.needsUpdate = true;
    c.clippingPlanes = this.planes;
    if (this.merged.group.parent !== this.object) this.object.add(this.merged.group);
    this.showPieces(false);
    for (const u of this.apart) u.visible = true;
  }

  /** The pieces drawn each by itself again (as they were: a filter's hidden cables stay hidden). */
  private unmerge() {
    if (!this.merged.busy && !this.merged.whole) return;
    const was = this.merged.whole;
    this.object.remove(this.merged.group);
    this.merged.clear();
    this.apart = [];
    if (was) this.showPieces(true);
  }

  /**
   * The cables, plugs, headers and ties that follow these parts, left out of what is drawn together and drawn each
   * by itself while they move: the rest stays drawn together. False when nothing is drawn together.
   */
  private leaveOut(moved: Set<Follow>): boolean {
    if (!this.merged.whole) return false;
    const units: THREE.Object3D[] = [];
    for (const o of this.wires.values()) {
      for (const sg of o.segs) if (moved.has(sg.follows[0]) || moved.has(sg.follows[1])) units.push(sg.cable);
      o.plugs.forEach((g, k) => {
        if (moved.has(o.plugFollows[k])) units.push(g);
      });
    }
    for (const s of [...this.sockets, ...this.ties]) if (moved.has(s.follow)) units.push(s.group);
    const pieces = units.flatMap((u) => ((u as THREE.Mesh).isMesh ? [u] : u.children));
    if (!this.merged.leaveOut(pieces)) return false;
    for (const u of units) {
      if (u.visible) continue;
      u.visible = true;
      this.apart.push(u);
    }
    return true;
  }

  private showPieces(on: boolean) {
    for (const o of this.wires.values()) {
      const shown = on && (!this.shown || this.shown.has(o.w.id));
      for (const sg of o.segs) sg.cable.visible = shown;
      for (const g of o.plugs) g.visible = shown;
    }
    for (const s of [...this.sockets, ...this.ties]) s.group.visible = on;
  }

  /** Cables are still to be built (see build), or the wiring to be copied together (see settle): the view keeps drawing frames for it. */
  busy(): boolean {
    return this.next < this.todo.length || this.tieTodo.length > 0 || ((!this.merged.whole || this.merged.leftOut) && this.alike());
  }

  /** A still picture of it: every cable built now. */
  still() {
    this.build(Infinity);
  }

  /** While nothing moves: the wiring copied together a little each frame, then drawn so. True when that changed what is drawn. */
  private settle(now: number): boolean {
    // what moved copied back in where it is now, once all has been still a moment
    if (this.merged.whole && this.merged.leftOut) {
      if (!this.alike() || now - this.stillSince < MERGE_AFTER_MS) return false;
      const back = this.merged.takeBack(MERGE_STEP_MS);
      if (back === "more") return false;
      // (a piece made again meanwhile: everything is copied together anew)
      if (back === "lost") {
        this.unmerge();
        return true;
      }
      this.apart = [];
      this.showMerged();
      return true;
    }
    // (not before every cable is built)
    if (this.merged.whole || !this.alike() || this.next < this.todo.length || this.tieTodo.length || now - this.stillSince < MERGE_AFTER_MS) return false;
    if (!this.merged.busy) this.merged.start(this.pieces(), this.object);
    if (!this.merged.step(MERGE_STEP_MS)) return false;
    this.showMerged();
    return true;
  }

  setClipping(planes: THREE.Plane[] | null) {
    this.planes = planes;
    this.applyLook();
  }

  /**
   * The cables, for trees built ahead while the view rests (fastPick.treesAhead): a hover over the robot dog cast its
   * ray through every triangle of each cable whose box it crossed, about 2 ms a move.
   */
  pickables(): THREE.Mesh[] {
    const out: THREE.Mesh[] = [];
    for (const o of this.wires.values()) for (const sg of o.segs) out.push(sg.cable);
    return out;
  }

  /** The nearest cable or plug along a ray. */
  hitTest(ray: THREE.Raycaster): WireHit | null {
    const targets: THREE.Object3D[] = [];
    const cables: THREE.Mesh[] = [];
    for (const o of this.wires.values()) {
      if (this.shown && !this.shown.has(o.w.id)) continue;
      // a faded cable can still be picked: that is how you move to another one
      for (const sg of o.segs) cables.push(sg.cable);
      for (const g of o.plugs) for (const c of g.children) targets.push(c);
    }
    // (only the cables whose bounds the ray crosses; one it reaches without a tree gets one now: a few hundred
    // triangles, well under a millisecond)
    const near = onRay(ray.ray, cables);
    prepareRay(ray.ray, near, CABLE_TREE_MIN);
    for (const c of near) targets.push(c);
    for (const f of this.flexes) targets.push(...f.d.targets);
    const hits = ray.intersectObjects(targets, false);
    for (const h of hits) {
      if (this.planes?.some((p) => p.distanceToPoint(h.point) < 0)) continue;
      const wire = h.object.userData.wire as string | undefined;
      const link = h.object.userData.link as string | undefined;
      if (link) return { distance: h.distance, wire: "", end: null, link };
      if (!wire) continue;
      const end = h.object.userData.end as 0 | 1 | undefined;
      return { distance: h.distance, wire, end: end ?? null };
    }
    return null;
  }

  pick(hit: OverlayHit | null, additive: boolean) {
    this.onPick?.(hit as WireHit | null, additive);
  }

  hover(hit: OverlayHit | null) {
    this.onHover?.(hit as WireHit | null);
  }

  /** Where a wire's plug is now on screen space terms: its origin in the world, following its part. */
  plugPoint(wire: string, end: 0 | 1): THREE.Vector3 | null {
    const o = this.wireNow(wire);
    if (!o) return null;
    return o.origins[end].clone().applyMatrix4(o.plugFollows[end].delta);
  }

  /**
   * The cables waiting their turn, a few more this frame, and the wiring drawn together once it has stood still a
   * moment: before the frame looks over what it is drawn with (SceneOverlay.prepare). Each cable has materials of its
   * own, and a draw with a material a frame first meets in its drawing is left out of it: the frame was drawn again,
   * the view's picture started again with its shadows and the floor's shades, at every frame cables were built in.
   */
  prepare(now = performance.now()) {
    this.build(this.buildFrameMs);
    if (!this.unplaced && this.settle(now)) this.host.requestRender();
  }

  /** Follow the parts: plugs and headers move with them, cables stretch between their ends. */
  tick(now = performance.now()): boolean {
    let moved = false;
    let seating = false;
    const movedNow = new Set<Follow>();
    // a plug shown going home moves on every frame until it is seated
    for (const o of this.wires.values()) {
      if (o.seating === null) continue;
      seating = true;
      const t = Math.min(1, (now - o.seating) / SEAT_MS);
      // eases in, then a small overshoot as the latch clicks home
      const e = t < 0.8 ? 1 - Math.pow(1 - t / 0.8, 3) : 1 + Math.sin(((t - 0.8) / 0.2) * Math.PI) * 0.04;
      const mm = SEAT_FROM * (1 - e);
      o.seat = [mm, mm];
      o.key = "";
      for (const sg of o.segs) sg.key = "";
      if (t >= 1) {
        o.seat = [0, 0];
        o.seating = null;
      }
      moved = true;
    }
    for (const f of this.follows.values()) {
      const g = this.host.partGroup(f.partId);
      if (!g) continue;
      g.updateWorldMatrix(true, false);
      const delta = this.delta.multiplyMatrices(g.matrixWorld, f.inv);
      if (!f.key || !near(delta, f.delta)) {
        f.key = String(++this.moves);
        f.delta.copy(delta);
        moved = true;
        movedNow.add(f);
      }
    }
    if (!moved && !this.unplaced) return false;
    if (moved) {
      this.stillSince = now;
      // what moves with the parts draws itself, the rest stays drawn together
      if (seating || !this.leaveOut(movedNow)) this.unmerge();
    }
    this.unplaced = false;
    for (const s of [...this.sockets, ...this.ties]) {
      s.group.matrix.copy(s.follow.delta);
      s.group.matrixWorldNeedsUpdate = true;
    }
    for (const o of this.wires.values()) this.place(o);
    for (const f of this.flexes) {
      const key = f.parent.key + "|" + f.child.key;
      if (key === f.key) continue;
      f.key = key;
      // the moving end where the child is now, in the parent's frame where the design shows it
      const g = new THREE.Vector3(...f.d.link.G0).applyMatrix4(f.child.delta).applyMatrix4(f.parent.delta.clone().invert());
      f.d.group.matrix.copy(f.parent.delta);
      f.d.group.matrixWorldNeedsUpdate = true;
      f.d.moving.matrix.copy(f.child.delta);
      f.d.moving.matrixWorldNeedsUpdate = true;
      f.d.update([g.x, g.y, g.z]);
    }
    this.syncXrays();
    return true;
  }

  /** A cable's plugs where the parts they follow are now (and as far out of their sockets as they are), its runs stretched between them. */
  private place(o: WireObj) {
    const key = o.plugFollows[0].key + "|" + o.plugFollows[1].key + "|" + o.seat.join();
    if (key !== o.key) {
      o.key = key;
      o.plugs.forEach((g, k) => {
        g.matrix.copy(o.plugFollows[k].delta);
        const off = this.seatOff(o, k as 0 | 1);
        if (off) g.matrix.premultiply(new THREE.Matrix4().makeTranslation(off.x, off.y, off.z));
        g.matrixWorldNeedsUpdate = true;
      });
    }
    for (const sg of o.segs) stretch(sg, sg.plugAt.map((k) => (k === null ? null : this.seatOff(o, k))) as [THREE.Vector3 | null, THREE.Vector3 | null]);
  }

  /** How far a plug is out of its socket, along its way in, in the assembly (null when seated). */
  private seatOff(o: WireObj, k: 0 | 1): THREE.Vector3 | null {
    return o.seat[k] ? new THREE.Vector3(...o.w.ends[k].frame.z).transformDirection(o.plugFollows[k].delta).multiplyScalar(o.seat[k]) : null;
  }

  private clear() {
    this.object.remove(this.merged.group);
    this.merged.clear();
    this.apart = [];
    for (const o of [...this.wires.values(), ...this.spare.values()]) this.dropWire(o);
    this.spare.clear();
    for (const f of this.flexes) f.d.dispose();
    this.dropFixed(this.sockets);
    this.dropFixed(this.ties);
    this.object.clear();
    this.wires.clear();
    this.todo = [];
    this.next = 0;
    this.tieTodo = [];
    this.flexes = [];
    this.sockets = [];
    this.ties = [];
    this.flexFrom = this.socketFrom = this.tieFrom = "";
    this.follows.clear();
    this.fade.clear();
    this.xrays = [];
    this.ghostAll.clear();
  }

  dispose() {
    this.clear();
    this.markMat.dispose();
    this.plastic.dispose();
    this.metal.dispose();
    this.cables.dispose();
    this.xrayMat.dispose();
  }
}

/** A mesh that never moves in its group (a header on its part, a tie on its bundle): no matrix of its own to work out each draw. */
function still<T extends THREE.Object3D>(o: T): T {
  o.matrixAutoUpdate = false;
  return o;
}

/** Two placements the same, near enough that nothing drawn would move (each number within FOLLOW_EPS). */
function near(a: THREE.Matrix4, b: THREE.Matrix4): boolean {
  const x = a.elements;
  const y = b.elements;
  for (let k = 0; k < 16; k++) if (Math.abs(x[k] - y[k]) > FOLLOW_EPS) return false;
  return true;
}

const NO_GHOSTS: ReadonlyMap<string, number> = new Map();

/** Each thing a cable is built from, as text, made once for each object (the same harness, routes and plan are set again as the wiring tab opens and closes). */
const texts = new WeakMap<object, string>();
function text(o: object, make: () => string = () => JSON.stringify(o)): string {
  let t = texts.get(o);
  if (t === undefined) texts.set(o, (t = make()));
  return t;
}

/**
 * What a routed cable is built from, short: its points (to a thousandth of a millimetre), size and crossings. Written
 * out whole, the robot dog's routes came to 1.5 million characters at every answer of the router.
 */
const routeKeys = new WeakMap<RoutedWire, string>();
function routeKey(r: RoutedWire): string {
  let k = routeKeys.get(r);
  if (k === undefined) {
    let a = 0x811c9dc5;
    let b = r.points.length;
    for (const p of r.points)
      for (let i = 0; i < 3; i++) {
        const v = Math.round(p[i] * 1024) | 0;
        a = Math.imul(a ^ v, 0x01000193);
        b = (Math.imul(b ^ v, 0x5bd1e995) + (a >>> 7)) | 0;
      }
    k = `${r.points.length} ${(a >>> 0).toString(36)} ${(b >>> 0).toString(36)} ${r.r} ${r.length} ${r.through} ${r.straight ? 1 : 0}${r.via ? ` ${JSON.stringify(r.via)}` : ""}`;
    routeKeys.set(r, k);
  }
  return k;
}

/**
 * A splice's sleeve: as wide as every wire through it takes, as the checks size it (clash.ts spliceBox), whichever of
 * them are drawn (the model view draws only the routed ones); a wire not drawn now taken as the host's size.
 */
function sleeveR(sp: Splice, byWire: ReadonlyMap<string, HarnessWire>, host: HarnessWire): number {
  return Math.max(...sp.wires.map((id) => byWire.get(id)?.d ?? host.d)) * Math.sqrt(sp.wires.length) * 0.6 + 0.6;
}

const sameMap = (a: ReadonlyMap<string, number>, b: ReadonlyMap<string, number>) => a.size === b.size && [...a].every(([k, v]) => b.get(k) === v);

const sameSet = (a: ReadonlySet<string> | null, b: ReadonlySet<string> | null) => (!a && !b) || (!!a && !!b && a.size === b.size && [...a].every((x) => b.has(x)));

/** Plug kinds with a moulded housing, where pin 1 is marked. */
const HOUSINGS = new Set(["xh", "ph", "sh", "dupont"]);

/** A small triangle on the back of a plug's housing pointing at contact 1, drawn over everything so it never hides. */
function pin1Mark(e: PlugEnd, mat: THREE.Material): THREE.Mesh {
  const f = e.frame;
  const ways = Math.max(1, e.spec.ways ?? 1);
  const pitch = e.spec.pitch ?? 2.5;
  const x = (0 - (ways - 1) / 2) * pitch;
  const z = PLUG_BACK[e.spec.kind] + 0.25;
  const s = Math.max(0.9, pitch * 0.42);
  // in the housing's frame: x along the contacts, y the latch side, z out of the part
  const y = -Math.max(1.4, pitch * 0.7);
  const P = (px: number, py: number): V3 => [f.o[0] + f.x[0] * px + f.y[0] * py + f.z[0] * z, f.o[1] + f.x[1] * px + f.y[1] * py + f.z[1] * z, f.o[2] + f.x[2] * px + f.y[2] * py + f.z[2] * z];
  const pts = [P(x, y + s * 0.2), P(x - s * 0.6, y - s), P(x + s * 0.6, y - s)];
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(pts.flat(), 3));
  g.setIndex([0, 1, 2, 0, 2, 1]);
  const m = new THREE.Mesh(g, mat);
  m.userData.pin1 = true;
  m.renderOrder = 9;
  m.raycast = () => undefined;
  return m;
}

const add = (a: V3, b: V3, s = 1): V3 => [a[0] + b[0] * s, a[1] + b[1] * s, a[2] + b[2] * s];

/** A run follows its two ends: rigid when they move together, stretched between them when they part (explode). */
function stretch(sg: Seg, extra: [THREE.Vector3 | null, THREE.Vector3 | null] = [null, null]) {
  const key =
    sg.follows[0].key +
    "|" +
    sg.follows[1].key +
    "|" +
    extra
      .map((v) =>
        v
          ? v
              .toArray()
              .map((x) => x.toFixed(2))
              .join()
          : "",
      )
      .join("|");
  if (key === sg.key) return;
  sg.key = key;
  const da = sg.origins[0].clone().applyMatrix4(sg.follows[0].delta).sub(sg.origins[0]);
  const db = sg.origins[1].clone().applyMatrix4(sg.follows[1].delta).sub(sg.origins[1]);
  if (extra[0]) da.add(extra[0]);
  if (extra[1]) db.add(extra[1]);
  const pos = sg.cable.geometry.getAttribute("position") as THREE.BufferAttribute;
  const arr = pos.array as Float32Array;
  for (let i = 0; i < sg.span.length; i++) {
    const t = smoothstep(0.04, 0.96, sg.span[i]);
    arr[3 * i] = sg.base[3 * i] + da.x + (db.x - da.x) * t;
    arr[3 * i + 1] = sg.base[3 * i + 1] + da.y + (db.y - da.y) * t;
    arr[3 * i + 2] = sg.base[3 * i + 2] + da.z + (db.z - da.z) * t;
  }
  pos.needsUpdate = true;
  sg.cable.geometry.computeBoundingSphere();
  sg.cable.geometry.computeBoundingBox();
  treeStale(sg.cable.geometry);
}

/**
 * Cables of at least this many triangles are picked through a tree of their own (fastPick.ts; as OVERLAY_TREE_MIN in
 * scene.ts).
 */
const CABLE_TREE_MIN = 200;

/** A box in a part's frame as an axis-aligned box in the world. */
function worldBox(m: number[], [lo, hi]: [V3, V3]): [V3, V3] {
  const a: V3 = [Infinity, Infinity, Infinity];
  const b: V3 = [-Infinity, -Infinity, -Infinity];
  for (let c = 0; c < 8; c++) {
    const x = c & 1 ? hi[0] : lo[0];
    const y = c & 2 ? hi[1] : lo[1];
    const z = c & 4 ? hi[2] : lo[2];
    for (let k = 0; k < 3; k++) {
      const v = m[k] * x + m[4 + k] * y + m[8 + k] * z + m[12 + k];
      a[k] = Math.min(a[k], v);
      b[k] = Math.max(b[k], v);
    }
  }
  return [a, b];
}
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

function smoothstep(a: number, b: number, x: number) {
  if (b <= a) return x >= b ? 1 : 0;
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

function cumulative(pts: V3[]): number[] {
  const out = [0];
  for (let i = 1; i < pts.length; i++) out.push(out[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1], pts[i][2] - pts[i - 1][2]));
  return out;
}

function arcLength(pts: V3[]) {
  const c = cumulative(pts);
  return c[c.length - 1];
}

/** A smooth centre line through the route, resampled about every 1.5 to 3 mm. */
function sample(points: V3[], d: number): V3[] {
  const clean: THREE.Vector3[] = [];
  for (const p of points) {
    const v = new THREE.Vector3(...p);
    if (!clean.length || clean[clean.length - 1].distanceTo(v) > 0.4) clean.push(v);
  }
  if (clean.length < 2) return clean.map((v) => [v.x, v.y, v.z]);
  const curve = new THREE.CatmullRomCurve3(clean, false, "centripetal");
  const len = curve.getLength();
  const step = Math.min(3, Math.max(1.5, d));
  const n = Math.max(2, Math.ceil(len / step));
  return curve.getSpacedPoints(n).map((v) => [v.x, v.y, v.z]);
}

/** Rotation-minimising frames along a line, starting with the normal closest to `start`. */
function transport(pts: V3[], start: V3): { pts: V3[]; frames: { n: V3; b: V3 }[] } {
  const frames: { n: V3; b: V3 }[] = [];
  let n: V3 | null = null;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[Math.max(0, i - 1)];
    const c = pts[Math.min(pts.length - 1, i + 1)];
    const t = norm([c[0] - a[0], c[1] - a[1], c[2] - a[2]]);
    if (!n) {
      n = add(start, t, -dot(start, t));
      if (Math.hypot(...n) < 1e-4) n = Math.abs(t[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
    }
    n = norm(add(n, t, -dot(n, t)));
    frames.push({ n, b: cross(t, n) });
  }
  return { pts, frames };
}
