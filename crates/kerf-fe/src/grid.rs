//! The grids of the multigrid solve, as src/analysis/fe/solver.ts makes and uses them, step for step and sum for
//! sum (every sum taken in the same order, no fused multiply-add), so the two give the same numbers to the last bit.
//!
//! A level is a box of nx × ny × nz voxel cells with a node at every corner, three unknowns a node (x, y, z), node n
//! = i + NX·(j + NY·k). Each cell in use is an element: E·fill times one element matrix shared by all the cells of
//! its group. Coarser levels merge cells in pairs along some axes; their stiffness is re-discretised from the merged
//! cells (they only precondition).
//!
//! The conjugate gradients and their product on the fine level work in f64; the multigrid's own vectors are f32
//! (`Real`), as the TypeScript keeps them in Float32Arrays: the V-cycle only preconditions, and its element products,
//! most of the solve's time, run about 1.7 times as fast in single precision.

use crate::element::{blocks, element};
use crate::pool::{self, Out};

/// Elements of a level that share one element matrix.
#[derive(Clone, Debug)]
pub struct Group {
    /// 24×24 stiffness for E = 1, row by row
    pub k: Vec<f64>,
    /// the same, column by column: the product works down a column at a time, each row's sum still taken from
    /// column 0 to 23 as the generated TypeScript takes it, so it gives the same numbers four or more rows at once
    pub kt: Vec<f64>,
    /// kt rounded to single precision, for the multigrid's products
    pub kt32: Vec<f32>,
    /// k in the basis of the box's mirror symmetries (element::blocks): eight 3×3 blocks, which give the product in
    /// a quarter of the arithmetic; None for a matrix they do not give
    pub blocks: Option<[f64; 72]>,
    /// the blocks rounded to single precision
    pub blocks32: Option<[f32; 72]>,
    pub kdiag: Vec<f64>,
    /// node index of each element's (0,0,0) corner
    pub act: Vec<u32>,
    /// E·fill of each element
    pub stiff: Vec<f64>,
}

impl Group {
    pub fn new(k: Vec<f64>, kdiag: Vec<f64>, act: Vec<u32>, stiff: Vec<f64>) -> Group {
        let mut kt = vec![0.0; 576];
        for r in 0..24 {
            for c in 0..24 {
                kt[c * 24 + r] = k[r * 24 + c];
            }
        }
        let kt32 = kt.iter().map(|&v| v as f32).collect();
        let blocks = blocks(&k);
        let blocks32 = blocks.map(|m| m.map(|v| v as f32));
        Group { k, kt, kt32, blocks, blocks32, kdiag, act, stiff }
    }
}

/// Springs from nodes to the ground: a symmetric 3×3 stiffness per node, as (xx, yy, zz, xy, yz, zx), N/mm.
#[derive(Clone, Debug, Default)]
pub struct Springs {
    pub node: Vec<u32>,
    /// 6 per node
    pub k: Vec<f64>,
}

/// Elements whose class c ≥ 1 (cls[e]) use mats[c − 1] (24×24 and its diagonal) instead of the isotropic element.
pub struct Classes<'a> {
    pub cls: &'a [u8],
    pub mats: Vec<(Vec<f64>, Vec<f64>)>,
}

#[derive(Clone, Debug)]
pub struct Level {
    /// element counts
    pub nx: usize,
    pub ny: usize,
    pub nz: usize,
    /// node counts (n + 1)
    pub nxn: usize,
    pub nyn: usize,
    pub nzn: usize,
    /// element side lengths
    pub dims: [f64; 3],
    /// the isotropic elements first (perhaps none), then each class with elements, in class order
    pub groups: Vec<Group>,
    /// E·fill of every cell, 0 where empty
    pub dense: Vec<f64>,
    /// per dof: 1 when held by a support
    pub bc: Vec<u8>,
    pub springs: Option<Springs>,
    /// nodes smoothed as a 3×3 block (springs couple their directions), and each block's inverse, 9 each
    pub block_node: Vec<u32>,
    pub block_inv: Vec<f64>,
    /// per dof: 1 when solved for (on an element, not held)
    pub free: Vec<u8>,
    pub fixed: Vec<u32>,
    pub inv_diag: Vec<f64>,
    /// 4/(3b), b = 1.1 λ: the top of D⁻¹K's spectrum, which the smoother works over (as a Jacobi damping)
    pub omega: f64,
    /// how this level was made from the finer one: 1 = cells merged in pairs along that axis
    pub shift: [u32; 3],
    /// how its work is split across the pool's threads
    pub split: Split,
    /// the dofs in use (on a node of an element in use, or of a spring) as ranges of dofs, in order, merged where they
    /// meet; every vector of the solve is 0 elsewhere, so the steps on single dofs run over these alone
    pub runs: Vec<[usize; 2]>,
    /// how many dofs in use come before each run
    pub run_at: Vec<usize>,
    // the multigrid's vectors, in single precision
    pub r: Vec<f32>,
    pub x: Vec<f32>,
    pub t: Vec<f32>,
    pub s: Vec<f32>,
}

/// The precision a vector of the solve is kept in: f64 for the conjugate gradients and the fine product they take,
/// f32 for the multigrid's vectors. Every step works in f64 and rounds once to the vector's precision as it stores a
/// number (as the TypeScript's Float32Array stores round), except the element product, which works in the vectors'
/// own precision (Math.fround at every step in the TypeScript): that is where single precision saves time.
pub trait Real: Copy + Default + PartialEq + Send + Sync + 'static + std::ops::Add<Output = Self> + std::ops::Sub<Output = Self> + std::ops::Mul<Output = Self> {
    const ZERO: Self;
    /// v rounded to this precision (to nearest, ties to even, as a Float32Array store rounds it)
    fn of(v: f64) -> Self;
    /// the same number as an f64 (exactly)
    fn wide(self) -> f64;
    /// the group's element matrix column by column, in this precision
    fn kt(g: &Group) -> &[Self];
    /// the group's element matrix as mirror-symmetry blocks (Group::blocks), in this precision, if it has them
    fn blocks(g: &Group) -> Option<&[Self; 72]>;
    /// ebe_part's work by the blocks m from element lo on, as far as it goes in explicit WebAssembly vectors (four
    /// single-precision or two double-precision elements a vector); the first element it left. (Elsewhere none.)
    ///
    /// # Safety
    /// As ebe_part's.
    #[allow(clippy::too_many_arguments)]
    unsafe fn blocks_simd(m: &[Self; 72], g: &Group, nxn: usize, nxy: usize, lo: usize, mid: usize, hi: usize, x: &[Self], y: *mut Self, held: *mut Self) -> usize;
    /// t = K·u for one element, each row's sum taken left to right in this precision, each product rounded before it
    /// is added
    fn rows(kt: &[Self], u: &[Self; 24], t: &mut [Self; 24]);
}

impl Real for f64 {
    const ZERO: f64 = 0.0;
    #[inline(always)]
    fn of(v: f64) -> f64 {
        v
    }
    #[inline(always)]
    fn wide(self) -> f64 {
        self
    }
    #[inline(always)]
    fn kt(g: &Group) -> &[f64] {
        &g.kt
    }
    #[inline(always)]
    fn blocks(g: &Group) -> Option<&[f64; 72]> {
        g.blocks.as_ref()
    }
    #[inline(always)]
    unsafe fn blocks_simd(m: &[f64; 72], g: &Group, nxn: usize, nxy: usize, lo: usize, mid: usize, hi: usize, x: &[f64], y: *mut f64, held: *mut f64) -> usize {
        #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
        return simd::blocks64(m, g, nxn, nxy, lo, mid, hi, x, y, held);
        #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
        {
            let _ = (m, g, nxn, nxy, mid, hi, x, y, held);
            lo
        }
    }
    #[inline(always)]
    fn rows(kt: &[f64], u: &[f64; 24], t: &mut [f64; 24]) {
        rows64(kt, u, t)
    }
}

impl Real for f32 {
    const ZERO: f32 = 0.0;
    #[inline(always)]
    fn of(v: f64) -> f32 {
        v as f32
    }
    #[inline(always)]
    fn wide(self) -> f64 {
        self as f64
    }
    #[inline(always)]
    fn kt(g: &Group) -> &[f32] {
        &g.kt32
    }
    #[inline(always)]
    fn blocks(g: &Group) -> Option<&[f32; 72]> {
        g.blocks32.as_ref()
    }
    #[inline(always)]
    unsafe fn blocks_simd(m: &[f32; 72], g: &Group, nxn: usize, nxy: usize, lo: usize, mid: usize, hi: usize, x: &[f32], y: *mut f32, held: *mut f32) -> usize {
        #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
        return simd::blocks32(m, g, nxn, nxy, lo, mid, hi, x, y, held);
        #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
        {
            let _ = (m, g, nxn, nxy, mid, hi, x, y, held);
            lo
        }
    }
    #[inline(always)]
    fn rows(kt: &[f32], u: &[f32; 24], t: &mut [f32; 24]) {
        rows32(kt, u, t)
    }
}

/// How a level's work is split across the pool's threads (pool.rs): slabs of whole cell planes with about as many
/// elements each, and where each group's elements start and end in each slab.
#[derive(Clone, Debug, Default)]
pub struct Split {
    /// slab s is cell planes planes[s]..planes[s + 1] (perhaps none)
    pub planes: Vec<usize>,
    /// per group, per slab: its first element, the first past the slab's first cell plane, and the first past the slab
    pub ranges: Vec<Vec<[usize; 3]>>,
}

impl Split {
    /// How many pieces the level's work is split into (1: not split).
    pub fn pieces(&self) -> usize {
        self.planes.len().saturating_sub(1).max(1)
    }
}

