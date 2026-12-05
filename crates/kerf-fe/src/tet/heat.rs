//! Heat through a part meshed in quadratic tetrahedra (step 5.8 of Kerf v2): conduction through the elements, their
//! heat capacity (consistent, ∫ρc·NᵢNⱼ dV), films and radiation on the boundary faces, heat made in the elements or let
//! in through faces, and nodes held at a temperature. The steady state by Newton's method (radiation goes as T⁴), and a
//! warm-up over time by BDF2 on steps of its own choosing, each as long as its error estimate allows.
//!
//! Each linear solve is conjugate gradients with a two-level preconditioner, as solve.rs's for the stiffness: Chebyshev
//! smoothing on the quadratic nodes, and smoothed aggregation on the linear (corner) model, whose matrix is the quadratic
//! one's on corner temperatures (each term's linear form: P1 conduction, capacity and face terms, as the quadratic
//! elements hold every linear field exactly). Units: mm, W, °C (kelvin in radiation), J, s.

use std::sync::Mutex;

use super::amg::{chebyshev, top, Amg, Csr, Work, RATIO};
use super::fx::FxMap;
use super::joined::{face_shapes, HeatFace, Ties};
use super::par;
use super::radiation::Enclosure;
use super::solve::pcg;
use super::tet10::{shape_grads, Tet10, CORNER_EDGES, EDGES, GAUSS, MASS};
use crate::pool::Out;

/// 0 °C in kelvin.
pub const K0: f64 = 273.15;
/// Stefan and Boltzmann's constant for areas in mm², W/(mm²·K⁴) (the app's 5.670374e-8 W/(m²·K⁴)).
pub const SIGMA: f64 = 5.670374e-14;

const A1: f64 = 0.059_715_871_789_769_82;
const B1: f64 = 0.470_142_064_105_115_09;
const A2: f64 = 0.797_426_985_353_087_2;
const B2: f64 = 0.101_286_507_323_456_33;
const W1: f64 = 0.132_394_152_788_506_19;
const W2: f64 = 0.125_939_180_544_827_14;
/// Dunavant's seven-point rule on a triangle, exact for quintics: each point's shares of the corners, and its weight (a
/// share of the area).
pub const FACE7: [([f64; 3], f64); 7] = [
    ([1.0 / 3.0, 1.0 / 3.0, 1.0 / 3.0], 0.225),
    ([A1, B1, B1], W1),
    ([B1, A1, B1], W1),
    ([B1, B1, A1], W1),
    ([A2, B2, B2], W2),
    ([B2, A2, B2], W2),
    ([B2, B2, A2], W2),
];

/// A six-node triangle's ∫NᵢNⱼ dA over A/180 (corners a, b, c, then the middles of ab, bc, ca): a corner with itself 6,
/// with another corner −1, with the middle of the edge opposite it −4 and of its own edges nothing; a middle with itself
/// 32 and with another 16. A corner's row sums to nothing (its shape's integral), a middle's to 60 (A/3).
pub const FACE_MASS: [[f64; 6]; 6] = [
    [6.0, -1.0, -1.0, 0.0, -4.0, 0.0],
    [-1.0, 6.0, -1.0, 0.0, 0.0, -4.0],
    [-1.0, -1.0, 6.0, -4.0, 0.0, 0.0],
    [0.0, 0.0, -4.0, 32.0, 16.0, 16.0],
    [-4.0, 0.0, 0.0, 16.0, 32.0, 16.0],
    [0.0, -4.0, 0.0, 16.0, 16.0, 32.0],
];

/// Chebyshev smoothing's degree on the quadratic nodes: one step either side of the linear model's correction (on a
/// part meshed for heat, two or three steps take fewer iterations but more time).
const DEGREE: usize = 1;
/// The warm-up's highest order, and how much longer each step may be than the last at each order (variable-step BDF3
/// stays stable while each step is under about 1.6 times the last).
const ORDER: usize = 3;
const GROW: [f64; 4] = [2.0, 2.0, 2.0, 1.5];
/// Each warm-up step's solve goes this far below the residual its first guess (the last steps carried on) leaves: its
/// error then a small share of the step's own, which the step size is kept to. The first step, with nothing before it
/// to carry on, goes FIRST_SOLVE below: its first guess is only the start, and what its solve misses stays in every
/// later step (a sealed part keeps it to the end), and makes their errors look larger, so their steps shorter.
const WARM_SOLVE: f64 = 1e-2;
const FIRST_SOLVE: f64 = 1e-6;

/// The heat problem on a mesh: what its elements, boundary faces and nodes have, and its solve's preconditioner.
pub struct Heat {
    /// per element: conductivity, W/(mm·K); heat capacity, J/(mm³·K); heat made, W/mm³, and as much more each kelvin
    /// warmer, W/(mm³·K) (a current's, as its conductor's resistance changes: set_made; empty: none)
    pub k: Vec<f64>,
    pub rc: Vec<f64>,
    pub q: Vec<f64>,
    pub qt: Vec<f64>,
    /// per boundary face (Tet10::faces): film coefficient, W/(mm²·K), and its air's temperature, °C; emissivity; heat let
    /// in, W/mm²; the radiation it takes in from all it sees, W/mm² (σ·T⁴ of the surroundings where it sees only them);
    /// and its area, mm²
    pub h: Vec<f64>,
    pub ta: Vec<f64>,
    pub eps: Vec<f64>,
    pub flux: Vec<f64>,
    pub g: Vec<f64>,
    pub area: Vec<f64>,
    /// per node: the temperature it is held at, °C (NaN where free), and whether it is held
    pub fixed: Vec<f64>,
    pub held: Vec<bool>,
    /// per element: its boundary faces (flist[ffirst[k]..ffirst[k + 1]]); per face, its six nodes' places in its element
    ffirst: Vec<u32>,
    flist: Vec<u32>,
    fplace: Vec<[u8; 6]>,
    /// per corner: the elements it is a corner of (round[rfirst[c]..rfirst[c + 1]]), the boundary faces it is a corner
    /// of (fround[cfirst[c]..cfirst[c + 1]]), and its neighbours along the edges, itself among them, in order
    /// (adj[afirst[c]..afirst[c + 1]])
    rfirst: Vec<u32>,
    round: Vec<u32>,
    cfirst: Vec<u32>,
    fround: Vec<u32>,
    afirst: Vec<u32>,
    adj: Vec<u32>,
    /// the six-node shapes at the face rule's points
    fsh: [[f64; 6]; 7],
    /// the radiation's tangent 4εσT³ at each face's points, W/(mm²·K) (empty: nothing radiates)
    rd: Vec<[f64; 7]>,
    /// the heat capacity's weight in the operator: α₀/Δt of a time step (nothing in the steady state)
    alpha: f64,
    pre: Option<Pre>,
    /// how many times the preconditioner was made
    pub made: usize,
    /// parts that touch, in one mesh (joined()): what passes heat between them; per node, whether the solve leaves it
    /// alone (held, or following others); and room to fill in the followers' temperatures for a product
    join: Option<Joins>,
    skip: Vec<bool>,
    full: Mutex<Vec<f64>>,
    /// the radiating faces that see one another (radiate_between): what reaches each is worked out from all their
    /// temperatures before each of Newton's passes (g), and the exchange's tangent taken into the operator with each
    /// patch's emission tangent 4σT³ there (tau; empty: none); and the surroundings' emissive power σT⁴, W/mm²
    encl: Option<Enclosure>,
    tau: Vec<f64>,
    e0: f64,
}

/// What passes heat between parts that touch, meshed as one (Tet10::join; heat_parts.rs), over its nodes: the nodes
/// whose temperatures follow others' (as a glued node's movement does: joined.rs), and the corners' likewise (the
/// corners' model); and the faces that pass heat to the part they lie on through a contact conductance, a film between
/// the two: ∫h_c·(T − T')·(v − v') dA over the face, T' the other part's temperature where it lies (each node's row),
/// on the face's own consistent mass (and on the corners' model, its linear one through the other face's corners).
pub struct Joins {
    pub ties: Ties,
    pub cties: Ties,
    pub faces: Vec<HeatFace>,
}

