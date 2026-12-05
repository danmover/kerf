//! Parts meshed each on its own (study::Model) and solved as one, glued where they touch.
//!
//! Where a part's boundary lies on another's (within a gap of a share of its lattice spacing, the two facing each
//! other), each of its nodes there follows the other's surface: its movement is the other's at the same place, through
//! the six nodes of the face it lies on (a tie, as a glued joint is made in finite element codes, the part with the
//! finer lattice following). A tied node's movements are not unknowns: they come from the nodes it follows, and the
//! forces on it go to them, so the stiffness solved is Tᵀ·K·T, with K each part's own and T filling in the tied
//! movements. The solve is one part's over all the parts' unknowns, conjugate gradients with the multigrid of solve.rs
//! (Chebyshev smoothing on the quadratic unknowns, smoothed aggregation on the corners'), the ties taken through both
//! levels: on the corners' model a tied corner follows the corners of the face it lies on, by where it lies on it.

use std::borrow::Cow;
use std::cell::RefCell;

use super::amg::{chebyshev, chebyshev_by, rigid, top, top_by, Amg, Csr, Outside, Work, RATIO};
use super::eigen::{mass_solve, Lobpcg};
use super::fx::FxMap;
use super::par;
use super::solve::{linear_stiffness, Pcg};
use super::study::{eig_block, Geo, Locator, BUCKLE_STEPS, GEO_KEEP};
use super::tet10::{shapes, Tet10};
use super::walls::Walls;
use crate::pool::Out;

type V = [f64; 3];

