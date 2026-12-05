//! The pressure correction's equations on the grid itself (Flow::correct), solved by conjugate gradients with a
//! multigrid. Each cell's unknown sits at the cell's own place (a cell that is not air held at nothing), and each tie
//! is its face's, one number for both cells' rows, kept in single precision: the faces are corrected with the same
//! ties, so the flow adds up to the solve's tolerance whatever they round to. A sweep of the finest level reads the
//! faces' ties and the cells' values in grid order and nothing else; held row by row as acm.rs holds equations (each
//! tie twice in double precision, with whose it is) a sweep read two and a half times the memory, and memory is what
//! a sweep waits on. Its Gauss-Seidel goes a z layer at a time in two turns, the even layers and then the odd, as the
//! momentum's (the same answers on any number of threads, with no copy of the values from before the sweep), and
//! the other way round, backwards, after the coarse correction. The coarser levels are acm.rs's, made from the grid's
//! cells grouped as acm.rs groups rows (within 2×2×2 blocks, so each group lies in one pair of z layers: a pair's
//! groups are summed by the pair's thread alone).

use super::acm::{self, Acm, Rows};
use super::{layers, FLUID, FREE};
use crate::pool::Out;
use crate::tet::par;

/// Gauss-Seidel sweeps before and after the coarse correction, and its over-relaxation (as acm.rs's)
const SWEEPS: usize = 2;
const OVER: f64 = 1.8;

/// Cell c's face on side s (−z, −y, −x, +x, +y, +z, the order acm.rs's rows hold their ties in): its axis, its number
/// on that axis (faces_on), and the cell beyond it. For cells inside the grid.
#[inline]
fn side(n: [usize; 3], c: usize, s: usize) -> (usize, usize, usize) {
    let (n0, per) = (n[0], n[0] * n[1]);
    match s {
        0 => (2, c, c - per),
        1 => (1, c + n0 * (c / per), c - n0),
        2 => (0, c + c / n0, c - 1),
        3 => (0, c + c / n0 + 1, c + 1),
        4 => (1, c + n0 * (c / per) + n0, c + n0),
        _ => (2, c + per, c + per),
    }
}

/// The first faces on x and on y of row j of layer k (the cell at i has the faces at i and i + 1 on x, and at i and
/// i + n0 on y; on z, its own number and one layer on).
#[inline]
fn row_faces(n: [usize; 3], j: usize, k: usize) -> (usize, usize) {
    let c0 = n[0] * (j + n[1] * k);
    (c0 + j + n[1] * k, c0 + n[0] * k)
}

/// y = A·x, or y = b − A·x with b, over the air cells (nothing elsewhere), A's diagonal `diag` and its ties the faces'.
pub(super) fn product(n: [usize; 3], kind: &[u8], tie: &[Vec<f32>; 3], diag: &[f64], x: &[f64], b: Option<&[f64]>, y: &mut [f64]) {
    let per = n[0] * n[1];
    let yo = Out(y.as_mut_ptr());
    let (t0, t1, t2) = (&tie[0], &tie[1], &tie[2]);
    layers(n[2], per, &|k| {
        for j in 0..n[1] {
            let (g0, g1) = row_faces(n, j, k);
            let c0 = n[0] * (j + n[1] * k);
            for i in 0..n[0] {
                let c = c0 + i;
                // SAFETY: cell c is this layer's own
                let out = |v: f64| unsafe { *yo.at().add(c) = v };
                if kind[c] != FLUID {
                    out(0.0);
                    continue;
                }
                // (air is never on the grid's edge: every neighbour is there)
                let s = t2[c] as f64 * x[c - per]
                    + t2[c + per] as f64 * x[c + per]
                    + t1[g1 + i] as f64 * x[c - n[0]]
                    + t1[g1 + i + n[0]] as f64 * x[c + n[0]]
                    + t0[g0 + i] as f64 * x[c - 1]
                    + t0[g0 + i + 1] as f64 * x[c + 1];
                out(match b {
                    Some(b) => b[c] - diag[c] * x[c] + s,
                    None => diag[c] * x[c] - s,
                });
            }
        }
    });
}