impl Joins {
    /// Adds the contact conductances' share of the operator on the temperatures u (every node's) into y.
    fn contact(&self, t: &Tet10, area: &[f64], u: &[f64], y: &mut [f64]) {
        for hf in &self.faces {
            let f = hf.face as usize;
            let q = &t.faces[f];
            let mut d = [0.0; 6];
            for i in 0..6 {
                d[i] = u[q[i] as usize] - hf.rows[i].iter().map(|&(j, w)| w * u[j as usize]).sum::<f64>();
            }
            let c = hf.hc * area[f] / 180.0;
            for i in 0..6 {
                let r = c * (0..6).map(|j| FACE_MASS[i][j] * d[j]).sum::<f64>();
                y[q[i] as usize] += r;
                for &(j, w) in &hf.rows[i] {
                    y[j as usize] -= w * r;
                }
            }
        }
    }

    /// The contact conductances' share of the operator's diagonal, into d.
    fn contact_diagonal(&self, t: &Tet10, area: &[f64], d: &mut [f64]) {
        let mut on: FxMap<u32, [f64; 6]> = FxMap::default();
        for hf in &self.faces {
            let f = hf.face as usize;
            let q = &t.faces[f];
            let c = hf.hc * area[f] / 180.0;
            on.clear();
            for i in 0..6 {
                d[q[i] as usize] += c * FACE_MASS[i][i];
                for &(j, w) in &hf.rows[i] {
                    on.entry(j).or_insert([0.0; 6])[i] += w;
                }
            }
            // each node of the other part's: Σ M_ab·w_a·w_b over its weights in the face's rows
            for (&j, wl) in on.iter() {
                let mut s = 0.0;
                for a in 0..6 {
                    for b in 0..6 {
                        s += FACE_MASS[a][b] * wl[a] * wl[b];
                    }
                }
                d[j as usize] += c * s;
            }
        }
    }
}

/// A steady solve's answer: the temperatures at the nodes (°C), and how the solve went.
pub struct HeatSolve {
    pub temps: Vec<f64>,
    /// conjugate gradient iterations over all of Newton's passes, the last pass's relative residual, and the passes
    pub iterations: usize,
    pub residual: f64,
    pub newtons: usize,
    pub converged: bool,
}

/// A warm-up under way: time reached, the next step's length, and the last states (up to ORDER + 1), oldest first.
pub struct Warm {
    /// the warm-up's length and the time reached, s
    pub end: f64,
    pub t: f64,
    dt: f64,
    /// the shortest step it takes (warm_begin)
    shortest: f64,
    hist: Vec<(f64, Vec<f64>)>,
    /// the start's temperature, °C, and how far any node has moved from it so far (what the error is judged against)
    start: f64,
    scale: f64,
    /// the error each step may make, as a share of the scale
    rtol: f64,
    /// times the steps land on (in order): moments the caller wants the temperatures at
    pub stops: Vec<f64>,
    /// steps taken and taken again shorter, conjugate gradient iterations, the worst relative residual
    pub steps: usize,
    pub rejected: usize,
    pub iterations: usize,
    pub residual: f64,
}

impl Warm {
    /// The temperatures reached.
    pub fn temps(&self) -> &[f64] {
        &self.hist.last().expect("a warm-up has its start").1
    }
    pub fn done(&self) -> bool {
        self.t >= self.end * (1.0 - 1e-12)
    }
}

#[inline]
fn dot3(a: [f64; 3], b: [f64; 3]) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

/// Counts and lists: per key (of n), the items given to it in turn (each item's keys from `of`).
fn lists(n: usize, items: usize, of: &dyn Fn(usize, &mut dyn FnMut(u32))) -> (Vec<u32>, Vec<u32>) {
    let mut first = vec![0u32; n + 1];
    for i in 0..items {
        of(i, &mut |c| first[c as usize + 1] += 1);
    }
    for c in 0..n {
        first[c + 1] += first[c];
    }
    let mut at: Vec<u32> = first[..n].to_vec();
    let mut list = vec![0u32; first[n] as usize];
    for i in 0..items {
        of(i, &mut |c| {
            list[at[c as usize] as usize] = i as u32;
            at[c as usize] += 1;
        });
    }
    (first, list)
}

impl Heat {
    /// The heat problem on mesh t: per element its conductivity k, heat capacity rc and heat made q; per boundary face
    /// its film h and the film's air ta, emissivity, heat let in, and the radiation it takes in g (empty: from
    /// surroundings at `amb` °C); per node the temperature it is held at (NaN: free).
    #[allow(clippy::too_many_arguments)]
    pub fn new(t: &Tet10, k: Vec<f64>, rc: Vec<f64>, q: Vec<f64>, h: Vec<f64>, ta: Vec<f64>, eps: Vec<f64>, flux: Vec<f64>, g: Vec<f64>, amb: f64, fixed: Vec<f64>) -> Heat {
        let (ne, nf, nc) = (t.el.len(), t.faces.len(), t.corners);
        assert!(k.len() == ne && rc.len() == ne && q.len() == ne, "one conductivity, capacity and heat an element");
        assert!(h.len() == nf && ta.len() == nf && eps.len() == nf && flux.len() == nf, "one film, emissivity and heat let in a face");
        assert_eq!(fixed.len(), t.nodes());
        let (rfirst, round) = lists(nc, ne, &|e, add| {
            for &v in &t.el[e][..4] {
                add(v);
            }
        });
        let (cfirst, fround) = lists(nc, nf, &|f, add| {
            for &v in &t.faces[f][..3] {
                add(v);
            }
        });
        // each face's element: the one round its first corner that has its other two
        let mut owner = vec![0u32; nf];
        let mut fplace = vec![[0u8; 6]; nf];
        for (f, fc) in t.faces.iter().enumerate() {
            let a = fc[0] as usize;
            let e = round[rfirst[a] as usize..rfirst[a + 1] as usize]
                .iter()
                .copied()
                .find(|&e| {
                    let q = &t.el[e as usize][..4];
                    q.contains(&fc[1]) && q.contains(&fc[2])
                })
                .expect("a boundary face is an element's");
            let q = &t.el[e as usize];
            owner[f] = e;
            fplace[f] = fc.map(|v| q.iter().position(|&x| x == v).expect("a face's nodes are its element's") as u8);
        }
        let (ffirst, flist) = lists(ne, nf, &|f, add| add(owner[f]));
        // each corner's neighbours along the edges, itself first, then in order
        let (afirst, adj) = {
            let mut first = vec![1u32; nc + 1];
            first[nc] = 0;
            for &(i, j) in &t.ends {
                first[i as usize] += 1;
                first[j as usize] += 1;
            }
            // (counts to starts)
            let mut s = 0u32;
            for c in 0..=nc {
                let n = first[c];
                first[c] = s;
                s += n;
            }
            let mut adj = vec![0u32; s as usize];
            let mut at: Vec<u32> = first[..nc].to_vec();
            for c in 0..nc {
                adj[at[c] as usize] = c as u32;
                at[c] += 1;
            }
            for &(i, j) in &t.ends {
                adj[at[i as usize] as usize] = j;
                at[i as usize] += 1;
                adj[at[j as usize] as usize] = i;
                at[j as usize] += 1;
            }
            for c in 0..nc {
                adj[first[c] as usize..first[c + 1] as usize].sort_unstable();
            }
            (first, adj)
        };
        let area: Vec<f64> = t
            .faces
            .iter()
            .map(|f| {
                let (a, b, c) = (t.x[f[0] as usize], t.x[f[1] as usize], t.x[f[2] as usize]);
                let u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
                let v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
                let n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
                0.5 * dot3(n, n).sqrt()
            })
            .collect();
        let g = if g.len() == nf { g } else { vec![SIGMA * (amb + K0).powi(4); nf] };
        let held: Vec<bool> = fixed.iter().map(|v| v.is_finite()).collect();
        let rd = if eps.iter().any(|&e| e > 0.0) { vec![[0.0; 7]; nf] } else { Vec::new() };
        let fsh = FACE7.map(|(l, _)| face_shapes(l));
        let skip = held.clone();
        let e0 = SIGMA * (amb + K0).powi(4);
        Heat { k, rc, q, qt: Vec::new(), h, ta, eps, flux, g, area, fixed, held, ffirst, flist, fplace, rfirst, round, cfirst, fround, afirst, adj, fsh, rd, alpha: 0.0, pre: None, made: 0, join: None, skip, full: Mutex::new(Vec::new()), encl: None, tau: Vec::new(), e0 }
    }

