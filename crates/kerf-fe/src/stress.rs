//! Stress recovery, as the strength study in src/analysis/fe/structural.ts has it ("stress recovery"): each active
//! cell's strains and stresses at its eight Gauss points (less any thermal strain, plus any stress set on the cell: the
//! friction a sliding contact cell carries, a tightened bolt's tension), extrapolated to its corners and summed into
//! the nodes weighted by its fill. The same sums in the same order as the TypeScript, so the two agree to the last
//! bit: each sum runs over its terms in the TypeScript's order, many sums side by side (which is what lets them run
//! fast). On the pool's threads by slabs of cell planes, each slab holding back what its first plane adds to the nodes
//! below it until the slab before it has added its own, so every node still sums its cells in cell order.

use crate::pool;

/// One element class's matrices for stresses (element.ts ElementMatrices).
pub struct StressMats {
    /// strain at Gauss point g = strain_gauss[g] (6×24, row by row) · the element's 24 displacements; 8 × 144
    pub strain_gauss: Vec<f64>,
    /// the constitutive matrix for E = 1, 6×6
    pub d: Vec<f64>,
}

/// The cells as the study has them, a number each (x fastest).
pub struct Cells<'a> {
    pub n: [usize; 3],
    pub active: &'a [u8],
    /// the element class: mats[cls]
    pub cls: &'a [u8],
    /// the part a cell belongs to
    pub owner: &'a [i16],
    pub fill: &'a [f32],
    pub kfac: &'a [f32],
    pub kprint: &'a [f32],
    /// the share of the solid's strength
    pub sprint: &'a [f32],
    /// the thermal strain α·ΔT, where there are temperatures
    pub eth: Option<&'a [f64]>,
    /// 1 where a cell's strain is not gathered (a contact cell sliding or apart), where there are contacts
    pub loose: Option<&'a [u8]>,
}

/// What every cell shares.
pub struct Setup<'a> {
    pub mats: &'a [StressMats],
    /// value at corner a = Σ_g extrap[a·8 + g] × value at Gauss point g
    pub extrap: &'a [f64],
    /// each part's material
    pub part_mat: &'a [i16],
    /// each material's Young's modulus
    pub e_mod: &'a [f64],
    /// stresses set on cells (Voigt), by cell, each added to every Gauss point's in this order
    pub adds: &'a [(usize, [f64; 6])],
}

/// The nodes' sums, a number each (6 for s and e), and the active cells' stresses at their centres.
pub struct Nodal<'a> {
    /// Σ fill · stress extrapolated to the node, 6 a node
    pub s: &'a mut [f64],
    /// Σ fill · strain extrapolated to the node (loose cells left out), 6 a node
    pub e: &'a mut [f64],
    /// Σ fill
    pub w: &'a mut [f64],
    /// Σ fill without the loose cells
    pub we: Option<&'a mut [f64]>,
    /// Σ fill · E
    pub ee: Option<&'a mut [f64]>,
    /// Σ fill · the share of strength
    pub strength: &'a mut [f64],
    /// the largest fill, and the material and part of the first cell with it (-1: none)
    pub mat_w: &'a mut [f32],
    pub mat: &'a mut [i16],
    pub part: &'a mut [i16],
    /// each active cell, and its stress at the centre times its fill (6 each), as far as there is room
    pub cells: Option<(&'a mut [i32], &'a mut [f64])>,
}

/// A pointer the threads of one job write through, each where no other thread reads or writes.
struct P<T>(*mut T);
impl<T> Clone for P<T> {
    fn clone(&self) -> Self {
        *self
    }
}
impl<T> Copy for P<T> {}
// SAFETY: see above
unsafe impl<T> Send for P<T> {}
unsafe impl<T> Sync for P<T> {}
impl<T> P<T> {
    fn of(s: &mut [T]) -> P<T> {
        P(s.as_mut_ptr())
    }
    /// (a method, so a closure takes the whole P, which is shared, not its pointer)
    #[inline(always)]
    fn at(&self, i: usize) -> *mut T {
        // SAFETY: every caller indexes inside the slice it was made from
        unsafe { self.0.add(i) }
    }
}

