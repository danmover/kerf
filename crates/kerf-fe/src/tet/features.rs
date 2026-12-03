//! The part's edges and corners kept sharp in a stuffed mesh. Stuffing puts every boundary node on the surface, but a
//! boundary triangle can have corners on two faces at once and so cut across the edge between them, leaving it
//! bevelled. Here each boundary node that such a triangle joins across an edge moves onto the edge (the corner where
//! three faces meet first), so the mesh's boundary keeps to the part's faces: a load or a support on a face covers
//! all of it, and a stress at an edge or corner is read where it is. A move that would turn a tetrahedron flat
//! (any dihedral angle under `min_angle`) is not made; where neither end of such an edge can move, the edge is split
//! instead, by a new node on the part's edge (the tetrahedra round it each cut in two), so the mesh does not shave a
//! wedge off the part there; only where that too would turn one flat does the edge stay bevelled.

use super::fx::{map, FxMap};
use super::par;
use crate::pool::Out;

use super::stuff::{dihedrals, volume6, TetMesh, NONE, SHAPED};
use super::surface::Surface;

/// The faces a boundary node lies on (one inside a face, two on an edge, more at a corner), NONE-padded.
pub type FaceSet = [u32; 4];

pub struct SnapReport {
    pub corners: usize,
    pub corners_missed: usize,
    pub edge_nodes: usize,
    /// gaps filled over and edges split where no node could move onto the part's edge
    pub filled: usize,
    /// boundary edges still joining two faces across the part's edge between them
    pub crossing: usize,
}

#[inline]
fn has(s: &FaceSet, f: u32) -> bool {
    f != NONE && s.contains(&f)
}
#[inline]
fn meets(a: &FaceSet, b: &FaceSet) -> bool {
    a.iter().any(|&f| has(b, f))
}

fn closest_on_segment(p: [f64; 3], a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    let ab = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    let ap = [p[0] - a[0], p[1] - a[1], p[2] - a[2]];
    let l = ab[0] * ab[0] + ab[1] * ab[1] + ab[2] * ab[2];
    let t = if l > 0.0 { ((ap[0] * ab[0] + ap[1] * ab[1] + ap[2] * ab[2]) / l).clamp(0.0, 1.0) } else { 0.0 };
    [a[0] + t * ab[0], a[1] + t * ab[1], a[2] + t * ab[2]]
}

fn d2(a: [f64; 3], b: [f64; 3]) -> f64 {
    (a[0] - b[0]).powi(2) + (a[1] - b[1]).powi(2) + (a[2] - b[2]).powi(2)
}

