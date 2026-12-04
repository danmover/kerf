// A strength study of thin walls or frame members with solid parts, in one model (stage 5.5). The walls are solved as
// shells in the middle of their material (shells.ts, shellSteps), frame members as beams (beams.ts, beamSteps), and
// the solid parts in quadratic tetrahedra on their own shapes (tetStructural.ts, joinedSteps). Where a wall rests on a
// solid, standing on it, lying on it or carried on from its face, it follows the solid there as a rigid body
// (crates/kerf-fe/src/tet/walls.rs), as does a member where its section rests on one (pushed into a socket, standing
// on a face); the rest of the walls or members are solved inside each step of the solids' solve, so the two are one
// model. Each side takes its share of each load by the area of the load's region on it, a support holds whichever
// side it reaches, and the results are put back together part by part.
//
// Walls and members together (a table's top on its frame, a gusset on a rail) are one thin model (thinSteps): the
// walls' triangles and the members' beams in one shell model in the core, each point of a wall's fibre through it that
// touches a member (the face lying on it, or the whole fibre where the wall's edge meets it) held by a stiff tie to
// the member's section there, along the member's own bending shape; the member gets beam elements as short as the
// wall's triangles where a wall lies along it. With solid parts too it is the thin side of the study above; alone it
// is solved at once (runThin).

import type { FeCore, ShellCore } from "./core";
import { describeRegion } from "../spec";
import { beamSteps, type MemberMix } from "./beams";
import { shellSteps, type MemberTie, type WallAnswer, type WallAsk } from "./shells";
import { FeaError, LARGE_TURN, type Progress, type StructuralInput, type StructuralResult } from "./structural";
import { joinedSteps, joinedWhy, TURN_LOOK } from "./tetStructural";
import type { V3 } from "./voxel";

const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

/** Why the last runMixed or runThin left its study to be solved all as solids ("" where it did not). */
export let mixedWhy = "";
const give = (why: string): null => {
  mixedWhy = why;
  return null;
};

/** A study's thin parts: its walls (the parts with `shell`) and its frame members (with `beam`; a part with both is a member). */
interface Kinds {
  wall: boolean[];
  member: boolean[];
  thin: boolean[];
  walls: boolean;
  members: boolean;
}
const kindsOf = (inp: StructuralInput): Kinds => {
  const member = inp.parts.map((p) => !!p.beam);
  const wall = inp.parts.map((p, k) => !!p.shell && !member[k]);
  return { wall, member, thin: member.map((m, k) => m || wall[k]), walls: wall.some(Boolean), members: member.some(Boolean) };
};

/** The thin side of a study: its walls, its frame members, or both in one model. */
function thinSide(inp: StructuralInput, progress: Progress, kept: { core: ShellCore | null }, k: Kinds, core: FeCore): Generator<WallAsk, StructuralResult, WallAnswer> {
  if (k.walls && k.members) return thinSteps(inp, progress, kept, k, core);
  return k.members ? beamSteps(inp, progress, kept, { mine: k.member }) : shellSteps(inp, progress, kept, { mine: k.wall });
}

/** Every part reaches a support through the parts it is joined to (`pairs`: two places in the input a join), or it is said which do not. */
function allHeld(inp: StructuralInput, pairs: number[], held: number[]) {
  const root = inp.parts.map((_, k) => k);
  const find = (k: number): number => (root[k] === k ? k : (root[k] = find(root[k])));
  for (let i = 0; i < pairs.length; i += 2) root[find(pairs[i])] = find(pairs[i + 1]);
  const heldRoots = new Set(held.map(find));
  const loose = inp.parts.filter((_, k) => !heldRoots.has(find(k))).map((p) => p.name);
  if (loose.length) {
    const many = loose.length > 1;
    throw new FeaError(`${loose.join(", ")} ${many ? "are" : "is"} not held: nothing holds ${many ? "them" : "it"}, and ${many ? "they do" : "it does"} not touch a part that is held. Hold ${many ? "them" : "it"} too.`);
  }
}

