//! Radiation between surfaces (step 5.8 of Kerf v2): gray, diffuse faces that see one another trade heat through view
//! factors traced through the parts.
//!
//! The radiating boundary faces are gathered into patches: pieces of one part's surface, joined edge to edge, near
//! flat (their normals in one of 54 cones) and in one cell of a lattice. From each patch rays leave from points spread
//! evenly over its area in directions spread as the cosine law has them (a Kronecker sequence: an even spread, not a
//! random one, shifted for each patch), and the first of the parts' faces each meets (a bounding volume hierarchy over
//! them) says where that share of the patch's radiation goes: another patch, or the surroundings where it meets
//! nothing (or a face that does not radiate: lying on another part, or held against what holds it).
//!
//! A_i·F_ij counted from patch i and A_j·F_ji from patch j, the same exchange area, are averaged, then moved by least
//! squares (each in proportion to itself) so that each patch's view adds up to its area again: reciprocal and whole,
//! so the radiation all the faces lose is what reaches the surroundings, and a cavity that sees nothing outside loses
//! nothing to it.
//!
//! What reaches each patch, G, and what leaves it, J = ε·E + ρ·G (ρ = 1 − ε, E = σT⁴ over the patch), from A·G =
//! X·J + x₀·E₀ (X the exchange areas, x₀ each patch's with the surroundings, at E₀): with G = ρ^(−½)·z,
//! (A − ρ^½·X·ρ^½)·z = ρ^½·(X·ε·E + x₀·E₀), symmetric and positive definite, by conjugate gradients; J = ε·E + ρ^½·z
//! (black patches too), then G = (X·J + x₀·E₀)/A. Each face of a patch takes in its G. The heat solve (heat.rs)
//! works it out again from the temperatures before each Newton pass, and the pass's tangent carries what a patch's
//! warming sends the others (K = ε·Σₖ X·(ρ·A⁻¹·X)ᵏ·ε on the patches' mean temperatures: `tangent`), so the passes
//! come down as fast as where no face sees another.

use std::sync::Mutex;

use super::fx::FxMap;
use super::par;
use super::tet10::Tet10;
use crate::pool::Out;

const NONE: u32 = u32::MAX;
/// A radiating face's normal falls in one of six cube faces' 3 × 3 cones.
const CONES: usize = 3;
/// The rays from a patch: in proportion to its area, but at least and at most these.
const FEWEST: usize = 64;
const MOST: usize = 1 << 14;
/// The Kronecker sequence's steps in four dimensions: powers of 1/g, g the root above 1 of x⁵ = x + 1.
const STEPS: [f64; 4] = [0.856_674_883_854_502_9, 0.733_891_856_627_125_9, 0.628_706_721_037_808_6, 0.538_597_257_223_610_1];
/// Faces in a leaf of the hierarchy, and the bins its splits are chosen among.
const LEAF: usize = 4;
const BINS: usize = 16;
/// How far past a triangle's edges a ray still hits it (a share of its determinant: no ray slips between two faces).
const EDGE: f64 = 1e-9;

#[inline]
fn sub(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}
#[inline]
fn dot(a: [f64; 3], b: [f64; 3]) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}
#[inline]
fn cross(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
}

/// A number in [0, 1) from k (splitmix64): each patch's shift of the sequence.
fn scramble(k: u64) -> f64 {
    let mut z = k.wrapping_add(0x9E37_79B9_7F4A_7C15);
    z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    z ^= z >> 31;
    (z >> 11) as f64 / (1u64 << 53) as f64
}

/// A unit normal's cone: the cube face it points through, then where across that face, 3 × 3.
fn cone(n: [f64; 3]) -> u32 {
    let a = n.map(f64::abs);
    let (face, u, v, m) = if a[0] >= a[1] && a[0] >= a[2] {
        (if n[0] > 0.0 { 0 } else { 1 }, n[1], n[2], a[0])
    } else if a[1] >= a[2] {
        (if n[1] > 0.0 { 2 } else { 3 }, n[0], n[2], a[1])
    } else {
        (if n[2] > 0.0 { 4 } else { 5 }, n[0], n[1], a[2])
    };
    let q = |x: f64| (((x / m + 1.0) * 0.5 * CONES as f64) as usize).min(CONES - 1);
    (face * CONES * CONES + q(u) * CONES + q(v)) as u32
}

/// A node of the hierarchy: its box, and its faces' triangles (tris[first..first + count]) or, with none, its two
/// children (nodes first and first + 1).
#[derive(Clone, Copy, Default)]
struct Node {
    lo: [f64; 3],
    hi: [f64; 3],
    first: u32,
    count: u32,
}

/// A face's corner triangle where a ray meets it: its first corner, its two edges from it, and the face.
#[derive(Clone, Copy)]
struct Tri {
    v0: [f64; 3],
    e1: [f64; 3],
    e2: [f64; 3],
    f: u32,
}

/// A bounding volume hierarchy over the boundary faces' corner triangles (split by the surface area heuristic), the
/// triangles kept in its leaves' order.
struct Bvh {
    nodes: Vec<Node>,
    tris: Vec<Tri>,
    /// per face: its first corner and its two edges from it
    v0: Vec<[f64; 3]>,
    e1: Vec<[f64; 3]>,
    e2: Vec<[f64; 3]>,
}

