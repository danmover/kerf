//! The multigrid hierarchy and the preconditioned conjugate gradient solve, as src/analysis/fe/solver.ts has them.
//! The solve runs a step at a time (Pcg::step), so a caller can show progress and stop it between iterations. The
//! conjugate gradients work in f64; the V-cycle that preconditions them works on single-precision vectors (grid.rs
//! Real), taking the residual rounded to f32 and giving back its answer widened.

use crate::band::BandCholesky;
use crate::grid::{apply_k, cheb_step, coarsen, compute_diag, estimate_lambda, product, prolong_add, restrict, runs_in, zero_gaps, Level};
use crate::pool::{self, Out};

pub struct Hierarchy {
    pub levels: Vec<Level>,
    pub coarse: BandCholesky,
    /// the smoother's degree: products of K in a smoothing
    pub smooth: usize,
}

/// ω = 4 / (3 · 1.1 λ), λ the largest eigenvalue of D⁻¹K: the top of the smoother's interval, 1.1 λ, as a Jacobi
/// damping (as solver.ts keeps it).
fn damping(l: &mut Level) -> f64 {
    let lam = estimate_lambda(l) * 1.1;
    4.0 / (3.0 * js_max(lam, 1e-12))
}

pub fn build_hierarchy(fine: Level, shifts: &[[u32; 3]], nu: f64, smooth: usize) -> Hierarchy {
    let mut levels = vec![fine];
    for &s in shifts {
        let c = coarsen(levels.last().unwrap(), s, nu);
        levels.push(c);
    }
    let last = levels.len() - 1;
    for l in levels.iter_mut().take(last) {
        compute_diag(l);
        l.omega = damping(l);
    }
    let coarse = BandCholesky::new(&levels[last]);
    Hierarchy { levels, coarse, smooth }
}

/// The hierarchy with a new fine level over the same cells, supports and springs, whose elements differ only in their
/// element matrices (contacts that slide or part): the coarser grids are kept, the fine level's smoother redone.
pub fn with_fine(h: Hierarchy, mut fine: Level, nu: f64) -> Hierarchy {
    if h.levels.len() == 1 {
        return build_hierarchy(fine, &[], nu, h.smooth);
    }
    compute_diag(&mut fine);
    fine.omega = damping(&mut fine);
    let mut levels = h.levels;
    levels[0] = fine;
    Hierarchy { levels, coarse: h.coarse, smooth: h.smooth }
}

/// Each active element's stiffness from its cell in l.dense (the same cells in use).
fn restiff(l: &mut Level) {
    let nxy = l.nxn * l.nyn;
    for g in l.groups.iter_mut() {
        for q in 0..g.act.len() {
            let n0 = g.act[q] as usize;
            let k = n0 / nxy;
            let r = n0 - k * nxy;
            let j = r / l.nxn;
            g.stiff[q] = l.dense[r - j * l.nxn + l.nx * (j + l.ny * k)];
        }
    }
}

/// New element stiffnesses on the same grids (the same cells in use): every level takes them and its smoother follows;
/// the coarsest grid's factorisation and the damping are only redone when `refresh` is set.
pub fn restiffen(h: &mut Hierarchy, dense: &[f64], refresh: bool) {
    h.levels[0].dense.copy_from_slice(dense);
    restiff(&mut h.levels[0]);
    for l in 1..h.levels.len() {
        let (fine, coarse) = h.levels.split_at_mut(l);
        let f = &fine[l - 1];
        let c = &mut coarse[0];
        let [sx, sy, sz] = c.shift;
        let children = ((1u32 << sx) * (1u32 << sy) * (1u32 << sz)) as f64;
        c.dense.fill(0.0);
        for k in 0..f.nz {
            for j in 0..f.ny {
                for i in 0..f.nx {
                    let v = f.dense[i + f.nx * (j + f.ny * k)];
                    if v > 0.0 {
                        c.dense[(i >> sx) + c.nx * ((j >> sy) + c.ny * (k >> sz))] += v / children;
                    }
                }
            }
        }
        restiff(c);
    }
    let last = h.levels.len() - 1;
    for l in h.levels.iter_mut().take(last) {
        compute_diag(l);
        if refresh {
            l.omega = damping(l);
        }
    }
    if refresh {
        h.coarse = BandCholesky::new(&h.levels[last]);
    }
}

