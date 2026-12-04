//! Thin walls and frame members joined to solid parts, solved as one (Kerf v2 step 5.5: shells and beams joined to
//! solids in one model).
//!
//! The walls are a shell::model::ShellModel (shell triangles and frame members, six freedoms a node), the solids a
//! Joined model of quadratic tetrahedra. Where a wall's node rests on a solid (its edge standing on the solid's face,
//! its face lying on it, or the wall drawn into it), the node follows the solid as a rigid body at the point it rests
//! on: it turns as the solid's face does there (the tilt of the face's normal, and the face's own turn about it), or,
//! deep inside the solid, as its material does (half the curl of its movement), and moves as that point does, carried
//! to the node by the turn. Each of the node's six freedoms is then a sum over the ten nodes of the solid's element
//! there. The face's turn and not the material's: under a wall's edge the face tilts as the wall's moment presses its
//! strip of the face in on one side and out on the other, which is the turn the wall's edge has (McCune, Armstrong and
//! Robinson's coupling of a shell's edge to a solid, for a strip as thin as the wall), where the material's turn takes
//! in its shear as well. A frame member's end follows the solid over its section's footprint: the rigid movement that
//! fits those points best (least squares), so its force spreads over the footprint as it does in the part, not at a
//! point.
//!
//! The walls' freedoms that follow (t) are then taken out of their equations. With the rest (f) and those their own
//! supports hold, the walls add Tᵀ·S·T to the solids' stiffness, S = K_tt − K_tf·K_ff⁻¹·K_ft (their stiffness on what
//! follows, the rest let go), and Tᵀ·c to their loads, c = F_t − (K·w0)_t, w0 the walls' movement under their own
//! loads with what follows held still. The solids' conjugate gradients apply S with one solve of the walls' factored
//! equations each time (shell::sparse): the walls stay a direct solve, where iterating on a thin wall's equations
//! crawls, and the solids an iterative one, where a direct solve would not fit.

use std::cell::{OnceCell, RefCell};

use super::fx::FxMap;
use super::joined::{nearest_on, Ties, REACH};
use super::study::Locator;
use super::tet10::{shape_grads, shapes, Tet10};
use crate::shell::model::{Entry, ShellModel};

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

/// How a wall's node or a member's end may rest on a solid.
#[derive(Clone, Debug)]
pub enum Footing {
    /// A wall's node: its fibre through the wall from one face (a) to the other (b); its share of the wall's edge,
    /// from one end to the other (on the wall's outline: the middles of its outline edges, or the node itself at an
    /// end), else None. Where the fibre rests on a solid's face with the wall standing on it, the node (on the
    /// outline) follows the strip its edge covers there, the wall's thickness across and its share of the edge along;
    /// lying on the face, or deep inside, the point. A node inside the wall's outline stands on no face: one near a
    /// face the wall stands on (a row of the wall's nodes above its edge) rests on nothing.
    Wall { a: V, b: V, ends: Option<[V; 2]> },
    /// A member's end: its section's footprint on the solid, points and their weights.
    Member { pts: Vec<V>, w: Vec<f64> },
}

/// A wall node, or a member's end node, and how it may rest on a solid.
#[derive(Clone, Debug)]
pub struct Spot {
    pub node: u32,
    pub foot: Footing,
}

/// A wall node joined: the solid part it rests on, how far from it the point taken is (mm; 0 inside), and whether it
/// rests inside the part rather than on its face.
#[derive(Clone, Copy, Debug)]
pub struct Rest {
    pub node: u32,
    pub part: u32,
    pub gap: f64,
    pub inside: bool,
}

/// Where a point rests on the solids: the part, its element (the element's ten nodes' numbers over all the parts'
/// nodes), the point's barycentric coordinates in it, the point on the solid, the face's outward normal (None: deep
/// inside), and how far the point is from where it rests.
struct Seat {
    part: usize,
    k: usize,
    el: [u32; 10],
    l: [f64; 4],
    at: V,
    m: Option<V>,
    gap: f64,
}

/// The solids' boundary faces by the cells of a grid (as joined::touches finds them), and each part's finder of the
/// element a point is in.
struct Finder<'a> {
    parts: &'a [&'a Tet10],
    first: &'a [usize],
    h: &'a [f64],
    cell: f64,
    grid: FxMap<[i32; 3], Vec<(u32, u32)>>,
    normal: Vec<Vec<V>>,
    boxes: Vec<(V, V)>,
    locs: Vec<OnceCell<Locator>>,
}