#[inline]
fn sub(a: V, b: V) -> V {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}
#[inline]
fn dot(a: V, b: V) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}
#[inline]
fn cross(a: V, b: V) -> V {
    [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
}

/// How far a node may be from the face it follows, as a share of its own part's lattice spacing: the parts' surfaces
/// are each snapped to the same shape, so where they touch they agree to far less (a curved face's chords stand off it
/// by h²/8R); the rest is room for parts drawn a hair apart.
pub const REACH: f64 = 0.3;
/// A node faces a face when one of its own faces turns at least this far against it (cos 120°).
const FACING: f64 = -0.5;
/// A contact node past the edge of the face it would press on by more than its gap and this share of its own part's
/// lattice spacing touches nothing (contacts).
const OVER: f64 = 0.05;
/// A contact node at the rim of where its part touches another's face is tied over the part of its faces that face
/// covers (rim_tilde) where at least this share of its mortar basis's integral is covered: past the rim the dual
/// basis integrates to little or less than nothing (a node a tenth of an element past it to 63%, a third to nothing).
const KEEP: f64 = 0.5;

/// A node of one part on another's face: the node (over all the parts' nodes in turn), the face's part and number in
/// it, its six nodes (corners a, b, c, then the middles of ab, bc, ca, over all the parts' nodes) and where on it the
/// node lies (its shares of a, b and c), and how far off it the node is, mm.
#[derive(Clone, Copy, Debug)]
pub struct Touch {
    pub node: u32,
    pub part: u32,
    pub index: u32,
    pub face: [u32; 6],
    pub at: [f64; 3],
    pub gap: f64,
}

/// A node of one part inside another, deeper than the reach (the two drawn overlapping, as a screw's thread in its
/// tapped hole or an insert in its boss): the node (over all the parts' nodes), the part it is in, that part's element
/// round it (its ten nodes over all the parts' nodes) and where in it the node lies (barycentric). It follows that
/// element's movement there, so overlapping parts are joined through the overlap as voxels merge them.
#[derive(Clone, Copy, Debug)]
pub struct Inside {
    pub node: u32,
    pub part: u32,
    pub el: [u32; 10],
    pub at: [f64; 4],
}

/// Two parts glued: the part followed and the part that follows it, its nodes tied, and the area of its faces whose
/// corners are all tied (mm²).
#[derive(Clone, Copy, Debug)]
pub struct Pair {
    pub to: u32,
    pub from: u32,
    pub nodes: u32,
    pub area: f64,
}

/// Unknowns that follow others: per tied unknown, the unknowns it follows and how much of each, and what it has
/// besides (c: a pressed contact's gap closed; empty where every tie has nothing besides).
#[derive(Default, Clone, Debug)]
pub struct Ties {
    pub dof: Vec<u32>,
    pub first: Vec<u32>,
    pub to: Vec<u32>,
    pub w: Vec<f64>,
    pub c: Vec<f64>,
}

impl Ties {
    pub fn len(&self) -> usize {
        self.dof.len()
    }

    pub fn is_empty(&self) -> bool {
        self.dof.is_empty()
    }

    pub(crate) fn row(&self, i: usize) -> (&[u32], &[f64]) {
        let (a, b) = (self.first[i] as usize, self.first[i + 1] as usize);
        (&self.to[a..b], &self.w[a..b])
    }

    /// The tied unknowns' values from those they follow (none of which is tied).
    pub fn spread(&self, u: &mut [f64]) {
        for i in 0..self.len() {
            let (t, w) = self.row(i);
            let mut s = 0.0;
            for (&j, &wj) in t.iter().zip(w) {
                s += wj * u[j as usize];
            }
            u[self.dof[i] as usize] = s;
        }
    }

    /// What the tied unknowns have besides, added to them (after spread: the whole movement).
    pub fn shift(&self, u: &mut [f64]) {
        for (&d, &c) in self.dof.iter().zip(&self.c) {
            u[d as usize] += c;
        }
    }

    /// The forces on the tied unknowns handed to those they follow, each one's share by its weight, the tied ones'
    /// then nothing.
    pub fn gather(&self, y: &mut [f64]) {
        for i in 0..self.len() {
            let s = self.dof[i] as usize;
            let f = y[s];
            y[s] = 0.0;
            let (t, w) = self.row(i);
            for (&j, &wj) in t.iter().zip(w) {
                y[j as usize] += wj * f;
            }
        }
    }

    /// From each tied unknown's own list of what it follows and what it has besides (rows, in no order), some of
    /// those tied themselves: each one followed that is tied put in as what it follows in turn (and what it has
    /// besides), until none is (each tie follows a part of coarser lattice, or a contact's node the movements of its
    /// own that are not tied, so this ends), the same unknown met twice taken once with the weights added, and the
    /// rows by unknown.
    pub(crate) fn resolved(mut rows: Vec<(u32, Vec<(u32, f64)>, f64)>, n: usize) -> Ties {
        rows.sort_by_key(|r| r.0);
        let mut at = vec![u32::MAX; n];
        for (i, r) in rows.iter().enumerate() {
            at[r.0 as usize] = i as u32;
        }
        loop {
            let mut changed = false;
            for i in 0..rows.len() {
                if !rows[i].1.iter().any(|&(j, _)| at[j as usize] != u32::MAX) {
                    continue;
                }
                let mut next: Vec<(u32, f64)> = Vec::new();
                let mut c = rows[i].2;
                for &(j, w) in &rows[i].1 {
                    let r = at[j as usize];
                    if r == u32::MAX {
                        next.push((j, w));
                    } else {
                        next.extend(rows[r as usize].1.iter().map(|&(k, v)| (k, w * v)));
                        c += w * rows[r as usize].2;
                    }
                }
                next.sort_by_key(|e| e.0);
                let mut merged: Vec<(u32, f64)> = Vec::with_capacity(next.len());
                for (j, w) in next {
                    match merged.last_mut() {
                        Some(l) if l.0 == j => l.1 += w,
                        _ => merged.push((j, w)),
                    }
                }
                rows[i].1 = merged;
                rows[i].2 = c;
                changed = true;
            }
            if !changed {
                break;
            }
        }
        let mut t = Ties { first: vec![0], ..Default::default() };
        if rows.iter().any(|r| r.2 != 0.0) {
            t.c = rows.iter().map(|r| r.2).collect();
        }
        for (d, r, _) in rows {
            t.dof.push(d);
            for (j, w) in r {
                t.to.push(j);
                t.w.push(w);
            }
            t.first.push(t.to.len() as u32);
        }
        t
    }
}

/// The point of triangle abc nearest p, as its shares of a, b and c (Ericson, Real-Time Collision Detection, 5.1.5).
pub fn nearest_on(p: V, a: V, b: V, c: V) -> [f64; 3] {
    let (ab, ac, ap) = (sub(b, a), sub(c, a), sub(p, a));
    let (d1, d2) = (dot(ab, ap), dot(ac, ap));
    if d1 <= 0.0 && d2 <= 0.0 {
        return [1.0, 0.0, 0.0];
    }
    let bp = sub(p, b);
    let (d3, d4) = (dot(ab, bp), dot(ac, bp));
    if d3 >= 0.0 && d4 <= d3 {
        return [0.0, 1.0, 0.0];
    }
    let vc = d1 * d4 - d3 * d2;
    if vc <= 0.0 && d1 >= 0.0 && d3 <= 0.0 {
        let v = d1 / (d1 - d3);
        return [1.0 - v, v, 0.0];
    }
    let cp = sub(p, c);
    let (d5, d6) = (dot(ab, cp), dot(ac, cp));
    if d6 >= 0.0 && d5 <= d6 {
        return [0.0, 0.0, 1.0];
    }
    let vb = d5 * d2 - d1 * d6;
    if vb <= 0.0 && d2 >= 0.0 && d6 <= 0.0 {
        let w = d2 / (d2 - d6);
        return [1.0 - w, 0.0, w];
    }
    let va = d3 * d6 - d5 * d4;
    if va <= 0.0 && d4 - d3 >= 0.0 && d5 - d6 >= 0.0 {
        let w = (d4 - d3) / ((d4 - d3) + (d5 - d6));
        return [0.0, 1.0 - w, w];
    }
    let s = 1.0 / (va + vb + vc);
    let (v, w) = (vb * s, vc * s);
    [1.0 - v - w, v, w]
}

/// A six-node triangle's shape functions at the point with shares l of its corners (corners, then the middles of ab,
/// bc, ca).
pub fn face_shapes(l: [f64; 3]) -> [f64; 6] {
    [l[0] * (2.0 * l[0] - 1.0), l[1] * (2.0 * l[1] - 1.0), l[2] * (2.0 * l[2] - 1.0), 4.0 * l[0] * l[1], 4.0 * l[1] * l[2], 4.0 * l[2] * l[0]]
}

/// Whether part a's surface is followed by part b's where they touch: the part of finer lattice follows (h), the later
/// one where they are the same.
fn leads(h: &[f64], a: usize, b: usize) -> bool {
    h[a] > h[b] || (h[a] == h[b] && a < b)
}

/// Where the parts touch: each boundary node of a part within `REACH` of its lattice spacing h of a boundary face of a
/// part it follows (leads), one of its own faces facing it, tied to the nearest such face, or else inside such a part
/// (Inside); the pairs so glued; and per part, which of its boundary faces lie on another part (buried: the middle of
/// its corners within reach of a face of any other part facing it, or inside another part), inside the assembly rather
/// than on its outside.
pub fn touches(parts: &[&Tet10], h: &[f64]) -> (Vec<Touch>, Vec<Inside>, Vec<Pair>, Vec<Vec<bool>>) {
    let np = parts.len();
    let mut first = vec![0usize; np + 1];
    for (k, t) in parts.iter().enumerate() {
        first[k + 1] = first[k] + t.nodes();
    }
    // each part's box, and (made when first wanted) the finder of the element a point is in
    let boxes: Vec<(V, V)> = parts
        .iter()
        .map(|t| {
            let mut lo = [f64::INFINITY; 3];
            let mut hi = [f64::NEG_INFINITY; 3];
            for p in &t.x {
                for d in 0..3 {
                    lo[d] = lo[d].min(p[d]);
                    hi[d] = hi[d].max(p[d]);
                }
            }
            (lo, hi)
        })
        .collect();
    let in_box = |a: usize, p: V| (0..3).all(|d| p[d] >= boxes[a].0[d] && p[d] <= boxes[a].1[d]);
    let locs: Vec<std::cell::OnceCell<Locator>> = (0..np).map(|_| std::cell::OnceCell::new()).collect();
    let inside_of = |a: usize, p: V| if in_box(a, p) { locs[a].get_or_init(|| Locator::new(parts[a], h[a])).inside(parts[a], p) } else { None };
    let reach: Vec<f64> = h.iter().map(|&h| REACH * h).collect();
    let most = reach.iter().cloned().fold(0.0, f64::max);
    let cell = h.iter().cloned().fold(0.0, f64::max).max(1e-9);
    // every part's boundary faces by the cells of a grid their boxes (widened by the most reach) overlap
    let key = |p: V| [(p[0] / cell).floor() as i32, (p[1] / cell).floor() as i32, (p[2] / cell).floor() as i32];
    let mut grid: FxMap<[i32; 3], Vec<(u32, u32)>> = FxMap::default();
    let mut normal: Vec<Vec<V>> = Vec::with_capacity(np);
    for (k, t) in parts.iter().enumerate() {
        let mut nk = Vec::with_capacity(t.faces.len());
        for (f, q) in t.faces.iter().enumerate() {
            let (a, b, c) = (t.x[q[0] as usize], t.x[q[1] as usize], t.x[q[2] as usize]);
            let n = cross(sub(b, a), sub(c, a));
            let l = dot(n, n).sqrt();
            nk.push(if l > 0.0 { [n[0] / l, n[1] / l, n[2] / l] } else { [0.0; 3] });
            let mut lo = [f64::INFINITY; 3];
            let mut hi = [f64::NEG_INFINITY; 3];
            for v in &q[..6] {
                let p = t.x[*v as usize];
                for d in 0..3 {
                    lo[d] = lo[d].min(p[d] - most);
                    hi[d] = hi[d].max(p[d] + most);
                }
            }
            let (kl, kh) = (key(lo), key(hi));
            for i in kl[0]..=kh[0] {
                for j in kl[1]..=kh[1] {
                    for l in kl[2]..=kh[2] {
                        grid.entry([i, j, l]).or_default().push((k as u32, f as u32));
                    }
                }
            }
        }
        normal.push(nk);
    }
    let buried: Vec<Vec<bool>> = parts
        .iter()
        .enumerate()
        .map(|(b, tb)| {
            tb.faces
                .iter()
                .enumerate()
                .map(|(f, q)| {
                    let (p0, p1, p2) = (tb.x[q[0] as usize], tb.x[q[1] as usize], tb.x[q[2] as usize]);
                    let c = [0, 1, 2].map(|d| (p0[d] + p1[d] + p2[d]) / 3.0);
                    let nf = normal[b][f];
                    grid.get(&key(c)).is_some_and(|list| {
                        list.iter().any(|&(a, g)| {
                            let a = a as usize;
                            if a == b || dot(normal[a][g as usize], nf) >= FACING {
                                return false;
                            }
                            let ta = parts[a];
                            let qa = &ta.faces[g as usize];
                            let (m0, m1, m2) = (ta.x[qa[0] as usize], ta.x[qa[1] as usize], ta.x[qa[2] as usize]);
                            let l = nearest_on(c, m0, m1, m2);
                            let at = [0, 1, 2].map(|d| l[0] * m0[d] + l[1] * m1[d] + l[2] * m2[d]);
                            dot(sub(c, at), sub(c, at)).sqrt() <= reach[a].max(reach[b])
                        })
                    }) || (0..np).any(|a| a != b && inside_of(a, c).is_some())
                })
                .collect()
        })
        .collect();
    let mut inside = Vec::new();
    let mut out = Vec::new();
    let mut pairs: FxMap<(u32, u32), (u32, f64)> = FxMap::default();
    for (b, tb) in parts.iter().enumerate() {
        // each boundary node's own faces
        let nn = tb.nodes();
        let mut cnt = vec![0u32; nn + 1];
        for q in &tb.faces {
            for &v in q {
                cnt[v as usize + 1] += 1;
            }
        }
        for v in 0..nn {
            cnt[v + 1] += cnt[v];
        }
        let mut fill = cnt.clone();
        let mut own = vec![0u32; cnt[nn] as usize];
        for (f, q) in tb.faces.iter().enumerate() {
            for &v in q {
                own[fill[v as usize] as usize] = f as u32;
                fill[v as usize] += 1;
            }
        }
        let mut tied = vec![u32::MAX; nn];
        for v in 0..nn {
            let mine = &own[cnt[v] as usize..cnt[v + 1] as usize];
            if mine.is_empty() {
                continue;
            }
            let p = tb.x[v];
            let mut best: Option<(f64, u32, u32, [f64; 3])> = None;
            let Some(list) = grid.get(&key(p)) else { continue };
            for &(a, f) in list {
                let a = a as usize;
                if a == b || !leads(h, a, b) {
                    continue;
                }
                let nf = normal[a][f as usize];
                if !mine.iter().any(|&g| dot(normal[b][g as usize], nf) < FACING) {
                    continue;
                }
                let ta = parts[a];
                let q = &ta.faces[f as usize];
                let (pa, pb, pc) = (ta.x[q[0] as usize], ta.x[q[1] as usize], ta.x[q[2] as usize]);
                let l = nearest_on(p, pa, pb, pc);
                let at = [0, 1, 2].map(|d| l[0] * pa[d] + l[1] * pb[d] + l[2] * pc[d]);
                let gap = dot(sub(p, at), sub(p, at)).sqrt();
                // the nearer face; of two as near (to a millionth of the lattice), the leading part's
                if gap > reach[b] || best.is_some_and(|x| x.0 < gap - 1e-6 * h[b] || (x.0 <= gap + 1e-6 * h[b] && !leads(h, a, x.1 as usize))) {
                    continue;
                }
                best = Some((gap, a as u32, f, l));
            }
            if let Some((gap, a, f, l)) = best {
                let q = parts[a as usize].faces[f as usize];
                let o = first[a as usize] as u32;
                let side = dot(sub(p, parts[a as usize].x[q[0] as usize]), normal[a as usize][f as usize]);
                out.push(Touch { node: (first[b] + v) as u32, part: a, index: f, face: q.map(|v| v + o), at: l, gap: if side < 0.0 { -gap } else { gap } });
                tied[v] = a;
                continue;
            }
            // deeper inside a part it follows than the reach: that part's element round it
            for a in 0..np {
                if a == b || !leads(h, a, b) {
                    continue;
                }
                if let Some((k, l)) = inside_of(a, p) {
                    let o = first[a] as u32;
                    inside.push(Inside { node: (first[b] + v) as u32, part: a as u32, el: parts[a].el[k].map(|v| v + o), at: l });
                    tied[v] = a as u32;
                    break;
                }
            }
        }
        // the pairs: their nodes, and the area of the faces whose corners all follow the same part
        for v in 0..nn {
            if tied[v] != u32::MAX {
                pairs.entry((tied[v], b as u32)).or_insert((0, 0.0)).0 += 1;
            }
        }
        for q in &tb.faces {
            let a = tied[q[0] as usize];
            if a != u32::MAX && tied[q[1] as usize] == a && tied[q[2] as usize] == a {
                let (pa, pb, pc) = (tb.x[q[0] as usize], tb.x[q[1] as usize], tb.x[q[2] as usize]);
                let n = cross(sub(pb, pa), sub(pc, pa));
                pairs.get_mut(&(a, b as u32)).unwrap().1 += 0.5 * dot(n, n).sqrt();
            }
        }
    }
    let mut pairs: Vec<Pair> = pairs.into_iter().map(|((to, from), (nodes, area))| Pair { to, from, nodes, area }).collect();
    pairs.sort_by_key(|p| (p.to, p.from));
    (out, inside, pairs, buried)
}

type P2 = [f64; 2];

/// Twice the signed area of triangle abc.
fn area2(a: P2, b: P2, c: P2) -> f64 {
    (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
}

/// The shares of a, b and c at x, in either winding.
fn shares(x: P2, a: P2, b: P2, c: P2) -> [f64; 3] {
    let s = area2(a, b, c);
    [area2(x, b, c) / s, area2(a, x, c) / s, area2(a, b, x) / s]
}

/// Whether two triangles' boxes meet (within tol).
fn boxes_meet(a: &[P2; 3], b: &[P2; 3], tol: f64) -> bool {
    (0..2).all(|k| {
        let (alo, ahi) = (a.iter().map(|p| p[k]).fold(f64::INFINITY, f64::min), a.iter().map(|p| p[k]).fold(f64::NEG_INFINITY, f64::max));
        let (blo, bhi) = (b.iter().map(|p| p[k]).fold(f64::INFINITY, f64::min), b.iter().map(|p| p[k]).fold(f64::NEG_INFINITY, f64::max));
        alo <= bhi + tol && blo <= ahi + tol
    })
}

/// A convex polygon clipped to triangle t, both counter-clockwise (Sutherland and Hodgman).
fn clip(poly: &[P2], t: [P2; 3]) -> Vec<P2> {
    let mut out = poly.to_vec();
    for e in 0..3 {
        let (a, b) = (t[e], t[(e + 1) % 3]);
        let inp = std::mem::take(&mut out);
        for i in 0..inp.len() {
            let (p, q) = (inp[i], inp[(i + 1) % inp.len()]);
            let (sp, sq) = (area2(a, b, p), area2(a, b, q));
            if sp >= 0.0 {
                out.push(p);
            }
            if (sp >= 0.0) != (sq >= 0.0) {
                let r = sp / (sp - sq);
                out.push([p[0] + r * (q[0] - p[0]), p[1] + r * (q[1] - p[1])]);
            }
        }
        if out.len() < 3 {
            return Vec::new();
        }
    }
    out
}

/// Dunavant's seven-point rule on a triangle, exact to degree five: shares of the corners and weights (summing to 1).
const RULE7: [([f64; 3], f64); 7] = [
    ([1.0 / 3.0, 1.0 / 3.0, 1.0 / 3.0], 0.225),
    ([0.059715871789770, 0.470142064105115, 0.470142064105115], 0.132394152788506),
    ([0.470142064105115, 0.059715871789770, 0.470142064105115], 0.132394152788506),
    ([0.470142064105115, 0.470142064105115, 0.059715871789770], 0.132394152788506),
    ([0.797426985353087, 0.101286507323456, 0.101286507323456], 0.125939180544827),
    ([0.101286507323456, 0.797426985353087, 0.101286507323456], 0.125939180544827),
    ([0.101286507323456, 0.101286507323456, 0.797426985353087], 0.125939180544827),
];

/// How much of each end's movement a middle node of a glued face takes in the mortar ties' basis (Popp, Wohlmuth and
/// others, 2012): a six-node triangle's corners' shapes have nothing to integrate to, so the corners take a fifth of
/// each next middle node's shape and the middle nodes keep three fifths of theirs, every shape then integrating to
/// more than nothing (2A/15 at a corner, A/5 at a middle).
const ALPHA: f64 = 0.2;

/// The mortar basis on a six-node triangle at shares l (corners, then the middles of ab, bc, ca).
fn mortar_shapes(l: [f64; 3]) -> [f64; 6] {
    let p = face_shapes(l);
    [p[0] + ALPHA * (p[3] + p[5]), p[1] + ALPHA * (p[3] + p[4]), p[2] + ALPHA * (p[4] + p[5]), (1.0 - 2.0 * ALPHA) * p[3], (1.0 - 2.0 * ALPHA) * p[4], (1.0 - 2.0 * ALPHA) * p[5]]
}

/// A 6 × 6 matrix's inverse (Gauss and Jordan, the largest pivot first); None where it has none.
pub(crate) fn inverse6(m: [[f64; 6]; 6]) -> Option<[[f64; 6]; 6]> {
    let mut a = m;
    let mut b = [[0.0; 6]; 6];
    for (i, r) in b.iter_mut().enumerate() {
        r[i] = 1.0;
    }
    for c in 0..6 {
        let p = (c..6).max_by(|&i, &j| a[i][c].abs().total_cmp(&a[j][c].abs())).unwrap();
        if a[p][c].abs() < 1e-300 {
            return None;
        }
        a.swap(c, p);
        b.swap(c, p);
        let d = 1.0 / a[c][c];
        for k in 0..6 {
            a[c][k] *= d;
            b[c][k] *= d;
        }
        for r in 0..6 {
            if r != c && a[r][c] != 0.0 {
                let f = a[r][c];
                for k in 0..6 {
                    a[r][k] -= f * a[c][k];
                    b[r][k] -= f * b[c][k];
                }
            }
        }
    }
    Some(b)
}

/// A face of a part glued over its whole area (mortar): its nodes (over all the parts' nodes), the part it mostly lies
/// on, its normal and area, whether faces under it cover it all over, and per node of it the integral of its dual
/// basis (D) and of that basis times each node of the faces under it (M).
struct Glued {
    nodes: [u32; 6],
    main: u32,
    n: V,
    area: f64,
    whole: bool,
    dd: [f64; 6],
    /// per node of it, the integral of its dual basis over where the faces under it cover it (dd covered all over)
    dc: [f64; 6],
    m: [Vec<(u32, f64)>; 6],
}

/// A face's mortar integrals (Glued) against the faces of other parts under it, seen along its normal: from the faces
/// seeds (those its nodes touch, sorted), outward through their neighbours while they overlap it. None where it has no
/// area or nothing covers it.
fn face_mortar(parts: &[&Tet10], first: &[usize], b: usize, q: &[u32; 6], seeds: &[(u32, u32)], nbrs: &mut [Option<Vec<[u32; 3]>>]) -> Option<Glued> {
    let tb = parts[b];
    let g = q.map(|v| v + first[b] as u32);
    // the face's plane: its first corner, its sides' directions, its normal
    let (p0, p1, p2) = (tb.x[q[0] as usize], tb.x[q[1] as usize], tb.x[q[2] as usize]);
    let nrm = cross(sub(p1, p0), sub(p2, p0));
    let ln = dot(nrm, nrm).sqrt();
    if ln <= 0.0 {
        return None;
    }
    let n = [nrm[0] / ln, nrm[1] / ln, nrm[2] / ln];
    let e1 = sub(p1, p0);
    let l1 = dot(e1, e1).sqrt();
    let t1 = [e1[0] / l1, e1[1] / l1, e1[2] / l1];
    let t2 = cross(n, t1);
    let flat = |p: V| -> P2 {
        let r = sub(p, p0);
        [dot(r, t1), dot(r, t2)]
    };
    let s = [flat(p0), flat(p1), flat(p2)];
    let area = 0.5 * area2(s[0], s[1], s[2]);
    // the dual basis's coefficients on this face: ψ = A·φ̃ with A = D·M⁻¹ (D the basis's integrals, M its
    // products' integrals)
    let mut mm = [[0.0; 6]; 6];
    for (l, w) in RULE7 {
        let f = mortar_shapes(l);
        for j in 0..6 {
            for k in 0..6 {
                mm[j][k] += w * area * f[j] * f[k];
            }
        }
    }
    let inv = inverse6(mm)?;
    let dd = [2.0 / 15.0, 2.0 / 15.0, 2.0 / 15.0, 0.2, 0.2, 0.2].map(|v| v * area);
    let mut coef = [[0.0; 6]; 6];
    for j in 0..6 {
        for k in 0..6 {
            coef[j][k] = dd[j] * inv[j][k];
        }
    }
    // the faces under it: from those its corners touch, outward through their neighbours while they overlap it
    let mut seen: Vec<(u32, u32)> = seeds.to_vec();
    let mut todo = seen.clone();
    let mut covered = 0.0;
    let mut dc = [0.0; 6];
    let mut by_part: Vec<(u32, f64)> = Vec::new();
    let mut acc = [FxMap::<u32, f64>::default(), FxMap::default(), FxMap::default(), FxMap::default(), FxMap::default(), FxMap::default()];
    while let Some((a, f)) = todo.pop() {
        let ta = parts[a as usize];
        let qa = ta.faces[f as usize];
        let (m0, m1, m2) = (ta.x[qa[0] as usize], ta.x[qa[1] as usize], ta.x[qa[2] as usize]);
        // facing it (a corner's face that does not, round the edge of the other's face, leads on to those
        // that do)
        let nm = cross(sub(m1, m0), sub(m2, m0));
        if dot(nm, n) >= FACING * dot(nm, nm).sqrt() {
            if seeds.binary_search(&(a, f)).is_ok() {
                let nb = nbrs[a as usize].get_or_insert_with(|| face_neighbours(ta));
                for &g2 in &nb[f as usize] {
                    if g2 != u32::MAX && !seen.contains(&(a, g2)) {
                        seen.push((a, g2));
                        todo.push((a, g2));
                    }
                }
            }
            continue;
        }
        let flat_m = [flat(m0), flat(m1), flat(m2)];
        let mut tri = flat_m;
        if area2(tri[0], tri[1], tri[2]) < 0.0 {
            tri.swap(1, 2);
        }
        let poly = clip(&s, tri);
        let mut got = 0.0;
        for k in 1..poly.len().saturating_sub(1) {
            let (a0, a1, a2) = (poly[0], poly[k], poly[k + 1]);
            let sa = 0.5 * area2(a0, a1, a2);
            if sa <= 0.0 {
                continue;
            }
            got += sa;
            for (l, w) in RULE7 {
                let x = [l[0] * a0[0] + l[1] * a1[0] + l[2] * a2[0], l[0] * a0[1] + l[1] * a1[1] + l[2] * a2[1]];
                let fs = mortar_shapes(shares(x, s[0], s[1], s[2]));
                let nm6 = face_shapes(shares(x, flat_m[0], flat_m[1], flat_m[2]));
                let mut psi = [0.0; 6];
                for j in 0..6 {
                    for k in 0..6 {
                        psi[j] += coef[j][k] * fs[k];
                    }
                }
                for j in 0..6 {
                    dc[j] += w * sa * psi[j];
                    for i in 0..6 {
                        *acc[j].entry(qa[i] + first[a as usize] as u32).or_insert(0.0) += w * sa * psi[j] * nm6[i];
                    }
                }
            }
        }
        if got > 1e-12 * area {
            covered += got;
            match by_part.iter_mut().find(|e| e.0 == a) {
                Some(e) => e.1 += got,
                None => by_part.push((a, got)),
            }
        } else if !boxes_meet(&s, &flat_m, 1e-6 * l1) {
            // (nothing of it under the face, and not next to it: where the two meshes' nodes lie on each
            // other, a corner touches a face that meets the face only there, and the faces under it are
            // round that corner from it)
            continue;
        }
        // its neighbours by its corner edges
        let nb = nbrs[a as usize].get_or_insert_with(|| face_neighbours(ta));
        for &g2 in &nb[f as usize] {
            if g2 != u32::MAX && !seen.contains(&(a, g2)) {
                seen.push((a, g2));
                todo.push((a, g2));
            }
        }
    }
    let &(main, _) = by_part.iter().max_by(|x, y| x.1.total_cmp(&y.1))?;
    let m = acc.map(|a| {
        let mut v: Vec<(u32, f64)> = a.into_iter().collect();
        v.sort_by_key(|e| e.0);
        v
    });
    Some(Glued { nodes: g, main, n, area, whole: (covered / area - 1.0).abs() < 1e-6, dd, dc, m })
}

/// A contact node's ũ at the rim of where its part touches part a, where its faces are covered by a's only in part
/// (a plate's round a bolt's head on it): as the mortar ties take a node covered all over (Tilde), over the parts of
/// its faces facing a's that a's faces cover (each from the faces its nodes touch outward), so where it presses ends
/// where a's face ends, not at a node; None where less than KEEP of its basis's integral is covered (mostly past the
/// rim: point-tied if a lies under it, else it presses on nothing).
fn rim_tilde(parts: &[&Tet10], first: &[usize], touches: &[Touch], by: &FxMap<u32, usize>, v: u32, b: usize, own: &(Vec<u32>, Vec<u32>), nbrs: &mut [Option<Vec<[u32; 3]>>]) -> Option<Tilde> {
    let t = &touches[*by.get(&v)?];
    let a = t.part;
    let tb = parts[b];
    let ta = parts[a as usize];
    let ob = first[b] as u32;
    let lv = v as usize - first[b];
    let qa = ta.faces[t.index as usize];
    let nm = cross(sub(ta.x[qa[1] as usize], ta.x[qa[0] as usize]), sub(ta.x[qa[2] as usize], ta.x[qa[0] as usize]));
    let lm = dot(nm, nm).sqrt();
    let (cnt, list) = own;
    let (mut dj, mut full) = (0.0, 0.0);
    let mut nn = [0.0; 3];
    let mut all: Vec<(u32, f64)> = Vec::new();
    for &f in &list[cnt[lv] as usize..cnt[lv + 1] as usize] {
        let q = &tb.faces[f as usize];
        let (p0, p1, p2) = (tb.x[q[0] as usize], tb.x[q[1] as usize], tb.x[q[2] as usize]);
        let c = cross(sub(p1, p0), sub(p2, p0));
        let lc = dot(c, c).sqrt();
        if lc <= 0.0 || dot(c, nm) >= FACING * lc * lm {
            continue;
        }
        let Some(j) = q.iter().position(|&x| x as usize == lv) else { continue };
        full += 0.5 * lc * if j < 3 { 2.0 / 15.0 } else { 0.2 };
        let mut seeds: Vec<(u32, u32)> = q.iter().filter_map(|&x| by.get(&(x + ob))).map(|&k| &touches[k]).filter(|u| u.part == a).map(|u| (u.part, u.index)).collect();
        seeds.sort_unstable();
        seeds.dedup();
        let Some(gf) = face_mortar(parts, first, b, q, &seeds, nbrs) else { continue };
        if gf.main != a {
            continue;
        }
        dj += gf.dc[j];
        for d in 0..3 {
            nn[d] += gf.area * gf.n[d];
        }
        all.extend_from_slice(&gf.m[j]);
    }
    if !(dj > 0.0 && dj >= KEEP * full) {
        return None;
    }
    all.sort_by_key(|e| e.0);
    let mut merged: Vec<(u32, f64)> = Vec::with_capacity(all.len());
    for (i, w) in all {
        match merged.last_mut() {
            Some(l) if l.0 == i => l.1 += w,
            _ => merged.push((i, w)),
        }
    }
    let l = dot(nn, nn).sqrt();
    Some(Tilde { row: merged.into_iter().filter(|e| e.1 != 0.0).map(|(i, w)| (i, w / dj)).collect(), d: dj, n: nn.map(|x| x / l), main: a })
}

/// The mortar ties of glued faces (Wohlmuth's dual mortar, its basis on six-node triangles as Popp and others take it):
/// a face of a part whose corners all touch faces of parts it follows is glued over its whole area, not at its nodes.
/// Each of its nodes j follows the nodes i of the faces under it by ∫ψ_j·N_i / ∫ψ_j, the integrals over where the face
/// and each face under it overlap, seen along its normal (ψ_j: the dual of the face's mortar basis, ∫ψ_j·φ_k nothing
/// but at j); and the middle nodes then by their ends as the basis makes them. Point ties lose the forces a face's
/// nodes take between its nodes: two blocks of unlike lattices glued and pulled read 3 to 5% off the pull at the glue,
/// where these read it to a millionth (the linear movements and the even pull both carried exactly).
///
/// A node takes its integrals over one stretch of glued faces only (faces of one part each, under it, turned within
/// 30° of their neighbours'): where stretches meet at an edge (a part in a pocket, or three parts meeting) a node's
/// one multiplier cannot carry the two faces' unlike pressures, so it takes the stretch on the part that leads the
/// rest, else the larger, as the mortar method's crosspoints are treated; the other stretch's nodes along the edge
/// lose nothing of theirs. Nodes on faces not covered all over keep point ties (a patch's rim). Per node, its row:
/// the nodes it follows and how much of each; and per node whose stretch is covered all over, its ũ's (Tilde).
fn mortar(parts: &[&Tet10], first: &[usize], h: &[f64], touches: &[Touch]) -> Mortar {
    let mut by: FxMap<u32, usize> = FxMap::default();
    for (i, t) in touches.iter().enumerate() {
        by.insert(t.node, i);
    }
    // each part's boundary faces next to each, by their corner edges (for the faces under a face, from those its nodes
    // touch outward)
    let mut nbrs: Vec<Option<Vec<[u32; 3]>>> = vec![None; parts.len()];
    let mut glued: Vec<Glued> = Vec::new();
    for (b, tb) in parts.iter().enumerate() {
        let ob = first[b] as u32;
        for q in &tb.faces {
            let g = q.map(|v| v + ob);
            let Some(tc) = [0, 1, 2].iter().map(|&i| by.get(&g[i]).map(|&k| &touches[k])).collect::<Option<Vec<_>>>() else { continue };
            let mut seeds: Vec<(u32, u32)> = tc.iter().map(|t| (t.part, t.index)).collect();
            seeds.sort_unstable();
            seeds.dedup();
            if let Some(gf) = face_mortar(parts, first, b, q, &seeds, &mut nbrs) {
                glued.push(gf);
            }
        }
    }
    // the stretches: glued faces joined across their corner edges where they lie on the same part and turn less than 30°
    let mut root: Vec<usize> = (0..glued.len()).collect();
    fn find(r: &mut [usize], mut i: usize) -> usize {
        while r[i] != i {
            r[i] = r[r[i]];
            i = r[i];
        }
        i
    }
    let mut edge: FxMap<(u32, u32), Vec<usize>> = FxMap::default();
    for (i, gf) in glued.iter().enumerate() {
        for (a, b) in [(0, 1), (1, 2), (2, 0)] {
            let (u, v) = (gf.nodes[a], gf.nodes[b]);
            edge.entry((u.min(v), u.max(v))).or_default().push(i);
        }
    }
    let mut keys: Vec<(u32, u32)> = edge.keys().copied().collect();
    keys.sort_unstable();
    for k in keys {
        let l = &edge[&k];
        for x in 0..l.len() {
            for y in x + 1..l.len() {
                let (i, j) = (l[x], l[y]);
                if glued[i].main == glued[j].main && dot(glued[i].n, glued[j].n) > 0.866 {
                    let (ri, rj) = (find(&mut root, i), find(&mut root, j));
                    if ri != rj {
                        root[ri.max(rj)] = ri.min(rj);
                    }
                }
            }
        }
    }
    let group: Vec<usize> = (0..glued.len()).map(|i| find(&mut root, i)).collect();
    let mut garea: FxMap<usize, f64> = FxMap::default();
    for (i, gf) in glued.iter().enumerate() {
        *garea.entry(group[i]).or_insert(0.0) += gf.area;
    }
    // each node's stretch: on the part that leads the rest (largest lattice, then first), then the larger, then first
    let mut faces_of: FxMap<u32, Vec<(usize, usize)>> = FxMap::default();
    for (i, gf) in glued.iter().enumerate() {
        for (j, &v) in gf.nodes.iter().enumerate() {
            faces_of.entry(v).or_default().push((i, j));
        }
    }
    let better = |x: usize, y: usize| -> bool {
        let (a, b) = (glued[x].main as usize, glued[y].main as usize);
        if a != b {
            return leads(h, a, b);
        }
        let (sa, sb) = (garea[&group[x]], garea[&group[y]]);
        if sa != sb {
            return sa > sb;
        }
        group[x] < group[y]
    };
    let mut chosen: FxMap<u32, usize> = FxMap::default();
    for (&v, l) in &faces_of {
        let mut best = l[0].0;
        for &(i, _) in &l[1..] {
            if group[i] != group[best] && better(i, best) {
                best = i;
            }
        }
        chosen.insert(v, group[best]);
    }
    // the basis's coefficients ũ_j = Σ M_ji·u_i / D_j over the node's stretch (with D_j, and the stretch's normal
    // there by its faces' areas), then each node's movement: a corner's own, a middle node's (1 − 2α)·ũ_m + α·(ũ of its
    // ends), the three on the same stretch
    let tilde = |v: u32| -> Option<(Vec<(u32, f64)>, f64, V)> {
        let gv = chosen[&v];
        let mut dj = 0.0;
        let mut nn = [0.0; 3];
        let mut all: Vec<(u32, f64)> = Vec::new();
        for &(i, j) in &faces_of[&v] {
            if group[i] != gv {
                continue;
            }
            if !glued[i].whole {
                return None;
            }
            dj += glued[i].dd[j];
            for d in 0..3 {
                nn[d] += glued[i].area * glued[i].n[d];
            }
            all.extend_from_slice(&glued[i].m[j]);
        }
        all.sort_by_key(|e| e.0);
        let mut merged: Vec<(u32, f64)> = Vec::with_capacity(all.len());
        for (i, w) in all {
            match merged.last_mut() {
                Some(l) if l.0 == i => l.1 += w,
                _ => merged.push((i, w)),
            }
        }
        Some((merged.into_iter().filter(|e| e.1 != 0.0).map(|(i, w)| (i, w / dj)).collect(), dj, nn))
    };
    let mut ends: FxMap<u32, (u32, u32)> = FxMap::default();
    for gf in &glued {
        for (m, (u, v)) in [(3, (0, 1)), (4, (1, 2)), (5, (2, 0))] {
            ends.insert(gf.nodes[m], (gf.nodes[u], gf.nodes[v]));
        }
    }
    let mut nodes: Vec<u32> = faces_of.keys().copied().collect();
    nodes.sort_unstable();
    let tl: FxMap<u32, Option<(Vec<(u32, f64)>, f64, V)>> = nodes.iter().map(|&v| (v, tilde(v))).collect();
    let mut out: FxMap<u32, Vec<(u32, f64)>> = FxMap::default();
    let mut tildes: FxMap<u32, Tilde> = FxMap::default();
    for &v in &nodes {
        let Some((tv, dj, nn)) = &tl[&v] else { continue };
        let l = dot(*nn, *nn).sqrt();
        tildes.insert(v, Tilde { row: tv.clone(), d: *dj, n: if l > 0.0 { nn.map(|x| x / l) } else { [0.0; 3] }, main: glued[chosen[&v]].main });
        match ends.get(&v) {
            None => {
                out.insert(v, tv.clone());
            }
            Some(&(a, b)) => {
                if chosen[&a] != chosen[&v] || chosen[&b] != chosen[&v] {
                    continue;
                }
                let (Some(ta), Some(tb)) = (&tl[&a], &tl[&b]) else { continue };
                let mut all: Vec<(u32, f64)> = tv.iter().map(|&(i, w)| (i, (1.0 - 2.0 * ALPHA) * w)).collect();
                all.extend(ta.0.iter().chain(&tb.0).map(|&(i, w)| (i, ALPHA * w)));
                all.sort_by_key(|e| e.0);
                let mut merged: Vec<(u32, f64)> = Vec::with_capacity(all.len());
                for (i, w) in all {
                    match merged.last_mut() {
                        Some(l) if l.0 == i => l.1 += w,
                        _ => merged.push((i, w)),
                    }
                }
                out.insert(v, merged);
            }
        }
    }
    Mortar { rows: out, tilde: tildes }
}

/// A tie's row: the unknown, those it follows and how much of each, and what it has besides.
pub(crate) type Row = (u32, Vec<(u32, f64)>, f64);

/// A boundary face of a part that passes heat to the part it lies on through a contact conductance (heat_rows): the
/// face (over all the parts' faces in turn), the conductance (W/(mm²·K)), and per node of it (corners a, b, c, then the
/// middles of ab, bc, ca) the other part's temperature where it lies, as its nodes and how much of each (over all the
/// parts' nodes in turn: the mortar's row where the faces round the node are covered all over, so the heat each face
/// passes reaches the other part's nodes as a flux on its own faces would, else its point's), and per corner the same
/// through the other face's corners alone at its point (the corners' model).
#[derive(Clone, Debug)]
pub struct HeatFace {
    pub face: u32,
    pub hc: f64,
    pub rows: [Vec<(u32, f64)>; 6],
    pub rows1: [Vec<(u32, f64)>; 3],
}

/// Where heat passes between parts that touch (heat_parts.rs), over all the parts' nodes in turn: the temperatures of
/// the nodes that follow another part as a glued node's movement does (hold(): the mortar's ties where the faces round
/// a node are covered all over, else its point on the face it touches, or the element it is inside), and the corners'
/// (their faces' or elements' corners, for the corners' model); but where `hc(part followed, part that follows)` is
/// finite (a contact conductance, W/(mm²·K), rather than one piece), the follower's faces whose corners all touch that
/// part pass heat to it through the conductance instead (HeatFace), and none of its nodes touching it follow it.
pub(crate) fn heat_rows(parts: &[&Tet10], h: &[f64], touches: &[Touch], inside: &[Inside], hc: &dyn Fn(u32, u32) -> f64) -> (Vec<Row>, Vec<Row>, Vec<HeatFace>) {
    let np = parts.len();
    let mut first = vec![0usize; np + 1];
    for (k, t) in parts.iter().enumerate() {
        first[k + 1] = first[k] + t.nodes();
    }
    let part_of = |v: u32| first.partition_point(|&f| f <= v as usize) - 1;
    let through = |t: &Touch| hc(t.part, part_of(t.node) as u32).is_finite();
    let mut by: FxMap<u32, usize> = FxMap::default();
    for (i, t) in touches.iter().enumerate() {
        by.insert(t.node, i);
    }
    // the glued: the mortar's rows where the faces round a node are covered all over, else its point's
    let glued: Vec<Touch> = touches.iter().filter(|t| !through(t)).copied().collect();
    let mo = mortar(parts, &first, h, &glued);
    let mut node_rows: FxMap<u32, Vec<(u32, f64)>> = FxMap::default();
    for (&v, r) in &mo.rows {
        node_rows.insert(v, r.clone());
    }
    for t in &glued {
        let nf = face_shapes(t.at);
        node_rows.entry(t.node).or_insert_with(|| (0..6).map(|i| (t.face[i], nf[i])).collect());
    }
    for t in inside {
        let ns = shapes(t.at);
        node_rows.entry(t.node).or_insert_with(|| (0..10).map(|i| (t.el[i], ns[i])).collect());
    }
    let mut rows: Vec<Row> = node_rows.into_iter().map(|(v, r)| (v, r, 0.0)).collect();
    rows.sort_by_key(|r| r.0);
    // the corners': a corner on a face, by where it lies on the face's corners; inside an element, its corners
    let corner = |v: u32| {
        let k = part_of(v);
        (v as usize - first[k]) < parts[k].corners
    };
    let mut crows: Vec<Row> = Vec::new();
    for t in &glued {
        if corner(t.node) {
            crows.push((t.node, (0..3).map(|i| (t.face[i], t.at[i])).collect(), 0.0));
        }
    }
    for t in inside {
        if corner(t.node) && !by.contains_key(&t.node) {
            crows.push((t.node, (0..4).map(|i| (t.el[i], t.at[i])).collect(), 0.0));
        }
    }
    crows.sort_by_key(|r| r.0);
    // the faces through a conductance: each follower face whose corners all touch the same part through one, each
    // node's row the mortar's (those faces' own) where there is one
    let apart: Vec<Touch> = touches.iter().filter(|t| through(t)).copied().collect();
    let mc = if apart.is_empty() { None } else { Some(mortar(parts, &first, h, &apart)) };
    let mut faces = Vec::new();
    let mut fo = 0u32;
    for (b, tb) in parts.iter().enumerate() {
        let ob = first[b] as u32;
        for q in &tb.faces {
            let f = fo;
            fo += 1;
            let g = q.map(|v| v + ob);
            let tc: Vec<Option<&Touch>> = g.iter().map(|v| by.get(v).map(|&i| &touches[i])).collect();
            let Some(a) = tc[0].map(|t| t.part) else { continue };
            if !tc[..3].iter().all(|t| t.is_some_and(|t| t.part == a && through(t))) {
                continue;
            }
            let k = hc(a, b as u32);
            let row = |t: &Touch| match mc.as_ref().and_then(|m| m.rows.get(&t.node)) {
                Some(r) => r.clone(),
                None => {
                    let nf = face_shapes(t.at);
                    (0..6).map(|i| (t.face[i], nf[i])).filter(|e| e.1 != 0.0).collect::<Vec<_>>()
                }
            };
            let mut rs: [Vec<(u32, f64)>; 6] = Default::default();
            for i in 0..3 {
                rs[i] = row(tc[i].unwrap());
            }
            // a middle node that touches nothing of that part: halfway between its ends' (exact for what is linear)
            for (m, (u, w)) in [(3, (0, 1)), (4, (1, 2)), (5, (2, 0))] {
                rs[m] = match tc[m].filter(|t| t.part == a) {
                    Some(t) => row(t),
                    None => {
                        let mut all: Vec<(u32, f64)> = rs[u].iter().chain(&rs[w]).map(|&(j, x)| (j, 0.5 * x)).collect();
                        all.sort_by_key(|e| e.0);
                        let mut merged: Vec<(u32, f64)> = Vec::with_capacity(all.len());
                        for (j, x) in all {
                            match merged.last_mut() {
                                Some(l) if l.0 == j => l.1 += x,
                                _ => merged.push((j, x)),
                            }
                        }
                        merged
                    }
                };
            }
            let rows1 = [0, 1, 2].map(|i| {
                let t = tc[i].unwrap();
                (0..3).map(|c| (t.face[c], t.at[c])).filter(|e| e.1 != 0.0).collect::<Vec<_>>()
            });
            faces.push(HeatFace { face: f, hc: k, rows: rs, rows1 });
        }
    }
    (rows, crows, faces)
}

/// A node's ũ where the faces round it on its stretch are covered all over: the nodes of the faces under them it
/// follows and how much of each (Σ M·u / D), D (its share of the area in the mortar basis, mm²), the stretch's normal
/// there (out of its part), and the part the stretch lies on.
struct Tilde {
    row: Vec<(u32, f64)>,
    d: f64,
    n: V,
    main: u32,
}

/// The mortar ties (mortar): per node, its row as a glued node; per node of a stretch covered all over, its ũ.
struct Mortar {
    rows: FxMap<u32, Vec<(u32, f64)>>,
    tilde: FxMap<u32, Tilde>,
}

/// Each boundary face's three neighbours across its corner edges (ab, bc, ca; MAX: none).
/// How far each boundary face of a part stands off the smooth face it is laid on: more than nothing where that bulges
/// out of the part (a pin's side), less where it is hollow (its hole's). The elements' sides are straight and their
/// corners on the smooth face, so on a round face each face is a chord of it; the smooth face's normal at each corner
/// (its faces' there, by their areas, but those turned 30° or more from this one: across a sharp edge) leans out from
/// the face's middle where it bulges and in where it is hollow, and a sixth of how far, summed over the corners (each
/// lean times the corner's way from the middle), is how far a ball's face stands off it at its middle (ρ²/2R); nothing
/// on a flat face.
fn face_bows(t: &Tet10) -> Vec<f64> {
    let (cnt, list) = own_faces(t);
    let geo: Vec<(V, f64, V)> = t
        .faces
        .iter()
        .map(|q| {
            let (p0, p1, p2) = (t.x[q[0] as usize], t.x[q[1] as usize], t.x[q[2] as usize]);
            let nf = cross(sub(p1, p0), sub(p2, p0));
            let l = dot(nf, nf).sqrt();
            let n = if l > 0.0 { nf.map(|x| x / l) } else { [0.0; 3] };
            (n, 0.5 * l, [0, 1, 2].map(|k| (p0[k] + p1[k] + p2[k]) / 3.0))
        })
        .collect();
    t.faces
        .iter()
        .enumerate()
        .map(|(f, q)| {
            let (nf, _, cf) = geo[f];
            let mut s = 0.0;
            for &v in &q[..3] {
                let mut nv = [0.0; 3];
                for &g in &list[cnt[v as usize] as usize..cnt[v as usize + 1] as usize] {
                    let (ng, ag, _) = geo[g as usize];
                    if dot(ng, nf) >= 0.866 {
                        for k in 0..3 {
                            nv[k] += ag * ng[k];
                        }
                    }
                }
                let l = dot(nv, nv).sqrt();
                if l > 0.0 {
                    s += dot(sub(nv.map(|x| x / l), nf), sub(t.x[v as usize], cf));
                }
            }
            s / 6.0
        })
        .collect()
}

fn face_neighbours(t: &Tet10) -> Vec<[u32; 3]> {
    let mut by: FxMap<(u32, u32), Vec<u32>> = FxMap::default();
    for (f, q) in t.faces.iter().enumerate() {
        for (a, b) in [(q[0], q[1]), (q[1], q[2]), (q[2], q[0])] {
            by.entry((a.min(b), a.max(b))).or_default().push(f as u32);
        }
    }
    t.faces
        .iter()
        .enumerate()
        .map(|(f, q)| {
            [(q[0], q[1]), (q[1], q[2]), (q[2], q[0])].map(|(a, b)| by.get(&(a.min(b), a.max(b))).and_then(|l| l.iter().find(|&&g| g != f as u32).copied()).unwrap_or(u32::MAX))
        })
        .collect()
}

/// The ties of a contact node's movements by conditions cs·ũ = cs·(Σ w·u, the other's where it meets it) + c0 (1 to
/// 3 of them): as many of its unknowns tied as conditions can be kept (the first first; fewer where supports hold
/// some), of those no support holds the ones where the kept conditions' columns are best (the largest determinant),
/// each from the other's, the node's own others, and (a middle node under the mortar basis, its movement
/// (1 − 2α)·ũ + α·(its ends')) its ends'. Per tied unknown (numbered by dof(node, d)), its row and constant.
/// The eigenvalues of a symmetric 6 × 6 matrix and its eigenvectors (as columns), by Jacobi's rotations.
fn eigen6(mut a: [[f64; 6]; 6]) -> ([f64; 6], [[f64; 6]; 6]) {
    let mut v = [[0.0; 6]; 6];
    for (i, r) in v.iter_mut().enumerate() {
        r[i] = 1.0;
    }
    for _ in 0..60 {
        let off: f64 = (0..6).flat_map(|p| (p + 1..6).map(move |q| (p, q))).map(|(p, q)| a[p][q] * a[p][q]).sum();
        let diag: f64 = (0..6).map(|i| a[i][i] * a[i][i]).sum();
        if !(off > 1e-30 * diag) {
            break;
        }
        for p in 0..6 {
            for q in p + 1..6 {
                if a[p][q] == 0.0 {
                    continue;
                }
                let th = (a[q][q] - a[p][p]) / (2.0 * a[p][q]);
                let t = if th >= 0.0 { 1.0 } else { -1.0 } / (th.abs() + (th * th + 1.0).sqrt());
                let c = 1.0 / (t * t + 1.0).sqrt();
                let s = t * c;
                for k in 0..6 {
                    let (x, y) = (a[k][p], a[k][q]);
                    a[k][p] = c * x - s * y;
                    a[k][q] = s * x + c * y;
                }
                for k in 0..6 {
                    let (x, y) = (a[p][k], a[q][k]);
                    a[p][k] = c * x - s * y;
                    a[q][k] = s * x + c * y;
                }
                for r in v.iter_mut() {
                    let (x, y) = (r[p], r[q]);
                    r[p] = c * x - s * y;
                    r[q] = s * x + c * y;
                }
            }
        }
    }
    ([0, 1, 2, 3, 4, 5].map(|i| a[i][i]), v)
}

fn add3(a: V, b: V) -> V {
    [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
}

fn tie_rows(node: u32, w: &[(u32, f64)], mid: Option<(u32, u32)>, cs: &[V], c0: &[f64], free: [bool; 3], dof: &dyn Fn(u32, usize) -> u32) -> Vec<(u32, Vec<(u32, f64)>, f64)> {
    let s = if mid.is_some() { 1.0 - 2.0 * ALPHA } else { 1.0 };
    let subsets = |m: usize, n: usize| -> Vec<Vec<usize>> {
        match (m, n) {
            (1, _) => (0..n).map(|d| vec![d]).collect(),
            (2, 2) => vec![vec![0, 1]],
            (2, _) => vec![vec![0, 1], vec![0, 2], vec![1, 2]],
            _ => vec![vec![0, 1, 2]],
        }
    };
    // the conditions kept and the unknowns tied: as many as can be, the first conditions first, of the unknowns free
    // those where the conditions' columns are best (a determinant of at least 0.3)
    let mut found = None;
    'm: for m in (1..=cs.len()).rev() {
        for rs in subsets(m, cs.len()) {
            let mut best: Option<(f64, Vec<usize>)> = None;
            for t in subsets(m, 3) {
                if t.iter().any(|&d| !free[d]) {
                    continue;
                }
                let at = |r: usize, a: usize| cs[rs[r]][t[a]];
                let det = match m {
                    1 => at(0, 0),
                    2 => at(0, 0) * at(1, 1) - at(0, 1) * at(1, 0),
                    _ => dot([at(0, 0), at(1, 0), at(2, 0)], cross([at(0, 1), at(1, 1), at(2, 1)], [at(0, 2), at(1, 2), at(2, 2)])),
                };
                if best.as_ref().is_none_or(|b| det.abs() > b.0.abs()) {
                    best = Some((det, t));
                }
            }
            if let Some((det, t)) = best.filter(|b| b.0.abs() >= 0.3) {
                found = Some((rs, t, det));
                break 'm;
            }
        }
    }
    let Some((rs, tied, det)) = found else { return Vec::new() };
    let m = rs.len();
    let cs: Vec<V> = rs.iter().map(|&r| cs[r]).collect();
    let c0: Vec<f64> = rs.iter().map(|&r| c0[r]).collect();
    let t = &tied;
    // the inverse of the kept conditions' columns at the tied unknowns
    let g: Vec<Vec<f64>> = match m {
        1 => vec![vec![1.0 / det]],
        2 => vec![vec![cs[1][t[1]] / det, -cs[0][t[1]] / det], vec![-cs[1][t[0]] / det, cs[0][t[0]] / det]],
        _ => {
            let col = |a: usize| [cs[0][t[a]], cs[1][t[a]], cs[2][t[a]]];
            let (k0, k1, k2) = (col(0), col(1), col(2));
            [cross(k1, k2), cross(k2, k0), cross(k0, k1)].iter().map(|r| r.map(|x| x / det).to_vec()).collect()
        }
    };
    let own: Vec<usize> = (0..3).filter(|d| !tied.contains(d)).collect();
    let mut out = Vec::with_capacity(m);
    for (a, &t) in tied.iter().enumerate() {
        // its weight on each condition, and so on each direction d of the others' movement
        let q: [f64; 3] = [0, 1, 2].map(|d| (0..m).map(|r| g[a][r] * cs[r][d]).sum::<f64>());
        let mut row: Vec<(u32, f64)> = Vec::with_capacity(3 * w.len() + 8);
        for d in 0..3 {
            if q[d] != 0.0 {
                row.extend(w.iter().map(|&(i, wi)| (dof(i, d), s * q[d] * wi)));
                if let Some((ea, eb)) = mid {
                    row.push((dof(ea, d), ALPHA * q[d]));
                    row.push((dof(eb, d), ALPHA * q[d]));
                }
            }
        }
        for &f in &own {
            let x: f64 = (0..m).map(|r| g[a][r] * cs[r][f]).sum();
            if x != 0.0 {
                row.push((dof(node, f), -x));
            }
        }
        let k: f64 = (0..m).map(|r| g[a][r] * c0[r]).sum();
        out.push((dof(node, t), row, s * k));
    }
    out
}

/// Each node's boundary faces (those of node v: list[cnt[v]..cnt[v + 1]]).
fn own_faces(t: &Tet10) -> (Vec<u32>, Vec<u32>) {
    let nn = t.nodes();
    let mut cnt = vec![0u32; nn + 1];
    for q in &t.faces {
        for &v in q {
            cnt[v as usize + 1] += 1;
        }
    }
    for v in 0..nn {
        cnt[v + 1] += cnt[v];
    }
    let mut fill = cnt.clone();
    let mut list = vec![0u32; cnt[nn] as usize];
    for (f, q) in t.faces.iter().enumerate() {
        for &v in q {
            list[fill[v as usize] as usize] = f as u32;
            fill[v as usize] += 1;
        }
    }
    (cnt, list)
}

/// The parts' operator: y = Tᵀ·K·T·x over all their unknowns (each part's K on its own, and the walls' joined to
/// them), the tied entries of y left at nothing; with `shift`, Tᵀ·K·(T·x + c), the ties' constants put in (a whole
/// movement's forces, not the solve's operator).
struct Op<'a> {
    parts: &'a [&'a Tet10],
    first: &'a [usize],
    ties: &'a Ties,
    full: &'a RefCell<Vec<f64>>,
    walls: Option<&'a Walls>,
    shift: bool,
}