    /// The heat problem of parts that touch, meshed as one (Tet10::join), passing heat between them as `j` says (no
    /// node both held and following others).
    pub fn joined(mut self, j: Joins) -> Heat {
        for &d in &j.ties.dof {
            self.skip[d as usize] = true;
        }
        self.join = Some(j);
        self.pre = None;
        self
    }

    /// The followers' temperatures in u filled in from those they follow (parts that touch; nothing otherwise).
    pub fn spread(&self, u: &mut [f64]) {
        if let Some(j) = &self.join {
            j.ties.spread(u);
        }
    }

    /// A load on every node handed from the followers to those they follow (the equations' own load; nothing to do
    /// for one part).
    fn fold(&self, b: &mut [f64]) {
        if let Some(j) = &self.join {
            j.ties.gather(b);
        }
    }

    /// Whether any face radiates.
    pub fn radiates(&self) -> bool {
        !self.rd.is_empty()
    }

    /// Radiation between the faces that see one another (radiation.rs), in about `patches` patches from about `rays`
    /// rays; None (and every face radiating to the surroundings alone) where no face sees another.
    pub fn radiate_between(&mut self, t: &Tet10, patches: usize, rays: usize) -> Option<&Enclosure> {
        self.encl = if self.radiates() { Enclosure::new(t, &self.area, &self.eps, patches, rays) } else { None };
        self.tau.clear();
        self.encl.as_ref()
    }

    /// The radiating faces that see one another, if any.
    pub fn enclosure(&self) -> Option<&Enclosure> {
        self.encl.as_ref()
    }

    /// Each radiating face's emissive power at the temperatures `at`, σT⁴ over it (on the face rule), W/mm², and its
    /// tangent there, 4σT³ over it, W/(mm²·K).
    fn emission(&self, t: &Tet10, at: &[f64]) -> (Vec<f64>, Vec<f64>) {
        let nf = t.faces.len();
        let mut e = vec![[0.0; 2]; nf];
        par::chunks(&mut e, &|o, c| {
            for (i, v) in c.iter_mut().enumerate() {
                let f = o + i;
                if self.eps[f] <= 0.0 {
                    continue;
                }
                let xf = t.faces[f].map(|n| at[n as usize]);
                let (mut s4, mut s3) = (0.0, 0.0);
                for (p, &(_, w)) in FACE7.iter().enumerate() {
                    let tq: f64 = (0..6).map(|j| self.fsh[p][j] * xf[j]).sum();
                    let tk = (tq + K0).max(0.0);
                    s3 += w * tk * tk * tk;
                    s4 += w * tk * tk * tk * tk;
                }
                *v = [SIGMA * s4, 4.0 * SIGMA * s3];
            }
        });
        (e.iter().map(|v| v[0]).collect(), e.iter().map(|v| v[1]).collect())
    }

    /// What reaches each face (g) worked out again from the temperatures `at`, where faces see one another, and the
    /// patches' emission tangents there for the exchange's share of the operator.
    fn irradiate(&mut self, t: &Tet10, at: &[f64]) {
        if self.encl.is_none() {
            return;
        }
        let (e, tg) = self.emission(t, at);
        if let Some(en) = &self.encl {
            let gp = en.reach(&e, self.e0);
            en.spread(&gp, &mut self.g);
            self.tau = en.mean(&tg);
        }
    }

    /// Element k's share of the operator (conduction, the capacity at its weight less the heat made more as it warms,
    /// its boundary faces' films and radiation tangent) on its nodes' values xe.
    #[inline]
    fn element(&self, t: &Tet10, k: usize, xe: &[f64; 10]) -> [f64; 10] {
        let mut y = self.conduct(t, k, xe);
        // the capacity at its weight, less the heat made more as it warms (∫NᵢNⱼ dV over V/420 both)
        let c = (self.alpha * self.rc[k] - self.made_more(k)) * t.vol[k] / 420.0;
        if c != 0.0 {
            for i in 0..10 {
                let mut v = 0.0;
                for j in 0..10 {
                    v += MASS[i][j] * xe[j];
                }
                y[i] += c * v;
            }
        }
        for &fc in &self.flist[self.ffirst[k] as usize..self.ffirst[k + 1] as usize] {
            self.face_term(fc as usize, xe, &mut y);
        }
        y
    }

    /// Element k's conduction on its nodes' values xe. A quadratic element's temperature gradient is linear, so with the
    /// flux k·∇T at its corners it sums in closed form as Tet10::element_forces does the stresses: (V/20)·(4f_n − Σf)·g_n
    /// at corner n, (V/5)·((f_i + Σf)·g_j + (f_j + Σf)·g_i) at the middle of edge ij.
    #[inline]
    fn conduct(&self, t: &Tet10, k: usize, xe: &[f64; 10]) -> [f64; 10] {
        let g = &t.grad[k];
        let kk = self.k[k];
        let mut s = [0.0; 3];
        for i in 0..4 {
            for a in 0..3 {
                s[a] += xe[i] * g[i][a];
            }
        }
        // the flux at each corner m: k·(4·(T_m g_m + Σ T_e g_o) − Σ T_i g_i), over m's edges e (o: the other end)
        let mut f = [[0.0; 3]; 4];
        let mut tot = [0.0; 3];
        for m in 0..4 {
            let mut d = [xe[m] * g[m][0], xe[m] * g[m][1], xe[m] * g[m][2]];
            for &(e, o) in &CORNER_EDGES[m] {
                for a in 0..3 {
                    d[a] += xe[e] * g[o][a];
                }
            }
            for a in 0..3 {
                f[m][a] = kk * (4.0 * d[a] - s[a]);
                tot[a] += f[m][a];
            }
        }
        let w = t.vol[k] / 20.0;
        let mut y = [0.0; 10];
        for n in 0..4 {
            y[n] = w * dot3([4.0 * f[n][0] - tot[0], 4.0 * f[n][1] - tot[1], 4.0 * f[n][2] - tot[2]], g[n]);
        }
        for (e, &(i, j)) in EDGES.iter().enumerate() {
            let a = dot3([f[i][0] + tot[0], f[i][1] + tot[1], f[i][2] + tot[2]], g[j]);
            let b = dot3([f[j][0] + tot[0], f[j][1] + tot[1], f[j][2] + tot[2]], g[i]);
            y[4 + e] = 4.0 * w * (a + b);
        }
        y
    }

    /// The heat element k makes more each kelvin warmer, W/(mm³·K).
    #[inline]
    fn made_more(&self, k: usize) -> f64 {
        if self.qt.is_empty() { 0.0 } else { self.qt[k] }
    }

    /// Sets the heat made in each element to q + qt·T (W/mm³ and W/(mm³·K), T in °C where it is made): heat that moves
    /// with the temperature, as a current's does with its conductor's resistance (qt empty: none). Newton's method
    /// takes the qt part in each solve, so a warm-up's step takes it as it goes.
    pub fn set_made(&mut self, q: Vec<f64>, qt: Vec<f64>) {
        assert_eq!(q.len(), self.k.len(), "one heat made an element");
        assert!(qt.is_empty() || qt.len() == self.k.len(), "one change of heat made an element, or none");
        self.q = q;
        self.qt = qt;
    }

    /// Sets each element's conductivity (the preconditioner made again where one has moved by more than half or a
    /// third).
    pub fn set_k(&mut self, k: Vec<f64>) {
        assert_eq!(k.len(), self.k.len(), "one conductivity an element");
        let far = self.k.iter().zip(&k).any(|(&a, &b)| if a > 0.0 { !(2.0 / 3.0..=1.5).contains(&(b / a)) } else { b > 0.0 });
        if far {
            self.pre = None;
        }
        self.k = k;
    }