impl<'a> Finder<'a> {
    fn new(parts: &'a [&'a Tet10], first: &'a [usize], h: &'a [f64]) -> Finder<'a> {
        let most = h.iter().map(|&x| REACH * x).fold(0.0, f64::max);
        let cell = h.iter().cloned().fold(0.0, f64::max).max(1e-9);
        let key = |p: V| [(p[0] / cell).floor() as i32, (p[1] / cell).floor() as i32, (p[2] / cell).floor() as i32];
        let mut grid: FxMap<[i32; 3], Vec<(u32, u32)>> = FxMap::default();
        let mut normal = Vec::with_capacity(parts.len());
        let mut boxes = Vec::with_capacity(parts.len());
        for (k, t) in parts.iter().enumerate() {
            let mut nk = Vec::with_capacity(t.faces.len());
            for (f, q) in t.faces.iter().enumerate() {
                let (a, b, c) = (t.x[q[0] as usize], t.x[q[1] as usize], t.x[q[2] as usize]);
                let n = cross(sub(b, a), sub(c, a));
                let l = dot(n, n).sqrt();
                nk.push(if l > 0.0 { [n[0] / l, n[1] / l, n[2] / l] } else { [0.0; 3] });
                let mut lo = [f64::INFINITY; 3];
                let mut hi = [f64::NEG_INFINITY; 3];
                for v in &q[..3] {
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
            let mut lo = [f64::INFINITY; 3];
            let mut hi = [f64::NEG_INFINITY; 3];
            for p in &t.x {
                for d in 0..3 {
                    lo[d] = lo[d].min(p[d]);
                    hi[d] = hi[d].max(p[d]);
                }
            }
            boxes.push((lo, hi));
        }
        Finder { parts, first, h, cell, grid, normal, boxes, locs: (0..parts.len()).map(|_| OnceCell::new()).collect() }
    }

    fn loc(&self, a: usize) -> &Locator {
        self.locs[a].get_or_init(|| Locator::new(self.parts[a], self.h[a]))
    }

    /// The element of part a holding p (on its face: one of those the face bounds), or the nearest.
    fn element(&self, a: usize, p: V) -> Option<(usize, [f64; 4])> {
        let t = self.parts[a];
        self.loc(a).inside(t, p).or_else(|| self.loc(a).nearest(t, p))
    }

    /// Where p rests: the nearest boundary face within its part's reach (of faces as near, at an edge, the one whose
    /// normal lies most along `way` and least along `along`), or else the element of a part p is inside.
    fn seat(&self, p: V, way: Option<V>, along: Option<V>) -> Option<Seat> {
        let key = [(p[0] / self.cell).floor() as i32, (p[1] / self.cell).floor() as i32, (p[2] / self.cell).floor() as i32];
        let mut best: Option<(f64, usize, usize, V)> = None;
        if let Some(list) = self.grid.get(&key) {
            for &(a, f) in list {
                let (a, f) = (a as usize, f as usize);
                let t = self.parts[a];
                let q = &t.faces[f];
                let (pa, pb, pc) = (t.x[q[0] as usize], t.x[q[1] as usize], t.x[q[2] as usize]);
                let l = nearest_on(p, pa, pb, pc);
                let at = [0, 1, 2].map(|d| l[0] * pa[d] + l[1] * pb[d] + l[2] * pc[d]);
                let gap = dot(sub(p, at), sub(p, at)).sqrt();
                if gap > REACH * self.h[a] {
                    continue;
                }
                if let Some(b) = best {
                    let tie = 1e-9 * self.h[a].max(self.h[b.1]);
                    let fit = |k: usize, g: usize| {
                        let n = self.normal[k][g];
                        way.map_or(0.0, |w| dot(n, w).abs()) - along.map_or(0.0, |e| dot(n, e).abs())
                    };
                    if gap > b.0 + tie || (gap >= b.0 - tie && fit(a, f) <= fit(b.1, b.2)) {
                        continue;
                    }
                }
                best = Some((gap, a, f, at));
            }
        }
        if let Some((gap, a, f, at)) = best {
            let (k, l) = self.element(a, at)?;
            let o = self.first[a] as u32;
            return Some(Seat { part: a, k, el: self.parts[a].el[k].map(|v| v + o), l, at, m: Some(self.normal[a][f]), gap });
        }
        for a in 0..self.parts.len() {
            let (lo, hi) = self.boxes[a];
            if !(0..3).all(|d| p[d] >= lo[d] && p[d] <= hi[d]) {
                continue;
            }
            if let Some((k, l)) = self.loc(a).inside(self.parts[a], p) {
                let o = self.first[a] as u32;
                return Some(Seat { part: a, k, el: self.parts[a].el[k].map(|v| v + o), l, at: p, m: None, gap: 0.0 });
            }
        }
        None
    }
}