/// Chebyshev smoothing of K x = r on level l, `degree` steps, from x = 0 when `zero` (as solver.ts chebyshev): the
/// polynomial in D⁻¹K that is smallest over [b/30, b], b the top of D⁻¹K's spectrum (1.1 λ, which the damping ω =
/// 4/(3b) was made from). d holds the step, t K·x.
fn chebyshev(l: &Level, r: &[f32], x: &mut [f32], zero: bool, degree: usize, d: &mut [f32], t: &mut [f32]) {
    let b = 4.0 / (3.0 * l.omega);
    let a = b / 30.0;
    let theta = (b + a) / 2.0;
    let delta = (b - a) / 2.0;
    let sigma = theta / delta;
    let mut rho = 1.0 / sigma;
    if zero {
        cheb_step(l, r, None, d, x, 0.0, 1.0 / theta);
    } else {
        product(l, x, t, true);
        cheb_step(l, r, Some(t), d, x, 0.0, 1.0 / theta);
    }
    for _ in 1..degree {
        let next = 1.0 / (2.0 * sigma - rho);
        product(l, x, t, true);
        cheb_step(l, r, Some(t), d, x, next * rho, 2.0 * next / delta);
        rho = next;
    }
}

/// One symmetric V-cycle: out ≈ K⁻¹ r on levels[0] of the slice given, smoothing `smooth` steps there and one more on
/// every coarser level (cheap there, and the better coarse correction saves an iteration or two). On the dofs in use:
/// out must be 0 elsewhere already, as r is.
fn vcycle(levels: &mut [Level], coarse: &mut BandCholesky, smooth: usize, finest: bool, r: &[f32], out: &mut [f32]) {
    if levels.len() == 1 {
        coarse.solve(&levels[0], r, out);
        return;
    }
    let (head, rest) = levels.split_at_mut(1);
    let l = &mut head[0];
    let mut t = std::mem::take(&mut l.t);
    let mut res = std::mem::take(&mut l.s);
    let degree = if finest { smooth } else { smooth + 1 };
    chebyshev(l, r, out, true, degree, &mut res, &mut t);
    product(l, out, &mut t, true);
    assert!(res.len() >= l.dofs() && r.len() >= l.dofs() && t.len() >= l.dofs());
    let ro = Out(res.as_mut_ptr());
    let tv = &t;
    l.each_run(&|a, b| {
        // SAFETY: a..b is inside res (asserted), and no other run writes it
        let res = unsafe { std::slice::from_raw_parts_mut(ro.at().add(a), b - a) };
        for i in 0..b - a {
            res[i] = (r[a + i] as f64 - tv[a + i] as f64) as f32;
        }
    });
    let mut cr = std::mem::take(&mut rest[0].r);
    let mut cx = std::mem::take(&mut rest[0].x);
    restrict(l, &rest[0], &res, &mut cr);
    vcycle(rest, coarse, smooth, false, &cr, &mut cx);
    prolong_add(l, &rest[0], &cx, out);
    rest[0].r = cr;
    rest[0].x = cx;
    chebyshev(l, r, out, false, degree, &mut res, &mut t);
    l.t = t;
    l.s = res;
}

