//! The conjugate gradient solve of a quadratic tetrahedral model, its held degrees of freedom kept at their set
//! values.

/// Solves A·x = b for the free degrees of freedom (x holds the held ones' values, and a first guess at the rest), with
/// the preconditioner `m` (z = M⁻¹·r). Stops when the residual is `tol` of b's (over the free ones) or after `max`
/// iterations; returns the iterations and the last relative residual.
pub fn pcg(apply: &mut dyn FnMut(&[f64], &mut [f64]), m: &mut dyn FnMut(&[f64], &mut [f64]), held: &[bool], b: &[f64], x: &mut [f64], tol: f64, max: usize) -> (usize, f64) {
    let mut run = Pcg::start(apply, m, held, b, x, tol, max);
    while run.step(apply, m, held) {}
    x.copy_from_slice(&run.x);
    (run.it, run.res)
}

/// A conjugate gradient solve stepped an iteration at a time (so a caller can report progress and stop it).
pub struct Pcg {
    pub x: Vec<f64>,
    r: Vec<f64>,
    z: Vec<f64>,
    p: Vec<f64>,
    q: Vec<f64>,
    rz: f64,
    /// what the residual is measured against
    bn: f64,
    pub it: usize,
    /// the residual over b's
    pub res: f64,
    pub tol: f64,
    pub max: usize,
    /// stopped early: the preconditioner or the stiffness stopped being positive
    pub broke: bool,
}

impl Pcg {
    pub fn start(apply: &mut dyn FnMut(&[f64], &mut [f64]), m: &mut dyn FnMut(&[f64], &mut [f64]), held: &[bool], b: &[f64], x0: &[f64], tol: f64, max: usize) -> Pcg {
        let n = b.len();
        let x = x0.to_vec();
        let mut r = vec![0.0; n];
        apply(&x, &mut r);
        par::chunks(&mut r, &|o, c| {
            for (i, v) in c.iter_mut().enumerate() {
                *v = if held[o + i] { 0.0 } else { b[o + i] - *v };
            }
        });
        let bn = par::sum(n, &|s, e| {
            let mut t = 0.0;
            for i in s..e {
                if !held[i] {
                    t += b[i] * b[i];
                }
            }
            t
        });
        // relative to b, or to the first residual where b is nothing (only held values move the model)
        let r0 = par::norm(&r);
        let bn = if bn > 0.0 { bn.sqrt() } else { r0.max(1e-300) };
        let mut z = vec![0.0; n];
        m(&r, &mut z);
        par::mask(&mut z, held);
        let p = z.clone();
        let rz = par::dot(&r, &z);
        let res = r0 / bn;
        Pcg { x, r, z, p, q: vec![0.0; n], rz, bn, it: 0, res, tol, max, broke: false }
    }

    /// Whether the solve is done (converged, out of iterations, or broken down).
    pub fn done(&self) -> bool {
        self.broke || self.it >= self.max || self.res <= self.tol
    }