/// A row being made: the solids' unknowns and their weights, the same unknown met again added in.
#[derive(Default)]
struct Row(FxMap<u32, f64>);

impl Row {
    fn add(&mut self, j: u32, w: f64) {
        if w != 0.0 {
            *self.0.entry(j).or_insert(0.0) += w;
        }
    }
    fn done(self) -> Vec<(u32, f64)> {
        let mut v: Vec<(u32, f64)> = self.0.into_iter().filter(|e| e.1 != 0.0).collect();
        v.sort_unstable_by_key(|e| e.0);
        v
    }
}

/// The turn at a seat as a sum over its element's unknowns: per node n and direction a, the turn's vector C[n][a].
fn turn_of(parts: &[&Tet10], s: &Seat) -> [[V; 3]; 10] {
    let t = parts[s.part];
    let d = shape_grads(&t.grad[s.k], s.l);
    let mut c = [[[0.0; 3]; 3]; 10];
    for n in 0..10 {
        for a in 0..3 {
            let mut e = [0.0; 3];
            e[a] = 1.0;
            c[n][a] = match s.m {
                // the face's tilt, (∇u)ᵀm × m, and its own turn about m, ½(curl u · m) m
                Some(m) => {
                    let tilt = cross(d[n], m);
                    let spin = 0.5 * cross(m, d[n])[a];
                    [m[a] * tilt[0] + spin * m[0], m[a] * tilt[1] + spin * m[1], m[a] * tilt[2] + spin * m[2]]
                }
                // the material's turn, ½ curl u
                None => {
                    let x = cross(d[n], e);
                    [0.5 * x[0], 0.5 * x[1], 0.5 * x[2]]
                }
            };
        }
    }
    c
}

/// A symmetric 3 × 3 matrix's eigenvalues and unit eigenvectors (columns), by Jacobi's rotations.
fn eigen3(m: [[f64; 3]; 3]) -> ([f64; 3], [[f64; 3]; 3]) {
    let mut a = m;
    let mut v = [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]];
    for _ in 0..50 {
        let off = a[0][1] * a[0][1] + a[0][2] * a[0][2] + a[1][2] * a[1][2];
        if off <= 1e-30 * (a[0][0] * a[0][0] + a[1][1] * a[1][1] + a[2][2] * a[2][2]) {
            break;
        }
        for (p, q) in [(0, 1), (0, 2), (1, 2)] {
            if a[p][q].abs() < 1e-300 {
                continue;
            }
            let th = 0.5 * (a[q][q] - a[p][p]) / a[p][q];
            let t = th.signum() / (th.abs() + (th * th + 1.0).sqrt());
            let t = if th == 0.0 { 1.0 } else { t };
            let c = 1.0 / (t * t + 1.0).sqrt();
            let s = t * c;
            for k in 0..3 {
                let (akp, akq) = (a[k][p], a[k][q]);
                a[k][p] = c * akp - s * akq;
                a[k][q] = s * akp + c * akq;
            }
            for k in 0..3 {
                let (apk, aqk) = (a[p][k], a[q][k]);
                a[p][k] = c * apk - s * aqk;
                a[q][k] = s * apk + c * aqk;
            }
            for k in 0..3 {
                let (vkp, vkq) = (v[k][p], v[k][q]);
                v[k][p] = c * vkp - s * vkq;
                v[k][q] = s * vkp + c * vkq;
            }
        }
    }
    ([a[0][0], a[1][1], a[2][2]], v)
}