/// out ≈ K⁻¹ r by one V-cycle on the fine level: the preconditioner, for the conjugate gradients and other iterative
/// solvers (the modal one). r must be 0 on the dofs not in use (it is on every dof not free, in the solves). The
/// V-cycle takes r rounded to single precision, in the fine level's r (which it does not use otherwise), and works out
/// its answer in the fine level's x (0 on the dofs not in use, as every vector of the V-cycle is), widened into out.
pub fn precondition(h: &mut Hierarchy, r: &[f64], out: &mut [f64]) {
    zero_gaps(&h.levels[0], out);
    widened(h, r, out);
}

/// precondition on the dofs in use alone (out is 0 elsewhere already, as the conjugate gradients keep their vectors).
fn widened(h: &mut Hierarchy, r: &[f64], out: &mut [f64]) {
    let l = &mut h.levels[0];
    let n = l.dofs();
    assert!(r.len() >= n && out.len() >= n && l.r.len() >= n && l.x.len() >= n);
    let mut r32 = std::mem::take(&mut l.r);
    let mut x32 = std::mem::take(&mut l.x);
    let o = Out(r32.as_mut_ptr());
    l.each_run(&|a, b| {
        // SAFETY: a..b is inside r32 (asserted), and no other run writes it
        let d = unsafe { std::slice::from_raw_parts_mut(o.at().add(a), b - a) };
        for (v, &w) in d.iter_mut().zip(&r[a..b]) {
            *v = w as f32;
        }
    });
    let smooth = h.smooth;
    vcycle(&mut h.levels, &mut h.coarse, smooth, true, &r32, &mut x32);
    let l = &mut h.levels[0];
    let o = Out(out.as_mut_ptr());
    let x = &x32;
    l.each_run(&|a, b| {
        // SAFETY: a..b is inside out (asserted), and no other run writes it
        let d = unsafe { std::slice::from_raw_parts_mut(o.at().add(a), b - a) };
        for (v, &w) in d.iter_mut().zip(&x[a..b]) {
            *v = w as f64;
        }
    });
    l.r = r32;
    l.x = x32;
}

/// The conjugate gradients' sums over the dofs are taken by blocks of this many: each block's sum from 0, in order,
/// then the blocks' sums in order. The pool's threads each take some blocks, and every sum comes out the same however
/// many there are (solver.ts sums by the same blocks).
pub const BLOCK: usize = 1 << 13;

/// The sums f gives over the dofs in use, by blocks (BLOCK): f(a, b, sums) adds the terms of dofs a..b, all in one
/// block, to that block's sums. On the pool's threads where the level is split for them, each taking whole blocks.
fn block_sums(l: &Level, part: &mut Vec<[f64; 2]>, f: &(dyn Fn(usize, usize, &mut [f64; 2]) + Sync)) -> [f64; 2] {
    let n = l.dofs();
    let nb = n.div_ceil(BLOCK);
    part.clear();
    part.resize(nb, [0.0; 2]);
    let pieces = l.pieces_now();
    let edge = |p: usize| if p == 0 { 0 } else if p >= pieces { nb } else { l.piece(p, pieces).0 / BLOCK };
    let po = Out(part.as_mut_ptr());
    let work = |p: usize| {
        for k in edge(p)..edge(p + 1) {
            // SAFETY: k < nb = part.len(), and only this piece takes block k
            let sums = unsafe { &mut *po.at().add(k) };
            for (a, b) in runs_in(&l.runs, k * BLOCK, ((k + 1) * BLOCK).min(n)) {
                f(a, b, sums);
            }
        }
    };
    if pieces > 1 {
        pool::each(pieces, &work);
    } else {
        work(0);
    }
    let mut s = [0.0; 2];
    for b in part.iter() {
        s[0] += b[0];
        s[1] += b[1];
    }
    s
}

/// Preconditioned conjugate gradients on the fine level, an iteration at a time. f must be zero on dofs not free.
pub struct Pcg {
    pub u: Vec<f64>,
    r: Vec<f64>,
    z: Vec<f64>,
    p: Vec<f64>,
    q: Vec<f64>,
    /// each block's sums (block_sums)
    part: Vec<[f64; 2]>,
    fnorm: f64,
    rz: f64,
    tol: f64,
    max_iter: usize,
    pub iterations: usize,
    /// |r| / |f| after the last iteration (1 before the first)
    pub residual: f64,
    pub done: bool,
    pub converged: bool,
}

