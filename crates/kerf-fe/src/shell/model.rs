//! A shell model: thin walls as the triangles of element.rs on the mesh of their faces, with six freedoms a node,
//! its equations held where the study holds them and factored once (sparse.rs), then solved for each load. What the
//! study does with the answer (stresses, plies, buckling) stays with the study: this gives it each triangle's
//! strains, the forces the walls carry at the nodes, and the walls' stiffness against buckling under given forces.

use super::element::{Section, Shell, V3};
use super::sparse::{factor, node_links, Factor, Structure};
use crate::pool::{each, threads, Out};

/// One entry added to the equations: k at (row freedom r of node a, column freedom c of node b) and its mirror.
#[derive(Clone, Copy, Debug)]
pub struct Entry {
    pub a: u32,
    pub r: u8,
    pub b: u32,
    pub c: u8,
    pub k: f64,
}

pub struct ShellModel {
    pub nodes: usize,
    pub tris: Vec<[u32; 3]>,
    pub els: Vec<Shell>,
    st: Structure,
    /// each freedom's stiffness from the triangles alone (before any holds)
    pub diag: Vec<f64>,
    /// the mean of the triangles' own stiffness along their moves: the scale held freedoms and joins take
    pub scale: f64,
    fixed: Vec<bool>,
    fac: Option<Factor>,
    kg: Vec<f64>,
}

/// The study's rows of each triangle's strains: at its three corners, then its centre.
pub const POINTS: [[f64; 3]; 4] = [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0], [1.0 / 3.0, 1.0 / 3.0, 1.0 / 3.0]];

impl ShellModel {
    /// The walls: nodes `pos` (3 a node), triangles `tris` (corners counter-clockwise seen from the face the sections
    /// are given about), each triangle's corners' surface normals `dirs` (None: each triangle's own), each triangle's
    /// section, and pairs of nodes the study joins (`links`, for the structure only: their stiffness comes as entries).
    pub fn new(pos: &[f64], tris: &[[u32; 3]], dirs: Option<&[[V3; 3]]>, secs: &[Section], links: &[(u32, u32)]) -> ShellModel {
        let nodes = pos.len() / 3;
        let ne = tris.len();
        let p = |v: u32| [pos[3 * v as usize], pos[3 * v as usize + 1], pos[3 * v as usize + 2]];
        // the triangles, on the threads
        let mut slots: Vec<Option<Shell>> = (0..ne).map(|_| None).collect();
        {
            let nt = threads().max(1);
            let out = Out(slots.as_mut_ptr());
            let chunk = ne.div_ceil(nt);
            each(nt, &|t| {
                let o = out;
                for e in t * chunk..((t + 1) * chunk).min(ne) {
                    let x = tris[e].map(p);
                    let s = Shell::new(x, dirs.map(|d| d[e]), &secs[e]);
                    // SAFETY: each thread writes its own triangles' slots
                    unsafe { *o.at().add(e) = Some(s) };
                }
            });
        }
        let els: Vec<Shell> = slots.into_iter().map(|s| s.expect("every triangle made")).collect();
        let (ptr, idx) = node_links(nodes, tris, links);
        let st = Structure::new(nodes, 6, pos, &ptr, &idx);
        let mut diag = vec![0.0; 6 * nodes];
        let (mut sum, mut cnt) = (0.0, 0usize);
        for (e, t) in tris.iter().enumerate() {
            let k = &els[e].k;
            for a in 0..3 {
                for f in 0..6 {
                    let i = 6 * a + f;
                    diag[6 * t[a] as usize + f] += k[19 * i];
                    if f < 3 {
                        sum += k[19 * i];
                        cnt += 1;
                    }
                }
            }
        }
        let scale = if cnt > 0 { sum / cnt as f64 } else { 1.0 };
        ShellModel { nodes, tris: tris.to_vec(), els, st, diag, scale, fixed: vec![false; 6 * nodes], fac: None, kg: Vec::new() }
    }

    /// supernodes and numbers in the factor
    pub fn factor_size(&self) -> (usize, usize) {
        (self.st.supernodes(), self.st.l_len)
    }

    /// Multiplications and additions the factor takes, and its largest front.
    pub fn work(&self) -> (f64, usize) {
        self.st.work()
    }

