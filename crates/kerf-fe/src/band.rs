//! The coarsest grid's direct solve: a banded Cholesky factorisation, as src/analysis/fe/solver.ts's BandCholesky
//! makes it, sum for sum.

use crate::grid::{offsets, Level, Real};

pub struct BandCholesky {
    pub n: usize,
    pub bw: usize,
    /// row i holds L[i][i − d] at i·(bw + 1) + d
    pub band: Vec<f64>,
    /// natural dof index -> band order
    pub perm: Vec<u32>,
    y: Vec<f64>,
}

impl BandCholesky {
    pub fn new(l: &Level) -> BandCholesky {
        let dims = [l.nxn, l.nyn, l.nzn];
        // order axes so the longest one varies slowest: keeps the band narrow (a stable sort, as Array.sort is)
        let mut axes = [0usize, 1, 2];
        axes.sort_by_key(|&a| dims[a]);
        let (n0, n1) = (dims[axes[0]], dims[axes[1]]);
        let nn = l.nodes();
        let n = 3 * nn;
        let mut perm = vec![0u32; n];
        for k in 0..l.nzn {
            for j in 0..l.nyn {
                for i in 0..l.nxn {
                    let c = [i, j, k];
                    let ord = c[axes[0]] + n0 * (c[axes[1]] + n1 * c[axes[2]]);
                    let node = i + l.nxn * (j + l.nyn * k);
                    for d in 0..3 {
                        perm[3 * node + d] = (3 * ord + d) as u32;
                    }
                }
            }
        }
        let bw = (n - 1).min(3 * (n0 * n1 + n0 + 1) + 2);
        let w = bw + 1;
        let mut band = vec![0.0; n * w];
        let off = offsets(l.nxn, l.nyn);
        for g in &l.groups {
            let k = &g.k;
            for (&e0, &s) in g.act.iter().zip(&g.stiff) {
                let e0 = e0 as usize;
                for a in 0..8 {
                    for ca in 0..3 {
                        let na = 3 * (e0 + off[a]) + ca;
                        if l.free[na] == 0 {
                            continue;
                        }
                        let gi = perm[na] as usize;
                        for b in 0..8 {
                            for cb in 0..3 {
                                let nb = 3 * (e0 + off[b]) + cb;
                                if l.free[nb] == 0 {
                                    continue;
                                }
                                let gj = perm[nb] as usize;
                                if gj > gi {
                                    continue;
                                }
                                band[gi * w + (gi - gj)] += s * k[(3 * a + ca) * 24 + 3 * b + cb];
                            }
                        }
                    }
                }
            }
        }
        if let Some(sp) = &l.springs {
            for (q, &node) in sp.node.iter().enumerate() {
                let node = node as usize;
                let o = 6 * q;
                let k = &sp.k;
                // (xx, yy, zz, xy, yz, zx) as a 3×3
                let kab = [k[o], k[o + 3], k[o + 5], k[o + 3], k[o + 1], k[o + 4], k[o + 5], k[o + 4], k[o + 2]];
                for ca in 0..3 {
                    for cb in 0..3 {
                        let (na, nb) = (3 * node + ca, 3 * node + cb);
                        if l.free[na] == 0 || l.free[nb] == 0 {
                            continue;
                        }
                        let (gi, gj) = (perm[na] as usize, perm[nb] as usize);
                        if gj > gi {
                            continue;
                        }
                        band[gi * w + (gi - gj)] += kab[3 * ca + cb];
                    }
                }
            }
        }
        let mut max_diag: f64 = 0.0;
        for i in 0..n {
            max_diag = js_max(max_diag, band[i * w]);
        }
        for i in 0..n {
            if l.free[i] == 0 {
                band[perm[i] as usize * w] = 1.0;
            }
        }
        let mut f = BandCholesky { n, bw, band, perm, y: vec![0.0; n] };
        // (maxDiag || 1: zero and NaN both give 1)
        f.factor(if max_diag != 0.0 && !max_diag.is_nan() { max_diag } else { 1.0 });
        f
    }

    fn factor(&mut self, max_diag: f64) {
        let (n, bw) = (self.n, self.bw);
        let w = bw + 1;
        let a = &mut self.band;
        // a tiny floor keeps the factor usable if a coarse grid is close to singular; it is only a preconditioner
        let floor = 1e-12 * max_diag;
        for j in 0..n {
            let mut d = a[j * w];
            for k in j.saturating_sub(bw)..j {
                let l = a[j * w + (j - k)];
                d -= l * l;
            }
            let ljj = (if d > floor { d } else { floor }).sqrt();
            a[j * w] = ljj;
            let i_max = (n - 1).min(j + bw);
            for i in j + 1..=i_max {
                let mut v = a[i * w + (i - j)];
                for k in i.saturating_sub(bw)..j {
                    v -= a[i * w + (i - k)] * a[j * w + (j - k)];
                }
                a[i * w + (i - j)] = v / ljj;
            }
        }
    }

    /// Solve on a natural-order vector b; entries that are not free come back as 0. The solve works in f64 whatever
    /// the vectors' precision.
    pub fn solve<T: Real>(&mut self, l: &Level, b: &[T], out: &mut [T]) {
        let (n, bw) = (self.n, self.bw);
        let w = bw + 1;
        let a = &self.band;
        let y = &mut self.y;
        y.fill(0.0);
        for i in 0..n {
            if l.free[i] != 0 {
                y[self.perm[i] as usize] = b[i].wide();
            }
        }
        for i in 0..n {
            let mut v = y[i];
            for k in i.saturating_sub(bw)..i {
                v -= a[i * w + (i - k)] * y[k];
            }
            y[i] = v / a[i * w];
        }
        for i in (0..n).rev() {
            let v = y[i] / a[i * w];
            y[i] = v;
            for k in i.saturating_sub(bw)..i {
                y[k] -= a[i * w + (i - k)] * v;
            }
        }
        for i in 0..n {
            out[i] = if l.free[i] != 0 { T::of(y[self.perm[i] as usize]) } else { T::ZERO };
        }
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