/// A class's matrices laid out for the sums: t[j·48 + 6g + r] = strain_gauss[g][r·24 + j], dt[c·6 + r] = D[r·6 + c].
struct Laid {
    t: [f64; 1152],
    dt: [f64; 36],
}

fn laid(m: &StressMats) -> Laid {
    let mut l = Laid { t: [0.0; 1152], dt: [0.0; 36] };
    for g in 0..8 {
        for r in 0..6 {
            for j in 0..24 {
                l.t[j * 48 + 6 * g + r] = m.strain_gauss[144 * g + 24 * r + j];
            }
        }
    }
    for r in 0..6 {
        for c in 0..6 {
            l.dt[c * 6 + r] = m.d[r * 6 + c];
        }
    }
    l
}

/// One recovery: what every slab reads, and where it writes.
struct Job<'a> {
    c: &'a Cells<'a>,
    s: &'a Setup<'a>,
    laid: Vec<Laid>,
    extrap: [f64; 64],
    u: &'a [f64],
    off: [usize; 8],
    ps: P<f64>,
    pe: P<f64>,
    pw: P<f64>,
    pst: P<f64>,
    pmw: P<f32>,
    pm: P<i16>,
    pp: P<i16>,
    pwe: Option<P<f64>>,
    pee: Option<P<f64>>,
    pcl: Option<(P<i32>, P<f64>)>,
    room: usize,
}