impl Op<'_> {
    fn apply(&self, x: &[f64], y: &mut [f64]) {
        let mut u = self.full.borrow_mut();
        u.resize(x.len(), 0.0);
        par::chunks(&mut u, &|o, c| c.copy_from_slice(&x[o..o + c.len()]));
        self.ties.spread(&mut u);
        if self.shift {
            self.ties.shift(&mut u);
        }
        for (k, t) in self.parts.iter().enumerate() {
            let (a, b) = (3 * self.first[k], 3 * self.first[k + 1]);
            t.apply(&u[a..b], &mut y[a..b]);
        }
        if let Some(w) = self.walls {
            w.add(&u, y);
        }
        self.ties.gather(y);
    }
}

/// A part's middle nodes and its corners', for the passes between the quadratic unknowns and the corners' (as
/// solve::Multigrid keeps them).
struct Mids {
    corners: usize,
    /// per middle node: its edge's two corners
    ends: Vec<(u32, u32)>,
    /// per corner: the middle nodes of its edges (list[first[c]..first[c + 1]])
    first: Vec<u32>,
    list: Vec<u32>,
}

impl Mids {
    fn new(t: &Tet10) -> Mids {
        let corners = t.corners;
        let ends = t.ends.clone();
        let mut first = vec![0u32; corners + 1];
        for &(i, j) in &ends {
            first[i as usize + 1] += 1;
            first[j as usize + 1] += 1;
        }
        for c in 0..corners {
            first[c + 1] += first[c];
        }
        let mut fill = first.clone();
        let mut list = vec![0u32; 2 * ends.len()];
        for (m, &(i, j)) in ends.iter().enumerate() {
            for c in [i, j] {
                list[fill[c as usize] as usize] = m as u32;
                fill[c as usize] += 1;
            }
        }
        Mids { corners, ends, first, list }
    }
}

