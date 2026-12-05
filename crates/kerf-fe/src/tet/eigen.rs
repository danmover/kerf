//! The smallest eigenpairs of A·x = θ·B·x (A symmetric, B symmetric positive definite on the free unknowns), by the
//! locally optimal block preconditioned conjugate gradient method (LOBPCG: Knyazev 2001), with the basis made
//! B-orthonormal through its Gram matrix's eigenvectors rather than a Cholesky factor (Duersch, Shao, Yang and Gu 2018:
//! directions that have become combinations of the others are dropped instead of breaking it).
//!
//! The natural frequencies (A the stiffness, B the mass: θ = ω²) and the buckling loads (A the loads' geometric
//! stiffness, B the stiffness: θ = −1/λ for a load factor λ) both come out of it. For buckling only the smallest θ are
//! wanted, those of the loads as given (θ < 0), so the search never turns to the modes the loads reversed would
//! buckle (θ > 0), however much larger they are: a block power iteration on K⁻¹·K_G is drawn to the largest |θ| on
//! either side and can miss a forward mode behind backward ones.
//!
//! The blocks are kept unknown by unknown (n × m, row i holding unknown i's m entries), so updating them is a small
//! product per row, done in place; the products with A and B are made a column at a time, and only three blocks are
//! kept (the Ritz vectors, the residuals or search directions, and the last steps).

use super::par;
use crate::pool::Out;

/// What one of A, B or the preconditioner does to a vector: y from x (both of all the unknowns, held ones included).
pub type Apply<'a> = &'a mut dyn FnMut(&[f64], &mut [f64]);

/// The eigenvalues (ascending) and eigenvectors (column j of the n × n row-major result is value j's) of the symmetric
/// n × n matrix a (row-major), by Jacobi's rotations (cyclic, to the last digits).
pub fn sym_eigen(a: &[f64], n: usize) -> (Vec<f64>, Vec<f64>) {
    let mut a = a.to_vec();
    let mut v = vec![0.0; n * n];
    for i in 0..n {
        v[i * n + i] = 1.0;
    }
    for _ in 0..100 {
        let mut off = 0.0;
        let mut on = 0.0;
        for p in 0..n {
            on += a[p * n + p] * a[p * n + p];
            for q in p + 1..n {
                off += a[p * n + q] * a[p * n + q];
            }
        }
        if off <= 1e-32 * on || off == 0.0 {
            break;
        }
        for p in 0..n {
            for q in p + 1..n {
                let apq = a[p * n + q];
                if apq == 0.0 {
                    continue;
                }
                let (app, aqq) = (a[p * n + p], a[q * n + q]);
                let th = (aqq - app) / (2.0 * apq);
                let t = th.signum() / (th.abs() + (th * th + 1.0).sqrt());
                let t = if th == 0.0 { 1.0 } else { t };
                let c = 1.0 / (t * t + 1.0).sqrt();
                let s = t * c;
                // rows and columns p and q turned
                for r in 0..n {
                    let (arp, arq) = (a[r * n + p], a[r * n + q]);
                    a[r * n + p] = c * arp - s * arq;
                    a[r * n + q] = s * arp + c * arq;
                }
                for r in 0..n {
                    let (apr, aqr) = (a[p * n + r], a[q * n + r]);
                    a[p * n + r] = c * apr - s * aqr;
                    a[q * n + r] = s * apr + c * aqr;
                }
                for r in 0..n {
                    let (vrp, vrq) = (v[r * n + p], v[r * n + q]);
                    v[r * n + p] = c * vrp - s * vrq;
                    v[r * n + q] = s * vrp + c * vrq;
                }
            }
        }
    }
    let mut order: Vec<usize> = (0..n).collect();
    order.sort_by(|&i, &j| a[i * n + i].total_cmp(&a[j * n + j]));
    let vals: Vec<f64> = order.iter().map(|&i| a[i * n + i]).collect();
    let mut vecs = vec![0.0; n * n];
    for (j, &i) in order.iter().enumerate() {
        for r in 0..n {
            vecs[r * n + j] = v[r * n + i];
        }
    }
    (vals, vecs)
}

