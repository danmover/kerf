//! Smoothed aggregation multigrid for the linear (corner) stiffness of a tetrahedral model: nodes grouped into
//! aggregates, each aggregate's rigid movements (three slides, three turns) its coarse unknowns, the step from them to
//! the fine nodes smoothed once, and the coarse stiffness the product Pᵀ·A·P, down to a few hundred unknowns solved
//! outright. Chebyshev smoothing (on the diagonal) on every level, so each step is products and sums.

use super::par;
use crate::pool::Out;

/// Entries a matrix with fewer rows than two blocks needs to be shared by its entries in a product with a vector (a
/// coarse level's few long rows): fewer, and handing them out costs more than it saves.
const SHARE_ENTRIES: usize = 1 << 18;

/// The most rows with the same columns taken at once in a product (a node's three unknowns on the finest level, an
/// aggregate's six below): the columns, and the other matrix's or vector's entries there, are read once for them all.
const GROUP: usize = 6;

/// A product's rows in the making: a dense row, which of its entries are this row's, and the rows so far.
struct Rows {
    acc: Vec<f64>,
    mark: Vec<u32>,
    cols: Vec<u32>,
    len: Vec<u32>,
    col: Vec<u32>,
    val: Vec<f64>,
}

/// A sparse matrix, row by row.
#[derive(Clone, Default)]
pub struct Csr {
    pub rows: usize,
    pub cols: usize,
    pub ptr: Vec<u32>,
    pub col: Vec<u32>,
    pub val: Vec<f64>,
    /// per row, how many rows from it on have its columns (at most GROUP); empty until `group`
    pub run: Vec<u8>,
}

impl Csr {
    /// y = self · x, on the threads: by rows, or where the rows are few but long (a coarse level's), by entries. Each
    /// row is summed in order on one thread, so the same on any number of them.
    pub fn matvec(&self, x: &[f64], y: &mut [f64]) {
        let y = &mut y[..self.rows];
        let pieces = par::pieces().min(self.rows);
        if self.rows < 2 * par::BLOCK && self.val.len() >= SHARE_ENTRIES && pieces > 1 {
            let yo = Out(y.as_mut_ptr());
            par::each_piece(pieces, &|t| {
                par::blocks(self.cut(t, pieces), self.cut(t + 1, pieces), 256, &mut |a, e| {
                    // SAFETY: rows a..e are this piece's own, and inside y
                    let c = unsafe { std::slice::from_raw_parts_mut(yo.at().add(a), e - a) };
                    self.rows_times(x, a, c);
                });
            });
            return;
        }
        par::chunks(y, &|a, c| self.rows_times(x, a, c));
    }

    /// Rows a.. of self · x, to y (a slice as long as the rows).
    fn rows_times(&self, x: &[f64], a: usize, y: &mut [f64]) {
        if self.run.is_empty() {
            for (i, yi) in y.iter_mut().enumerate() {
                let r = a + i;
                let mut s = 0.0;
                for k in self.ptr[r] as usize..self.ptr[r + 1] as usize {
                    s += self.val[k] * x[self.col[k] as usize];
                }
                *yi = s;
            }
            return;
        }
        let e = a + y.len();
        let mut r = a;
        while r < e {
            let m = (self.run[r] as usize).min(e - r);
            let y = &mut y[r - a..r - a + m];
            match m {
                1 => self.group_times::<1>(x, r, y),
                2 => self.group_times::<2>(x, r, y),
                3 => self.group_times::<3>(x, r, y),
                4 => self.group_times::<4>(x, r, y),
                5 => self.group_times::<5>(x, r, y),
                _ => self.group_times::<GROUP>(x, r, y),
            }
            r += m;
        }
    }

    /// Rows r..r + M of self · x, rows with the same columns: each sum in the order of its row, as one row's alone.
    #[inline(always)]
    fn group_times<const M: usize>(&self, x: &[f64], r: usize, y: &mut [f64]) {
        let k0 = self.ptr[r] as usize;
        let cols = &self.col[k0..self.ptr[r + 1] as usize];
        let base: [usize; M] = std::array::from_fn(|t| self.ptr[r + t] as usize);
        assert!(y.len() == M && base[M - 1] + cols.len() <= self.val.len());
        let mut s = [0.0; M];
        for (q, &c) in cols.iter().enumerate() {
            let xc = x[c as usize];
            for t in 0..M {
                // SAFETY: row r + t has as many entries as row r (the same columns), inside val (checked above)
                s[t] += unsafe { *self.val.get_unchecked(base[t] + q) } * xc;
            }
        }
        y.copy_from_slice(&s);
    }

    /// Whether rows r and q have the same columns.
    #[inline]
    fn same_cols(&self, r: usize, q: usize) -> bool {
        let (a0, a1, b0, b1) = (self.ptr[r] as usize, self.ptr[r + 1] as usize, self.ptr[q] as usize, self.ptr[q + 1] as usize);
        a1 - a0 == b1 - b0 && self.col[a0..a1] == self.col[b0..b1]
    }

    /// Finds the runs of rows with the same columns, for products with vectors to take them together.
    pub fn group(&mut self) {
        let n = self.rows;
        let mut run = vec![0u8; n];
        {
            let me = &*self;
            // first whether each row's columns are the next one's
            par::chunks(&mut run, &|o, c| {
                for (i, v) in c.iter_mut().enumerate() {
                    let r = o + i;
                    *v = (r + 1 < n && me.same_cols(r, r + 1)) as u8;
                }
            });
        }
        let mut next = 0u8;
        for v in run.iter_mut().rev() {
            next = if *v == 1 { (next + 1).min(GROUP as u8) } else { 1 };
            *v = next;
        }
        self.run = run;
    }

    /// Where piece t of `pieces` starts (piece `pieces`: the end), the rows cut so each piece holds about as many
    /// entries.
    fn cut(&self, t: usize, pieces: usize) -> usize {
        if t >= pieces {
            return self.rows;
        }
        let at = (self.val.len() as u64 * t as u64 / pieces as u64) as u32;
        self.ptr[..self.rows].partition_point(|&q| q < at)
    }

    pub fn diag(&self) -> Vec<f64> {
        let mut d = vec![0.0; self.rows];
        par::chunks(&mut d, &|o, c| {
            for (i, v) in c.iter_mut().enumerate() {
                let r = o + i;
                for k in self.ptr[r] as usize..self.ptr[r + 1] as usize {
                    if self.col[k] as usize == r {
                        *v += self.val[k];
                    }
                }
            }
        });
        d
    }