impl Job<'_> {
    /// Cell e (its first node n0): its stresses and strains at its corners in `corners` added to their nodes, as the
    /// TypeScript adds them corner by corner, and its centre's stress put in place `at` of the cells' list. (A
    /// function of its own, called cell by cell: WebAssembly swaps in its optimised code between calls, not during
    /// one, and a first study would otherwise run its stresses all in the unoptimised code.)
    #[inline(never)]
    fn cell(&self, e: usize, n0: usize, at: Option<usize>, corners: std::ops::Range<usize>) {
        let (c, s, u, off) = (self.c, self.s, self.u, &self.off);
        let mut ue = [0.0; 24];
        for a in 0..8 {
            let d = 3 * (n0 + off[a]);
            ue[3 * a] = u[d];
            ue[3 * a + 1] = u[d + 1];
            ue[3 * a + 2] = u[d + 2];
        }
        let mat = s.part_mat[c.owner[e] as usize] as usize;
        let ee = s.e_mod[mat] * c.kfac[e] as f64 * c.kprint[e] as f64;
        let l = &self.laid[c.cls[e] as usize];
        let eth = c.eth.map_or(0.0, |t| t[e]);
        // strains at the Gauss points: eg[6g + r] = Σ_j strain_gauss[g][r·24 + j]·ue[j], j in order
        // (in blocks of twelve sums, which stay in registers)
        let mut eg = [0.0; 48];
        for b in 0..4 {
            let mut acc = [0.0; 12];
            for (j, &v) in ue.iter().enumerate() {
                let row: &[f64; 12] = l.t[48 * j + 12 * b..48 * j + 12 * b + 12].try_into().unwrap();
                for q in 0..12 {
                    acc[q] += row[q] * v;
                }
            }
            eg[12 * b..12 * b + 12].copy_from_slice(&acc);
        }
        for g in 0..8 {
            for r in 0..3 {
                eg[6 * g + r] -= eth;
            }
        }
        // stresses: sg[6g + r] = E·Σ_c D[r·6 + c]·eg[6g + c], c in order
        let mut sg = [0.0; 48];
        for g in 0..8 {
            let mut acc = [0.0; 6];
            for cc in 0..6 {
                let x = eg[6 * g + cc];
                for r in 0..6 {
                    acc[r] += l.dt[cc * 6 + r] * x;
                }
            }
            for r in 0..6 {
                sg[6 * g + r] = ee * acc[r];
            }
        }
        if !s.adds.is_empty() {
            let from = s.adds.partition_point(|a| a.0 < e);
            for (_, add) in s.adds[from..].iter().take_while(|a| a.0 == e) {
                for g in 0..8 {
                    for r in 0..6 {
                        sg[6 * g + r] += add[r];
                    }
                }
            }
        }
        let w = c.fill[e];
        let wd = w as f64;
        if let Some((list, stress)) = self.pcl {
            if let Some(at) = at.filter(|&at| at < self.room) {
                let mut centre = [0.0; 6];
                for g in 0..8 {
                    for r in 0..6 {
                        centre[r] += sg[6 * g + r];
                    }
                }
                // SAFETY: place `at` is this slab's, and inside the list (at < room)
                unsafe {
                    *list.at(at) = e as i32;
                    for r in 0..6 {
                        *stress.at(6 * at + r) = (centre[r] / 8.0) * wd;
                    }
                }
            }
        }
        // the corners: Σ_g extrap[a·8 + g]·(value at g), g in order
        let (mut cs, mut ct) = ([0.0; 48], [0.0; 48]);
        for a in 0..8 {
            let (mut s6, mut t6) = ([0.0; 6], [0.0; 6]);
            for g in 0..8 {
                let x = self.extrap[a * 8 + g];
                for r in 0..6 {
                    s6[r] += x * sg[6 * g + r];
                    t6[r] += x * eg[6 * g + r];
                }
            }
            cs[6 * a..6 * a + 6].copy_from_slice(&s6);
            ct[6 * a..6 * a + 6].copy_from_slice(&t6);
        }
        let loose = c.loose.is_some_and(|l| l[e] != 0);
        let sp = c.sprint[e] as f64;
        let owner = c.owner[e];
        // SAFETY: the nodes of these corners are this slab's to write now (see recover)
        unsafe {
            for a in corners {
                let n = n0 + off[a];
                for r in 0..6 {
                    *self.ps.at(6 * n + r) += wd * cs[6 * a + r];
                }
                if !loose {
                    for r in 0..6 {
                        *self.pe.at(6 * n + r) += wd * ct[6 * a + r];
                    }
                }
                *self.pw.at(n) += wd;
                if let Some(we) = self.pwe {
                    if !loose {
                        *we.at(n) += wd;
                    }
                }
                if let Some(eo) = self.pee {
                    *eo.at(n) += wd * ee;
                }
                *self.pst.at(n) += wd * sp;
                if w > *self.pmw.at(n) {
                    *self.pmw.at(n) = w;
                    *self.pm.at(n) = mat as i16;
                    *self.pp.at(n) = owner;
                }
            }
        }
    }

    /// Clears node planes k0..k1 of every sum.
    fn clear(&self, k0: usize, k1: usize) {
        let plane = (self.c.n[0] + 1) * (self.c.n[1] + 1);
        let (a, b) = (k0 * plane, k1 * plane);
        // SAFETY: these planes are this slab's (see recover), and inside every sum
        unsafe {
            std::slice::from_raw_parts_mut(self.ps.at(6 * a), 6 * (b - a)).fill(0.0);
            std::slice::from_raw_parts_mut(self.pe.at(6 * a), 6 * (b - a)).fill(0.0);
            std::slice::from_raw_parts_mut(self.pw.at(a), b - a).fill(0.0);
            std::slice::from_raw_parts_mut(self.pst.at(a), b - a).fill(0.0);
            std::slice::from_raw_parts_mut(self.pmw.at(a), b - a).fill(0.0);
            std::slice::from_raw_parts_mut(self.pm.at(a), b - a).fill(-1);
            std::slice::from_raw_parts_mut(self.pp.at(a), b - a).fill(-1);
            if let Some(we) = self.pwe {
                std::slice::from_raw_parts_mut(we.at(a), b - a).fill(0.0);
            }
            if let Some(eo) = self.pee {
                std::slice::from_raw_parts_mut(eo.at(a), b - a).fill(0.0);
            }
        }
    }
}