/// The split of nz cell planes for n threads: each slab's planes hold about 1/n of the elements.
pub fn split_for(nz: usize, nxy: usize, groups: &[Group], n: usize) -> Split {
    if n <= 1 || nz == 0 {
        return Split::default();
    }
    let mut per = vec![0usize; nz];
    for g in groups {
        for &n0 in &g.act {
            per[(n0 as usize / nxy).min(nz - 1)] += 1;
        }
    }
    let total: usize = per.iter().sum();
    let mut planes = vec![0];
    let mut acc = 0;
    for (k, &c) in per.iter().enumerate() {
        acc += c;
        while planes.len() < n && acc * n >= total * planes.len() && k + 1 < nz {
            planes.push(k + 1);
        }
    }
    while planes.len() < n {
        planes.push(nz);
    }
    planes.push(nz);
    let ranges = groups
        .iter()
        .map(|g| {
            let at = |k: usize| g.act.partition_point(|&n0| (n0 as usize) < k * nxy);
            (0..n).map(|t| [at(planes[t]), at((planes[t] + 1).min(planes[t + 1])), at(planes[t + 1])]).collect()
        })
        .collect();
    Split { planes, ranges }
}

/// Corner offsets in node index for corner a = dx + 2dy + 4dz.
pub fn offsets(nxn: usize, nyn: usize) -> [usize; 8] {
    let nxy = nxn * nyn;
    [0, 1, nxn, nxn + 1, nxy, nxy + 1, nxy + nxn, nxy + nxn + 1]
}

impl Level {
    pub fn nodes(&self) -> usize {
        self.nxn * self.nyn * self.nzn
    }
    pub fn dofs(&self) -> usize {
        3 * self.nodes()
    }
    /// How many dofs are in use.
    pub fn in_use(&self) -> usize {
        self.runs.last().map_or(0, |r| self.run_at[self.run_at.len() - 1] + r[1] - r[0])
    }
    /// Piece p of n of the dofs, as a range of dofs with about as many in use as each other piece's.
    pub fn piece(&self, p: usize, n: usize) -> (usize, usize) {
        let total = self.in_use();
        let at = |s: usize| {
            if s >= total {
                return self.dofs();
            }
            let i = self.run_at.partition_point(|&c| c <= s) - 1;
            self.runs[i][0] + (s - self.run_at[i])
        };
        (if p == 0 { 0 } else { at(total * p / n) }, if p + 1 >= n { self.dofs() } else { at(total * (p + 1) / n) })
    }
    /// piece(p, n) at whole nodes (each end moved back to its node's first dof), for work done a node at a time.
    pub fn node_piece(&self, p: usize, n: usize) -> (usize, usize) {
        let (a, b) = self.piece(p, n);
        (a - a % 3, b - b % 3)
    }
    /// How many pieces the level's work goes in now: the pool's threads where the level is split for them, else 1.
    pub fn pieces_now(&self) -> usize {
        if threaded(self) {
            self.split.pieces()
        } else {
            1
        }
    }
    /// f(a, b) for each run of dofs in use, in order: on the pool's threads (a piece each) where the level is split for
    /// them, for steps on single dofs, whose order does not matter.
    pub fn each_run(&self, f: &(dyn Fn(usize, usize) + Sync)) {
        let pieces = self.pieces_now();
        if pieces > 1 {
            pool::each(pieces, &|p| {
                let (lo, hi) = self.piece(p, pieces);
                for (a, b) in runs_in(&self.runs, lo, hi) {
                    f(a, b);
                }
            });
        } else {
            for r in &self.runs {
                f(r[0], r[1]);
            }
        }
    }
}

/// The parts of `runs` inside dofs lo..hi, in order.
#[inline]
pub fn runs_in(runs: &[[usize; 2]], lo: usize, hi: usize) -> impl Iterator<Item = (usize, usize)> + '_ {
    let first = runs.partition_point(|r| r[1] <= lo);
    runs[first..].iter().take_while(move |r| r[0] < hi).map(move |r| (r[0].max(lo), r[1].min(hi)))
}

/// The runs of dofs of the nodes marked in `on`, and how many dofs in use come before each.
fn runs_of(on: &[u8]) -> (Vec<[usize; 2]>, Vec<usize>) {
    let mut runs: Vec<[usize; 2]> = Vec::new();
    let mut at = Vec::new();
    let mut count = 0;
    for (n, &o) in on.iter().enumerate() {
        if o == 0 {
            continue;
        }
        match runs.last_mut() {
            Some(r) if r[1] == 3 * n => r[1] += 3,
            _ => {
                at.push(count);
                runs.push([3 * n, 3 * n + 3]);
            }
        }
        count += 3;
    }
    (runs, at)
}

/// A grid level (makeLevel). Classes, where given, apply to this level only: coarser levels re-discretise every
/// element as isotropic.
#[allow(clippy::too_many_arguments)]
pub fn make_level(nx: usize, ny: usize, nz: usize, dims: [f64; 3], nu: f64, dense: Vec<f64>, bc: Vec<u8>, shift: [u32; 3], classes: Option<Classes>, springs: Option<Springs>) -> Level {
    let (nxn, nyn, nzn) = (nx + 1, ny + 1, nz + 1);
    let nn = nxn * nyn * nzn;
    let nc = classes.as_ref().map_or(1, |c| c.mats.len() + 1);
    let class_of = |e: usize| classes.as_ref().map_or(0, |c| c.cls[e] as usize);
    let mut counts = vec![0usize; nc];
    for (e, &d) in dense.iter().enumerate() {
        if d > 0.0 {
            counts[class_of(e)] += 1;
        }
    }
    let mut acts: Vec<Vec<u32>> = counts.iter().map(|&c| Vec::with_capacity(c)).collect();
    let mut stiffs: Vec<Vec<f64>> = counts.iter().map(|&c| Vec::with_capacity(c)).collect();
    let mut node_on = vec![0u8; nn];
    let off = offsets(nxn, nyn);
    for k in 0..nz {
        for j in 0..ny {
            for i in 0..nx {
                let e = i + nx * (j + ny * k);
                let d = dense[e];
                if !(d > 0.0) {
                    continue;
                }
                let n0 = i + nxn * (j + nyn * k);
                let c = class_of(e);
                acts[c].push(n0 as u32);
                stiffs[c].push(d);
                for &o in &off {
                    node_on[n0 + o] = 1;
                }
            }
        }
    }
    let em = element(nu, dims[0], dims[1], dims[2]);
    let mut acts = acts.into_iter();
    let mut stiffs = stiffs.into_iter();
    let mut groups = vec![Group::new(em.k, em.diag, acts.next().unwrap(), stiffs.next().unwrap())];
    if let Some(cl) = classes {
        for ((k, diag), (act, stiff)) in cl.mats.into_iter().zip(acts.zip(stiffs)) {
            if !act.is_empty() {
                groups.push(Group::new(k, diag, act, stiff));
            }
        }
    }
    let mut free = vec![0u8; 3 * nn];
    let mut fixed = Vec::new();
    for n in 0..nn {
        if node_on[n] == 0 {
            continue;
        }
        for c in 0..3 {
            if bc[3 * n + c] != 0 {
                fixed.push((3 * n + c) as u32);
            } else {
                free[3 * n + c] = 1;
            }
        }
    }
    let nd = 3 * nn;
    let split = split_for(nz, nxn * nyn, &groups, pool::threads());
    let springs = springs.filter(|s| !s.node.is_empty());
    if let Some(sp) = &springs {
        for &n in &sp.node {
            node_on[n as usize] = 1;
        }
    }
    let (runs, run_at) = runs_of(&node_on);
    Level {
        nx,
        ny,
        nz,
        nxn,
        nyn,
        nzn,
        dims,
        split,
        groups,
        dense,
        bc,
        springs,
        runs,
        run_at,
        block_node: Vec::new(),
        block_inv: Vec::new(),
        free,
        fixed,
        inv_diag: vec![0.0; nd],
        omega: 0.6,
        shift,
        r: vec![0.0; nd],
        x: vec![0.0; nd],
        t: vec![0.0; nd],
        s: vec![0.0; nd],
    }
}

/// y += stiff[e] · K · x over every element of the group (ebeProduct, or ebeProduct32 in single precision). Each row's
/// sum runs over the columns in order, with each product rounded before it is added, as the generated TypeScript has
/// it; then y adds stiff[e] (rounded to y's precision) times it, each step rounded to y's precision too.
pub fn ebe<T: Real>(g: &Group, nxn: usize, nxy: usize, x: &[T], y: &mut [T]) {
    check::<T>(g, nxn, nxy, x.len().min(y.len()));
    let n = x.len().min(y.len());
    // SAFETY: checked just above (and x no longer than y, as the products' wide reads want)
    unsafe { ebe_part(g, nxn, nxy, 0, 0, g.act.len(), &x[..n], y.as_mut_ptr(), std::ptr::null_mut()) };
}

/// Corner offsets in dofs for corner a = dx + 2dy + 4dz.
fn dof_offsets(nxn: usize, nxy: usize) -> [usize; 8] {
    [0, 3, 3 * nxn, 3 * nxn + 3, 3 * nxy, 3 * nxy + 3, 3 * (nxy + nxn), 3 * (nxy + nxn) + 3]
}

/// Every corner of every element of g lies inside vectors of `len` numbers: checked once for a whole product, not at
/// each of an element's 48 reads and writes (which took almost half the product's time).
fn check<T: Real>(g: &Group, nxn: usize, nxy: usize, len: usize) {
    assert!(T::kt(g).len() >= 576 && g.stiff.len() == g.act.len());
    if let Some(top) = g.act.iter().copied().max() {
        assert!(3 * top as usize + dof_offsets(nxn, nxy)[7] + 2 < len);
    }
}

