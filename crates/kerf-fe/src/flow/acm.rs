//! Additive correction multigrid (Hutchinson and Raithby 1986) for the unsymmetric equations of heat carried by the
//! air, aP·x = Σ a·x_nb + b with every a ≥ 0: cells joined into groups within 2×2×2 blocks where their tie is strong
//! (so a solid's cells, tied ten thousand times more strongly to each other than to the air, group among themselves),
//! each group's equation the sum of its cells', a group's correction added to all its cells (over-relaxed), Gauss-Seidel
//! sweeps on every level, the coarsest solved outright. It preconditions BiCGSTAB.

use crate::pool::Out;
use crate::tet::par;

/// how strong a tie must be (against the row's strongest) to group across it; the coarse correction's over-relaxation
/// (piecewise constant corrections come out too small for smooth errors); the sweeps before and after
const THETA: f64 = 0.08;
const OVER: f64 = 1.8;
const SWEEPS: usize = 2;
/// the rows a Gauss-Seidel sweep takes in turn on one thread: across blocks it takes the values from before the sweep
/// (Jacobi), so a sweep splits across the threads with the same answers on any number of them
const GS_BLOCK: usize = 8192;
/// the coarsest level is solved outright (dense LU) at most this size
const DENSE: usize = 200;

/// A level's equations, row by row: aP·x = Σ val·x[col] + b.
#[derive(Clone, Default)]
pub struct Rows {
    pub n: usize,
    pub diag: Vec<f64>,
    pub ptr: Vec<u32>,
    pub col: Vec<u32>,
    pub val: Vec<f64>,
}

impl Rows {
    /// y = A·x (A = diag − the ties), on the threads.
    pub fn apply(&self, x: &[f64], y: &mut [f64]) {
        par::chunks(&mut y[..self.n], &|o, c| {
            for (q, v) in c.iter_mut().enumerate() {
                let r = o + q;
                let mut s = self.diag[r] * x[r];
                for e in self.ptr[r] as usize..self.ptr[r + 1] as usize {
                    s -= self.val[e] * x[self.col[e] as usize];
                }
                *v = s;
            }
        });
    }

    /// r = b − A·x, on the threads.
    fn residual(&self, x: &[f64], b: &[f64], r: &mut [f64]) {
        par::chunks(&mut r[..self.n], &|o, c| {
            for (q, v) in c.iter_mut().enumerate() {
                let i = o + q;
                let mut s = b[i] - self.diag[i] * x[i];
                for e in self.ptr[i] as usize..self.ptr[i + 1] as usize {
                    s += self.val[e] * x[self.col[e] as usize];
                }
                *v = s;
            }
        });
    }

    /// A Gauss-Seidel sweep, forwards or backwards: in order within each block of GS_BLOCK rows, the blocks on the
    /// threads, each taking the other blocks' values from before the sweep (copied into `old` here).
    fn sweep(&self, inv: &[f64], b: &[f64], x: &mut [f64], old: &mut [f64], backwards: bool) {
        let n = self.n;
        if n <= GS_BLOCK {
            let mut one = |r: usize| {
                let mut s = b[r];
                for e in self.ptr[r] as usize..self.ptr[r + 1] as usize {
                    s += self.val[e] * x[self.col[e] as usize];
                }
                x[r] = s * inv[r];
            };
            if backwards {
                for r in (0..n).rev() {
                    one(r);
                }
            } else {
                for r in 0..n {
                    one(r);
                }
            }
            return;
        }
        {
            let x = &*x;
            par::chunks(&mut old[..n], &|o, c| c.copy_from_slice(&x[o..o + c.len()]));
        }
        let old = &*old;
        let xo = Out(x.as_mut_ptr());
        par::ranges(n, GS_BLOCK, &|a0, a1| {
            // SAFETY: a block writes its own rows of x and reads only those of it (the rest from old)
            let one = |r: usize| unsafe {
                let mut s = b[r];
                for e in self.ptr[r] as usize..self.ptr[r + 1] as usize {
                    let q = self.col[e] as usize;
                    s += self.val[e] * if q >= a0 && q < a1 { *xo.at().add(q) } else { old[q] };
                }
                *xo.at().add(r) = s * inv[r];
            };
            if backwards {
                for r in (a0..a1).rev() {
                    one(r);
                }
            } else {
                for r in a0..a1 {
                    one(r);
                }
            }
        });
    }
}