/// Each part's stiffness on its corners alone (linear tetrahedra) over the unknowns no support holds, and those
/// unknowns' places among its corners' (3 a corner): the corners' model's pieces, the same while the supports are.
type Blocks = (Vec<Csr>, Vec<Vec<u32>>);

fn corner_blocks(parts: &[&Tet10], first: &[usize], supports: &[bool]) -> Blocks {
    let mut blocks = Vec::with_capacity(parts.len());
    let mut own: Vec<Vec<u32>> = Vec::with_capacity(parts.len());
    for (k, t) in parts.iter().enumerate() {
        let c = t.corners;
        let mut dk = vec![u32::MAX; 3 * c];
        let mut back = Vec::new();
        for l in 0..3 * c {
            if !supports[3 * first[k] + l] {
                dk[l] = back.len() as u32;
                back.push(l as u32);
            }
        }
        blocks.push(linear_stiffness(t, &dk, back.len()));
        own.push(back);
    }
    (blocks, own)
}

/// 1 over the diagonal the smoothing scales by (0 where held): each part's (and the walls' joined to them), a tied
/// unknown's added to each it follows by the square of its weight (the product's own diagonal less the cross terms
/// between tied nodes, enough for the smoothing's scale); frame members' ends left out when the smoothing takes them
/// whole (`members` false: Grip).
fn smoothing_dinv(parts: &[&Tet10], first: &[usize], walls: Option<&Walls>, ties: &Ties, held: &[bool], members: bool) -> Vec<f64> {
    let n2 = held.len();
    let mut d = vec![0.0; n2];
    for (k, t) in parts.iter().enumerate() {
        d[3 * first[k]..3 * first[k + 1]].copy_from_slice(&t.diagonal());
    }
    if let Some(w) = walls {
        for (a, b) in d.iter_mut().zip(w.diagonal(n2, members)) {
            *a += b;
        }
    }
    for i in 0..ties.len() {
        let s = ties.dof[i] as usize;
        let (to, w) = ties.row(i);
        for (&j, &wj) in to.iter().zip(w) {
            d[j as usize] += wj * wj * d[s];
        }
    }
    (0..n2).map(|i| if held[i] || d[i] <= 0.0 { 0.0 } else { 1.0 / d[i] }).collect()
}

/// The preconditioner for parts tied together: as solve::Multigrid's, over all their unknowns.
struct JoinedMg {
    dinv: Vec<f64>,
    grip: Option<Grip>,
    top: f64,
    degree: usize,
    mids: Vec<Mids>,
    /// the corners' model: per corner unknown over all the parts' corners (3 a corner), its unknown in the model (or
    /// MAX: held, or tied); per model unknown, its corner unknown; and the tied corner unknowns, each following the
    /// corners of the face it lies on
    dof1: Vec<u32>,
    free1: Vec<u32>,
    cties: Ties,
    amg: Amg,
    work: Work,
    res: Vec<f64>,
    r1: Vec<f64>,
    x1: Vec<f64>,
    full: Vec<f64>,
}

impl JoinedMg {
    #[allow(clippy::too_many_arguments)]
    fn new(parts: &[&Tet10], first: &[usize], cfirst: &[usize], op: &dyn Fn(&[f64], &mut [f64]), ties: &Ties, cties: Ties, blocks: &Blocks, held: &[bool], degree: usize, walls: Option<&Walls>, float: Option<(&[u32], usize)>) -> JoinedMg {
        let n2 = held.len();
        let dinv_of = |members: bool| smoothing_dinv(parts, first, walls, ties, held, members);
        let dinv = dinv_of(true);
        let tp = top(op, &dinv, Some(held), 12);
        // far above the parts' own (2 or 3): frame members' ends gripping them, taken whole where few enough
        let rows = walls.map_or(0, |w| w.member.iter().filter(|&&m| m).count());
        let (dinv, grip, tp) = match walls.filter(|_| tp > Grip::TOP && rows > 0 && rows <= Grip::MOST) {
            Some(w) => {
                let dinv = dinv_of(false);
                let g = Grip::new(w, ties, held, &dinv);
                let tp = top_by(op, &|r: &[f64], z: &mut [f64]| g.apply(&dinv, r, z), Some(held), n2, 12);
                (dinv, Some(g), tp)
            }
            None => (dinv, None, tp),
        };
        let mids: Vec<Mids> = parts.iter().map(|t| Mids::new(t)).collect();
        // the corners' unknowns: each part's model over those no support holds (the tied among them), then the tied
        // taken out through the corners' ties
        let nc = cfirst[parts.len()];
        let mut ctied = vec![u32::MAX; 3 * nc];
        for i in 0..cties.len() {
            ctied[cties.dof[i] as usize] = i as u32;
        }
        let mut dof1 = vec![u32::MAX; 3 * nc];
        let mut free1 = Vec::new();
        for (k, t) in parts.iter().enumerate() {
            for l in 0..3 * t.corners {
                let jc = 3 * cfirst[k] + l;
                if !held[3 * first[k] + l] && ctied[jc] == u32::MAX {
                    dof1[jc] = free1.len() as u32;
                    free1.push(jc as u32);
                }
            }
        }
        let a1 = fold(&blocks.0, &blocks.1, cfirst, &dof1, &free1, &cties, &ctied);
        // walls lying on the parts: their stiffness where they lie, on the corners' model too
        let a1 = match walls.filter(|w| !w.rows.is_empty()) {
            Some(w) => plus(&a1, skin(w, parts, first, cfirst, &dof1, &cties, &ctied)),
            None => a1,
        };
        // rigid movements about the parts' middle, over the corners with free unknowns numbered in turn
        let mut pos = Vec::with_capacity(nc);
        for t in parts {
            pos.extend_from_slice(&t.x[..t.corners]);
        }
        let mut mid = [0.0; 3];
        for p in &pos {
            for a in 0..3 {
                mid[a] += p[a] / nc as f64;
            }
        }
        let mut nn = vec![u32::MAX; nc];
        let mut nodes = 0u32;
        let node: Vec<u32> = free1
            .iter()
            .map(|&j| {
                let n = j as usize / 3;
                if nn[n] == u32::MAX {
                    nn[n] = nodes;
                    nodes += 1;
                }
                nn[n]
            })
            .collect();
        let b: Vec<[f64; 6]> = free1
            .iter()
            .map(|&j| {
                let p = pos[j as usize / 3];
                rigid([p[0] - mid[0], p[1] - mid[1], p[2] - mid[2]], j as usize % 3)
            })
            .collect();
        // Groups of parts held only through walls joined to them: the corners' model, which has the parts and not the
        // walls, holds nothing of their rigid movements, so its coarsest level would take them as huge, and the
        // solve crawls (two blocks bridged by a plate, one held: 209 iterations) or stalls. Their stiffness with the
        // walls, E = Wᵀ·A·W (W their rigid movements over all their unknowns), is put on that level instead.
        let outside = float.filter(|f| f.1 > 0).map(|(of, groups)| {
            let part_of = |v: usize| first.partition_point(|&f| f <= v) - 1;
            let gq: Vec<u32> = (0..n2).map(|q| if held[q] { u32::MAX } else { of[part_of(q / 3)] }).collect();
            let at = |q: usize| {
                let k = part_of(q / 3);
                let p = parts[k].x[q / 3 - first[k]];
                rigid([p[0] - mid[0], p[1] - mid[1], p[2] - mid[2]], q % 3)
            };
            let m6 = 6 * groups;
            let mut e = vec![0.0; m6 * m6];
            let (mut w, mut y) = (vec![0.0; n2], vec![0.0; n2]);
            for col in 0..m6 {
                let (g, c) = ((col / 6) as u32, col % 6);
                for (q, v) in w.iter_mut().enumerate() {
                    *v = if gq[q] == g { at(q)[c] } else { 0.0 };
                }
                op(&w, &mut y);
                for q in 0..n2 {
                    let h = gq[q] as usize;
                    if h < groups {
                        let r = at(q);
                        for p in 0..6 {
                            e[(6 * h + p) * m6 + col] += r[p] * y[q];
                        }
                    }
                }
            }
            for i in 0..m6 {
                for j in 0..i {
                    let s = 0.5 * (e[i * m6 + j] + e[j * m6 + i]);
                    e[i * m6 + j] = s;
                    e[j * m6 + i] = s;
                }
            }
            let mut group = vec![u32::MAX; nodes as usize];
            for (&j, &k) in free1.iter().zip(&node) {
                let c = j as usize / 3;
                group[k as usize] = of[cfirst.partition_point(|&f| f <= c) - 1];
            }
            Outside { group, groups, e }
        });
        let amg = Amg::held(a1, node, nodes as usize, b, 2, outside);
        let n1 = free1.len();
        JoinedMg { dinv, grip, top: tp, degree, mids, dof1, free1, cties, amg, work: Work::default(), res: vec![0.0; n2], r1: vec![0.0; n1], x1: vec![0.0; n1], full: vec![0.0; 3 * nc] }
    }

    /// Smoothing from z (from nothing when `zero`): Chebyshev's on D⁻¹·A, or on M⁻¹·A with the members' grip.
    fn smooth(&mut self, op: &dyn Fn(&[f64], &mut [f64]), held: &[bool], r: &[f64], z: &mut [f64], zero: bool) {
        let span = (self.top / RATIO, self.top);
        match &self.grip {
            Some(g) => {
                let dinv = &self.dinv;
                chebyshev_by(op, &|x: &[f64], y: &mut [f64]| g.apply(dinv, x, y), span, self.degree, r, z, zero, Some(held), &mut self.work)
            }
            None => chebyshev(op, &self.dinv, span, self.degree, r, z, zero, Some(held), &mut self.work),
        }
    }

    /// z ≈ A⁻¹·r: smoothing, the corners' correction, smoothing.
    #[allow(clippy::too_many_arguments)]
    fn apply(&mut self, first: &[usize], cfirst: &[usize], op: &dyn Fn(&[f64], &mut [f64]), held: &[bool], r: &[f64], z: &mut [f64]) {
        self.smooth(op, held, r, z, true);
        op(z, &mut self.res);
        par::chunks(&mut self.res, &|o, c| {
            for (i, v) in c.iter_mut().enumerate() {
                *v = if held[o + i] { 0.0 } else { r[o + i] - *v };
            }
        });
        // to each part's corners: a middle node's share half to each end
        for (k, m) in self.mids.iter().enumerate() {
            let res = &self.res[3 * first[k]..3 * first[k + 1]];
            let nc = m.corners;
            par::chunks(&mut self.full[3 * cfirst[k]..3 * cfirst[k + 1]], &|o, c| {
                for (i, v) in c.iter_mut().enumerate() {
                    let d = o + i;
                    let (corner, a) = (d / 3, d % 3);
                    let mut s = res[d];
                    for &e in &m.list[m.first[corner] as usize..m.first[corner + 1] as usize] {
                        s += 0.5 * res[3 * (nc + e as usize) + a];
                    }
                    *v = s;
                }
            });
        }
        self.cties.gather(&mut self.full);
        {
            let (full, free1) = (&self.full, &self.free1);
            par::chunks(&mut self.r1, &|o, c| {
                for (i, v) in c.iter_mut().enumerate() {
                    *v = full[free1[o + i] as usize];
                }
            });
        }
        self.amg.cycle(&self.r1, &mut self.x1);
        {
            let (x1, dof1) = (&self.x1, &self.dof1);
            par::chunks(&mut self.full, &|o, c| {
                for (i, v) in c.iter_mut().enumerate() {
                    let k = dof1[o + i];
                    *v = if k == u32::MAX { 0.0 } else { x1[k as usize] };
                }
            });
        }
        self.cties.spread(&mut self.full);
        for (k, m) in self.mids.iter().enumerate() {
            let full = &self.full[3 * cfirst[k]..3 * cfirst[k + 1]];
            let hk = &held[3 * first[k]..3 * first[k + 1]];
            let nc = m.corners;
            let c3 = 3 * nc;
            par::chunks(&mut z[3 * first[k]..3 * first[k + 1]], &|o, c| {
                for (i, v) in c.iter_mut().enumerate() {
                    let d = o + i;
                    if hk[d] {
                        continue;
                    }
                    if d < c3 {
                        *v += full[d];
                    } else {
                        let (a, b) = m.ends[d / 3 - nc];
                        let q = d % 3;
                        *v += 0.5 * (full[3 * a as usize + q] + full[3 * b as usize + q]);
                    }
                }
            });
        }
        self.smooth(op, held, r, z, false);
    }
}

/// Frame members' ends gripping the parts, for the smoothing. A member's end follows the rigid movement that fits its
/// footprint best (walls.rs fit_rows), so its stiffness reaches the parts as a dense block of low rank over every
/// unknown there, and where the footprint is narrow one way its turn that way is fitted over a few mm, and the block is
/// far stiffer than any of those unknowns alone. A 20 mm bar lying on a block put the top of D⁻¹·A at 215 against the
/// parts' 2 or 3, and no smoothing by the diagonal (nor any span of Chebyshev's) dealt with both: 1,000 iterations. So
/// the smoothing takes M = D + Tᵀ·S·T whole (T the members' rows over the free unknowns, S the walls' stiffness on them
/// with the other rows held, D the diagonal without them), by Woodbury's identity: M⁻¹·r = D⁻¹·(r − Tᵀ·S·y), where
/// (I + G·S)·y = T·D⁻¹·r and G = T·D⁻¹·Tᵀ; I + G·S is factored once (dense, k × k for k rows). The bar on the block: top
/// 4, 48 to 100 iterations; members standing on a block or pushed into a socket as before (13 to 21).
struct Grip {
    /// per member row, the free unknowns it follows (through the ties) and how much of each
    t: Ties,
    s: Vec<f64>,
    lu: Vec<f64>,
    piv: Vec<usize>,
}

impl Grip {
    /// the top of D⁻¹·A past which the members' ends are taken whole (the parts' own: 2 or 3; members standing on a block
    /// or pushed into a socket stay below it, and are smoothed as before)
    const TOP: f64 = 20.0;
    /// the most rows taken whole (the factor's k³/3 steps: some 0.1 s in the module at this)
    const MOST: usize = 1200;

    fn new(w: &Walls, ties: &Ties, held: &[bool], dinv: &[f64]) -> Grip {
        let rows: Vec<usize> = (0..w.rows.len()).filter(|&i| w.member[i]).collect();
        let k = rows.len();
        let mut tied = vec![u32::MAX; held.len()];
        for i in 0..ties.len() {
            tied[ties.dof[i] as usize] = i as u32;
        }
        let mut t = Ties { first: vec![0], ..Default::default() };
        let mut acc: FxMap<u32, f64> = FxMap::default();
        for (a, &i) in rows.iter().enumerate() {
            acc.clear();
            let (to, wt) = w.rows.row(i);
            for (&j, &wj) in to.iter().zip(wt) {
                if tied[j as usize] != u32::MAX {
                    let (to2, w2) = ties.row(tied[j as usize] as usize);
                    for (&q, &wq) in to2.iter().zip(w2) {
                        if !held[q as usize] {
                            *acc.entry(q).or_insert(0.0) += wj * wq;
                        }
                    }
                } else if !held[j as usize] {
                    *acc.entry(j).or_insert(0.0) += wj;
                }
            }
            let mut e: Vec<(u32, f64)> = acc.iter().map(|(&q, &x)| (q, x)).collect();
            e.sort_unstable_by_key(|x| x.0);
            t.dof.push(a as u32);
            for (q, x) in e {
                t.to.push(q);
                t.w.push(x);
            }
            t.first.push(t.to.len() as u32);
        }
        let s = w.stiffness(&rows);
        // G = T·D⁻¹·Tᵀ, by the unknowns: the rows each is in
        let mut by: Vec<(u32, u32, f64)> = Vec::new();
        for a in 0..k {
            let (to, wt) = t.row(a);
            for (&q, &x) in to.iter().zip(wt) {
                by.push((q, a as u32, x));
            }
        }
        by.sort_unstable_by_key(|e| (e.0, e.1));
        let mut g = vec![0.0; k * k];
        let mut i = 0;
        while i < by.len() {
            let mut j = i;
            while j < by.len() && by[j].0 == by[i].0 {
                j += 1;
            }
            let di = dinv[by[i].0 as usize];
            for &(_, a, xa) in &by[i..j] {
                for &(_, b, xb) in &by[i..j] {
                    g[a as usize * k + b as usize] += xa * xb * di;
                }
            }
            i = j;
        }
        // I + G·S, its eigenvalues those of I + G^½·S·G^½ (all at least 1): factored with rows swapped for the
        // largest pivot
        let mut lu = vec![0.0; k * k];
        for a in 0..k {
            for c in 0..k {
                let gac = g[a * k + c];
                if gac != 0.0 {
                    for b in 0..k {
                        lu[a * k + b] += gac * s[c * k + b];
                    }
                }
            }
            lu[a * k + a] += 1.0;
        }
        let mut piv: Vec<usize> = (0..k).collect();
        for c in 0..k {
            let p = (c..k).fold(c, |p, i| if lu[i * k + c].abs() > lu[p * k + c].abs() { i } else { p });
            if p != c {
                for j in 0..k {
                    lu.swap(c * k + j, p * k + j);
                }
                piv.swap(c, p);
            }
            let d = lu[c * k + c];
            for i in c + 1..k {
                let f = lu[i * k + c] / d;
                lu[i * k + c] = f;
                if f != 0.0 {
                    for j in c + 1..k {
                        lu[i * k + j] -= f * lu[c * k + j];
                    }
                }
            }
        }
        Grip { t, s, lu, piv }
    }