/// Moves boundary nodes onto the surface's edges and corners (`face`: each surface triangle's face), returning each
/// node's faces.
pub fn snap(m: &mut TetMesh, s: &Surface, face: &[u32], min_angle: f64) -> (Vec<FaceSet>, SnapReport) {
    // the surface's edges between faces, by the pair of faces, and its corners (points on three faces or more)
    let mut edge_tris: FxMap<(u32, u32), Vec<u32>> = map(2 * s.t.len());
    for (k, t) in s.t.iter().enumerate() {
        for (a, b) in [(t[0], t[1]), (t[1], t[2]), (t[2], t[0])] {
            edge_tris.entry((a.min(b), a.max(b))).or_default().push(k as u32);
        }
    }
    let mut curves: FxMap<(u32, u32), Vec<(u32, u32)>> = FxMap::default();
    let mut point_faces: FxMap<u32, Vec<u32>> = FxMap::default();
    for (&(a, b), tris) in &edge_tris {
        let mut fs: Vec<u32> = tris.iter().map(|&t| face[t as usize]).collect();
        fs.sort_unstable();
        fs.dedup();
        if fs.len() >= 2 {
            curves.entry((fs[0], fs[1])).or_default().push((a, b));
        }
        for &v in &[a, b] {
            let e = point_faces.entry(v).or_default();
            for &f in &fs {
                if !e.contains(&f) {
                    e.push(f);
                }
            }
        }
    }
    let corners: Vec<(u32, Vec<u32>)> = {
        let mut c: Vec<(u32, Vec<u32>)> = point_faces.into_iter().filter(|(_, f)| f.len() >= 3).collect();
        c.sort_unstable_by_key(|x| x.0);
        c
    };

    // the mesh's tetrahedra round each node, and its boundary
    let n = m.nodes.len();
    let mut round = rounds(m);
    let (mut bedges, mut on_boundary) = boundary_of(m);

    let mut fset: Vec<FaceSet> = (0..n)
        .map(|v| {
            let t = m.tri[v];
            if on_boundary[v] && t != NONE {
                [face[t as usize], NONE, NONE, NONE]
            } else {
                [NONE; 4]
            }
        })
        .collect();
    let mut locked = vec![false; n];

    // whether v can move to q: every tetrahedron round it keeps its turn and its angles
    let ok = |m: &TetMesh, round: &Vec<Vec<u32>>, v: u32, q: [f64; 3]| -> bool {
        round[v as usize].iter().all(|&k| {
            let t = m.tets[k as usize];
            let p = t.map(|i| if i == v { q } else { m.nodes[i as usize] });
            volume6(p[0], p[1], p[2], p[3]) > 0.0 && dihedrals(p).0 >= min_angle
        })
    };

    let mut report = SnapReport { corners: 0, corners_missed: 0, edge_nodes: 0, filled: 0, crossing: 0 };
    let h = m.h;
    // corners: the nearest boundary node on one of its faces that can move there
    let bnodes: Vec<u32> = (0..n as u32).filter(|&v| on_boundary[v as usize] && fset[v as usize][0] != NONE).collect();
    for (cv, cf) in &corners {
        let c = s.p[*cv as usize];
        let mut near: Vec<(f64, u32)> = bnodes.iter().filter(|&&v| !locked[v as usize] && cf.contains(&fset[v as usize][0])).map(|&v| (d2(m.nodes[v as usize], c), v)).filter(|x| x.0 < h * h).collect();
        near.sort_by(|a, b| a.0.total_cmp(&b.0));
        let mut done = false;
        for (_, v) in near {
            if ok(m, &round, v, c) {
                m.nodes[v as usize] = c;
                let mut fs = [NONE; 4];
                for (i, &f) in cf.iter().take(4).enumerate() {
                    fs[i] = f;
                }
                fset[v as usize] = fs;
                locked[v as usize] = true;
                done = true;
                break;
            }
        }
        if done {
            report.corners += 1;
        } else {
            report.corners_missed += 1;
        }
    }

    // edges: a boundary edge joining two faces with nothing between them moves one end onto the curve between them
    // (the point nearest p on the curve between faces a and b, and a surface triangle there on face a)
    let closest_at = |p: [f64; 3], a: u32, b: u32| -> Option<([f64; 3], u32)> {
        let key = (a.min(b), a.max(b));
        curves.get(&key).map(|segs| {
            let mut best = (f64::INFINITY, p, (segs[0].0, segs[0].1));
            for &(i, j) in segs {
                let q = closest_on_segment(p, s.p[i as usize], s.p[j as usize]);
                let d = d2(p, q);
                if d < best.0 {
                    best = (d, q, (i, j));
                }
            }
            let (i, j) = best.2;
            let tris = &edge_tris[&(i.min(j), i.max(j))];
            let t = tris.iter().copied().find(|&t| face[t as usize] == a).unwrap_or(tris[0]);
            (best.1, t)
        })
    };
    let closest = |p: [f64; 3], a: u32, b: u32| closest_at(p, a, b).map(|x| x.0);
    // the first pair of faces, one of each node's, with a curve between them
    let pair_of = |fu: &FaceSet, fw: &FaceSet| -> Option<(u32, u32)> {
        for &a in fu.iter().filter(|&&f| f != NONE) {
            for &b in fw.iter().filter(|&&f| f != NONE) {
                if curves.contains_key(&(a.min(b), a.max(b))) {
                    return Some((a, b));
                }
            }
        }
        None
    };
    // Rounds: the moves; then each edge still across, filled over or split; then the moves again round what changed.
    let mut stale = false;
    for round_no in 0..4 {
        if round_no > 0 {
            round = rounds(m);
            (bedges, on_boundary) = boundary_of(m);
            stale = false;
        }
        for _pass in 0..4 {
            let mut moved = 0;
            for &(u, w) in &bedges {
                let (fu, fw) = (fset[u as usize], fset[w as usize]);
                if fu[0] == NONE || fw[0] == NONE || meets(&fu, &fw) {
                    continue;
                }
                // the faces on either side: the first pair with a curve between them
                let Some((a, b)) = pair_of(&fu, &fw) else { continue };
                let mut tries: Vec<(f64, u32, [f64; 3])> = Vec::new();
                for v in [u, w] {
                    if locked[v as usize] {
                        continue;
                    }
                    if let Some(q) = closest(m.nodes[v as usize], a, b) {
                        tries.push((d2(m.nodes[v as usize], q), v, q));
                    }
                }
                tries.sort_by(|x, y| x.0.total_cmp(&y.0));
                for (_, v, q) in tries {
                    if ok(m, &round, v, q) {
                        m.nodes[v as usize] = q;
                        fset[v as usize] = [a.min(b), a.max(b), NONE, NONE];
                        locked[v as usize] = true;
                        moved += 1;
                        break;
                    }
                }
            }
            report.edge_nodes += moved;
            if moved == 0 {
                break;
            }
        }
        let across: Vec<(u32, u32)> = bedges.iter().copied().filter(|&(u, w)| crosses(&fset, u, w)).collect();
        if across.is_empty() {
            break;
        }
        let mut changed = 0;
        let mut touched = vec![false; m.nodes.len()];
        // Filled over: the two boundary faces on such an edge can leave a gap between them and the part's faces where
        // the mesh cuts a convex edge or corner short; the tetrahedron of their four corners fills it, when it lies
        // outside the mesh, keeps its angles, and its faces open onto nothing but the gap.
        // the faces as the mesh has them now (the ears below are new tetrahedra past these)
        let faces = Faces { n0: m.tets.len() };
        for &(u, w) in &across {
            if touched[u as usize] || touched[w as usize] {
                continue;
            }
            if let Some(t) = ear(m, faces, &round, &fset, u, w, min_angle) {
                let k = m.tets.len() as u32;
                m.tets.push(t);
                m.class.push(SHAPED);
                for &v in &t {
                    round[v as usize].push(k);
                    touched[v as usize] = true;
                }
                changed += 1;
            }
        }
        // Split: a new node on the curve, near the edge's middle, each tetrahedron round the edge cut in two there.
        for &(u, w) in &across {
            if touched[u as usize] || touched[w as usize] {
                continue;
            }
            let (fu, fw) = (fset[u as usize], fset[w as usize]);
            let Some((a, b)) = pair_of(&fu, &fw) else { continue };
            let (pu, pw) = (m.nodes[u as usize], m.nodes[w as usize]);
            let mid = [(pu[0] + pw[0]) / 2.0, (pu[1] + pw[1]) / 2.0, (pu[2] + pw[2]) / 2.0];
            let Some((q, tri)) = closest_at(mid, a, b) else { continue };
            let around: Vec<u32> = round[u as usize].iter().copied().filter(|&k| m.tets[k as usize].contains(&w)).collect();
            if around.is_empty() {
                continue;
            }
            let fine = |p: [[f64; 3]; 4]| volume6(p[0], p[1], p[2], p[3]) > 0.0 && dihedrals(p).0 >= min_angle;
            if !around.iter().all(|&k| {
                let t = m.tets[k as usize];
                fine(t.map(|i| if i == w { q } else { m.nodes[i as usize] })) && fine(t.map(|i| if i == u { q } else { m.nodes[i as usize] }))
            }) {
                continue;
            }
            let nv = m.nodes.len() as u32;
            m.nodes.push(q);
            m.tri.push(tri);
            fset.push([a.min(b), a.max(b), NONE, NONE]);
            locked.push(true);
            on_boundary.push(true);
            touched.push(true);
            round.push(Vec::new());
            for &k in &around {
                let t = m.tets[k as usize];
                m.tets[k as usize] = t.map(|i| if i == w { nv } else { i });
                m.class[k as usize] = SHAPED;
                let j = m.tets.len() as u32;
                m.tets.push(t.map(|i| if i == u { nv } else { i }));
                m.class.push(SHAPED);
                // k now has the new node for w, j has it for u
                round[w as usize].retain(|&x| x != k);
                round[nv as usize].extend([k, j]);
                for &i in &t {
                    if i != u {
                        round[i as usize].push(j);
                    }
                }
            }
            touched[u as usize] = true;
            touched[w as usize] = true;
            report.edge_nodes += 1;
            changed += 1;
        }
        report.filled += changed;
        stale = changed > 0;
        if !stale {
            break;
        }
    }
    if stale {
        bedges = boundary_of(m).0;
    }
    report.crossing = bedges.iter().filter(|&&(u, w)| crosses(&fset, u, w)).count();
    (fset, report)
}