/// The product over elements lo..hi of g, added into y. Of those before `mid`, the contributions to their bottom four
/// corners go to `held` instead (12 an element, in element order), when it is not null: `release` adds them later.
///
/// # Safety
/// `check` has passed for g and vectors as long as x and y; y and held are not written by anything else meanwhile
/// (except y where no element of this range has a corner); held has room for 12·(mid − lo) numbers.
#[allow(clippy::too_many_arguments)]
unsafe fn ebe_part<T: Real>(g: &Group, nxn: usize, nxy: usize, lo: usize, mid: usize, hi: usize, x: &[T], y: *mut T, held: *mut T) {
    match T::blocks(g) {
        // four single-precision elements side by side, or two double (a 128-bit vector's lanes)
        Some(m) => {
            let from = T::blocks_simd(m, g, nxn, nxy, lo, mid, hi, x, y, held);
            if std::mem::size_of::<T>() == 4 {
                ebe_blocks::<T, 4>(m, g, nxn, nxy, from, mid, hi, x, y, held, lo)
            } else {
                ebe_blocks::<T, 2>(m, g, nxn, nxy, from, mid, hi, x, y, held, lo)
            }
        }
        None => {
            let kt = &T::kt(g)[..576];
            ebe_with(g, nxn, nxy, lo, mid, hi, x, y, held, |u, t| T::rows(kt, u, t), lo)
        }
    }
}

/// ebe_part by the blocks m, W elements at a time, each lane of the arithmetic one element's (the compiler makes the
/// lanes vector lanes): every element's numbers come out as fac gives them, and each adds into y in element order, so
/// y gets the same sums as one element at a time. The last few go one at a time. From element `from` on (held counted
/// from lo).
///
/// # Safety
/// As ebe_part's.
#[allow(clippy::too_many_arguments)]
#[inline(always)]
unsafe fn ebe_blocks<T: Real, const W: usize>(m: &[T; 72], g: &Group, nxn: usize, nxy: usize, from: usize, mid: usize, hi: usize, x: &[T], y: *mut T, held: *mut T, lo: usize) {
    let o = dof_offsets(nxn, nxy);
    let mut q0 = from;
    while q0 + W <= hi {
        let d: [usize; W] = std::array::from_fn(|e| 3 * *g.act.get_unchecked(q0 + e) as usize);
        let s: [T; W] = std::array::from_fn(|e| T::of(*g.stiff.get_unchecked(q0 + e)));
        let mut v = [[T::ZERO; W]; 24];
        for a in 0..8 {
            for c in 0..3 {
                for e in 0..W {
                    v[3 * a + c][e] = *x.get_unchecked(d[e] + o[a] + c);
                }
            }
        }
        wht_lanes(&mut v);
        let mut t = [[T::ZERO; W]; 24];
        for l in 0..8 {
            let b = &m[9 * l..9 * l + 9];
            for e in 0..W {
                let (g0, g1, g2) = (v[3 * (l ^ 1)][e], v[3 * (l ^ 2) + 1][e], v[3 * (l ^ 4) + 2][e]);
                t[3 * (l ^ 1)][e] = b[0] * g0 + b[1] * g1 + b[2] * g2;
                t[3 * (l ^ 2) + 1][e] = b[3] * g0 + b[4] * g1 + b[5] * g2;
                t[3 * (l ^ 4) + 2][e] = b[6] * g0 + b[7] * g1 + b[8] * g2;
            }
        }
        wht_lanes(&mut t);
        for e in 0..W {
            let q = q0 + e;
            let first = if q < mid && !held.is_null() {
                let h = held.add(12 * (q - lo));
                for r in 0..12 {
                    *h.add(r) = s[e] * t[r][e];
                }
                4
            } else {
                0
            };
            for a in first..8 {
                let p = y.add(d[e] + o[a]);
                *p = *p + s[e] * t[3 * a][e];
                *p.add(1) = *p.add(1) + s[e] * t[3 * a + 1][e];
                *p.add(2) = *p.add(2) + s[e] * t[3 * a + 2][e];
            }
        }
        q0 += W;
    }
    ebe_with(g, nxn, nxy, q0.min(hi), mid, hi, x, y, held, |u, t| fac(m, u, t), lo);
}

/// wht on W elements side by side.
#[inline(always)]
fn wht_lanes<T: Real, const W: usize>(v: &mut [[T; W]; 24]) {
    for h in [1, 2, 4] {
        for a in 0..8 {
            if a & h == 0 {
                for c in 0..3 {
                    for e in 0..W {
                        let (p, q) = (v[3 * a + c][e], v[3 * (a + h) + c][e]);
                        v[3 * a + c][e] = p + q;
                        v[3 * (a + h) + c][e] = p - q;
                    }
                }
            }
        }
    }
}

/// ebe_part with the element's K·u worked out by `kernel`, from element `from` on (held counted from lo).
///
/// # Safety
/// As ebe_part's.
#[allow(clippy::too_many_arguments)]
#[inline(always)]
unsafe fn ebe_with<T: Real, F: Fn(&[T; 24], &mut [T; 24])>(g: &Group, nxn: usize, nxy: usize, from: usize, mid: usize, hi: usize, x: &[T], y: *mut T, held: *mut T, kernel: F, lo: usize) {
    let o = dof_offsets(nxn, nxy);
    let mut u = [T::ZERO; 24];
    let mut t = [T::ZERO; 24];
    for q in from..hi {
        let d = 3 * *g.act.get_unchecked(q) as usize;
        let s = T::of(*g.stiff.get_unchecked(q));
        for a in 0..8 {
            let b = d + o[a];
            u[3 * a] = *x.get_unchecked(b);
            u[3 * a + 1] = *x.get_unchecked(b + 1);
            u[3 * a + 2] = *x.get_unchecked(b + 2);
        }
        kernel(&u, &mut t);
        let first = if q < mid && !held.is_null() {
            let h = held.add(12 * (q - lo));
            for r in 0..12 {
                *h.add(r) = s * t[r];
            }
            4
        } else {
            0
        };
        for a in first..8 {
            let p = y.add(d + o[a]);
            *p = *p + s * t[3 * a];
            *p.add(1) = *p.add(1) + s * t[3 * a + 1];
            *p.add(2) = *p.add(2) + s * t[3 * a + 2];
        }
    }
}

/// Adds what ebe_part held back for elements lo..mid, in element order.
///
/// # Safety
/// As ebe_part's, for the same range and held.
unsafe fn release<T: Real>(g: &Group, nxn: usize, nxy: usize, lo: usize, mid: usize, y: *mut T, held: *const T) {
    let o = dof_offsets(nxn, nxy);
    for q in lo..mid {
        let d = 3 * *g.act.get_unchecked(q) as usize;
        let h = held.add(12 * (q - lo));
        for a in 0..4 {
            let p = y.add(d + o[a]);
            for c in 0..3 {
                *p.add(c) = *p.add(c) + *h.add(3 * a + c);
            }
        }
    }
}

/// y = Σ over the groups of the element product, on the pool's threads. Each thread takes one slab of cell planes,
/// in order. A node on the plane between two slabs gets the lower slab's elements and then the upper's, in that
/// order, in the single-threaded sum; so the upper slab holds back what its first plane gives those nodes, and adds
/// it once every slab is done: every number of y is then the same sum, in the same order, as ebe's.
fn ebe_threads<T: Real>(l: &Level, x: &[T], y: &mut [T]) {
    let sp = &l.split;
    let n = sp.pieces();
    let nxy = l.nxn * l.nyn;
    assert!(x.len() == l.dofs() && y.len() == l.dofs() && sp.ranges.len() == l.groups.len());
    for g in &l.groups {
        check::<T>(g, l.nxn, nxy, l.dofs());
    }
    // where each group's and slab's held numbers go
    let mut at = Vec::with_capacity(l.groups.len());
    let mut total = 0;
    for r in &sp.ranges {
        let mut a = vec![0; n];
        for s in 1..n {
            a[s] = total;
            total += 12 * (r[s][1] - r[s][0]);
        }
        at.push(a);
    }
    let mut held = vec![T::ZERO; total];
    let (yo, ho) = (Out(y.as_mut_ptr()), Out(held.as_mut_ptr()));
    let plane = 3 * nxy;
    for (gi, g) in l.groups.iter().enumerate() {
        let (r, a) = (&sp.ranges[gi], &at[gi]);
        pool::each(n, &|s| unsafe {
            if gi == 0 {
                // y starts at 0: each slab clears the node planes it writes first (the lowest slab, plane 0 too), where
                // they are in use (y is 0 elsewhere already)
                let from = if s == 0 { 0 } else { sp.planes[s] + 1 };
                let to = sp.planes[s + 1] + 1;
                for (a, b) in runs_in(&l.runs, from * plane, to * plane) {
                    std::slice::from_raw_parts_mut(yo.at().add(a), b - a).fill(T::ZERO);
                }
            }
            let [lo, mid, hi] = r[s];
            ebe_part(g, l.nxn, nxy, lo, mid, hi, x, yo.at(), if s > 0 { ho.at().add(a[s]) } else { std::ptr::null_mut() });
        });
        pool::each(n, &|s| unsafe {
            if s > 0 {
                let [lo, mid, _] = r[s];
                release(g, l.nxn, nxy, lo, mid, yo.at(), ho.at().add(a[s]));
            }
        });
    }
}

