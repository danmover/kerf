//! What the app works out per node and per element after a solve, on the threads and number for number as its own
//! loops in the page did them (src/analysis/fe/tetStructural.ts): whether an element turns more than the small
//! movement answer allows, which nodes are near the supports and loads, each node's von Mises stress, safety factor
//! and strain size, and the nodes of the largest of each. The page keeps what needs its own Math (the principal
//! strains' cosines, the movements' hypot), working it only at the few nodes these name.

use super::par;
use super::tet10::Tet10;
use crate::pool::Out;

/// Math.hypot as the page works it (V8): each size over the largest, their squares added with Kahan's correction,
/// the root times the largest.
pub fn js_hypot(v: &[f64]) -> f64 {
    let mut max = 0.0f64;
    let mut nan = false;
    for &x in v {
        if x.is_nan() {
            nan = true;
        } else if x.abs() > max {
            max = x.abs();
        }
    }
    if max == f64::INFINITY {
        return f64::INFINITY;
    }
    if nan {
        return f64::NAN;
    }
    if max == 0.0 {
        return 0.0;
    }
    let (mut sum, mut comp) = (0.0f64, 0.0f64);
    for &x in v {
        let n = x.abs() / max;
        let summand = n * n - comp;
        let pre = sum + summand;
        comp = (pre - sum) - summand;
        sum = pre;
    }
    sum.sqrt() * max
}

/// The curl of element k's movement from its corners' (the linear part of its field), as the page worked it; None
/// for a flat element.
#[inline]
fn curl(t: &Tet10, k: usize, u: &[f64]) -> Option<[f64; 3]> {
    let q = &t.el[k];
    let (x0, x1, x2, x3) = (t.x[q[0] as usize], t.x[q[1] as usize], t.x[q[2] as usize], t.x[q[3] as usize]);
    let (p0, p1, p2, p3) = (3 * q[0] as usize, 3 * q[1] as usize, 3 * q[2] as usize, 3 * q[3] as usize);
    let (a0, a1, a2) = (x1[0] - x0[0], x1[1] - x0[1], x1[2] - x0[2]);
    let (b0, b1, b2) = (x2[0] - x0[0], x2[1] - x0[1], x2[2] - x0[2]);
    let (c0, c1, c2) = (x3[0] - x0[0], x3[1] - x0[1], x3[2] - x0[2]);
    let det = a0 * (b1 * c2 - b2 * c1) - b0 * (a1 * c2 - a2 * c1) + c0 * (a1 * b2 - a2 * b1);
    if !(det.abs() > 0.0) {
        return None;
    }
    // the gradients of the barycentric coordinates 1..3 (rows of J⁻¹), and of 0
    let (g10, g11, g12) = ((b1 * c2 - b2 * c1) / det, (b2 * c0 - b0 * c2) / det, (b0 * c1 - b1 * c0) / det);
    let (g20, g21, g22) = ((c1 * a2 - c2 * a1) / det, (c2 * a0 - c0 * a2) / det, (c0 * a1 - c1 * a0) / det);
    let (g30, g31, g32) = ((a1 * b2 - a2 * b1) / det, (a2 * b0 - a0 * b2) / det, (a0 * b1 - a1 * b0) / det);
    let (g00, g01, g02) = (-(g10 + g20 + g30), -(g11 + g21 + g31), -(g12 + g22 + g32));
    // ∂u_i/∂x_j where the turn needs them (i ≠ j)
    let du01 = 0.0 + u[p0] * g01 + u[p1] * g11 + u[p2] * g21 + u[p3] * g31;
    let du02 = 0.0 + u[p0] * g02 + u[p1] * g12 + u[p2] * g22 + u[p3] * g32;
    let du10 = 0.0 + u[p0 + 1] * g00 + u[p1 + 1] * g10 + u[p2 + 1] * g20 + u[p3 + 1] * g30;
    let du12 = 0.0 + u[p0 + 1] * g02 + u[p1 + 1] * g12 + u[p2 + 1] * g22 + u[p3 + 1] * g32;
    let du20 = 0.0 + u[p0 + 2] * g00 + u[p1 + 2] * g10 + u[p2 + 2] * g20 + u[p3 + 2] * g30;
    let du21 = 0.0 + u[p0 + 2] * g01 + u[p1 + 2] * g11 + u[p2 + 2] * g21 + u[p3 + 2] * g31;
    Some([du21 - du12, du02 - du20, du10 - du01])
}

