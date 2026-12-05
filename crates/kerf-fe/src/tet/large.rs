//! Large deflection of quadratic tetrahedra (step 5.7 of Kerf v2): the total Lagrangian form with Saint Venant and
//! Kirchhoff's material, right where strains stay small however far the elements turn (a column bowed far over, a
//! plate rippled past its buckling load). The strain is Green and Lagrange's, E = ½·(FᵀF − I) with F = I + ∇u; the
//! stress the second Piola–Kirchhoff, S = λ·tr E·I + 2μ·E; the nodes' internal forces ∫P·∇N dV over the part as drawn
//! (P = F·S); the tangent's product with a movement x, ∫δP·∇N dV with δP = ∇x·S + F·δS and δS of δE = sym(Fᵀ·∇x):
//! symmetric, and the small-movement stiffness itself where nothing has moved. Both on the four-point rule, which sums
//! the small-movement forces exactly (the stress then linear, the forces' integrand quadratic).
//!
//! A part can be drawn imperfect for it (Model::imperfect): its corners moved by a small multiple of a shape (its
//! first buckled one), its middles kept at their edges' middles, so its elements stay straight-sided.

use super::par;
use super::tet10::{shape_grads, Tet10, GAUSS};
use crate::pool::Out;

/// Where a tangent is taken: per element, at each of the four points, F (row by row) then S (xx, yy, zz, xy, yz, zx).
pub struct LargeState {
    pub at: Vec<[[f64; 15]; 4]>,
}

/// An element's ten nodes' entries of a vector (3 a node).
#[inline]
fn gather(q: &[u32; 10], u: &[f64]) -> [[f64; 3]; 10] {
    let mut ue = [[0.0; 3]; 10];
    for n in 0..10 {
        let b = 3 * q[n] as usize;
        ue[n] = [u[b], u[b + 1], u[b + 2]];
    }
    ue
}

/// ∇v at a point (∂v_i/∂x_j), from the nodes' values and the shapes' gradients there.
#[inline]
fn grad_of(ve: &[[f64; 3]; 10], d: &[[f64; 3]; 10]) -> [[f64; 3]; 3] {
    let mut g = [[0.0; 3]; 3];
    for n in 0..10 {
        for i in 0..3 {
            let v = ve[n][i];
            g[i][0] += v * d[n][0];
            g[i][1] += v * d[n][1];
            g[i][2] += v * d[n][2];
        }
    }
    g
}

/// Saint Venant–Kirchhoff: S of the Green–Lagrange strain of F = I + H.
#[inline]
fn svk(h: &[[f64; 3]; 3], lam: f64, mu: f64) -> [f64; 6] {
    // E = ½(H + Hᵀ + HᵀH)
    let e = |i: usize, j: usize| 0.5 * (h[i][j] + h[j][i] + h[0][i] * h[0][j] + h[1][i] * h[1][j] + h[2][i] * h[2][j]);
    let (exx, eyy, ezz) = (e(0, 0), e(1, 1), e(2, 2));
    let tr = exx + eyy + ezz;
    [lam * tr + 2.0 * mu * exx, lam * tr + 2.0 * mu * eyy, lam * tr + 2.0 * mu * ezz, 2.0 * mu * e(0, 1), 2.0 * mu * e(1, 2), 2.0 * mu * e(2, 0)]
}

/// A · S (A 3 × 3, S symmetric as xx, yy, zz, xy, yz, zx).
#[inline]
fn times_sym(a: &[[f64; 3]; 3], s: &[f64; 6]) -> [[f64; 3]; 3] {
    let m = [[s[0], s[3], s[5]], [s[3], s[1], s[4]], [s[5], s[4], s[2]]];
    let mut out = [[0.0; 3]; 3];
    for i in 0..3 {
        for j in 0..3 {
            out[i][j] = a[i][0] * m[0][j] + a[i][1] * m[1][j] + a[i][2] * m[2][j];
        }
    }
    out
}