/// The Rayleigh–Ritz step: of the pencil (ga, gb) on a basis of s vectors (s × s each, row-major), the m smallest
/// values and their coefficient vectors (s × m, row-major), each B-normal; the basis's directions that are (nearly)
/// combinations of the others dropped. None if fewer than m are left.
pub fn ritz(ga: &[f64], gb: &[f64], s: usize, m: usize) -> Option<(Vec<f64>, Vec<f64>)> {
    // scaled to unit diagonal, then made orthonormal by gb's eigenvectors
    let d: Vec<f64> = (0..s).map(|i| if gb[i * s + i] > 0.0 { 1.0 / gb[i * s + i].sqrt() } else { 0.0 }).collect();
    let mut bs = vec![0.0; s * s];
    for i in 0..s {
        for j in 0..s {
            bs[i * s + j] = d[i] * gb[i * s + j] * d[j];
        }
    }
    let (bv, bvec) = sym_eigen(&bs, s);
    let top = bv.iter().cloned().fold(0.0, f64::max);
    let keep: Vec<usize> = (0..s).filter(|&j| bv[j] > DROP * top).collect();
    let r = keep.len();
    if r < m {
        return None;
    }
    // z = D·V·Λ^-1/2 over the kept, so zᵀ·gb·z = I
    let mut z = vec![0.0; s * r];
    for i in 0..s {
        for (c, &j) in keep.iter().enumerate() {
            z[i * r + c] = d[i] * bvec[i * s + j] / bv[j].sqrt();
        }
    }
    // zᵀ·ga·z
    let mut gz = vec![0.0; s * r];
    for i in 0..s {
        for c in 0..r {
            let mut t = 0.0;
            for j in 0..s {
                t += ga[i * s + j] * z[j * r + c];
            }
            gz[i * r + c] = t;
        }
    }
    let mut a = vec![0.0; r * r];
    for c in 0..r {
        for e in 0..r {
            let mut t = 0.0;
            for i in 0..s {
                t += z[i * r + c] * gz[i * r + e];
            }
            a[c * r + e] = t;
        }
    }
    for c in 0..r {
        for e in c + 1..r {
            let t = 0.5 * (a[c * r + e] + a[e * r + c]);
            a[c * r + e] = t;
            a[e * r + c] = t;
        }
    }
    let (th, y) = sym_eigen(&a, r);
    let mut cm = vec![0.0; s * m];
    for i in 0..s {
        for j in 0..m {
            let mut t = 0.0;
            for c in 0..r {
                t += z[i * r + c] * y[c * r + j];
            }
            cm[i * m + j] = t;
        }
    }
    Some((th[..m].to_vec(), cm))
}

/// A direction of the basis whose part not along the others is less than this (squared, relative to the largest)
/// is dropped (ritz).
const DROP: f64 = 1e-12;

/// The block search (see the module's notes).
pub struct Lobpcg {
    pub n: usize,
    /// the block's size, and how many of its smallest pairs are wanted (the rest speed the last of those)
    pub m: usize,
    pub k: usize,
    /// the Ritz vectors, the residuals (then the search directions), the last steps, and two blocks for the products
    /// with A and B (each m vectors of n, one after another)
    x: Vec<f64>,
    w: Vec<f64>,
    p: Vec<f64>,
    ta: Vec<f64>,
    tb: Vec<f64>,
    has_p: bool,
    /// the Ritz values; each one's residual r = A·x − θ·B·x measured by the preconditioner, √(rᵀ·T·r), relative to
    /// √|θ| where T is near A⁻¹ (the frequencies: as the movement's energy) and to |θ| where it is near B⁻¹ (buckling),
    /// which the value's own error follows as its square; and its plain length relative to A·x's and θ·B·x's (which
    /// the shapes' finest ripples, of next to no energy, keep high long after the values have settled)
    pub theta: Vec<f64>,
    pub res: Vec<f64>,
    pub res2: Vec<f64>,
    /// the preconditioner is near B⁻¹ rather than A⁻¹
    pub t_of_b: bool,
    pub it: usize,
    pub tol: f64,
    pub max: usize,
    /// the Ritz step found too few independent directions (the search stopped)
    pub broke: bool,
    /// only the pairs whose values fall below this need be found, once the search has taken min_steps steps: those
    /// above it are not wanted (for buckling: past the largest load factor asked about, whose values crowd towards
    /// nothing, where the search would take long to pick them apart)
    pub below: Option<f64>,
    pub min_steps: usize,
    /// the Ritz vectors' Gram matrices, Xᵀ·A·X and Xᵀ·B·X (m × m), as the last residuals() made them
    gxa: Vec<f64>,
    gxb: Vec<f64>,
}