    /// The transpose, on the threads: each piece of rows counts its entries in each column, then puts them in place, so
    /// a column's entries come in the order of their rows as on one thread.
    pub fn transpose(&self) -> Csr {
        let (rows, cols) = (self.rows, self.cols);
        let p = par::pieces_for(rows);
        // per piece, per column: its entries there, then where the first of them goes
        let mut at = vec![0u32; p * cols];
        let ao = Out(at.as_mut_ptr());
        par::each_piece(p, &|t| {
            // SAFETY: piece t's own row of `at`
            let a = unsafe { std::slice::from_raw_parts_mut(ao.at().add(t * cols), cols) };
            par::blocks(rows * t / p, rows * (t + 1) / p, 4096, &mut |r0, r1| {
                for k in self.ptr[r0] as usize..self.ptr[r1] as usize {
                    a[self.col[k] as usize] += 1;
                }
            });
        });
        let mut ptr = vec![0u32; cols + 1];
        let mut sum = 0u32;
        for c in 0..cols {
            ptr[c] = sum;
            for t in 0..p {
                let n = at[t * cols + c];
                at[t * cols + c] = sum;
                sum += n;
            }
        }
        ptr[cols] = sum;
        let mut col = vec![0u32; self.col.len()];
        let mut val = vec![0.0; self.val.len()];
        let (co, vo, ao) = (Out(col.as_mut_ptr()), Out(val.as_mut_ptr()), Out(at.as_mut_ptr()));
        par::each_piece(p, &|t| {
            // SAFETY: piece t's own row of `at`; the places it hands out are its own
            let a = unsafe { std::slice::from_raw_parts_mut(ao.at().add(t * cols), cols) };
            par::blocks(rows * t / p, rows * (t + 1) / p, 4096, &mut |r0, r1| {
                for r in r0..r1 {
                    for k in self.ptr[r] as usize..self.ptr[r + 1] as usize {
                        let c = self.col[k] as usize;
                        unsafe {
                            *co.at().add(a[c] as usize) = r as u32;
                            *vo.at().add(a[c] as usize) = self.val[k];
                        }
                        a[c] += 1;
                    }
                }
            });
        });
        Csr { rows: cols, cols: rows, ptr, col, val, run: Vec::new() }
    }

    /// self · b (Gustavson: each row summed in a dense row, its columns then sorted), its rows split across the threads
    /// by their entries where the work is worth sharing. Each piece makes room for its rows once, from its first block's,
    /// rather than as they come (a browser's threads share one heap and wait on one another for it), and the pieces
    /// are then copied to their places on the threads.
    pub fn matmul(&self, b: &Csr) -> Csr {
        self.product(b, None)
    }

    /// The smoothed step to a coarser level, p + s[r]·(self · p)[r] row by row, made as the product is (without the
    /// product itself): what adding the product's rows to p's would give.
    pub fn smooth(&self, p: &Csr, s: &[f64]) -> Csr {
        self.product(p, Some((p, s)))
    }

    /// self · b, or plus.0 + plus.1[r]·(self · b)[r] row by row.
    fn product(&self, b: &Csr, plus: Option<(&Csr, &[f64])>) -> Csr {
        let rows = self.rows;
        // the work: about self's entries times b's a row
        let work = self.val.len() as f64 * (b.val.len() as f64 / b.rows.max(1) as f64);
        let pieces = if work >= 2e5 { par::pieces().min(rows.max(1)) } else { 1 };
        let mut outs: Vec<(Vec<u32>, Vec<u32>, Vec<f64>)> = vec![(Vec::new(), Vec::new(), Vec::new()); pieces];
        {
            let oo = Out(outs.as_mut_ptr());
            par::each_piece(pieces, &|t| {
                let (r0, r1) = (self.cut(t, pieces), self.cut(t + 1, pieces));
                let mut s = Rows { acc: vec![0.0; GROUP * b.cols], mark: vec![u32::MAX; b.cols], cols: Vec::new(), len: Vec::with_capacity(r1 - r0), col: Vec::new(), val: Vec::new() };
                // in blocks of rows, so a browser moves the work to its faster code early (see par::ranges)
                let mut r = r0;
                while r < r1 {
                    let e = (r + 256).min(r1);
                    self.product_rows(b, plus, r, e, &mut s);
                    if r == r0 && e < r1 {
                        let want = (s.col.len() as f64 / (e - r0) as f64 * (r1 - r0) as f64 * 1.25) as usize + 1024;
                        s.col.reserve(want.saturating_sub(s.col.len()));
                        s.val.reserve(want.saturating_sub(s.val.len()));
                    }
                    r = e;
                }
                // SAFETY: piece t writes only its own entry
                unsafe { *oo.at().add(t) = (s.len, s.col, s.val) };
            });
        }
        let mut ptr = vec![0u32; rows + 1];
        let mut start = vec![0usize; pieces + 1];
        let mut r = 0;
        for (t, (len, col, _)) in outs.iter().enumerate() {
            for &l in len {
                ptr[r + 1] = ptr[r] + l;
                r += 1;
            }
            start[t + 1] = start[t] + col.len();
        }
        let nnz = start[pieces];
        let (mut col, mut val): (Vec<u32>, Vec<f64>) = (Vec::with_capacity(nnz), Vec::with_capacity(nnz));
        {
            let (co, vo, outs, start) = (Out(col.as_mut_ptr()), Out(val.as_mut_ptr()), &outs, &start);
            par::each_piece(pieces, &|t| {
                let (c, v) = (&outs[t].1, &outs[t].2);
                // SAFETY: piece t's places are start[t]..start[t + 1], inside the room made
                unsafe {
                    std::ptr::copy_nonoverlapping(c.as_ptr(), co.at().add(start[t]), c.len());
                    std::ptr::copy_nonoverlapping(v.as_ptr(), vo.at().add(start[t]), v.len());
                }
            });
        }
        // SAFETY: the pieces' places cover 0..nnz
        unsafe {
            col.set_len(nnz);
            val.set_len(nnz);
        }
        Csr { rows, cols: b.cols, ptr, col, val, run: Vec::new() }
    }

