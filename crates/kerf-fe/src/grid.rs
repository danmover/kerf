//! The grids of the multigrid solve, as src/analysis/fe/solver.ts makes and uses them, step for step and sum for
//! sum (every sum taken in the same order, no fused multiply-add), so the two give the same numbers to the last bit.
//!
//! A level is a box of nx × ny × nz voxel cells with a node at every corner, three unknowns a node (x, y, z), node n
//! = i + NX·(j + NY·k). Each cell in use is an element: E·fill times one element matrix shared by all the cells of
//! its group. Coarser levels merge cells in pairs along some axes; their stiffness is re-discretised from the merged
//! cells (they only precondition).

use crate::element::element;

/// Elements of a level that share one element matrix.
#[derive(Clone, Debug)]
pub struct Group {
    /// 24×24 stiffness for E = 1, row by row
    pub k: Vec<f64>,
    /// the same, column by column: the product works down a column at a time, each row's sum still taken from
    /// column 0 to 23 as the generated TypeScript takes it, so it gives the same numbers four or more rows at once
    pub kt: Vec<f64>,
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
        Group { k, kt, kdiag, act, stiff }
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
    pub omega: f64,
    /// how this level was made from the finer one: 1 = cells merged in pairs along that axis
    pub shift: [u32; 3],
    // scratch
    pub r: Vec<f64>,
    pub x: Vec<f64>,
    pub t: Vec<f64>,
    pub s: Vec<f64>,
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
    Level {
        nx,
        ny,
        nz,
        nxn,
        nyn,
        nzn,
        dims,
        groups,
        dense,
        bc,
        springs: springs.filter(|s| !s.node.is_empty()),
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

/// y += stiff[e] · K · x over every element of the group (ebeProduct). Each row's sum runs over the columns in order,
/// with each product rounded before it is added, as the generated TypeScript has it.
pub fn ebe(g: &Group, nxn: usize, nxy: usize, x: &[f64], y: &mut [f64]) {
    let o = [0, 3, 3 * nxn, 3 * nxn + 3, 3 * nxy, 3 * nxy + 3, 3 * (nxy + nxn), 3 * (nxy + nxn) + 3];
    let kt = &g.kt[..576];
    let mut u = [0.0f64; 24];
    for (&n0, &s) in g.act.iter().zip(&g.stiff) {
        let d = 3 * n0 as usize;
        for a in 0..8 {
            let b = d + o[a];
            u[3 * a] = x[b];
            u[3 * a + 1] = x[b + 1];
            u[3 * a + 2] = x[b + 2];
        }
        let mut t = [0.0f64; 24];
        rows(kt, &u, &mut t);
        for a in 0..8 {
            let b = d + o[a];
            y[b] += s * t[3 * a];
            y[b + 1] += s * t[3 * a + 1];
            y[b + 2] += s * t[3 * a + 2];
        }
    }
}

/// t = K·u for one element: t[r] = K[r][0]·u0 + K[r][1]·u1 + … + K[r][23]·u23, left to right, each product rounded
/// before it is added. `kt` is K column by column, so a column's 24 products go into the 24 sums side by side.
#[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
#[inline(always)]
fn rows(kt: &[f64], u: &[f64; 24], t: &mut [f64; 24]) {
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
fn rows(kt: &[f64], u: &[f64; 24], t: &mut [f64; 24]) {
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

/// y = K x (zeroed on held dofs when masked). x must be zero on held dofs.
pub fn apply_k(l: &Level, x: &[f64], y: &mut [f64], masked: bool) {
    y.fill(0.0);
    let nxy = l.nxn * l.nyn;
    for g in &l.groups {
        ebe(g, l.nxn, nxy, x, y);
    }
    if let Some(sp) = &l.springs {
        let k = &sp.k;
        for (q, &n) in sp.node.iter().enumerate() {
            let d = 3 * n as usize;
            let o = 6 * q;
            let (a, b, c) = (x[d], x[d + 1], x[d + 2]);
            y[d] += k[o] * a + k[o + 3] * b + k[o + 5] * c;
            y[d + 1] += k[o + 3] * a + k[o + 1] * b + k[o + 4] * c;
            y[d + 2] += k[o + 5] * a + k[o + 4] * b + k[o + 2] * c;
        }
    }
    if masked {
        for &i in &l.fixed {
            y[i as usize] = 0.0;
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
/// where springs couple a node.
pub fn jacobi(l: &Level, r: &[f64], t: Option<&[f64]>, out: &mut [f64], add: bool, w: f64) {
    let inv = &l.inv_diag;
    let n = out.len();
    match t {
        Some(t) => {
            if add {
                for i in 0..n {
                    out[i] += w * inv[i] * (r[i] - t[i]);
                }
            } else {
                for i in 0..n {
                    out[i] = w * inv[i] * (r[i] - t[i]);
                }
            }
        }
        None => {
            if add {
                for i in 0..n {
                    out[i] += w * inv[i] * r[i];
                }
            } else {
                for i in 0..n {
                    out[i] = w * inv[i] * r[i];
                }
            }
        }
    }
    let bn = &l.block_node;
    if bn.is_empty() {
        return;
    }
    let bi = &l.block_inv;
    for (q, &node) in bn.iter().enumerate() {
        let d = 3 * node as usize;
        let o = 9 * q;
        let (a, b, c) = match t {
            Some(t) => (r[d] - t[d], r[d + 1] - t[d + 1], r[d + 2] - t[d + 2]),
            None => (r[d], r[d + 1], r[d + 2]),
        };
        out[d] += w * (bi[o] * a + bi[o + 1] * b + bi[o + 2] * c);
        out[d + 1] += w * (bi[o + 3] * a + bi[o + 4] * b + bi[o + 5] * c);
        out[d + 2] += w * (bi[o + 6] * a + bi[o + 7] * b + bi[o + 8] * c);
    }
}

/// Largest eigenvalue of D⁻¹K by power iteration, for the Jacobi damping factor (from the same pseudo-random start
/// as the TypeScript: its seed is worked in doubles, then cut to 31 bits).
pub fn estimate_lambda(l: &mut Level) -> f64 {
    let mut x = std::mem::take(&mut l.r);
    let mut y = std::mem::take(&mut l.t);
    let mut z = std::mem::take(&mut l.s);
    let mut seed: u64 = 12345;
    for i in 0..x.len() {
        let v = seed as f64 * 1103515245.0 + 12345.0;
        seed = (v as u64) & 0x7fff_ffff;
        x[i] = if l.free[i] != 0 { seed as f64 / 2147483647.0 - 0.5 } else { 0.0 };
    }
    let mut lam = 1.0;
    let mut out = None;
    for _ in 0..10 {
        apply_k(l, &x, &mut z, true);
        jacobi(l, &z, None, &mut y, false, 1.0);
        let mut nx = 0.0;
        let mut ny = 0.0;
        for i in 0..x.len() {
            nx += x[i] * x[i];
            ny += y[i] * y[i];
        }
        if ny == 0.0 || nx == 0.0 {
            out = Some(1.0);
            break;
        }
        lam = (ny / nx).sqrt();
        let inv = 1.0 / ny.sqrt();
        for i in 0..x.len() {
            x[i] = y[i] * inv;
        }
    }
    l.r = x;
    l.t = y;
    l.s = z;
    out.unwrap_or(lam)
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

/// Restriction (the transpose of trilinear prolongation) from fine f to coarse c.
pub fn restrict(f: &Level, c: &Level, rf: &[f64], rc: &mut [f64]) {
    rc.fill(0.0);
    let [sx, sy, sz] = c.shift;
    let (mut ix, mut iw, mut jx, mut jw, mut kx, mut kw) = ([0usize; 2], [0.0f64; 2], [0usize; 2], [0.0f64; 2], [0usize; 2], [0.0f64; 2]);
    for k in 0..f.nzn {
        let nk = split(k, sz, &mut kx, &mut kw);
        for j in 0..f.nyn {
            let nj = split(j, sy, &mut jx, &mut jw);
            for i in 0..f.nxn {
                let fi = 3 * (i + f.nxn * (j + f.nyn * k));
                let (a, b, cc) = (rf[fi], rf[fi + 1], rf[fi + 2]);
                if a == 0.0 && b == 0.0 && cc == 0.0 {
                    continue;
                }
                let ni = split(i, sx, &mut ix, &mut iw);
                for p in 0..nk {
                    for q in 0..nj {
                        for r in 0..ni {
                            let w = kw[p] * jw[q] * iw[r];
                            let cn = 3 * (ix[r] + c.nxn * (jx[q] + c.nyn * kx[p]));
                            rc[cn] += w * a;
                            rc[cn + 1] += w * b;
                            rc[cn + 2] += w * cc;
                        }
                    }
                }
            }
        }
    }
    for (v, &fr) in rc.iter_mut().zip(&c.free) {
        if fr == 0 {
            *v = 0.0;
        }
    }
}

/// Trilinear prolongation from coarse c to fine f, added into ef.
pub fn prolong_add(f: &Level, c: &Level, ec: &[f64], ef: &mut [f64]) {
    let [sx, sy, sz] = c.shift;
    let (mut ix, mut iw, mut jx, mut jw, mut kx, mut kw) = ([0usize; 2], [0.0f64; 2], [0usize; 2], [0.0f64; 2], [0usize; 2], [0.0f64; 2]);
    for k in 0..f.nzn {
        let nk = split(k, sz, &mut kx, &mut kw);
        for j in 0..f.nyn {
            let nj = split(j, sy, &mut jx, &mut jw);
            for i in 0..f.nxn {
                let fi = 3 * (i + f.nxn * (j + f.nyn * k));
                if (f.free[fi] | f.free[fi + 1] | f.free[fi + 2]) == 0 {
                    continue;
                }
                let ni = split(i, sx, &mut ix, &mut iw);
                let (mut a, mut b, mut cc) = (0.0, 0.0, 0.0);
                for p in 0..nk {
                    for q in 0..nj {
                        for r in 0..ni {
                            let w = kw[p] * jw[q] * iw[r];
                            let cn = 3 * (ix[r] + c.nxn * (jx[q] + c.nyn * kx[p]));
                            a += w * ec[cn];
                            b += w * ec[cn + 1];
                            cc += w * ec[cn + 2];
                        }
                    }
                }
                if f.free[fi] != 0 {
                    ef[fi] += a;
                }
                if f.free[fi + 1] != 0 {
                    ef[fi + 1] += b;
                }
                if f.free[fi + 2] != 0 {
                    ef[fi + 2] += cc;
                }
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
    fn a_plan_pads_to_whole_merges() {
        let (shifts, padded) = coarsening_plan([30, 30, 30], [1.0, 1.0, 1.0], 2e8, 8);
        assert!(!shifts.is_empty());
        let f = 1usize << shifts.len();
        assert_eq!(padded, [30usize.div_ceil(f) * f; 3]);
    }
}