/// The rows the block kernels take at a time: every vector's entries of a chunk stay in the cache while it is used.
const CHUNK: usize = 1024;

/// The products of the vectors of `a` with those of `b` (each n long): a.len() × b.len(), row-major, each summed chunk
/// by chunk of rows and the chunks added in order (the same on any number of threads), every vector read once.
fn gram(a: &[&[f64]], b: &[&[f64]], n: usize) -> Vec<f64> {
    let (p, q) = (a.len(), b.len());
    let nc = n.div_ceil(CHUNK);
    let mut part = vec![0.0; nc * p * q];
    let po = Out(part.as_mut_ptr());
    par::ranges(n, CHUNK, &|s, e| {
        // SAFETY: chunk s / CHUNK's p·q entries are this call's alone
        let g = unsafe { std::slice::from_raw_parts_mut(po.at().add(s / CHUNK * p * q), p * q) };
        for i in 0..p {
            let ai = &a[i][s..e];
            for j in 0..q {
                let bj = &b[j][s..e];
                let mut t = 0.0;
                for r in 0..ai.len() {
                    t += ai[r] * bj[r];
                }
                g[i * q + j] = t;
            }
        }
    });
    let mut out = vec![0.0; p * q];
    for c in 0..nc {
        for (o, v) in out.iter_mut().zip(&part[c * p * q..(c + 1) * p * q]) {
            *o += v;
        }
    }
    out
}

/// The m vectors of a block (each n long).
fn cols(blk: &[f64], n: usize) -> Vec<&[f64]> {
    blk.chunks_exact(n).collect()
}

/// A small random number (−½..½) from a seed, step by step (a fixed sequence, the same everywhere).
fn rnd(seed: &mut u64) -> f64 {
    *seed = seed.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1_442_695_040_888_963_407);
    ((*seed >> 11) as f64 / (1u64 << 53) as f64) - 0.5
}

/// y scaled to length one (left as it is if it has none).
fn unit(y: &mut [f64]) {
    let s = par::norm(y);
    if s > 0.0 {
        par::chunks(y, &|_, c| c.iter_mut().for_each(|v| *v /= s));
    }
}

/// The passes of inverse iteration (x ← T·B·x) a random start takes before the search: each draws it towards the
/// lowest modes for less than a step of the search costs.
const SMOOTH: usize = 2;