    /// Rows r0..r1 of self · b, onto the ends of s's lists.
    #[inline(never)]
    fn product_rows(&self, b: &Csr, plus: Option<(&Csr, &[f64])>, r0: usize, r1: usize, s: &mut Rows) {
        assert!(s.acc.len() >= GROUP * b.cols && s.mark.len() >= b.cols);
        let mut r = r0;
        while r < r1 {
            // the rows from r on with r's columns: one pass over b's rows serves them all
            let mut m = 1;
            while m < GROUP && r + m < r1 && self.same_cols(r, r + m) {
                m += 1;
            }
            match m {
                1 => self.product_group::<1>(b, plus, r, s),
                2 => self.product_group::<2>(b, plus, r, s),
                3 => self.product_group::<3>(b, plus, r, s),
                4 => self.product_group::<4>(b, plus, r, s),
                5 => self.product_group::<5>(b, plus, r, s),
                _ => self.product_group::<GROUP>(b, plus, r, s),
            }
            r += m;
        }
    }

    /// Rows r..r + M of self · b, rows with the same columns, onto the ends of s's lists: each entry summed in the
    /// order of its row, as one row's alone.
    #[inline(always)]
    fn product_group<const M: usize>(&self, b: &Csr, plus: Option<(&Csr, &[f64])>, r: usize, s: &mut Rows) {
        s.cols.clear();
        let tag = r as u32;
        let k0 = self.ptr[r] as usize;
        let len = self.ptr[r + 1] as usize - k0;
        let base: [usize; M] = std::array::from_fn(|t| self.ptr[r + t] as usize);
        assert!(base[M - 1] + len <= self.val.len());
        for q in 0..len {
            let j = self.col[k0 + q] as usize;
            // SAFETY: row r + t has as many entries as row r, inside val (checked above)
            let a: [f64; M] = std::array::from_fn(|t| unsafe { *self.val.get_unchecked(base[t] + q) });
            let (q0, q1) = (b.ptr[j] as usize, b.ptr[j + 1] as usize);
            for (&c, &v) in b.col[q0..q1].iter().zip(&b.val[q0..q1]) {
                // SAFETY: b's columns are under b.cols; mark is that long, and acc GROUP times that
                unsafe {
                    let mk = s.mark.get_unchecked_mut(c as usize);
                    let acc = s.acc.as_mut_ptr().add(M * c as usize);
                    if *mk != tag {
                        *mk = tag;
                        for t in 0..M {
                            *acc.add(t) = 0.0;
                        }
                        s.cols.push(c);
                    }
                    for t in 0..M {
                        *acc.add(t) += a[t] * v;
                    }
                }
            }
        }
        s.cols.sort_unstable();
        for t in 0..M {
            let Some((p, f)) = plus else {
                for &c in &s.cols {
                    s.col.push(c);
                    s.val.push(s.acc[M * c as usize + t]);
                }
                s.len.push(s.cols.len() as u32);
                continue;
            };
            // merged with p's row in column order: p's entry, f times the product's, or both added
            let (row, f) = (r + t, f[r + t]);
            let (mut i, ie, mut j) = (p.ptr[row] as usize, p.ptr[row + 1] as usize, 0);
            let mut n = 0;
            while i < ie || j < s.cols.len() {
                let ci = if i < ie { p.col[i] } else { u32::MAX };
                let cj = if j < s.cols.len() { s.cols[j] } else { u32::MAX };
                let (c, v) = if ci < cj {
                    i += 1;
                    (ci, p.val[i - 1])
                } else if cj < ci {
                    j += 1;
                    (cj, f * s.acc[M * cj as usize + t])
                } else {
                    i += 1;
                    j += 1;
                    (ci, p.val[i - 1] + f * s.acc[M * cj as usize + t])
                };
                s.col.push(c);
                s.val.push(v);
                n += 1;
            }
            s.len.push(n);
        }
    }
}

/// The largest eigenvalue of D⁻¹·A (A symmetric, D its diagonal; `dinv` 0 where an unknown is held), from `steps` of
/// Lanczos on D^-½·A·D^-½ from a fixed start of mixed signs (a start of one sign is mostly the stiffness's smoothest
/// movements, which tell nothing about its top), times 1.05: within a few hundredths of it for steps of ten or so.
pub fn top(a: &dyn Fn(&[f64], &mut [f64]), dinv: &[f64], held: Option<&[bool]>, steps: usize) -> f64 {
    let n = dinv.len();
    let mut sq = vec![0.0; n];
    par::chunks(&mut sq, &|o, c| {
        for (i, x) in c.iter_mut().enumerate() {
            *x = dinv[o + i].max(0.0).sqrt();
        }
    });
    // the start: a fixed scramble of ±1 (zero where held)
    let mut v = vec![0.0; n];
    par::chunks(&mut v, &|o, c| {
        for (i, x) in c.iter_mut().enumerate() {
            let mut h = ((o + i) as u64).wrapping_mul(0x9E37_79B9_7F4A_7C15);
            h ^= h >> 31;
            h = h.wrapping_mul(0xBF58_476D_1CE4_E5B9);
            h ^= h >> 29;
            *x = if sq[o + i] == 0.0 {
                0.0
            } else if h & 1 == 0 {
                1.0
            } else {
                -1.0
            };
        }
    });
    // a count of ones, the same in any order
    let nv = par::dot(&v, &v).sqrt();
    if nv == 0.0 {
        return 1.0;
    }
    let mut sv = vec![0.0; n];
    {
        let vo = Out(v.as_mut_ptr());
        par::chunks(&mut sv, &|o, c| {
            for (i, x) in c.iter_mut().enumerate() {
                // SAFETY: the same index of v, each chunk its own
                unsafe {
                    *vo.at().add(o + i) /= nv;
                    *x = sq[o + i] * *vo.at().add(o + i);
                }
            }
        });
    }
    let mut prev = vec![0.0; n];
    let mut w = vec![0.0; n];
    let (mut alpha, mut beta) = (Vec::new(), Vec::new());
    let mut b_last = 0.0;
    // each step's passes over the vectors as few as they can be, each sum in the blocks par::dot sums in
    for _ in 0..steps.max(1) {
        a(&sv, &mut w);
        let al = {
            let (wo, v, prev) = (Out(w.as_mut_ptr()), &v, &prev);
            par::sum(n, &|s, e| {
                let mut t = 0.0;
                for i in s..e {
                    // SAFETY: block s..e's own entries of w
                    unsafe {
                        let wi = if held.is_some_and(|h| h[i]) { 0.0 } else { *wo.at().add(i) };
                        let wi = sq[i] * wi - b_last * prev[i];
                        *wo.at().add(i) = wi;
                        t += wi * v[i];
                    }
                }
                t
            })
        };
        let b = {
            let (wo, v) = (Out(w.as_mut_ptr()), &v);
            par::sum(n, &|s, e| {
                let mut t = 0.0;
                for i in s..e {
                    // SAFETY: as above
                    unsafe {
                        let wi = wo.at().add(i);
                        *wi -= al * v[i];
                        t += *wi * *wi;
                    }
                }
                t
            })
            .sqrt()
        };
        alpha.push(al);
        if b <= 1e-12 * al.abs().max(1e-300) {
            break;
        }
        beta.push(b);
        b_last = b;
        std::mem::swap(&mut prev, &mut v);
        let (vo, w) = (Out(v.as_mut_ptr()), &w);
        par::chunks(&mut sv, &|o, c| {
            for (i, x) in c.iter_mut().enumerate() {
                // SAFETY: the same index of v, each chunk its own
                unsafe {
                    *vo.at().add(o + i) = w[o + i] / b;
                    *x = sq[o + i] * *vo.at().add(o + i);
                }
            }
        });
    }
    1.05 * tridiagonal_top(&alpha, &beta)
}