/// A Gauss-Seidel sweep of the air cells' equations (x = (b + the ties' sums)·inv), forwards or backwards: the even
/// z layers and then the odd, each in order on a thread of its own (a layer's neighbours either side are of the other
/// turn), or the odd and then the even, each in reverse order (the forward sweep's transpose, so that a forward sweep
/// before the coarse correction and a backward one after make a symmetric cycle, as conjugate gradients need).
fn sweep(n: [usize; 3], kind: &[u8], tie: &[Vec<f32>; 3], inv: &[f64], b: &[f64], x: &mut [f64], backwards: bool) {
    let (n0, n1, n2) = (n[0], n[1], n[2]);
    let per = n0 * n1;
    let xo = Out(x.as_mut_ptr());
    let (t0, t1, t2) = (&tie[0], &tie[1], &tie[2]);
    for t in 0..2 {
        let turn = if backwards { 1 - t } else { t };
        layers((n2 + 1 - turn) / 2, per, &|q| {
            let k = 2 * q + turn;
            // (the grid's outermost layers hold no air)
            if k == 0 || k + 1 >= n2 {
                return;
            }
            for jj in 1..n1 - 1 {
                let j = if backwards { n1 - 1 - jj } else { jj };
                let (g0, g1) = row_faces(n, j, k);
                let c0 = n0 * (j + n1 * k);
                // SAFETY: a layer's own cells are written only here; the layers either side, of the other turn, are
                // only read
                let one = |i: usize| unsafe {
                    let c = c0 + i;
                    if kind[c] == FLUID {
                        let at = |q: usize| *xo.at().add(q);
                        // the neighbour along the row last: the one just moved, its term added while the rest are
                        // summed
                        let s = b[c]
                            + t2[c] as f64 * at(c - per)
                            + t2[c + per] as f64 * at(c + per)
                            + t1[g1 + i] as f64 * at(c - n0)
                            + t1[g1 + i + n0] as f64 * at(c + n0)
                            + t0[g0 + i + 1] as f64 * at(c + 1)
                            + t0[g0 + i] as f64 * at(c - 1);
                        *xo.at().add(c) = s * inv[c];
                    }
                };
                if backwards {
                    for i in (1..n0 - 1).rev() {
                        one(i);
                    }
                } else {
                    for i in 1..n0 - 1 {
                        one(i);
                    }
                }
            }
        });
    }
}

/// The multigrid: the grid's own level and acm.rs's coarser levels below it (none where the cells would not group).
pub(super) struct GridMg {
    n: [usize; 3],
    /// one over each cell's diagonal
    inv: Vec<f64>,
    coarse: Option<Acm>,
    /// each cell's group on the first coarse level (u32::MAX: not air); the first group of each pair of z layers (and
    /// one past the last); where each of a cell's ties (−z, −y, −x, +x, +y, +z) lands there: an entry, −1 inside its
    /// group, −2 none
    map: Vec<u32>,
    pair_start: Vec<u32>,
    slot: Vec<[i32; 6]>,
    /// the first coarse level's equations as summed from the grid's, swapped into `coarse`
    rows: Rows,
    /// the grid's residual within a cycle
    r: Vec<f64>,
}

impl GridMg {
    /// The multigrid for the air cells' equations as they are now (`held` and `kind` saying which faces tie which
    /// cells): its groups follow the ties that are strong now, and are kept while the equations' values change.
    pub(super) fn new(n: [usize; 3], kind: &[u8], held: &[Vec<u8>; 3], tie: &[Vec<f32>; 3], diag: &[f64]) -> GridMg {
        let cells = kind.len();
        let per = n[0] * n[1];
        let mut row = vec![u32::MAX; cells];
        let mut cell = Vec::new();
        for c in 0..cells {
            if kind[c] == FLUID {
                row[c] = cell.len() as u32;
                cell.push(c as u32);
            }
        }
        let rows = cell.len();
        // the equations row by row as acm.rs holds them, for its groups, and where each of a cell's ties is there
        let mut ptr = vec![0u32; rows + 1];
        let mut col = Vec::with_capacity(6 * rows);
        let mut val = Vec::with_capacity(6 * rows);
        let mut entry = vec![[u32::MAX; 6]; rows];
        for (r, &c) in cell.iter().enumerate() {
            let c = c as usize;
            for s in 0..6 {
                let (ax, f, nb) = side(n, c, s);
                if held[ax][f] == FREE && kind[nb] == FLUID {
                    entry[r][s] = col.len() as u32;
                    col.push(row[nb]);
                    val.push(tie[ax][f] as f64);
                }
            }
            ptr[r + 1] = col.len() as u32;
        }
        let a = Rows { n: rows, diag: cell.iter().map(|&c| diag[c as usize]).collect(), ptr, col, val };
        let at: Vec<[u32; 3]> = cell.iter().map(|&c| {
            let c = c as usize;
            [(c % n[0]) as u32, ((c / n[0]) % n[1]) as u32, (c / per) as u32]
        }).collect();
        let mut map = vec![u32::MAX; cells];
        let mut slot = vec![[-2i32; 6]; cells];
        let pairs = n[2].div_ceil(2);
        let mut pair_start = vec![0u32; pairs + 1];
        let (groups, count, cat) = acm::group(&a, &at);
        let mut mg = GridMg { n, inv: Vec::new(), coarse: None, map: Vec::new(), pair_start: Vec::new(), slot: Vec::new(), rows: Rows::default(), r: vec![0.0; cells] };
        if rows > 128 && (count as f64) <= 0.8 * rows as f64 {
            let (mut c, slots, _, _) = acm::galerkin(&a, &groups, count);
            for (r, &cc) in cell.iter().enumerate() {
                let cc = cc as usize;
                map[cc] = groups[r];
                for s in 0..6 {
                    if entry[r][s] != u32::MAX {
                        slot[cc][s] = slots[entry[r][s] as usize] as i32;
                    }
                }
            }
            // each pair of layers' first group: its first cell's (groups are numbered in the order of their first
            // cells), or the next pair's where it has no air
            pair_start.fill(u32::MAX);
            pair_start[pairs] = count as u32;
            for (r, &cc) in cell.iter().enumerate() {
                let p = cc as usize / (2 * per);
                if pair_start[p] == u32::MAX {
                    pair_start[p] = groups[r];
                }
            }
            for p in (0..pairs).rev() {
                if pair_start[p] == u32::MAX {
                    pair_start[p] = pair_start[p + 1];
                }
            }
            mg.map = map;
            mg.slot = slot;
            mg.pair_start = pair_start;
            mg.sum_coarse(kind, tie, diag, &mut c);
            mg.coarse = Some(Acm::below_grid(c.clone(), cat));
            mg.rows = c;
        }
        mg.inverses(diag);
        mg
    }