/// Where a wall's fibre (a to b) rests and the footprint it has there: its seats (each with its weight) and whether
/// the node follows the one point (deep inside a solid) rather than the footprint's fit.
fn footprint(finder: &Finder, a: V, b: V, ends: Option<[V; 2]>) -> Option<(Vec<(Seat, f64)>, bool)> {
    let mid = [0.5 * (a[0] + b[0]), 0.5 * (a[1] + b[1]), 0.5 * (a[2] + b[2])];
    let d = sub(b, a);
    let t = dot(d, d).sqrt();
    let way = (t > 0.0).then(|| [d[0] / t, d[1] / t, d[2] / t]);
    // the way along the wall's edge: of faces met at a solid's edge, the wall rests on one that runs along it
    let along = ends.and_then(|[p, q]| {
        let e = sub(q, p);
        let l = dot(e, e).sqrt();
        (l > 0.0).then(|| [e[0] / l, e[1] / l, e[2] / l])
    });
    // the fibre's point that rests best: its middle where that is on a face (a wall standing on it, or carried on
    // from it, its faces then at the solid's edges, where the faces round the corner are as near); else the nearer of
    // its faces' points on a face (a wall lying on it); else inside
    let [sm, sa, sb] = [mid, a, b].map(|p| finder.seat(p, way, along));
    let near = [&sm, &sa, &sb].into_iter().flatten().filter(|s| s.m.is_some()).map(|s| s.gap).fold(f64::INFINITY, f64::min);
    let best = match sm {
        Some(s) if s.m.is_some() && s.gap <= near + 0.1 * t => s,
        sm => {
            let face = [sa, sb].into_iter().flatten().filter(|s| s.m.is_some()).min_by(|x, y| x.gap.partial_cmp(&y.gap).unwrap_or(std::cmp::Ordering::Equal));
            face.or(sm)?
        }
    };
    let Some(m) = best.m else { return Some((vec![(best, 1.0)], true)) };
    let nw = way.unwrap_or(m);
    // lying on the face: the point, its turn the face's (the moments of a wall bonded over its face go in at every
    // node, each little, and a stretch then passes exactly)
    if dot(nw, m).abs() >= 0.5 {
        return Some((vec![(best, 1.0)], true));
    }
    // the footprint's two ways on the face, its half-sizes along them, and its middle
    let unit = |v: V| {
        let l = dot(v, v).sqrt();
        [v[0] / l, v[1] / l, v[2] / l]
    };
    // standing on it: the strip its edge covers, across its thickness laid on the face and along its share of its
    // edge, the moment it brings spread over the strip as the wall's stress is (McCune, Armstrong and Robinson), its
    // points closer than the solid's elements so that they spread it as a pressure would
    let e1 = unit(sub(nw, [m[0] * dot(nw, m), m[1] * dot(nw, m), m[2] * dot(nw, m)]));
    let e2 = cross(m, e1);
    let off = sub(mid, best.at);
    let c = [0, 1, 2].map(|k| best.at[k] + dot(off, e1) * e1[k] + dot(off, e2) * e2[k]);
    // across: the wall's thickness; along: its share of the edge (a node off the outline stands on nothing)
    let h1 = 0.5 * dot(d, e1).abs();
    let [p, q] = ends?;
    let (w0, w1) = {
        let (s, t) = (dot(sub(p, c), e2), dot(sub(q, c), e2));
        (s.min(t), s.max(t))
    };
    let step = 0.2 * finder.h[best.part];
    let n1 = ((2.0 * h1 / step).ceil() as usize).clamp(4, 32);
    let n2 = (((w1 - w0) / step).ceil() as usize).clamp(3, 32);
    let mut seats = Vec::with_capacity(n1 * n2);
    for i in 0..n1 {
        for j in 0..n2 {
            let (u, w) = (h1 * ((2 * i + 1) as f64 / n1 as f64 - 1.0), w0 + (w1 - w0) * (2 * j + 1) as f64 / (2 * n2) as f64);
            let p = [0, 1, 2].map(|k| c[k] + u * e1[k] + w * e2[k]);
            if let Some(s) = finder.seat(p, Some(m), None) {
                seats.push((s, 1.0));
            }
        }
    }
    if seats.is_empty() {
        seats.push((best, 1.0));
    }
    Some((seats, false))
}

/// A node at x following one point as a rigid body: six rows (moves, then turns) over the solids' unknowns.
fn point_rows(parts: &[&Tet10], s: &Seat, x: V) -> [Row; 6] {
    let mut r: [Row; 6] = Default::default();
    let c = turn_of(parts, s);
    let n = shapes(s.l);
    let arm = sub(x, s.at);
    for q in 0..10 {
        for a in 0..3 {
            let j = 3 * s.el[q] + a as u32;
            let ca = c[q][a];
            let moved = cross(ca, arm);
            for k in 0..3 {
                r[k].add(j, if k == a { n[q] } else { 0.0 } + moved[k]);
                r[3 + k].add(j, ca[k]);
            }
        }
    }
    r
}