/// t = K·u for one element through K's mirror-symmetry blocks m (element::blocks): u's Walsh–Hadamard transform over
/// the corners, component by component; each block times the three numbers it joins; the transform back. About a
/// quarter of the arithmetic of the 24×24 product, every step rounded to this precision as it is taken, in this order
/// (as ebe.gen.ts ebeBlocks and ebeBlocks32 take them: the sums of the blocks' rows left to right, no fused
/// multiply-add).
#[inline(always)]
pub fn fac<T: Real>(m: &[T; 72], u: &[T; 24], t: &mut [T; 24]) {
    let mut v = *u;
    wht(&mut v);
    for l in 0..8 {
        let (g0, g1, g2) = (v[3 * (l ^ 1)], v[3 * (l ^ 2) + 1], v[3 * (l ^ 4) + 2]);
        let b = &m[9 * l..9 * l + 9];
        t[3 * (l ^ 1)] = b[0] * g0 + b[1] * g1 + b[2] * g2;
        t[3 * (l ^ 2) + 1] = b[3] * g0 + b[4] * g1 + b[5] * g2;
        t[3 * (l ^ 4) + 2] = b[6] * g0 + b[7] * g1 + b[8] * g2;
    }
    wht(t);
}

/// The Walsh–Hadamard transform over an element's eight corners of each component, in place, unscaled: butterflies
/// (a, a + h) → (a + (a + h), a − (a + h)) for h = 1, 2, 4.
#[inline(always)]
fn wht<T: Real>(v: &mut [T; 24]) {
    for h in [1, 2, 4] {
        for a in 0..8 {
            if a & h == 0 {
                for c in 0..3 {
                    let (p, q) = (v[3 * a + c], v[3 * (a + h) + c]);
                    v[3 * a + c] = p + q;
                    v[3 * (a + h) + c] = p - q;
                }
            }
        }
    }
}

/// The block products in explicit WebAssembly vectors, each lane one element's: the same steps as fac in the same
/// order, so the same numbers, with the elements' displacements turned into lanes and back by shuffles (the
/// compiler's own vectors of ebe_blocks did that one number at a time).
#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
mod simd {
    use super::{dof_offsets, Group};
    use core::arch::wasm32::*;

    #[inline(always)]
    fn wht32(v: &mut [v128; 24]) {
        for h in [1, 2, 4] {
            for a in 0..8 {
                if a & h == 0 {
                    for c in 0..3 {
                        let (p, q) = (v[3 * a + c], v[3 * (a + h) + c]);
                        v[3 * a + c] = f32x4_add(p, q);
                        v[3 * (a + h) + c] = f32x4_sub(p, q);
                    }
                }
            }
        }
    }

    #[inline(always)]
    fn wht64(v: &mut [v128; 24]) {
        for h in [1, 2, 4] {
            for a in 0..8 {
                if a & h == 0 {
                    for c in 0..3 {
                        let (p, q) = (v[3 * a + c], v[3 * (a + h) + c]);
                        v[3 * a + c] = f64x2_add(p, q);
                        v[3 * (a + h) + c] = f64x2_sub(p, q);
                    }
                }
            }
        }
    }

    /// Four single-precision elements a vector. Each corner's three numbers are read four wide (one past them), so it
    /// stops where that would leave x (x no longer than y); y takes three lanes back.
    ///
    /// # Safety
    /// As ebe_part's.
    #[allow(clippy::too_many_arguments)]
    pub unsafe fn blocks32(m: &[f32; 72], g: &Group, nxn: usize, nxy: usize, lo: usize, mid: usize, hi: usize, x: &[f32], y: *mut f32, held: *mut f32) -> usize {
        let o = dof_offsets(nxn, nxy);
        let mv: [v128; 72] = std::array::from_fn(|i| f32x4_splat(m[i]));
        let xp = x.as_ptr();
        let zero = f32x4_splat(0.0);
        let mut q0 = lo;
        while q0 + 4 <= hi {
            let d: [usize; 4] = std::array::from_fn(|e| 3 * *g.act.get_unchecked(q0 + e) as usize);
            // the elements go up through the grid, so the fourth's last corner is the furthest read
            if d[3] + o[7] + 4 > x.len() {
                break;
            }
            let st = g.stiff.get_unchecked(q0..q0 + 4);
            let sv = f32x4(st[0] as f32, st[1] as f32, st[2] as f32, st[3] as f32);
            let mut v = [zero; 24];
            for a in 0..8 {
                let r0 = v128_load(xp.add(d[0] + o[a]) as *const v128);
                let r1 = v128_load(xp.add(d[1] + o[a]) as *const v128);
                let r2 = v128_load(xp.add(d[2] + o[a]) as *const v128);
                let r3 = v128_load(xp.add(d[3] + o[a]) as *const v128);
                let t0 = i32x4_shuffle::<0, 4, 1, 5>(r0, r1);
                let t1 = i32x4_shuffle::<0, 4, 1, 5>(r2, r3);
                let t2 = i32x4_shuffle::<2, 6, 3, 7>(r0, r1);
                let t3 = i32x4_shuffle::<2, 6, 3, 7>(r2, r3);
                v[3 * a] = i32x4_shuffle::<0, 1, 4, 5>(t0, t1);
                v[3 * a + 1] = i32x4_shuffle::<2, 3, 6, 7>(t0, t1);
                v[3 * a + 2] = i32x4_shuffle::<0, 1, 4, 5>(t2, t3);
            }
            wht32(&mut v);
            let mut t = [zero; 24];
            for l in 0..8 {
                let (g0, g1, g2) = (v[3 * (l ^ 1)], v[3 * (l ^ 2) + 1], v[3 * (l ^ 4) + 2]);
                let b = &mv[9 * l..9 * l + 9];
                t[3 * (l ^ 1)] = f32x4_add(f32x4_add(f32x4_mul(b[0], g0), f32x4_mul(b[1], g1)), f32x4_mul(b[2], g2));
                t[3 * (l ^ 2) + 1] = f32x4_add(f32x4_add(f32x4_mul(b[3], g0), f32x4_mul(b[4], g1)), f32x4_mul(b[5], g2));
                t[3 * (l ^ 4) + 2] = f32x4_add(f32x4_add(f32x4_mul(b[6], g0), f32x4_mul(b[7], g1)), f32x4_mul(b[8], g2));
            }
            wht32(&mut t);
            // per corner, each element's (x, y, z, 0), times its stiffness
            let mut c = [[zero; 4]; 8];
            for a in 0..8 {
                let (cx, cy, cz) = (f32x4_mul(sv, t[3 * a]), f32x4_mul(sv, t[3 * a + 1]), f32x4_mul(sv, t[3 * a + 2]));
                let u0 = i32x4_shuffle::<0, 4, 1, 5>(cx, cy);
                let u1 = i32x4_shuffle::<2, 6, 3, 7>(cx, cy);
                let w0 = i32x4_shuffle::<0, 4, 1, 5>(cz, zero);
                let w1 = i32x4_shuffle::<2, 6, 3, 7>(cz, zero);
                c[a][0] = i32x4_shuffle::<0, 1, 4, 5>(u0, w0);
                c[a][1] = i32x4_shuffle::<2, 3, 6, 7>(u0, w0);
                c[a][2] = i32x4_shuffle::<0, 1, 4, 5>(u1, w1);
                c[a][3] = i32x4_shuffle::<2, 3, 6, 7>(u1, w1);
            }
            // element by element, as ebe_with adds them
            for e in 0..4 {
                let q = q0 + e;
                let first = if q < mid && !held.is_null() {
                    let h = held.add(12 * (q - lo));
                    for a in 0..4 {
                        v128_store64_lane::<0>(c[a][e], h.add(3 * a) as *mut u64);
                        v128_store32_lane::<2>(c[a][e], h.add(3 * a + 2) as *mut u32);
                    }
                    4
                } else {
                    0
                };
                for a in first..8 {
                    let p = y.add(d[e] + o[a]);
                    let r = f32x4_add(v128_load(p as *const v128), c[a][e]);
                    v128_store64_lane::<0>(r, p as *mut u64);
                    v128_store32_lane::<2>(r, p.add(2) as *mut u32);
                }
            }
            q0 += 4;
        }
        q0
    }

    /// Two double-precision elements a vector.
    ///
    /// # Safety
    /// As ebe_part's.
    #[allow(clippy::too_many_arguments)]
    pub unsafe fn blocks64(m: &[f64; 72], g: &Group, nxn: usize, nxy: usize, lo: usize, mid: usize, hi: usize, x: &[f64], y: *mut f64, held: *mut f64) -> usize {
        let o = dof_offsets(nxn, nxy);
        let mv: [v128; 72] = std::array::from_fn(|i| f64x2_splat(m[i]));
        let xp = x.as_ptr();
        let zero = f64x2_splat(0.0);
        let mut q0 = lo;
        while q0 + 2 <= hi {
            let d = [3 * *g.act.get_unchecked(q0) as usize, 3 * *g.act.get_unchecked(q0 + 1) as usize];
            let sv = f64x2(*g.stiff.get_unchecked(q0), *g.stiff.get_unchecked(q0 + 1));
            let mut v = [zero; 24];
            for a in 0..8 {
                let (p0, p1) = (xp.add(d[0] + o[a]), xp.add(d[1] + o[a]));
                let (r0, r1) = (v128_load(p0 as *const v128), v128_load(p1 as *const v128));
                v[3 * a] = i64x2_shuffle::<0, 2>(r0, r1);
                v[3 * a + 1] = i64x2_shuffle::<1, 3>(r0, r1);
                v[3 * a + 2] = f64x2(*p0.add(2), *p1.add(2));
            }
            wht64(&mut v);
            let mut t = [zero; 24];
            for l in 0..8 {
                let (g0, g1, g2) = (v[3 * (l ^ 1)], v[3 * (l ^ 2) + 1], v[3 * (l ^ 4) + 2]);
                let b = &mv[9 * l..9 * l + 9];
                t[3 * (l ^ 1)] = f64x2_add(f64x2_add(f64x2_mul(b[0], g0), f64x2_mul(b[1], g1)), f64x2_mul(b[2], g2));
                t[3 * (l ^ 2) + 1] = f64x2_add(f64x2_add(f64x2_mul(b[3], g0), f64x2_mul(b[4], g1)), f64x2_mul(b[5], g2));
                t[3 * (l ^ 4) + 2] = f64x2_add(f64x2_add(f64x2_mul(b[6], g0), f64x2_mul(b[7], g1)), f64x2_mul(b[8], g2));
            }
            wht64(&mut t);
            // per corner, each element's (x, y) and z, times its stiffness
            let mut c = [[zero; 2]; 8];
            let mut z = [[0.0f64; 2]; 8];
            for a in 0..8 {
                let (cx, cy, cz) = (f64x2_mul(sv, t[3 * a]), f64x2_mul(sv, t[3 * a + 1]), f64x2_mul(sv, t[3 * a + 2]));
                c[a] = [i64x2_shuffle::<0, 2>(cx, cy), i64x2_shuffle::<1, 3>(cx, cy)];
                z[a] = [f64x2_extract_lane::<0>(cz), f64x2_extract_lane::<1>(cz)];
            }
            for e in 0..2 {
                let q = q0 + e;
                let first = if q < mid && !held.is_null() {
                    let h = held.add(12 * (q - lo));
                    for a in 0..4 {
                        v128_store(h.add(3 * a) as *mut v128, c[a][e]);
                        *h.add(3 * a + 2) = z[a][e];
                    }
                    4
                } else {
                    0
                };
                for a in first..8 {
                    let p = y.add(d[e] + o[a]);
                    v128_store(p as *mut v128, f64x2_add(v128_load(p as *const v128), c[a][e]));
                    *p.add(2) += z[a][e];
                }
            }
            q0 += 2;
        }
        q0
    }
}