    /// New values for the equations (the same ties as they were made with), the coarse levels' summed from them.
    pub(super) fn refill(&mut self, kind: &[u8], tie: &[Vec<f32>; 3], diag: &[f64]) {
        self.inverses(diag);
        if let Some(mut m) = self.coarse.take() {
            let mut rows = std::mem::take(&mut self.rows);
            self.sum_coarse(kind, tie, diag, &mut rows);
            m.refill_swap(&mut rows);
            self.rows = rows;
            self.coarse = Some(m);
        }
    }

    fn inverses(&mut self, diag: &[f64]) {
        self.inv.resize(diag.len(), 0.0);
        par::chunks(&mut self.inv, &|o, c| {
            for (k, v) in c.iter_mut().enumerate() {
                let d = diag[o + k];
                *v = if d > 0.0 { 1.0 / d } else { 0.0 };
            }
        });
    }

    /// The first coarse level's equations (each group's row the sum of its cells', the ties inside the group taken off
    /// its diagonal), a pair of z layers on a thread: each pair's groups' rows are its own.
    fn sum_coarse(&self, kind: &[u8], tie: &[Vec<f32>; 3], diag: &[f64], c: &mut Rows) {
        let n = self.n;
        let per = n[0] * n[1];
        let (map, slot, ps) = (&self.map, &self.slot, &self.pair_start);
        let (dgo, vo) = (Out(c.diag.as_mut_ptr()), Out(c.val.as_mut_ptr()));
        let ptr = &c.ptr;
        let (t0, t1, t2) = (&tie[0], &tie[1], &tie[2]);
        layers(n[2].div_ceil(2), 2 * per, &|p| {
            let (ga, gb) = (ps[p] as usize, ps[p + 1] as usize);
            // SAFETY: the groups ga..gb and their rows' entries are this pair's own
            unsafe {
                for g in ga..gb {
                    *dgo.at().add(g) = 0.0;
                }
                for e in ptr[ga] as usize..ptr[gb] as usize {
                    *vo.at().add(e) = 0.0;
                }
            }
            for k in 2 * p..(2 * p + 2).min(n[2]) {
                for j in 0..n[1] {
                    let (g0, g1) = row_faces(n, j, k);
                    let c0 = n[0] * (j + n[1] * k);
                    for i in 0..n[0] {
                        let cc = c0 + i;
                        if kind[cc] != FLUID {
                            continue;
                        }
                        let g = map[cc] as usize;
                        let ties = [t2[cc], t1[g1 + i], t0[g0 + i], t0[g0 + i + 1], t1[g1 + i + n[0]], t2[cc + per]];
                        // SAFETY: group g is this pair's
                        unsafe {
                            let d = dgo.at().add(g);
                            *d += diag[cc];
                            for s in 0..6 {
                                match slot[cc][s] {
                                    -2 => {}
                                    -1 => *d -= ties[s] as f64,
                                    e => *vo.at().add(e as usize) += ties[s] as f64,
                                }
                            }
                        }
                    }
                }
            }
        });
    }