    /// One iteration; false once done.
    pub fn step(&mut self, apply: &mut dyn FnMut(&[f64], &mut [f64]), m: &mut dyn FnMut(&[f64], &mut [f64]), held: &[bool]) -> bool {
        if self.done() {
            return false;
        }
        apply(&self.p, &mut self.q);
        // each pass below does what took two (held entries put to nothing, a sum), each sum in par::dot's blocks
        let n = self.q.len();
        let pq = {
            let (p, qo) = (&self.p, Out(self.q.as_mut_ptr()));
            par::sum(n, &|s, e| {
                let mut t = 0.0;
                for i in s..e {
                    // SAFETY: block s..e's own entries of q
                    unsafe {
                        if held[i] {
                            *qo.at().add(i) = 0.0;
                        }
                        t += p[i] * *qo.at().add(i);
                    }
                }
                t
            })
        };
        // (NaN too: a preconditioner that is no longer positive, as one where heat made grows faster with the
        // temperature than the conduction and cooling can take it away)
        if !(pq > 0.0) || self.rz == 0.0 || self.rz.is_nan() {
            self.broke = true;
            return false;
        }
        let alpha = self.rz / pq;
        let rr = {
            let (p, q) = (&self.p, &self.q);
            let (xo, ro) = (Out(self.x.as_mut_ptr()), Out(self.r.as_mut_ptr()));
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
        self.res = rr.sqrt() / self.bn;
        self.it += 1;
        if self.done() {
            return false;
        }
        m(&self.r, &mut self.z);
        let rz2 = {
            let (r, zo) = (&self.r, Out(self.z.as_mut_ptr()));
            par::sum(n, &|s, e| {
                let mut t = 0.0;
                for i in s..e {
                    // SAFETY: block s..e's own entries of z
                    unsafe {
                        if held[i] {
                            *zo.at().add(i) = 0.0;
                        }
                        t += r[i] * *zo.at().add(i);
                    }
                }
                t
            })
        };
        let beta = rz2 / self.rz;
        self.rz = rz2;
        let z = &self.z;
        par::chunks(&mut self.p, &|o, c| {
            for (i, v) in c.iter_mut().enumerate() {
                *v = z[o + i] + beta * *v;
            }
        });
        true
    }
}

use super::amg::{chebyshev, rigid, top, Amg, Csr, Work, RATIO};
use super::par;
use crate::pool::Out;
use super::tet10::Tet10;

/// The preconditioner for a quadratic model: Chebyshev smoothing on the quadratic unknowns, and the rest from the
/// linear (corner) model, its stiffness the quadratic one's on corner movements, by smoothed aggregation.
pub struct Multigrid {
    dinv: Vec<f64>,
    top: f64,
    pub degree: usize,
    corners: usize,
    /// per middle node: its edge's two corners
    mids: Vec<(u32, u32)>,
    /// per corner: the middle nodes of its edges (as mid_list[mid_first[c]..mid_first[c + 1]], in order)
    mid_first: Vec<u32>,
    mid_list: Vec<u32>,
    /// the linear model's unknowns: each one's quadratic unknown (a corner's), and back (MAX: held)
    free1: Vec<u32>,
    dof1: Vec<u32>,
    pub amg: Amg,
    work: Work,
    res: Vec<f64>,
    r1: Vec<f64>,
    x1: Vec<f64>,
    full: Vec<f64>,
}

impl Multigrid {
    pub fn new(t: &Tet10, held: &[bool], degree: usize) -> Multigrid {
        let n2 = 3 * t.nodes();
        let d = t.diagonal();
        let dinv: Vec<f64> = (0..n2).map(|i| if held[i] || d[i] <= 0.0 { 0.0 } else { 1.0 / d[i] }).collect();
        let a2 = |u: &[f64], y: &mut [f64]| t.apply(u, y);
        let tp = top(&a2, &dinv, Some(held), 12);
        let corners = t.corners;
        let mut mids = vec![(0u32, 0u32); t.nodes() - corners];
        for q in &t.el {
            for (k, &(i, j)) in super::tet10::EDGES.iter().enumerate() {
                mids[q[4 + k] as usize - corners] = (q[i], q[j]);
            }
        }
        let mut mid_first = vec![0u32; corners + 1];
        for &(i, j) in &mids {
            mid_first[i as usize + 1] += 1;
            mid_first[j as usize + 1] += 1;
        }
        for c in 0..corners {
            mid_first[c + 1] += mid_first[c];
        }
        let mut fill = mid_first.clone();
        let mut mid_list = vec![0u32; 2 * mids.len()];
        for (m, &(i, j)) in mids.iter().enumerate() {
            for c in [i, j] {
                mid_list[fill[c as usize] as usize] = m as u32;
                fill[c as usize] += 1;
            }
        }
        // the linear model over the corners' free unknowns
        let mut dof1 = vec![u32::MAX; 3 * corners];
        let mut free1 = Vec::new();
        for i in 0..3 * corners {
            if !held[i] {
                dof1[i] = free1.len() as u32;
                free1.push(i as u32);
            }
        }
        let a1 = linear_stiffness(t, &dof1, free1.len());
        // rigid movements about the model's middle
        let mut mid = [0.0; 3];
        for p in &t.x[..corners] {
            for a in 0..3 {
                mid[a] += p[a] / corners as f64;
            }
        }
        let node: Vec<u32> = free1.iter().map(|&i| i / 3).collect();
        // the nodes with free unknowns, numbered in turn
        let mut nn = vec![u32::MAX; corners];
        let mut nodes = 0u32;
        let node: Vec<u32> = node
            .iter()
            .map(|&n| {
                if nn[n as usize] == u32::MAX {
                    nn[n as usize] = nodes;
                    nodes += 1;
                }
                nn[n as usize]
            })
            .collect();
        let b: Vec<[f64; 6]> = free1
            .iter()
            .map(|&i| {
                let p = t.x[i as usize / 3];
                rigid([p[0] - mid[0], p[1] - mid[1], p[2] - mid[2]], i as usize % 3)
            })
            .collect();
        let amg = Amg::new(a1, node, nodes as usize, b, 2);
        let n1 = free1.len();
        Multigrid { dinv, top: tp, degree, corners, mids, mid_first, mid_list, free1, dof1, amg, work: Work::default(), res: vec![0.0; n2], r1: vec![0.0; n1], x1: vec![0.0; n1], full: vec![0.0; 3 * corners] }
    }