/** The warning for parts that turn more than a degree, solved for small deflection all the same. */
const turnWarning = (k: Kinds, turn: number) => {
  const deg = Math.max(1, Math.round((turn * 180) / Math.PI));
  const tail = "large_deflection: true solves it with the parts turning as they bend (all as solids).";
  if (k.members && k.walls) return `Parts turn up to ${deg}° under the loads, and the walls and frame members with them are solved for small deflection: rough where a wall stretches as it bends, or a member is pulled as it bends. ${tail}`;
  return k.members
    ? `Parts turn up to ${deg}° under the loads, and the frame members with them are solved for small deflection: rough where a member is pulled as it bends. ${tail}`
    : `Parts turn up to ${deg}° under the loads, and the walls with them are solved for small deflection: rough where a wall stretches as it bends, as a plate held all round and pushed in does. ${tail}`;
};

/**
 * The study with its walls (the parts with `shell`) solved as shells and its frame members (the parts with `beam`) as
 * beams, and its other parts as solids, joined where the walls or members rest on them; or null where the solids'
 * side cannot be solved so here (mixedWhy says why), for the study to be solved all as solids. A wall that cannot be
 * modelled as one throws ShellFallback, as with walls alone.
 */
export function runMixed(inp: StructuralInput, core: FeCore, progress: Progress): StructuralResult | null {
  mixedWhy = "";
  const t0 = now();
  const k = kindsOf(inp);
  const { members } = k;
  // the walls set up first (to 0.4 of theirs), the solids, then the walls' stresses (from 0.6 of theirs); members are
  // set up once the solids are meshed, as they ask where they rest on them (quick: the progress waits for the solids)
  let after = false;
  let shown = 0;
  const span = (a: number, b: number, f: number) => a + (b - a) * Math.min(1, Math.max(0, f));
  const onward: Progress = (stage, f, info) => progress(stage, (shown = Math.max(shown, f)), info);
  const wallProgress: Progress = (stage, f, info) => onward(stage, after ? span(0.94, 1, (f - 0.6) / 0.4) : span(0, 0.2, f / 0.4), info);
  const solidProgress: Progress = (stage, f, info) => onward(stage, span(0.2, 0.94, f), info);
  const kept: { core: ShellCore | null } = { core: null };
  const ws = thinSide(inp, wallProgress, kept, k, core);
  const ss = joinedSteps(inp, core, solidProgress, { mine: k.thin.map((w) => !w) });
  try {
    // ---- each load's share on each side, by the area of its region there ----
    // (members first ask where they run into the solids, so the solids are meshed first)
    let sa = members ? ss.next() : null;
    let wa = ws.next();
    while (!wa.done && wa.value.t === "probe") {
      if (!sa || sa.done || sa.value.t !== "areas") break;
      wa = ws.next({ seats: sa.value.j.probe(wa.value.pts, wa.value.ways), h: sa.value.j.parts.map((p) => p.info.h) });
    }
    if (wa.done || wa.value.t !== "areas") {
      if (sa?.done) return give(joinedWhy || "the solid parts could not be solved in tetrahedra");
      throw new Error("the walls' study did not ask for its share of the loads");
    }
    sa ??= ss.next();
    if (sa.done) return give(joinedWhy || "the solid parts could not be solved in tetrahedra");
    if (sa.value.t !== "areas") throw new Error("the solids' study did not ask for its share of the loads");
    const onW = wa.value.loads,
      onS = sa.value.loads;
    // (both list the loads that are not air's, in turn)
    const real = inp.loads.filter((ld) => ld.t !== "air");
    real.forEach((ld, i) => {
      if (!(onW[i] + onS[i] > 0)) throw new FeaError(`Load ${inp.loads.indexOf(ld) + 1} (${ld.t} on ${describeRegion(ld.region)}) reaches none of the parts. Move the zone onto a part.`);
    });
    const shareW = onW.map((a, i) => a / (a + onS[i]));
    const shareS = onS.map((a, i) => a / (onW[i] + a));
    const shareOf = (list: number[]) => inp.loads.map((ld) => (ld.t === "air" ? 0 : list[real.indexOf(ld)]));
    const w = ws.next({ shares: shareOf(shareW) });
    if (w.done || w.value.t !== "solve") throw new Error("the walls' study did not ask to be solved with the solids");
    const wv = w.value;
    const s = ss.next({ shares: shareOf(shareS) });
    if (s.done) return give(joinedWhy || "the solid parts could not be solved in tetrahedra");
    if (s.value.t !== "hold") throw new Error("the solids' study did not ask for the walls");
    const sv = s.value;
    const j = sv.j;
    inp.supports.forEach((sp, i) => {
      if (!(wv.supports[i] + sv.supports[i] > 0)) throw new FeaError(`Support ${i + 1} (${describeRegion(sp.region)}) reaches none of the parts. Move the zone onto a part.`);
    });

    // ---- the walls joined where they rest on the solids, and every part held ----
    if (!j.canWall) return give("the finite element core cannot join walls to solid parts");
    const free = j.attachWalls(wv.sc, wv.pos, wv.spots, wv.isFixed, wv.fixedVal, wv.f, wv.idx, wv.val);
    if (free >= 0) throw new FeaError(wv.notHeld(free));
    const rests = j.wallRests();
    const pairs = [...wv.links];
    for (const pr of j.pairs) pairs.push(sv.parts[pr.from], sv.parts[pr.to]);
    for (const r of rests) pairs.push(wv.partOf[r.node], sv.parts[r.part]);
    allHeld(inp, pairs, [...wv.held, ...sv.held]);
    // (for members, the points of their sections' footprints where they rest)
    const spotOf = new Map(wv.spots.map((sp) => [sp.node, sp] as const));
    const at: number[] = [];
    for (const r of rests) {
      const sp = spotOf.get(r.node);
      if (sp && "pts" in sp) for (const q of sp.pts) at.push(q[0], q[1], q[2]);
      else at.push(wv.pos[3 * r.node], wv.pos[3 * r.node + 1], wv.pos[3 * r.node + 2]);
    }
    const restAt = Float64Array.from(at);
    // (walls with members: the nodes before wallNodes are the walls')
    const nWall = wv.wallNodes ?? (members ? 0 : wv.pos.length / 3);
    const wallRests = rests.filter((r) => r.node < nWall).length;

    // ---- solved as one; the walls' movement from the solids' while they are joined ----
    const solved = ss.next({ rests: restAt, by: k.walls && members ? "both" : members ? "members" : "walls" });
    if (solved.done) return give(joinedWhy || "the solid parts could not be solved in tetrahedra");
    if (solved.value.t !== "solved") throw new Error("the solids' study did not give its movement");
    const U = j.wallMoves(solved.value.u);
    // How far the parts turn, the walls' and the solids': past 10° a small-deflection answer is well off and the
    // study is solved all as solids, turning as they bend; between 1° and 10° the walls' answer stands, and is said to
    // be small-deflection (all as solids, the walls in cubes, cost them more than turning does).
    let turn = solved.value.turn;
    for (let n = 0; n < U.length / 6; n++) turn = Math.max(turn, Math.hypot(U[6 * n + 3], U[6 * n + 4], U[6 * n + 5]));
    if (inp.large !== false && turn > LARGE_TURN) return give(`a part turns ${Math.round((turn * 180) / Math.PI)}° (the voxels solve large deflection)`);
    const on = new Int32Array(wv.partOf.length).fill(-1);
    for (const r of rests) on[r.node] = sv.parts[r.part];
    const sr = ss.next(null);
    if (!sr.done) throw new Error("the solids' study asked for more than the mixed study gives");
    if (!sr.value) return give(joinedWhy || "the solid parts could not be solved in tetrahedra");
    // (the solids' model has gone, and with it the walls are back with their own model)
    after = true;
    const wr = ws.next({ U, on });
    if (!wr.done) throw new Error("the walls' study asked for more than the mixed study gives");
    const r = merge(inp, k.thin, sv.parts, wr.value, sr.value, { walls: wallRests, members: rests.length - wallRests }, t0);
    if (inp.large !== false && turn > TURN_LOOK) r.warnings.push(turnWarning(k, turn));
    return r;
  } finally {
    ss.return(null);
    ws.return(undefined as never);
    kept.core?.drop();
  }
}