    /// z ≈ A⁻¹·r: sweeps forwards, the coarse levels' correction (a W-cycle on them), sweeps backwards.
    fn precondition(&mut self, kind: &[u8], tie: &[Vec<f32>; 3], diag: &[f64], r: &[f64], z: &mut [f64]) {
        let n = self.n;
        par::chunks(z, &|_, c| c.fill(0.0));
        for _ in 0..SWEEPS {
            sweep(n, kind, tie, &self.inv, r, z, false);
        }
        if let Some(m) = self.coarse.as_mut() {
            product(n, kind, tie, diag, z, Some(r), &mut self.r);
            let per = n[0] * n[1];
            let (map, ps, res) = (&self.map, &self.pair_start, &self.r);
            {
                let b = m.top_b();
                let bo = Out(b.as_mut_ptr());
                layers(n[2].div_ceil(2), 2 * per, &|p| {
                    let (ga, gb) = (ps[p] as usize, ps[p + 1] as usize);
                    // SAFETY: the groups ga..gb are this pair's own
                    unsafe {
                        for g in ga..gb {
                            *bo.at().add(g) = 0.0;
                        }
                        for cc in 2 * p * per..((2 * p + 2) * per).min(map.len()) {
                            let g = map[cc];
                            if g != u32::MAX {
                                *bo.at().add(g as usize) += res[cc];
                            }
                        }
                    }
                });
            }
            m.cycle_top();
            let xc = m.top_x();
            par::chunks(z, &|o, ch| {
                for (q, v) in ch.iter_mut().enumerate() {
                    let g = map[o + q];
                    if g != u32::MAX {
                        *v += OVER * xc[g as usize];
                    }
                }
            });
        }
        for _ in 0..SWEEPS {
            sweep(n, kind, tie, &self.inv, r, z, true);
        }
    }

    /// Solves A·x = b from x = 0 by conjugate gradients, each step preconditioned with a cycle, to `tol` of b's size
    /// or `max` steps; returns the steps. w: the work vectors, kept between solves.
    #[allow(clippy::too_many_arguments)]
    pub(super) fn pcg(&mut self, kind: &[u8], tie: &[Vec<f32>; 3], diag: &[f64], b: &[f64], x: &mut [f64], tol: f64, max: usize, w: &mut acm::Cg) -> usize {
        let n = b.len();
        for v in [&mut w.r, &mut w.z, &mut w.p, &mut w.q] {
            v.resize(n, 0.0);
        }
        par::chunks(x, &|_, c| c.fill(0.0));
        par::chunks(&mut w.r, &|o, c| c.copy_from_slice(&b[o..o + c.len()]));
        let bn = par::norm(b);
        if !(bn > 0.0) {
            return 0;
        }
        self.precondition(kind, tie, diag, &w.r, &mut w.z);
        {
            let z = &w.z;
            par::chunks(&mut w.p, &|o, c| c.copy_from_slice(&z[o..o + c.len()]));
        }
        let mut rz = par::dot(&w.r, &w.z);
        let mut it = 0;
        while it < max {
            product(self.n, kind, tie, diag, &w.p, None, &mut w.q);
            let pq = par::dot(&w.p, &w.q);
            // (a preconditioner or equations no longer positive)
            if !(pq > 0.0) || rz == 0.0 || rz.is_nan() {
                break;
            }
            let alpha = rz / pq;
            let rr = {
                let (p, q) = (&w.p, &w.q);
                let (xo, ro) = (Out(x.as_mut_ptr()), Out(w.r.as_mut_ptr()));
                par::sum(n, &|s, e| {
                    let mut t = 0.0;
                    for i in s..e {
                        // SAFETY: block s..e's own entries of x and r
                        unsafe {
                            *xo.at().add(i) += alpha * p[i];
                            let ri = ro.at().add(i);
                            *ri -= alpha * q[i];
                            t += *ri * *ri;
                        }
                    }
                    t
                })
            };
            it += 1;
            if rr.sqrt() / bn <= tol {
                break;
            }
            self.precondition(kind, tie, diag, &w.r, &mut w.z);
            let rz2 = par::dot(&w.r, &w.z);
            let beta = rz2 / rz;
            rz = rz2;
            let z = &w.z;
            par::chunks(&mut w.p, &|o, c| {
                for (i, v) in c.iter_mut().enumerate() {
                    *v = z[o + i] + beta * *v;
                }
            });
        }
        it
    }
}