    /// The size of the residual the values x leave where nothing but held values loads the problem: |A·x| over the
    /// free nodes, x's held entries at their values and the followers' filled in. (A solve from nothing measures its
    /// residual against its first one, so one started from a last answer would go on to round-off: judged against the
    /// first's, it stops at once.)
    pub fn held_residual(&self, t: &Tet10, x: &[f64]) -> f64 {
        let mut u: Vec<f64> = x.iter().zip(&self.fixed).zip(&self.held).map(|((&v, &f), &h)| if h { f } else { v }).collect();
        self.spread(&mut u);
        let mut y = vec![0.0; u.len()];
        self.apply(t, &u, &mut y);
        y.iter().zip(&self.skip).filter(|(_, &s)| !s).map(|(v, _)| v * v).sum::<f64>().sqrt()
    }

    /// Each element's ∫k·|∇x|² dV for the values x (every node's; the followers' filled in): with temperatures, what
    /// conduction carries through it times the gradient; with a current's potential and σ for k, its heat (J·E).
    pub fn energy(&self, t: &Tet10, x: &[f64]) -> Vec<f64> {
        let mut out = vec![0.0; t.el.len()];
        par::chunks(&mut out, &|o, c| {
            for (i, v) in c.iter_mut().enumerate() {
                let k = o + i;
                let xe = t.el[k].map(|n| x[n as usize]);
                let y = self.conduct(t, k, &xe);
                *v = (0..10).map(|n| xe[n] * y[n]).sum();
            }
        });
        out
    }

    /// Each element's |k·∇x| at its middle for the values x (every node's): with a current's potential and σ for k, how
    /// dense the current runs there, A/mm². (At an element's middle the corners' shapes are flat, and the middle of
    /// edge ij's slopes along gᵢ + gⱼ.)
    pub fn density(&self, t: &Tet10, x: &[f64]) -> Vec<f64> {
        let mut out = vec![0.0; t.el.len()];
        par::chunks(&mut out, &|o, c| {
            for (i, v) in c.iter_mut().enumerate() {
                let k = o + i;
                let (q, g) = (&t.el[k], &t.grad[k]);
                let mut d = [0.0; 3];
                for (e, &(a, b)) in EDGES.iter().enumerate() {
                    let xm = x[q[4 + e] as usize];
                    for (s, dd) in d.iter_mut().enumerate() {
                        *dd += xm * (g[a][s] + g[b][s]);
                    }
                }
                *v = self.k[k] * dot3(d, d).sqrt();
            }
        });
        out
    }

    /// Face f's film and radiation tangent on its element's values xe, added into y.
    #[inline]
    fn face_term(&self, f: usize, xe: &[f64; 10], y: &mut [f64; 10]) {
        let pl = self.fplace[f];
        let xf = pl.map(|p| xe[p as usize]);
        let a = self.area[f];
        let hf = self.h[f];
        if hf > 0.0 {
            let c = hf * a / 180.0;
            for i in 0..6 {
                let mut v = 0.0;
                for j in 0..6 {
                    v += FACE_MASS[i][j] * xf[j];
                }
                y[pl[i] as usize] += c * v;
            }
        }
        if !self.rd.is_empty() {
            let r = &self.rd[f];
            for (p, &(_, w)) in FACE7.iter().enumerate() {
                if r[p] == 0.0 {
                    continue;
                }
                let n = &self.fsh[p];
                let tq: f64 = (0..6).map(|j| n[j] * xf[j]).sum();
                let v = r[p] * w * a * tq;
                for i in 0..6 {
                    y[pl[i] as usize] += v * n[i];
                }
            }
        }
    }

    /// y = A·x: conduction, the capacity at its weight (alpha), the films and the radiation's tangent, every node. For
    /// parts that touch, Tᵀ·A·T·x (T filling in the followers' temperatures), with the contact conductances: the
    /// followers' entries of y nothing.
    pub fn apply(&self, t: &Tet10, x: &[f64], y: &mut [f64]) {
        self.apply_with(t, x, y, true);
    }

    /// y = A·x without the exchange between faces that see one another (the preconditioner's operator: the exchange
    /// is small beside the rest, and costs a few products with its exchange areas each time).
    fn apply_local(&self, t: &Tet10, x: &[f64], y: &mut [f64]) {
        self.apply_with(t, x, y, false);
    }

    fn apply_with(&self, t: &Tet10, x: &[f64], y: &mut [f64], exchange: bool) {
        let Some(j) = &self.join else { return self.apply_own(t, x, y, exchange) };
        let mut u = self.full.lock().unwrap_or_else(|e| e.into_inner());
        u.resize(x.len(), 0.0);
        par::chunks(&mut u, &|o, c| c.copy_from_slice(&x[o..o + c.len()]));
        j.ties.spread(&mut u);
        self.apply_own(t, &u, y, exchange);
        j.contact(t, &self.area, &u, y);
        j.ties.gather(y);
    }

    /// y = A·x over the mesh's own elements and faces (and the exchange between faces that see one another).
    fn apply_own(&self, t: &Tet10, x: &[f64], y: &mut [f64], exchange: bool) {
        par::chunks(y, &|_, c| c.fill(0.0));
        let yo = Out(y.as_mut_ptr());
        t.each_slab(&|k| {
            let q = &t.el[k];
            let xe = q.map(|v| x[v as usize]);
            let ye = self.element(t, k, &xe);
            for n in 0..10 {
                // SAFETY: inside y; no other element run at once has this node (each_slab)
                unsafe { *yo.at().add(q[n] as usize) += ye[n] };
            }
        });
        if let (Some(en), false, true) = (&self.encl, self.tau.is_empty(), exchange) {
            en.tangent(t, &self.tau, x, y);
        }
    }

    /// y = C·x: the heat capacity alone (J/K per kelvin), every node.
    pub fn capacity_apply(&self, t: &Tet10, x: &[f64], y: &mut [f64]) {
        par::chunks(y, &|_, c| c.fill(0.0));
        let yo = Out(y.as_mut_ptr());
        t.each_slab(&|k| {
            let q = &t.el[k];
            let c = self.rc[k] * t.vol[k] / 420.0;
            if c == 0.0 {
                return;
            }
            let xe = q.map(|v| x[v as usize]);
            for i in 0..10 {
                let mut v = 0.0;
                for j in 0..10 {
                    v += MASS[i][j] * xe[j];
                }
                // SAFETY: as in apply
                unsafe { *yo.at().add(q[i] as usize) += c * v };
            }
        });
    }

    /// The operator's diagonal (conduction's on the four-point rule, exact for it).
    pub fn diagonal(&self, t: &Tet10) -> Vec<f64> {
        self.diagonal_with(t, self.alpha)
    }

    /// The operator's diagonal with the heat capacity weighed by alpha (0: none).
    fn diagonal_with(&self, t: &Tet10, alpha: f64) -> Vec<f64> {
        let mut d = vec![0.0; t.nodes()];
        let dgo = Out(d.as_mut_ptr());
        t.each_slab(&|k| {
            let q = &t.el[k];
            let mut de = [0.0; 10];
            let w = self.k[k] * t.vol[k] / 4.0;
            for l in GAUSS {
                let dn = shape_grads(&t.grad[k], l);
                for n in 0..10 {
                    de[n] += w * dot3(dn[n], dn[n]);
                }
            }
            let c = (alpha * self.rc[k] - self.made_more(k)) * t.vol[k] / 420.0;
            if c != 0.0 {
                for n in 0..10 {
                    de[n] += c * MASS[n][n];
                }
            }
            for &fc in &self.flist[self.ffirst[k] as usize..self.ffirst[k + 1] as usize] {
                let f = fc as usize;
                let pl = self.fplace[f];
                let a = self.area[f];
                for i in 0..6 {
                    let mut v = self.h[f] * a / 180.0 * FACE_MASS[i][i];
                    if !self.rd.is_empty() {
                        for (p, &(_, w)) in FACE7.iter().enumerate() {
                            v += self.rd[f][p] * w * a * self.fsh[p][i] * self.fsh[p][i];
                        }
                    }
                    de[pl[i] as usize] += v;
                }
            }
            for n in 0..10 {
                // SAFETY: as in apply
                unsafe { *dgo.at().add(q[n] as usize) += de[n] };
            }
        });
        // parts that touch: the contact conductances', and each follower's handed to those it follows by the square of
        // its weight (as joined.rs's smoothing takes it)
        if let Some(j) = &self.join {
            j.contact_diagonal(t, &self.area, &mut d);
            for i in 0..j.ties.len() {
                let s = j.ties.dof[i] as usize;
                let (to, w) = j.ties.row(i);
                for (&a, &wa) in to.iter().zip(w) {
                    d[a as usize] += wa * wa * d[s];
                }
            }
        }
        d
    }