/**
 * A study of walls and frame members alone, in one model (thinSteps), solved at once in the finite element core; or
 * null where it is better solved all as solids (mixedWhy says why).
 */
export function runThin(inp: StructuralInput, core: FeCore, progress: Progress): StructuralResult | null {
  mixedWhy = "";
  const t0 = now();
  const k = kindsOf(inp);
  if (!k.walls || !k.members || !k.thin.every(Boolean)) throw new Error("runThin solves walls and frame members alone");
  // (buckling is the members' as much as the walls'; air presses on solids)
  if (inp.buckling) return give("buckling of walls and frame members together is solved with the parts all as solids");
  if (inp.loads.some((ld) => ld.t === "air")) return give("air loads go on solid parts");
  const kept: { core: ShellCore | null } = { core: null };
  const ws = thinSteps(inp, progress, kept, k, core);
  try {
    let a = ws.next();
    // (no solid parts to rest on)
    while (!a.done && a.value.t === "probe") a = ws.next({ seats: null });
    if (a.done || a.value.t !== "areas") throw new Error("the walls' and members' study did not ask for its share of the loads");
    const areas = a.value.loads;
    inp.loads.forEach((ld, i) => {
      if (ld.t !== "air" && !(areas[i] > 0)) throw new FeaError(`Load ${i + 1} (${ld.t} on ${describeRegion(ld.region)}) reaches none of the parts. Move the zone onto a part.`);
    });
    const s = ws.next({ shares: inp.loads.map(() => 1) });
    if (s.done || s.value.t !== "solve") throw new Error("the walls' and members' study did not ask to be solved");
    const v = s.value;
    inp.supports.forEach((sp, i) => {
      if (!(v.supports[i] > 0)) throw new FeaError(`Support ${i + 1} (${describeRegion(sp.region)}) reaches none of the parts. Move the zone onto a part.`);
    });
    allHeld(inp, v.links, v.held);
    const free = v.sc.hold(v.isFixed, v.idx, v.val);
    if (free >= 0) throw new FeaError(v.notHeld(free));
    // the loads, what the held freedoms put on the rest, and the held ones where they are held (the core scales them)
    const U = Float64Array.from(v.f);
    const pull = v.sc.heldLoad(v.fixedVal);
    for (let g = 0; g < U.length; g++) U[g] = v.isFixed[g] ? v.sc.scale * v.fixedVal[g] : U[g] + pull[g];
    v.sc.solve(U);
    for (let g = 0; g < U.length; g++) if (v.isFixed[g]) U[g] = v.fixedVal[g];
    let turn = 0;
    for (let n = 0; n < U.length / 6; n++) turn = Math.max(turn, Math.hypot(U[6 * n + 3], U[6 * n + 4], U[6 * n + 5]));
    if (inp.large !== false && turn > LARGE_TURN) return give(`a part turns ${Math.round((turn * 180) / Math.PI)}° (the voxels solve large deflection)`);
    const r = ws.next({ U, on: new Int32Array(U.length / 6).fill(-1) });
    if (!r.done) throw new Error("the walls' and members' study asked for more than it was given");
    const out = r.value;
    out.solve.ms.total = now() - t0;
    if (inp.large !== false && turn > TURN_LOOK) out.warnings.push(turnWarning(k, turn));
    return out;
  } finally {
    ws.return(undefined as never);
    kept.core?.drop();
  }
}