/// t = K·u for one element: t[r] = K[r][0]·u0 + K[r][1]·u1 + … + K[r][23]·u23, left to right, each product rounded
/// before it is added. `kt` is K column by column, so a column's 24 products go into the 24 sums side by side.
#[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
#[inline(always)]
fn rows64(kt: &[f64], u: &[f64; 24], t: &mut [f64; 24]) {
    let c0 = &kt[0..24];
    for r in 0..24 {
        t[r] = c0[r] * u[0];
    }
    for c in 1..24 {
        let col = &kt[c * 24..c * 24 + 24];
        let uc = u[c];
        for r in 0..24 {
            t[r] += col[r] * uc;
        }
    }
}

/// The same with WebAssembly's two-lane vectors: each lane is one row's sum, taken in the same order with the same
/// roundings, so the numbers are the same as the plain loop's (and the TypeScript's).
#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
#[inline(always)]
fn rows64(kt: &[f64], u: &[f64; 24], t: &mut [f64; 24]) {
    use core::arch::wasm32::{f64x2_add, f64x2_mul, f64x2_splat, v128};
    assert!(kt.len() >= 576);
    let k = kt.as_ptr();
    // SAFETY: kt holds 576 numbers, so every two-lane load below (at most numbers 574 and 575) is inside it; t holds 24
    let ld = |i: usize| unsafe { core::ptr::read_unaligned(k.add(2 * i) as *const v128) };
    let u0 = f64x2_splat(u[0]);
    let mut a = [u0; 12];
    for (r, v) in a.iter_mut().enumerate() {
        *v = f64x2_mul(ld(r), u0);
    }
    for c in 1..24 {
        let uc = f64x2_splat(u[c]);
        for (r, v) in a.iter_mut().enumerate() {
            *v = f64x2_add(*v, f64x2_mul(ld(12 * c + r), uc));
        }
    }
    for (r, v) in a.iter().enumerate() {
        unsafe { core::ptr::write_unaligned(t.as_mut_ptr().add(2 * r) as *mut v128, *v) };
    }
}

/// rows in single precision: each product and each sum rounded to f32, as Math.fround rounds them in ebeProduct32.
#[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
#[inline(always)]
fn rows32(kt: &[f32], u: &[f32; 24], t: &mut [f32; 24]) {
    let c0 = &kt[0..24];
    for r in 0..24 {
        t[r] = c0[r] * u[0];
    }
    for c in 1..24 {
        let col = &kt[c * 24..c * 24 + 24];
        let uc = u[c];
        for r in 0..24 {
            t[r] += col[r] * uc;
        }
    }
}

/// The same with four-lane vectors: each lane one row's sum, the same roundings in the same order.
#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
#[inline(always)]
fn rows32(kt: &[f32], u: &[f32; 24], t: &mut [f32; 24]) {
    use core::arch::wasm32::{f32x4_add, f32x4_mul, f32x4_splat, v128};
    assert!(kt.len() >= 576);
    let k = kt.as_ptr();
    // SAFETY: kt holds 576 numbers, so every four-lane load below (at most numbers 572 to 575) is inside it; t holds 24
    let ld = |i: usize| unsafe { core::ptr::read_unaligned(k.add(4 * i) as *const v128) };
    let u0 = f32x4_splat(u[0]);
    let mut a = [u0; 6];
    for (r, v) in a.iter_mut().enumerate() {
        *v = f32x4_mul(ld(r), u0);
    }
    for c in 1..24 {
        let uc = f32x4_splat(u[c]);
        for (r, v) in a.iter_mut().enumerate() {
            *v = f32x4_add(*v, f32x4_mul(ld(6 * c + r), uc));
        }
    }
    for (r, v) in a.iter().enumerate() {
        unsafe { core::ptr::write_unaligned(t.as_mut_ptr().add(4 * r) as *mut v128, *v) };
    }
}

/// The level's work is split for the pool as it is now (else it runs on the caller).
fn threaded(l: &Level) -> bool {
    let n = l.split.pieces();
    n > 1 && pool::threads() == n
}

/// y = K x (zeroed on held dofs when masked). x must be zero on held dofs.
pub fn apply_k<T: Real>(l: &Level, x: &[T], y: &mut [T], masked: bool) {
    zero_gaps(l, y);
    product(l, x, y, masked);
}

/// Zeroes y where the level has no dof in use.
pub fn zero_gaps<T: Real>(l: &Level, y: &mut [T]) {
    assert!(y.len() >= l.dofs());
    let mut end = 0;
    for r in &l.runs {
        y[end..r[0]].fill(T::ZERO);
        end = r[1];
    }
    y[end..].fill(T::ZERO);
}

/// apply_k on the dofs in use alone: y must be 0 elsewhere already (as every vector of the solve is).
pub fn product<T: Real>(l: &Level, x: &[T], y: &mut [T], masked: bool) {
    if threaded(l) && !l.groups.is_empty() {
        ebe_threads(l, x, y);
    } else {
        for r in &l.runs {
            y[r[0]..r[1]].fill(T::ZERO);
        }
        let nxy = l.nxn * l.nyn;
        for g in &l.groups {
            ebe(g, l.nxn, nxy, x, y);
        }
    }
    if let Some(sp) = &l.springs {
        let k = &sp.k;
        for (q, &n) in sp.node.iter().enumerate() {
            let d = 3 * n as usize;
            let o = 6 * q;
            let (a, b, c) = (x[d].wide(), x[d + 1].wide(), x[d + 2].wide());
            y[d] = T::of(y[d].wide() + (k[o] * a + k[o + 3] * b + k[o + 5] * c));
            y[d + 1] = T::of(y[d + 1].wide() + (k[o + 3] * a + k[o + 1] * b + k[o + 4] * c));
            y[d + 2] = T::of(y[d + 2].wide() + (k[o + 5] * a + k[o + 4] * b + k[o + 2] * c));
        }
    }
    if masked {
        for &i in &l.fixed {
            y[i as usize] = T::ZERO;
        }
    }
}

/// The Jacobi smoother's inverse diagonal, and the 3×3 blocks where springs couple a node's directions.
pub fn compute_diag(l: &mut Level) {
    let off = offsets(l.nxn, l.nyn);
    let dg = &mut l.inv_diag;
    dg.fill(0.0);
    for g in &l.groups {
        let kd = &g.kdiag;
        for (&n0, &s) in g.act.iter().zip(&g.stiff) {
            for a in 0..8 {
                let d = (n0 as usize + off[a]) * 3;
                dg[d] += s * kd[3 * a];
                dg[d + 1] += s * kd[3 * a + 1];
                dg[d + 2] += s * kd[3 * a + 2];
            }
        }
    }
    if let Some(sp) = &l.springs {
        for (q, &n) in sp.node.iter().enumerate() {
            let d = 3 * n as usize;
            dg[d] += sp.k[6 * q];
            dg[d + 1] += sp.k[6 * q + 1];
            dg[d + 2] += sp.k[6 * q + 2];
        }
    }
    for (v, &f) in dg.iter_mut().zip(&l.free) {
        *v = if f != 0 && *v > 0.0 { 1.0 / *v } else { 0.0 };
    }
    block_smoother(l);
}