impl Lobpcg {
    /// Starts the search for the k smallest pairs with a block of m (≥ k): from the vectors given (n each, at most m),
    /// the rest random, drawn towards the lowest by the preconditioner (SMOOTH passes of T·B); the held unknowns none in
    /// every vector.
    #[allow(clippy::too_many_arguments)]
    pub fn start(n: usize, k: usize, m: usize, start: &[Vec<f64>], a: Apply, b: Apply, t: Apply, held: &[bool], tol: f64, max: usize, t_of_b: bool) -> Lobpcg {
        assert!(m >= k && k >= 1 && held.len() == n);
        let mut l = Lobpcg {
            n,
            m,
            k,
            x: vec![0.0; n * m],
            w: vec![0.0; n * m],
            p: vec![0.0; n * m],
            ta: vec![0.0; n * m],
            tb: vec![0.0; n * m],
            has_p: false,
            theta: vec![0.0; m],
            res: vec![f64::INFINITY; m],
            res2: vec![f64::INFINITY; m],
            t_of_b,
            it: 0,
            tol,
            max,
            broke: false,
            below: None,
            min_steps: 0,
            gxa: vec![0.0; m * m],
            gxb: vec![0.0; m * m],
        };
        let mut seed = 0x9e37_79b9_7f4a_7c15u64;
        for j in 0..m {
            let xj = &mut l.x[j * n..(j + 1) * n];
            if let Some(s) = start.get(j) {
                xj.copy_from_slice(s);
            } else {
                let r: Vec<f64> = (0..n).map(|i| if held[i] { 0.0 } else { rnd(&mut seed) }).collect();
                t(&r, xj);
            }
            par::mask(xj, held);
            unit(xj);
        }
        // with no vectors given, made orthonormal, then a few passes of block inverse iteration, the block made
        // orthonormal after each: T draws each vector to the lowest modes so fast that, a pass or two on, the block's
        // vectors would all be the same few to the last digits
        if start.is_empty() && l.orthonormal() {
            for _ in 0..SMOOTH {
                for j in 0..m {
                    let (xj, yb) = (&mut l.x[j * n..(j + 1) * n], &mut l.tb[j * n..(j + 1) * n]);
                    b(xj, yb);
                    par::mask(yb, held);
                    t(yb, xj);
                    par::mask(xj, held);
                    unit(xj);
                }
                if !l.orthonormal() {
                    break;
                }
            }
        }
        // the Ritz pairs of the start's span
        for j in 0..m {
            let xj = &l.x[j * n..(j + 1) * n];
            let (ya, yb) = (&mut l.ta[j * n..(j + 1) * n], &mut l.tb[j * n..(j + 1) * n]);
            a(xj, ya);
            b(xj, yb);
            par::mask(ya, held);
            par::mask(yb, held);
        }
        let (xs, tas, tbs) = (cols(&l.x, n), cols(&l.ta, n), cols(&l.tb, n));
        let mut ga = gram(&xs, &tas, n);
        let mut gb = gram(&xs, &tbs, n);
        symmetrize(&mut ga, m);
        symmetrize(&mut gb, m);
        match ritz(&ga, &gb, m, m) {
            Some((th, c)) => {
                l.rotate(&c, 1);
                l.theta = th;
                l.residuals(a, b, t, held);
            }
            None => l.broke = true,
        }
        l
    }

    /// X made orthonormal (by its Gram matrix's eigenvectors); false, and X left as it is, where its vectors are too
    /// near to combinations of each other for that.
    fn orthonormal(&mut self) -> bool {
        let (n, m) = (self.n, self.m);
        let xs = cols(&self.x, n);
        let mut g = gram(&xs, &xs, n);
        symmetrize(&mut g, m);
        match ritz(&g, &g, m, m) {
            Some((_, c)) => {
                self.rotate(&c, 1);
                true
            }
            None => false,
        }
    }

    /// Whether the k wanted pairs have their residuals within the tolerance (or lie above `below`, see there).
    pub fn converged(&self) -> bool {
        (0..self.k).all(|j| self.res[j] <= self.tol || self.below.is_some_and(|b| self.it >= self.min_steps && self.theta[j] >= b))
    }

    /// One step; false once the search is over (the wanted pairs found, the steps used up, or it broke down).
    pub fn step(&mut self, a: Apply, b: Apply, t: Apply, held: &[bool]) -> bool {
        if self.broke || self.converged() || self.it >= self.max {
            return false;
        }
        let (n, m) = (self.n, self.m);
        // the search directions (the residuals preconditioned, residuals() made them), each scaled to length one, as
        // are the last steps
        for j in 0..m {
            unit(&mut self.w[j * n..(j + 1) * n]);
        }
        if self.has_p {
            for j in 0..m {
                unit(&mut self.p[j * n..(j + 1) * n]);
            }
        }
        let blocks = if self.has_p { 3 } else { 2 };
        let s = blocks * m;
        let mut ga = vec![0.0; s * s];
        let mut gb = vec![0.0; s * s];
        // the Ritz vectors' own block (their products as residuals() made them)
        for i in 0..m {
            for j in 0..m {
                ga[i * s + j] = self.gxa[i * m + j];
                gb[i * s + j] = self.gxb[i * m + j];
            }
        }
        // the directions' and the last steps' products with A and B, and those with every vector of the basis
        for blk in 1..blocks {
            for j in 0..m {
                let src = if blk == 1 { &self.w[j * n..(j + 1) * n] } else { &self.p[j * n..(j + 1) * n] };
                let (ya, yb) = (&mut self.ta[j * n..(j + 1) * n], &mut self.tb[j * n..(j + 1) * n]);
                a(src, ya);
                b(src, yb);
                par::mask(ya, held);
                par::mask(yb, held);
            }
            let mut basis = cols(&self.x, n);
            basis.extend(cols(&self.w, n));
            if blk == 2 {
                basis.extend(cols(&self.p, n));
            }
            let (tas, tbs) = (cols(&self.ta, n), cols(&self.tb, n));
            let (da, db) = (gram(&basis, &tas, n), gram(&basis, &tbs, n));
            for i in 0..basis.len() {
                for j in 0..m {
                    let (r, c) = (i, blk * m + j);
                    ga[r * s + c] = da[i * m + j];
                    gb[r * s + c] = db[i * m + j];
                    ga[c * s + r] = da[i * m + j];
                    gb[c * s + r] = db[i * m + j];
                }
            }
        }
        symmetrize(&mut ga, s);
        symmetrize(&mut gb, s);
        let Some((th, c)) = ritz(&ga, &gb, s, m) else {
            self.broke = true;
            return false;
        };
        self.rotate(&c, blocks);
        self.theta = th;
        self.has_p = true;
        self.residuals(a, b, t, held);
        self.it += 1;
        !(self.converged() || self.it >= self.max)
    }