    /// z = M⁻¹·r (nothing where dinv is: the held unknowns)
    fn apply(&self, dinv: &[f64], r: &[f64], z: &mut [f64]) {
        let k = self.piv.len();
        for ((z, r), d) in z.iter_mut().zip(r).zip(dinv) {
            *z = d * r;
        }
        let tz: Vec<f64> = (0..k)
            .map(|a| {
                let (to, wt) = self.t.row(a);
                to.iter().zip(wt).map(|(&q, &x)| x * z[q as usize]).sum()
            })
            .collect();
        let mut y: Vec<f64> = self.piv.iter().map(|&p| tz[p]).collect();
        for i in 0..k {
            let s: f64 = (0..i).map(|j| self.lu[i * k + j] * y[j]).sum();
            y[i] -= s;
        }
        for i in (0..k).rev() {
            let s: f64 = (i + 1..k).map(|j| self.lu[i * k + j] * y[j]).sum();
            y[i] = (y[i] - s) / self.lu[i * k + i];
        }
        // the members' forces on their rows, S·y, back to the unknowns
        for a in 0..k {
            let f: f64 = (0..k).map(|b| self.s[a * k + b] * y[b]).sum();
            let (to, wt) = self.t.row(a);
            for (&q, &x) in to.iter().zip(wt) {
                z[q as usize] -= dinv[q as usize] * x * f;
            }
        }
    }
}

/// Walls lying on the parts, as they stiffen the faces they lie on, for the corners' model: each wall triangle whose
/// corners all rest on one part, its stiffness taken through the rows its freedoms follow (to the parts' nodes, then
/// to their corners: a middle node half to each end, a tied corner to those it follows, a held one to nothing). The
/// corners' model has the parts alone, and where a wall is bonded over a part's face (a tube into a thin socket) the
/// two bend as one, far stiffer than the part: without the wall there its corrections overshoot (the robot dog's foot
/// hub: 169 iterations). The walls beyond where they rest stay out (the smoothing has them, and the hold of a group
/// they alone hold is on the coarsest level, Outside); a triangle on one part moves with it as one, so adds nothing
/// to that. Per row of the corners' model, the entries to add.
fn skin(w: &Walls, parts: &[&Tet10], first: &[usize], cfirst: &[usize], dof1: &[u32], cties: &Ties, ctied: &[u32]) -> Vec<FxMap<u32, f64>> {
    let nw = w.model.nodes;
    let mut on = vec![u32::MAX; nw];
    for r in &w.rests {
        on[r.node as usize] = r.part;
    }
    let mut row_of = vec![u32::MAX; 6 * nw];
    for (i, &g) in w.rows.dof.iter().enumerate() {
        row_of[g as usize] = i as u32;
    }
    // a solid unknown (3 a node over all the parts' nodes) on the corners' model, times s
    let corner = |j: usize, s: f64, out: &mut Vec<(u32, f64)>| {
        let (v, d) = (j / 3, j % 3);
        let k = first.partition_point(|&f| f <= v) - 1;
        let (l, t) = (v - first[k], parts[k]);
        let mut put = |c: usize, s: f64| {
            let jc = 3 * (cfirst[k] + c) + d;
            if dof1[jc] != u32::MAX {
                out.push((dof1[jc], s));
            } else if ctied[jc] != u32::MAX {
                let (to, wt) = cties.row(ctied[jc] as usize);
                for (&q, &wq) in to.iter().zip(wt) {
                    if dof1[q as usize] != u32::MAX {
                        out.push((dof1[q as usize], s * wq));
                    }
                }
            }
        };
        if l < t.corners {
            put(l, s);
        } else {
            let (a, b) = t.ends[l - t.corners];
            put(a as usize, 0.5 * s);
            put(b as usize, 0.5 * s);
        }
    };
    let mut add: Vec<FxMap<u32, f64>> = (0..dof1.iter().filter(|&&f| f != u32::MAX).count()).map(|_| FxMap::default()).collect();
    let mut rows: Vec<Vec<(u32, f64)>> = vec![Vec::new(); 18];
    let mut cols: Vec<u32> = Vec::new();
    for (e, tri) in w.model.tris.iter().enumerate() {
        let p = on[tri[0] as usize];
        if p == u32::MAX || tri.iter().any(|&v| on[v as usize] != p) {
            continue;
        }
        // R: the triangle's 18 freedoms (those held by the walls' own supports: none) on the corners' model
        cols.clear();
        for (a, &v) in tri.iter().enumerate() {
            for f in 0..6 {
                let r = &mut rows[6 * a + f];
                r.clear();
                let i = row_of[6 * v as usize + f];
                if i == u32::MAX {
                    continue;
                }
                let (to, wt) = w.rows.row(i as usize);
                for (&j, &wj) in to.iter().zip(wt) {
                    corner(j as usize, wj, r);
                }
                cols.extend(r.iter().map(|x| x.0));
            }
        }
        cols.sort_unstable();
        cols.dedup();
        let m = cols.len();
        let mut r = vec![0.0; 18 * m];
        for (i, row) in rows.iter().enumerate() {
            for &(c, x) in row {
                r[i * m + cols.binary_search(&c).unwrap()] += x;
            }
        }
        // Rᵀ·K·R
        let k = &w.model.els[e].k;
        let mut kr = vec![0.0; 18 * m];
        for i in 0..18 {
            for l in 0..18 {
                let kil = k[18 * i + l];
                if kil != 0.0 {
                    for c in 0..m {
                        kr[i * m + c] += kil * r[l * m + c];
                    }
                }
            }
        }
        for a in 0..m {
            let row = &mut add[cols[a] as usize];
            for b in 0..m {
                let v: f64 = (0..18).map(|i| r[i * m + a] * kr[i * m + b]).sum();
                if v != 0.0 {
                    *row.entry(cols[b]).or_insert(0.0) += v;
                }
            }
        }
    }
    add
}

/// a with each row's entries in add added (new columns after its own).
fn plus(a: &Csr, add: Vec<FxMap<u32, f64>>) -> Csr {
    let n = a.rows;
    let mut ptr = vec![0u32; n + 1];
    let (mut col, mut val) = (Vec::with_capacity(a.col.len()), Vec::with_capacity(a.val.len()));
    for (r, extra) in add.into_iter().enumerate() {
        let (s, e) = (a.ptr[r] as usize, a.ptr[r + 1] as usize);
        let mut extra = extra;
        for i in s..e {
            col.push(a.col[i]);
            val.push(a.val[i] + extra.remove(&a.col[i]).unwrap_or(0.0));
        }
        let mut rest: Vec<(u32, f64)> = extra.into_iter().collect();
        rest.sort_unstable_by_key(|x| x.0);
        for (c, v) in rest {
            col.push(c);
            val.push(v);
        }
        ptr[r + 1] = col.len() as u32;
    }
    Csr { rows: n, cols: a.cols, ptr, col, val, run: Vec::new() }
}

/// The corners' model over the free unknowns `free1` (dof1 back): Tᵀ·K·T, K each part's model (blocks, over its corner
/// unknowns no support holds, `own` giving each one's corner unknown in the part) and T taking each tied corner
/// unknown (ctied: its row of cties, or MAX) from those it follows. A row neither tied nor next to a tied unknown is
/// the part's own row, its columns renumbered; the rest are summed.
fn fold(blocks: &[Csr], own: &[Vec<u32>], cfirst: &[usize], dof1: &[u32], free1: &[u32], cties: &Ties, ctied: &[u32]) -> Csr {
    let n1 = free1.len();
    // where each corner unknown is in its part's model: (part, row)
    let nc3 = dof1.len();
    let mut at = vec![(u32::MAX, u32::MAX); nc3];
    for (k, back) in own.iter().enumerate() {
        for (r, &l) in back.iter().enumerate() {
            at[3 * cfirst[k] + l as usize] = (k as u32, r as u32);
        }
    }
    // per model unknown, the tied unknowns that follow it (and by how much)
    let mut inv: Vec<Vec<(u32, f64)>> = vec![Vec::new(); n1];
    for i in 0..cties.len() {
        let (to, w) = cties.row(i);
        for (&j, &wj) in to.iter().zip(w) {
            let p = dof1[j as usize];
            if p != u32::MAX {
                inv[p as usize].push((cties.dof[i], wj));
            }
        }
    }
    // a corner unknown's column in the model: itself, or what it follows
    let spread = |jc: usize, scale: f64, out: &mut Vec<(u32, f64)>| {
        let t = ctied[jc];
        if t == u32::MAX {
            let p = dof1[jc];
            if p != u32::MAX {
                out.push((p, scale));
            }
        } else {
            let (to, w) = cties.row(t as usize);
            for (&j, &wj) in to.iter().zip(w) {
                let p = dof1[j as usize];
                if p != u32::MAX {
                    out.push((p, scale * wj));
                }
            }
        }
    };
    // a corner unknown's row in its part's model: the part, and the row's first entry and end
    let row_of = |jc: usize| -> (usize, usize, usize) {
        let (k, r) = at[jc];
        let m = &blocks[k as usize];
        (k as usize, m.ptr[r as usize] as usize, m.ptr[r as usize + 1] as usize)
    };
    // the part's corner unknown of a column of its model
    let col_of = |k: usize, c: u32| 3 * cfirst[k] + own[k][c as usize] as usize;
    let plain = |p: usize| -> bool {
        if !inv[p].is_empty() {
            return false;
        }
        let (k, a, b) = row_of(free1[p] as usize);
        blocks[k].col[a..b].iter().all(|&c| ctied[col_of(k, c)] == u32::MAX)
    };
    // a summed row, its columns in order of first meeting
    let summed = |p: usize| -> Vec<(u32, f64)> {
        let mut acc: Vec<(u32, f64)> = Vec::new();
        let put = |jc_row: usize, wrow: f64, acc: &mut Vec<(u32, f64)>| {
            let (k, a, b) = row_of(jc_row);
            let m = &blocks[k];
            for e in a..b {
                spread(col_of(k, m.col[e]), wrow * m.val[e], acc);
            }
        };
        put(free1[p] as usize, 1.0, &mut acc);
        for &(s, w) in &inv[p] {
            put(s as usize, w, &mut acc);
        }
        let mut seen: FxMap<u32, usize> = FxMap::default();
        let mut out: Vec<(u32, f64)> = Vec::new();
        for (c, v) in acc {
            match seen.get(&c) {
                Some(&i) => out[i].1 += v,
                None => {
                    seen.insert(c, out.len());
                    out.push((c, v));
                }
            }
        }
        out
    };
    // the rows' lengths, then their entries
    let mut len = vec![0u32; n1 + 1];
    {
        let lo = Out(len.as_mut_ptr());
        par::ranges(n1, 1024, &|a, b| {
            for p in a..b {
                let n = if plain(p) {
                    let (k, s, e) = row_of(free1[p] as usize);
                    blocks[k].col[s..e].iter().filter(|&&c| dof1[col_of(k, c)] != u32::MAX).count()
                } else {
                    summed(p).len()
                };
                // SAFETY: row p's length is its own
                unsafe { *lo.at().add(p + 1) = n as u32 };
            }
        });
    }
    for p in 0..n1 {
        len[p + 1] += len[p];
    }
    let nnz = len[n1] as usize;
    let mut col = vec![0u32; nnz];
    let mut val = vec![0.0f64; nnz];
    {
        let (co, vo, ptr) = (Out(col.as_mut_ptr()), Out(val.as_mut_ptr()), &len);
        par::ranges(n1, 1024, &|a, b| {
            for p in a..b {
                let mut o = ptr[p] as usize;
                let mut put = |c: u32, v: f64| {
                    // SAFETY: row p's entries are its own, as many as counted
                    unsafe {
                        co.at().add(o).write(c);
                        vo.at().add(o).write(v);
                    }
                    o += 1;
                };
                if plain(p) {
                    let (k, s, e) = row_of(free1[p] as usize);
                    let m = &blocks[k];
                    for i in s..e {
                        let q = dof1[col_of(k, m.col[i])];
                        if q != u32::MAX {
                            put(q, m.val[i]);
                        }
                    }
                } else {
                    for (c, v) in summed(p) {
                        put(c, v);
                    }
                }
            }
        });
    }
    Csr { rows: n1, cols: n1, ptr: len, col, val, run: Vec::new() }
}

/// A contact node pressed and held from sliding (its gap closed and no slip: all three of its movements tied).
pub const STICK: u8 = 0;
/// A contact node pressed and free to slide (its gap closed along its normal only, its friction a load).
pub const SLIP: u8 = 1;
/// A contact node apart (not tied).
pub const OPEN: u8 = 2;
/// How many times a contact node may change state before it is left as it is (pressed, where it would otherwise end
/// apart and in the other part).
const FLIPS: u8 = 8;
/// A sliding contact node is held to its friction's way in its first round sliding and while its slip is within this
/// many times what its stiffness takes to its friction's hold (contact_update).
const LOCK: f64 = 10.0;
/// how far past its hold a stuck node's force may be and it still stick, once it has flicked to and fro (as a share
/// of the hold)
pub(crate) const STICK_TOL: f64 = 0.01;
/// the cosine past which a sliding node's friction turns only half way in a round (a tenth of a right angle)
const TURN: f64 = 0.987_688_340_595_137_7;
/// a sliding node's friction turning back by more than this (radians, about 3°) after turning the other way the round
/// before, twice running, swings (contact_update)
const SWING: f64 = 0.05;
/// A hold in a round of settling the contacts keeps the preconditioner's corners' model while no more than this share
/// of the contact nodes are held otherwise than it was made for (drift), its smoothing's diagonal and span made anew:
/// the solve is preconditioned as well as before but for the nodes changed, which the smoothing takes, and the
/// corners' model (most of a hold's time: the VDI 2230 joint's 161,000 elements, 0.9 s against 0.2) is not made again
/// for a few nodes. Any corners' model keeps the preconditioner symmetric and positive (its coarse correction is
/// Pᵀ·A₁⁻¹·P for a positive A₁, between smoothings that converge). That joint's rounds, kept so to a quarter changed:
/// two or three steps more a round, the model made a third as often.
const LAG: f64 = 0.25;
/// A solve to a tolerance below TIGHT (more than a contact round's rough one), many steps each a little longer for a
/// corners' model made for other contacts, is made with one made afresh where more than LAG_TIGHT of the contact
/// nodes have changed since it was made (kept so to 15%, the joint's last solves took 12 and 15 steps, not 8 and 9).
const TIGHT: f64 = 1e-4;
const LAG_TIGHT: f64 = 0.1;
/// the cosine past which a sliding node's way, held across, has turned from the way the corners' model holds it
/// across (about 10°: drift)
const WAY_TURN: f64 = 0.985;

/// A node of a part where it touches another it may press on, slide on and lift off (contact), rather than glued to
/// it. Pressed, its gap stays closed (exactly: the node's movement along its normal tied to the other's, no springs);
/// held from sliding, the rest of its movement too. As the glued faces' ties do, each condition is taken over the
/// node's share of the area (the mortar basis, its ũ, where the faces round it are covered all over: see mortar), so
/// two blocks pressed read the press at every node, corners and middles alike, to a millionth; elsewhere at its point.
#[derive(Clone, Debug)]
pub struct Contact {
    /// the node (over all the parts' nodes), the part it presses on, and its touch (in touches)
    pub node: u32,
    pub part: u32,
    pub touch: u32,
    /// its normal (out of its own part, toward the other), its share of the touching area (mm²), and its gap at the
    /// start (mm; less than nothing: drawn into the other)
    pub n: V,
    pub d: f64,
    pub g0: f64,
    /// the other part's movement where it meets the node: its nodes and how much of each
    pub w: Vec<(u32, f64)>,
    /// a middle node's ends (its edge's corners), for its force and friction in the mortar basis
    pub ends: Option<(u32, u32)>,
    /// whether its conditions are on its ũ (the mortar basis) rather than its own movement
    pub mortar: bool,
    /// its pair's friction (∞: it never slides) and whether it may lift off
    pub mu: f64,
    pub lift: bool,
}

/// Parts solved as one, glued where they touch.
pub struct Joined {
    /// each part's first node over all the parts' nodes in turn, and its first corner over their corners (parts + 1
    /// numbers each)
    pub first: Vec<usize>,
    pub cfirst: Vec<usize>,
    pub touches: Vec<Touch>,
    pub inside: Vec<Inside>,
    pub pairs: Vec<Pair>,
    /// per part, per boundary face: whether it lies on another part (inside the assembly)
    pub buried: Vec<Vec<bool>>,
    /// each part's lattice spacing
    h: Vec<f64>,
    /// the unknowns held by supports, and those held or tied
    supports: Vec<bool>,
    held: Vec<bool>,
    ties: Ties,
    mg: Option<JoinedMg>,
    /// the contact states the preconditioner's corners' model was made for, and the ways its sliding nodes were held
    /// across (way()), and the corners' blocks with the supports they were made for
    built: Vec<u8>,
    built_ways: Vec<V>,
    blocks: Option<(Vec<bool>, Blocks)>,
    /// the contact nodes' states changed since the last hold (no solve till it holds again)
    stale: bool,
    run: Option<Pcg>,
    full: RefCell<Vec<f64>>,
    /// thin walls and frame members joined to the parts (tet::walls)
    walls: Option<Walls>,
    /// the mortar ties (made once, when first wanted)
    mortar: Option<Mortar>,
    /// the pairs of parts in contact rather than glued (by their places, either way round), and their nodes: each one,
    /// its state (STICK, SLIP or OPEN), its friction force while sliding (3 a node, in the mortar basis), how many
    /// times it has changed state, and per node over all the parts' nodes its place among them (MAX: none)
    cpairs: Vec<(u32, u32)>,
    pub contact: Vec<Contact>,
    cstate: Vec<u8>,
    cfric: Vec<f64>,
    cflips: Vec<u8>,
    cindex: Vec<u32>,
    /// per node: on a part in contact with another but past the edge of the face it would press on (contacts): it
    /// touches nothing, neither pressing nor glued
    cbeyond: Vec<bool>,
    /// per contact node sliding: whether it is held to its friction's way (sliding only along it)
    clock: Vec<bool>,
    /// per contact node: stuck for good (contact_fix: a pair held stuck all over)
    cfixed: Vec<bool>,
    /// per contact node: the ways it is held along for good, whatever its state, relative to the face it meets (the
    /// rigid movements of a part nothing else holds: contact_hold_loose)
    cpin: Vec<Vec<V>>,
    /// per contact node sliding: how far its friction's way turned in the last round (about its normal, radians), how
    /// many rounds running it turned back, and whether it has swung to and fro (held to its way while it slides from
    /// then on: contact_update)
    cturn: Vec<f64>,
    cback: Vec<u8>,
    cswing: Vec<bool>,
    /// an eigen search of the parts glued (natural frequencies or buckling: modes_start, buckle_start)
    eig: Option<JEigRun>,
}

impl Joined {
    /// The parts (each with its lattice spacing h) and where they touch.
    pub fn new(parts: &[&Tet10], h: &[f64]) -> Joined {
        let np = parts.len();
        let mut first = vec![0usize; np + 1];
        let mut cfirst = vec![0usize; np + 1];
        for (k, t) in parts.iter().enumerate() {
            first[k + 1] = first[k] + t.nodes();
            cfirst[k + 1] = cfirst[k] + t.corners;
        }
        let (touches, inside, pairs, buried) = touches(parts, h);
        let n = 3 * first[np];
        let (supports, held) = (vec![false; n], vec![false; n]);
        Joined {
            first,
            cfirst,
            touches,
            inside,
            pairs,
            buried,
            h: h.to_vec(),
            supports,
            held,
            ties: Ties::default(),
            mg: None,
            built: Vec::new(),
            built_ways: Vec::new(),
            blocks: None,
            stale: false,
            run: None,
            full: RefCell::new(Vec::new()),
            walls: None,
            mortar: None,
            cpairs: Vec::new(),
            contact: Vec::new(),
            cstate: Vec::new(),
            cfric: Vec::new(),
            cflips: Vec::new(),
            cindex: Vec::new(),
            cbeyond: Vec::new(),
            clock: Vec::new(),
            cfixed: Vec::new(),
            cpin: Vec::new(),
            cturn: Vec::new(),
            cback: Vec::new(),
            cswing: Vec::new(),
            eig: None,
        }
    }