/**
 * A point of a wall's fibre touches a member where it comes within this share of the wall's triangles' mean edge
 * there, and as much again of the wall's thickness, of the member's material. Only where it touches: a plate tied a
 * third of an element past the 20 mm bar it lies on, or past the foot of a post standing on it, came out 7% stiffer.
 */
const TIE_REACH = 0.02;
/** The ties' stiffness, over the walls' own */
const TIE_STIFF = 1e3;

/**
 * Walls and frame members as one side of a study (runMixed with solid parts, runThin alone): the walls as shells
 * (shellSteps) and the members as beams (beamSteps) in one shell model in the core. Each point of a wall's fibre that
 * touches a member is held by a stiff tie to the member's section there (its move only: the wall's face bonded to the
 * member's side, with the member free to shear under it as a solid does; a plate held as one with the section's turn
 * as well kept the member from shearing, and a 20 mm bar under a 40 mm plate came out 8% stiffer than all solid). It
 * asks as the walls do: where the members rest on the solids, each load's share (split between walls and members by
 * area), then to be solved; `kept.core` is the one model.
 */
function* thinSteps(inp: StructuralInput, progress: Progress, kept: { core: ShellCore | null }, k: Kinds, fe: FeCore): Generator<WallAsk, StructuralResult, WallAnswer> {
  const t0 = now();
  const keptW: { core: ShellCore | null } = { core: null },
    keptM: { core: ShellCore | null } = { core: null };
  const ws = shellSteps(inp, progress, keptW, { mine: k.wall });
  const mixM: MemberMix = { mine: k.member, solid: k.thin.map((t) => !t) };
  const ms = beamSteps(inp, progress, keptM, mixM);
  try {
    // the walls are laid first (the members take their triangles' size for where a wall lies along one); the members
    // ask where they rest on the solids; then each side's areas, and its share of each load
    const w = ws.next();
    if (w.done || w.value.t !== "areas") throw new Error("the walls' study did not ask for its share of the loads");
    mixM.wallH = w.value.h;
    let m = ms.next();
    while (!m.done && m.value.t === "probe") m = ms.next(yield m.value);
    if (m.done || m.value.t !== "areas") throw new Error("the members' study did not ask for its share of the loads");
    const aW = w.value.loads,
      aM = m.value.loads;
    const got = yield { t: "areas", loads: aW.map((a, i) => a + aM[i]) };
    if (!("shares" in got)) throw new Error("the mixed study answered the walls' and members' areas with something else");
    const part = (a: number[]) => got.shares.map((sh, i) => (aW[i] + aM[i] > 0 ? (sh * a[i]) / (aW[i] + aM[i]) : 0));
    const w2 = ws.next({ shares: part(aW) });
    if (w2.done || w2.value.t !== "solve") throw new Error("the walls' study did not ask to be solved");
    const m2 = ms.next({ shares: part(aM) });
    if (m2.done || m2.value.t !== "solve") throw new Error("the members' study did not ask to be solved");
    const wv = w2.value,
      mv = m2.value;
    if (!wv.made || !mv.bars || !mv.follow || !keptW.core) throw new Error("the walls and members did not give their models");
    const nw = wv.pos.length / 3,
      n = nw + mv.pos.length / 3;

    // ---- where the walls lie on the members: each point of a wall's fibre through it that touches one ----
    const P = wv.pos,
      tris = wv.made.tris;
    const edge = new Float64Array(nw),
      edges = new Uint32Array(nw);
    for (let t = 0; t < tris.length; t += 3)
      for (let c = 0; c < 3; c++) {
        const a = tris[t + c],
          b = tris[t + ((c + 1) % 3)];
        const l = Math.hypot(P[3 * a] - P[3 * b], P[3 * a + 1] - P[3 * b + 1], P[3 * a + 2] - P[3 * b + 2]);
        edge[a] += l;
        edge[b] += l;
        edges[a]++;
        edges[b]++;
      }
    const ties: { v: number; t: MemberTie }[] = [];
    for (const sp of wv.spots) {
      if ("pts" in sp || !edges[sp.node]) continue;
      const reach = TIE_REACH * (edge[sp.node] / edges[sp.node] + Math.hypot(sp.a[0] - sp.b[0], sp.a[1] - sp.b[1], sp.a[2] - sp.b[2]));
      for (const t of mv.follow(sp.a, sp.b, reach)) ties.push({ v: sp.node, t });
    }
    // the ties' stiffness: well over the walls' own; each fixes a point of a wall's fibre, which moves with the node's
    // move and turn (u + θ × d, d from the node to the point: L = [I | −d×]), to the member's section there (C)
    const kT = TIE_STIFF * keptW.core.scale;
    const lever = (v: number, t: MemberTie): number[] => {
      const d = [t.at[0] - P[3 * v], t.at[1] - P[3 * v + 1], t.at[2] - P[3 * v + 2]];
      return [1, 0, 0, 0, d[2], -d[1], 0, 1, 0, -d[2], 0, d[0], 0, 0, 1, d[1], -d[0], 0];
    };

    // ---- one model: the walls' nodes, then the members' ----
    const isFixed = new Uint8Array(6 * n);
    isFixed.set(wv.isFixed);
    isFixed.set(mv.isFixed, 6 * nw);
    const fixedVal = new Float64Array(6 * n);
    fixedVal.set(wv.fixedVal);
    fixedVal.set(mv.fixedVal, 6 * nw);
    const f = new Float64Array(6 * n);
    f.set(wv.f);
    f.set(mv.f, 6 * nw);
    const idx: number[] = Array.from(wv.idx);
    for (let i = 0; i < mv.idx.length; i += 4) idx.push(mv.idx[i] + nw, mv.idx[i + 1], mv.idx[i + 2] + nw, mv.idx[i + 3]);
    const val: number[] = [...wv.val, ...mv.val];
    /** an entry (and its mirror) between free freedoms; one on a held freedom puts its pull on the free one in the loads */
    const entry = (a: number, r: number, b: number, c: number, x: number) => {
      if (x === 0) return;
      const ga = 6 * a + r,
        gb = 6 * b + c;
      if (!isFixed[ga] && !isFixed[gb]) {
        idx.push(a, r, b, c);
        val.push(x);
      } else if (!isFixed[ga]) f[ga] -= x * fixedVal[gb];
      else if (!isFixed[gb]) f[gb] -= x * fixedVal[ga];
    };
    // each tie: the point's move by the wall node less the member's (L and C), by the stiffness k: k·LᵀL on the node,
    // −k·LᵀC between it and the element's nodes, k·CᵀC between those
    const links: number[] = [];
    const linked = new Set<number>();
    const partLinks = [...wv.links, ...mv.links];
    const partPairs = new Set<number>();
    for (const { v, t } of ties) {
      const ends = [t.n0 + nw, t.n1 + nw];
      for (const q of ends)
        if (!linked.has(v * n + q)) {
          linked.add(v * n + q);
          links.push(v, q);
        }
      const pp = wv.partOf[v] * inp.parts.length + t.part;
      if (!partPairs.has(pp)) {
        partPairs.add(pp);
        partLinks.push(wv.partOf[v], t.part);
      }
      const L = lever(v, t);
      for (let r = 0; r < 6; r++)
        for (let c = r; c < 6; c++) entry(v, r, v, c, kT * (L[r] * L[c] + L[6 + r] * L[6 + c] + L[12 + r] * L[12 + c]));
      for (let e = 0; e < 2; e++)
        for (let r = 0; r < 6; r++)
          for (let c = 0; c < 6; c++) entry(v, r, ends[e], c, -kT * (L[r] * t.C[6 * e + c] + L[6 + r] * t.C[12 + 6 * e + c] + L[12 + r] * t.C[24 + 6 * e + c]));
      for (let e = 0; e < 2; e++)
        for (let g = e; g < 2; g++)
          for (let r = 0; r < 6; r++)
            for (let c = e === g ? r : 0; c < 6; c++) {
              let x = 0;
              for (let i = 0; i < 3; i++) x += t.C[12 * i + 6 * e + r] * t.C[12 * i + 6 * g + c];
              entry(ends[e], r, ends[g], c, kT * x);
            }
    }
    const pos = new Float64Array(3 * n);
    pos.set(wv.pos);
    pos.set(mv.pos, 3 * nw);
    const joins = new Uint32Array(wv.made.links.length + links.length);
    joins.set(wv.made.links);
    joins.set(links, wv.made.links.length);
    kept.core = fe.shells(pos, tris, wv.made.dirs, wv.made.secs, joins, { nodes: Uint32Array.from(mv.bars.nodes, (x) => x + nw), k: mv.bars.k });
    const sc = kept.core;
    if (!sc) throw new Error("the finite element core cannot model walls and frame members together");
    const partOf = new Int32Array(n);
    partOf.set(wv.partOf);
    partOf.set(mv.partOf, nw);
    const solved = yield {
      t: "solve",
      sc,
      pos,
      isFixed,
      fixedVal,
      f,
      idx: Uint32Array.from(idx),
      val: Float64Array.from(val),
      spots: [...wv.spots, ...mv.spots.map((sp) => ({ ...sp, node: sp.node + nw }))],
      notHeld: (dof: number) => (dof < 6 * nw ? wv.notHeld(dof) : mv.notHeld(dof - 6 * nw)),
      partOf,
      links: partLinks,
      held: [...new Set([...wv.held, ...mv.held])],
      supports: wv.supports.map((c, i) => c + mv.supports[i]),
      wallNodes: nw,
    };
    if (!("U" in solved)) throw new Error("the mixed study answered the walls' and members' solve with something else");

    // ---- each side's movement, and where it rests (a wall node on a member as on that part) ----
    const onW = solved.on.slice(0, nw),
      onM = solved.on.slice(nw);
    for (const { v, t } of ties) if (onW[v] < 0) onW[v] = t.part;
    // the forces the ties carry at their nodes (k·(the wall's move and turn less the section's) at the wall's node, less
    // Cᵀ of it at the member's), each side's to add to what its own elements carry
    const forces = new Float64Array(6 * n);
    const U = solved.U;
    const gap = new Float64Array(3);
    for (const { v, t } of ties) {
      const ends = [t.n0 + nw, t.n1 + nw];
      const L = lever(v, t);
      for (let i = 0; i < 3; i++) {
        let x = 0;
        for (let c = 0; c < 6; c++) x += L[6 * i + c] * U[6 * v + c];
        for (let e = 0; e < 2; e++) for (let c = 0; c < 6; c++) x -= t.C[12 * i + 6 * e + c] * U[6 * ends[e] + c];
        gap[i] = kT * x;
      }
      for (let c = 0; c < 6; c++) forces[6 * v + c] += L[c] * gap[0] + L[6 + c] * gap[1] + L[12 + c] * gap[2];
      for (let e = 0; e < 2; e++) for (let c = 0; c < 6; c++) for (let i = 0; i < 3; i++) forces[6 * ends[e] + c] -= t.C[12 * i + 6 * e + c] * gap[i];
    }
    // (the walls' own solve, for a buckling check: with the members on them as they are)
    const solveW = (x: Float64Array) => {
      const X = new Float64Array(6 * n);
      X.set(x);
      sc.solve(X);
      x.set(X.subarray(0, 6 * nw));
    };
    const wr = ws.next({ U: U.slice(0, 6 * nw), on: onW, solve: solveW, forces: forces.slice(0, 6 * nw) });
    if (!wr.done) throw new Error("the walls' study asked for more than it was given");
    const mr = ms.next({ U: U.slice(6 * nw), on: onM, forces: forces.slice(6 * nw) });
    if (!mr.done) throw new Error("the members' study asked for more than it was given");
    return mergeThin(inp, k, wr.value, mr.value, new Set(ties.map((t) => t.v)).size, t0);
  } finally {
    ws.return(undefined as never);
    ms.return(undefined as never);
    keptW.core?.drop();
    keptM.core?.drop();
  }
}