impl Bvh {
    fn new(t: &Tet10) -> Bvh {
        let nf = t.faces.len();
        let v0: Vec<[f64; 3]> = t.faces.iter().map(|f| t.x[f[0] as usize]).collect();
        let e1: Vec<[f64; 3]> = t.faces.iter().map(|f| sub(t.x[f[1] as usize], t.x[f[0] as usize])).collect();
        let e2: Vec<[f64; 3]> = t.faces.iter().map(|f| sub(t.x[f[2] as usize], t.x[f[0] as usize])).collect();
        let (mut blo, mut bhi, mut mid) = (vec![[0.0; 3]; nf], vec![[0.0; 3]; nf], vec![[0.0; 3]; nf]);
        for f in 0..nf {
            let p = [0, 1, 2].map(|c| t.x[t.faces[f][c] as usize]);
            for d in 0..3 {
                blo[f][d] = p[0][d].min(p[1][d]).min(p[2][d]);
                bhi[f][d] = p[0][d].max(p[1][d]).max(p[2][d]);
                mid[f][d] = (p[0][d] + p[1][d] + p[2][d]) / 3.0;
            }
        }
        let mut order: Vec<u32> = (0..nf as u32).collect();
        let mut nodes = vec![Node::default()];
        let mut stack = vec![(0usize, 0usize, nf)];
        let half = |lo: [f64; 3], hi: [f64; 3]| {
            let d = sub(hi, lo);
            d[0] * d[1] + d[1] * d[2] + d[2] * d[0]
        };
        while let Some((ni, s, e)) = stack.pop() {
            let (mut lo, mut hi) = ([f64::INFINITY; 3], [f64::NEG_INFINITY; 3]);
            let (mut clo, mut chi) = ([f64::INFINITY; 3], [f64::NEG_INFINITY; 3]);
            for &f in &order[s..e] {
                let f = f as usize;
                for d in 0..3 {
                    lo[d] = lo[d].min(blo[f][d]);
                    hi[d] = hi[d].max(bhi[f][d]);
                    clo[d] = clo[d].min(mid[f][d]);
                    chi[d] = chi[d].max(mid[f][d]);
                }
            }
            nodes[ni].lo = lo;
            nodes[ni].hi = hi;
            if e - s <= LEAF {
                nodes[ni].first = s as u32;
                nodes[ni].count = (e - s) as u32;
                continue;
            }
            let ext = sub(chi, clo);
            let ax = if ext[0] >= ext[1] && ext[0] >= ext[2] { 0 } else if ext[1] >= ext[2] { 1 } else { 2 };
            let mut split = s + (e - s) / 2;
            if ext[ax] > 0.0 {
                // the bins' faces and boxes, then the cut between bins that costs least (area × faces either side)
                let bin = |f: usize| (((mid[f][ax] - clo[ax]) / ext[ax] * BINS as f64) as usize).min(BINS - 1);
                let mut cnt = [0usize; BINS];
                let mut bl = [[f64::INFINITY; 3]; BINS];
                let mut bh = [[f64::NEG_INFINITY; 3]; BINS];
                for &f in &order[s..e] {
                    let f = f as usize;
                    let b = bin(f);
                    cnt[b] += 1;
                    for d in 0..3 {
                        bl[b][d] = bl[b][d].min(blo[f][d]);
                        bh[b][d] = bh[b][d].max(bhi[f][d]);
                    }
                }
                let mut right = [0.0; BINS];
                let (mut rl, mut rh, mut rn) = ([f64::INFINITY; 3], [f64::NEG_INFINITY; 3], 0usize);
                for b in (1..BINS).rev() {
                    rn += cnt[b];
                    for d in 0..3 {
                        rl[d] = rl[d].min(bl[b][d]);
                        rh[d] = rh[d].max(bh[b][d]);
                    }
                    right[b] = if rn > 0 { half(rl, rh) * rn as f64 } else { 0.0 };
                }
                let (mut ll, mut lh, mut ln) = ([f64::INFINITY; 3], [f64::NEG_INFINITY; 3], 0usize);
                let (mut best, mut cut) = (f64::INFINITY, 0);
                for b in 0..BINS - 1 {
                    ln += cnt[b];
                    for d in 0..3 {
                        ll[d] = ll[d].min(bl[b][d]);
                        lh[d] = lh[d].max(bh[b][d]);
                    }
                    if ln == 0 || ln == e - s {
                        continue;
                    }
                    let c = half(ll, lh) * ln as f64 + right[b + 1];
                    if c < best {
                        best = c;
                        cut = b + 1;
                    }
                }
                if best.is_finite() {
                    // (in place: those in the bins below the cut first)
                    let (mut i, mut j) = (s, e);
                    while i < j {
                        if bin(order[i] as usize) < cut {
                            i += 1;
                        } else {
                            j -= 1;
                            order.swap(i, j);
                        }
                    }
                    split = i;
                }
            }
            if split == s || split == e {
                split = s + (e - s) / 2;
                order[s..e].select_nth_unstable_by(split - s, |&a, &b| mid[a as usize][ax].total_cmp(&mid[b as usize][ax]).then(a.cmp(&b)));
            }
            let l = nodes.len();
            nodes.push(Node::default());
            nodes.push(Node::default());
            nodes[ni].first = l as u32;
            nodes[ni].count = 0;
            stack.push((l + 1, split, e));
            stack.push((l, s, split));
        }
        let tris = order.iter().map(|&f| Tri { v0: v0[f as usize], e1: e1[f as usize], e2: e2[f as usize], f }).collect();
        Bvh { nodes, tris, v0, e1, e2 }
    }

