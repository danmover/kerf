// A strength study of thin walls or frame members with solid parts, in one model (stage 5.5). The walls are solved as
// shells in the middle of their material (shells.ts, shellSteps), frame members as beams (beams.ts, beamSteps), and
// the solid parts in quadratic tetrahedra on their own shapes (tetStructural.ts, joinedSteps). Where a wall rests on a
// solid, standing on it, lying on it or carried on from its face, it follows the solid there as a rigid body
// (crates/kerf-fe/src/tet/walls.rs), as does a member where its section rests on one (pushed into a socket, standing
// on a face); the rest of the walls or members are solved inside each step of the solids' solve, so the two are one
// model. Each side takes its share of each load by the area of the load's region on it, a support holds whichever
// side it reaches, and the results are put back together part by part.

import type { FeCore, ShellCore } from "./core";
import { describeRegion } from "../spec";
import { beamSteps } from "./beams";
import { shellSteps, type WallAnswer, type WallAsk } from "./shells";
import { FeaError, LARGE_TURN, type Progress, type StructuralInput, type StructuralResult } from "./structural";
import { joinedSteps, joinedWhy, TURN_LOOK } from "./tetStructural";
import type { V3 } from "./voxel";

const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

/** Why the last runMixed left its study to be solved all as solids ("" where it did not). */
export let mixedWhy = "";
const give = (why: string): null => {
  mixedWhy = why;
  return null;
};

/**
 * The study with its walls (the parts with `shell`) solved as shells, or its frame members (the parts with `beam`) as
 * beams, and its other parts as solids, joined where the walls or members rest on them; or null where the solids'
 * side cannot be solved so here (mixedWhy says why), for the study to be solved all as solids. A wall that cannot be
 * modelled as one throws ShellFallback, as with walls alone.
 */
export function runMixed(inp: StructuralInput, core: FeCore, progress: Progress): StructuralResult | null {
  mixedWhy = "";
  const t0 = now();
  const members = inp.parts.some((p) => !!p.beam);
  const wall = inp.parts.map((p) => (members ? !!p.beam : !!p.shell));
  // the walls set up first (to 0.4 of theirs), the solids, then the walls' stresses (from 0.6 of theirs); members are
  // set up once the solids are meshed, as they ask where they rest on them (quick: the progress waits for the solids)
  let after = false;
  let shown = 0;
  const span = (a: number, b: number, f: number) => a + (b - a) * Math.min(1, Math.max(0, f));
  const onward: Progress = (stage, f, info) => progress(stage, (shown = Math.max(shown, f)), info);
  const wallProgress: Progress = (stage, f, info) => onward(stage, after ? span(0.94, 1, (f - 0.6) / 0.4) : span(0, 0.2, f / 0.4), info);
  const solidProgress: Progress = (stage, f, info) => onward(stage, span(0.2, 0.94, f), info);
  const kept: { core: ShellCore | null } = { core: null };
  const ws: Generator<WallAsk, StructuralResult, WallAnswer> = members ? beamSteps(inp, wallProgress, kept, { mine: wall }) : shellSteps(inp, wallProgress, kept, { mine: wall });
  const ss = joinedSteps(inp, core, solidProgress, { mine: wall.map((w) => !w) });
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
    const root = inp.parts.map((_, k) => k);
    const find = (k: number): number => (root[k] === k ? k : (root[k] = find(root[k])));
    const join = (a: number, b: number) => {
      root[find(a)] = find(b);
    };
    for (let i = 0; i < wv.links.length; i += 2) join(wv.links[i], wv.links[i + 1]);
    for (const pr of j.pairs) join(sv.parts[pr.from], sv.parts[pr.to]);
    for (const r of rests) join(wv.partOf[r.node], sv.parts[r.part]);
    const heldRoots = new Set([...wv.held, ...sv.held].map(find));
    const loose = inp.parts.filter((_, k) => !heldRoots.has(find(k))).map((p) => p.name);
    if (loose.length) {
      const many = loose.length > 1;
      throw new FeaError(`${loose.join(", ")} ${many ? "are" : "is"} not held: nothing holds ${many ? "them" : "it"}, and ${many ? "they do" : "it does"} not touch a part that is held. Hold ${many ? "them" : "it"} too.`);
    }
    // (for members, the points of their sections' footprints where they rest)
    const spotOf = new Map(wv.spots.map((sp) => [sp.node, sp] as const));
    const at: number[] = [];
    for (const r of rests) {
      const sp = spotOf.get(r.node);
      if (members && sp && "pts" in sp) for (const q of sp.pts) at.push(q[0], q[1], q[2]);
      else at.push(wv.pos[3 * r.node], wv.pos[3 * r.node + 1], wv.pos[3 * r.node + 2]);
    }
    const restAt = Float64Array.from(at);

    // ---- solved as one; the walls' movement from the solids' while they are joined ----
    const solved = ss.next({ rests: restAt, by: members ? "members" : "walls" });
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
    const r = merge(inp, wall, sv.parts, wr.value, sr.value, rests.length, t0);
    if (inp.large !== false && turn > TURN_LOOK)
      r.warnings.push(
        members
          ? `Parts turn up to ${Math.max(1, Math.round((turn * 180) / Math.PI))}° under the loads, and the frame members with them are solved for small deflection: rough where a member is pulled as it bends. large_deflection: true solves it with the parts turning as they bend (all as solids).`
          : `Parts turn up to ${Math.max(1, Math.round((turn * 180) / Math.PI))}° under the loads, and the walls with them are solved for small deflection: rough where a wall stretches as it bends, as a plate held all round and pushed in does. large_deflection: true solves it with the parts turning as they bend (all as solids).`,
      );
    return r;
  } finally {
    ss.return(null);
    ws.return(undefined as never);
    kept.core?.drop();
  }
}