/// Nodes whose springs couple their directions (a pin's, across its bore) are smoothed as 3×3 blocks: plain Jacobi
/// barely moves such a node along its free direction.
fn block_smoother(l: &mut Level) {
    l.block_node = Vec::new();
    l.block_inv = Vec::new();
    let Some(sp) = &l.springs else { return };
    let nn = l.nodes();
    let mut which = Vec::new();
    for q in 0..sp.node.len() {
        let o = 6 * q;
        let off = sp.k[o + 3].abs() + sp.k[o + 4].abs() + sp.k[o + 5].abs();
        if off > 1e-9 * (sp.k[o] + sp.k[o + 1] + sp.k[o + 2]) {
            which.push(q);
        }
    }
    if which.is_empty() {
        return;
    }
    let mut idx = vec![-1i64; nn];
    for (b, &q) in which.iter().enumerate() {
        idx[sp.node[q] as usize] = b as i64;
    }
    let mut bm = vec![0.0; 9 * which.len()];
    let off = offsets(l.nxn, l.nyn);
    // the elastic part of each block: every element's 3×3 block at that corner
    for g in &l.groups {
        let k = &g.k;
        for (&n0, &s) in g.act.iter().zip(&g.stiff) {
            for a in 0..8 {
                let b = idx[n0 as usize + off[a]];
                if b < 0 {
                    continue;
                }
                let b = b as usize;
                for ca in 0..3 {
                    for cb in 0..3 {
                        bm[9 * b + 3 * ca + cb] += s * k[(3 * a + ca) * 24 + 3 * a + cb];
                    }
                }
            }
        }
    }
    let mut nodes = Vec::with_capacity(which.len());
    let mut inv = Vec::with_capacity(9 * which.len());
    let mut m = [0.0f64; 9];
    for (b, &q) in which.iter().enumerate() {
        let o = 6 * q;
        let k = &sp.k;
        let n = sp.node[q] as usize;
        m.copy_from_slice(&bm[9 * b..9 * b + 9]);
        m[0] += k[o];
        m[4] += k[o + 1];
        m[8] += k[o + 2];
        m[1] += k[o + 3];
        m[3] += k[o + 3];
        m[5] += k[o + 4];
        m[7] += k[o + 4];
        m[2] += k[o + 5];
        m[6] += k[o + 5];
        // a held direction drops out of the block
        for c in 0..3 {
            if l.free[3 * n + c] == 0 {
                for j in 0..3 {
                    m[3 * c + j] = 0.0;
                    m[3 * j + c] = 0.0;
                }
                m[4 * c] = 1.0;
            }
        }
        let det = m[0] * (m[4] * m[8] - m[5] * m[7]) - m[1] * (m[3] * m[8] - m[5] * m[6]) + m[2] * (m[3] * m[7] - m[4] * m[6]);
        if !(det.abs() > 1e-30) || !det.is_finite() {
            continue;
        }
        let mut v = [
            (m[4] * m[8] - m[5] * m[7]) / det,
            (m[2] * m[7] - m[1] * m[8]) / det,
            (m[1] * m[5] - m[2] * m[4]) / det,
            (m[5] * m[6] - m[3] * m[8]) / det,
            (m[0] * m[8] - m[2] * m[6]) / det,
            (m[2] * m[3] - m[0] * m[5]) / det,
            (m[3] * m[7] - m[4] * m[6]) / det,
            (m[1] * m[6] - m[0] * m[7]) / det,
            (m[0] * m[4] - m[1] * m[3]) / det,
        ];
        for c in 0..3 {
            if l.free[3 * n + c] == 0 {
                for j in 0..3 {
                    v[3 * c + j] = 0.0;
                    v[3 * j + c] = 0.0;
                }
            }
        }
        inv.extend_from_slice(&v);
        nodes.push(n as u32);
        // the block replaces plain Jacobi at this node
        l.inv_diag[3 * n] = 0.0;
        l.inv_diag[3 * n + 1] = 0.0;
        l.inv_diag[3 * n + 2] = 0.0;
    }
    l.block_node = nodes;
    l.block_inv = inv;
}

/// out = ω·D⁻¹·(r − t), or with t None out = ω·D⁻¹·r (added to out when `add`): one damped Jacobi step, by blocks
/// where springs couple a node. On the dofs in use alone: out must be 0 elsewhere already, and r and t are.
pub fn jacobi<T: Real>(l: &Level, r: &[T], t: Option<&[T]>, out: &mut [T], add: bool, w: f64) {
    let inv = &l.inv_diag;
    let n = l.dofs();
    assert!(inv.len() >= n && r.len() >= n && out.len() >= n && t.is_none_or(|t| t.len() >= n));
    let o = Out(out.as_mut_ptr());
    // each dof on its own
    l.each_run(&|a, b| {
        // SAFETY: a..b is inside every vector (asserted above), and nothing else writes it meanwhile
        let out = unsafe { std::slice::from_raw_parts_mut(o.at().add(a), b - a) };
        let (inv, r) = (&inv[a..b], &r[a..b]);
        match t {
            Some(t) => {
                let t = &t[a..b];
                if add {
                    for i in 0..b - a {
                        out[i] = T::of(out[i].wide() + w * inv[i] * (r[i].wide() - t[i].wide()));
                    }
                } else {
                    for i in 0..b - a {
                        out[i] = T::of(w * inv[i] * (r[i].wide() - t[i].wide()));
                    }
                }
            }
            None => {
                if add {
                    for i in 0..b - a {
                        out[i] = T::of(out[i].wide() + w * inv[i] * r[i].wide());
                    }
                } else {
                    for i in 0..b - a {
                        out[i] = T::of(w * inv[i] * r[i].wide());
                    }
                }
            }
        }
    });
    let bn = &l.block_node;
    if bn.is_empty() {
        return;
    }
    let bi = &l.block_inv;
    for (q, &node) in bn.iter().enumerate() {
        let d = 3 * node as usize;
        let o = 9 * q;
        let (a, b, c) = match t {
            Some(t) => (r[d].wide() - t[d].wide(), r[d + 1].wide() - t[d + 1].wide(), r[d + 2].wide() - t[d + 2].wide()),
            None => (r[d].wide(), r[d + 1].wide(), r[d + 2].wide()),
        };
        out[d] = T::of(out[d].wide() + w * (bi[o] * a + bi[o + 1] * b + bi[o + 2] * c));
        out[d + 1] = T::of(out[d + 1].wide() + w * (bi[o + 3] * a + bi[o + 4] * b + bi[o + 5] * c));
        out[d + 2] = T::of(out[d + 2].wide() + w * (bi[o + 6] * a + bi[o + 7] * b + bi[o + 8] * c));
    }
}

/// One step of the Chebyshev smoother (solve.rs): e = a·d + c·D⁻¹(r − t), then d = e and x += e. The first step has
/// no step before it (a = 0): e = c·D⁻¹(r − t), or with t None (x zero) e = c·D⁻¹r, which sets x. By blocks where
/// springs couple a node, as jacobi: the dofs one at a time first (a block node's inverse diagonal is 0), then each
/// block's part added to d and x.
pub fn cheb_step<T: Real>(l: &Level, r: &[T], t: Option<&[T]>, d: &mut [T], x: &mut [T], a: f64, c: f64) {
    let inv = &l.inv_diag;
    let n = l.dofs();
    assert!(inv.len() >= n && r.len() >= n && d.len() >= n && x.len() >= n && t.is_none_or(|t| t.len() >= n));
    let (dp, xp) = (Out(d.as_mut_ptr()), Out(x.as_mut_ptr()));
    l.each_run(&|lo, hi| {
        // SAFETY: lo..hi is inside every vector (asserted above), and nothing else writes it meanwhile
        let d = unsafe { std::slice::from_raw_parts_mut(dp.at().add(lo), hi - lo) };
        let x = unsafe { std::slice::from_raw_parts_mut(xp.at().add(lo), hi - lo) };
        let (inv, r) = (&inv[lo..hi], &r[lo..hi]);
        match t {
            None => {
                for i in 0..hi - lo {
                    let e = c * inv[i] * r[i].wide();
                    d[i] = T::of(e);
                    x[i] = T::of(e);
                }
            }
            Some(t) => {
                let t = &t[lo..hi];
                if a == 0.0 {
                    for i in 0..hi - lo {
                        let e = c * inv[i] * (r[i].wide() - t[i].wide());
                        d[i] = T::of(e);
                        x[i] = T::of(x[i].wide() + e);
                    }
                } else {
                    for i in 0..hi - lo {
                        let e = a * d[i].wide() + c * inv[i] * (r[i].wide() - t[i].wide());
                        d[i] = T::of(e);
                        x[i] = T::of(x[i].wide() + e);
                    }
                }
            }
        }
    });
    let bn = &l.block_node;
    let bi = &l.block_inv;
    for (q, &node) in bn.iter().enumerate() {
        let k = 3 * node as usize;
        let o = 9 * q;
        let (u, v, w) = match t {
            Some(t) => (r[k].wide() - t[k].wide(), r[k + 1].wide() - t[k + 1].wide(), r[k + 2].wide() - t[k + 2].wide()),
            None => (r[k].wide(), r[k + 1].wide(), r[k + 2].wide()),
        };
        let e = [c * (bi[o] * u + bi[o + 1] * v + bi[o + 2] * w), c * (bi[o + 3] * u + bi[o + 4] * v + bi[o + 5] * w), c * (bi[o + 6] * u + bi[o + 7] * v + bi[o + 8] * w)];
        for j in 0..3 {
            d[k + j] = T::of(d[k + j].wide() + e[j]);
            x[k + j] = T::of(x[k + j].wide() + e[j]);
        }
    }
}

/// Sums over the dofs (the conjugate gradients', the damping estimate's) are taken by blocks of this many: each block's
/// sum from 0, in order, then the blocks' sums in order. The pool's threads each take some blocks, and every sum comes
/// out the same however many there are (solver.ts sums by the same blocks).
pub const BLOCK: usize = 1 << 13;