    /// Joins thin walls and frame members to the parts (Walls::new, which takes the walls' model and the rest of these
    /// arguments); hold() comes after. Err(the model back, and a wall freedom nothing holds).
    #[allow(clippy::too_many_arguments)]
    pub fn attach(&mut self, parts: &[&Tet10], model: crate::shell::model::ShellModel, pos: &[f64], spots: &[super::walls::Spot], held: &[bool], vals: &[f64], f: &[f64], entries: &[crate::shell::model::Entry]) -> Result<(), (crate::shell::model::ShellModel, usize)> {
        let w = Walls::new(parts, &self.first, &self.h, model, pos, spots, held, vals, f, entries)?;
        self.walls = Some(w);
        self.mg = None;
        self.run = None;
        Ok(())
    }

    /// Where each point (3 a point) would rest on the parts, as a member's footprint point does, of faces as near the
    /// one most along its way (walls::probe).
    pub fn probe(&self, parts: &[&Tet10], pts: &[f64], ways: &[f64]) -> Vec<f64> {
        super::walls::probe(parts, &self.first, &self.h, pts, ways)
    }

    /// The walls joined to the parts.
    pub fn walls(&self) -> Option<&Walls> {
        self.walls.as_ref()
    }

    /// The walls' model given back (the parts then solve alone: hold() again).
    pub fn detach(&mut self) -> Option<crate::shell::model::ShellModel> {
        self.mg = None;
        self.run = None;
        self.walls.take().map(|w| w.model)
    }

    /// All the parts' nodes.
    pub fn nodes(&self) -> usize {
        self.first[self.first.len() - 1]
    }

    /// The unknowns tied (3 a node: 1 where it follows another part's face).
    pub fn tied(&self) -> Vec<bool> {
        let mut t = vec![false; self.held.len()];
        for &d in &self.ties.dof {
            t[d as usize] = true;
        }
        t
    }

    /// The ties' rows (each tied unknown, those it follows and their weights).
    pub fn ties(&self) -> &Ties {
        &self.ties
    }

    /// Makes the pairs of parts given (by their places, either way round: a, b, their friction (∞: never sliding) and
    /// whether they may lift off) touch in contact rather than glued: each node of the part that follows where it lies
    /// on the other's face a Contact, with its normal, its share of the area, how it meets the other and its gap
    /// there (taken as nothing where the two are drawn touching: within `adjust`, mm, or, a round face in a hollow
    /// one, how far their flat faces stand off them, or overlapping; and where they may not lift off). Each starts
    /// pressed (stuck where it has friction, else sliding) where its gap is nothing, else apart; hold() after. Returns
    /// how many nodes.
    pub fn contacts(&mut self, parts: &[&Tet10], pairs: &[(u32, u32, f64, bool)], adjust: f64) -> usize {
        if self.mortar.is_none() {
            self.mortar = Some(mortar(parts, &self.first, &self.h, &self.touches));
        }
        let mo = self.mortar.as_ref().unwrap();
        let first = &self.first;
        let part_of = |v: u32| first.partition_point(|&f| f <= v as usize) - 1;
        let pos = |g: u32| {
            let k = part_of(g);
            parts[k].x[g as usize - first[k]]
        };
        // how far a node was moved off where it was drawn (Tet10::moved; a middle node as its ends were)
        let moved = |g: u32| {
            let k = part_of(g);
            let (p, v) = (parts[k], g as usize - first[k]);
            if p.moved.is_empty() {
                [0.0; 3]
            } else if v < p.corners {
                p.moved[v]
            } else {
                let (a, b) = p.ends[v - p.corners];
                let (ma, mb) = (p.moved[a as usize], p.moved[b as usize]);
                [0, 1, 2].map(|k| 0.5 * (ma[k] + mb[k]))
            }
        };
        let pair = |a: u32, b: u32| pairs.iter().find(|p| (p.0 == a && p.1 == b) || (p.0 == b && p.1 == a));
        // each part's boundary nodes' own faces, and how far each face stands off the round face it is laid on (made
        // when first wanted)
        let mut own: Vec<Option<(Vec<u32>, Vec<u32>)>> = vec![None; parts.len()];
        let mut bows: Vec<Option<Vec<f64>>> = vec![None; parts.len()];
        let mut contact = Vec::new();
        let mut beyond = vec![false; first[parts.len()]];
        let by: FxMap<u32, usize> = self.touches.iter().enumerate().map(|(i, t)| (t.node, i)).collect();
        let mut nbrs: Vec<Option<Vec<[u32; 3]>>> = vec![None; parts.len()];
        for (ti, t) in self.touches.iter().enumerate() {
            let b = part_of(t.node);
            let Some(&(_, _, mu, lift)) = pair(t.part, b as u32) else { continue };
            let tb = parts[b];
            let v = t.node as usize - first[b];
            let ends = (v >= tb.corners).then(|| {
                let (a, c) = tb.ends[v - tb.corners];
                (a + first[b] as u32, c + first[b] as u32)
            });
            let whole = mo.tilde.get(&t.node).filter(|tl| tl.main == t.part && tl.d > 0.0);
            let rim = if whole.is_none() { rim_tilde(parts, first, &self.touches, &by, t.node, b, own[b].get_or_insert_with(|| own_faces(tb)), &mut nbrs) } else { None };
            let (w, d, n, mortar) = match (whole, rim) {
                (Some(tl), _) => (tl.row.clone(), tl.d, tl.n, true),
                (None, Some(tl)) => (tl.row, tl.d, tl.n, true),
                _ => {
                    // at its point on the face it lies on; its normal and share of the area by its own faces facing it
                    let ta = parts[t.part as usize];
                    let q = ta.faces[t.index as usize];
                    let (m0, m1, m2) = (ta.x[q[0] as usize], ta.x[q[1] as usize], ta.x[q[2] as usize]);
                    let nm = cross(sub(m1, m0), sub(m2, m0));
                    let lm = dot(nm, nm).sqrt().max(1e-300);
                    let (cnt, list) = own[b].get_or_insert_with(|| own_faces(tb));
                    let (mut nn, mut d) = ([0.0; 3], 0.0);
                    for &g in &list[cnt[v] as usize..cnt[v + 1] as usize] {
                        let f = tb.faces[g as usize];
                        let (p0, p1, p2) = (tb.x[f[0] as usize], tb.x[f[1] as usize], tb.x[f[2] as usize]);
                        let c = cross(sub(p1, p0), sub(p2, p0));
                        let lc = dot(c, c).sqrt();
                        if lc <= 0.0 || dot(c, nm) >= FACING * lc * lm {
                            continue;
                        }
                        for k in 0..3 {
                            nn[k] += c[k];
                        }
                        let corner = f[..3].contains(&(v as u32));
                        d += 0.5 * lc * if corner { 2.0 / 15.0 } else { 0.2 };
                    }
                    let l = dot(nn, nn).sqrt();
                    let n = if l > 0.0 { nn.map(|x| x / l) } else { nm.map(|x| -x / lm) };
                    let nf = face_shapes(t.at);
                    ((0..6).map(|i| (t.face[i], nf[i])).collect(), d, n, false)
                }
            };
            // the gap: along the normal, from the node (its ũ under the mortar basis) to where it meets the other
            let mut xm = [0.0; 3];
            for &(i, wi) in &w {
                let p = pos(i);
                for k in 0..3 {
                    xm[k] += wi * p[k];
                }
            }
            let xv = tb.x[v];
            let xs = match ends {
                Some((a, c)) if mortar => {
                    let (pa, pc) = (pos(a), pos(c));
                    [0, 1, 2].map(|k| (xv[k] - ALPHA * (pa[k] + pc[k])) / (1.0 - 2.0 * ALPHA))
                }
                _ => xv,
            };
            let g = dot(n, sub(xm, xs));
            // A node past the edge of the face it would press on, as a plate's round a bolt's head on it (its nodes
            // within reach of the head's rim found that rim nearest): where it meets that face is off it along the
            // face by more than its gap and a twentieth of its lattice spacing (a node over a crease of a round face
            // is off by less than its gap). It presses on nothing; held to the rim, the ring of the plate round the
            // head would bear as if the head were up to a third of an element wider (the VDI 2230 check's M10 joint
            // read 7% stiffer on its coarsest mesh). Nodes the mortar basis ties are covered (rim_tilde).
            if !mortar {
                let dv = sub(xm, xs);
                let along = [0, 1, 2].map(|k| dv[k] - g * n[k]);
                if dot(along, along).sqrt() > OVER * self.h[b] + g.abs() {
                    beyond[t.node as usize] = true;
                    continue;
                }
            }
            // Drawn touching: a gap within `adjust`, and any overlap (no press fit: the parts drawn into each other
            // touch, as the voxels take them); and where a round face bulging out sits in one hollow (a pin in its hole,
            // a ball in its seat), a gap within how far the two stand off the round faces they are laid on (face_bows:
            // each part is meshed alone, its flat faces chords of the round face, so there they stand off or into each
            // other by up to that, and the mortar reads a middle node's gap off by twice as much), by the node's own
            // way to the other's face as well as the mortar's. Where both bulge, or one is flat, the gap is the shapes'
            // own: a ball on a flat or on a ball touches at a point, as Hertz has it. Where they may not lift off, the
            // gap is held as it is drawn (as glue holds it).
            let (cnt, list) = own[b].get_or_insert_with(|| own_faces(tb));
            let mb = bows[b].get_or_insert_with(|| face_bows(tb));
            let mine = list[cnt[v] as usize..cnt[v + 1] as usize].iter().map(|&g| mb[g as usize]).fold(0.0, |w: f64, x| if x.abs() > w.abs() { x } else { w });
            let theirs = bows[t.part as usize].get_or_insert_with(|| face_bows(parts[t.part as usize]))[t.index as usize];
            let tol = adjust + if mine * theirs < 0.0 { mine.abs() + theirs.abs() } else { 0.0 };
            // The gap is judged as the two were drawn too, their corners on their round faces: less what moving each
            // one's boundary out to the volume it has (smooth::secant) opened it by, the other's movement where it
            // meets the node less the node's own. Within the tolerance either way is touching.
            let mut dm = [0.0; 3];
            for &(i, wi) in &w {
                let d = moved(i);
                for k in 0..3 {
                    dm[k] += wi * d[k];
                }
            }
            let gap = g.min(t.gap);
            let g0 = if gap <= tol || gap - dot(n, sub(dm, moved(t.node))) <= tol || !lift { 0.0 } else { g };
            contact.push(Contact { node: t.node, part: t.part, touch: ti as u32, n, d, g0, w, ends, mortar, mu, lift });
        }
        self.cstate = contact.iter().map(|c| if c.g0 <= 0.0 || !c.lift { if c.mu > 0.0 { STICK } else { SLIP } } else { OPEN }).collect();
        self.cfric = vec![0.0; 3 * contact.len()];
        self.cflips = vec![0; contact.len()];
        self.clock = vec![false; contact.len()];
        self.cfixed = vec![false; contact.len()];
        self.cpin = vec![Vec::new(); contact.len()];
        self.cturn = vec![0.0; contact.len()];
        self.cback = vec![0; contact.len()];
        self.cswing = vec![false; contact.len()];
        self.cindex = vec![u32::MAX; self.nodes()];
        for (i, c) in contact.iter().enumerate() {
            self.cindex[c.node as usize] = i as u32;
        }
        self.cbeyond = beyond;
        self.cpairs = pairs.iter().map(|p| (p.0, p.1)).collect();
        self.contact = contact;
        self.mg = None;
        self.run = None;
        self.contact.len()
    }

    /// The contact nodes' states (STICK, SLIP, OPEN).
    pub fn contact_states(&self) -> &[u8] {
        &self.cstate
    }

    /// Scales the sliding contact nodes' friction forces by k: with the loads scaled by k, the answer scales by k
    /// while every contact node stays as it is (its friction with the force pressing it), and nothing else changes.
    pub fn contact_scale(&mut self, k: f64) {
        for f in self.cfric.iter_mut() {
            *f *= k;
        }
    }

    /// Sets the contact nodes' states (STICK, SLIP, OPEN), and friction forces (3 a node, in the mortar basis; on the
    /// sliding ones only); hold() after.
    pub fn set_contact(&mut self, states: &[u8], friction: &[f64]) {
        assert_eq!(states.len(), self.contact.len());
        assert_eq!(friction.len(), 3 * self.contact.len());
        self.cstate.copy_from_slice(states);
        self.cfric.copy_from_slice(friction);
        self.clock.fill(false);
        self.cfixed.fill(false);
        self.cpin.iter_mut().for_each(|p| p.clear());
        self.cturn.fill(0.0);
        self.cback.fill(0);
        self.cswing.fill(false);
        self.mg = None;
        self.run = None;
    }

    /// Holds the unknowns marked (3 a node over all the parts' nodes): the ties of each node's held directions let go
    /// (its support holds it), the rest made, and the preconditioner readied.
    pub fn hold(&mut self, parts: &[&Tet10], supports: Vec<bool>) {
        self.hold_lagging(parts, supports, LAG);
    }

    /// The share of the contact nodes held otherwise than the preconditioner's corners' model was made for: in
    /// another state, or sliding held to their friction's way where they were not or the other way round, or held
    /// across a way turned by more than WAY_TURN (a low friction's sliding nodes turn their ways round after round).
    pub(crate) fn drift(&self) -> f64 {
        if self.built.len() != self.cstate.len() || self.built_ways.len() != self.cstate.len() || self.cstate.is_empty() {
            return 0.0;
        }
        let moved = (0..self.cstate.len())
            .filter(|&ci| {
                let (a, b) = (self.built_ways[ci], self.way(ci));
                let (la, lb) = (dot(a, a), dot(b, b));
                self.built[ci] != self.cstate[ci] || (la > 0.0) != (lb > 0.0) || (la > 0.0 && dot(a, b).abs() < WAY_TURN)
            })
            .count();
        moved as f64 / self.cstate.len() as f64
    }

    /// The way across which a sliding contact node held to its friction's way is held (unit; conditions()), else none
    /// (0).
    fn way(&self, ci: usize) -> V {
        if self.cstate[ci] != SLIP || !self.clock[ci] {
            return [0.0; 3];
        }
        let e = cross(self.contact[ci].n, [self.cfric[3 * ci], self.cfric[3 * ci + 1], self.cfric[3 * ci + 2]]);
        let le = dot(e, e).sqrt();
        if le > 0.0 { e.map(|x| x / le) } else { [0.0; 3] }
    }

    /// hold(), its corners' model kept while no more than `lag` of the contact nodes are in another state than it was
    /// made for.
    pub(crate) fn hold_lagging(&mut self, parts: &[&Tet10], supports: Vec<bool>, lag: f64) {
        assert_eq!(supports.len(), 3 * self.nodes());
        let n = supports.len();
        // which part each node is in, for the corners' numbering
        let part_of = |v: u32| self.first.partition_point(|&f| f <= v as usize) - 1;
        if self.mortar.is_none() {
            self.mortar = Some(mortar(parts, &self.first, &self.h, &self.touches));
        }
        let mo = self.mortar.as_ref().unwrap();
        // (a contact node, or one that touches nothing past the edge of the face it would press on: neither glued)
        let pressed = |v: u32| self.cindex.get(v as usize).is_some_and(|&c| c != u32::MAX) || self.cbeyond.get(v as usize).is_some_and(|&b| b);
        let presses = |a: u32, b: usize| self.cpairs.iter().any(|p| (p.0 == a && p.1 as usize == b) || (p.1 == a && p.0 as usize == b));
        // each glued node's row: the mortar ties' where its glued faces are covered (not on a part it is in contact
        // with), else the face it touches at its point
        let mut node_rows: FxMap<u32, Cow<[(u32, f64)]>> = FxMap::default();
        for (&v, r) in &mo.rows {
            if !pressed(v) && !mo.tilde.get(&v).is_some_and(|t| presses(t.main, part_of(v))) {
                node_rows.insert(v, Cow::Borrowed(r.as_slice()));
            }
        }
        for t in &self.touches {
            if !pressed(t.node) {
                let nf = face_shapes(t.at);
                node_rows.entry(t.node).or_insert_with(|| Cow::Owned((0..6).map(|i| (t.face[i], nf[i])).collect()));
            }
        }
        for t in &self.inside {
            let ns = shapes(t.at);
            node_rows.entry(t.node).or_insert_with(|| Cow::Owned((0..10).map(|i| (t.el[i], ns[i])).collect()));
        }
        let mut order: Vec<u32> = node_rows.keys().copied().collect();
        order.sort_unstable();
        let mut rows = Vec::new();
        for v in order {
            let r = &node_rows[&v];
            for d in 0..3 {
                if !supports[3 * v as usize + d] {
                    rows.push((3 * v + d as u32, r.iter().map(|&(i, w)| (3 * i + d as u32, w)).collect::<Vec<_>>(), 0.0));
                }
            }
        }
        // the contact nodes' by their states: stuck, all three movements (its ũ the other's where it meets it, the gap
        // closed); sliding, its movement along its normal (the gap closed), and with friction across its friction's
        // way too (it slides only along that way: see contact_update); apart, none
        let mut crows = Vec::new();
        for (ci, c) in self.contact.iter().enumerate() {
            let v = c.node as usize;
            let st = self.cstate[ci];
            if st == OPEN && self.cpin[ci].is_empty() {
                continue;
            }
            let free = [0, 1, 2].map(|d| !supports[3 * v + d]);
            // and the ways it is pinned along, past those (no closing of the gap along them: a node apart stays as far
            // apart as it is)
            let (cs, c0) = self.conditions(ci);
            let c0: Vec<f64> = c0.iter().map(|&g| g * c.g0).collect();
            // under the mortar basis a middle node's own movement is (1 − 2α)·ũ + α·(its ends')
            let mid = if c.mortar { c.ends } else { None };
            let fine = |g: u32, d: usize| 3 * g + d as u32;
            rows.extend(tie_rows(c.node, &c.w, mid, &cs, &c0, free, &fine));
            let kc = part_of(c.node);
            if v - self.first[kc] < parts[kc].corners {
                let t = &self.touches[c.touch as usize];
                let w: Vec<(u32, f64)> = (0..3).map(|i| (t.face[i], t.at[i])).collect();
                let jc = |g: u32, d: usize| {
                    let a = part_of(g);
                    3 * (self.cfirst[a] + g as usize - self.first[a]) as u32 + d as u32
                };
                crows.extend(tie_rows(c.node, &w, None, &cs, &vec![0.0; cs.len()], free, &jc));
            }
        }
        for t in &self.touches {
            let v = t.node as usize;
            let k = part_of(t.node);
            let corner = v - self.first[k] < parts[k].corners;
            if pressed(t.node) || !corner {
                continue;
            }
            for d in 0..3 {
                if supports[3 * v + d] {
                    continue;
                }
                let jc = |g: u32| {
                    let a = part_of(g);
                    3 * (self.cfirst[a] + g as usize - self.first[a]) as u32 + d as u32
                };
                crows.push((jc(t.node), (0..3).map(|i| (jc(t.face[i]), t.at[i])).collect::<Vec<_>>(), 0.0));
            }
        }
        // a corner inside another part: on the corners' model, its element's corners by where in it it lies
        for t in &self.inside {
            let v = t.node as usize;
            let k = part_of(t.node);
            if v - self.first[k] >= parts[k].corners {
                continue;
            }
            for d in 0..3 {
                if supports[3 * v + d] {
                    continue;
                }
                let jc = |g: u32| {
                    let a = part_of(g);
                    3 * (self.cfirst[a] + g as usize - self.first[a]) as u32 + d as u32
                };
                crows.push((jc(t.node), (0..4).map(|i| (jc(t.el[i]), t.at[i])).collect::<Vec<_>>(), 0.0));
            }
        }
        self.ties = Ties::resolved(rows, n);
        let mut held = supports.clone();
        for &d in &self.ties.dof {
            held[d as usize] = true;
        }
        // a contact round's: few contact nodes in another state than when the corners' model was made, so it is kept
        // (see LAG), and the smoothing's diagonal and span made anew
        let keep = self.walls.is_none()
            && !self.cstate.is_empty()
            && self.built.len() == self.cstate.len()
            && self.supports == supports
            && self.mg.as_ref().is_some_and(|m| m.grip.is_none())
            && self.drift() <= lag;
        if keep {
            let mg = self.mg.as_mut().unwrap();
            mg.dinv = smoothing_dinv(parts, &self.first, None, &self.ties, &held, true);
            // (the smoothing's span anew too: a few nodes changed can raise its top a few hundredths, past what
            // Chebyshev's smoothing bears; never lowered, which costs nothing much)
            let op = Op { parts, first: &self.first, ties: &self.ties, full: &self.full, walls: None, shift: false };
            let t = top(&|x: &[f64], y: &mut [f64]| op.apply(x, y), &mg.dinv, Some(&held), 12);
            mg.top = mg.top.max(t);
            self.held = held;
            self.run = None;
            self.stale = false;
            return;
        }
        let cties = Ties::resolved(crows, 3 * self.cfirst[parts.len()]);
        if !self.blocks.as_ref().is_some_and(|(s, _)| *s == supports) {
            self.blocks = Some((supports.clone(), corner_blocks(parts, &self.first, &supports)));
        }
        let op = Op { parts, first: &self.first, ties: &self.ties, full: &self.full, walls: self.walls.as_ref(), shift: false };
        let f = |x: &[f64], y: &mut [f64]| op.apply(x, y);
        // with walls: the parts glued together in groups, and the groups no support holds (held through the walls)
        let float = self.walls.as_ref().filter(|w| !w.rows.is_empty()).map(|_| {
            let np = parts.len();
            let mut root: Vec<usize> = (0..np).collect();
            let find = |r: &mut Vec<usize>, mut i: usize| {
                while r[i] != i {
                    r[i] = r[r[i]];
                    i = r[i];
                }
                i
            };
            for i in 0..self.ties.len() {
                let a = part_of(self.ties.dof[i] / 3);
                for &j in self.ties.row(i).0 {
                    let (ra, rb) = (find(&mut root, a), find(&mut root, part_of(j / 3)));
                    root[ra] = rb;
                }
            }
            let mut held_by = vec![false; np];
            for k in 0..np {
                if supports[3 * self.first[k]..3 * self.first[k + 1]].iter().any(|&s| s) {
                    let r = find(&mut root, k);
                    held_by[r] = true;
                }
            }
            let (mut id, mut groups) = (vec![u32::MAX; np], 0u32);
            let mut of = vec![u32::MAX; np];
            for k in 0..np {
                let r = find(&mut root, k);
                if held_by[r] {
                    continue;
                }
                if id[r] == u32::MAX {
                    id[r] = groups;
                    groups += 1;
                }
                of[k] = id[r];
            }
            (of, groups as usize)
        });
        let fl = float.as_ref().map(|(of, g)| (of.as_slice(), *g));
        self.mg = Some(JoinedMg::new(parts, &self.first, &self.cfirst, &f, &self.ties, cties, &self.blocks.as_ref().unwrap().1, &held, 2, self.walls.as_ref(), fl));
        self.built = self.cstate.clone();
        self.built_ways = (0..self.cstate.len()).map(|ci| self.way(ci)).collect();
        self.stale = false;
        self.supports = supports;
        self.held = held;
        self.run = None;
    }