    /// X ← X·Cx + W·Cw + P·Cp and P ← W·Cw + P·Cp, chunk by chunk of rows in place (c: (blocks·m) × m, row-major);
    /// with only the Ritz vectors (blocks 1), X ← X·C.
    fn rotate(&mut self, c: &[f64], blocks: usize) {
        let (n, m) = (self.n, self.m);
        let srcs = [Out(self.x.as_mut_ptr()), Out(self.w.as_mut_ptr()), Out(self.p.as_mut_ptr())];
        par::ranges(n, CHUNK, &|s, e| {
            let len = e - s;
            let mut nx = vec![0.0; m * len];
            let mut np = vec![0.0; m * len];
            for (blk, src) in srcs.iter().enumerate().take(blocks) {
                for a in 0..m {
                    // SAFETY: rows s..e of every vector are this call's alone
                    let v = unsafe { std::slice::from_raw_parts(src.at().add(a * n + s), len) };
                    let row = &c[(blk * m + a) * m..(blk * m + a) * m + m];
                    for (j, &cj) in row.iter().enumerate() {
                        if cj == 0.0 {
                            continue;
                        }
                        let dst = if blk == 0 { &mut nx[j * len..(j + 1) * len] } else { &mut np[j * len..(j + 1) * len] };
                        for (d, &vr) in dst.iter_mut().zip(v) {
                            *d += cj * vr;
                        }
                    }
                }
            }
            for j in 0..m {
                // SAFETY: as above
                let xj = unsafe { std::slice::from_raw_parts_mut(srcs[0].at().add(j * n + s), len) };
                for (r, v) in xj.iter_mut().enumerate() {
                    *v = nx[j * len + r] + np[j * len + r];
                }
                if blocks > 1 {
                    let pj = unsafe { std::slice::from_raw_parts_mut(srcs[2].at().add(j * n + s), len) };
                    pj.copy_from_slice(&np[j * len..(j + 1) * len]);
                }
            }
        });
    }