/// The sums f gives over the dofs in use, by blocks (BLOCK): f(a, b, sums) adds the terms of dofs a..b, all in one
/// block, to that block's sums. On the pool's threads where the level is split for them, each taking whole blocks.
pub fn block_sums(l: &Level, part: &mut Vec<[f64; 2]>, f: &(dyn Fn(usize, usize, &mut [f64; 2]) + Sync)) -> [f64; 2] {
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

/// Largest eigenvalue of D⁻¹K by power iteration, for the smoother's interval (from the same pseudo-random start
/// as the TypeScript: its seed is worked in doubles, then cut to 31 bits), on the level's single-precision vectors
/// with its sums in f64.
pub fn estimate_lambda(l: &mut Level) -> f64 {
    let mut x = std::mem::take(&mut l.r);
    let mut y = std::mem::take(&mut l.t);
    let mut z = std::mem::take(&mut l.s);
    // the start vector: dof i takes the (i + 1)th seed, from the table of its lead and cycle, on the threads
    let table = seed_table();
    let n = x.len();
    let pieces = pool::threads().max(1);
    let (xo, free) = (Out(x.as_mut_ptr()), &l.free);
    pool::each(pieces, &|p| {
        let (a, b) = (n * p / pieces, n * (p + 1) / pieces);
        let mut k = seed_at(a + 1);
        for i in a..b {
            // SAFETY: i < n, inside x, and only this piece writes it
            unsafe { *xo.at().add(i) = if free[i] != 0 { table[k] } else { 0.0 } };
            k += 1;
            if k == SEED_LEAD + SEED_CYCLE {
                k = SEED_LEAD;
            }
        }
    });
    let mut lam = 1.0;
    let mut out = None;
    let mut part = Vec::new();
    for _ in 0..10 {
        product(l, &x, &mut z, true);
        jacobi(l, &z, None, &mut y, false, 1.0);
        // (by blocks, on the threads; the dofs not in use add nothing: 0 in every vector)
        let (xs, ys) = (&x, &y);
        let [nx, ny] = block_sums(l, &mut part, &|a, b, s| {
            for i in a..b {
                let (p, q) = (xs[i] as f64, ys[i] as f64);
                s[0] += p * p;
                s[1] += q * q;
            }
        });
        if ny == 0.0 || nx == 0.0 {
            out = Some(1.0);
            break;
        }
        lam = (ny / nx).sqrt();
        let inv = 1.0 / ny.sqrt();
        let xo = Out(x.as_mut_ptr());
        l.each_run(&|a, b| {
            for i in a..b {
                // SAFETY: i is a dof of this level (inside x), and only this run writes it
                unsafe { *xo.at().add(i) = (y[i] as f64 * inv) as f32 };
            }
        });
    }
    l.r = x;
    l.t = y;
    l.s = z;
    out.unwrap_or(lam)
}

/// The damping estimate's start seeds, as solver.ts estimateLambda makes them one after another (each seed·1103515245
/// + 12345 in f64, then its low 31 bits, as JavaScript's & takes them), run into a cycle of SEED_CYCLE seeds after
/// the first SEED_LEAD: so the kth seed is the table's at seed_at(k), and the vector can be filled on the threads.
const SEED_LEAD: usize = 5938;
const SEED_CYCLE: usize = 10466;

/// The number each seed gives, from seed 0 (12345) to the end of its first cycle.
fn seed_table() -> Vec<f32> {
    let mut t = Vec::with_capacity(SEED_LEAD + SEED_CYCLE);
    let mut seed: u64 = 12345;
    for _ in 0..SEED_LEAD + SEED_CYCLE {
        t.push((seed as f64 / 2147483647.0 - 0.5) as f32);
        let v = seed as f64 * 1103515245.0 + 12345.0;
        seed = (v as u64) & 0x7fff_ffff;
    }
    t
}

/// Where the kth seed is in seed_table.
fn seed_at(k: usize) -> usize {
    if k < SEED_LEAD + SEED_CYCLE {
        k
    } else {
        SEED_LEAD + (k - SEED_LEAD) % SEED_CYCLE
    }
}

/// Which axes to merge at each multigrid level, and how far to pad the fine grid so every merge is exact
/// (coarseningPlan): axes are merged while the cells stay within 4:1 of the shortest side, until the coarsest grid's
/// banded factorisation is cheap enough.
pub fn coarsening_plan(n: [usize; 3], dims: [f64; 3], max_flops: f64, max_levels: usize) -> (Vec<[u32; 3]>, [usize; 3]) {
    let mut shifts: Vec<[u32; 3]> = Vec::new();
    let mut cur = n;
    let mut size = dims;
    let too_big = |cur: &[usize; 3]| {
        let mut nn = [cur[0] + 1, cur[1] + 1, cur[2] + 1];
        nn.sort();
        let dofs = 3.0 * nn[0] as f64 * nn[1] as f64 * nn[2] as f64;
        let bw = 3.0 * (nn[0] as f64 * nn[1] as f64 + nn[0] as f64 + 1.0) + 2.0;
        (dofs * bw * bw) / 2.0 > max_flops || dofs * (bw + 1.0) > 8e6
    };
    while too_big(&cur) && shifts.len() < max_levels {
        let open: Vec<usize> = (0..3).filter(|&d| cur[d] >= 2).collect();
        if open.is_empty() {
            break;
        }
        let min_size = open.iter().map(|&d| size[d]).fold(f64::INFINITY, f64::min);
        let mut s = [0u32; 3];
        for &d in &open {
            if size[d] * 2.0 <= 4.0 * min_size {
                s[d] = 1;
            }
        }
        if s == [0, 0, 0] {
            break;
        }
        shifts.push(s);
        for d in 0..3 {
            if s[d] != 0 {
                cur[d] = cur[d].div_ceil(2);
                size[d] *= 2.0;
            }
        }
    }
    let mut padded = [0usize; 3];
    for d in 0..3 {
        let f = 1usize << shifts.iter().map(|s| s[d]).sum::<u32>();
        padded[d] = n[d].div_ceil(f) * f;
    }
    (shifts, padded)
}

/// The next coarser grid (coarsen): cells merged along the axes in `shift`, supports carried over, stiffness
/// re-discretised.
pub fn coarsen(f: &Level, shift: [u32; 3], nu: f64) -> Level {
    let [sx, sy, sz] = shift;
    let (nx, ny, nz) = (f.nx >> sx, f.ny >> sy, f.nz >> sz);
    let children = ((1u32 << sx) * (1u32 << sy) * (1u32 << sz)) as f64;
    let mut dense = vec![0.0; nx * ny * nz];
    for k in 0..f.nz {
        for j in 0..f.ny {
            for i in 0..f.nx {
                let v = f.dense[i + f.nx * (j + f.ny * k)];
                if v > 0.0 {
                    dense[(i >> sx) + nx * ((j >> sy) + ny * (k >> sz))] += v / children;
                }
            }
        }
    }
    let (nxn, nyn, nzn) = (nx + 1, ny + 1, nz + 1);
    let mut bc = vec![0u8; 3 * nxn * nyn * nzn];
    let (sxu, syu, szu) = (sx as usize, sy as usize, sz as usize);
    for k in 0..f.nzn {
        for j in 0..f.nyn {
            for i in 0..f.nxn {
                let fnode = 3 * (i + f.nxn * (j + f.nyn * k));
                if (f.bc[fnode] | f.bc[fnode + 1] | f.bc[fnode + 2]) == 0 {
                    continue;
                }
                // a coarse node is held if a held fine node lies within its interpolation support
                for kk in (k >> sz)..=((k + szu) >> sz) {
                    for jj in (j >> sy)..=((j + syu) >> sy) {
                        for ii in (i >> sx)..=((i + sxu) >> sx) {
                            let cn = 3 * (ii + nxn * (jj + nyn * kk));
                            bc[cn] |= f.bc[fnode];
                            bc[cn + 1] |= f.bc[fnode + 1];
                            bc[cn + 2] |= f.bc[fnode + 2];
                        }
                    }
                }
            }
        }
    }
    let dims = [f.dims[0] * (1u32 << sx) as f64, f.dims[1] * (1u32 << sy) as f64, f.dims[2] * (1u32 << sz) as f64];
    let springs = f.springs.as_ref().map(|s| coarse_springs(f, s, shift, nxn, nyn));
    make_level(nx, ny, nz, dims, nu, dense, bc, shift, None, springs)
}

/// Springs on the next coarser grid: each fine spring shared out to the coarse nodes it interpolates from, by the
/// interpolation weights (the coarse Galerkin spring with its rows lumped, so the total stiffness is kept).
fn coarse_springs(f: &Level, s: &Springs, shift: [u32; 3], nxn: usize, nyn: usize) -> Springs {
    let [sx, sy, sz] = shift;
    let mut acc: std::collections::BTreeMap<usize, [f64; 6]> = std::collections::BTreeMap::new();
    let (mut ix, mut iw, mut jx, mut jw, mut kx, mut kw) = ([0usize; 2], [0.0f64; 2], [0usize; 2], [0.0f64; 2], [0usize; 2], [0.0f64; 2]);
    for (q, &n) in s.node.iter().enumerate() {
        let n = n as usize;
        let i = n % f.nxn;
        let j = (n / f.nxn) % f.nyn;
        let k = n / (f.nxn * f.nyn);
        let ni = split(i, sx, &mut ix, &mut iw);
        let nj = split(j, sy, &mut jx, &mut jw);
        let nk = split(k, sz, &mut kx, &mut kw);
        for p in 0..nk {
            for a in 0..nj {
                for b in 0..ni {
                    let w = kw[p] * jw[a] * iw[b];
                    let cn = ix[b] + nxn * (jx[a] + nyn * kx[p]);
                    let v = acc.entry(cn).or_insert([0.0; 6]);
                    for c in 0..6 {
                        v[c] += w * s.k[6 * q + c];
                    }
                }
            }
        }
    }
    let mut out = Springs { node: Vec::with_capacity(acc.len()), k: Vec::with_capacity(6 * acc.len()) };
    for (n, v) in acc {
        out.node.push(n as u32);
        out.k.extend_from_slice(&v);
    }
    out
}

/// Interpolation weights from coarse nodes to fine node index i along one axis.
#[inline]
pub fn split(i: usize, s: u32, idx: &mut [usize; 2], w: &mut [f64; 2]) -> usize {
    if s == 0 {
        idx[0] = i;
        w[0] = 1.0;
        return 1;
    }
    if i & 1 == 0 {
        idx[0] = i >> 1;
        w[0] = 1.0;
        return 1;
    }
    idx[0] = (i - 1) >> 1;
    idx[1] = (i + 1) >> 1;
    w[0] = 0.5;
    w[1] = 0.5;
    2
}

/// Restriction (the transpose of trilinear prolongation) from fine f to coarse c, on the dofs in use (rc must be 0
/// elsewhere already, and rf is).
pub fn restrict<T: Real>(f: &Level, c: &Level, rf: &[T], rc: &mut [T]) {
    if threaded(f) {
        return restrict_threads(f, c, rf, rc);
    }
    for r in &c.runs {
        rc[r[0]..r[1]].fill(T::ZERO);
    }
    let [sx, sy, sz] = c.shift;
    let (mut ix, mut iw, mut jx, mut jw, mut kx, mut kw) = ([0usize; 2], [0.0f64; 2], [0usize; 2], [0.0f64; 2], [0usize; 2], [0.0f64; 2]);
    // the fine nodes in order (those not in use hold 0, which adds nothing); each scatters to coarse nodes in use
    for run in &f.runs {
        for node in run[0] / 3..run[1] / 3 {
            let fi = 3 * node;
            let (a, b, cc) = (rf[fi].wide(), rf[fi + 1].wide(), rf[fi + 2].wide());
            if a == 0.0 && b == 0.0 && cc == 0.0 {
                continue;
            }
            let i = node % f.nxn;
            let j = (node / f.nxn) % f.nyn;
            let k = node / (f.nxn * f.nyn);
            let nk = split(k, sz, &mut kx, &mut kw);
            let nj = split(j, sy, &mut jx, &mut jw);
            let ni = split(i, sx, &mut ix, &mut iw);
            for p in 0..nk {
                for q in 0..nj {
                    for r in 0..ni {
                        let w = kw[p] * jw[q] * iw[r];
                        let cn = 3 * (ix[r] + c.nxn * (jx[q] + c.nyn * kx[p]));
                        rc[cn] = T::of(rc[cn].wide() + w * a);
                        rc[cn + 1] = T::of(rc[cn + 1].wide() + w * b);
                        rc[cn + 2] = T::of(rc[cn + 2].wide() + w * cc);
                    }
                }
            }
        }
    }
    for r in &c.runs {
        for i in r[0]..r[1] {
            if c.free[i] == 0 {
                rc[i] = T::ZERO;
            }
        }
    }
}

/// The fine nodes along one axis that a coarse node at index `i` gathers from (shift s), with their weights, in order:
/// the transpose of `split`.
fn gather(i: usize, s: u32, n: usize, idx: &mut [usize; 3], w: &mut [f64; 3]) -> usize {
    if s == 0 {
        idx[0] = i;
        w[0] = 1.0;
        return 1;
    }
    let mut m = 0;
    for (f, wt) in [(2 * i as isize - 1, 0.5), (2 * i as isize, 1.0), (2 * i as isize + 1, 0.5)] {
        if f >= 0 && (f as usize) < n {
            idx[m] = f as usize;
            w[m] = wt;
            m += 1;
        }
    }
    m
}

/// restrict, on the pool's threads: each coarse node gathers from the fine nodes that the single-threaded code
/// scatters to it, in the same order (fine nodes in order) with the same weights, so it gets the same sum.
fn restrict_threads<T: Real>(f: &Level, c: &Level, rf: &[T], rc: &mut [T]) {
    let [sx, sy, sz] = c.shift;
    let pieces = f.split.pieces();
    assert!(rf.len() >= f.dofs() && rc.len() >= c.dofs() && c.free.len() >= c.dofs());
    let o = Out(rc.as_mut_ptr());
    pool::each(pieces, &|p| {
        // (pieces with about as many coarse nodes in use as each other, as each takes about as long)
        let (from, to) = c.node_piece(p, pieces);
        let (mut ix, mut iw, mut jx, mut jw, mut kx, mut kw) = ([0usize; 3], [0.0f64; 3], [0usize; 3], [0.0f64; 3], [0usize; 3], [0.0f64; 3]);
        // the coarse nodes in use in this piece (the others stay 0)
        for (lo, hi) in runs_in(&c.runs, from, to) {
            for node in lo / 3..hi / 3 {
                let ic = node % c.nxn;
                let jc = (node / c.nxn) % c.nyn;
                let kc = node / (c.nxn * c.nyn);
                let nk = gather(kc, sz, f.nzn, &mut kx, &mut kw);
                let nj = gather(jc, sy, f.nyn, &mut jx, &mut jw);
                let ni = gather(ic, sx, f.nxn, &mut ix, &mut iw);
                let cn = 3 * node;
                // (each sum rounded to rc's precision after every add, as rc's numbers are in restrict)
                let (mut a, mut b, mut cc) = (T::ZERO, T::ZERO, T::ZERO);
                for p in 0..nk {
                    for q in 0..nj {
                        for r in 0..ni {
                            let fi = 3 * (ix[r] + f.nxn * (jx[q] + f.nyn * kx[p]));
                            let (x, y, z) = (rf[fi].wide(), rf[fi + 1].wide(), rf[fi + 2].wide());
                            if x == 0.0 && y == 0.0 && z == 0.0 {
                                continue;
                            }
                            let w = kw[p] * jw[q] * iw[r];
                            a = T::of(a.wide() + w * x);
                            b = T::of(b.wide() + w * y);
                            cc = T::of(cc.wide() + w * z);
                        }
                    }
                }
                // SAFETY: cn + 2 < c.dofs() ≤ rc.len(), and only this piece writes this node
                unsafe {
                    *o.at().add(cn) = if c.free[cn] != 0 { a } else { T::ZERO };
                    *o.at().add(cn + 1) = if c.free[cn + 1] != 0 { b } else { T::ZERO };
                    *o.at().add(cn + 2) = if c.free[cn + 2] != 0 { cc } else { T::ZERO };
                }
            }
        }
    });
}

/// Trilinear prolongation from coarse c to fine f, added into ef (each fine number's sum taken in f64, then added).
pub fn prolong_add<T: Real>(f: &Level, c: &Level, ec: &[T], ef: &mut [T]) {
    if threaded(f) {
        let pieces = f.split.pieces();
        assert!(ef.len() >= f.dofs());
        let o = Out(ef.as_mut_ptr());
        // each fine node takes its own sum: pieces with about as many fine nodes in use as each other
        return pool::each(pieces, &|p| {
            // SAFETY: only this piece writes these nodes' dofs, all inside ef (asserted)
            let ef = unsafe { std::slice::from_raw_parts_mut(o.at(), f.dofs()) };
            let (from, to) = f.node_piece(p, pieces);
            prolong_nodes(f, c, ec, ef, from, to);
        });
    }
    prolong_nodes(f, c, ec, ef, 0, f.dofs());
}

/// prolong_add for the fine nodes whose dofs are in from..to (whole nodes).
fn prolong_nodes<T: Real>(f: &Level, c: &Level, ec: &[T], ef: &mut [T], from: usize, to: usize) {
    let [sx, sy, sz] = c.shift;
    let (mut ix, mut iw, mut jx, mut jw, mut kx, mut kw) = ([0usize; 2], [0.0f64; 2], [0usize; 2], [0.0f64; 2], [0usize; 2], [0.0f64; 2]);
    // the fine nodes in use there (no other is free)
    for (lo, hi) in runs_in(&f.runs, from, to) {
        for node in lo / 3..hi / 3 {
            let fi = 3 * node;
            if (f.free[fi] | f.free[fi + 1] | f.free[fi + 2]) == 0 {
                continue;
            }
            let i = node % f.nxn;
            let j = (node / f.nxn) % f.nyn;
            let k = node / (f.nxn * f.nyn);
            let nk = split(k, sz, &mut kx, &mut kw);
            let nj = split(j, sy, &mut jx, &mut jw);
            let ni = split(i, sx, &mut ix, &mut iw);
            let (mut a, mut b, mut cc) = (0.0f64, 0.0f64, 0.0f64);
            for p in 0..nk {
                for q in 0..nj {
                    for r in 0..ni {
                        let w = kw[p] * jw[q] * iw[r];
                        let cn = 3 * (ix[r] + c.nxn * (jx[q] + c.nyn * kx[p]));
                        a += w * ec[cn].wide();
                        b += w * ec[cn + 1].wide();
                        cc += w * ec[cn + 2].wide();
                    }
                }
            }
            if f.free[fi] != 0 {
                ef[fi] = T::of(ef[fi].wide() + a);
            }
            if f.free[fi + 1] != 0 {
                ef[fi + 1] = T::of(ef[fi + 1].wide() + b);
            }
            if f.free[fi + 2] != 0 {
                ef[fi + 2] = T::of(ef[fi + 2].wide() + cc);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_seed_runs_as_javascript_runs_it() {
        // (12345 · 1103515245 + 12345) & 0x7fffffff in JavaScript, and the next two
        let mut seed: u64 = 12345;
        let mut got = Vec::new();
        for _ in 0..3 {
            let v = seed as f64 * 1103515245.0 + 12345.0;
            seed = (v as u64) & 0x7fff_ffff;
            got.push(seed);
        }
        assert_eq!(got, vec![1406932606, 654583808, 1358247936]);
    }

    #[test]
    fn the_seed_table_gives_the_seeds_one_after_another() {
        let t = seed_table();
        let mut seed: u64 = 12345;
        for k in 0..1_000_000 {
            assert_eq!(t[seed_at(k)].to_bits(), ((seed as f64 / 2147483647.0 - 0.5) as f32).to_bits(), "seed {k}");
            let v = seed as f64 * 1103515245.0 + 12345.0;
            seed = (v as u64) & 0x7fff_ffff;
        }
    }

    #[test]
    fn a_plan_pads_to_whole_merges() {
        let (shifts, padded) = coarsening_plan([30, 30, 30], [1.0, 1.0, 1.0], 2e8, 8);
        assert!(!shifts.is_empty());
        let f = 1usize << shifts.len();
        assert_eq!(padded, [30usize.div_ceil(f) * f; 3]);
    }
}