/// As top, for M⁻¹·A where `prec` gives M⁻¹·r (M symmetric positive definite, nothing at held entries): Lanczos' numbers
/// from as many steps of conjugate gradients preconditioned by M, from the same start.
pub fn top_by(a: &dyn Fn(&[f64], &mut [f64]), prec: &dyn Fn(&[f64], &mut [f64]), held: Option<&[bool]>, n: usize, steps: usize) -> f64 {
    let free = |k: usize| held.is_none_or(|h| !h[k]);
    let mut r: Vec<f64> = (0..n)
        .map(|k| {
            let mut h = (k as u64).wrapping_mul(0x9E37_79B9_7F4A_7C15);
            h ^= h >> 31;
            h = h.wrapping_mul(0xBF58_476D_1CE4_E5B9);
            h ^= h >> 29;
            if !free(k) {
                0.0
            } else if h & 1 == 0 {
                1.0
            } else {
                -1.0
            }
        })
        .collect();
    let mut z = vec![0.0; n];
    prec(&r, &mut z);
    let mut p = z.clone();
    let mut q = vec![0.0; n];
    let mut rz = par::dot(&r, &z);
    let (mut alpha, mut beta) = (Vec::new(), Vec::new());
    for _ in 0..steps.max(1) {
        if !(rz > 0.0) {
            break;
        }
        a(&p, &mut q);
        for (k, x) in q.iter_mut().enumerate() {
            if !free(k) {
                *x = 0.0;
            }
        }
        let pq = par::dot(&p, &q);
        if !(pq > 0.0) {
            break;
        }
        let al = rz / pq;
        for (x, y) in r.iter_mut().zip(&q) {
            *x -= al * y;
        }
        prec(&r, &mut z);
        let rz1 = par::dot(&r, &z);
        alpha.push(al);
        let be = rz1 / rz;
        beta.push(be);
        for (x, y) in p.iter_mut().zip(&z) {
            *x = y + be * *x;
        }
        rz = rz1;
    }
    let m = alpha.len();
    if m == 0 {
        return 1.0;
    }
    // CG's α, β as Lanczos' tridiagonal: T(i, i) = 1/α_i + β_(i−1)/α_(i−1), T(i, i+1) = √β_i / α_i
    let ta: Vec<f64> = (0..m).map(|i| 1.0 / alpha[i] + if i > 0 { beta[i - 1] / alpha[i - 1] } else { 0.0 }).collect();
    let tb: Vec<f64> = (0..m - 1).map(|i| beta[i].max(0.0).sqrt() / alpha[i]).collect();
    1.05 * tridiagonal_top(&ta, &tb)
}

/// The largest eigenvalue of the symmetric tridiagonal matrix with diagonal `a` and off-diagonal `b` (b[i] between i
/// and i + 1), by bisection on the count of eigenvalues above a point (Sturm).
fn tridiagonal_top(a: &[f64], b: &[f64]) -> f64 {
    let k = a.len();
    let mut hi = f64::NEG_INFINITY;
    let mut lo = f64::INFINITY;
    for i in 0..k {
        let r = if i > 0 { b[i - 1].abs() } else { 0.0 } + if i < b.len() && i + 1 < k { b[i].abs() } else { 0.0 };
        hi = hi.max(a[i] + r);
        lo = lo.min(a[i] - r);
    }
    // how many eigenvalues are below x: the negative pivots of T − x·I
    let below = |x: f64| {
        let mut c = 0;
        let mut d = 1.0;
        for i in 0..k {
            let off = if i > 0 { b[i - 1] * b[i - 1] } else { 0.0 };
            d = a[i] - x - if i > 0 { off / d } else { 0.0 };
            if d == 0.0 {
                d = 1e-300;
            }
            if d < 0.0 {
                c += 1;
            }
        }
        c
    };
    for _ in 0..100 {
        let mid = 0.5 * (lo + hi);
        if below(mid) < k {
            lo = mid;
        } else {
            hi = mid;
        }
        if hi - lo <= 1e-10 * hi.abs() {
            break;
        }
    }
    hi
}

/// The share of the top of D⁻¹·A that Chebyshev smoothing damps: [top/RATIO, top].
pub const RATIO: f64 = 30.0;

/// Room for Chebyshev smoothing's vectors.
#[derive(Default)]
pub struct Work {
    r: Vec<f64>,
    d: Vec<f64>,
    ad: Vec<f64>,
    q: Vec<f64>,
}