    /// Where a ray from o along d (1/d: inv) enters node n's box, if before `far`.
    #[inline]
    fn enter(&self, n: usize, o: [f64; 3], inv: [f64; 3], far: f64) -> Option<f64> {
        let nd = &self.nodes[n];
        let (mut t0, mut t1) = (0.0f64, far);
        for a in 0..3 {
            let (mut ta, mut tb) = ((nd.lo[a] - o[a]) * inv[a], (nd.hi[a] - o[a]) * inv[a]);
            if ta > tb {
                std::mem::swap(&mut ta, &mut tb);
            }
            // (NaN, a ray along a box's side from on it: max and min keep the other)
            t0 = t0.max(ta);
            t1 = t1.min(tb);
            if t0 > t1 {
                return None;
            }
        }
        Some(t0)
    }

    /// How far along d a ray from o meets a face's triangle from outside (its corners counter-clockwise seen from
    /// there).
    #[inline]
    fn meet(tr: &Tri, o: [f64; 3], d: [f64; 3]) -> Option<f64> {
        let (e1, e2) = (tr.e1, tr.e2);
        let p = cross(d, e2);
        let det = dot(e1, p);
        // from behind (out of the solid) or along it: nothing
        if det <= 0.0 {
            return None;
        }
        let s = sub(o, tr.v0);
        let u = dot(s, p);
        if u < -EDGE * det || u > det * (1.0 + EDGE) {
            return None;
        }
        let q = cross(s, e1);
        let v = dot(d, q);
        if v < -EDGE * det || u + v > det * (1.0 + EDGE) {
            return None;
        }
        let t = dot(e2, q) / det;
        (t > 0.0).then_some(t)
    }

    /// The first face (but `skip`) a ray from o along d meets from outside (NONE: none), the stack room to use.
    fn first(&self, o: [f64; 3], d: [f64; 3], skip: u32, stack: &mut Vec<(u32, f64)>) -> u32 {
        let inv = d.map(|x| 1.0 / x);
        let (mut best, mut hit) = (f64::INFINITY, NONE);
        stack.clear();
        if let Some(t0) = self.enter(0, o, inv, best) {
            stack.push((0, t0));
        }
        while let Some((n, t0)) = stack.pop() {
            if t0 > best {
                continue;
            }
            let nd = self.nodes[n as usize];
            if nd.count > 0 {
                for tr in &self.tris[nd.first as usize..(nd.first + nd.count) as usize] {
                    if tr.f == skip {
                        continue;
                    }
                    if let Some(t) = Bvh::meet(tr, o, d) {
                        if t < best {
                            best = t;
                            hit = tr.f;
                        }
                    }
                }
                continue;
            }
            let (a, b) = (nd.first as usize, nd.first as usize + 1);
            match (self.enter(a, o, inv, best), self.enter(b, o, inv, best)) {
                (Some(ta), Some(tb)) => {
                    // the nearer on top
                    if ta <= tb {
                        stack.push((b as u32, tb));
                        stack.push((a as u32, ta));
                    } else {
                        stack.push((a as u32, ta));
                        stack.push((b as u32, tb));
                    }
                }
                (Some(ta), None) => stack.push((a as u32, ta)),
                (None, Some(tb)) => stack.push((b as u32, tb)),
                (None, None) => {}
            }
        }
        hit
    }
}

/// The radiating faces' patches and the radiation they trade: what heat.rs needs to work out what reaches each face.
pub struct Enclosure {
    /// per boundary face: its patch (NONE: not radiating)
    pub patch: Vec<u32>,
    /// per patch: its faces (plist[pfirst[i]..pfirst[i + 1]], with their areas in farea), area, mm², and ρ = 1 − ε
    pfirst: Vec<u32>,
    plist: Vec<u32>,
    farea: Vec<f64>,
    area: Vec<f64>,
    eps: Vec<f64>,
    /// the exchange areas A_i·F_ij between patches, mm², symmetric (row i: xto/xval[xfirst[i]..xfirst[i + 1]], its own
    /// included where it sees itself), and each patch's with the surroundings
    xfirst: Vec<u32>,
    xto: Vec<u32>,
    xval: Vec<f64>,
    x0: Vec<f64>,
    /// the last solve's answer (z): the next one's first guess
    last: Mutex<Vec<f64>>,
    /// the reflections the exchange's tangent follows (tangent)
    bounces: usize,
    /// rays traced
    pub rays: usize,
}