    /// The load of the equations linearised about the temperatures `at` (radiation's emission εσT⁴ taken as e + d·(T − T₀)
    /// at each face point), into b: the heat made in the elements, let in through faces, the films' air and the radiation
    /// taken in, less the emission's offset e − d·T₀; and the radiation's tangent d there for the operator.
    pub fn linearise(&mut self, t: &Tet10, at: &[f64], b: &mut [f64]) {
        let nf = t.faces.len();
        let mut off = vec![[0.0; 7]; if self.rd.is_empty() { 0 } else { nf }];
        if !self.rd.is_empty() {
            let (eps, fsh) = (&self.eps, &self.fsh);
            let oo = Out(off.as_mut_ptr());
            par::chunks(&mut self.rd, &|o, c| {
                for (i, r) in c.iter_mut().enumerate() {
                    let f = o + i;
                    let e = eps[f];
                    if e <= 0.0 {
                        *r = [0.0; 7];
                        continue;
                    }
                    let xf = t.faces[f].map(|v| at[v as usize]);
                    for p in 0..7 {
                        let tq: f64 = (0..6).map(|j| fsh[p][j] * xf[j]).sum();
                        let tk = (tq + K0).max(1.0);
                        let t3 = tk * tk * tk;
                        r[p] = 4.0 * e * SIGMA * t3;
                        // SAFETY: face f's own offsets
                        unsafe { (*oo.at().add(f))[p] = e * SIGMA * t3 * tk - r[p] * tq };
                    }
                }
            });
        }
        par::chunks(b, &|_, c| c.fill(0.0));
        let bo = Out(b.as_mut_ptr());
        let off = &off;
        t.each_slab(&|k| {
            let q = &t.el[k];
            let mut be = [0.0; 10];
            let qv = self.q[k] * t.vol[k];
            if qv != 0.0 {
                // ∫N dV: −V/20 at a corner, V/5 at a middle
                for (n, v) in be.iter_mut().enumerate() {
                    *v = if n < 4 { -qv / 20.0 } else { qv / 5.0 };
                }
            }
            for &fc in &self.flist[self.ffirst[k] as usize..self.ffirst[k + 1] as usize] {
                let f = fc as usize;
                let pl = self.fplace[f];
                let a = self.area[f];
                // a uniform flux on a six-node face: nothing at its corners, a third of its area at each middle
                let s = self.flux[f] + self.h[f] * self.ta[f] + self.eps[f] * self.g[f];
                if s != 0.0 {
                    for i in 3..6 {
                        be[pl[i] as usize] += s * a / 3.0;
                    }
                }
                if !off.is_empty() && self.eps[f] > 0.0 {
                    for (p, &(_, w)) in FACE7.iter().enumerate() {
                        let v = off[f][p] * w * a;
                        for i in 0..6 {
                            be[pl[i] as usize] -= v * self.fsh[p][i];
                        }
                    }
                }
            }
            for n in 0..10 {
                // SAFETY: as in apply
                unsafe { *bo.at().add(q[n] as usize) += be[n] };
            }
        });
        // the exchange's tangent taken into the operator (apply) is taken out of the load at `at`: the two cancel there
        if let (Some(en), false) = (&self.encl, self.tau.is_empty()) {
            let mut nt = vec![0.0; b.len()];
            en.tangent(t, &self.tau, at, &mut nt);
            for (bi, v) in b.iter_mut().zip(&nt) {
                *bi += v;
            }
        }
    }

    /// The linear (corner) model's matrix over the free corners (dof1: each corner's number among them, or MAX): each
    /// term's four-node form, P1 conduction k·V·gᵢ·gⱼ, capacity α·ρc·V·(1 + δᵢⱼ)/20 (less the heat made more as it warms,
    /// likewise), and on the boundary faces
    /// (h + the radiation tangent)·∫λᵢλⱼ dA, which is the quadratic matrix on temperatures linear over each element.
    fn coarse(&self, t: &Tet10, dof1: &[u32], n1: usize) -> Csr {
        let nc = t.corners;
        let val = self.corner_values(t);
        if let Some(j) = &self.join {
            return self.coarse_joined(t, j, &val, dof1, n1);
        }
        // the free corners' rows, their free neighbours' entries
        let mut ptr = vec![0u32; n1 + 1];
        for v in 0..nc {
            let r = dof1[v];
            if r != u32::MAX {
                ptr[r as usize + 1] = self.adj[self.afirst[v] as usize..self.afirst[v + 1] as usize].iter().filter(|&&w| dof1[w as usize] != u32::MAX).count() as u32;
            }
        }
        for r in 0..n1 {
            ptr[r + 1] += ptr[r];
        }
        let nnz = ptr[n1] as usize;
        let mut col = vec![0u32; nnz];
        let mut vals = vec![0.0; nnz];
        for v in 0..nc {
            let r = dof1[v];
            if r == u32::MAX {
                continue;
            }
            let mut o = ptr[r as usize] as usize;
            for idx in self.afirst[v] as usize..self.afirst[v + 1] as usize {
                let w = self.adj[idx] as usize;
                if dof1[w] != u32::MAX {
                    col[o] = dof1[w];
                    vals[o] = val[idx];
                    o += 1;
                }
            }
        }
        Csr { rows: n1, cols: n1, ptr, col, val: vals, run: Vec::new() }
    }

    /// The corner model's entries before any are held: per corner, along its neighbours (adj), each term's linear form.
    fn corner_values(&self, t: &Tet10) -> Vec<f64> {
        let nc = t.corners;
        let mut val = vec![0.0; self.adj.len()];
        {
            let vo = Out(val.as_mut_ptr());
            par::ranges(nc, 256, &|c0, c1| {
                for v in c0..c1 {
                    let (s, e) = (self.afirst[v] as usize, self.afirst[v + 1] as usize);
                    let nb = &self.adj[s..e];
                    // SAFETY: corner v's entries are its own
                    let row = unsafe { std::slice::from_raw_parts_mut(vo.at().add(s), e - s) };
                    for &kk in &self.round[self.rfirst[v] as usize..self.rfirst[v + 1] as usize] {
                        let k = kk as usize;
                        let q = &t.el[k];
                        let g = &t.grad[k];
                        let vol = t.vol[k];
                        let i = q[..4].iter().position(|&x| x as usize == v).unwrap();
                        let cap = (self.alpha * self.rc[k] - self.made_more(k)) * vol / 20.0;
                        for j in 0..4 {
                            let at = nb.binary_search(&q[j]).expect("an element's corners are neighbours");
                            row[at] += self.k[k] * vol * dot3(g[i], g[j]) + if i == j { 2.0 * cap } else { cap };
                        }
                    }
                    for &ff in &self.fround[self.cfirst[v] as usize..self.cfirst[v + 1] as usize] {
                        let f = ff as usize;
                        let fc = &t.faces[f];
                        let a = self.area[f];
                        let i = fc[..3].iter().position(|&x| x as usize == v).unwrap();
                        for j in 0..3 {
                            let at = nb.binary_search(&fc[j]).expect("a face's corners are neighbours");
                            let mut x = self.h[f] * a / 12.0 * if i == j { 2.0 } else { 1.0 };
                            if !self.rd.is_empty() {
                                for (p, &(l, w)) in FACE7.iter().enumerate() {
                                    x += self.rd[f][p] * w * a * l[i] * l[j];
                                }
                            }
                            row[at] += x;
                        }
                    }
                }
            });
        }
        val
    }