/// Chebyshev smoothing of A·x = b from x (from nothing when `zero`), `degree` steps; held entries stay put.
#[allow(clippy::too_many_arguments)]
pub fn chebyshev(a: &dyn Fn(&[f64], &mut [f64]), dinv: &[f64], (lo, hi): (f64, f64), degree: usize, b: &[f64], x: &mut [f64], zero: bool, held: Option<&[bool]>, w: &mut Work) {
    let n = b.len();
    let theta = 0.5 * (hi + lo);
    let delta = 0.5 * (hi - lo);
    w.r.resize(n, 0.0);
    w.d.resize(n, 0.0);
    w.ad.resize(n, 0.0);
    let Work { r, d, ad, .. } = w;
    // a held unknown's residual is nothing, whatever `a` gives there
    let free = |k: usize| held.is_none_or(|h| !h[k]);
    if !zero {
        a(x, r);
    }
    {
        // r = b − A·x (b from nothing), and the first step, in one pass
        let (ro, xo) = (Out(r.as_mut_ptr()), Out(x.as_mut_ptr()));
        par::chunks(d, &|o, c| {
            for (i, v) in c.iter_mut().enumerate() {
                let k = o + i;
                // SAFETY: the same index of r and x, each chunk its own
                unsafe {
                    let rk = if !free(k) {
                        0.0
                    } else if zero {
                        b[k]
                    } else {
                        b[k] - *ro.at().add(k)
                    };
                    *ro.at().add(k) = rk;
                    *v = dinv[k] * rk / theta;
                    let xk = if zero { 0.0 } else { *xo.at().add(k) };
                    *xo.at().add(k) = xk + *v;
                }
            }
        });
    }
    let mut rho = delta / theta;
    for _ in 1..degree {
        a(d, ad);
        let next = 1.0 / (2.0 * theta / delta - rho);
        let (ro, xo, ad) = (Out(r.as_mut_ptr()), Out(x.as_mut_ptr()), &*ad);
        par::chunks(d, &|o, c| {
            for (i, v) in c.iter_mut().enumerate() {
                let k = o + i;
                // SAFETY: as above
                unsafe {
                    let rk = if free(k) { *ro.at().add(k) - ad[k] } else { 0.0 };
                    *ro.at().add(k) = rk;
                    *v = next * rho * *v + 2.0 * next / delta * dinv[k] * rk;
                    *xo.at().add(k) += *v;
                }
            }
        });
        rho = next;
    }
}

/// Chebyshev smoothing as chebyshev does it, with M⁻¹ (`prec`, nothing at held entries) for D⁻¹.
#[allow(clippy::too_many_arguments)]
pub fn chebyshev_by(a: &dyn Fn(&[f64], &mut [f64]), prec: &dyn Fn(&[f64], &mut [f64]), (lo, hi): (f64, f64), degree: usize, b: &[f64], x: &mut [f64], zero: bool, held: Option<&[bool]>, w: &mut Work) {
    let n = b.len();
    let theta = 0.5 * (hi + lo);
    let delta = 0.5 * (hi - lo);
    w.r.resize(n, 0.0);
    w.d.resize(n, 0.0);
    w.ad.resize(n, 0.0);
    w.q.resize(n, 0.0);
    let Work { r, d, ad, q } = w;
    let free = |k: usize| held.is_none_or(|h| !h[k]);
    if !zero {
        a(x, r);
    }
    for k in 0..n {
        r[k] = if !free(k) {
            0.0
        } else if zero {
            b[k]
        } else {
            b[k] - r[k]
        };
    }
    prec(r, q);
    for k in 0..n {
        d[k] = q[k] / theta;
        x[k] = if zero { d[k] } else { x[k] + d[k] };
    }
    let mut rho = delta / theta;
    for _ in 1..degree {
        a(d, ad);
        let next = 1.0 / (2.0 * theta / delta - rho);
        for k in 0..n {
            r[k] = if free(k) { r[k] - ad[k] } else { 0.0 };
        }
        prec(r, q);
        for k in 0..n {
            d[k] = next * rho * d[k] + 2.0 * next / delta * q[k];
            x[k] += d[k];
        }
        rho = next;
    }
}

struct Level {
    a: Csr,
    dinv: Vec<f64>,
    top: f64,
    /// to the next level's unknowns, and back
    p: Csr,
    r: Csr,
}

/// How strong a tie between two nodes must be, below the finest level, to put them in one aggregate (see aggregate
/// and Amg::new).
const STRONG: f64 = 0.04;
/// The most unknowns a level may have to be the coarsest, solved exactly.
const COARSEST: usize = 400;

/// A smoothed aggregation hierarchy, its coarsest level factored.
pub struct Amg {
    levels: Vec<Level>,
    coarse: Vec<f64>,
    nc: usize,
    pub degree: usize,
    work: Vec<(Work, Vec<f64>, Vec<f64>, Vec<f64>)>,
}

/// Rigid movements at a point (relative to the model's middle): each unknown's row of slides x, y, z, then turns
/// about x, y, z.
pub fn rigid(x: [f64; 3], c: usize) -> [f64; 6] {
    let (px, py, pz) = (x[0], x[1], x[2]);
    match c {
        0 => [1.0, 0.0, 0.0, 0.0, pz, -py],
        1 => [0.0, 1.0, 0.0, -pz, 0.0, px],
        _ => [0.0, 0.0, 1.0, py, -px, 0.0],
    }
}

impl Amg {
    /// The hierarchy over A, whose unknown i belongs to node `node[i]` (of `nodes`), with the rigid movements' rows `b`.
    pub fn new(a: Csr, node: Vec<u32>, nodes: usize, b: Vec<[f64; 6]>, degree: usize) -> Amg {
        Amg::held(a, node, nodes, b, degree, None)
    }