struct Level {
    a: Rows,
    inv: Vec<f64>,
    /// each row's group on the next level, and where each tie lands there (an entry, or −1 inside a group)
    map: Vec<u32>,
    slot: Vec<i64>,
    /// the rows of each group of the next level, in order: group g's are members[start[g]..start[g + 1]]
    members: Vec<u32>,
    start: Vec<u32>,
    b: Vec<f64>,
    x: Vec<f64>,
    r: Vec<f64>,
    /// x before a sweep (Rows::sweep)
    old: Vec<f64>,
}

impl Level {
    fn new(a: Rows, inv: Vec<f64>, map: Vec<u32>, slot: Vec<i64>, members: Vec<u32>, start: Vec<u32>) -> Level {
        let n = a.n;
        let old = if n > GS_BLOCK { vec![0.0; n] } else { Vec::new() };
        Level { a, inv, map, slot, members, start, b: vec![0.0; n], x: vec![0.0; n], r: vec![0.0; n], old }
    }

    /// A Gauss-Seidel sweep of this level's equations, forwards or backwards (Rows::sweep).
    fn smooth(&mut self, backwards: bool) {
        self.a.sweep(&self.inv, &self.b, &mut self.x, &mut self.old, backwards);
    }
}

/// One over each diagonal (nothing where it is not positive), on the threads.
fn inverses(diag: &[f64], inv: &mut Vec<f64>) {
    inv.resize(diag.len(), 0.0);
    par::chunks(inv, &|o, c| {
        for (k, v) in c.iter_mut().enumerate() {
            let d = diag[o + k];
            *v = if d > 0.0 { 1.0 / d } else { 0.0 };
        }
    });
}

/// The work vectors of Acm::pcg.
#[derive(Default)]
pub struct Cg {
    pub(super) r: Vec<f64>,
    pub(super) z: Vec<f64>,
    pub(super) p: Vec<f64>,
    pub(super) q: Vec<f64>,
}

pub struct Acm {
    levels: Vec<Level>,
    lu: Option<(Vec<f64>, Vec<usize>)>,
    /// the top level's coarse correction from two cycles of the next, as every coarser level's (for levels below a
    /// finer one held elsewhere: the pressure's grid)
    w_top: bool,
}

impl Acm {
    /// The hierarchy for rows whose unknown r sits in block (cell) at[r] of the grid.
    pub fn new(a: Rows, at: Vec<[u32; 3]>) -> Acm {
        let mut levels = Vec::new();
        let mut a = a;
        let mut at = at;
        loop {
            let n = a.n;
            let inv: Vec<f64> = a.diag.iter().map(|&d| if d > 0.0 { 1.0 / d } else { 0.0 }).collect();
            if n <= DENSE.min(128).max(1) || levels.len() >= 20 {
                levels.push(Level::new(a, inv, Vec::new(), Vec::new(), Vec::new(), Vec::new()));
                break;
            }
            let (map, count, cat) = group(&a, &at);
            if count as f64 > 0.8 * n as f64 {
                levels.push(Level::new(a, inv, Vec::new(), Vec::new(), Vec::new(), Vec::new()));
                break;
            }
            let (mut c, slot, members, start) = galerkin(&a, &map, count);
            // the coarse rows' values now, so the next level's groups follow their strong ties
            sum_into(&a, &slot, &members, &start, &mut c);
            levels.push(Level::new(a, inv, map, slot, members, start));
            a = c;
            at = cat;
        }
        let mut m = Acm { levels, lu: None, w_top: false };
        m.finish();
        m
    }

    /// The hierarchy below a finer level held elsewhere (pressure.rs's grid): as new, its top level cycled as the
    /// coarser levels are (top_b, cycle_top, top_x).
    pub(super) fn below_grid(a: Rows, at: Vec<[u32; 3]>) -> Acm {
        let mut m = Acm::new(a, at);
        m.w_top = true;
        m
    }

    /// The top level's right side, to be set before cycle_top.
    pub(super) fn top_b(&mut self) -> &mut [f64] {
        &mut self.levels[0].b
    }