    /// The corners' model for parts that touch: Tᵀ·A₁·T over the free corners (dof1: each corner's number among them,
    /// or MAX: held, or following others), A₁ the corners' terms (val, along each corner's neighbours) with the contact
    /// conductances' linear form, T taking each following corner from those it follows (cties).
    fn coarse_joined(&self, t: &Tet10, j: &Joins, val: &[f64], dof1: &[u32], n1: usize) -> Csr {
        let nc = t.corners;
        let mut ctied = vec![u32::MAX; nc];
        for i in 0..j.cties.len() {
            ctied[j.cties.dof[i] as usize] = i as u32;
        }
        // the contact conductances' linear form, h_c·[I, −P]ᵀ·M₁·[I, −P] (M₁ the face's linear mass, A/12·(1 + δᵢⱼ)),
        // by its rows' corners
        let mut extra: FxMap<u32, Vec<(u32, f64)>> = FxMap::default();
        for hf in &j.faces {
            let f = hf.face as usize;
            let fc = &t.faces[f];
            let c = hf.hc * self.area[f] / 12.0;
            let side: [Vec<(u32, f64)>; 3] = [0, 1, 2].map(|i| {
                let mut r = vec![(fc[i], 1.0)];
                r.extend(hf.rows1[i].iter().map(|&(l, w)| (l, -w)));
                r
            });
            for a in 0..3 {
                for b in 0..3 {
                    let m = c * if a == b { 2.0 } else { 1.0 };
                    for &(p, wp) in &side[a] {
                        let row = extra.entry(p).or_default();
                        for &(q, wq) in &side[b] {
                            row.push((q, m * wp * wq));
                        }
                    }
                }
            }
        }
        // per corner, the corners that follow it and by how much
        let mut inv: Vec<Vec<(u32, f64)>> = vec![Vec::new(); nc];
        for i in 0..j.cties.len() {
            let (to, w) = j.cties.row(i);
            for (&l, &wl) in to.iter().zip(w) {
                inv[l as usize].push((j.cties.dof[i], wl));
            }
        }
        // a corner's column: itself where free, what it follows where it follows others, nothing where held
        let expand = |m: u32, sc: f64, out: &mut Vec<(u32, f64)>| {
            let ti = ctied[m as usize];
            if ti == u32::MAX {
                let q = dof1[m as usize];
                if q != u32::MAX {
                    out.push((q, sc));
                }
            } else {
                let (to, w) = j.cties.row(ti as usize);
                for (&l, &wl) in to.iter().zip(w) {
                    let q = dof1[l as usize];
                    if q != u32::MAX {
                        out.push((q, sc * wl));
                    }
                }
            }
        };
        let mut free1 = vec![0u32; n1];
        for c in 0..nc {
            if dof1[c] != u32::MAX {
                free1[dof1[c] as usize] = c as u32;
            }
        }
        // each free corner's row: its own terms and those of the corners that follow it (by their weights), each
        // column taken through T
        let mut rows: Vec<Vec<(u32, f64)>> = vec![Vec::new(); n1];
        par::chunks(&mut rows, &|o, chunk| {
            let mut acc: Vec<(u32, f64)> = Vec::new();
            for (i, row) in chunk.iter_mut().enumerate() {
                let c = free1[o + i] as usize;
                acc.clear();
                for (cc, sc) in std::iter::once((c as u32, 1.0)).chain(inv[c].iter().copied()) {
                    let cc = cc as usize;
                    for idx in self.afirst[cc] as usize..self.afirst[cc + 1] as usize {
                        expand(self.adj[idx], sc * val[idx], &mut acc);
                    }
                    if let Some(ex) = extra.get(&(cc as u32)) {
                        for &(m, v) in ex {
                            expand(m, sc * v, &mut acc);
                        }
                    }
                }
                acc.sort_unstable_by_key(|e| e.0);
                row.clear();
                for &(q, v) in &acc {
                    match row.last_mut() {
                        Some(l) if l.0 == q => l.1 += v,
                        _ => row.push((q, v)),
                    }
                }
            }
        });
        let mut ptr = vec![0u32; n1 + 1];
        for r in 0..n1 {
            ptr[r + 1] = ptr[r] + rows[r].len() as u32;
        }
        let mut col = Vec::with_capacity(ptr[n1] as usize);
        let mut vals = Vec::with_capacity(ptr[n1] as usize);
        for row in rows {
            for (q, v) in row {
                col.push(q);
                vals.push(v);
            }
        }
        Csr { rows: n1, cols: n1, ptr, col, val: vals, run: Vec::new() }
    }

    /// The preconditioner, made again where the operator has moved far from the one it was made for: the capacity's
    /// weight up by more than twice (shorter steps: its smoothing would not bear more) or down by more than four times
    /// (longer steps: it is only a little weaker), or, where the parts radiate, the rest of its diagonal by a fifth (the
    /// radiation's tangent), or the heat made more as the parts warm by a fifth.
    fn ready(&mut self, t: &Tet10) {
        let rest = |me: &Heat| -> f64 { me.diagonal_with(t, 0.0).iter().zip(&me.skip).filter(|(_, &h)| !h).map(|(v, _)| v).sum() };
        let more = self.qt.iter().zip(&t.vol).map(|(q, v)| q * v).sum::<f64>();
        let again = match &self.pre {
            None => true,
            Some(p) => {
                let ratio = if p.alpha > 0.0 && self.alpha > 0.0 { self.alpha / p.alpha } else if p.alpha == self.alpha { 1.0 } else { f64::INFINITY };
                !(0.25..=2.0).contains(&ratio) || (self.radiates() && (rest(self) - p.rest).abs() > 0.2 * p.rest) || (more - p.more).abs() > 0.2 * p.more.abs()
            }
        };
        if again {
            let dg = self.diagonal(t);
            let r = if self.radiates() { rest(self) } else { 0.0 };
            self.pre = Some(Pre::new(t, self, &dg, r, more));
            self.made += 1;
        }
    }

    /// Solves the operator's equations A·x = b (x: the held nodes' values and a first guess at the rest) by conjugate
    /// gradients; the iterations and the relative residual.
    fn solve(&mut self, t: &Tet10, b: &[f64], x: &mut [f64], tol: f64, max: usize) -> (usize, f64) {
        self.ready(t);
        let mut pre = self.pre.take().expect("ready");
        let me = &*self;
        let mut apply = |u: &[f64], y: &mut [f64]| me.apply(t, u, y);
        let mut m = |r: &[f64], z: &mut [f64]| pre.apply(t, me, r, z);
        let out = pcg(&mut apply, &mut m, &me.skip, b, x, tol, max);
        self.pre = Some(pre);
        self.spread(x);
        out
    }

    /// The steady state from the temperatures `start` (the held nodes at their own): Newton's method on radiation's T⁴
    /// (one solve where nothing radiates), each solve to the relative residual tol in at most max iterations. Each of
    /// Newton's solves goes only as far as its own step needs, a thousandth of its first residual (or tol), so the
    /// first passes, far from the answer, take a few iterations and the last ones, starting close to it, few too.
    pub fn steady(&mut self, t: &Tet10, start: &[f64], tol: f64, max: usize) -> HeatSolve {
        let nn = t.nodes();
        self.alpha = 0.0;
        let mut temps: Vec<f64> = (0..nn).map(|i| if self.held[i] { self.fixed[i] } else { start[i] }).collect();
        self.spread(&mut temps);
        let mut b = vec![0.0; nn];
        let mut y = vec![0.0; nn];
        let (mut iterations, mut residual, mut newtons) = (0, 0.0, 0);
        let passes = if self.radiates() { 40 } else { 1 };
        let mut settled = !self.radiates();
        for _ in 0..passes {
            self.irradiate(t, &temps);
            self.linearise(t, &temps, &mut b);
            self.fold(&mut b);
            let goal = if passes > 1 {
                self.apply(t, &temps, &mut y);
                let (mut r0, mut bn) = (0.0, 0.0);
                for i in 0..nn {
                    if !self.held[i] {
                        r0 += (b[i] - y[i]) * (b[i] - y[i]);
                        bn += b[i] * b[i];
                    }
                }
                if bn > 0.0 { (1e-3 * (r0 / bn).sqrt()).max(tol) } else { tol }
            } else {
                tol
            };
            let mut x = temps.clone();
            let (it, res) = self.solve(t, &b, &mut x, goal, max);
            iterations += it;
            residual = res / goal * tol;
            newtons += 1;
            let mut moved: f64 = 0.0;
            let mut size: f64 = 1.0;
            for i in 0..nn {
                moved = moved.max((x[i] - temps[i]).abs());
                size = size.max((x[i] + K0).abs());
            }
            temps = x;
            if moved <= 1e-9 * size {
                settled = true;
                break;
            }
        }
        HeatSolve { temps, iterations, residual, newtons, converged: settled && residual <= 10.0 * tol }
    }