    /// As new, with groups of nodes that A does not hold but something outside it does (Outside), their stiffness put
    /// on the coarsest level.
    pub fn held(a: Csr, node: Vec<u32>, nodes: usize, b: Vec<[f64; 6]>, degree: usize, outside: Option<Outside>) -> Amg {
        let mut levels = Vec::new();
        let (mut a, mut node, mut nodes, mut b) = (a, node, nodes, b);
        // each node's group, carried to the aggregates it makes
        let mut group = outside.as_ref().map(|o| o.group.clone());
        let mut strong = false;
        loop {
            let n = a.rows;
            if n <= COARSEST || levels.len() >= 12 {
                break;
            }
            let (mut agg, mut count) = aggregate(&a, &node, nodes, if strong { STRONG } else { 0.0 });
            let (mut pt, mut cnode, mut cb) = tentative(&node, &agg, count, &b);
            // A coarse level's ties reach two rings out, and aggregates of all of them take some forty nodes. Where
            // that makes the next level the coarsest (solved exactly) it does no harm, but where the next would be
            // coarsened again the levels shrink too fast: a bar of 565,000 elements took 34 iterations where 150,000
            // took 16. From there on only the strong ties make aggregates (15 iterations).
            if !levels.is_empty() && !strong && pt.cols > COARSEST {
                strong = true;
                (agg, count) = aggregate(&a, &node, nodes, STRONG);
                (pt, cnode, cb) = tentative(&node, &agg, count, &b);
            }
            if pt.cols as f64 > 0.8 * n as f64 {
                break;
            }
            // (an aggregate is a node and nodes tied to it, so all of one group)
            if let Some(g) = group.as_mut() {
                let mut cg = vec![u32::MAX; count];
                for (i, &k) in agg.iter().enumerate() {
                    cg[k as usize] = g[i];
                }
                *g = cg;
            }
            a.group();
            let d = a.diag();
            let dinv: Vec<f64> = d.iter().map(|&v| if v > 0.0 { 1.0 / v } else { 0.0 }).collect();
            let am = |x: &[f64], y: &mut [f64]| a.matvec(x, y);
            let t = top(&am, &dinv, None, 12);
            // P = (I − ω·D⁻¹·A)·P_tent, ω = 4/3 over the top
            let omega = 4.0 / 3.0 / t;
            let scale: Vec<f64> = dinv.iter().map(|&d| -omega * d).collect();
            let mut p = a.smooth(&pt, &scale);
            let mut r = p.transpose();
            let ap = a.matmul(&p);
            let ac = r.matmul(&ap);
            p.group();
            r.group();
            levels.push(Level { a, dinv, top: t, p, r });
            a = ac;
            node = cnode;
            nodes = count;
            b = cb;
        }
        let nc = a.rows;
        let mut coarse = dense(&a);
        if let (Some(o), Some(g)) = (&outside, &group) {
            let per: Vec<u32> = node.iter().map(|&k| g[k as usize]).collect();
            stiffen(&mut coarse, nc, &per, &b, o.groups, &o.e);
        }
        factor(&mut coarse, nc);
        let work = (0..=levels.len()).map(|_| (Work::default(), Vec::new(), Vec::new(), Vec::new())).collect();
        Amg { levels, coarse, nc, degree, work }
    }

    /// The unknowns on each level, finest first.
    pub fn sizes(&self) -> Vec<usize> {
        let mut s: Vec<usize> = self.levels.iter().map(|l| l.a.rows).collect();
        s.push(self.nc);
        s
    }

    /// x ≈ A⁻¹·b: one V-cycle from nothing.
    pub fn cycle(&mut self, b: &[f64], x: &mut [f64]) {
        self.cycle_at(0, b, x);
    }

    fn cycle_at(&mut self, l: usize, b: &[f64], x: &mut [f64]) {
        if l == self.levels.len() {
            x.copy_from_slice(b);
            solve_cholesky(&self.coarse, self.nc, x);
            return;
        }
        let deg = self.degree;
        let (mut w, mut res, mut bc, mut xc) = std::mem::take(&mut self.work[l]);
        {
            let lev = &self.levels[l];
            let am = |u: &[f64], y: &mut [f64]| lev.a.matvec(u, y);
            chebyshev(&am, &lev.dinv, (lev.top / RATIO, lev.top), deg, b, x, true, None, &mut w);
            res.resize(b.len(), 0.0);
            lev.a.matvec(x, &mut res);
            par::chunks(&mut res, &|o, c| {
                for (i, v) in c.iter_mut().enumerate() {
                    *v = b[o + i] - *v;
                }
            });
            bc.resize(lev.r.rows, 0.0);
            lev.r.matvec(&res, &mut bc);
            xc.resize(lev.r.rows, 0.0);
        }
        self.cycle_at(l + 1, &bc, &mut xc);
        {
            let lev = &self.levels[l];
            lev.p.matvec(&xc, &mut res);
            let res = &res;
            par::chunks(x, &|o, c| {
                for (i, v) in c.iter_mut().enumerate() {
                    *v += res[o + i];
                }
            });
            let am = |u: &[f64], y: &mut [f64]| lev.a.matvec(u, y);
            chebyshev(&am, &lev.dinv, (lev.top / RATIO, lev.top), deg, b, x, false, None, &mut w);
        }
        self.work[l] = (w, res, bc, xc);
    }
}

