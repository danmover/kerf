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

use std::cell::RefCell;

use super::amg::{chebyshev, chebyshev_by, rigid, top, top_by, Amg, Csr, Outside, Work, RATIO};
use super::fx::FxMap;
use super::par;
use super::solve::{linear_stiffness, Pcg};
use super::study::Locator;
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

/// Unknowns that follow others: per tied unknown, the unknowns it follows and how much of each.
#[derive(Default, Clone, Debug)]
pub struct Ties {
    pub dof: Vec<u32>,
    pub first: Vec<u32>,
    pub to: Vec<u32>,
    pub w: Vec<f64>,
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

    /// From each tied unknown's own list of what it follows (rows, in no order), some of those tied themselves: each
    /// one followed that is tied put in as what it follows in turn, until none is (each tie follows a part of coarser
    /// lattice, so this ends), the same unknown met twice taken once with the weights added, and the rows by unknown.
    fn resolved(mut rows: Vec<(u32, Vec<(u32, f64)>)>, n: usize) -> Ties {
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
                for &(j, w) in &rows[i].1 {
                    let r = at[j as usize];
                    if r == u32::MAX {
                        next.push((j, w));
                    } else {
                        next.extend(rows[r as usize].1.iter().map(|&(k, v)| (k, w * v)));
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
                changed = true;
            }
            if !changed {
                break;
            }
        }
        let mut t = Ties { first: vec![0], ..Default::default() };
        for (d, r) in rows {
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
    m: [Vec<(u32, f64)>; 6],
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
/// the nodes it follows and how much of each.
fn mortar(parts: &[&Tet10], first: &[usize], h: &[f64], touches: &[Touch]) -> FxMap<u32, Vec<(u32, f64)>> {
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
            // the face's plane: its first corner, its sides' directions, its normal
            let (p0, p1, p2) = (tb.x[q[0] as usize], tb.x[q[1] as usize], tb.x[q[2] as usize]);
            let nrm = cross(sub(p1, p0), sub(p2, p0));
            let ln = dot(nrm, nrm).sqrt();
            if ln <= 0.0 {
                continue;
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
            let Some(inv) = inverse6(mm) else { continue };
            let dd = [2.0 / 15.0, 2.0 / 15.0, 2.0 / 15.0, 0.2, 0.2, 0.2].map(|v| v * area);
            let mut coef = [[0.0; 6]; 6];
            for j in 0..6 {
                for k in 0..6 {
                    coef[j][k] = dd[j] * inv[j][k];
                }
            }
            // the faces under it: from those its corners touch, outward through their neighbours while they overlap it
            let mut seen: Vec<(u32, u32)> = tc.iter().map(|t| (t.part, t.index)).collect();
            seen.sort_unstable();
            seen.dedup();
            let mut todo = seen.clone();
            let mut covered = 0.0;
            let mut by_part: Vec<(u32, f64)> = Vec::new();
            let mut acc = [FxMap::<u32, f64>::default(), FxMap::default(), FxMap::default(), FxMap::default(), FxMap::default(), FxMap::default()];
            while let Some((a, f)) = todo.pop() {
                let ta = parts[a as usize];
                let qa = ta.faces[f as usize];
                let (m0, m1, m2) = (ta.x[qa[0] as usize], ta.x[qa[1] as usize], ta.x[qa[2] as usize]);
                // facing it
                let nm = cross(sub(m1, m0), sub(m2, m0));
                if dot(nm, n) >= FACING * dot(nm, nm).sqrt() {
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
                            for i in 0..6 {
                                *acc[j].entry(qa[i] + first[a as usize] as u32).or_insert(0.0) += w * sa * psi[j] * nm6[i];
                            }
                        }
                    }
                }
                if got <= 1e-12 * area {
                    continue;
                }
                covered += got;
                match by_part.iter_mut().find(|e| e.0 == a) {
                    Some(e) => e.1 += got,
                    None => by_part.push((a, got)),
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
            let Some(&(main, _)) = by_part.iter().max_by(|x, y| x.1.total_cmp(&y.1)) else { continue };
            let m = acc.map(|a| {
                let mut v: Vec<(u32, f64)> = a.into_iter().collect();
                v.sort_by_key(|e| e.0);
                v
            });
            glued.push(Glued { nodes: g, main, n, area, whole: (covered / area - 1.0).abs() < 1e-6, dd, m });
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
    // the basis's coefficients ũ_j = Σ M_ji·u_i / D_j over the node's stretch, then each node's movement: a corner's
    // own, a middle node's (1 − 2α)·ũ_m + α·(ũ of its ends), the three on the same stretch
    let tilde = |v: u32| -> Option<Vec<(u32, f64)>> {
        let gv = chosen[&v];
        let mut dj = 0.0;
        let mut all: Vec<(u32, f64)> = Vec::new();
        for &(i, j) in &faces_of[&v] {
            if group[i] != gv {
                continue;
            }
            if !glued[i].whole {
                return None;
            }
            dj += glued[i].dd[j];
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
        Some(merged.into_iter().filter(|e| e.1 != 0.0).map(|(i, w)| (i, w / dj)).collect())
    };
    let mut ends: FxMap<u32, (u32, u32)> = FxMap::default();
    for gf in &glued {
        for (m, (u, v)) in [(3, (0, 1)), (4, (1, 2)), (5, (2, 0))] {
            ends.insert(gf.nodes[m], (gf.nodes[u], gf.nodes[v]));
        }
    }
    let mut nodes: Vec<u32> = faces_of.keys().copied().collect();
    nodes.sort_unstable();
    let mut out: FxMap<u32, Vec<(u32, f64)>> = FxMap::default();
    for v in nodes {
        let Some(tv) = tilde(v) else { continue };
        match ends.get(&v) {
            None => {
                out.insert(v, tv);
            }
            Some(&(a, b)) => {
                if chosen[&a] != chosen[&v] || chosen[&b] != chosen[&v] {
                    continue;
                }
                let (Some(ta), Some(tb)) = (tilde(a), tilde(b)) else { continue };
                let mut all: Vec<(u32, f64)> = tv.into_iter().map(|(i, w)| (i, (1.0 - 2.0 * ALPHA) * w)).collect();
                all.extend(ta.into_iter().chain(tb).map(|(i, w)| (i, ALPHA * w)));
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
    out
}

/// Each boundary face's three neighbours across its corner edges (ab, bc, ca; MAX: none).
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

/// The parts' operator: y = Tᵀ·K·T·x over all their unknowns (each part's K on its own, and the walls' joined to
/// them), the tied entries of y left at nothing.
struct Op<'a> {
    parts: &'a [&'a Tet10],
    first: &'a [usize],
    ties: &'a Ties,
    full: &'a RefCell<Vec<f64>>,
    walls: Option<&'a Walls>,
}

impl Op<'_> {
    fn apply(&self, x: &[f64], y: &mut [f64]) {
        let mut u = self.full.borrow_mut();
        u.resize(x.len(), 0.0);
        par::chunks(&mut u, &|o, c| c.copy_from_slice(&x[o..o + c.len()]));
        self.ties.spread(&mut u);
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
    fn new(parts: &[&Tet10], first: &[usize], cfirst: &[usize], op: &dyn Fn(&[f64], &mut [f64]), ties: &Ties, cties: Ties, supports: &[bool], held: &[bool], degree: usize, walls: Option<&Walls>, float: Option<(&[u32], usize)>) -> JoinedMg {
        let n2 = held.len();
        // the diagonal: each part's (and the walls' joined to them), a tied unknown's added to each it follows by the
        // square of its weight (the product's own diagonal less the cross terms between tied nodes, enough for the
        // smoothing's scale); frame members' ends left out when the smoothing takes them whole (Grip)
        let dinv_of = |members: bool| {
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
            (0..n2).map(|i| if held[i] || d[i] <= 0.0 { 0.0 } else { 1.0 / d[i] }).collect::<Vec<f64>>()
        };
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
        // per part: its corner unknowns' numbers in its own model (MAX: held by a support), and back
        let mut blocks = Vec::with_capacity(parts.len());
        let mut own: Vec<Vec<u32>> = Vec::with_capacity(parts.len());
        for (k, t) in parts.iter().enumerate() {
            let c = t.corners;
            let mut dk = vec![u32::MAX; 3 * c];
            let mut back = Vec::new();
            for l in 0..3 * c {
                let q = 3 * first[k] + l;
                if !supports[q] {
                    dk[l] = back.len() as u32;
                    back.push(l as u32);
                }
                let jc = 3 * cfirst[k] + l;
                if !held[q] && ctied[jc] == u32::MAX {
                    dof1[jc] = free1.len() as u32;
                    free1.push(jc as u32);
                }
            }
            blocks.push(linear_stiffness(t, &dk, back.len()));
            own.push(back);
        }
        let a1 = fold(&blocks, &own, cfirst, &dof1, &free1, &cties, &ctied);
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
    run: Option<Pcg>,
    full: RefCell<Vec<f64>>,
    /// thin walls and frame members joined to the parts (tet::walls)
    walls: Option<Walls>,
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
        Joined { first, cfirst, touches, inside, pairs, buried, h: h.to_vec(), supports, held, ties: Ties::default(), mg: None, run: None, full: RefCell::new(Vec::new()), walls: None }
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

    /// Holds the unknowns marked (3 a node over all the parts' nodes): the ties of each node's held directions let go
    /// (its support holds it), the rest made, and the preconditioner readied.
    pub fn hold(&mut self, parts: &[&Tet10], supports: Vec<bool>) {
        assert_eq!(supports.len(), 3 * self.nodes());
        let n = supports.len();
        // which part each node is in, for the corners' numbering
        let part_of = |v: u32| self.first.partition_point(|&f| f <= v as usize) - 1;
        // each node's row: the mortar ties' where its glued faces are covered, else the face it touches at its point
        let mut node_rows: FxMap<u32, Vec<(u32, f64)>> = mortar(parts, &self.first, &self.h, &self.touches);
        for t in &self.touches {
            let nf = face_shapes(t.at);
            node_rows.entry(t.node).or_insert_with(|| (0..6).map(|i| (t.face[i], nf[i])).collect());
        }
        for t in &self.inside {
            let ns = shapes(t.at);
            node_rows.entry(t.node).or_insert_with(|| (0..10).map(|i| (t.el[i], ns[i])).collect());
        }
        let mut order: Vec<u32> = node_rows.keys().copied().collect();
        order.sort_unstable();
        let mut rows = Vec::new();
        for v in order {
            let r = &node_rows[&v];
            for d in 0..3 {
                if !supports[3 * v as usize + d] {
                    rows.push((3 * v + d as u32, r.iter().map(|&(i, w)| (3 * i + d as u32, w)).collect::<Vec<_>>()));
                }
            }
        }
        let mut crows = Vec::new();
        for t in &self.touches {
            let v = t.node as usize;
            let k = part_of(t.node);
            let corner = v - self.first[k] < parts[k].corners;
            for d in 0..3 {
                if supports[3 * v + d] {
                    continue;
                }
                if corner {
                    let jc = |g: u32| {
                        let a = part_of(g);
                        3 * (self.cfirst[a] + g as usize - self.first[a]) as u32 + d as u32
                    };
                    crows.push((jc(t.node), (0..3).map(|i| (jc(t.face[i]), t.at[i])).collect::<Vec<_>>()));
                }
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
                crows.push((jc(t.node), (0..4).map(|i| (jc(t.el[i]), t.at[i])).collect::<Vec<_>>()));
            }
        }
        self.ties = Ties::resolved(rows, n);
        let cties = Ties::resolved(crows, 3 * self.cfirst[parts.len()]);
        let mut held = supports.clone();
        for &d in &self.ties.dof {
            held[d as usize] = true;
        }
        let op = Op { parts, first: &self.first, ties: &self.ties, full: &self.full, walls: self.walls.as_ref() };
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
        self.mg = Some(JoinedMg::new(parts, &self.first, &self.cfirst, &f, &self.ties, cties, &supports, &held, 2, self.walls.as_ref(), fl));
        self.supports = supports;
        self.held = held;
        self.run = None;
    }

    /// The loads b (3 a node) with those on tied nodes handed to the nodes they follow.
    pub fn fold(&self, b: &[f64]) -> Vec<f64> {
        let mut f = b.to_vec();
        if let Some(w) = &self.walls {
            w.load(&mut f);
        }
        self.ties.gather(&mut f);
        f
    }

    /// y = Tᵀ·K·T·x: the parts' stiffness, glued (not masked: a held unknown's entry is the force that holds it, the
    /// tied ones' nothing).
    pub fn apply(&self, parts: &[&Tet10], x: &[f64], y: &mut [f64]) {
        Op { parts, first: &self.first, ties: &self.ties, full: &self.full, walls: self.walls.as_ref() }.apply(x, y);
    }

    /// Starts the solve of K·u = b on the free unknowns from x0 (the held ones' set values and a first guess at the
    /// rest), b's loads on tied nodes handed on.
    pub fn start(&mut self, parts: &[&Tet10], b: &[f64], x0: &[f64], tol: f64, max: usize) {
        let b = self.fold(b);
        let (first, cfirst, held) = (&self.first, &self.cfirst, &self.held);
        let op = Op { parts, first, ties: &self.ties, full: &self.full, walls: self.walls.as_ref() };
        let f = |x: &[f64], y: &mut [f64]| op.apply(x, y);
        let mg = self.mg.as_mut().expect("hold() before start()");
        let mut apply = |u: &[f64], y: &mut [f64]| f(u, y);
        let mut pre = |r: &[f64], z: &mut [f64]| mg.apply(first, cfirst, &f, held, r, z);
        self.run = Some(Pcg::start(&mut apply, &mut pre, held, &b, x0, tol, max));
    }

    /// Up to n iterations; false once the solve is done.
    pub fn step(&mut self, parts: &[&Tet10], n: usize) -> bool {
        let (first, cfirst, held) = (&self.first, &self.cfirst, &self.held);
        let op = Op { parts, first, ties: &self.ties, full: &self.full, walls: self.walls.as_ref() };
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
            (r.it, r.res, r.res <= r.tol, x)
        })
    }

    /// The preconditioner's levels (unknowns on each).
    pub fn levels(&self) -> Vec<usize> {
        self.mg.as_ref().map_or(Vec::new(), |m| {
            let mut l = vec![self.held.len()];
            l.extend(m.amg.sizes());
            l
        })
    }
}