/// A node at x following a footprint (points seated, with weights): the rigid movement that fits them best about
/// their weighted middle (least squares), carried to the node. Where the footprint does not spread (a line, about
/// itself), the turn that way is the mean of the points' own.
fn fit_rows(parts: &[&Tet10], seats: &[(Seat, f64)], x: V) -> [Row; 6] {
    let mut r: [Row; 6] = Default::default();
    let wt: f64 = seats.iter().map(|s| s.1).sum();
    let mut mid = [0.0; 3];
    for (s, w) in seats {
        for d in 0..3 {
            mid[d] += w * s.at[d] / wt;
        }
    }
    let mut a3 = [[0.0; 3]; 3];
    for (s, w) in seats {
        let rr = sub(s.at, mid);
        let r2 = dot(rr, rr);
        for i in 0..3 {
            for j in 0..3 {
                a3[i][j] += w * ((if i == j { r2 } else { 0.0 }) - rr[i] * rr[j]);
            }
        }
    }
    let (val, vec) = eigen3(a3);
    let big = val.iter().cloned().fold(0.0, f64::max);
    let mut turn: [Row; 3] = Default::default();
    for (s, w) in seats {
        let n = shapes(s.l);
        let rr = sub(s.at, mid);
        let c = turn_of(parts, s);
        for q in 0..10 {
            for a in 0..3 {
                let j = 3 * s.el[q] + a as u32;
                let mut e = [0.0; 3];
                e[a] = 1.0;
                // A⁺ (w r × e_a N)
                let b = cross(rr, e);
                let b = [w * n[q] * b[0], w * n[q] * b[1], w * n[q] * b[2]];
                for (i, &lam) in val.iter().enumerate() {
                    let ev = [vec[0][i], vec[1][i], vec[2][i]];
                    let k = if lam > 1e-6 * big { dot(ev, b) / lam } else { dot(ev, c[q][a]) * w / wt };
                    for d in 0..3 {
                        turn[d].add(j, k * ev[d]);
                    }
                }
                // the middle's move
                r[a].add(j, w * n[q] / wt);
            }
        }
    }
    // the node's turn: the fit's; its move: the middle's, carried by the turn
    let arm = sub(x, mid);
    let turn: Vec<Vec<(u32, f64)>> = turn.into_iter().map(|t| t.done()).collect();
    for d in 0..3 {
        for &(j, w) in &turn[d] {
            r[3 + d].add(j, w);
        }
    }
    // (θ × arm)_k = θ_{k+1} arm_{k+2} − θ_{k+2} arm_{k+1}
    for k in 0..3 {
        let (p, q) = ((k + 1) % 3, (k + 2) % 3);
        for &(j, w) in &turn[p] {
            r[k].add(j, w * arm[q]);
        }
        for &(j, w) in &turn[q] {
            r[k].add(j, -w * arm[p]);
        }
    }
    r
}

/// Where each point (3 a point) would rest on the parts, as a member's footprint point does: 5 numbers a point, the
/// part (its place in parts; −1: none), how far it is from where it rests (mm; 0 inside a part), and the outward
/// normal of the face it rests on (0 inside a part). Of faces as near (at an edge), the one whose normal lies most
/// along the point's `way` (3 a point; empty: none). A frame member's side finds where it runs into a part with it,
/// its way along the member, so a member that stops against a face is not taken as running along the face's side.
pub fn probe(parts: &[&Tet10], first: &[usize], h: &[f64], pts: &[f64], ways: &[f64]) -> Vec<f64> {
    let finder = Finder::new(parts, first, h);
    let mut out = Vec::with_capacity(5 * (pts.len() / 3));
    for (i, p) in pts.chunks_exact(3).enumerate() {
        let way = (ways.len() >= 3 * i + 3).then(|| [ways[3 * i], ways[3 * i + 1], ways[3 * i + 2]]);
        match finder.seat([p[0], p[1], p[2]], way, None) {
            Some(s) => {
                out.push(s.part as f64);
                out.push(s.gap);
                out.extend_from_slice(&s.m.unwrap_or([0.0; 3]));
            }
            None => out.extend_from_slice(&[-1.0, 0.0, 0.0, 0.0, 0.0]),
        }
    }
    out
}