/// Nodes into aggregates (each a node and the nodes next to it, then the rest joined to a neighbour's): each node's
/// aggregate and how many. With theta, a node's neighbours are those it is strongly tied to (see below). The
/// neighbours are found on the threads; the grouping, in order, on one.
fn aggregate(a: &Csr, node: &[u32], nodes: usize, theta: f64) -> (Vec<u32>, usize) {
    // each node's rows
    let mut first = vec![0u32; nodes + 1];
    for &n in node {
        first[n as usize + 1] += 1;
    }
    for v in 0..nodes {
        first[v + 1] += first[v];
    }
    let mut rows_of = vec![0u32; a.rows];
    let mut fill = first.clone();
    for (r, &n) in node.iter().enumerate() {
        rows_of[fill[n as usize] as usize] = r as u32;
        fill[n as usize] += 1;
    }
    // each node's own block's size (its squared Frobenius norm), for how strong its ties are
    let mut own = vec![0.0f64; nodes];
    if theta > 0.0 {
        par::chunks(&mut own, &|o, c| {
            for (i, s) in c.iter_mut().enumerate() {
                let v = o + i;
                let mut t = 0.0;
                for &r in &rows_of[first[v] as usize..first[v + 1] as usize] {
                    let r = r as usize;
                    for k in a.ptr[r] as usize..a.ptr[r + 1] as usize {
                        if node[a.col[k] as usize] as usize == v {
                            t += a.val[k] * a.val[k];
                        }
                    }
                }
                *s = t;
            }
        });
    }
    let own = &own;
    // the nodes' neighbours, from the matrix's entries, each node's in order: each piece of nodes into lists of its
    // own, then joined. With theta, only the strong ties: a block of ties to a neighbour at least theta of the
    // geometric mean of the two nodes' own blocks (Frobenius norms; theta 0 keeps every tie).
    let p = par::pieces_for(nodes);
    let mut outs: Vec<(Vec<u32>, Vec<u32>)> = vec![(Vec::new(), Vec::new()); p];
    let oo = Out(outs.as_mut_ptr());
    par::each_piece(p, &|t| {
        let (mut len, mut list, mut nb) = (Vec::new(), Vec::new(), Vec::new());
        // each neighbour's ties summed in a row as long as the nodes (its entries marked, so cleared as used)
        let (mut tie, mut met) = (vec![0.0f64; nodes], vec![false; nodes]);
        par::blocks(nodes * t / p, nodes * (t + 1) / p, 1024, &mut |v0, v1| {
            for v in v0..v1 {
                nb.clear();
                for &r in &rows_of[first[v] as usize..first[v + 1] as usize] {
                    let r = r as usize;
                    for k in a.ptr[r] as usize..a.ptr[r + 1] as usize {
                        let w = node[a.col[k] as usize];
                        if w as usize != v && a.val[k] != 0.0 {
                            let w = w as usize;
                            if !met[w] {
                                met[w] = true;
                                tie[w] = 0.0;
                                nb.push(w as u32);
                            }
                            tie[w] += a.val[k] * a.val[k];
                        }
                    }
                }
                nb.sort_unstable();
                let before = list.len();
                for &w in &nb {
                    let w = w as usize;
                    met[w] = false;
                    if theta == 0.0 || tie[w] >= theta * theta * (own[v] * own[w]).sqrt() {
                        list.push(w as u32);
                    }
                }
                len.push((list.len() - before) as u32);
            }
        });
        // SAFETY: piece t writes only its own entry
        unsafe { *oo.at().add(t) = (len, list) };
    });
    let mut start = vec![0u32; nodes + 1];
    let mut nbs: Vec<u32> = Vec::with_capacity(outs.iter().map(|o| o.1.len()).sum());
    let mut v = 0;
    for (len, list) in outs {
        for l in len {
            start[v + 1] = start[v] + l;
            v += 1;
        }
        nbs.extend(list);
    }
    let nb = |v: usize| &nbs[start[v] as usize..start[v + 1] as usize];
    const NO: u32 = u32::MAX;
    let mut agg = vec![NO; nodes];
    let mut count = 0u32;
    for i in 0..nodes {
        if agg[i] == NO && nb(i).iter().all(|&j| agg[j as usize] == NO) {
            agg[i] = count;
            for &j in nb(i) {
                agg[j as usize] = count;
            }
            count += 1;
        }
    }
    let first = agg.clone();
    for i in 0..nodes {
        if agg[i] == NO {
            if let Some(&j) = nb(i).iter().find(|&&j| first[j as usize] != NO) {
                agg[i] = first[j as usize];
            }
        }
    }
    for i in 0..nodes {
        if agg[i] == NO {
            agg[i] = count;
            for &j in nb(i) {
                if agg[j as usize] == NO {
                    agg[j as usize] = count;
                }
            }
            count += 1;
        }
    }
    (agg, count as usize)
}

/// The tentative step from aggregates to nodes: each aggregate's rigid movements made orthonormal over its unknowns
/// (those that add nothing new dropped), the aggregates on the threads. Returns it, each coarse unknown's aggregate,
/// and the coarse rigid rows.
fn tentative(node: &[u32], agg: &[u32], count: usize, b: &[[f64; 6]]) -> (Csr, Vec<u32>, Vec<[f64; 6]>) {
    let n = node.len();
    // each aggregate's unknowns, in order, and each unknown's place among them
    let mut first = vec![0u32; count + 1];
    for i in 0..n {
        first[agg[node[i] as usize] as usize + 1] += 1;
    }
    for g in 0..count {
        first[g + 1] += first[g];
    }
    let mut members = vec![0u32; n];
    let mut local = vec![0u32; n];
    let mut fill = first.clone();
    for i in 0..n {
        let g = agg[node[i] as usize] as usize;
        members[fill[g] as usize] = i as u32;
        local[i] = fill[g] - first[g];
        fill[g] += 1;
    }
    // per aggregate: its orthonormal columns (6 numbers a member, the columns kept first), R's rows, how many kept
    let mut qv = vec![0.0; 6 * n];
    let mut rv = vec![[0.0; 6]; 6 * count];
    let mut kept = vec![0u8; count];
    {
        let (qo, ro, ko) = (Out(qv.as_mut_ptr()), Out(rv.as_mut_ptr()), Out(kept.as_mut_ptr()));
        par::ranges(count, 64, &|g0, g1| {
            for g in g0..g1 {
                let at = first[g] as usize;
                let rows = &members[at..first[g + 1] as usize];
                let m = rows.len();
                // columns of the aggregate's rigid movements, made orthonormal in turn
                let mut q: Vec<Vec<f64>> = Vec::new();
                let mut rr: Vec<[f64; 6]> = Vec::new();
                for c in 0..6 {
                    let mut v: Vec<f64> = rows.iter().map(|&i| b[i as usize][c]).collect();
                    let n0 = v.iter().map(|x| x * x).sum::<f64>().sqrt();
                    let mut coef = [0.0; 6];
                    for (k, qk) in q.iter().enumerate() {
                        let d: f64 = qk.iter().zip(&v).map(|(a, b)| a * b).sum();
                        for i in 0..m {
                            v[i] -= d * qk[i];
                        }
                        coef[k] = d;
                    }
                    let nv = v.iter().map(|x| x * x).sum::<f64>().sqrt();
                    // R's column c: the coefficients on the columns kept so far, and this one's own length if kept
                    if nv > 1e-8 * n0.max(1e-300) && q.len() < m {
                        for x in v.iter_mut() {
                            *x /= nv;
                        }
                        coef[q.len()] = nv;
                        q.push(v);
                    }
                    for (k, row) in rr.iter_mut().enumerate() {
                        row[c] = coef[k];
                    }
                    if rr.len() < q.len() {
                        let mut row = [0.0; 6];
                        row[c] = coef[q.len() - 1];
                        rr.push(row);
                    }
                }
                // SAFETY: aggregate g's members' numbers, its rows of R and its count are its own
                unsafe {
                    for (k, qk) in q.iter().enumerate() {
                        for (i, &x) in qk.iter().enumerate() {
                            *qo.at().add(6 * (at + i) + k) = x;
                        }
                    }
                    for (k, row) in rr.iter().enumerate() {
                        *ro.at().add(6 * g + k) = *row;
                    }
                    *ko.at().add(g) = q.len() as u8;
                }
            }
        });
    }
    // the coarse unknowns: each aggregate's kept columns in turn
    let mut cstart = vec![0u32; count + 1];
    for g in 0..count {
        cstart[g + 1] = cstart[g] + kept[g] as u32;
    }
    let cols = cstart[count] as usize;
    let mut cnode = Vec::with_capacity(cols);
    let mut cb = Vec::with_capacity(cols);
    for g in 0..count {
        for k in 0..kept[g] as usize {
            cnode.push(g as u32);
            cb.push(rv[6 * g + k]);
        }
    }
    // unknown i's row: its aggregate's columns where its number is not zero
    let entry = |i: usize, out: &mut dyn FnMut(u32, f64)| {
        let g = agg[node[i] as usize] as usize;
        let at = 6 * (first[g] + local[i]) as usize;
        for k in 0..kept[g] as usize {
            if qv[at + k] != 0.0 {
                out(cstart[g] + k as u32, qv[at + k]);
            }
        }
    };
    let mut ptr = vec![0u32; n + 1];
    par::chunks(&mut ptr[1..], &|o, c| {
        for (j, l) in c.iter_mut().enumerate() {
            entry(o + j, &mut |_, _| *l += 1);
        }
    });
    for i in 0..n {
        ptr[i + 1] += ptr[i];
    }
    let nnz = ptr[n] as usize;
    // (into room not cleared first: every row's places are written, as many as counted above)
    let mut p = Csr { rows: n, cols, ptr, col: Vec::with_capacity(nnz), val: Vec::with_capacity(nnz), run: Vec::new() };
    {
        let (co, vo, ptr) = (Out(p.col.as_mut_ptr()), Out(p.val.as_mut_ptr()), &p.ptr);
        par::ranges(n, 4096, &|a, e| {
            for i in a..e {
                let mut o = ptr[i] as usize;
                entry(i, &mut |c, v| {
                    // SAFETY: row i's places are its own, inside the room made
                    unsafe {
                        co.at().add(o).write(c);
                        vo.at().add(o).write(v);
                    }
                    o += 1;
                });
            }
        });
    }
    // SAFETY: every place is written
    unsafe {
        p.col.set_len(nnz);
        p.val.set_len(nnz);
    }
    (p, cnode, cb)
}