const add3 = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
/** a and b weighed by wa and wb (either, where the other weighs nothing) */
const between = (a: V3, wa: number, b: V3, wb: number): V3 => (!(wb > 0) ? a : !(wa > 0) ? b : [(a[0] * wa + b[0] * wb) / (wa + wb), (a[1] * wa + b[1] * wb) / (wa + wb), (a[2] * wa + b[2] * wb) / (wa + wb)]);
const span2 = (a: [number, number], b: [number, number]): [number, number] => [Math.min(a[0], b[0]), Math.max(a[1], b[1])];

/**
 * Two sides' results as one, for what they share: each support and load on both, the sums, the extremes, the ranges,
 * the warnings and the joints; the rest as `main` has it (its parts and materials for the caller to put together).
 */
function both(main: StructuralResult, o: StructuralResult, t0: number): StructuralResult {
  const supports = main.supports.map((b, i) => {
    const a = o.supports[i];
    const markers = new Float32Array(b.markers.length + a.markers.length);
    markers.set(b.markers);
    markers.set(a.markers, b.markers.length);
    const { narrow, ...first } = b.nodes ? b : a;
    // (held on both sides, it holds more than a line or a point)
    return { ...first, ...(narrow && !(a.nodes && b.nodes) ? { narrow } : {}), at: between(b.at, b.nodes, a.at, a.nodes), nodes: a.nodes + b.nodes, reaction: add3(a.reaction, b.reaction), markers };
  });
  const loads = main.loads.map((b, i) => {
    const a = o.loads[i];
    if (!a || !a.nodes) return b;
    if (!b.nodes) return a;
    const vector = add3(a.vector, b.vector);
    return { ...b, at: between(b.at, b.area, a.at, a.area), vector, magnitude: b.kind === "torque" ? Math.abs(a.magnitude) + Math.abs(b.magnitude) : Math.hypot(...vector), area: a.area + b.area, nodes: a.nodes + b.nodes };
  });
  const gravity = !o.gravity ? main.gravity : !main.gravity ? o.gravity : { vector: add3(o.gravity.vector, main.gravity.vector), at: between(o.gravity.at, Math.hypot(...o.gravity.vector), main.gravity.at, Math.hypot(...main.gravity.vector)) };
  const applied = add3(o.applied, main.applied);
  const reaction = add3(o.reaction, main.reaction);
  const aMag = Math.hypot(...applied);
  const glued = [...(main.glued ?? []), ...(o.glued ?? [])];
  return {
    ...main,
    mesh: { ...main.mesh, elements: main.mesh.elements + o.mesh.elements, nodes: main.mesh.nodes + o.mesh.nodes, dofs: main.mesh.dofs + o.mesh.dofs },
    solve: {
      ...main.solve,
      residual: Math.max(main.solve.residual, o.solve.residual),
      converged: main.solve.converged && o.solve.converged,
      ms: { ...main.solve.ms, mesh: main.solve.ms.mesh + o.solve.ms.mesh, setup: main.solve.ms.setup + o.solve.ms.setup, post: main.solve.ms.post + o.solve.ms.post, total: now() - t0 },
    },
    maxDisp: o.maxDisp.value > main.maxDisp.value ? o.maxDisp : main.maxDisp,
    maxStress: o.maxStress.value > main.maxStress.value ? o.maxStress : main.maxStress,
    maxStrain: Math.abs(o.maxStrain.value) > Math.abs(main.maxStrain.value) ? o.maxStrain : main.maxStrain,
    minSafety: o.minSafety.value < main.minSafety.value ? o.minSafety : main.minSafety,
    hotSpots: [...main.hotSpots, ...o.hotSpots].sort((a, b) => a.safety - b.safety).slice(0, 5),
    applied,
    reaction,
    equilibrium: aMag > 1e-9 ? Math.hypot(...add3(applied, reaction)) / aMag : 0,
    mass: main.mass + o.mass,
    volume: main.volume + o.volume,
    loads,
    supports,
    gravity,
    ranges: {
      stress: span2(main.ranges.stress, o.ranges.stress),
      disp: span2(main.ranges.disp, o.ranges.disp),
      strain: span2(main.ranges.strain, o.ranges.strain),
      safety: span2(main.ranges.safety, o.ranges.safety),
    },
    warnings: [...new Set([...main.warnings, ...o.warnings])],
    ...(glued.length ? { glued } : {}),
  };
}