impl Enclosure {
    /// The patches of the faces with an emissivity (eps, per boundary face; area, each one's, mm²), about `want` of
    /// them, and their view factors from about `rays` rays in all. None where no face radiates, or none sees another.
    pub fn new(t: &Tet10, area: &[f64], eps: &[f64], want: usize, rays: usize) -> Option<Enclosure> {
        let nf = t.faces.len();
        let on: Vec<bool> = eps.iter().map(|&e| e > 0.0).collect();
        let total: f64 = (0..nf).filter(|&f| on[f]).map(|f| area[f]).sum();
        if !(total > 0.0) {
            return None;
        }
        let nb = neighbours(t);
        if convex(t, &nb) {
            return None;
        }
        let (patch, np) = patches(t, &nb, eps, &on, total, want.max(1));
        // per patch, its faces in order, their areas, and its area and emissivity
        let mut pfirst = vec![0u32; np + 1];
        for &p in &patch {
            if p != NONE {
                pfirst[p as usize + 1] += 1;
            }
        }
        for i in 0..np {
            pfirst[i + 1] += pfirst[i];
        }
        let mut at = pfirst[..np].to_vec();
        let mut plist = vec![0u32; pfirst[np] as usize];
        for (f, &p) in patch.iter().enumerate() {
            if p != NONE {
                plist[at[p as usize] as usize] = f as u32;
                at[p as usize] += 1;
            }
        }
        let farea: Vec<f64> = plist.iter().map(|&f| area[f as usize]).collect();
        let parea: Vec<f64> = (0..np).map(|i| farea[pfirst[i] as usize..pfirst[i + 1] as usize].iter().sum()).collect();
        let peps: Vec<f64> = (0..np).map(|i| eps[plist[pfirst[i] as usize] as usize].min(1.0)).collect();

        // the rays from each patch, and what they meet
        let bvh = Bvh::new(t);
        let (mut lo, mut hi) = ([f64::INFINITY; 3], [f64::NEG_INFINITY; 3]);
        for p in &t.x {
            for d in 0..3 {
                lo[d] = lo[d].min(p[d]);
                hi[d] = hi[d].max(p[d]);
            }
        }
        let lift = 1e-9 * dot(sub(hi, lo), sub(hi, lo)).sqrt();
        let count: Vec<usize> = parea.iter().map(|&a| ((rays as f64 * a / total).round() as usize).clamp(FEWEST, MOST)).collect();
        let mut rows: Vec<(Vec<(u32, u32)>, u32, u32)> = vec![(Vec::new(), 0, 0); np];
        {
            let ro = Out(rows.as_mut_ptr());
            let (bvh, patch, pfirst, plist, farea, count) = (&bvh, &patch, &pfirst, &plist, &farea, &count);
            par::in_turn(par::pieces(), np, &|i| {
                let row = trace(bvh, patch, &plist[pfirst[i] as usize..pfirst[i + 1] as usize], &farea[pfirst[i] as usize..pfirst[i + 1] as usize], count[i], i, lift);
                // SAFETY: patch i's own row
                unsafe { *ro.at().add(i) = row };
            });
        }
        let traced: usize = rows.iter().map(|r| r.2 as usize).sum();

        // the exchange areas, counted from both ends: (n_ij + n_ji)/(ρ_i + ρ_j), ρ a patch's rays over its area (each
        // end's count weighed by how many rays it sent)
        let density: Vec<f64> = (0..np).map(|i| rows[i].2 as f64 / parea[i]).collect();
        let mut trip: Vec<(u32, u32, u32)> = Vec::new();
        let mut x0 = vec![0.0; np];
        for (i, (row, esc, n)) in rows.iter().enumerate() {
            for &(j, c) in row {
                trip.push((i as u32, j, c));
                trip.push((j, i as u32, c));
            }
            x0[i] = parea[i] * *esc as f64 / *n as f64;
        }
        drop(rows);
        if trip.is_empty() {
            return None;
        }
        trip.sort_unstable_by_key(|&(i, j, _)| ((i as u64) << 32) | j as u64);
        let mut xfirst = vec![0u32; np + 1];
        let (mut xto, mut xval): (Vec<u32>, Vec<f64>) = (Vec::with_capacity(trip.len() / 2), Vec::with_capacity(trip.len() / 2));
        let mut last = (NONE, NONE);
        for &(i, j, c) in &trip {
            if (i, j) == last {
                *xval.last_mut().expect("an entry") += c as f64;
            } else {
                xfirst[i as usize + 1] += 1;
                xto.push(j);
                xval.push(c as f64);
                last = (i, j);
            }
        }
        drop(trip);
        for i in 0..np {
            xfirst[i + 1] += xfirst[i];
            for k in xfirst[i] as usize..xfirst[i + 1] as usize {
                xval[k] /= density[i] + density[xto[k] as usize];
            }
        }
        whole(&xfirst, &xto, &mut xval, &mut x0, &parea);
        // the share of a patch's radiation that comes back to the parts after a reflection, at most: the tangent
        // follows reflections until that share left is under a thousandth (or twelve)
        let back = (0..np).map(|i| (1.0 - peps[i]) * (1.0 - x0[i] / parea[i])).fold(0.0f64, f64::max);
        let bounces = if back <= 1e-3 { 0 } else { ((1e-3f64.ln() / back.ln()).ceil() as usize).min(12) };
        Some(Enclosure { patch, pfirst, plist, farea, area: parea, eps: peps, xfirst, xto, xval, x0, last: Mutex::new(vec![0.0; np]), bounces, rays: traced })
    }

    /// How many patches.
    pub fn patches(&self) -> usize {
        self.area.len()
    }