    /// The equations with the freedoms marked `fixed` held (their rows and columns out, the scale on their
    /// diagonals) and `entries` added (those on a held freedom left out), factored. Err(a freedom with nothing to
    /// stop it, 6·node + freedom).
    pub fn hold(&mut self, fixed: &[bool], entries: &[Entry]) -> Result<(), usize> {
        self.fixed = fixed.to_vec();
        let mut val = self.st.zeros();
        let mut kc = vec![0.0; 324];
        for (e, t) in self.tris.iter().enumerate() {
            kc.copy_from_slice(&self.els[e].k);
            for i in 0..18 {
                if fixed[6 * t[i / 6] as usize + i % 6] {
                    for j in 0..18 {
                        kc[18 * i + j] = 0.0;
                        kc[18 * j + i] = 0.0;
                    }
                }
            }
            self.st.add_element(&mut val, t, &kc);
        }
        for g in 0..6 * self.nodes {
            if fixed[g] {
                let n = (g / 6) as u32;
                self.st.add_entry(&mut val, n, g % 6, n, g % 6, self.scale);
            }
        }
        for en in entries {
            if fixed[6 * en.a as usize + en.r as usize] || fixed[6 * en.b as usize + en.c as usize] {
                continue;
            }
            self.st.add_entry(&mut val, en.a, en.r as usize, en.b, en.c as usize, en.k);
        }
        self.fac = None;
        self.fac = Some(factor(&self.st, &val)?);
        Ok(())
    }

    /// −K·u over the free rows for the held freedoms' values `vals` (0 on the held rows): what holding them at those
    /// values puts on the rest.
    pub fn held_load(&self, vals: &[f64]) -> Vec<f64> {
        let mut out = vec![0.0; 6 * self.nodes];
        for (e, t) in self.tris.iter().enumerate() {
            let k = &self.els[e].k;
            for j in 0..18 {
                let gj = 6 * t[j / 6] as usize + j % 6;
                if !self.fixed[gj] || vals[gj] == 0.0 {
                    continue;
                }
                for i in 0..18 {
                    let gi = 6 * t[i / 6] as usize + i % 6;
                    if !self.fixed[gi] {
                        out[gi] -= k[18 * i + j] * vals[gj];
                    }
                }
            }
        }
        out
    }

    /// Whether the equations are held and factored.
    pub fn held(&self) -> bool {
        self.fac.is_some()
    }

    /// Solves the held equations for `x` in place (6 a node).
    pub fn solve(&self, x: &mut [f64]) {
        self.fac.as_ref().expect("held and factored").solve(&self.st, x);
    }

    /// The forces the triangles carry at the nodes, K·u (6 a node, every freedom).
    pub fn internal(&self, u: &[f64]) -> Vec<f64> {
        let mut f = vec![0.0; 6 * self.nodes];
        let mut w = [0.0; 18];
        for (e, t) in self.tris.iter().enumerate() {
            for i in 0..18 {
                w[i] = u[6 * t[i / 6] as usize + i % 6];
            }
            let k = &self.els[e].k;
            for i in 0..18 {
                let mut s = 0.0;
                for j in 0..18 {
                    s += k[18 * i + j] * w[j];
                }
                f[6 * t[i / 6] as usize + i % 6] += s;
            }
        }
        f
    }

    /// Each triangle's [ε_x ε_y γ_xy κ_x κ_y κ_xy] (on the face its section was given about, in its own axes) at
    /// POINTS: 24 numbers a triangle.
    pub fn strains(&self, u: &[f64]) -> Vec<f64> {
        let ne = self.tris.len();
        let mut out = vec![0.0; 24 * ne];
        let mut w = [0.0; 18];
        for (e, t) in self.tris.iter().enumerate() {
            for i in 0..18 {
                w[i] = u[6 * t[i / 6] as usize + i % 6];
            }
            let q = self.els[e].local(&w);
            for (k, l) in POINTS.iter().enumerate() {
                out[24 * e + 6 * k..24 * e + 6 * k + 6].copy_from_slice(&self.els[e].strains(*l, &q));
            }
        }
        out
    }

    /// Each triangle's axes in the world (9 numbers a triangle, rows x, y, z): the axes its strains are in.
    pub fn frames(&self) -> Vec<f64> {
        let mut out = Vec::with_capacity(9 * self.els.len());
        for el in &self.els {
            out.extend_from_slice(&el.r);
        }
        out
    }

    /// The walls' stiffness against buckling under in-plane forces `n` (N_x, N_y, N_xy per width, 3 a triangle in
    /// its own axes), with the held freedoms' rows and columns out.
    pub fn buckling(&mut self, n: &[f64]) {
        let mut val = self.st.zeros();
        for (e, t) in self.tris.iter().enumerate() {
            let mut kg = self.els[e].kg([n[3 * e], n[3 * e + 1], n[3 * e + 2]]);
            for i in 0..18 {
                if self.fixed[6 * t[i / 6] as usize + i % 6] {
                    for j in 0..18 {
                        kg[18 * i + j] = 0.0;
                        kg[18 * j + i] = 0.0;
                    }
                }
            }
            self.st.add_element(&mut val, t, &kg);
        }
        self.kg = val;
    }

    /// y = Kg·x (6 a node; 0 before buckling() is given the forces).
    pub fn buckling_mul(&self, x: &[f64], y: &mut [f64]) {
        if self.kg.is_empty() {
            y.fill(0.0);
            return;
        }
        self.st.mul(&self.kg, x, y);
    }
}