/// Whether a boundary edge joins two faces across the part's edge between them (its ends on no face in common).
fn crosses(fset: &[FaceSet], u: u32, w: u32) -> bool {
    let (fu, fw) = (fset[u as usize], fset[w as usize]);
    fu[0] != NONE && fw[0] != NONE && !meets(&fu, &fw)
}

/// The tetrahedra round each node.
fn rounds(m: &TetMesh) -> Vec<Vec<u32>> {
    let mut round: Vec<Vec<u32>> = vec![Vec::new(); m.nodes.len()];
    for (k, t) in m.tets.iter().enumerate() {
        for &v in t {
            round[v as usize].push(k as u32);
        }
    }
    round
}

/// The faces of a tetrahedron [a, b, c, d] of positive volume, each turned to face out of it.
fn outward(t: [u32; 4]) -> [[u32; 3]; 4] {
    [[t[1], t[2], t[3]], [t[0], t[3], t[2]], [t[0], t[1], t[3]], [t[0], t[2], t[1]]]
}

/// The mesh's faces as its first n0 tetrahedra have them.
#[derive(Clone, Copy)]
struct Faces {
    n0: usize,
}

impl Faces {
    /// Face `key` (its corners sorted): how many of the tetrahedra have it and, from the first that does, the face
    /// turned out of it; none where none has it. From the tetrahedra round its first corner (`round`, each list in
    /// order), not a map of every face.
    fn get(&self, m: &TetMesh, round: &[Vec<u32>], key: &[u32; 3]) -> Option<(u32, [u32; 3])> {
        let mut found: Option<(u32, [u32; 3])> = None;
        for &k in &round[key[0] as usize] {
            if k as usize >= self.n0 {
                continue;
            }
            let t = m.tets[k as usize];
            for f in outward(t) {
                let mut s = f;
                s.sort_unstable();
                if s == *key {
                    match &mut found {
                        Some(e) => e.0 += 1,
                        None => found = Some((1, f)),
                    }
                }
            }
        }
        found
    }
}