    /// The share of the radiating faces' view that falls on other faces of the parts (none: none sees another).
    pub fn shared(&self) -> f64 {
        let seen: f64 = self.xval.iter().sum();
        seen / self.area.iter().sum::<f64>()
    }

    /// What reaches each face of a patch, W/mm² (into g; the other faces' left as they are), from each face's emissive
    /// power (σT⁴ over it, W/mm²) and the surroundings' (e0).
    pub fn irradiation(&self, e_face: &[f64], e0: f64, g: &mut [f64]) {
        let gp = self.reach(e_face, e0);
        self.spread(&gp, g);
    }

    /// What reaches each patch, W/mm², from each face's emissive power (σT⁴ over it, W/mm²) and the surroundings' (e0).
    pub fn reach(&self, e_face: &[f64], e0: f64) -> Vec<f64> {
        let np = self.area.len();
        let e: Vec<f64> = (0..np)
            .map(|i| {
                let (s, f) = (self.pfirst[i] as usize, self.pfirst[i + 1] as usize);
                self.plist[s..f].iter().zip(&self.farea[s..f]).map(|(&fc, &a)| a * e_face[fc as usize]).sum::<f64>() / self.area[i]
            })
            .collect();
        self.reaching(&e, e0)
    }

    /// A number a face (one where not in a patch) averaged over each patch by area.
    pub fn mean(&self, per_face: &[f64]) -> Vec<f64> {
        (0..self.area.len())
            .map(|i| {
                let (s, f) = (self.pfirst[i] as usize, self.pfirst[i + 1] as usize);
                self.plist[s..f].iter().zip(&self.farea[s..f]).map(|(&fc, &a)| a * per_face[fc as usize]).sum::<f64>() / self.area[i]
            })
            .collect()
    }

    /// The exchange's share of Newton's tangent on the temperatures x (every node's), taken from y: what the faces take
    /// in moves with what the others send, d(A·G)/dE = K = ε·Σₖ X·(ρ·A⁻¹·X)ᵏ·ε over the reflections (each term
    /// symmetric; the reflections past `bounces` left to the next pass), on each patch's mean temperature change
    /// ∫x dA / A_i, its emission's tangent 4σT³ (tau, a patch's mean) taken half each side (√τ_i·K_ij·√τ_j, symmetric,
    /// as the conjugate gradients need; exact where the patches' tangents are alike, and only Newton's pace depends on
    /// it). Over a quadratic face ∫x dA is a third of its area at each middle.
    pub fn tangent(&self, t: &Tet10, tau: &[f64], x: &[f64], y: &mut [f64]) {
        let np = self.area.len();
        let middles = |i: usize, f: &mut dyn FnMut(&[u32; 6], f64)| {
            for k in self.pfirst[i] as usize..self.pfirst[i + 1] as usize {
                f(&t.faces[self.plist[k] as usize], self.farea[k] / 3.0);
            }
        };
        let mut v = vec![0.0; np];
        for i in 0..np {
            let mut s = 0.0;
            middles(i, &mut |q, a| s += a * (x[q[3] as usize] + x[q[4] as usize] + x[q[5] as usize]));
            v[i] = self.eps[i] * tau[i].sqrt() * s / self.area[i];
        }
        let (mut w, mut xv) = (vec![0.0; np], vec![0.0; np]);
        for k in 0..=self.bounces {
            self.exchange(&v, &mut xv);
            for i in 0..np {
                w[i] += xv[i];
                v[i] = (1.0 - self.eps[i]) * xv[i] / self.area[i];
            }
            if k == self.bounces {
                break;
            }
        }
        for i in 0..np {
            let c = self.eps[i] * tau[i].sqrt() * w[i] / self.area[i];
            middles(i, &mut |q, a| {
                for &m in &q[3..6] {
                    y[m as usize] -= a * c;
                }
            });
        }
    }

    /// What reaches each patch (gp, W/mm²) given to each of its faces (into g).
    pub fn spread(&self, gp: &[f64], g: &mut [f64]) {
        for (i, &v) in gp.iter().enumerate() {
            for &f in &self.plist[self.pfirst[i] as usize..self.pfirst[i + 1] as usize] {
                g[f as usize] = v;
            }
        }
    }

    /// X·v, the exchange areas on v (one number a patch): rows in blocks on the threads where there are many.
    fn exchange(&self, v: &[f64], y: &mut [f64]) {
        let np = y.len();
        let yo = Out(y.as_mut_ptr());
        let rows = |a: usize, b: usize| {
            for i in a..b {
                let (s, f) = (self.xfirst[i] as usize, self.xfirst[i + 1] as usize);
                let r: f64 = self.xto[s..f].iter().zip(&self.xval[s..f]).map(|(&j, &w)| w * v[j as usize]).sum();
                // SAFETY: row i's own
                unsafe { *yo.at().add(i) = r };
            }
        };
        if par::pieces() <= 1 || self.xval.len() < 1 << 15 {
            return rows(0, np);
        }
        const ROWS: usize = 16;
        par::in_turn(par::pieces(), np.div_ceil(ROWS), &|k| rows(k * ROWS, ((k + 1) * ROWS).min(np)));
    }

