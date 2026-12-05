//! A shell model: thin walls as the triangles of element.rs on the mesh of their faces, with six freedoms a node,
//! its equations held where the study holds them and factored once (sparse.rs), then solved for each load. What the
//! study does with the answer (stresses, plies, buckling) stays with the study: this gives it each triangle's
//! strains, the forces the walls carry at the nodes, and the walls' stiffness against buckling under given forces.
//! Frame members join them as two-node members (bars) whose stiffness the study gives, so walls and frames are one
//! model (and one model to join to solid parts, tet::walls).

use super::element::{Section, Shell, V3};
use super::sparse::{factor, node_links, Factor, Structure};
use crate::path::{LargeRun, PathModel};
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
    /// two-node members (frame members as beams): their nodes, and their stiffness in world axes (144 numbers a bar,
    /// row-major, the first node's six freedoms then the second's)
    pub bars: Vec<[u32; 2]>,
    kb: Vec<f64>,
    st: Structure,
    /// each freedom's stiffness from the triangles alone (before any holds)
    pub diag: Vec<f64>,
    /// the mean of the triangles' own stiffness along their moves: the scale held freedoms and joins take
    pub scale: f64,
    fixed: Vec<bool>,
    /// the entries hold() added (springs, oblique holds, joins), for the forces they carry (internal_all)
    entries: Vec<Entry>,
    /// the held equations hold() factored (for stands())
    kval: Vec<f64>,
    fac: Option<Factor>,
    kg: Vec<f64>,
    /// large deflection: the walls drawn off true by these movements (6 a node; empty: as drawn), a path under way
    /// (large_begin), and the movements its tangent was last asked at with that tangent factored (None: not yet;
    /// Some(None): it is not positive there)
    drawn: Vec<f64>,
    pub path: Option<LargeRun>,
    at: Vec<f64>,
    tangent: Option<Option<Factor>>,
}

/// The study's rows of each triangle's strains: at its three corners, then its centre.
pub const POINTS: [[f64; 3]; 4] = [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0], [1.0 / 3.0, 1.0 / 3.0, 1.0 / 3.0]];

impl ShellModel {
    /// The walls: nodes `pos` (3 a node), triangles `tris` (corners counter-clockwise seen from the face the sections
    /// are given about), each triangle's corners' surface normals `dirs` (None: each triangle's own), each triangle's
    /// section, and pairs of nodes the study joins (`links`, for the structure only: their stiffness comes as entries).
    pub fn new(pos: &[f64], tris: &[[u32; 3]], dirs: Option<&[[V3; 3]]>, secs: &[Section], links: &[(u32, u32)]) -> ShellModel {
        ShellModel::with_bars(pos, tris, dirs, secs, links, &[], &[])
    }

    /// As new, with two-node members too: `bars` their nodes and `kb` their stiffness in world axes (144 numbers a
    /// bar, row-major: the first node's six freedoms, then the second's).
    #[allow(clippy::too_many_arguments)]
    pub fn with_bars(pos: &[f64], tris: &[[u32; 3]], dirs: Option<&[[V3; 3]]>, secs: &[Section], links: &[(u32, u32)], bars: &[[u32; 2]], kb: &[f64]) -> ShellModel {
        assert_eq!(kb.len(), 144 * bars.len());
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
        let mut joins = links.to_vec();
        joins.extend(bars.iter().map(|b| (b[0], b[1])));
        let (ptr, idx) = node_links(nodes, tris, &joins);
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
        // the members' own, and their scale where there are no triangles
        let (mut bsum, mut bcnt) = (0.0, 0usize);
        for (e, b) in bars.iter().enumerate() {
            let k = &kb[144 * e..144 * (e + 1)];
            for a in 0..2 {
                for f in 0..6 {
                    let i = 6 * a + f;
                    diag[6 * b[a] as usize + f] += k[13 * i];
                    if f < 3 {
                        bsum += k[13 * i];
                        bcnt += 1;
                    }
                }
            }
        }
        let scale = if cnt > 0 { sum / cnt as f64 } else if bcnt > 0 { bsum / bcnt as f64 } else { 1.0 };
        ShellModel {
            nodes,
            tris: tris.to_vec(),
            els,
            bars: bars.to_vec(),
            kb: kb.to_vec(),
            st,
            diag,
            scale,
            fixed: vec![false; 6 * nodes],
            entries: Vec::new(),
            kval: Vec::new(),
            fac: None,
            kg: Vec::new(),
            drawn: Vec::new(),
            path: None,
            at: Vec::new(),
            tangent: None,
        }
    }