/// Adds w·P·∇N_n to each node's force.
#[inline]
fn add_forces(fe: &mut [[f64; 3]; 10], p: &[[f64; 3]; 3], d: &[[f64; 3]; 10], w: f64) {
    for n in 0..10 {
        for i in 0..3 {
            fe[n][i] += w * (p[i][0] * d[n][0] + p[i][1] * d[n][1] + p[i][2] * d[n][2]);
        }
    }
}

/// Adds an element's nodal values into a vector (3 a node) through its raw pointer.
///
/// # Safety
/// No other element run at the same time may share a node (Tet10::each_slab).
#[inline]
unsafe fn scatter(yo: &Out, q: &[u32; 10], fe: &[[f64; 3]; 10]) {
    for n in 0..10 {
        let b = 3 * q[n] as usize;
        *yo.at().add(b) += fe[n][0];
        *yo.at().add(b + 1) += fe[n][1];
        *yo.at().add(b + 2) += fe[n][2];
    }
}

impl Tet10 {
    /// The internal forces at the movements u (3 a node) into f, and the state the tangent there is taken at.
    pub fn large_state(&self, u: &[f64], f: &mut [f64]) -> LargeState {
        let mut at = vec![[[0.0; 15]; 4]; self.el.len()];
        par::chunks(f, &|_, c| c.fill(0.0));
        let fo = Out(f.as_mut_ptr());
        let ao = Out(at.as_mut_ptr());
        self.each_slab(&|k| {
            let q = &self.el[k];
            let ue = gather(q, u);
            let (lam, mu) = self.lm[k];
            let w = self.vol[k] / 4.0;
            let mut fe = [[0.0; 3]; 10];
            let mut st = [[0.0; 15]; 4];
            for (p, &l) in GAUSS.iter().enumerate() {
                let d = shape_grads(&self.grad[k], l);
                let h = grad_of(&ue, &d);
                let s = svk(&h, lam, mu);
                let mut fm = h;
                for i in 0..3 {
                    fm[i][i] += 1.0;
                }
                add_forces(&mut fe, &times_sym(&fm, &s), &d, w);
                for i in 0..3 {
                    st[p][3 * i..3 * i + 3].copy_from_slice(&fm[i]);
                }
                st[p][9..].copy_from_slice(&s);
            }
            // SAFETY: element k's state is its own; its nodes are no other running element's (each_slab)
            unsafe {
                *ao.at().add(k) = st;
                scatter(&fo, q, &fe);
            }
        });
        LargeState { at }
    }

    /// y = K_T·x, the tangent at the state st (large_state) times the movement x (3 a node).
    pub fn large_apply(&self, st: &LargeState, x: &[f64], y: &mut [f64]) {
        par::chunks(y, &|_, c| c.fill(0.0));
        let yo = Out(y.as_mut_ptr());
        self.each_slab(&|k| {
            let q = &self.el[k];
            let xe = gather(q, x);
            let (lam, mu) = self.lm[k];
            let w = self.vol[k] / 4.0;
            let mut fe = [[0.0; 3]; 10];
            for (p, &l) in GAUSS.iter().enumerate() {
                let d = shape_grads(&self.grad[k], l);
                let g = grad_of(&xe, &d);
                let a = &st.at[k][p];
                let fm = [[a[0], a[1], a[2]], [a[3], a[4], a[5]], [a[6], a[7], a[8]]];
                let s = [a[9], a[10], a[11], a[12], a[13], a[14]];
                // δE = sym(Fᵀ·G), δS = λ·tr δE·I + 2μ·δE
                let de = |i: usize, j: usize| 0.5 * (fm[0][i] * g[0][j] + fm[1][i] * g[1][j] + fm[2][i] * g[2][j] + g[0][i] * fm[0][j] + g[1][i] * fm[1][j] + g[2][i] * fm[2][j]);
                let (exx, eyy, ezz) = (de(0, 0), de(1, 1), de(2, 2));
                let tr = exx + eyy + ezz;
                let ds = [lam * tr + 2.0 * mu * exx, lam * tr + 2.0 * mu * eyy, lam * tr + 2.0 * mu * ezz, 2.0 * mu * de(0, 1), 2.0 * mu * de(1, 2), 2.0 * mu * de(2, 0)];
                // δP = G·S + F·δS
                let (gs, fds) = (times_sym(&g, &s), times_sym(&fm, &ds));
                let mut dp = [[0.0; 3]; 3];
                for i in 0..3 {
                    for j in 0..3 {
                        dp[i][j] = gs[i][j] + fds[i][j];
                    }
                }
                add_forces(&mut fe, &dp, &d, w);
            }
            // SAFETY: as in large_state
            unsafe { scatter(&yo, q, &fe) };
        });
    }