/// The most any element turns (radians): half the curl of its movement from its corners'. The largest square of the
/// curl first (the same in any order, so on the threads), then the hypot only of those within a few parts in 10⁹ of
/// it, as the page found it.
pub fn max_turn(t: &Tet10, u: &[f64]) -> f64 {
    let ne = t.el.len();
    let nb = ne.div_ceil(par::BLOCK).max(1);
    let mut part = vec![0.0f64; nb];
    let po = Out(part.as_mut_ptr());
    par::ranges(ne, par::BLOCK, &|a, b| {
        let mut m = 0.0f64;
        for k in a..b {
            if let Some([cx, cy, cz]) = curl(t, k, u) {
                let c2 = cx * cx + cy * cy + cz * cz;
                if c2 > m {
                    m = c2;
                }
            }
        }
        // SAFETY: block a / BLOCK is this call's own
        unsafe { *po.at().add(a / par::BLOCK) = m };
    });
    let most2 = part.iter().fold(0.0f64, |m, &v| if v > m { v } else { m });
    let cut = most2 * (1.0 - 1e-9);
    let mut most = 0.0f64;
    for (i, &m) in part.iter().enumerate() {
        if !(m >= cut) || m == 0.0 {
            continue;
        }
        for k in i * par::BLOCK..((i + 1) * par::BLOCK).min(ne) {
            if let Some(c) = curl(t, k, u) {
                if c[0] * c[0] + c[1] * c[1] + c[2] * c[2] >= cut {
                    let w = 0.5 * js_hypot(&c);
                    if w > most {
                        most = w;
                    }
                }
            }
        }
    }
    most
}

/// Per node: 1 within r of any of the nodes `from` (x: the nodes' places), its cells `cell` across (the page's, at
/// least r) over the box of `from` and a cell more each way. A node within r of one of them is in its cell or one
/// next to it, so only those are looked through.
pub fn near(x: &[[f64; 3]], from: &[u32], r: f64, cell: f64) -> Vec<u8> {
    let nn = x.len();
    let mut out = vec![0u8; nn];
    let mut seen = vec![false; nn];
    let mut list: Vec<u32> = Vec::with_capacity(from.len());
    for &n in from {
        if !seen[n as usize] {
            seen[n as usize] = true;
            list.push(n);
        }
    }
    if list.is_empty() {
        return out;
    }
    let mut lo = [f64::INFINITY; 3];
    let mut hi = [f64::NEG_INFINITY; 3];
    for &n in &list {
        for a in 0..3 {
            lo[a] = lo[a].min(x[n as usize][a]);
            hi[a] = hi[a].max(x[n as usize][a]);
        }
    }
    let o = [lo[0] - cell, lo[1] - cell, lo[2] - cell];
    let d = [0, 1, 2].map(|a| ((hi[a] - lo[a]) / cell).floor() as i64 + 3);
    let (dx, dy, dz) = (d[0], d[1], d[2]);
    let cells = (dx * dy * dz) as usize;
    let at = |p: [f64; 3]| [0, 1, 2].map(|a| ((p[a] - o[a]) / cell).floor() as i64);
    let index = |c: [i64; 3]| (c[0] + dx * (c[1] + dy * c[2])) as usize;
    let mut first = vec![0u32; cells + 1];
    for &n in &list {
        first[index(at(x[n as usize])) + 1] += 1;
    }
    for c in 0..cells {
        first[c + 1] += first[c];
    }
    let mut fill = first[..cells].to_vec();
    let mut item = vec![0u32; list.len()];
    for &n in &list {
        let c = index(at(x[n as usize]));
        item[fill[c] as usize] = n;
        fill[c] += 1;
    }
    // the cells with a given node in them or next to them: a node in any other has none of them within r
    let mut close = vec![false; cells];
    for &n in &list {
        let [i, j, k] = at(x[n as usize]);
        for c in (k - 1).max(0)..=(k + 1).min(dz - 1) {
            for b in (j - 1).max(0)..=(j + 1).min(dy - 1) {
                for a in (i - 1).max(0)..=(i + 1).min(dx - 1) {
                    close[index([a, b, c])] = true;
                }
            }
        }
    }
    let r2 = r * r;
    let oo = Out(out.as_mut_ptr());
    par::ranges(nn, par::BLOCK, &|s, e| {
        for n in s..e {
            let p = x[n];
            let [i, j, k] = at(p);
            if i < 0 || j < 0 || k < 0 || i >= dx || j >= dy || k >= dz || !close[index([i, j, k])] {
                continue;
            }
            let found = 'search: {
                for c in (k - 1).max(0)..=(k + 1).min(dz - 1) {
                    for b in (j - 1).max(0)..=(j + 1).min(dy - 1) {
                        for a in (i - 1).max(0)..=(i + 1).min(dx - 1) {
                            let q = index([a, b, c]);
                            for &m in &item[first[q] as usize..first[q + 1] as usize] {
                                let w = x[m as usize];
                                let (ex, ey, ez) = (w[0] - p[0], w[1] - p[1], w[2] - p[2]);
                                if ex * ex + ey * ey + ez * ez <= r2 {
                                    break 'search true;
                                }
                            }
                        }
                    }
                }
                false
            };
            if found {
                // SAFETY: node n is this block's own
                unsafe { *oo.at().add(n) = 1 };
            }
        }
    });
    out
}