    /// The loads b (3 a node) with those on tied nodes handed to the nodes they follow (and the sliding contact
    /// nodes' friction put on).
    pub fn fold(&self, b: &[f64]) -> Vec<f64> {
        let mut f = b.to_vec();
        if let Some(w) = &self.walls {
            w.load(&mut f);
        }
        self.rub(&mut f);
        self.ties.gather(&mut f);
        f
    }

    /// The sliding contact nodes' friction added to the loads f: on the node (a middle node's in the mortar basis,
    /// its force over 1 − 2α and α of that back off each end), and against it on the other part where it meets it.
    fn rub(&self, f: &mut [f64]) {
        for (ci, c) in self.contact.iter().enumerate() {
            let t = &self.cfric[3 * ci..3 * ci + 3];
            if self.cstate[ci] != SLIP || t.iter().all(|&x| x == 0.0) {
                continue;
            }
            let v = 3 * c.node as usize;
            match c.ends {
                Some((a, b)) => {
                    let s = 1.0 / (1.0 - 2.0 * ALPHA);
                    for d in 0..3 {
                        f[v + d] += s * t[d];
                        f[3 * a as usize + d] -= ALPHA * s * t[d];
                        f[3 * b as usize + d] -= ALPHA * s * t[d];
                    }
                }
                None => {
                    for d in 0..3 {
                        f[v + d] += t[d];
                    }
                }
            }
            for &(i, w) in &c.w {
                for d in 0..3 {
                    f[3 * i as usize + d] -= w * t[d];
                }
            }
        }
    }

    /// y = Tᵀ·K·T·x: the parts' stiffness, glued (not masked: a held unknown's entry is the force that holds it, the
    /// tied ones' nothing).
    pub fn apply(&self, parts: &[&Tet10], x: &[f64], y: &mut [f64]) {
        Op { parts, first: &self.first, ties: &self.ties, full: &self.full, walls: self.walls.as_ref(), shift: true }.apply(x, y);
    }

    /// Starts the solve of K·u = b on the free unknowns from x0 (the held ones' set values and a first guess at the
    /// rest), b's loads on tied nodes handed on.
    pub fn start(&mut self, parts: &[&Tet10], b: &[f64], x0: &[f64], tol: f64, max: usize) {
        assert!(!self.stale, "hold() before start(), the contacts changed");
        // a solve to more than a rough answer takes many steps, each a little more for a corners' model made for
        // contacts since changed: made afresh first, where more have than LAG_TIGHT
        if tol < TIGHT && self.drift() > LAG_TIGHT {
            self.hold_lagging(parts, self.supports.clone(), 0.0);
        }
        let mut b = self.fold(b);
        if !self.ties.c.is_empty() {
            // the pressed contacts' gaps closed: that movement's forces off the loads
            let mut kc = vec![0.0; b.len()];
            Op { parts, first: &self.first, ties: &self.ties, full: &self.full, walls: self.walls.as_ref(), shift: true }.apply(&vec![0.0; b.len()], &mut kc);
            for (x, k) in b.iter_mut().zip(&kc) {
                *x -= k;
            }
        }
        let (first, cfirst, held) = (&self.first, &self.cfirst, &self.held);
        let op = Op { parts, first, ties: &self.ties, full: &self.full, walls: self.walls.as_ref(), shift: false };
        let f = |x: &[f64], y: &mut [f64]| op.apply(x, y);
        let mg = self.mg.as_mut().expect("hold() before start()");
        let mut apply = |u: &[f64], y: &mut [f64]| f(u, y);
        let mut pre = |r: &[f64], z: &mut [f64]| mg.apply(first, cfirst, &f, held, r, z);
        self.run = Some(Pcg::start(&mut apply, &mut pre, held, &b, x0, tol, max));
    }

    /// Up to n iterations; false once the solve is done.
    pub fn step(&mut self, parts: &[&Tet10], n: usize) -> bool {
        let (first, cfirst, held) = (&self.first, &self.cfirst, &self.held);
        let op = Op { parts, first, ties: &self.ties, full: &self.full, walls: self.walls.as_ref(), shift: false };
        let f = |x: &[f64], y: &mut [f64]| op.apply(x, y);
        let (Some(mg), Some(run)) = (self.mg.as_mut(), self.run.as_mut()) else { return false };
        let mut apply = |u: &[f64], y: &mut [f64]| f(u, y);
        let mut pre = |r: &[f64], z: &mut [f64]| mg.apply(first, cfirst, &f, held, r, z);
        for _ in 0..n {
            if !run.step(&mut apply, &mut pre, held) {
                return false;
            }
        }
        !run.done()
    }

    /// The solve so far: its iterations, residual, whether it reached the tolerance, and its movements, the tied
    /// nodes' filled in from those they follow.
    pub fn state(&self) -> Option<(usize, f64, bool, Vec<f64>)> {
        self.run.as_ref().map(|r| {
            let mut x = r.x.clone();
            self.ties.spread(&mut x);
            self.ties.shift(&mut x);
            (r.it, r.res, r.res <= r.tol, x)
        })
    }

    /// What the contact does at each of its nodes, from the movements u (as state() gives them) and the loads b (as
    /// start() took them), 8 numbers a node: the force pressing it (its share of the area's, N; less than nothing:
    /// pulling), the force along the face on it (3), its gap (mm), and how far it has slid on the other (3, mm). The
    /// forces are those the node's own part does not balance (K·u less the loads there), taken to the mortar basis (a
    /// middle node's 1 − 2α of its own, a corner's with α of its edges' middle nodes'): pressure times the node's
    /// share of the area where the press is even, corners and middle nodes alike. Nothing the ways a support holds a
    /// node (that is the support's).
    pub fn contact_read(&self, parts: &[&Tet10], u: &[f64], b: &[f64]) -> Vec<f64> {
        let nc = self.contact.len();
        let mut out = vec![0.0; 8 * nc];
        if nc == 0 {
            return out;
        }
        let mut y = vec![0.0; u.len()];
        for (k, t) in parts.iter().enumerate() {
            let (a, c) = (3 * self.first[k], 3 * self.first[k + 1]);
            t.apply(&u[a..c], &mut y[a..c]);
        }
        let mut f = b.to_vec();
        if let Some(w) = &self.walls {
            w.add(u, &mut y);
            w.load(&mut f);
        }
        let mut ft = vec![[0.0; 3]; nc];
        for (ci, c) in self.contact.iter().enumerate() {
            // (a way a support holds the node: what it carries that way is the support's, not the contact's; on a
            // plane of symmetry the contact carries nothing across it)
            let v = 3 * c.node as usize;
            let r = [0, 1, 2].map(|d| if self.supports.get(v + d).copied().unwrap_or(false) { 0.0 } else { y[v + d] - f[v + d] });
            let s = if c.ends.is_some() { 1.0 - 2.0 * ALPHA } else { 1.0 };
            for d in 0..3 {
                ft[ci][d] += s * r[d];
            }
            if let Some((a, e)) = c.ends {
                for end in [a, e] {
                    let k = self.cindex[end as usize];
                    if k != u32::MAX {
                        for d in 0..3 {
                            ft[k as usize][d] += ALPHA * r[d];
                        }
                    }
                }
            }
        }
        for (ci, c) in self.contact.iter().enumerate() {
            let fv = ft[ci];
            let ln = -dot(c.n, fv);
            let v = 3 * c.node as usize;
            let mine: V = match c.ends {
                Some((a, e)) if c.mortar => [0, 1, 2].map(|d| (u[v + d] - ALPHA * (u[3 * a as usize + d] + u[3 * e as usize + d])) / (1.0 - 2.0 * ALPHA)),
                _ => [u[v], u[v + 1], u[v + 2]],
            };
            let mut other = [0.0; 3];
            for &(i, w) in &c.w {
                for d in 0..3 {
                    other[d] += w * u[3 * i as usize + d];
                }
            }
            let rel = sub(mine, other);
            let rn = dot(c.n, rel);
            out[8 * ci..8 * ci + 8].copy_from_slice(&[
                ln,
                fv[0] + ln * c.n[0],
                fv[1] + ln * c.n[1],
                fv[2] + ln * c.n[2],
                c.g0 - rn,
                rel[0] - rn * c.n[0],
                rel[1] - rn * c.n[1],
                rel[2] - rn * c.n[2],
            ]);
        }
        out
    }

    /// One round of the contact nodes' states from what a solve read (contact_read). An apart node the other has
    /// come into (past `gap`, mm) is pressed; a pressed node pulled (past `pull`, N/mm², where it may lift off) lets
    /// go; and a pressed node with friction sticks or slides by Coulomb's law as semi-smooth Newton methods take it
    /// (Hüeber and Wohlmuth; Popp and others): ξ = t − c·s, its force along the face t less its slip s by a stiffness
    /// c (`stiff`, N/mm², times the root of its share of the area): it sticks where |ξ| is within its friction's hold
    /// μ·N, else slides, its friction that hold along ξ. A stuck node has not slid (s nothing: it sticks while t is
    /// within the hold); a sliding one, t its friction, slides on while its slip runs against it, and sticks once the
    /// slip has turned with it (the friction's way set by the slip and the friction before together, so a node barely
    /// sliding does not swing it about, and never turned round in one round: it sticks first, else rounds of a
    /// block barely pushed swing its friction to and fro for ever). A node that comes into the other having slid
    /// (an apart one) slides, its friction to come. A node that has changed state (or been held to its way or let
    /// go of it) FLIPS times is left as it is (pressed if that leaves it in the other), its friction too. A node a
    /// support holds across the faces is left as it is. Returns how many changed state (hold() again
    /// before solving when any did) and how far the friction moved (all the nodes' changes over all their friction).
    pub fn contact_update(&mut self, read: &[f64], gap: f64, pull: f64, stiff: f64) -> (usize, f64) {
        assert_eq!(read.len(), 8 * self.contact.len());
        let mut changed = 0;
        let (mut moved, mut most) = (0.0f64, 0.0f64);
        for (ci, c) in self.contact.iter().enumerate() {
            // (a node a support holds across the faces is left as it is: what it reads there is mostly the support's)
            let v = 3 * c.node as usize;
            if self.cfixed[ci] || self.supports.get(v..v + 3).is_some_and(|s| (0..3).any(|d| s[d] && c.n[d].abs() > 0.5)) {
                continue;
            }
            let r = &read[8 * ci..8 * ci + 8];
            let (ln, lt, g, sl) = (r[0], [r[1], r[2], r[3]], r[4], [r[5], r[6], r[7]]);
            let old = self.cstate[ci];
            let was: V = [self.cfric[3 * ci], self.cfric[3 * ci + 1], self.cfric[3 * ci + 2]];
            let k = stiff * c.d.sqrt();
            let mut fr = [0.0; 3];
            let mut lock = false;
            let pressed = if old == OPEN { g < -gap } else { !(c.lift && ln < -pull * c.d) };
            let mut st;
            if !pressed {
                st = OPEN;
            } else if c.mu == 0.0 {
                st = SLIP;
            } else if !c.mu.is_finite() {
                st = STICK;
            } else {
                // an apart node coming in has no force along the face yet: by its slip alone
                let t = if old == OPEN { [0.0; 3] } else { lt };
                let xi = [t[0] - k * sl[0], t[1] - k * sl[1], t[2] - k * sl[2]];
                let x = dot(xi, xi).sqrt();
                let hold = c.mu * ln.max(0.0);
                let held = dot(was, was).sqrt();
                if old == OPEN {
                    st = if x > k * gap { SLIP } else { STICK };
                } else if x <= hold * if old == STICK && self.cflips[ci] >= 2 { 1.0 + STICK_TOL } else { 1.0 } || (old == SLIP && held > 0.0 && -dot(sl, was) < -gap * held) {
                    // within the hold (a stuck node that has flicked to and fro: within a hair past it, else nodes at
                    // the edge of where a part slides flick on the solve's last digits), or a sliding node slid back
                    // (with its friction): it sticks (and slides again, its friction the way the force on it is,
                    // where that passes the hold)
                    st = STICK;
                } else {
                    st = SLIP;
                    // its friction's way: ξ's. For a node held to its way (slid along it, the force holding it to the
                    // way across it) that turns the way by the force across over its friction and the stiffness of
                    // what it has slid (as a Newton step turns it: were it let go it would slide across until the
                    // friction, turning with the slide, and the way it has slid, turning with it too, took that
                    // force; by the friction alone it turns some times too far, and the ways of nodes side by side
                    // swing to and fro)
                    let to = xi.map(|v| v / x);
                    // turned half way where that turns it past a tenth of a right angle: each node turning by the
                    // whole of what it would alone, all at once, overshoots, and the ways swing to and fro for ever
                    let hw = dot(was, was).sqrt();
                    let dir = if old == SLIP && hw > 0.0 && dot(was, to) < TURN * hw {
                        let m = [0, 1, 2].map(|d| was[d] / hw + to[d]);
                        let lm = dot(m, m).sqrt();
                        if lm > 1e-6 { m.map(|v| v / lm) } else { to }
                    } else {
                        to
                    };
                    fr = dir.map(|v| hold * v);
                    // turned back (by SWING) after turning the other way the round before, twice running, it swings: the
                    // part it is in turns to and fro with its friction (a bolt twisting in its hole with the friction
                    // under its head, its slide across its way set by the friction it slides with), round after round
                    if old == SLIP && hw > 0.0 {
                        let wd = was.map(|v| v / hw);
                        let ang = dot(c.n, cross(wd, dir)).atan2(dot(wd, dir));
                        let back = ang * self.cturn[ci] < 0.0 && ang.abs() > SWING && self.cturn[ci].abs() > SWING;
                        self.cback[ci] = if back { self.cback[ci].saturating_add(1) } else { 0 };
                        if self.cback[ci] >= 2 {
                            self.cswing[ci] = true;
                        }
                        self.cturn[ci] = ang;
                    }
                    // held to its way from now while it slides but a little (its slip within LOCK of what its stiffness
                    // takes to its friction's hold), in its first round sliding (from stuck), and once it swings: there
                    // the slip across the way would be set by the friction itself (as a Newton step takes a node that
                    // has not slid yet, or slid but a little: its friction turning with a slide across of nothing is
                    // held across as if by a stiff spring), and its way turns with the force across it
                    lock = (old == SLIP && k * dot(sl, sl).sqrt() < LOCK * hold) || old == STICK || self.cswing[ci];
                }
            }
            if st != old || (st == SLIP && lock != self.clock[ci]) {
                if self.cflips[ci] >= FLIPS {
                    // left as it is, its friction too: pressed where it would end apart and in the other
                    st = if old == OPEN && g < -gap { if c.mu > 0.0 && c.mu.is_finite() { SLIP } else if c.mu > 0.0 { STICK } else { SLIP } } else { old };
                    if st == SLIP && old == SLIP {
                        fr = was;
                        lock = self.clock[ci];
                    }
                } else {
                    self.cflips[ci] += 1;
                }
            }
            if st != SLIP {
                fr = [0.0; 3];
                lock = false;
                self.cturn[ci] = 0.0;
                self.cback[ci] = 0;
                self.cswing[ci] = false;
            }
            if st != old || lock != self.clock[ci] {
                changed += 1;
            }
            self.clock[ci] = lock;
            moved += dot(sub(fr, was), sub(fr, was)).sqrt();
            most += dot(fr, fr).sqrt().max(dot(was, was).sqrt());
            self.cstate[ci] = st;
            self.cfric[3 * ci..3 * ci + 3].copy_from_slice(&fr);
        }
        if changed > 0 {
            // (hold() again before solving; it may keep the corners' model, see LAG)
            self.stale = true;
            self.run = None;
        }
        (changed, if most > 0.0 { moved / most } else { 0.0 })
    }

    /// Holds the contact nodes given (by their places among the contact nodes) stuck for good (a pair held stuck all
    /// over); hold() after.
    pub fn contact_fix(&mut self, list: &[u32]) {
        for &ci in list {
            let ci = ci as usize;
            self.cstate[ci] = STICK;
            self.cfixed[ci] = true;
            self.cfric[3 * ci..3 * ci + 3].fill(0.0);
            self.clock[ci] = false;
        }
        self.mg = None;
        self.run = None;
    }

    /// The contact nodes' friction forces (3 a node, in the mortar basis).
    pub fn contact_friction(&self) -> &[f64] {
        &self.cfric
    }

    /// The contact nodes stuck for good (contact_fix).
    pub fn contact_fixed(&self) -> &[bool] {
        &self.cfixed
    }

    /// The ways a contact node is pinned along (contact_hold_loose).
    pub fn contact_pins(&self, ci: usize) -> &[V] {
        &self.cpin[ci]
    }