    /// Each element's stress at its corners (xx, yy, zz, xy, yz, zx) under the movements u, large: the second
    /// Piola–Kirchhoff stress of the strain there (as the small-movement stress where little has moved, and turned with
    /// the element however far it turns: its von Mises stress is the true stress's while strains stay small).
    pub fn large_corner_stresses(&self, u: &[f64]) -> Vec<[[f64; 6]; 4]> {
        let mut out = vec![[[0.0; 6]; 4]; self.el.len()];
        let corners: [[f64; 4]; 4] = [[1.0, 0.0, 0.0, 0.0], [0.0, 1.0, 0.0, 0.0], [0.0, 0.0, 1.0, 0.0], [0.0, 0.0, 0.0, 1.0]];
        par::chunks(&mut out, &|o, c| {
            for (i, v) in c.iter_mut().enumerate() {
                let k = o + i;
                let ue = gather(&self.el[k], u);
                let (lam, mu) = self.lm[k];
                for m in 0..4 {
                    let d = shape_grads(&self.grad[k], corners[m]);
                    v[m] = svk(&grad_of(&ue, &d), lam, mu);
                }
            }
        });
        out
    }

    /// Moves the corners from x0 (the part as drawn) by amp times shape (3 a node, over every node: the corners' read),
    /// the middles to their edges' middles, and works the elements' gradients and volumes out again there.
    pub fn redraw(&mut self, x0: &[[f64; 3]], shape: &[f64], amp: f64) {
        let nc = self.corners;
        for n in 0..nc {
            for d in 0..3 {
                self.x[n][d] = x0[n][d] + amp * shape[3 * n + d];
            }
        }
        for (i, &(a, b)) in self.ends.iter().enumerate() {
            let (pa, pb) = (self.x[a as usize], self.x[b as usize]);
            self.x[nc + i] = [(pa[0] + pb[0]) / 2.0, (pa[1] + pb[1]) / 2.0, (pa[2] + pb[2]) / 2.0];
        }
        let (x, el) = (&self.x, &self.el);
        let vo = Out(self.vol.as_mut_ptr());
        par::chunks(&mut self.grad, &|o, c| {
            for (i, g) in c.iter_mut().enumerate() {
                let q = &el[o + i];
                let (gq, v) = super::tet10::gradients([x[q[0] as usize], x[q[1] as usize], x[q[2] as usize], x[q[3] as usize]]);
                *g = gq;
                // SAFETY: element o + i's volume is this chunk's own
                unsafe { *vo.at().add(o + i) = v };
            }
        });
    }
}

/// One point of a large-deflection path: the load factor, how far the control point has moved along the way its
/// buckled shape moves it (mm), its whole movement, and the largest von Mises stress anywhere (MPa) with where; and
/// the path's Newton and conjugate gradient iterations so far.
#[derive(Clone, Debug)]
pub struct PathPoint {
    pub lam: f64,
    pub along: f64,
    pub moved: [f64; 3],
    pub peak: f64,
    pub peak_at: [f64; 3],
    pub newtons: usize,
    pub cgs: usize,
}

/// Why a path ended.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum PathEnd {
    /// it reached the load factor it was to go to
    Reached,
    /// the load it carries fell from its largest: past a collapse
    Collapsed,
    /// the control point moved as far as it was to
    Far,
    /// the steps would not settle however small
    Stuck,
}