impl Pcg {
    pub fn start(h: &mut Hierarchy, f: &[f64], tol: f64, max_iter: usize, x0: Option<&[f64]>) -> Pcg {
        let n = f.len();
        assert!(n >= h.levels[0].dofs());
        let mut s = Pcg { u: vec![0.0; n], r: f.to_vec(), z: vec![0.0; n], p: vec![0.0; n], q: vec![0.0; n], part: Vec::new(), fnorm: 0.0, rz: 0.0, tol, max_iter, iterations: 0, residual: 1.0, done: false, converged: false };
        let mut fnorm = 0.0;
        for &v in f {
            fnorm += v * v;
        }
        s.fnorm = fnorm.sqrt();
        if s.fnorm == 0.0 {
            s.residual = 0.0;
            s.done = true;
            s.converged = true;
            return s;
        }
        // a warm start (the last solve of a problem that has changed a little): carry on from it
        if let Some(x0) = x0 {
            let l = &h.levels[0];
            for i in 0..n {
                s.u[i] = if l.free[i] != 0 { x0[i] } else { 0.0 };
            }
            apply_k(l, &s.u, &mut s.q, true);
            let mut rr = 0.0;
            for i in 0..n {
                s.r[i] -= s.q[i];
                rr += s.r[i] * s.r[i];
            }
            if rr.sqrt() / s.fnorm < tol {
                s.residual = rr.sqrt() / s.fnorm;
                s.done = true;
                s.converged = true;
                return s;
            }
        }
        precondition(h, &s.r, &mut s.z);
        s.p.copy_from_slice(&s.z);
        let mut rz = 0.0;
        for i in 0..n {
            rz += s.r[i] * s.z[i];
        }
        s.rz = rz;
        s
    }

    /// One iteration; false once the solve has ended (converged, out of iterations, or broken down).
    pub fn step(&mut self, h: &mut Hierarchy) -> bool {
        if self.done {
            return false;
        }
        if self.iterations >= self.max_iter {
            return self.finish();
        }
        // every vector is 0 on the dofs not in use, which add nothing to a sum (each sum starts at +0, so it never
        // becomes −0) and stay 0: so only the runs of dofs in use are worked, by blocks in order, as the TypeScript's
        // sums run (vectors at least l.dofs() long: asserted in start)
        let l = &h.levels[0];
        product(l, &self.p, &mut self.q, true);
        let (p, q) = (&self.p, &self.q);
        let [pq, _] = block_sums(l, &mut self.part, &|a, b, s| {
            for i in a..b {
                s[0] += p[i] * q[i];
            }
        });
        if !(pq > 0.0) {
            return self.finish();
        }
        let alpha = self.rz / pq;
        let (uo, ro) = (Out(self.u.as_mut_ptr()), Out(self.r.as_mut_ptr()));
        let z = &self.z;
        let [rr, rz_old] = block_sums(l, &mut self.part, &|a, b, s| {
            // SAFETY: a..b is inside u and r, and only this block's piece writes it
            let (u, r) = unsafe { (std::slice::from_raw_parts_mut(uo.at().add(a), b - a), std::slice::from_raw_parts_mut(ro.at().add(a), b - a)) };
            for i in 0..b - a {
                u[i] += alpha * p[a + i];
                r[i] -= alpha * q[a + i];
                s[0] += r[i] * r[i];
                s[1] += r[i] * z[a + i];
            }
        });
        self.iterations += 1;
        self.residual = rr.sqrt() / self.fnorm;
        if self.residual < self.tol {
            return self.finish();
        }
        widened(h, &self.r, &mut self.z);
        let l = &h.levels[0];
        let (r, z) = (&self.r, &self.z);
        let [rz_new, _] = block_sums(l, &mut self.part, &|a, b, s| {
            for i in a..b {
                s[0] += r[i] * z[i];
            }
        });
        // (rᵢ₊₁·zᵢ is 0 for a preconditioner that is exactly linear; the V-cycle in single precision is not quite, and
        // this form of β, flexible CG's, keeps the directions conjugate all the same)
        let beta = (rz_new - rz_old) / self.rz;
        self.rz = rz_new;
        let po = Out(self.p.as_mut_ptr());
        l.each_run(&|a, b| {
            // SAFETY: a..b is inside p, and no other run writes it
            let p = unsafe { std::slice::from_raw_parts_mut(po.at().add(a), b - a) };
            for i in 0..b - a {
                p[i] = z[a + i] + beta * p[i];
            }
        });
        true
    }