    /// Each member's stiffness, 144 numbers a bar.
    pub fn bar_k(&self, e: usize) -> &[f64] {
        &self.kb[144 * e..144 * (e + 1)]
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
        self.entries = entries.to_vec();
        let val = self.held_matrix(&|e| self.els[e].k.clone());
        self.fac = None;
        self.fac = Some(factor(&self.st, &val)?);
        self.kval = val;
        Ok(())
    }

    /// The equations as hold() holds them, with each triangle's stiffness (world, at its corners given) from tri_k:
    /// the held freedoms' rows and columns out and the scale on their diagonals, the members and hold()'s entries in.
    fn held_matrix(&self, tri_k: &dyn Fn(usize) -> Vec<f64>) -> Vec<f64> {
        let fixed = &self.fixed;
        let mut val = self.st.zeros();
        for (e, t) in self.tris.iter().enumerate() {
            let mut kc = tri_k(e);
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
        let mut kc = vec![0.0; 144];
        for (e, b) in self.bars.iter().enumerate() {
            kc.copy_from_slice(&self.kb[144 * e..144 * (e + 1)]);
            for i in 0..12 {
                if fixed[6 * b[i / 6] as usize + i % 6] {
                    for j in 0..12 {
                        kc[12 * i + j] = 0.0;
                        kc[12 * j + i] = 0.0;
                    }
                }
            }
            self.st.add_element(&mut val, b, &kc);
        }
        for g in 0..6 * self.nodes {
            if fixed[g] {
                let n = (g / 6) as u32;
                self.st.add_entry(&mut val, n, g % 6, n, g % 6, self.scale);
            }
        }
        for en in &self.entries {
            if fixed[6 * en.a as usize + en.r as usize] || fixed[6 * en.b as usize + en.c as usize] {
                continue;
            }
            self.st.add_entry(&mut val, en.a, en.r as usize, en.b, en.c as usize, en.k);
        }
        val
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
        for (e, b) in self.bars.iter().enumerate() {
            let k = &self.kb[144 * e..144 * (e + 1)];
            for j in 0..12 {
                let gj = 6 * b[j / 6] as usize + j % 6;
                if !self.fixed[gj] || vals[gj] == 0.0 {
                    continue;
                }
                for i in 0..12 {
                    let gi = 6 * b[i / 6] as usize + i % 6;
                    if !self.fixed[gi] {
                        out[gi] -= k[12 * i + j] * vals[gj];
                    }
                }
            }
        }
        out
    }

    /// held_load with the entries hold() was given too (the joins and springs between a held freedom and a free one).
    pub fn held_load_all(&self, vals: &[f64]) -> Vec<f64> {
        let mut out = self.held_load(vals);
        for en in &self.entries {
            let (ga, gb) = (6 * en.a as usize + en.r as usize, 6 * en.b as usize + en.c as usize);
            if self.fixed[ga] && !self.fixed[gb] {
                out[gb] -= en.k * vals[ga];
            } else if self.fixed[gb] && !self.fixed[ga] {
                out[ga] -= en.k * vals[gb];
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
        let mut w = [0.0; 12];
        for (e, b) in self.bars.iter().enumerate() {
            for i in 0..12 {
                w[i] = u[6 * b[i / 6] as usize + i % 6];
            }
            let k = &self.kb[144 * e..144 * (e + 1)];
            for i in 0..12 {
                let mut s = 0.0;
                for j in 0..12 {
                    s += k[12 * i + j] * w[j];
                }
                f[6 * b[i / 6] as usize + i % 6] += s;
            }
        }
        f
    }

    /// internal with the entries hold() was given too: the whole of K·u, every freedom held or not.
    pub fn internal_all(&self, u: &[f64]) -> Vec<f64> {
        let mut f = self.internal(u);
        for en in &self.entries {
            let (ga, gb) = (6 * en.a as usize + en.r as usize, 6 * en.b as usize + en.c as usize);
            f[ga] += en.k * u[gb];
            if ga != gb {
                f[gb] += en.k * u[ga];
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

    /// Whether the walls stand `lambda` times their loads without buckling: K + λ·Kg positive definite, which it is
    /// exactly when no load factor up to λ buckles them (each mode x has xᵀ(K + λ·Kg)x = xᵀKx·(1 − λ/λₓ), negative
    /// only for 0 < λₓ < λ). One factor, made and dropped. None before hold() and buckling().
    pub fn stands(&self, lambda: f64) -> Option<bool> {
        if self.kval.is_empty() || self.kg.len() != self.kval.len() {
            return None;
        }
        let val: Vec<f64> = self.kval.iter().zip(&self.kg).map(|(&k, &g)| k + lambda * g).collect();
        Some(factor(&self.st, &val).is_ok())
    }

    /// y = Kg·x (6 a node; 0 before buckling() is given the forces).
    pub fn buckling_mul(&self, x: &[f64], y: &mut [f64]) {
        if self.kg.is_empty() {
            y.fill(0.0);
            return;
        }
        self.st.mul(&self.kg, x, y);
    }

    /// Draws the walls off true by amp times shape (6 a node: its moves and turns), strain-free, for a path past their
    /// buckling load (large()); amp 0 draws them as they were.
    pub fn imperfect(&mut self, shape: &[f64], amp: f64) {
        assert_eq!(shape.len(), 6 * self.nodes);
        self.drawn = if amp == 0.0 { Vec::new() } else { shape.iter().map(|v| amp * v).collect() };
        self.tangent = None;
    }

    /// A triangle's freedoms (world, at its corners) from a vector of 6 a node; zeros from an empty one.
    fn gather(&self, e: usize, v: &[f64]) -> [f64; 18] {
        let mut w = [0.0; 18];
        if !v.is_empty() {
            let t = self.tris[e];
            for i in 0..18 {
                w[i] = v[6 * t[i / 6] as usize + i % 6];
            }
        }
        w
    }

    /// Large deflection (Shell::large): the forces the walls carry at the movements u, bent far from where they are
    /// drawn (imperfect), with the members' and hold()'s entries' (straight, as hold() takes them), every freedom.
    pub fn large_forces(&self, u: &[f64]) -> Vec<f64> {
        let ne = self.tris.len();
        let mut fe = vec![0.0; 18 * ne];
        {
            let nt = threads().max(1);
            let out = Out(fe.as_mut_ptr());
            let chunk = ne.div_ceil(nt);
            each(nt, &|th| {
                let o = out;
                for e in th * chunk..((th + 1) * chunk).min(ne) {
                    let (f, _) = self.els[e].large(&self.gather(e, u), &self.gather(e, &self.drawn), false);
                    // SAFETY: each thread writes its own triangles' rows
                    unsafe { std::ptr::copy_nonoverlapping(f.as_ptr(), o.at().add(18 * e), 18) };
                }
            });
        }
        let mut f = vec![0.0; 6 * self.nodes];
        for (e, t) in self.tris.iter().enumerate() {
            for i in 0..18 {
                f[6 * t[i / 6] as usize + i % 6] += fe[18 * e + i];
            }
        }
        let mut w = [0.0; 12];
        for (e, b) in self.bars.iter().enumerate() {
            for i in 0..12 {
                w[i] = u[6 * b[i / 6] as usize + i % 6];
            }
            let k = &self.kb[144 * e..144 * (e + 1)];
            for i in 0..12 {
                let mut s = 0.0;
                for j in 0..12 {
                    s += k[12 * i + j] * w[j];
                }
                f[6 * b[i / 6] as usize + i % 6] += s;
            }
        }
        for en in &self.entries {
            let (ga, gb) = (6 * en.a as usize + en.r as usize, 6 * en.b as usize + en.c as usize);
            f[ga] += en.k * u[gb];
            if ga != gb {
                f[gb] += en.k * u[ga];
            }
        }
        f
    }

    /// The tangent at the movements u, held as hold() holds the equations, factored; None where it is not positive
    /// (past a load the walls can carry, or loose).
    pub fn large_tangent(&self, u: &[f64]) -> Option<Factor> {
        let ne = self.tris.len();
        let mut ke = vec![0.0; 324 * ne];
        {
            let nt = threads().max(1);
            let out = Out(ke.as_mut_ptr());
            let chunk = ne.div_ceil(nt);
            each(nt, &|th| {
                let o = out;
                for e in th * chunk..((th + 1) * chunk).min(ne) {
                    let (_, k) = self.els[e].large(&self.gather(e, u), &self.gather(e, &self.drawn), true);
                    let k = k.expect("asked for");
                    // SAFETY: each thread writes its own triangles' blocks
                    unsafe { std::ptr::copy_nonoverlapping(k.as_ptr(), o.at().add(324 * e), 324) };
                }
            });
        }
        let val = self.held_matrix(&|e| ke[324 * e..324 * (e + 1)].to_vec());
        factor(&self.st, &val).ok()
    }

    /// Each triangle's strains bent far (Shell::large_strains) at the movements u, as strains() lays them out.
    pub fn large_strains(&self, u: &[f64]) -> Vec<f64> {
        let ne = self.tris.len();
        let mut out = vec![0.0; 24 * ne];
        for e in 0..ne {
            let (w, w0) = (self.gather(e, u), self.gather(e, &self.drawn));
            for (k, l) in POINTS.iter().enumerate() {
                out[24 * e + 6 * k..24 * e + 6 * k + 6].copy_from_slice(&self.els[e].large_strains(*l, &w, &w0));
            }
        }
        out
    }

    /// Begins a large-deflection path (crate::path) under the loads b (6 a node; held entries ignored), held as
    /// hold() held the equations, from the walls as drawn now (imperfect) with nothing moved: a first step by the
    /// load to the factor `first`, then steps in how far node `ctrl` moves along `dir` (a unit), each found with its
    /// load factor; to the factor `upto`, or until that node has moved `far` (mm), or past a collapse. Steps settle
    /// to a residual of tol of the loads.
    #[allow(clippy::too_many_arguments)]
    pub fn large_begin(&mut self, b: &[f64], ctrl: usize, dir: [f64; 3], first: f64, upto: f64, far: f64, tol: f64) {
        assert_eq!(b.len(), 6 * self.nodes);
        self.path = Some(LargeRun::new(b, &self.fixed, ctrl, 6, dir, first, upto, far, tol));
        self.tangent = None;
    }

    /// One Newton iteration of the path's step under way (a step settled starts the next); false once it has ended.
    pub fn large_step(&mut self) -> bool {
        let Some(mut r) = self.path.take() else { return false };
        let going = r.step(self);
        self.path = Some(r);
        going
    }

    /// Ends the path: its memory back (the walls stay drawn as imperfect() last drew them).
    pub fn large_drop(&mut self) {
        self.path = None;
        self.at = Vec::new();
        self.tangent = None;
    }
}

/// The walls as crate::path follows them: the tangent factored at each Newton iteration (once for both its solves).
impl PathModel for ShellModel {
    fn held(&self) -> &[bool] {
        &self.fixed
    }

    fn forces(&mut self, u: &[f64]) -> Vec<f64> {
        self.at.clear();
        self.at.extend_from_slice(u);
        self.tangent = None;
        self.large_forces(u)
    }

    fn tangent_solve(&mut self, b: &[f64], _x0: &[f64], _tol: f64) -> (Vec<f64>, usize, bool) {
        if self.tangent.is_none() {
            self.tangent = Some(self.large_tangent(&self.at));
        }
        let Some(Some(fac)) = self.tangent.as_ref() else { return (vec![0.0; b.len()], 0, true) };
        let mut x: Vec<f64> = b.iter().zip(&self.fixed).map(|(&v, &h)| if h { 0.0 } else { v }).collect();
        fac.solve(&self.st, &mut x);
        (x, 1, false)
    }

    /// Left to the study, which knows the walls' materials and plies (large_strains).
    fn peak(&self, _u: &[f64]) -> (f64, [f64; 3]) {
        (0.0, [0.0; 3])
    }
}