    /// A warm-up of `end` seconds from `start` °C everywhere (the held nodes at their own from the first moment), each
    /// step's error kept to rtol of how far the temperatures have moved. No step is shorter than the time heat takes
    /// to cross an element (its volume^⅔·ρc/k, the mean over the elements; at most a twentieth of the warm-up): what
    /// happens faster than that is finer than the mesh can show, and quadratic elements stepped faster than it
    /// overshoot where a temperature is set suddenly (a bar held at 100 °C from 20 °C dips 2.6 K below 20 °C beside its
    /// held end in the first steps; 0.001 K so).
    pub fn warm_begin(&self, t: &Tet10, end: f64, start: f64, rtol: f64) -> Warm {
        let mut temps: Vec<f64> = (0..t.nodes()).map(|i| if self.held[i] { self.fixed[i] } else { start }).collect();
        self.spread(&mut temps);
        let scale = temps.iter().fold(0.0f64, |m, &v| m.max((v - start).abs()));
        let mut tau = 0.0;
        for k in 0..t.el.len() {
            if self.k[k] > 0.0 {
                tau += t.vol[k].powf(2.0 / 3.0) * self.rc[k] / self.k[k];
            }
        }
        let shortest = (tau / t.el.len().max(1) as f64).min(end / 20.0);
        Warm { end, t: 0.0, dt: (end * 1e-5).max(shortest), shortest, hist: vec![(0.0, temps)], start, scale, rtol, stops: Vec::new(), steps: 0, rejected: 0, iterations: 0, residual: 0.0 }
    }

    /// One step of the warm-up (taken again shorter while its error estimate is over what it may make); false once the
    /// warm-up has reached its end. BDF of order k on steps of changing length: the derivative at the new time of the
    /// polynomial through the new state and the last k, Σ aⱼ·Tⱼ = Ṫ (aⱼ = lⱼ′ at the new time, lⱼ the Lagrange basis), so
    /// (a₀·C + A)·T₀ = F − C·Σⱼ₌₁ aⱼ·Tⱼ. The order rises with the states there are to an order: backward Euler on the
    /// first step, then the order whose predictor (the polynomial through the last k + 1 states carried to the new time)
    /// there are states for, up to three. The two differ by (C_p + C_c)·T⁽ᵏ⁺¹⁾/(k+1)!, of which the step's own error
    /// is the C_c part, C_c = Π(t₀ − tⱼ)/a₀ over its k states and C_p = Π(t₀ − tⱼ) over the predictor's k + 1 (for
    /// BDF2 at steady steps, 2/11 of the difference). Each solve goes to a thousandth of its first residual (from the
    /// predictor), far below the step's error, or to tol of the load.
    pub fn warm_step(&mut self, t: &Tet10, w: &mut Warm, tol: f64, max: usize) -> bool {
        if w.done() {
            return false;
        }
        let nn = t.nodes();
        let mut b = vec![0.0; nn];
        let mut cx = vec![0.0; nn];
        let mut y = vec![0.0; nn];
        loop {
            // to the end, or to the next moment asked for
            let to = w.stops.iter().copied().find(|&s| s > w.t * (1.0 + 1e-12) && s < w.end).unwrap_or(w.end);
            let left = to - w.t;
            let mut dt = w.dt.min(left);
            // a step that would leave a sliver to the end takes it in
            if left - dt < 0.1 * dt {
                dt = left;
            }
            let landed = dt == left;
            let h = w.hist.len();
            let k = if h == 1 { 1 } else { (h - 1).min(ORDER) };
            let tn = w.hist[h - 1].0;
            let t0 = if landed { to } else { tn + dt };
            let xs: Vec<f64> = std::iter::once(t0).chain((0..k).map(|j| w.hist[h - 1 - j].0)).collect();
            let a = bdf(&xs);
            // the capacity's share of the step: −C·Σⱼ₌₁ aⱼ·Tⱼ
            let mut combo = vec![0.0; nn];
            for j in 1..=k {
                let (aj, xj) = (a[j], &w.hist[h - j].1);
                for i in 0..nn {
                    combo[i] -= aj * xj[i];
                }
            }
            self.capacity_apply(t, &combo, &mut cx);
            self.alpha = a[0];
            // the last states carried to the new time: the first guess, and the error's yardstick
            let np = (k + 1).min(h);
            let pred = extrapolate(&w.hist[h - np..], t0);
            let mut temps: Vec<f64> = (0..nn).map(|i| if self.held[i] { self.fixed[i] } else { pred[i] }).collect();
            self.spread(&mut temps);
            let passes = if self.radiates() { 12 } else { 1 };
            for _ in 0..passes {
                self.irradiate(t, &temps);
                self.linearise(t, &temps, &mut b);
                for i in 0..nn {
                    b[i] += cx[i];
                }
                self.fold(&mut b);
                self.apply(t, &temps, &mut y);
                let (mut r0, mut bn) = (0.0, 0.0);
                for i in 0..nn {
                    if !self.held[i] {
                        r0 += (b[i] - y[i]) * (b[i] - y[i]);
                        bn += b[i] * b[i];
                    }
                }
                let goal = if bn > 0.0 { ((if h < 2 { FIRST_SOLVE } else { WARM_SOLVE }) * (r0 / bn).sqrt()).max(tol) } else { tol };
                let mut x = temps.clone();
                let (it, res) = self.solve(t, &b, &mut x, goal, max);
                w.iterations += it;
                w.residual = w.residual.max(res / goal * tol);
                let mut moved: f64 = 0.0;
                for i in 0..nn {
                    moved = moved.max((x[i] - temps[i]).abs());
                }
                temps = x;
                if moved <= 1e-6 * w.rtol * (1.0 + w.scale) {
                    break;
                }
            }
            let reach = temps.iter().enumerate().filter(|(i, _)| !self.held[*i]).fold(0.0f64, |m, (_, &v)| m.max((v - w.start).abs()));
            let scale = w.scale.max(reach).max(1e-12);
            // the step's error over what it may make (the first step, short and with no predictor, taken as it comes)
            let ratio = if h >= 2 {
                let cc = xs[1..].iter().map(|&x| t0 - x).product::<f64>() / a[0];
                let cp = (0..np).map(|j| t0 - w.hist[h - 1 - j].0).product::<f64>();
                let share = cc / (cc + cp);
                let mut e: f64 = 0.0;
                for i in 0..nn {
                    if !self.held[i] {
                        e = e.max((temps[i] - pred[i]).abs());
                    }
                }
                share * e / (w.rtol * scale)
            } else {
                0.0
            };
            if ratio <= 1.0 || dt <= w.shortest * (1.0 + 1e-9) {
                w.hist.push((t0, temps));
                if w.hist.len() > ORDER + 1 {
                    w.hist.remove(0);
                }
                w.t = t0;
                w.steps += 1;
                w.scale = scale;
                let grow = if h >= 2 { (0.9 * ratio.max(1e-9).powf(-1.0 / (k + 1) as f64)).clamp(0.2, GROW[k]) } else { 2.0 };
                // (a step cut short to land on a moment asked for: the next as long as the one before it would be)
                w.dt = if landed && dt < 0.5 * w.dt { w.dt } else { dt * grow };
                return !w.done();
            }
            w.rejected += 1;
            w.dt = (dt * (0.9 * ratio.powf(-1.0 / (k + 1) as f64)).clamp(0.2, 0.9)).max(w.shortest);
        }
    }