/** The walls' or members' result (w, every part listed, the solids' empty) and the solids' (s, their parts in turn, `ks` their places in the input) as one. */
function merge(inp: StructuralInput, thin: boolean[], ks: number[], w: StructuralResult, s: StructuralResult, rests: { walls: number; members: number }, t0: number): StructuralResult {
  const solidAt = new Map(ks.map((k, i) => [k, i] as const));
  const usedBySolid = (i: number) => inp.parts.some((p, k) => !thin[k] && p.material === i);
  const notes = [...(w.shells?.notes ?? []), ...(rests.walls ? [`the walls rest on the solid parts at ${rests.walls} of their points, each following the solid there as one`] : [])];
  const beamNotes = [...(w.beams?.notes ?? []), ...(rests.members ? [`the members rest on the solid parts at ${rests.members} of their nodes, each following the part there as one, fitted to where its section's end and its sides rest on the part`] : [])];
  return {
    ...both(s, w, t0),
    label: inp.label,
    parts: inp.parts.map((_, k) => (thin[k] ? w.parts[k] : s.parts[solidAt.get(k)!])),
    materials: inp.materials.map((_, i) => (usedBySolid(i) ? s.materials[i] : w.materials[i])),
    ...(w.shells ? { shells: { ...w.shells, notes } } : {}),
    ...(w.beams ? { beams: { ...w.beams, notes: beamNotes } } : {}),
  };
}

/** The walls' result (w) and the members' (m), each listing every part, as one; `tied` wall nodes rest on the members. */
function mergeThin(inp: StructuralInput, k: Kinds, w: StructuralResult, m: StructuralResult, tied: number, t0: number): StructuralResult {
  const usedByWall = (i: number) => inp.parts.some((p, j) => k.wall[j] && p.material === i);
  return {
    ...both(w, m, t0),
    label: inp.label,
    parts: inp.parts.map((_, j) => (k.member[j] ? m.parts[j] : w.parts[j])),
    materials: inp.materials.map((_, i) => (usedByWall(i) ? w.materials[i] : m.materials[i])),
    ...(w.shells ? { shells: w.shells } : {}),
    ...(m.beams ? { beams: { ...m.beams, notes: [...m.beams.notes, `the walls lie on the members at ${tied.toLocaleString("en")} of their points, each where it touches held to the member's section there as one`] } } : {}),
  };
}