/// How many of the nodes moving within a few parts in 10⁹ of the most NodeFields lists (more: the page looks
/// through all of them itself).
pub const MOVED_FIRST: usize = 64;

/// Per node, what the page reports and colours after a solve (node_fields).
pub struct NodeFields {
    /// von Mises stress and the safety factor on the allowable stress, as 32-bit numbers (as the page keeps them)
    pub vm: Vec<f32>,
    pub sf: Vec<f32>,
    /// the strain tensor's size (Frobenius: no principal strain is larger), from the stress by Hooke's law
    pub size: Vec<f64>,
    /// the node of the largest strain size, the largest stress and the least safety factor, and of the last two among
    /// the nodes not near (None: there are none), each as a pass over the nodes in order picks it
    pub big: usize,
    pub top: usize,
    pub least: usize,
    pub top_away: Option<usize>,
    pub least_away: Option<usize>,
    /// how many nodes move within a few parts in 10⁹ of the largest movement's square, and the first MOVED_FIRST
    pub moved: usize,
    pub moved_first: Vec<u32>,
}

/// A pick of a node by its value as a pass in order makes it: the first node taken, then each later one better than
/// the one kept. A value that is not a number is never better, nor is any better than it: a first that is none stays.
#[derive(Clone, Copy)]
struct Pick {
    first: Option<(f64, usize)>,
    best: Option<(f64, usize)>,
}

impl Pick {
    const NONE: Pick = Pick { first: None, best: None };

    #[inline]
    fn take(&mut self, v: f64, n: usize, most: bool) {
        if self.first.is_none() {
            self.first = Some((v, n));
        }
        if v.is_nan() {
            return;
        }
        match self.best {
            Some((b, _)) if !(if most { v > b } else { v < b }) => {}
            _ => self.best = Some((v, n)),
        }
    }

    /// This pick's nodes then `next`'s.
    fn then(self, next: Pick, most: bool) -> Pick {
        let best = match (self.best, next.best) {
            (Some(a), Some(b)) => Some(if if most { b.0 > a.0 } else { b.0 < a.0 } { b } else { a }),
            (a, None) => a,
            (None, b) => b,
        };
        Pick { first: self.first.or(next.first), best }
    }

    fn node(self) -> Option<usize> {
        match self.first {
            Some((v, n)) if v.is_nan() => Some(n),
            _ => self.best.map(|b| b.1),
        }
    }
}