const add3 = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
/** a and b weighed by wa and wb (either, where the other weighs nothing) */
const between = (a: V3, wa: number, b: V3, wb: number): V3 => (!(wb > 0) ? a : !(wa > 0) ? b : [(a[0] * wa + b[0] * wb) / (wa + wb), (a[1] * wa + b[1] * wb) / (wa + wb), (a[2] * wa + b[2] * wb) / (wa + wb)]);
const span2 = (a: [number, number], b: [number, number]): [number, number] => [Math.min(a[0], b[0]), Math.max(a[1], b[1])];

/** The walls' result (w, every part listed, the solids' empty) and the solids' (s, their parts in turn, `ks` their places in the input) as one. */
function merge(inp: StructuralInput, wall: boolean[], ks: number[], w: StructuralResult, s: StructuralResult, rests: number, t0: number): StructuralResult {
  const solidAt = new Map(ks.map((k, i) => [k, i] as const));
  const parts = inp.parts.map((_, k) => (wall[k] ? w.parts[k] : s.parts[solidAt.get(k)!]));
  const supports = s.supports.map((b, i) => {
    const a = w.supports[i];
    const markers = new Float32Array(b.markers.length + a.markers.length);
    markers.set(b.markers);
    markers.set(a.markers, b.markers.length);
    const { narrow, ...main } = b.nodes ? b : a;
    // (held on both sides, it holds more than a line or a point)
    return { ...main, ...(narrow && !(a.nodes && b.nodes) ? { narrow } : {}), at: between(b.at, b.nodes, a.at, a.nodes), nodes: a.nodes + b.nodes, reaction: add3(a.reaction, b.reaction), markers };
  });
  const loads = s.loads.map((b, i) => {
    const a = w.loads[i];
    if (!a || !a.nodes) return b;
    if (!b.nodes) return a;
    const vector = add3(a.vector, b.vector);
    return { ...b, at: between(b.at, b.area, a.at, a.area), vector, magnitude: b.kind === "torque" ? Math.abs(a.magnitude) + Math.abs(b.magnitude) : Math.hypot(...vector), area: a.area + b.area, nodes: a.nodes + b.nodes };
  });
  const gravity = !w.gravity ? s.gravity : !s.gravity ? w.gravity : { vector: add3(w.gravity.vector, s.gravity.vector), at: between(w.gravity.at, Math.hypot(...w.gravity.vector), s.gravity.at, Math.hypot(...s.gravity.vector)) };
  const applied = add3(w.applied, s.applied);
  const reaction = add3(w.reaction, s.reaction);
  const aMag = Math.hypot(...applied);
  const ranges: StructuralResult["ranges"] = {
    stress: span2(s.ranges.stress, w.ranges.stress),
    disp: span2(s.ranges.disp, w.ranges.disp),
    strain: span2(s.ranges.strain, w.ranges.strain),
    safety: span2(s.ranges.safety, w.ranges.safety),
  };
  const usedBySolid = (i: number) => inp.parts.some((p, k) => !wall[k] && p.material === i);
  const glued = [...(s.glued ?? []), ...(w.glued ?? [])];
  const notes = [...(w.shells?.notes ?? []), `the walls rest on the solid parts at ${rests} of their points, each following the solid there as one`];
  const beamNotes = [...(w.beams?.notes ?? []), `the members rest on the solid parts at ${rests} of their nodes, each following the part there as one, fitted to where its section's end and its sides rest on the part`];
  return {
    ...s,
    label: inp.label,
    mesh: { ...s.mesh, elements: s.mesh.elements + w.mesh.elements, nodes: s.mesh.nodes + w.mesh.nodes, dofs: s.mesh.dofs + w.mesh.dofs },
    solve: {
      ...s.solve,
      residual: Math.max(s.solve.residual, w.solve.residual),
      converged: s.solve.converged && w.solve.converged,
      ms: { ...s.solve.ms, mesh: s.solve.ms.mesh + w.solve.ms.mesh, setup: s.solve.ms.setup + w.solve.ms.setup, post: s.solve.ms.post + w.solve.ms.post, total: now() - t0 },
    },
    maxDisp: w.maxDisp.value > s.maxDisp.value ? w.maxDisp : s.maxDisp,
    maxStress: w.maxStress.value > s.maxStress.value ? w.maxStress : s.maxStress,
    maxStrain: Math.abs(w.maxStrain.value) > Math.abs(s.maxStrain.value) ? w.maxStrain : s.maxStrain,
    minSafety: w.minSafety.value < s.minSafety.value ? w.minSafety : s.minSafety,
    hotSpots: [...s.hotSpots, ...w.hotSpots].sort((a, b) => a.safety - b.safety).slice(0, 5),
    applied,
    reaction,
    equilibrium: aMag > 1e-9 ? Math.hypot(...add3(applied, reaction)) / aMag : 0,
    mass: s.mass + w.mass,
    volume: s.volume + w.volume,
    loads,
    supports,
    gravity,
    parts,
    ranges,
    warnings: [...new Set([...s.warnings, ...w.warnings])],
    materials: inp.materials.map((_, i) => (usedBySolid(i) ? s.materials[i] : w.materials[i])),
    ...(glued.length ? { glued } : {}),
    ...(w.shells ? { shells: { ...w.shells, notes } } : {}),
    ...(w.beams ? { beams: { ...w.beams, notes: beamNotes } } : {}),
  };
}