/// Thin walls and frame members joined to solids: the walls' model (held and factored with what follows held), the
/// rows of what follows, and the walls' own loads' share.
pub struct Walls {
    pub model: ShellModel,
    /// per wall freedom that follows (6·node + freedom), the solids' unknowns it follows (over all their nodes, 3 a
    /// node) and how much of each
    pub rows: Ties,
    /// per row, whether a member's end follows it (a fit over its footprint), for the smoothing (joined.rs Grip)
    pub member: Vec<bool>,
    /// the walls' freedoms held by their own supports or following the solids
    pub fixed: Vec<bool>,
    /// the walls' movement under their own loads and supports, what follows held still
    w0: Vec<f64>,
    /// per row: the force on it from the walls' own loads, F_t − (K·w0)_t
    c: Vec<f64>,
    /// the wall nodes joined
    pub rests: Vec<Rest>,
    buf: RefCell<Vec<f64>>,
}

impl Walls {
    /// The walls `model` (nodes at `pos`, 3 a node) joined to the solid `parts` (each part's first node over all of
    /// them, and lattice spacing) at the `spots` that rest on them; their own supports `held` (6 a wall node) at
    /// `vals`, loads `f` and `entries` (springs, oblique holds and joins, as ShellModel::hold takes them). Err(the model
    /// back, and a wall freedom nothing holds: 6·node + freedom).
    #[allow(clippy::too_many_arguments)]
    pub fn new(parts: &[&Tet10], first: &[usize], h: &[f64], mut model: ShellModel, pos: &[f64], spots: &[Spot], held: &[bool], vals: &[f64], f: &[f64], entries: &[Entry]) -> Result<Walls, (ShellModel, usize)> {
        let nw = model.nodes;
        assert_eq!(held.len(), 6 * nw);
        let finder = Finder::new(parts, first, h);
        let mut rows: Vec<(u32, Vec<(u32, f64)>)> = Vec::new();
        let mut of_member = vec![false; 6 * nw];
        let mut rests = Vec::new();
        for sp in spots {
            let v = sp.node as usize;
            let x = [pos[3 * v], pos[3 * v + 1], pos[3 * v + 2]];
            // where it rests: a point (its own turn), or a footprint (the rigid movement that fits it best)
            let (seats, point) = match &sp.foot {
                Footing::Wall { a, b, ends } => match footprint(&finder, *a, *b, *ends) {
                    Some(x) => x,
                    None => continue,
                },
                Footing::Member { pts, w } => (pts.iter().zip(w).filter_map(|(&p, &w)| finder.seat(p, None, None).map(|s| (s, w))).collect(), false),
            };
            if seats.is_empty() {
                continue;
            }
            let r = if point || seats.len() == 1 { point_rows(parts, &seats[0].0, x) } else { fit_rows(parts, &seats, x) };
            let s0 = &seats[0].0;
            let gap = seats.iter().map(|s| s.0.gap).fold(0.0, f64::max);
            rests.push(Rest { node: sp.node, part: s0.part as u32, gap, inside: seats.iter().all(|s| s.0.m.is_none()) });
            for (k, row) in r.into_iter().enumerate() {
                let g = 6 * v + k;
                if held[g] {
                    continue;
                }
                of_member[g] = matches!(sp.foot, Footing::Member { .. });
                rows.push((g as u32, row.done()));
            }
        }
        rows.sort_by_key(|r| r.0);
        let mut t = Ties { first: vec![0], ..Default::default() };
        let mut fixed = held.to_vec();
        for (g, r) in rows {
            fixed[g as usize] = true;
            t.dof.push(g);
            for (j, w) in r {
                t.to.push(j);
                t.w.push(w);
            }
            t.first.push(t.to.len() as u32);
        }
        let member = t.dof.iter().map(|&g| of_member[g as usize]).collect();
        if let Err(dof) = model.hold(&fixed, entries) {
            return Err((model, dof));
        }
        // the walls under their own loads with what follows still: their supports' values, the rest solved
        let mut v0 = vec![0.0; 6 * nw];
        for g in 0..6 * nw {
            if held[g] {
                v0[g] = vals[g];
            }
        }
        let mut w0 = model.held_load_all(&v0);
        for g in 0..6 * nw {
            if !fixed[g] {
                w0[g] += f[g];
            }
        }
        model.solve(&mut w0);
        for g in 0..6 * nw {
            if fixed[g] {
                w0[g] = v0[g];
            }
        }
        let k0 = model.internal_all(&w0);
        let c: Vec<f64> = t.dof.iter().map(|&g| f[g as usize] - k0[g as usize]).collect();
        Ok(Walls { model, rows: t, member, fixed, w0, c, rests, buf: RefCell::new(Vec::new()) })
    }