/// The per-node fields (NodeFields) from the nodal stresses s, the movements u and the nodes near the supports and
/// loads, with the allowable stress, Young's modulus, Poisson's ratio and the shear modulus: each number as the
/// page's own loops worked it.
#[allow(clippy::too_many_arguments)]
pub fn node_fields(s: &[[f64; 6]], u: &[f64], near: &[u8], allowable: f64, e: f64, nu: f64, g: f64) -> NodeFields {
    let nn = s.len();
    let nb = nn.div_ceil(par::BLOCK).max(1);
    let mut vm: Vec<f32> = Vec::with_capacity(nn);
    let mut sf: Vec<f32> = Vec::with_capacity(nn);
    let mut size: Vec<f64> = Vec::with_capacity(nn);
    // per block: its picks (strain size, stress, safety, stress away, safety away) and its largest movement square
    let mut part = vec![([Pick::NONE; 5], 0.0f64, false); nb];
    let (vo, so, zo, po) = (Out(vm.as_mut_ptr()), Out(sf.as_mut_ptr()), Out(size.as_mut_ptr()), Out(part.as_mut_ptr()));
    let g2 = 2.0 * g;
    par::ranges(nn, par::BLOCK, &|a, b| {
        let mut pick = [Pick::NONE; 5];
        let (mut d2, mut nan) = (0.0f64, false);
        for n in a..b {
            let t = &s[n];
            let (sx, sy, sz) = (t[0], t[1], t[2]);
            let v = (0.5 * ((sx - sy) * (sx - sy) + (sy - sz) * (sy - sz) + (sz - sx) * (sz - sx)) + 3.0 * (t[3] * t[3] + t[4] * t[4] + t[5] * t[5])).sqrt() as f32;
            let w = v as f64;
            let f = (if w > 0.0 {
                let q = allowable / w;
                if q.is_nan() {
                    q
                } else {
                    q.min(1e6)
                }
            } else {
                1e6
            }) as f32;
            let (ex, ey, ez) = ((sx - nu * (sy + sz)) / e, (sy - nu * (sz + sx)) / e, (sz - nu * (sx + sy)) / e);
            let (gxy, gyz, gzx) = (t[3] / g2, t[4] / g2, t[5] / g2);
            let z = (ex * ex + ey * ey + ez * ez + 2.0 * (gxy * gxy + gyz * gyz + gzx * gzx)).sqrt();
            // SAFETY: node n is this block's own, inside the room made
            unsafe {
                vo.at().add(n).write(v);
                so.at().add(n).write(f);
                zo.at().add(n).write(z);
            }
            pick[0].take(z, n, true);
            pick[1].take(w, n, true);
            pick[2].take(f as f64, n, false);
            if near[n] == 0 {
                pick[3].take(w, n, true);
                pick[4].take(f as f64, n, false);
            }
            let q = u[3 * n] * u[3 * n] + u[3 * n + 1] * u[3 * n + 1] + u[3 * n + 2] * u[3 * n + 2];
            if q.is_nan() {
                nan = true;
            } else if q > d2 {
                d2 = q;
            }
        }
        // SAFETY: block a / BLOCK is this call's own
        unsafe { *po.at().add(a / par::BLOCK) = (pick, d2, nan) };
    });
    // SAFETY: every node's entries are written
    unsafe {
        vm.set_len(nn);
        sf.set_len(nn);
        size.set_len(nn);
    }
    let mut all = [Pick::NONE; 5];
    let (mut d2, mut nan) = (0.0f64, false);
    for (p, d, x) in &part {
        for (i, a) in all.iter_mut().enumerate() {
            *a = a.then(p[i], i != 2 && i != 4);
        }
        nan |= *x;
        if *d > d2 {
            d2 = *d;
        }
    }
    // the nodes moving within a few parts in 10⁹ of the most (none where a movement is not a number, as Math.max
    // makes the most then)
    let (mut moved, mut moved_first) = (0, Vec::new());
    if !nan {
        let cut = d2 * (1.0 - 1e-9);
        for (i, p) in part.iter().enumerate() {
            if !(p.1 >= cut) {
                continue;
            }
            for n in i * par::BLOCK..((i + 1) * par::BLOCK).min(nn) {
                let q = u[3 * n] * u[3 * n] + u[3 * n + 1] * u[3 * n + 1] + u[3 * n + 2] * u[3 * n + 2];
                if q >= cut {
                    if moved < MOVED_FIRST {
                        moved_first.push(n as u32);
                    }
                    moved += 1;
                }
            }
        }
    }
    NodeFields {
        vm,
        sf,
        size,
        big: all[0].node().unwrap_or(0),
        top: all[1].node().unwrap_or(0),
        least: all[2].node().unwrap_or(0),
        top_away: all[3].node(),
        least_away: all[4].node(),
        moved,
        moved_first,
    }
}