    /// What reaches each patch, W/mm², from the patches' emissive powers e and the surroundings' e0.
    fn reaching(&self, e: &[f64], e0: f64) -> Vec<f64> {
        let np = self.area.len();
        let rs: Vec<f64> = self.eps.iter().map(|&x| (1.0 - x).max(0.0).sqrt()).collect();
        // (A − ρ^½·X·ρ^½)·z = ρ^½·(X·ε·E + x₀·E₀)
        let ee: Vec<f64> = (0..np).map(|i| self.eps[i] * e[i]).collect();
        let mut b = vec![0.0; np];
        self.exchange(&ee, &mut b);
        for i in 0..np {
            b[i] = rs[i] * (b[i] + self.x0[i] * e0);
        }
        let diag: Vec<f64> = (0..np)
            .map(|i| {
                let (s, f) = (self.xfirst[i] as usize, self.xfirst[i + 1] as usize);
                let own: f64 = self.xto[s..f].iter().zip(&self.xval[s..f]).filter(|(&j, _)| j as usize == i).map(|(_, &w)| w).sum();
                self.area[i] - rs[i] * rs[i] * own
            })
            .collect();
        let apply = |z: &[f64], y: &mut [f64], tmp: &mut [f64]| {
            for i in 0..np {
                tmp[i] = rs[i] * z[i];
            }
            self.exchange(tmp, y);
            for i in 0..np {
                y[i] = self.area[i] * z[i] - rs[i] * y[i];
            }
        };
        let mut z = self.last.lock().unwrap_or_else(|p| p.into_inner()).clone();
        z.resize(np, 0.0);
        let (mut r, mut y, mut tmp) = (vec![0.0; np], vec![0.0; np], vec![0.0; np]);
        apply(&z, &mut y, &mut tmp);
        for i in 0..np {
            r[i] = b[i] - y[i];
        }
        let bn: f64 = b.iter().map(|v| v * v).sum::<f64>().sqrt();
        let mut s: Vec<f64> = (0..np).map(|i| r[i] / diag[i]).collect();
        let mut p = s.clone();
        let mut rz: f64 = (0..np).map(|i| r[i] * s[i]).sum();
        for _ in 0..500 {
            let rn: f64 = r.iter().map(|v| v * v).sum::<f64>().sqrt();
            if rn <= 1e-13 * bn || rn == 0.0 {
                break;
            }
            apply(&p, &mut y, &mut tmp);
            let py: f64 = (0..np).map(|i| p[i] * y[i]).sum();
            if !(py > 0.0) {
                break;
            }
            let a = rz / py;
            for i in 0..np {
                z[i] += a * p[i];
                r[i] -= a * y[i];
            }
            for i in 0..np {
                s[i] = r[i] / diag[i];
            }
            let rz2: f64 = (0..np).map(|i| r[i] * s[i]).sum();
            let beta = rz2 / rz;
            rz = rz2;
            for i in 0..np {
                p[i] = s[i] + beta * p[i];
            }
        }
        // J = ε·E + ρ^½·z, then G = (X·J + x₀·E₀)/A
        let j: Vec<f64> = (0..np).map(|i| ee[i] + rs[i] * z[i]).collect();
        *self.last.lock().unwrap_or_else(|p| p.into_inner()) = z;
        let mut g = vec![0.0; np];
        self.exchange(&j, &mut g);
        for i in 0..np {
            g[i] = (g[i] + self.x0[i] * e0) / self.area[i];
        }
        g
    }
}

/// The radiating faces (on) in patches, about `want` of them over their area `total`: per face its patch (NONE: not
/// radiating), and how many. A patch: faces joined edge to edge in one cell of a lattice (as fine as `want` asks, made
/// coarser while there are many more), their normals in one cone, with one emissivity; numbered by their first faces.
fn patches(t: &Tet10, nb: &[[u32; 3]], eps: &[f64], on: &[bool], total: f64, want: usize) -> (Vec<u32>, usize) {
    let nf = t.faces.len();
    let mut lo = [f64::INFINITY; 3];
    let mut mid = vec![[0.0; 3]; nf];
    let mut key = vec![0u32; nf];
    for f in 0..nf {
        let p = [0, 1, 2].map(|c| t.x[t.faces[f][c] as usize]);
        for d in 0..3 {
            mid[f][d] = (p[0][d] + p[1][d] + p[2][d]) / 3.0;
            lo[d] = lo[d].min(mid[f][d]);
        }
        let n = cross(sub(p[1], p[0]), sub(p[2], p[0]));
        let l = dot(n, n).sqrt();
        key[f] = if l > 0.0 { cone(n.map(|x| x / l)) } else { 0 };
    }
    let mut s = (total / want as f64).sqrt();
    let mut root: Vec<u32> = vec![0; nf];
    let mut patch = vec![NONE; nf];
    for _ in 0..12 {
        let cell = |f: usize| [0, 1, 2].map(|d| ((mid[f][d] - lo[d]) / s).floor() as i64);
        let cells: Vec<[i64; 3]> = (0..nf).map(cell).collect();
        // joined across the edges between faces of one cell, cone and emissivity (a forest, each tree's root its
        // smallest face)
        for (f, r) in root.iter_mut().enumerate() {
            *r = f as u32;
        }
        for f in 0..nf {
            if !on[f] {
                continue;
            }
            for &g in &nb[f] {
                if g == NONE || !on[g as usize] {
                    continue;
                }
                let g = g as usize;
                if key[g] != key[f] || cells[g] != cells[f] || eps[g] != eps[f] {
                    continue;
                }
                let (a, b) = (find(&mut root, f as u32), find(&mut root, g as u32));
                if a != b {
                    root[a.max(b) as usize] = a.min(b);
                }
            }
        }
        let mut np = 0u32;
        for f in 0..nf {
            if !on[f] {
                patch[f] = NONE;
                continue;
            }
            let r = find(&mut root, f as u32) as usize;
            if r == f {
                patch[f] = np;
                np += 1;
            } else {
                patch[f] = patch[r];
            }
        }
        if (np as usize) <= want + want / 4 {
            return (patch, np as usize);
        }
        s *= 1.25;
    }
    let np = patch.iter().filter(|&&p| p != NONE).map(|&p| p as usize + 1).max().unwrap_or(0);
    (patch, np)
}