    /// The top level's answer after cycle_top.
    pub(super) fn top_x(&self) -> &[f64] {
        &self.levels[0].x
    }

    /// A cycle from nothing on the top level's right side (top_b).
    pub(super) fn cycle_top(&mut self) {
        par::chunks(&mut self.levels[0].x, &|_, c| c.fill(0.0));
        self.vcycle(0);
    }

    /// New values for the finest level's equations (the pattern it was made with), and the coarse levels' from them;
    /// the groups stay as they were made.
    pub fn refill(&mut self, a: &Rows) {
        let f = &mut self.levels[0];
        par::chunks(&mut f.a.diag, &|o, c| c.copy_from_slice(&a.diag[o..o + c.len()]));
        par::chunks(&mut f.a.val, &|o, c| c.copy_from_slice(&a.val[o..o + c.len()]));
        inverses(&f.a.diag, &mut f.inv);
        self.fill();
    }

    /// As refill, the values swapped in rather than copied (a is left with the old ones), for equations made afresh
    /// each time and solved with pcg (which works on the finest level's own).
    pub fn refill_swap(&mut self, a: &mut Rows) {
        let f = &mut self.levels[0];
        std::mem::swap(&mut f.a.diag, &mut a.diag);
        std::mem::swap(&mut f.a.val, &mut a.val);
        inverses(&f.a.diag, &mut f.inv);
        self.fill();
    }