    fn finish(&mut self) -> bool {
        self.done = true;
        self.converged = self.residual < self.tol * 10.0;
        false
    }
}

/// Math.max of two numbers, NaN and all.
fn js_max(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a >= b {
        a
    } else {
        b
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::grid::{coarsening_plan, make_level};

    /// A cantilever: a bar of cells held at x = 0, pulled down at its far end.
    fn cantilever(nx: usize, ny: usize, nz: usize) -> (Level, Vec<f64>, Vec<[u32; 3]>) {
        let dims = [1.0, 1.0, 1.0];
        let (shifts, padded) = coarsening_plan([nx, ny, nz], dims, 2e3, 8);
        let [px, py, pz] = padded;
        let mut dense = vec![0.0; px * py * pz];
        for k in 0..nz {
            for j in 0..ny {
                for i in 0..nx {
                    dense[i + px * (j + py * k)] = 2e5;
                }
            }
        }
        let (nxn, nyn, nzn) = (px + 1, py + 1, pz + 1);
        let mut bc = vec![0u8; 3 * nxn * nyn * nzn];
        for k in 0..nzn {
            for j in 0..nyn {
                let n = nxn * (j + nyn * k);
                bc[3 * n] = 1;
                bc[3 * n + 1] = 1;
                bc[3 * n + 2] = 1;
            }
        }
        let fine = make_level(px, py, pz, dims, 0.3, dense, bc, [0, 0, 0], None, None);
        let mut f = vec![0.0; fine.dofs()];
        for k in 0..=nz {
            for j in 0..=ny {
                let n = nx + nxn * (j + nyn * k);
                if fine.free[3 * n + 2] != 0 {
                    f[3 * n + 2] = -1.0;
                }
            }
        }
        (fine, f, shifts)
    }

    #[test]
    fn a_cantilever_converges_and_its_answer_holds() {
        let (fine, f, shifts) = cantilever(24, 4, 4);
        assert!(!shifts.is_empty(), "the test wants more than one level");
        let mut h = build_hierarchy(fine, &shifts, 0.3, 2);
        let mut s = Pcg::start(&mut h, &f, 1e-10, 400, None);
        while s.step(&mut h) {}
        assert!(s.converged, "residual {} after {}", s.residual, s.iterations);
        assert!(s.iterations < 60, "{} iterations", s.iterations);
        // K u = f to the tolerance asked
        let mut ku = vec![0.0; f.len()];
        apply_k(&h.levels[0], &s.u, &mut ku, true);
        let (mut e, mut fn2) = (0.0, 0.0);
        for i in 0..f.len() {
            e += (ku[i] - f[i]).powi(2);
            fn2 += f[i] * f[i];
        }
        assert!((e / fn2).sqrt() < 1e-9);
        // it bends down, most at the free end
        let l = &h.levels[0];
        let tip = s.u[3 * (24 + l.nxn * (2 + l.nyn * 2)) + 2];
        assert!(tip < 0.0);
    }
}