/// Each boundary face's neighbours across its edges (ab, bc, ca; NONE: none).
fn neighbours(t: &Tet10) -> Vec<[u32; 3]> {
    let nf = t.faces.len();
    let mut nb = vec![[NONE; 3]; nf];
    let mut open: FxMap<(u32, u32), (u32, u8)> = FxMap::default();
    for f in 0..nf {
        for e in 0..3 {
            let (a, b) = (t.faces[f][e], t.faces[f][(e + 1) % 3]);
            let k = (a.min(b), a.max(b));
            match open.remove(&k) {
                Some((g, q)) => {
                    nb[f][e] = g;
                    nb[g as usize][q as usize] = f as u32;
                }
                None => {
                    open.insert(k, (f as u32, e as u8));
                }
            }
        }
    }
    nb
}

/// Whether the boundary is one closed surface bent outward at every edge (to within a hundredth of a face's size:
/// faces laid on a round face are not all bent outward), so that none of its faces sees another.
fn convex(t: &Tet10, nb: &[[u32; 3]]) -> bool {
    let nf = t.faces.len();
    let mut seen = vec![false; nf];
    let mut stack = vec![0u32];
    seen[0] = nf > 0;
    let mut reached = usize::from(nf > 0);
    while let Some(f) = stack.pop() {
        let f = f as usize;
        let fc = &t.faces[f];
        let (a, b, c) = (t.x[fc[0] as usize], t.x[fc[1] as usize], t.x[fc[2] as usize]);
        let n = cross(sub(b, a), sub(c, a));
        let l = dot(n, n).sqrt();
        for (e, &g) in nb[f].iter().enumerate() {
            if g == NONE {
                return false;
            }
            // the neighbour's corner off the shared edge: on or behind this face's plane
            let gc = &t.faces[g as usize];
            let (p, q) = (fc[e], fc[(e + 1) % 3]);
            let off = gc[..3].iter().copied().find(|&v| v != p && v != q).expect("a triangle's third corner");
            if dot(n, sub(t.x[off as usize], a)) > 0.01 * l {
                return false;
            }
            if !seen[g as usize] {
                seen[g as usize] = true;
                reached += 1;
                stack.push(g);
            }
        }
    }
    reached == nf
}

/// The root of face f's tree (each face on the way pointed on to its grandparent).
fn find(root: &mut [u32], mut f: u32) -> u32 {
    while root[f as usize] != f {
        let up = root[root[f as usize] as usize];
        root[f as usize] = up;
        f = up;
    }
    f
}