    /// A contact node's conditions as hold() makes them: the ways (unit, each square to those before) its movement
    /// is tied to the face it meets, and per way the share of its drawn gap closed along it (1 along its normal while
    /// it presses, else 0). Stuck: all three; sliding: its normal, and the way across its friction's while held to
    /// that way; apart: none; then its pins past those.
    fn conditions(&self, ci: usize) -> (Vec<V>, Vec<f64>) {
        let c = &self.contact[ci];
        let st = if self.cfixed[ci] { STICK } else { self.cstate[ci] };
        let (mut cs, mut c0): (Vec<V>, Vec<f64>) = match st {
            STICK => {
                // (along the normal only, in the axes' terms: the gap closed is g0·n)
                return (vec![[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]], c.n.to_vec());
            }
            SLIP => {
                let fr = [self.cfric[3 * ci], self.cfric[3 * ci + 1], self.cfric[3 * ci + 2]];
                let e = cross(c.n, fr);
                let le = dot(e, e).sqrt();
                if self.clock[ci] && le > 0.0 {
                    (vec![c.n, e.map(|x| x / le)], vec![1.0, 0.0])
                } else {
                    (vec![c.n], vec![1.0])
                }
            }
            _ => (Vec::new(), Vec::new()),
        };
        for p in &self.cpin[ci] {
            let mut q = *p;
            for w in &cs {
                let k = dot(q, *w);
                q = sub(q, w.map(|x| k * x));
            }
            let lq = dot(q, q).sqrt();
            if lq > 0.3 && cs.len() < 3 {
                cs.push(q.map(|x| x / lq));
                c0.push(0.0);
            }
        }
        (cs, c0)
    }

    /// Parts that nothing holds but contacts that do not hold them all six ways they could move (all apart, or
    /// sliding with nothing to stop them; with the parts glued to them, and taking parts held so as holding in turn):
    /// each such group is pinned (for good) where its contact nodes move most in the ways nothing holds, one way to a
    /// pin, till all six are held, so the solve has an answer (as the voxels hold such a pair). A group holds where
    /// its contacts' conditions with held parts (conditions(): stuck, three ways; sliding, along the normal and while
    /// held to its friction's way across that too; apart, none; and pins) take all six of its rigid movements (no
    /// eigenvalue of their product below a billionth of the largest). `supports` as hold() takes them. Returns, per
    /// group so held, the contact nodes pinned (by their places among the contact nodes).
    pub fn contact_hold_loose(&mut self, parts: &[&Tet10], supports: &[bool]) -> Vec<Vec<u32>> {
        let np = parts.len();
        let first = &self.first;
        let part_of = |v: u32| first.partition_point(|&f| f <= v as usize) - 1;
        let pos = |g: u32| {
            let k = part_of(g);
            parts[k].x[g as usize - first[k]]
        };
        // the groups: parts glued together (pairs not in contact)
        let mut root: Vec<usize> = (0..np).collect();
        fn find(r: &mut [usize], mut i: usize) -> usize {
            while r[i] != i {
                r[i] = r[r[i]];
                i = r[i];
            }
            i
        }
        let contact_pair = |a: u32, b: u32| self.cpairs.iter().any(|p| (p.0 == a && p.1 == b) || (p.0 == b && p.1 == a));
        for p in &self.pairs {
            if !contact_pair(p.to, p.from) {
                let (a, b) = (find(&mut root, p.to as usize), find(&mut root, p.from as usize));
                root[a.max(b)] = a.min(b);
            }
        }
        let group: Vec<usize> = (0..np).map(|k| find(&mut root, k)).collect();
        let mut held = vec![false; np];
        for k in 0..np {
            if supports[3 * first[k]..3 * first[k + 1]].iter().any(|&s| s) {
                held[group[k]] = true;
            }
        }
        // per contact node: its own part's group and the other's, and the points where each meets it
        let sides: Vec<(usize, usize, V, V)> = self
            .contact
            .iter()
            .map(|c| {
                let mut xm = [0.0; 3];
                for &(i, w) in &c.w {
                    let p = pos(i);
                    for d in 0..3 {
                        xm[d] += w * p[d];
                    }
                }
                (group[part_of(c.node)], group[c.part as usize], pos(c.node), xm)
            })
            .collect();
        let mut out = Vec::new();
        loop {
            let mut progress = false;
            for g in 0..np {
                if group[g] != g || held[g] {
                    continue;
                }
                // its contacts with held groups, as conditions on its six rigid movements about its middle
                let mine: Vec<usize> = (0..self.contact.len()).filter(|&ci| (sides[ci].0 == g) != (sides[ci].1 == g)).collect();
                if mine.is_empty() {
                    continue;
                }
                let at = |ci: usize| if sides[ci].0 == g { sides[ci].2 } else { sides[ci].3 };
                let mut mid = [0.0; 3];
                for &ci in &mine {
                    let p = at(ci);
                    for d in 0..3 {
                        mid[d] += p[d] / mine.len() as f64;
                    }
                }
                let size = mine.iter().map(|&ci| dot(sub(at(ci), mid), sub(at(ci), mid))).fold(0.0, f64::max).sqrt().max(1e-9);
                // a condition's row on the six: its way, and its turn about the middle (the middle and size scaled out)
                let row = |ci: usize, w: V| {
                    let r0 = sub(at(ci), mid).map(|x| x / size);
                    let t = cross(r0, w);
                    [w[0], w[1], w[2], t[0], t[1], t[2]]
                };
                let mut m = [[0.0; 6]; 6];
                let add = |m: &mut [[f64; 6]; 6], v: [f64; 6]| {
                    for a in 0..6 {
                        for b in 0..6 {
                            m[a][b] += v[a] * v[b];
                        }
                    }
                };
                for &ci in &mine {
                    let other = if sides[ci].0 == g { sides[ci].1 } else { sides[ci].0 };
                    if !held[other] {
                        continue;
                    }
                    for w in self.conditions(ci).0 {
                        add(&mut m, row(ci, w));
                    }
                }
                let free_ways = |m: &[[f64; 6]; 6]| {
                    let (val, vec) = eigen6(*m);
                    let top = val.iter().fold(0.0f64, |a, &b| a.max(b));
                    (0..6).filter(|&i| !(val[i] > 1e-9 * top)).map(|i| [0, 1, 2, 3, 4, 5].map(|a| vec[a][i])).collect::<Vec<[f64; 6]>>()
                };
                let mut free = free_ways(&m);
                if free.is_empty() {
                    held[g] = true;
                    progress = true;
                    continue;
                }
                // pinned where its movements nothing holds are biggest past what holds its nodes already: those with
                // held groups if any, one way at a time (each to the node and way a rigid movement left free moves
                // most), till all six are held. Pins hold only what is free, so they carry only what would move the
                // part as a whole (a part nothing pushes along carries nothing on them), where three nodes stuck all
                // ways would carry what the faces round them do too.
                let with_held: Vec<usize> = mine.iter().copied().filter(|&ci| held[if sides[ci].0 == g { sides[ci].1 } else { sides[ci].0 }]).collect();
                let pool = if with_held.is_empty() { &mine } else { &with_held };
                if with_held.is_empty() && !(0..np).any(|h| held[h]) {
                    continue;
                }
                let mut pinned: Vec<u32> = Vec::new();
                while !free.is_empty() && pinned.len() < 6 {
                    let mut best: Option<(f64, usize, V)> = None;
                    for &ci in pool.iter() {
                        let v = 3 * self.contact[ci].node as usize;
                        if supports.get(v..v + 3).is_some_and(|s| s.iter().any(|&h| h)) {
                            continue;
                        }
                        let have = self.conditions(ci).0;
                        if have.len() >= 3 {
                            continue;
                        }
                        let r0 = sub(at(ci), mid).map(|x| x / size);
                        for w in &free {
                            let mut q = add3([w[0], w[1], w[2]], cross([w[3], w[4], w[5]], r0));
                            for h in &have {
                                let k = dot(q, *h);
                                q = sub(q, h.map(|x| k * x));
                            }
                            let lq = dot(q, q).sqrt();
                            if best.as_ref().is_none_or(|b| lq > b.0) {
                                best = Some((lq, ci, q.map(|x| x / lq.max(1e-300))));
                            }
                        }
                    }
                    let Some((_, ci, q)) = best.filter(|b| b.0 > 1e-6) else { break };
                    self.cpin[ci].push(q);
                    add(&mut m, row(ci, q));
                    if !pinned.contains(&(ci as u32)) {
                        pinned.push(ci as u32);
                    }
                    free = free_ways(&m);
                }
                out.push(pinned);
                held[g] = true;
                progress = true;
            }
            if !progress {
                break;
            }
        }
        if !out.is_empty() {
            self.mg = None;
            self.run = None;
        }
        out
    }

    /// Starts the search for the k lowest natural frequencies of the parts glued and held as hold() holds them
    /// (study::Model::modes_start, through the ties: K·φ = ω²·M·φ on the free unknowns, Tᵀ·K·T and Tᵀ·M·T), rho[k]
    /// part k's elements' densities (t/mm³); with `under` (the whole movement of a solve, 3 a node over all the parts'
    /// nodes, as state() gives it), under that solve's loads. From the shapes given (as eig_vector gives them), the rest
    /// random; to a residual of tol, in at most max steps. The parts alone: not with walls joined.
    #[allow(clippy::too_many_arguments)]
    pub fn modes_start(&mut self, parts: &[&Tet10], rho: Vec<Vec<f64>>, under: Option<&[f64]>, k: usize, start: &[Vec<f64>], tol: f64, max: usize) {
        assert!(rho.len() == parts.len() && rho.iter().zip(parts).all(|(r, t)| r.len() == t.el.len()));
        let under = under.map(|u| self.geo_of(parts, u, false));
        self.eig_begin(parts, JEig::Modes { rho, under }, k, start, tol, max);
    }

    /// Starts the search for the k lowest buckling load factors of the loads whose solve left the whole movement u (as
    /// state() gives it) of the parts glued and held as hold() holds them (study::Model::buckle_start, through the
    /// ties: each part's K_G of its own stresses): of the loads reversed where `reversed`; up to the factor `most`.
    #[allow(clippy::too_many_arguments)]
    pub fn buckle_start(&mut self, parts: &[&Tet10], u: &[f64], reversed: bool, k: usize, start: &[Vec<f64>], tol: f64, max: usize, most: f64) {
        let g = self.geo_of(parts, u, reversed);
        self.eig_begin(parts, JEig::Buckle { g }, k, start, tol, max);
        let l = &mut self.eig.as_mut().unwrap().l;
        l.below = Some(-1.0 / most);
        l.min_steps = BUCKLE_STEPS;
    }

    /// Each part's geometric stiffness of its stresses under the whole movement u (reversed: of the loads reversed),
    /// kept element by element where all the parts' elements together are few enough (study::GEO_KEEP).
    fn geo_of(&self, parts: &[&Tet10], u: &[f64], reversed: bool) -> Vec<Geo> {
        let keep = parts.iter().map(|t| t.el.len()).sum::<usize>() <= GEO_KEEP;
        parts
            .iter()
            .enumerate()
            .map(|(k, t)| {
                let mut sig = t.corner_stresses(&u[3 * self.first[k]..3 * self.first[k + 1]]);
                if reversed {
                    sig.iter_mut().for_each(|e| e.iter_mut().for_each(|c| c.iter_mut().for_each(|v| *v = -*v)));
                }
                Geo::with(t, sig, keep)
            })
            .collect()
    }

    fn eig_begin(&mut self, parts: &[&Tet10], what: JEig, k: usize, start: &[Vec<f64>], tol: f64, max: usize) {
        assert!(self.walls.is_none(), "an eigen search of parts with walls joined");
        assert!(!self.stale, "hold() before an eigen search, the contacts changed");
        let (first, cfirst, held, ties) = (&self.first, &self.cfirst, &self.held, &self.ties);
        let op = Op { parts, first, ties, full: &self.full, walls: None, shift: false };
        let f = |x: &[f64], y: &mut [f64]| op.apply(x, y);
        let mg = self.mg.as_mut().expect("hold() before an eigen search");
        let mut p = |r: &[f64], z: &mut [f64]| mg.apply(first, cfirst, &f, held, r, z);
        let l = {
            let (mut a, mut b) = jeig_ops(parts, first, ties, &what);
            Lobpcg::start(held.len(), k, eig_block(k), start, &mut a, &mut b, &mut p, held, tol, max, matches!(what, JEig::Buckle { .. }))
        };
        self.eig = Some(JEigRun { what, l });
    }

    /// Up to n steps of the eigen search; false once it is over.
    pub fn eig_step(&mut self, parts: &[&Tet10], n: usize) -> bool {
        let (first, cfirst, held, ties) = (&self.first, &self.cfirst, &self.held, &self.ties);
        let op = Op { parts, first, ties, full: &self.full, walls: None, shift: false };
        let f = |x: &[f64], y: &mut [f64]| op.apply(x, y);
        let (Some(mg), Some(run)) = (self.mg.as_mut(), self.eig.as_mut()) else { return false };
        let JEigRun { what, l } = run;
        let mut p = |r: &[f64], z: &mut [f64]| mg.apply(first, cfirst, &f, held, r, z);
        let (mut a, mut b) = jeig_ops(parts, first, ties, what);
        for _ in 0..n {
            if !l.step(&mut a, &mut b, &mut p, held) {
                return false;
            }
        }
        !(l.converged() || l.broke || l.it >= l.max)
    }

    /// The eigen search so far (study::Model::eig_state).
    pub fn eig_state(&self) -> Option<(usize, f64, bool, Vec<f64>)> {
        self.eig.as_ref().map(|r| {
            let l = &r.l;
            let worst = l.res[..l.k].iter().cloned().fold(0.0, f64::max);
            (l.it, worst, l.converged() && !l.broke, l.theta[..l.k].to_vec())
        })
    }

    /// The eigen search's j-th shape, the tied nodes' movements from those they follow (3 a node over all the parts'
    /// nodes; M-normal for the frequencies, K-normal for buckling).
    pub fn eig_vector(&self, j: usize) -> Option<Vec<f64>> {
        self.eig.as_ref().filter(|r| j < r.l.k).map(|r| {
            let mut v = r.l.vector(j);
            self.ties.spread(&mut v);
            v
        })
    }

    /// Ends the eigen search (its vectors' memory back).
    pub fn eig_drop(&mut self) {
        self.eig = None;
    }

    /// y = M·x over all the parts' nodes, each part's own (densities rho[k], t/mm³), the ties not taken: for whole
    /// movements, as eig_vector gives them (φᵀ·M·ψ of two of those is that of the search's own).
    pub fn mass_apply(&self, parts: &[&Tet10], rho: &[Vec<f64>], x: &[f64], y: &mut [f64]) {
        for (k, t) in parts.iter().enumerate() {
            let (a, b) = (3 * self.first[k], 3 * self.first[k + 1]);
            t.mass_apply(&rho[k], &x[a..b], &mut y[a..b]);
        }
    }

    /// What shaking the supports along x, y and z puts on the parts glued and held as hold() holds them, and the mass
    /// that moves with them (study::Model::mass_along, through the ties): M·r for r the unit movement along each (3
    /// vectors of 3 a node over all the parts' nodes, each part's own, not handed on: a whole movement's participation
    /// is φᵀ·M·r), and the moving mass along each, t: bᵀ·(Tᵀ·M·T)⁻¹·b over the free unknowns, b = Tᵀ·M·r.
    pub fn mass_along(&self, parts: &[&Tet10], rho: &[Vec<f64>]) -> (Vec<f64>, [f64; 3]) {
        let n = self.held.len();
        // Jacobi's diagonal: Tᵀ·diag(M)·T's, each tied unknown's own handed to those it follows by its weight squared
        let mut dg = vec![0.0; n];
        for (k, t) in parts.iter().enumerate() {
            dg[3 * self.first[k]..3 * self.first[k + 1]].copy_from_slice(&t.mass_diagonal(&rho[k]));
        }
        for i in 0..self.ties.len() {
            let ds = dg[self.ties.dof[i] as usize];
            let (to, w) = self.ties.row(i);
            for (&j, &wj) in to.iter().zip(w) {
                dg[j as usize] += wj * wj * ds;
            }
        }
        let mut mr = vec![0.0; 3 * n];
        let mut along = [0.0; 3];
        let mut u = Vec::new();
        for d in 0..3 {
            let r: Vec<f64> = (0..n).map(|i| if i % 3 == d { 1.0 } else { 0.0 }).collect();
            let out = &mut mr[d * n..(d + 1) * n];
            self.mass_apply(parts, rho, &r, out);
            let mut b = out.to_vec();
            self.ties.gather(&mut b);
            let mut m = |x: &[f64], y: &mut [f64]| tied_apply(parts, &self.first, &self.ties, x, y, &mut u, &|k, t, uk, yk| t.mass_apply(&rho[k], uk, yk));
            along[d] = mass_solve(&mut m, &dg, &self.held, &b, 1e-6, 500).1;
        }
        (mr, along)
    }

    /// The preconditioner's levels (unknowns on each).
    pub fn levels(&self) -> Vec<usize> {
        self.mg.as_ref().filter(|_| !self.stale).map_or(Vec::new(), |m| {
            let mut l = vec![self.held.len()];
            l.extend(m.amg.sizes());
            l
        })
    }
}

/// What a joined eigen search is of (as study's Eig, each part its own): the natural frequencies (each part's
/// elements' densities, t/mm³; under a solve's loads, each part's K_G of its stresses), or the buckling loads of a
/// solve's loads (each part's K_G).
enum JEig {
    Modes { rho: Vec<Vec<f64>>, under: Option<Vec<Geo>> },
    Buckle { g: Vec<Geo> },
}

struct JEigRun {
    what: JEig,
    l: Lobpcg,
}

/// y = Tᵀ·(each part's op)·T·x: x's tied unknowns filled in from those they follow (into u), each part's op on its own
/// unknowns, then the forces on the tied ones handed to those they follow (theirs then nothing).
fn tied_apply(parts: &[&Tet10], first: &[usize], ties: &Ties, x: &[f64], y: &mut [f64], u: &mut Vec<f64>, op: &dyn Fn(usize, &Tet10, &[f64], &mut [f64])) {
    u.resize(x.len(), 0.0);
    par::chunks(u, &|o, c| c.copy_from_slice(&x[o..o + c.len()]));
    ties.spread(u);
    for (k, t) in parts.iter().enumerate() {
        let (a, b) = (3 * first[k], 3 * first[k + 1]);
        op(k, t, &u[a..b], &mut y[a..b]);
    }
    ties.gather(y);
}

/// The joined eigen search's A and B, through the ties (tied_apply): K (+ K_G under loads) and M for the frequencies,
/// K_G and K for buckling.
#[allow(clippy::type_complexity)]
fn jeig_ops<'a>(parts: &'a [&'a Tet10], first: &'a [usize], ties: &'a Ties, what: &'a JEig) -> (Box<dyn FnMut(&[f64], &mut [f64]) + 'a>, Box<dyn FnMut(&[f64], &mut [f64]) + 'a>) {
    let (mut ua, mut ub, mut z) = (Vec::new(), Vec::new(), Vec::new());
    match what {
        JEig::Modes { rho, under } => {
            let a = move |x: &[f64], y: &mut [f64]| {
                tied_apply(parts, first, ties, x, y, &mut ua, &|_, t, uk, yk| t.apply(uk, yk));
                if let Some(g) = under {
                    z.resize(x.len(), 0.0);
                    tied_apply(parts, first, ties, x, &mut z, &mut ua, &|k, t, uk, zk| g[k].apply(t, uk, zk));
                    par::chunks(y, &|o, c| {
                        for (i, v) in c.iter_mut().enumerate() {
                            *v += z[o + i];
                        }
                    });
                }
            };
            let b = move |x: &[f64], y: &mut [f64]| tied_apply(parts, first, ties, x, y, &mut ub, &|k, t, uk, yk| t.mass_apply(&rho[k], uk, yk));
            (Box::new(a), Box::new(b))
        }
        JEig::Buckle { g } => {
            let a = move |x: &[f64], y: &mut [f64]| tied_apply(parts, first, ties, x, y, &mut ua, &|k, t, uk, yk| g[k].apply(t, uk, yk));
            let b = move |x: &[f64], y: &mut [f64]| tied_apply(parts, first, ties, x, y, &mut ub, &|_, t, uk, yk| t.apply(uk, yk));
            (Box::new(a), Box::new(b))
        }
    }
}