    /// z ≈ A⁻¹·r: smoothing, the linear model's correction, smoothing.
    pub fn apply(&mut self, t: &Tet10, held: &[bool], r: &[f64], z: &mut [f64]) {
        // the stiffness's product, its held entries left as they come: each step after it takes them as nothing
        let a2 = |u: &[f64], y: &mut [f64]| t.apply(u, y);
        chebyshev(&a2, &self.dinv, (self.top / RATIO, self.top), self.degree, r, z, true, Some(held), &mut self.work);
        a2(z, &mut self.res);
        par::chunks(&mut self.res, &|o, c| {
            for (i, v) in c.iter_mut().enumerate() {
                *v = if held[o + i] { 0.0 } else { r[o + i] - *v };
            }
        });
        // to the corners: a middle node's share half to each end
        let nc = self.corners;
        {
            let (res, first, list) = (&self.res, &self.mid_first, &self.mid_list);
            par::chunks(&mut self.full, &|o, c| {
                for (i, v) in c.iter_mut().enumerate() {
                    let d = o + i;
                    let (corner, k) = (d / 3, d % 3);
                    let mut s = res[d];
                    for &m in &list[first[corner] as usize..first[corner + 1] as usize] {
                        s += 0.5 * res[3 * (nc + m as usize) + k];
                    }
                    *v = s;
                }
            });
        }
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
        {
            let (full, mids) = (&self.full, &self.mids);
            let c3 = 3 * nc;
            par::chunks(z, &|o, c| {
                for (i, v) in c.iter_mut().enumerate() {
                    let d = o + i;
                    if held[d] {
                        continue;
                    }
                    if d < c3 {
                        *v += full[d];
                    } else {
                        let (a, b) = mids[d / 3 - nc];
                        let k = d % 3;
                        *v += 0.5 * (full[3 * a as usize + k] + full[3 * b as usize + k]);
                    }
                }
            });
        }
        chebyshev(&a2, &self.dinv, (self.top / RATIO, self.top), self.degree, r, z, false, Some(held), &mut self.work);
    }
}

/// The linear (four-node) stiffness over the corners' free unknowns (`dof1`: each corner unknown's number, or MAX). Its
/// pattern is the corner mesh's edges (one a middle node), so it is laid out first, then each corner's row summed from
/// the elements round it in order (on the threads, the same on any number of them).
pub fn linear_stiffness(t: &Tet10, dof1: &[u32], n1: usize) -> Csr {
    let nc = t.corners;
    // each corner's neighbours (itself among them), in order
    let mut cnt = vec![1u32; nc + 1];
    let ends = &t.ends;
    for &(i, j) in ends {
        cnt[i as usize] += 1;
        cnt[j as usize] += 1;
    }
    let mut start = vec![0usize; nc + 1];
    for v in 0..nc {
        start[v + 1] = start[v] + cnt[v] as usize;
    }
    let mut nb = vec![0u32; start[nc]];
    let mut fill: Vec<usize> = start[..nc].to_vec();
    for v in 0..nc {
        nb[fill[v]] = v as u32;
        fill[v] += 1;
    }
    for &(i, j) in ends {
        nb[fill[i as usize]] = j;
        fill[i as usize] += 1;
        nb[fill[j as usize]] = i;
        fill[j as usize] += 1;
    }
    // the elements round each corner, in order
    let mut first = vec![0u32; nc + 1];
    for q in &t.el {
        for &v in &q[..4] {
            first[v as usize + 1] += 1;
        }
    }
    for v in 0..nc {
        first[v + 1] += first[v];
    }
    let mut round = vec![0u32; first[nc] as usize];
    let mut at: Vec<u32> = first[..nc].to_vec();
    for (k, q) in t.el.iter().enumerate() {
        for &v in &q[..4] {
            round[at[v as usize] as usize] = k as u32;
            at[v as usize] += 1;
        }
    }
    // each corner's row of 3×3 blocks, summed over the elements round it
    let mut blk = vec![[0.0f64; 9]; nb.len()];
    {
        let (bo, no) = (Out(blk.as_mut_ptr()), Out(nb.as_mut_ptr()));
        par::ranges(nc, 256, &|a, b| {
            // SAFETY: corner v's neighbours and blocks are its own range of nb and blk
            unsafe { corner_rows(t, a, b, &start, &first, &round, no.at(), bo.at()) };
        });
    }
    // the free unknowns' rows, in order: their lengths, then filled on the threads
    let mut len = vec![0u32; n1 + 1];
    for v in 0..nc {
        let free = (start[v]..start[v + 1]).map(|k| (0..3).filter(|&c| dof1[3 * nb[k] as usize + c] != u32::MAX).count() as u32).sum::<u32>();
        for a in 0..3 {
            let r = dof1[3 * v + a];
            if r != u32::MAX {
                len[r as usize + 1] = free;
            }
        }
    }
    for r in 0..n1 {
        len[r + 1] += len[r];
    }
    let nnz = len[n1] as usize;
    // (into room not cleared first: every entry is written below)
    let mut m = Csr { rows: n1, cols: n1, ptr: len, col: Vec::with_capacity(nnz), val: Vec::with_capacity(nnz), run: Vec::new() };
    {
        let (co, vo, ptr) = (Out(m.col.as_mut_ptr()), Out(m.val.as_mut_ptr()), &m.ptr);
        par::ranges(nc, 1024, &|a, b| {
            for v in a..b {
                for c0 in 0..3 {
                    let r = dof1[3 * v + c0];
                    if r == u32::MAX {
                        continue;
                    }
                    let mut o = ptr[r as usize] as usize;
                    for k in start[v]..start[v + 1] {
                        let w = nb[k] as usize;
                        for c in 0..3 {
                            let col = dof1[3 * w + c];
                            if col != u32::MAX {
                                // SAFETY: row r's entries are its own, and o stays inside them (inside the room made)
                                unsafe {
                                    co.at().add(o).write(col);
                                    vo.at().add(o).write(blk[k][3 * c0 + c]);
                                }
                                o += 1;
                            }
                        }
                    }
                }
            }
        });
    }
    // SAFETY: every row's entries are written: as many as its length counted
    unsafe {
        m.col.set_len(nnz);
        m.val.set_len(nnz);
    }
    m
}

/// Corners a..b's rows of the linear stiffness: each one's neighbours sorted, and its blocks summed from the elements
/// round it in order.
///
/// # Safety
/// nb and blk point at the whole of their arrays, and no other caller at once has a corner of a..b.
#[inline(never)]
#[allow(clippy::too_many_arguments)]
unsafe fn corner_rows(t: &Tet10, a: usize, b: usize, start: &[usize], first: &[u32], round: &[u32], nb: *mut u32, blk: *mut [f64; 9]) {
    for v in a..b {
        let seg = std::slice::from_raw_parts_mut(nb.add(start[v]), start[v + 1] - start[v]);
        seg.sort_unstable();
        let row = std::slice::from_raw_parts_mut(blk.add(start[v]), start[v + 1] - start[v]);
        for &k in &round[first[v] as usize..first[v + 1] as usize] {
            let k = k as usize;
            let q = &t.el[k];
            let g = &t.grad[k];
            let vol = t.vol[k];
            let (lam, mu) = t.lm[k];
            let i = q[..4].iter().position(|&x| x as usize == v).expect("an element round a corner has it");
            for j in 0..4 {
                let at = seg.binary_search(&q[j]).expect("an element's corners are neighbours");
                let gg = g[i][0] * g[j][0] + g[i][1] * g[j][1] + g[i][2] * g[j][2];
                let bl = &mut row[at];
                for x in 0..3 {
                    for c in 0..3 {
                        bl[3 * x + c] += vol * (lam * g[i][x] * g[j][c] + mu * g[i][c] * g[j][x] + if x == c { mu * gg } else { 0.0 });
                    }
                }
            }
        }
    }
}