/// Patch i's rays (n of them, from its faces with their areas; FEWEST where those first all meet nothing that
/// radiates) and where they went: the patches met, with how many rays, in order; how many met nothing that radiates;
/// and how many were sent.
fn trace(bvh: &Bvh, patch: &[u32], faces: &[u32], fa: &[f64], n: usize, i: usize, lift: f64) -> (Vec<(u32, u32)>, u32, u32) {
    let total: f64 = fa.iter().sum();
    let mut cdf = Vec::with_capacity(fa.len());
    let mut acc = 0.0;
    for &a in fa {
        acc += a / total;
        cdf.push(acc);
    }
    if let Some(l) = cdf.last_mut() {
        *l = 1.0;
    }
    // per face: its corner, edges and unit normal, and a frame across it
    let frames: Vec<([f64; 3], [f64; 3], [f64; 3], [f64; 3], [f64; 3], [f64; 3])> = faces
        .iter()
        .map(|&f| {
            let f = f as usize;
            let (v0, e1, e2) = (bvh.v0[f], bvh.e1[f], bvh.e2[f]);
            let c = cross(e1, e2);
            let l = dot(c, c).sqrt().max(1e-300);
            let nz = c.map(|x| x / l);
            // (Duff et al.'s frame about a unit normal)
            let sg = 1f64.copysign(nz[2]);
            let a = -1.0 / (sg + nz[2]);
            let b = nz[0] * nz[1] * a;
            let t1 = [1.0 + sg * nz[0] * nz[0] * a, sg * b, -sg * nz[0]];
            let t2 = [b, sg + nz[1] * nz[1] * a, -nz[1]];
            (v0, e1, e2, nz, t1, t2)
        })
        .collect();
    let mut x: [f64; 4] = std::array::from_fn(|d| scramble(4 * i as u64 + d as u64));
    let mut met: Vec<u32> = Vec::with_capacity(n);
    let mut esc = 0u32;
    let mut stack = Vec::with_capacity(64);
    let mut sent = 0;
    while sent < n {
        if sent == FEWEST && met.is_empty() {
            break;
        }
        sent += 1;
        for d in 0..4 {
            x[d] += STEPS[d];
            if x[d] >= 1.0 {
                x[d] -= 1.0;
            }
        }
        // the face by the first number through the areas, that number then spread over the face's share
        let k = cdf.partition_point(|&c| c <= x[0]).min(cdf.len() - 1);
        let below = if k == 0 { 0.0 } else { cdf[k - 1] };
        let mut a = ((x[0] - below) / (cdf[k] - below).max(1e-300)).clamp(0.0, 1.0);
        let mut b = x[1];
        if a + b > 1.0 {
            a = 1.0 - a;
            b = 1.0 - b;
        }
        let (v0, e1, e2, nz, t1, t2) = frames[k];
        let o = [0, 1, 2].map(|q| v0[q] + a * e1[q] + b * e2[q] + lift * nz[q]);
        // cosine-weighted: sin θ = √u
        let r = x[2].sqrt();
        let (sn, cs) = (2.0 * std::f64::consts::PI * x[3]).sin_cos();
        let up = (1.0 - x[2]).max(0.0).sqrt();
        let dir = [0, 1, 2].map(|q| r * cs * t1[q] + r * sn * t2[q] + up * nz[q]);
        let hit = bvh.first(o, dir, faces[k], &mut stack);
        if hit == NONE || patch[hit as usize] == NONE {
            esc += 1;
        } else {
            met.push(patch[hit as usize]);
        }
    }
    met.sort_unstable();
    let mut row: Vec<(u32, u32)> = Vec::new();
    for &p in &met {
        match row.last_mut() {
            Some(l) if l.0 == p => l.1 += 1,
            _ => row.push((p, 1)),
        }
    }
    (row, esc, sent as u32)
}

/// The exchange areas made whole (each patch's row, with its share to the surroundings, summing to its area) and kept
/// reciprocal, each moved in proportion to itself as little as least squares allows: x_ij·(1 − λ_i − λ_j) and
/// x₀_i·(1 − λ_i), λ from (diag(S + x₀) + X)·λ = S + x₀ − A (S the rows' sums), by conjugate gradients.
fn whole(xfirst: &[u32], xto: &[u32], xval: &mut [f64], x0: &mut [f64], area: &[f64]) {
    let np = area.len();
    let row = |i: usize| xfirst[i] as usize..xfirst[i + 1] as usize;
    let sums: Vec<f64> = (0..np).map(|i| xval[row(i)].iter().sum()).collect();
    let r0: Vec<f64> = (0..np).map(|i| sums[i] + x0[i] - area[i]).collect();
    let rn0: f64 = r0.iter().map(|v| v * v).sum::<f64>().sqrt();
    let scale: f64 = area.iter().map(|a| a * a).sum::<f64>().sqrt();
    if rn0 <= 1e-15 * scale {
        return;
    }
    let mv = |v: &[f64], y: &mut [f64]| {
        for i in 0..np {
            let mut s = (sums[i] + x0[i]) * v[i];
            for k in row(i) {
                s += xval[k] * v[xto[k] as usize];
            }
            y[i] = s;
        }
    };
    let diag: Vec<f64> = (0..np)
        .map(|i| {
            let own: f64 = row(i).filter(|&k| xto[k] as usize == i).map(|k| xval[k]).sum();
            (sums[i] + x0[i] + own).max(1e-300)
        })
        .collect();
    let mut lam = vec![0.0; np];
    let mut r = r0.clone();
    let mut z: Vec<f64> = (0..np).map(|i| r[i] / diag[i]).collect();
    let mut p = z.clone();
    let mut y = vec![0.0; np];
    let mut rz: f64 = (0..np).map(|i| r[i] * z[i]).sum();
    for _ in 0..1000 {
        let rn: f64 = r.iter().map(|v| v * v).sum::<f64>().sqrt();
        if rn <= 1e-14 * scale {
            break;
        }
        mv(&p, &mut y);
        let py: f64 = (0..np).map(|i| p[i] * y[i]).sum();
        if !(py > 0.0) {
            break;
        }
        let a = rz / py;
        for i in 0..np {
            lam[i] += a * p[i];
            r[i] -= a * y[i];
            z[i] = r[i] / diag[i];
        }
        let rz2: f64 = (0..np).map(|i| r[i] * z[i]).sum();
        let beta = rz2 / rz;
        rz = rz2;
        for i in 0..np {
            p[i] = z[i] + beta * p[i];
        }
    }
    for i in 0..np {
        for k in row(i) {
            xval[k] = (xval[k] * (1.0 - lam[i] - lam[xto[k] as usize])).max(0.0);
        }
    }
    // each row whole to the last bit (what the least squares left over, or a clipped entry, to the surroundings)
    for i in 0..np {
        let s: f64 = xval[row(i)].iter().sum();
        x0[i] = (area[i] - s).max(0.0);
    }
}