    /// The residuals A·x − θ·B·x, their sizes (res, res2), and preconditioned into W (the next step's directions);
    /// and the Ritz vectors' Gram matrices.
    fn residuals(&mut self, a: Apply, b: Apply, t: Apply, held: &[bool]) {
        let (n, m) = (self.n, self.m);
        for j in 0..m {
            let xj = &self.x[j * n..(j + 1) * n];
            let (ya, yb) = (&mut self.ta[j * n..(j + 1) * n], &mut self.tb[j * n..(j + 1) * n]);
            a(xj, ya);
            b(xj, yb);
            par::mask(ya, held);
            par::mask(yb, held);
        }
        {
            let (xs, tas, tbs) = (cols(&self.x, n), cols(&self.ta, n), cols(&self.tb, n));
            self.gxa = gram(&xs, &tas, n);
            self.gxb = gram(&xs, &tbs, n);
        }
        symmetrize(&mut self.gxa, m);
        symmetrize(&mut self.gxb, m);
        for j in 0..m {
            let th = self.theta[j];
            {
                let (ya, yb) = (&self.ta[j * n..(j + 1) * n], &self.tb[j * n..(j + 1) * n]);
                let (na, nb) = (par::norm(ya), par::norm(yb));
                let wj = &mut self.w[j * n..(j + 1) * n];
                par::chunks(wj, &|o, c| {
                    for (i, v) in c.iter_mut().enumerate() {
                        *v = ya[o + i] - th * yb[o + i];
                    }
                });
                let size = na + th.abs() * nb;
                self.res2[j] = if size > 0.0 { 2.0 * par::norm(wj) / size } else { 0.0 };
            }
            // T·r into the spent product's place, then W
            let (wj, zj) = (&mut self.w[j * n..(j + 1) * n], &mut self.ta[j * n..(j + 1) * n]);
            t(wj, zj);
            par::mask(zj, held);
            let rtr = par::dot(wj, zj).max(0.0).sqrt();
            let scale = if self.t_of_b { th.abs() } else { th.abs().sqrt() };
            self.res[j] = if scale > 0.0 { rtr / scale } else { f64::INFINITY };
            wj.copy_from_slice(zj);
        }
    }

    /// The j-th Ritz vector (B-normal: xᵀ·B·x = 1).
    pub fn vector(&self, j: usize) -> Vec<f64> {
        self.column(j).to_vec()
    }

    /// The j-th Ritz vector where it is kept.
    pub fn column(&self, j: usize) -> &[f64] {
        &self.x[j * self.n..(j + 1) * self.n]
    }
}

/// a (s × s) made exactly symmetric (each pair the mean of its two).
fn symmetrize(a: &mut [f64], s: usize) {
    for i in 0..s {
        for j in i + 1..s {
            let t = 0.5 * (a[i * s + j] + a[j * s + i]);
            a[i * s + j] = t;
            a[j * s + i] = t;
        }
    }
}

/// x = M_ff⁻¹·b over the free unknowns (b's held entries taken as nothing, x's left so) by conjugate gradients on M's
/// diagonal `dg`, to a residual of tol of b's: a consistent mass is about as well conditioned on its diagonal however
/// fine the mesh, so a few dozen steps do. Returns x and bᵀ·x.
pub fn mass_solve(m: Apply, dg: &[f64], held: &[bool], b: &[f64], tol: f64, max: usize) -> (Vec<f64>, f64) {
    let n = b.len();
    let mut x = vec![0.0; n];
    let mut r = b.to_vec();
    par::mask(&mut r, held);
    let r0 = par::norm(&r);
    if r0 == 0.0 {
        return (x, 0.0);
    }
    let pre = |r: &[f64], z: &mut [f64]| par::chunks(z, &|o, c| c.iter_mut().enumerate().for_each(|(i, v)| *v = if held[o + i] { 0.0 } else { r[o + i] / dg[o + i] }));
    let mut z = vec![0.0; n];
    pre(&r, &mut z);
    let mut p = z.clone();
    let mut q = vec![0.0; n];
    let mut rz = par::dot(&r, &z);
    for _ in 0..max {
        m(&p, &mut q);
        par::mask(&mut q, held);
        let al = rz / par::dot(&p, &q);
        let (xo, ro) = (Out(x.as_mut_ptr()), Out(r.as_mut_ptr()));
        let (p_, q_) = (&p, &q);
        par::ranges(n, 4096, &|s, e| {
            for i in s..e {
                // SAFETY: the ranges are disjoint and inside x and r
                unsafe {
                    *xo.at().add(i) += al * p_[i];
                    *ro.at().add(i) -= al * q_[i];
                }
            }
        });
        if par::norm(&r) <= tol * r0 {
            break;
        }
        pre(&r, &mut z);
        let rz1 = par::dot(&r, &z);
        let be = rz1 / rz;
        rz = rz1;
        par::chunks(&mut p, &|o, c| c.iter_mut().enumerate().for_each(|(i, v)| *v = z[o + i] + be * *v));
    }
    let bx = par::sum(n, &|s, e| (s..e).filter(|&i| !held[i]).map(|i| b[i] * x[i]).sum());
    (x, bx)
}