fn normal(m: &TetMesh, f: [u32; 3]) -> [f64; 3] {
    let (a, b, c) = (m.nodes[f[0] as usize], m.nodes[f[1] as usize], m.nodes[f[2] as usize]);
    let (u, v) = ([b[0] - a[0], b[1] - a[1], b[2] - a[2]], [c[0] - a[0], c[1] - a[1], c[2] - a[2]]);
    [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]]
}

/// The tetrahedron that fills the gap over a boundary edge (u, w) across the part's edge: the four corners of the
/// two boundary faces on it, when each face's far corner is outside the other, the tetrahedron keeps its angles, no
/// node of the mesh round it is inside it, each of its faces is new or a boundary face it closes (with it outside
/// that face), and its one new edge does not cross the part's edge itself.
fn ear(m: &TetMesh, faces: Faces, round: &[Vec<u32>], fset: &[FaceSet], u: u32, w: u32, min_angle: f64) -> Option<[u32; 4]> {
    // the two boundary faces on the edge
    let mut on: Vec<[u32; 3]> = Vec::new();
    for &k in &round[u as usize] {
        let t = m.tets[k as usize];
        if !t.contains(&w) {
            continue;
        }
        for f in outward(t) {
            if f.contains(&u) && f.contains(&w) {
                let mut key = f;
                key.sort_unstable();
                if faces.get(m, round, &key).is_some_and(|e| e.0 == 1) {
                    on.push(f);
                }
            }
        }
    }
    if on.len() != 2 {
        return None;
    }
    let other = |f: [u32; 3]| f.into_iter().find(|&v| v != u && v != w).unwrap();
    let (x, y) = (other(on[0]), other(on[1]));
    if x == y || crosses(fset, x, y) {
        return None;
    }
    let p = |v: u32| m.nodes[v as usize];
    let ahead = |f: [u32; 3], v: u32| {
        let n = normal(m, f);
        let (a, q) = (p(f[0]), p(v));
        n[0] * (q[0] - a[0]) + n[1] * (q[1] - a[1]) + n[2] * (q[2] - a[2]) > 0.0
    };
    if !ahead(on[0], y) || !ahead(on[1], x) {
        return None;
    }
    let t = if volume6(p(u), p(w), p(x), p(y)) > 0.0 { [u, w, x, y] } else { [w, u, x, y] };
    let pts = t.map(p);
    if volume6(pts[0], pts[1], pts[2], pts[3]) <= 0.0 || dihedrals(pts).0 < min_angle {
        return None;
    }
    // its faces: the two it closes, and two that must be new or boundary faces with it outside them
    for (i, f) in outward(t).into_iter().enumerate() {
        let mut key = f;
        key.sort_unstable();
        if let Some((c, g)) = faces.get(m, round, &key) {
            if c != 1 || !ahead(g, t[i]) {
                return None;
            }
        }
    }
    // no node near it inside it
    let near: Vec<u32> = t.iter().flat_map(|&v| round[v as usize].iter().flat_map(|&k| m.tets[k as usize])).collect();
    for v in near {
        if t.contains(&v) {
            continue;
        }
        let q = p(v);
        let inside = outward(t).iter().all(|&f| {
            let n = normal(m, f);
            let a = p(f[0]);
            n[0] * (q[0] - a[0]) + n[1] * (q[1] - a[1]) + n[2] * (q[2] - a[2]) < 0.0
        });
        if inside {
            return None;
        }
    }
    Some(t)
}