    /// Where the heat goes at the temperatures `temps`, W: made (in the elements and let in through faces), into the
    /// films, out by radiation (less what is taken in), and the rest into the held nodes (in a steady state, what they
    /// take).
    pub fn balance(&self, t: &Tet10, temps: &[f64]) -> [f64; 4] {
        let mut made = 0.0;
        for k in 0..t.el.len() {
            made += self.q[k] * t.vol[k];
            let qt = self.made_more(k);
            if qt != 0.0 {
                // ∫T dV over a quadratic element: −V/20 at each corner, V/5 at each middle
                let q = &t.el[k];
                let s: f64 = (0..10).map(|n| temps[q[n] as usize] * if n < 4 { -0.05 } else { 0.2 }).sum();
                made += qt * s * t.vol[k];
            }
        }
        let (mut film, mut rad) = (0.0, 0.0);
        // (what reaches the faces that see one another, at these temperatures)
        let mut g = self.g.clone();
        if let Some(en) = &self.encl {
            en.irradiation(&self.emission(t, temps).0, self.e0, &mut g);
        }
        for (f, fc) in t.faces.iter().enumerate() {
            let a = self.area[f];
            made += self.flux[f] * a;
            let xf = fc.map(|v| temps[v as usize]);
            // ∫T dA over a six-node face: a third of the area at each middle
            if self.h[f] > 0.0 {
                film += self.h[f] * (a / 3.0 * (xf[3] + xf[4] + xf[5]) - self.ta[f] * a);
            }
            if self.eps[f] > 0.0 {
                let mut e = 0.0;
                for (p, &(_, w)) in FACE7.iter().enumerate() {
                    let tq: f64 = (0..6).map(|j| self.fsh[p][j] * xf[j]).sum();
                    e += w * (tq + K0).max(0.0).powi(4);
                }
                rad += self.eps[f] * a * (SIGMA * e - g[f]);
            }
        }
        [made, film, rad, made - film - rad]
    }
}

/// The states hist (time, temperatures) carried to time t by the polynomial through them all.
fn extrapolate(hist: &[(f64, Vec<f64>)], t: f64) -> Vec<f64> {
    let n = hist.len();
    let l: Vec<f64> = (0..n)
        .map(|j| {
            let mut v = 1.0;
            for m in 0..n {
                if m != j {
                    v *= (t - hist[m].0) / (hist[j].0 - hist[m].0);
                }
            }
            v
        })
        .collect();
    let mut out = vec![0.0; hist[0].1.len()];
    for (j, (_, x)) in hist.iter().enumerate() {
        for (o, v) in out.iter_mut().zip(x) {
            *o += l[j] * v;
        }
    }
    out
}

/// BDF's coefficients on the times x (the new one first, then the states' back in time): aⱼ = lⱼ′(x₀), the derivative
/// at the new time of the Lagrange basis on them, so Σ aⱼ·Tⱼ is the derivative there of the polynomial through them.
fn bdf(x: &[f64]) -> Vec<f64> {
    let k = x.len() - 1;
    let mut a = vec![0.0; k + 1];
    a[0] = (1..=k).map(|m| 1.0 / (x[0] - x[m])).sum();
    for j in 1..=k {
        let (mut num, mut den) = (1.0, 1.0);
        for m in 0..=k {
            if m != j {
                den *= x[j] - x[m];
                if m != 0 {
                    num *= x[0] - x[m];
                }
            }
        }
        a[j] = num / den;
    }
    a
}

/// The preconditioner for the heat operator: Chebyshev smoothing on the quadratic nodes, and the rest from the linear
/// (corner) model by smoothed aggregation.
struct Pre {
    dinv: Vec<f64>,
    top: f64,
    corners: usize,
    /// per corner: the middle nodes of its edges (as mid_list[mid_first[c]..mid_first[c + 1]])
    mid_first: Vec<u32>,
    mid_list: Vec<u32>,
    /// the linear model's unknowns: each one's corner, and back (MAX: held)
    free1: Vec<u32>,
    dof1: Vec<u32>,
    amg: Option<Amg>,
    work: Work,
    res: Vec<f64>,
    r1: Vec<f64>,
    x1: Vec<f64>,
    full: Vec<f64>,
    /// the capacity's weight it was made for, (where the parts radiate) the sum of the free nodes' diagonal less the
    /// capacity's, and the heat made more each kelvin warmer, W/K
    alpha: f64,
    rest: f64,
    more: f64,
}

impl Pre {
    fn new(t: &Tet10, heat: &Heat, d: &[f64], rest: f64, more: f64) -> Pre {
        let nn = t.nodes();
        // (held, or following others)
        let held = &heat.skip;
        let dinv: Vec<f64> = (0..nn).map(|i| if held[i] || d[i] <= 0.0 { 0.0 } else { 1.0 / d[i] }).collect();
        let a2 = |u: &[f64], y: &mut [f64]| heat.apply_local(t, u, y);
        let tp = top(&a2, &dinv, Some(held), 12);
        let nc = t.corners;
        let (mid_first, mid_list) = lists(nc, nn - nc, &|m, add| {
            let (a, b) = t.ends[m];
            add(a);
            add(b);
        });
        let mut dof1 = vec![u32::MAX; nc];
        let mut free1 = Vec::new();
        for c in 0..nc {
            if !held[c] {
                dof1[c] = free1.len() as u32;
                free1.push(c as u32);
            }
        }
        let n1 = free1.len();
        let amg = if n1 > 0 {
            let a1 = heat.coarse(t, &dof1, n1);
            Some(Amg::new(a1, (0..n1 as u32).collect(), n1, vec![[1.0, 0.0, 0.0, 0.0, 0.0, 0.0]; n1], 2))
        } else {
            None
        };
        Pre { dinv, top: tp, corners: nc, mid_first, mid_list, free1, dof1, amg, work: Work::default(), res: vec![0.0; nn], r1: vec![0.0; n1], x1: vec![0.0; n1], full: vec![0.0; nc], alpha: heat.alpha, rest, more }
    }

    /// z ≈ A⁻¹·r: smoothing, the linear model's correction, smoothing.
    fn apply(&mut self, t: &Tet10, heat: &Heat, r: &[f64], z: &mut [f64]) {
        let held = &heat.skip;
        let a2 = |u: &[f64], y: &mut [f64]| heat.apply_local(t, u, y);
        chebyshev(&a2, &self.dinv, (self.top / RATIO, self.top), DEGREE, r, z, true, Some(held), &mut self.work);
        let Some(amg) = self.amg.as_mut() else { return };
        a2(z, &mut self.res);
        par::chunks(&mut self.res, &|o, c| {
            for (i, v) in c.iter_mut().enumerate() {
                *v = if held[o + i] { 0.0 } else { r[o + i] - *v };
            }
        });
        // to the corners: a middle node's share half to each end
        let nc = self.corners;
        {
            let (res, first, list) = (&self.res, &self.mid_first, &self.mid_list);
            par::chunks(&mut self.full, &|o, c| {
                for (i, v) in c.iter_mut().enumerate() {
                    let corner = o + i;
                    let mut s = res[corner];
                    for &m in &list[first[corner] as usize..first[corner + 1] as usize] {
                        s += 0.5 * res[nc + m as usize];
                    }
                    *v = s;
                }
            });
        }
        // (parts that touch: a following corner's handed to those it follows)
        if let Some(j) = &heat.join {
            j.cties.gather(&mut self.full);
        }
        {
            let (full, free1) = (&self.full, &self.free1);
            par::chunks(&mut self.r1, &|o, c| {
                for (i, v) in c.iter_mut().enumerate() {
                    *v = full[free1[o + i] as usize];
                }
            });
        }
        amg.cycle(&self.r1, &mut self.x1);
        {
            let (x1, dof1) = (&self.x1, &self.dof1);
            par::chunks(&mut self.full, &|o, c| {
                for (i, v) in c.iter_mut().enumerate() {
                    let k = dof1[o + i];
                    *v = if k == u32::MAX { 0.0 } else { x1[k as usize] };
                }
            });
        }
        if let Some(j) = &heat.join {
            j.cties.spread(&mut self.full);
        }
        {
            let (full, ends) = (&self.full, &t.ends);
            par::chunks(z, &|o, c| {
                for (i, v) in c.iter_mut().enumerate() {
                    let d = o + i;
                    if held[d] {
                        continue;
                    }
                    if d < nc {
                        *v += full[d];
                    } else {
                        let (a, b) = ends[d - nc];
                        *v += 0.5 * (full[a as usize] + full[b as usize]);
                    }
                }
            });
        }
        chebyshev(&a2, &self.dinv, (self.top / RATIO, self.top), DEGREE, r, z, false, Some(held), &mut self.work);
    }
}