/// Recovers the stresses from the displacements u (3 a node), into `out` (which it first clears). Slab p of the
/// cells (cell planes cut[p]..cut[p + 1], about as many active cells each) clears node planes cut[p] + 1 ..=
/// cut[p + 1] (slab 0 from plane 0), then adds its cells' corners in cell order, but for the bottom corners of its
/// first plane, which go to node plane cut[p] after every slab has done the rest: by then the slab below has added
/// its own to that plane, as the TypeScript's cell order has it first. No two slabs write a node at once.
pub fn recover(c: &Cells, s: &Setup, u: &[f64], out: &mut Nodal) {
    let [nx, ny, nz] = c.n;
    let (nxn, nyn) = (nx + 1, ny + 1);
    let nn = nxn * nyn * (nz + 1);
    let cells = nx * ny * nz;
    assert!(u.len() >= 3 * nn && c.active.len() >= cells && c.cls.len() >= cells && c.owner.len() >= cells && c.fill.len() >= cells);
    assert!(c.kfac.len() >= cells && c.kprint.len() >= cells && c.sprint.len() >= cells && s.extrap.len() >= 64);
    assert!(c.eth.is_none_or(|t| t.len() >= cells) && c.loose.is_none_or(|l| l.len() >= cells));
    assert!(out.s.len() >= 6 * nn && out.e.len() >= 6 * nn && out.w.len() >= nn && out.strength.len() >= nn && out.mat_w.len() >= nn && out.mat.len() >= nn && out.part.len() >= nn);
    assert!(out.we.as_ref().is_none_or(|v| v.len() >= nn) && out.ee.as_ref().is_none_or(|v| v.len() >= nn));
    for e in 0..cells {
        if c.active[e] != 0 {
            let m = s.part_mat[c.owner[e] as usize];
            assert!(m >= 0 && (m as usize) < s.e_mod.len() && (c.cls[e] as usize) < s.mats.len() && s.mats[c.cls[e] as usize].strain_gauss.len() >= 1152 && s.mats[c.cls[e] as usize].d.len() >= 36);
        }
    }
    let plane = nx * ny;
    // active cells before each plane: where each slab's cells go in the list, and how the slabs are cut
    let mut before = vec![0usize; nz + 1];
    for k in 0..nz {
        before[k + 1] = before[k] + c.active[k * plane..(k + 1) * plane].iter().filter(|&&a| a != 0).count();
    }
    let threads = pool::threads();
    let pieces = if threads > 1 && nz >= 2 * threads { threads } else { 1 };
    let mut cut = vec![0usize; pieces + 1];
    for p in 1..pieces {
        cut[p] = before.partition_point(|&b| b < before[nz] * p / pieces).clamp(cut[p - 1], nz);
    }
    cut[pieces] = nz;
    let job = Job {
        c,
        s,
        laid: s.mats.iter().map(laid).collect(),
        extrap: s.extrap[..64].try_into().unwrap(),
        u,
        off: [0, 1, nxn, nxn + 1, nxn * nyn, nxn * nyn + 1, nxn * nyn + nxn, nxn * nyn + nxn + 1],
        ps: P::of(out.s),
        pe: P::of(out.e),
        pw: P::of(out.w),
        pst: P::of(out.strength),
        pmw: P::of(out.mat_w),
        pm: P::of(out.mat),
        pp: P::of(out.part),
        pwe: out.we.as_mut().map(|v| P::of(v)),
        pee: out.ee.as_mut().map(|v| P::of(v)),
        room: out.cells.as_ref().map_or(0, |(list, stress)| list.len().min(stress.len() / 6)),
        pcl: out.cells.as_mut().map(|(l, st)| (P::of(l), P::of(st))),
    };
    pool::each(pieces, &|p| {
        let (k0, k1) = (cut[p], cut[p + 1]);
        job.clear(if p == 0 { 0 } else { k0 + 1 }, if p + 1 == pieces { nz + 1 } else { k1 + 1 });
    });
    pool::each(pieces, &|p| {
        let (k0, k1) = (cut[p], cut[p + 1]);
        let mut at = before[k0];
        for k in k0..k1 {
            for j in 0..ny {
                for i in 0..nx {
                    let e = i + nx * (j + ny * k);
                    if c.active[e] != 0 {
                        job.cell(e, i + nxn * (j + nyn * k), Some(at), if k == k0 && k0 > 0 { 4..8 } else { 0..8 });
                        at += 1;
                    }
                }
            }
        }
    });
    if pieces > 1 {
        pool::each(pieces, &|p| {
            let (k0, k1) = (cut[p], cut[p + 1]);
            if k0 == 0 || k0 >= k1 {
                return;
            }
            for j in 0..ny {
                for i in 0..nx {
                    let e = i + nx * (j + ny * k0);
                    if c.active[e] != 0 {
                        job.cell(e, i + nxn * (j + nyn * k0), None, 0..4);
                    }
                }
            }
        });
    }
}