    /// The walls' movement with what follows at y (one number a row), the rest let go, their loads left out.
    fn let_go(&self, y: &[f64]) -> Vec<f64> {
        let nw = 6 * self.model.nodes;
        let mut v = vec![0.0; nw];
        for (i, &g) in self.rows.dof.iter().enumerate() {
            v[g as usize] = y[i];
        }
        let mut w = self.model.held_load_all(&v);
        self.model.solve(&mut w);
        for g in 0..nw {
            if self.fixed[g] {
                w[g] = v[g];
            }
        }
        w
    }

    /// The rows' values for the solids' movement u (3 a node over all their nodes).
    fn follow(&self, u: &[f64]) -> Vec<f64> {
        (0..self.rows.len())
            .map(|i| {
                let (t, w) = self.rows.row(i);
                t.iter().zip(w).map(|(&j, &wj)| wj * u[j as usize]).sum()
            })
            .collect()
    }

    /// y += Tᵀ·S·T·u: the walls' stiffness on the solids' movement u.
    pub fn add(&self, u: &[f64], y: &mut [f64]) {
        if self.rows.is_empty() {
            return;
        }
        let yt = self.follow(u);
        let w = self.let_go(&yt);
        let mut k = self.buf.borrow_mut();
        *k = self.model.internal_all(&w);
        for i in 0..self.rows.len() {
            let s = k[self.rows.dof[i] as usize];
            let (t, wt) = self.rows.row(i);
            for (&j, &wj) in t.iter().zip(wt) {
                y[j as usize] += wj * s;
            }
        }
    }

    /// b += Tᵀ·c: the walls' own loads where they rest on the solids.
    pub fn load(&self, b: &mut [f64]) {
        for i in 0..self.rows.len() {
            let (t, w) = self.rows.row(i);
            for (&j, &wj) in t.iter().zip(w) {
                b[j as usize] += wj * self.c[i];
            }
        }
    }

    /// The walls' stiffness on each of the solids' unknowns (n of them), for the smoothing's diagonal: each row's own
    /// stiffness (the walls' diagonal there, a bound on S's) by the square of its weight on the unknown; the members'
    /// rows left out when `members` is false (the smoothing takes them whole: joined.rs Grip).
    pub fn diagonal(&self, n: usize, members: bool) -> Vec<f64> {
        let mut d = vec![0.0; n];
        for i in 0..self.rows.len() {
            if !members && self.member[i] {
                continue;
            }
            let kd = self.model.diag[self.rows.dof[i] as usize];
            let (t, w) = self.rows.row(i);
            for (&j, &wj) in t.iter().zip(w) {
                d[j as usize] += wj * wj * kd;
            }
        }
        d
    }

    /// S on the given rows (their places in rows): the forces on them for a unit move of each, the other rows held
    /// still and the walls' own freedoms let go; k × k by rows.
    pub fn stiffness(&self, rows: &[usize]) -> Vec<f64> {
        let k = rows.len();
        let mut s = vec![0.0; k * k];
        let mut y = vec![0.0; self.rows.len()];
        for (b, &rb) in rows.iter().enumerate() {
            y[rb] = 1.0;
            let w = self.let_go(&y);
            y[rb] = 0.0;
            let f = self.model.internal_all(&w);
            for (a, &ra) in rows.iter().enumerate() {
                s[a * k + b] = f[self.rows.dof[ra] as usize];
            }
        }
        for a in 0..k {
            for b in 0..a {
                let m = 0.5 * (s[a * k + b] + s[b * k + a]);
                s[a * k + b] = m;
                s[b * k + a] = m;
            }
        }
        s
    }

    /// The walls' movement (6 a wall node) for the solids' movement u.
    pub fn moves(&self, u: &[f64]) -> Vec<f64> {
        let yt = self.follow(u);
        let mut w = self.let_go(&yt);
        for (a, b) in w.iter_mut().zip(&self.w0) {
            *a += b;
        }
        w
    }
}