/// A tetrahedral mesh's boundary edges (sorted) and which nodes are on its boundary.
fn boundary_of(m: &TetMesh) -> (Vec<(u32, u32)>, Vec<bool>) {
    // the faces of one tetrahedron, counted on the threads: each piece the faces whose lowest corner falls to it
    let n = m.tets.len();
    let p = if n >= 2 * par::BLOCK { par::pieces() } else { 1 };
    let mut once: Vec<Vec<[u32; 3]>> = vec![Vec::new(); p];
    {
        let oo = Out(once.as_mut_ptr());
        par::each_piece(p, &|piece| {
            let mut count: FxMap<[u32; 3], u32> = map(2 * n / p + 16);
            par::blocks(0, n, 4096, &mut |a, b| {
                for t in &m.tets[a..b] {
                    for f in [[t[0], t[1], t[2]], [t[0], t[1], t[3]], [t[0], t[2], t[3]], [t[1], t[2], t[3]]] {
                        let mut f = f;
                        f.sort_unstable();
                        if par::share(f[0], p) == piece {
                            *count.entry(f).or_insert(0) += 1;
                        }
                    }
                }
            });
            let faces = count.into_iter().filter(|&(_, c)| c == 1).map(|(f, _)| f).collect();
            // SAFETY: piece writes only its own entry
            unsafe { *oo.at().add(piece) = faces };
        });
    }
    let mut bedges: Vec<(u32, u32)> = Vec::new();
    let mut on_boundary = vec![false; m.nodes.len()];
    for f in once.iter().flatten() {
        for (a, b) in [(f[0], f[1]), (f[1], f[2]), (f[0], f[2])] {
            bedges.push((a, b));
        }
        for &v in f {
            on_boundary[v as usize] = true;
        }
    }
    bedges.sort_unstable();
    bedges.dedup();
    (bedges, on_boundary)
}