/// A, dense (n × n, row by row).
fn dense(a: &Csr) -> Vec<f64> {
    let n = a.rows;
    let mut l = vec![0.0; n * n];
    for r in 0..n {
        for k in a.ptr[r] as usize..a.ptr[r + 1] as usize {
            l[r * n + a.col[k] as usize] = a.val[k];
        }
    }
    l
}

/// Groups of a model's nodes whose rigid movements the model does not hold but something outside it does (thin walls
/// joined to the parts, tet::joined): per node its group (u32::MAX: none), how many groups, and the stiffness of their
/// rigid movements, E = Wᵀ·A·W over the whole of what holds them (6 a group, row by row; W's movements about the same
/// middle as the rows of b given to Amg::held).
pub struct Outside {
    pub group: Vec<u32>,
    pub groups: usize,
    pub e: Vec<f64>,
}

/// Puts the groups' stiffness E on the coarsest level (l, dense, n unknowns; `group` per unknown). There a group's
/// rigid movements are B_g, its unknowns' rows of b (the rest none), and B_g·M_gh·B_hᵀ with M_gh = G_g⁻¹·E_gh·G_h⁻¹,
/// G_g = B_gᵀ·B_g, gives the movement B_g·c the stiffness cᵀ·E_gg·c on top of the level's own: none where the level
/// does not hold the group, which left alone takes a pivot of nothing as a tiny one and its movement as huge.
fn stiffen(l: &mut [f64], n: usize, group: &[u32], b: &[[f64; 6]], groups: usize, e: &[f64]) {
    let m6 = 6 * groups;
    let mut gm = vec![[[0.0; 6]; 6]; groups];
    for i in 0..n {
        if let Some(m) = gm.get_mut(group[i] as usize) {
            for p in 0..6 {
                for q in 0..6 {
                    m[p][q] += b[i][p] * b[i][q];
                }
            }
        }
    }
    let gi: Vec<Option<[[f64; 6]; 6]>> = gm.into_iter().map(super::joined::inverse6).collect();
    let mut m = vec![0.0; m6 * m6];
    for g in 0..groups {
        for h in 0..groups {
            let (Some(a), Some(c)) = (&gi[g], &gi[h]) else { continue };
            for p in 0..6 {
                for q in 0..6 {
                    let mut s = 0.0;
                    for r in 0..6 {
                        for t in 0..6 {
                            s += a[p][r] * e[(6 * g + r) * m6 + 6 * h + t] * c[t][q];
                        }
                    }
                    m[(6 * g + p) * m6 + 6 * h + q] = s;
                }
            }
        }
    }
    // per unknown of a group: its row of B·M, then times each unknown's row of b
    let mut bm = vec![0.0; m6];
    for i in 0..n {
        let g = group[i] as usize;
        if g >= groups {
            continue;
        }
        for (col, v) in bm.iter_mut().enumerate() {
            *v = (0..6).map(|p| b[i][p] * m[(6 * g + p) * m6 + col]).sum();
        }
        for j in 0..n {
            let h = group[j] as usize;
            if h < groups {
                l[i * n + j] += (0..6).map(|q| bm[6 * h + q] * b[j][q]).sum::<f64>();
            }
        }
    }
}

/// The lower triangle of A = L·Lᵀ in place (l: A dense, n × n), a pivot that is not positive taken as a tiny one: a
/// movement nothing holds.
fn factor(l: &mut [f64], n: usize) {
    let big = (0..n).map(|i| l[i * n + i]).fold(0.0, f64::max);
    for j in 0..n {
        let mut d = l[j * n + j];
        for k in 0..j {
            d -= l[j * n + k] * l[j * n + k];
        }
        let d = if d > 1e-12 * big { d.sqrt() } else { (1e-12 * big).max(1e-300).sqrt() };
        l[j * n + j] = d;
        for i in j + 1..n {
            let mut s = l[i * n + j];
            for k in 0..j {
                s -= l[i * n + k] * l[j * n + k];
            }
            l[i * n + j] = s / d;
        }
    }
}

fn solve_cholesky(l: &[f64], n: usize, x: &mut [f64]) {
    for i in 0..n {
        let mut s = x[i];
        for k in 0..i {
            s -= l[i * n + k] * x[k];
        }
        x[i] = s / l[i * n + i];
    }
    for i in (0..n).rev() {
        let mut s = x[i];
        for k in i + 1..n {
            s -= l[k * n + i] * x[k];
        }
        x[i] = s / l[i * n + i];
    }
}