    /// Solves A·x = b (A the finest level's equations) from x = 0 by conjugate gradients, each step preconditioned
    /// with a V-cycle, to `tol` of b's size or `max` steps; returns the steps. w: the work vectors, kept between
    /// solves.
    pub fn pcg(&mut self, b: &[f64], x: &mut [f64], tol: f64, max: usize, w: &mut Cg) -> usize {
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
        self.precondition(w);
        {
            let z = &w.z;
            par::chunks(&mut w.p, &|o, c| c.copy_from_slice(&z[o..o + c.len()]));
        }
        let mut rz = par::dot(&w.r, &w.z);
        let mut it = 0;
        while it < max {
            self.levels[0].a.apply(&w.p, &mut w.q);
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
            self.precondition(w);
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

    /// w.z = one V-cycle from nothing on w.r (the vectors swapped into the finest level and back, not copied).
    fn precondition(&mut self, w: &mut Cg) {
        let f = &mut self.levels[0];
        std::mem::swap(&mut f.b, &mut w.r);
        std::mem::swap(&mut f.x, &mut w.z);
        par::chunks(&mut f.x, &|_, c| c.fill(0.0));
        self.vcycle(0);
        let f = &mut self.levels[0];
        std::mem::swap(&mut f.b, &mut w.r);
        std::mem::swap(&mut f.x, &mut w.z);
    }

    /// The coarse levels' equations from the finest's as they are now.
    fn fill(&mut self) {
        for l in 1..self.levels.len() {
            let (fine, coarse) = self.levels.split_at_mut(l);
            let (f, c) = (&fine[l - 1], &mut coarse[0]);
            sum_into(&f.a, &f.slot, &f.members, &f.start, &mut c.a);
        }
        self.finish();
    }

    /// The coarse levels' inverse diagonals, and the coarsest level factored where it is small enough.
    fn finish(&mut self) {
        for l in 1..self.levels.len() {
            let c = &mut self.levels[l];
            inverses(&c.a.diag, &mut c.inv);
        }
        let last = self.levels.last().expect("a level");
        self.lu = (last.a.n <= DENSE).then(|| dense_lu(&last.a));
    }

    /// The unknowns on each level, finest first.
    pub fn sizes(&self) -> Vec<usize> {
        self.levels.iter().map(|l| l.a.n).collect()
    }

    /// z ≈ A⁻¹·r: one V-cycle from nothing.
    pub fn cycle(&mut self, r: &[f64], z: &mut [f64]) {
        self.levels[0].b.copy_from_slice(r);
        self.levels[0].x.iter_mut().for_each(|v| *v = 0.0);
        self.vcycle(0);
        z.copy_from_slice(&self.levels[0].x);
    }

    fn vcycle(&mut self, l: usize) {
        let last = l + 1 == self.levels.len();
        if last {
            let lev = &mut self.levels[l];
            if let Some((m, piv)) = &self.lu {
                lu_solve(m, piv, &lev.b, &mut lev.x);
            } else {
                for _ in 0..20 {
                    lev.a.sweep(&lev.inv, &lev.b, &mut lev.x, &mut lev.old, false);
                    lev.a.sweep(&lev.inv, &lev.b, &mut lev.x, &mut lev.old, true);
                }
            }
            return;
        }
        {
            let lev = &mut self.levels[l];
            for _ in 0..SWEEPS {
                lev.smooth(false);
            }
            lev.a.residual(&lev.x, &lev.b, &mut lev.r);
        }
        {
            let (fine, coarse) = self.levels.split_at_mut(l + 1);
            let (f, c) = (&fine[l], &mut coarse[0]);
            let (members, start, fr) = (&f.members, &f.start, &f.r);
            par::chunks(&mut c.b, &|o, ch| {
                for (q, v) in ch.iter_mut().enumerate() {
                    let g = o + q;
                    *v = members[start[g] as usize..start[g + 1] as usize].iter().map(|&r| fr[r as usize]).sum();
                }
            });
            c.x.iter_mut().for_each(|v| *v = 0.0);
        }
        // the finest level's coarse correction from one cycle of the next; each coarser level's from two (a W-cycle
        // below the finest: coarse levels' sweeps cost a sixth of the finest's, and a fifth fewer cycles are needed)
        for _ in 0..if l == 0 && !self.w_top { 1 } else { 2 } {
            self.vcycle(l + 1);
        }
        let (fine, coarse) = self.levels.split_at_mut(l + 1);
        let (f, c) = (&mut fine[l], &coarse[0]);
        {
            let (map, cx) = (&f.map, &c.x);
            par::chunks(&mut f.x, &|o, ch| {
                for (q, v) in ch.iter_mut().enumerate() {
                    *v += OVER * cx[map[o + q] as usize];
                }
            });
        }
        for _ in 0..SWEEPS {
            f.smooth(true);
        }
    }
}

/// A coarse level's rows from the fine rows (Galerkin's sums: each group's row the sum of its rows', the ties inside
/// the group taken off its diagonal), on the threads: f's rows, where each of its ties lands (slot) and each group's rows.
fn sum_into(f: &Rows, slot: &[i64], members: &[u32], start: &[u32], c: &mut Rows) {
    c.val.iter_mut().for_each(|v| *v = 0.0);
    let vo = Out(c.val.as_mut_ptr());
    par::chunks(&mut c.diag, &|o, ch| {
        for (q, d) in ch.iter_mut().enumerate() {
            let g = o + q;
            let mut s = 0.0;
            for &r in &members[start[g] as usize..start[g + 1] as usize] {
                let r = r as usize;
                s += f.diag[r];
                for e in f.ptr[r] as usize..f.ptr[r + 1] as usize {
                    let sl = slot[e];
                    if sl == -1 {
                        s -= f.val[e];
                    } else {
                        // SAFETY: the entry is in group g's row, written by this group alone
                        unsafe { *vo.at().add(sl as usize) += f.val[e] };
                    }
                }
            }
            *d = s;
        }
    });
}

/// Groups of rows in the same 2×2×2 block of `at`, joined where the tie is strong: each row's group, how many, and
/// each group's block (halved).
pub(super) fn group(a: &Rows, at: &[[u32; 3]]) -> (Vec<u32>, usize, Vec<[u32; 3]>) {
    let n = a.n;
    let mut parent: Vec<u32> = (0..n as u32).collect();
    fn find(p: &mut [u32], mut x: u32) -> u32 {
        while p[x as usize] != x {
            p[x as usize] = p[p[x as usize] as usize];
            x = p[x as usize];
        }
        x
    }
    let strongest: Vec<f64> = (0..n).map(|r| (a.ptr[r] as usize..a.ptr[r + 1] as usize).map(|e| a.val[e]).fold(0.0, f64::max)).collect();
    let half = |v: [u32; 3]| [v[0] >> 1, v[1] >> 1, v[2] >> 1];
    for r in 0..n {
        for e in a.ptr[r] as usize..a.ptr[r + 1] as usize {
            let q = a.col[e] as usize;
            if q <= r || half(at[q]) != half(at[r]) {
                continue;
            }
            // strong either way
            let back = (a.ptr[q] as usize..a.ptr[q + 1] as usize).find(|&k| a.col[k] as usize == r).map_or(0.0, |k| a.val[k]);
            if (a.val[e] > 0.0 && a.val[e] >= THETA * strongest[r]) || (back > 0.0 && back >= THETA * strongest[q]) {
                let (x, y) = (find(&mut parent, r as u32), find(&mut parent, q as u32));
                if x != y {
                    parent[x.max(y) as usize] = x.min(y);
                }
            }
        }
    }
    let mut id = vec![u32::MAX; n];
    let mut map = vec![0u32; n];
    let mut count = 0usize;
    let mut cat = Vec::new();
    for r in 0..n {
        let root = find(&mut parent, r as u32) as usize;
        if id[root] == u32::MAX {
            id[root] = count as u32;
            count += 1;
            cat.push(half(at[r]));
        }
        map[r] = id[root];
    }
    (map, count, cat)
}

/// The coarse rows for the groups, where each fine tie lands in them (−1: inside a group), and the rows of each group
/// in order (group g's are rows[start[g]..start[g + 1]]).
pub(super) fn galerkin(a: &Rows, map: &[u32], count: usize) -> (Rows, Vec<i64>, Vec<u32>, Vec<u32>) {
    let n = a.n;
    let mut start = vec![0usize; count + 1];
    for &g in map {
        start[g as usize + 1] += 1;
    }
    for g in 0..count {
        start[g + 1] += start[g];
    }
    let mut rows = vec![0usize; n];
    let mut fill = start.clone();
    for r in 0..n {
        let g = map[r] as usize;
        rows[fill[g]] = r;
        fill[g] += 1;
    }
    let mut slot = vec![-1i64; a.col.len()];
    let mut ptr = vec![0u32; count + 1];
    let mut col: Vec<u32> = Vec::new();
    let mut pos = vec![u32::MAX; count];
    for g in 0..count {
        let first = col.len();
        for &r in &rows[start[g]..start[g + 1]] {
            for e in a.ptr[r] as usize..a.ptr[r + 1] as usize {
                let h = map[a.col[e] as usize] as usize;
                if h == g {
                    slot[e] = -1;
                    continue;
                }
                if pos[h] == u32::MAX {
                    pos[h] = col.len() as u32;
                    col.push(h as u32);
                }
                slot[e] = pos[h] as i64;
            }
        }
        for &h in &col[first..] {
            pos[h as usize] = u32::MAX;
        }
        ptr[g + 1] = col.len() as u32;
    }
    let m = col.len();
    let members = rows.iter().map(|&r| r as u32).collect();
    let start = start.iter().map(|&v| v as u32).collect();
    (Rows { n: count, diag: vec![0.0; count], ptr, col, val: vec![0.0; m] }, slot, members, start)
}

fn dense_lu(a: &Rows) -> (Vec<f64>, Vec<usize>) {
    let n = a.n;
    let mut m = vec![0.0; n * n];
    for r in 0..n {
        m[r * n + r] = if a.diag[r] > 0.0 { a.diag[r] } else { 1.0 };
        for e in a.ptr[r] as usize..a.ptr[r + 1] as usize {
            m[r * n + a.col[e] as usize] -= a.val[e];
        }
    }
    let mut piv = vec![0usize; n];
    for c in 0..n {
        let mut p = c;
        let mut best = m[c * n + c].abs();
        for r in c + 1..n {
            if m[r * n + c].abs() > best {
                best = m[r * n + c].abs();
                p = r;
            }
        }
        piv[c] = p;
        if p != c {
            for q in 0..n {
                m.swap(c * n + q, p * n + q);
            }
        }
        let d = m[c * n + c];
        if d == 0.0 {
            continue;
        }
        for r in c + 1..n {
            let f = m[r * n + c] / d;
            if f == 0.0 {
                continue;
            }
            m[r * n + c] = f;
            for q in c + 1..n {
                m[r * n + q] -= f * m[c * n + q];
            }
        }
    }
    (m, piv)
}

fn lu_solve(m: &[f64], piv: &[usize], b: &[f64], x: &mut [f64]) {
    let n = piv.len();
    let mut y = b.to_vec();
    for c in 0..n {
        let p = piv[c];
        if p != c {
            y.swap(c, p);
        }
        for r in c + 1..n {
            y[r] -= m[r * n + c] * y[c];
        }
    }
    for c in (0..n).rev() {
        let mut s = y[c];
        for q in c + 1..n {
            s -= m[c * n + q] * x[q];
        }
        let d = m[c * n + c];
        x[c] = if d != 0.0 { s / d } else { 0.0 };
    }
}

/// The work vectors of bicgstab, kept from one solve to the next.
#[derive(Default)]
pub struct Bicg {
    r: Vec<f64>,
    rh: Vec<f64>,
    p: Vec<f64>,
    v: Vec<f64>,
    s: Vec<f64>,
    t: Vec<f64>,
    ph: Vec<f64>,
    sh: Vec<f64>,
}

/// BiCGSTAB (right-preconditioned by the multigrid) for A·x = b from the x given, to `tol` of the first residual or
/// `max` iterations. Returns the iterations and the residual over the first.
pub fn bicgstab(a: &Rows, m: &mut Acm, b: &[f64], x: &mut [f64], tol: f64, max: usize, w: &mut Bicg) -> (usize, f64) {
    let n = a.n;
    for v in [&mut w.r, &mut w.rh, &mut w.p, &mut w.v, &mut w.s, &mut w.t, &mut w.ph, &mut w.sh] {
        v.resize(n, 0.0);
    }
    let Bicg { r, rh, p, v, s, t, ph, sh } = w;
    a.apply(x, r);
    par::chunks(r, &|o, c| {
        for (q, v) in c.iter_mut().enumerate() {
            *v = b[o + q] - *v;
        }
    });
    let r0 = par::norm(r);
    if r0 == 0.0 {
        return (0, 0.0);
    }
    let stop = tol * r0;
    {
        let r = &*r;
        par::chunks(rh, &|o, c| c.copy_from_slice(&r[o..o + c.len()]));
        par::chunks(p, &|_, c| c.fill(0.0));
        par::chunks(v, &|_, c| c.fill(0.0));
    }
    let (mut rho, mut alpha, mut omega) = (1.0, 1.0, 1.0);
    let mut rn = r0;
    let mut it = 0;
    while it < max && rn > stop {
        let rho1 = par::dot(rh, r);
        if rho1 == 0.0 {
            break;
        }
        let beta = (rho1 / rho) * (alpha / omega);
        rho = rho1;
        {
            let (r, v) = (&*r, &*v);
            par::chunks(p, &|o, c| {
                for (q, pv) in c.iter_mut().enumerate() {
                    let i = o + q;
                    *pv = r[i] + beta * (*pv - omega * v[i]);
                }
            });
        }
        m.cycle(p, ph);
        a.apply(ph, v);
        let rv = par::dot(rh, v);
        if rv == 0.0 {
            break;
        }
        alpha = rho / rv;
        {
            let (r, v) = (&*r, &*v);
            par::chunks(s, &|o, c| {
                for (q, sv) in c.iter_mut().enumerate() {
                    *sv = r[o + q] - alpha * v[o + q];
                }
            });
        }
        it += 1;
        let sn = par::norm(s);
        if sn <= stop {
            let ph = &*ph;
            par::chunks(x, &|o, c| {
                for (q, xv) in c.iter_mut().enumerate() {
                    *xv += alpha * ph[o + q];
                }
            });
            rn = sn;
            break;
        }
        m.cycle(s, sh);
        a.apply(sh, t);
        let tt = par::dot(t, t);
        omega = if tt > 0.0 { par::dot(t, s) / tt } else { 0.0 };
        {
            let (ph, sh) = (&*ph, &*sh);
            par::chunks(x, &|o, c| {
                for (q, xv) in c.iter_mut().enumerate() {
                    *xv += alpha * ph[o + q] + omega * sh[o + q];
                }
            });
            let (s, t) = (&*s, &*t);
            par::chunks(r, &|o, c| {
                for (q, rv) in c.iter_mut().enumerate() {
                    *rv = s[o + q] - omega * t[o + q];
                }
            });
        }
        rn = par::norm(r);
        if omega == 0.0 {
            break;
        }
    }
    (it, rn / r0)
}