/// A large-deflection path (Model::large_begin): the loads b stepped up from nothing, the control point's movement
/// along its way (dir) stepped and the load factor found for each (displacement control: past a buckling load and a
/// collapse alike, where the load goes no higher).
pub struct LargeRun {
    pub b: Vec<f64>,
    pub ctrl: usize,
    pub dir: [f64; 3],
    /// where to stop: the load factor to reach, and how far the control point may move
    pub upto: f64,
    pub far: f64,
    /// the residual a step settles to (of the loads')
    pub tol: f64,
    pub u: Vec<f64>,
    pub lam: f64,
    /// the last state settled, and the one before it (the predictor's secant)
    pub last: (Vec<f64>, f64),
    pub before: Option<(Vec<f64>, f64)>,
    /// the step in the control point's movement next taken, the smallest it may shrink to, and which way the steps
    /// go (the way the first step, by the load, moved it)
    pub step: f64,
    pub least: f64,
    pub sense: f64,
    /// the state of the step under way: its target movement (none: a step to `upto` by the load), Newton iterations
    pub target: Option<f64>,
    pub newton: usize,
    pub last_res: f64,
    /// K_T⁻¹·b last found (its next solve starts there)
    pub c: Vec<f64>,
    pub path: Vec<PathPoint>,
    pub end: Option<PathEnd>,
    /// totals: steps taken and thrown back, Newton iterations, conjugate gradient iterations (all, and those for
    /// K_T⁻¹·b), and how often the preconditioner was drawn again on the part as bent
    pub steps: usize,
    pub rejected: usize,
    pub newtons: usize,
    pub cgs: usize,
    pub cgs_b: usize,
    pub redrawn: usize,
}

impl LargeRun {
    pub fn along(&self, u: &[f64]) -> f64 {
        let b = 3 * self.ctrl;
        u[b] * self.dir[0] + u[b + 1] * self.dir[1] + u[b + 2] * self.dir[2]
    }
}

impl Tet10 {
    /// A copy drawn where the movements u (3 a node) take it: its corners moved by them, its middles at their edges'
    /// middles (straight-sided, as redraw draws them); for a preconditioner that turns with a part bent far.
    pub fn moved_by(&self, u: &[f64]) -> Tet10 {
        let mut t = self.clone();
        let x0 = self.x[..self.corners].to_vec();
        t.redraw(&x0, u, 1.0);
        t
    }

    /// How far any element has turned (at its middle) from the movements u0 to u: the largest size of the axial
    /// vector of the skew part of ∇(u − u0), the sine of the angle while strains stay small.
    pub fn large_turn(&self, u0: &[f64], u: &[f64]) -> f64 {
        let mut t = vec![0.0; self.el.len()];
        par::chunks(&mut t, &|o, c| {
            for (i, v) in c.iter_mut().enumerate() {
                let k = o + i;
                let q = &self.el[k];
                let mut ue = [[0.0; 3]; 10];
                for n in 0..10 {
                    let b = 3 * q[n] as usize;
                    ue[n] = [u[b] - u0[b], u[b + 1] - u0[b + 1], u[b + 2] - u0[b + 2]];
                }
                let h = grad_of(&ue, &shape_grads(&self.grad[k], [0.25; 4]));
                let w = [h[2][1] - h[1][2], h[0][2] - h[2][0], h[1][0] - h[0][1]];
                *v = 0.5 * (w[0] * w[0] + w[1] * w[1] + w[2] * w[2]).sqrt();
            }
        });
        t.into_iter().fold(0.0, f64::max)
    }

    /// The largest von Mises stress at any element's corners under the movements u, large (large_corner_stresses),
    /// and where.
    pub fn large_peak(&self, u: &[f64]) -> (f64, [f64; 3]) {
        let s = self.large_corner_stresses(u);
        let (mut best, mut at) = (0.0, [0.0; 3]);
        for (k, e) in s.iter().enumerate() {
            for (m, c) in e.iter().enumerate() {
                let v = super::tet10::mises(c);
                if v > best {
                    best = v;
                    at = self.x[self.el[k][m] as usize];
                }
            }
        }
        (best, at)
    }
}
