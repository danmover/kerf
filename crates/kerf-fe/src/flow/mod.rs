//! Steady incompressible flow on a box of equal cubes (step 5.9 of Kerf v2, the cooling flow's solve): SIMPLEC (Van
//! Doormaal and Raithby 1984) on a staggered grid, the velocities on the cell faces and the pressure at the centres.
//! Momentum carried with the flow goes upwind, with a TVD correction (van Leer's limiter) put in as a source: second
//! order where the flow is smooth, with no wiggles where it is not. Turbulence is k-ω SST (Menter 2003, sst.rs) with
//! the wall treatment that holds at any distance from a wall (walls.rs). The pressure correction is solved by
//! conjugate gradients with a multigrid on the grid itself (pressure.rs, its coarser levels acm.rs's).
//!
//! Each cell is air (FLUID), solid (SOLID: a wall), the still surroundings at zero pressure (AMBIENT: air is drawn in
//! from rest and leaves freely), a symmetry plane (SLIP: no flow through it and no shear along it), or a set inflow
//! (INLET: its faces onto the air hold the speeds set on them, and its cell the turbulence and temperature the air
//! comes in with; a moving wall is the same, its faces along the wall set). The grid's outermost layer is never air.
//! Every sweep goes a layer at a time in two turns (the even layers, then the odd, each layer in order on a thread of
//! its own), so the answers are the same to the last bit on any number of threads.

use crate::pool::Out;
use crate::tet::par;


pub mod acm;
pub mod heat;
mod pressure;
pub mod sst;
pub mod walls;
#[cfg(test)]
mod tests;

pub const FLUID: u8 = 0;
pub const SOLID: u8 = 1;
pub const AMBIENT: u8 = 2;
pub const SLIP: u8 = 3;
pub const INLET: u8 = 4;

/// A face's velocity solved for
pub const FREE: u8 = 0;
/// held at nothing: against a wall or a symmetry plane, or past the grid's edge
pub const ZERO: u8 = 1;
/// held at nothing between two cells of the surroundings
pub const OPEN: u8 = 2;
/// held at the speed set on it (an inflow, or a moving wall)
pub const SET: u8 = 3;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Turbulence {
    Laminar,
    Sst,
}

/// Something that pushes the air: a fan on its curve, or a set flow.
#[derive(Clone, Debug, Default)]
pub struct Push {
    /// the faces it pushes on: axis, face, and its share of a cell's volume times the push direction's part on that axis
    pub faces: Vec<(u8, u32, f64)>,
    /// thickness along the push, m, and the cross-section, m²
    pub depth: f64,
    pub area: f64,
    /// the pressure rise it gives now, Pa, and the flow through it, m³/s
    pub rise: f64,
    pub flow: f64,
    /// a fan's curve, rise (Pa) against flow (m³/s)
    pub curve: Vec<[f64; 2]>,
    /// a set flow, m³/s
    pub target: Option<f64>,
}

/// A fan curve's rise at a flow: flat before shut-off, straight on past free delivery.
pub fn curve_rise(curve: &[[f64; 2]], q: f64) -> f64 {
    let m = curve.len();
    if m == 0 {
        return 0.0;
    }
    if m == 1 || q <= curve[0][0] {
        return curve[0][1];
    }
    for i in 1..m {
        if q <= curve[i][0] {
            let ([q0, p0], [q1, p1]) = (curve[i - 1], curve[i]);
            let dq = if q1 != q0 { q1 - q0 } else { 1.0 };
            return p0 + (q - q0) / dq * (p1 - p0);
        }
    }
    let ([q0, p0], [q1, p1]) = (curve[m - 2], curve[m - 1]);
    let dq = if q1 != q0 { q1 - q0 } else { 1.0 };
    p1 + (q - q1) / dq * (p1 - p0)
}

/// The face grid's size on axis a: one more face than cells along a.
pub fn faces_on(n: [usize; 3], a: usize) -> [usize; 3] {
    let mut d = n;
    d[a] += 1;
    d
}

/// van Leer's limited step from the upstream value toward the downstream one, from the step into the upstream value
/// (up) and the step on to the downstream one (down): up·down/(up + down) where both go the same way, else nothing.
/// Without a jump (the steps' signs change from face to face, and a jump the processor guesses wrong costs more than
/// the division).
#[inline]
pub fn limited(up: f64, down: f64) -> f64 {
    let s = up + down;
    (up * down).max(0.0) / if s == 0.0 { 1.0 } else { s }
}

/// Whether x + by stays in 0..len.
#[inline]
fn inside(x: usize, by: isize, len: usize) -> bool {
    let y = x as isize + by;
    y >= 0 && (y as usize) < len
}

/// f(s) for each layer s of 0..m (an xy layer of faces or cells, `per` of them), on the threads when there is work
/// enough to share: each layer's work its own, so the same on any number of threads.
pub(crate) fn layers(m: usize, per: usize, f: &(dyn Fn(usize) + Sync)) {
    let p = par::pieces();
    if p > 1 && m > 1 && m * per >= 2 * par::BLOCK {
        par::in_turn(p, m, f);
    } else {
        for s in 0..m {
            f(s);
        }
    }
}

/// Gauss-Seidel sweeps of N independent sets of equations on one grid of dimensions d (the faces of an axis, or the
/// cells), solving those whose `mask` is `want`: x = fin(e, b + each neighbour's a·x) for set e (each equation over
/// its diagonal: see Coefs), the neighbours of coefficients 2k and 2k + 1 at +st[k] and −st[k]. A sweep goes a z
/// layer at a time in two turns, the even layers and then the odd, each layer in order on a thread of its own: a
/// layer's neighbours either side are of the other turn, so it sees them as that turn left them whichever thread does
/// it and when (the same answers on any number of threads), and each sweep reads the equations once (sweeping by
/// colours of a checkerboard reads them twice, and memory is what a sweep waits on). Sets swept together (k and ω)
/// share the reading of the mask and the threads' turns.
fn sweep_layers<F: Fn(usize, f64) -> f64 + Sync, const N: usize>(cos: [&Coefs; N], d: [usize; 3], st: [usize; 3], mask: &[u8], want: u8, xs: [&mut [f64]; N], sweeps: usize, fin: &F) {
    let xo = xs.map(|x| Out(x.as_mut_ptr()));
    let per = d[0] * d[1];
    // the neighbours along the row last: the one just before is the only one this sweep has only now moved, so the
    // others' terms are summed while it is still being worked out
    let row = (0..3).find(|&k| st[k] == 1).unwrap_or(2);
    let [k0, k1, k2] = match row {
        0 => [1, 2, 0],
        1 => [0, 2, 1],
        _ => [0, 1, 2],
    };
    let (s0, s1, s2) = (st[k0], st[k1], st[k2]);
    let sets = cos.map(|co| (&co.b, [&co.a[2 * k0], &co.a[2 * k0 + 1], &co.a[2 * k1], &co.a[2 * k1 + 1], &co.a[2 * k2], &co.a[2 * k2 + 1]]));
    for _ in 0..sweeps {
        for turn in 0..2 {
            layers((d[2] + 1 - turn) / 2, per, &|q| {
                let kz = 2 * q + turn;
                for f in kz * per..(kz + 1) * per {
                    if mask[f] == want {
                        for e in 0..N {
                            let (b, [a0, b0, a1, b1, a2, b2]) = sets[e];
                            let xo = xo[e];
                            // SAFETY: a layer's own entries are written only here; the layers either side, of the other
                            // turn, are only read
                            unsafe {
                                let at = |g: usize| *xo.at().add(g);
                                let s = b[f]
                                    + a0[f] as f64 * at(f + s0)
                                    + b0[f] as f64 * at(f - s0)
                                    + a1[f] as f64 * at(f + s1)
                                    + b1[f] as f64 * at(f - s1)
                                    + a2[f] as f64 * at(f + s2)
                                    + b2[f] as f64 * at(f - s2);
                                *xo.at().add(f) = fin(e, s);
                            }
                        }
                    }
                }
            });
        }
    }
}

/// The momentum equations of one axis (or k's or ω's), each over its diagonal (relaxed): per face (cell) its six
/// neighbours' coefficients (+axis, −axis, then + and − along the next two axes) and its source, both over the
/// diagonal. The neighbours' are kept in single precision (a sweep waits on memory, not on sums), and what that rounds
/// off, times the neighbours' values as they stand, goes in the source: the values the iterations settle to solve the
/// equations in double precision (else a part in ten million off in every coefficient holds the air's imbalance at a
/// few millionths of its flow, short of where a settled flow stops). (put: what an equation's sums come to stored)
#[derive(Default)]
struct Coefs {
    a: [Vec<f32>; 6],
    b: Vec<f64>,
}

impl Coefs {
    fn new(len: usize) -> Coefs {
        Coefs { a: std::array::from_fn(|_| vec![0.0; len]), b: vec![0.0; len] }
    }
}

/// Equation i's diagonal `ap`, its neighbours' coefficients c6 (at the values x6 as they stand) and its source, stored
/// over its diagonal in `a` and `b` (Coefs).
///
/// # Safety
/// `a` and `b` have entry i, and no other thread reads or writes it.
#[inline]
unsafe fn put(a: &[Out<f32>; 6], b: Out, i: usize, ap: f64, c6: [f64; 6], x6: [f64; 6], src: f64) {
    let by = 1.0 / ap;
    let mut s = src * by;
    for k in 0..6 {
        let ak = c6[k] * by;
        let a32 = ak as f32;
        *a[k].at().add(i) = a32;
        s += (ak - a32 as f64) * x6[k];
    }
    *b.at().add(i) = s;
}

/// The pressure correction: its equations on the grid (pressure.rs: an unknown per cell, held at nothing where not
/// air, its ties the faces'), their multigrid, and the sealed pockets of air.
#[derive(Default)]
struct Pressure {
    /// each cell's diagonal (its faces' ties summed; one where not air)
    diag: Vec<f64>,
    mg: Option<pressure::GridMg>,
    /// the outer iteration the multigrid was made at, and how many it is kept for (doubling each time it is made, as
    /// the flow settles and its equations change less; between, its levels' equations are summed again from the
    /// fine ones each iteration, its groups kept)
    built: usize,
    every: usize,
    /// the last solve ran to its most iterations: made again at the next
    stale: bool,
    b: Vec<f64>,
    x: Vec<f64>,
    cg: acm::Cg,
    /// each cell's sealed pocket (u32::MAX: open to the surroundings, or not air), and one cell of each pocket
    pocket: Vec<u32>,
    pins: Vec<u32>,
}

pub struct Flow {
    pub n: [usize; 3],
    /// cell size, m
    pub h: f64,
    pub kind: Vec<u8>,
    /// distance from each air cell's centre to the nearest wall, m
    pub wall: Vec<f64>,
    /// the face velocities per axis, m/s (faces_on), and how each is found (FREE, ZERO, OPEN, SET)
    pub u: [Vec<f64>; 3],
    pub held: [Vec<u8>; 3],
    /// per face, whether it and its six neighbours on its axis are all FREE (its momentum's quick path)
    simple: [Vec<bool>; 3],
    /// per face between air and a solid: the wall's true area over the face's (a staircase of faces standing for a
    /// slanted or curved wall has more area than the wall: each face's share is 1/(|nx| + |ny| + |nz|) for the wall's
    /// normal there); 1 elsewhere
    pub wall_area: [Vec<f64>; 3],
    /// the pressure correction's tie across each face: SIMPLEC's velocity change per pressure difference across it
    /// times ρh² (single precision: see pressure.rs); nothing on a face not solved
    tie: [Vec<f32>; 3],
    /// per axis c, the viscosity on the edge along c at each cell's low corner (the two other axes' low faces meet
    /// there), over the four cells round it that are not solid (edge_viscosity)
    edges: [Vec<f64>; 3],
    /// pressure, Pa (zero in the surroundings)
    pub p: Vec<f64>,
    /// turbulence: k (m²/s²), ω (1/s) and the eddy viscosity (m²/s) per cell; an inflow's and the surroundings' are
    /// what the air comes in with
    pub k: Vec<f64>,
    pub w: Vec<f64>,
    pub nut: Vec<f64>,
    /// temperature per cell, °C (warm air rises when gravity is on)
    pub t: Vec<f64>,
    pub pushes: Vec<Push>,
    pub rho: f64,
    pub nu: f64,
    pub gravity: Option<[f64; 3]>,
    pub beta: f64,
    pub ambient: f64,
    pub turbulence: Turbulence,
    /// the surroundings' turbulence, for air drawn in from them
    pub k_amb: f64,
    pub w_amb: f64,
    /// momentum (and heat) carried with the TVD correction (else upwind alone)
    pub tvd: bool,
    /// k and ω carried with it too (else upwind, as most codes carry them by default: on the backward step at 16
    /// cells a step, upwind put the reattachment 3.9% short of the experiment, the correction 5.0%, both moving
    /// towards it as the cells get finer)
    pub tvd_turbulence: bool,
    pub relax_u: f64,
    pub relax_p: f64,
    pub relax_k: f64,
    pub relax_push: f64,
    /// Gauss-Seidel sweeps per outer iteration, of the momentum and of k and ω
    pub sweeps: usize,
    /// outer iterations between updates of k and ω. Every second, unrelaxed (relax_k 1), settles a pushed flow in
    /// about as few iterations as every one relaxed by 0.7, for less work: the backward step in 964 iterations
    /// against 907 (a fifth less time), the heated duct in 212 against 491. Air moved by its warmth alone settles
    /// sooner updated every iteration (a heated block in still air: 129 iterations against 181).
    pub turbulence_every: usize,
    /// the pressure correction's tolerance (of its first residual) and most iterations
    pub p_tol: f64,
    pub p_max: usize,
    /// outer iterations between remaking the pressure's multigrid at first (doubling each time it is made, to 8 times
    /// this; made at once when a solve runs to p_max)
    pub amg_every: usize,
    pub iterations: usize,
    /// the last mass imbalance, kg/s, summed over the cells
    pub imbalance: f64,
    /// the pressure solves' iterations in all
    pub p_iterations: usize,
    /// when set (and there is a clock: pool::seconds), the seconds each stage has taken since: the momentum (with the
    /// edges' viscosity), the pressure correction, the turbulence, and the heat (solve_heat)
    pub stage_secs: Option<[f64; 4]>,
    co: Coefs,
    /// ω's equations, assembled and swept alongside k's (made at the first turbulence step)
    co_w: Coefs,
    pc: Pressure,
    cw: sst::Cellwise,
}

impl Flow {
    /// A flow at rest on n cells of size h (m), each of the kinds above, in a fluid of density rho (kg/m³) and
    /// kinematic viscosity nu (m²/s).
    pub fn new(n: [usize; 3], h: f64, kind: Vec<u8>, rho: f64, nu: f64, turbulence: Turbulence) -> Result<Flow, String> {
        let cells = n[0] * n[1] * n[2];
        if kind.len() != cells || n.iter().any(|&m| m < 3) {
            return Err(format!("the grid's kinds ({}) are not its cells ({:?})", kind.len(), n));
        }
        for k in 0..n[2] {
            for j in 0..n[1] {
                for i in 0..n[0] {
                    let edge = i == 0 || j == 0 || k == 0 || i == n[0] - 1 || j == n[1] - 1 || k == n[2] - 1;
                    if edge && kind[i + n[0] * (j + n[1] * k)] == FLUID {
                        return Err(format!("air on the grid's edge at cell {:?}", [i, j, k]));
                    }
                }
            }
        }
        let held = [0, 1, 2].map(|a| held_faces(n, &kind, a));
        let simple = [0, 1, 2].map(|a| simple_faces(n, &held[a], a));
        let u = [0, 1, 2].map(|a| vec![0.0; held[a].len()]);
        let tie = [0, 1, 2].map(|a| vec![0.0f32; held[a].len()]);
        let wall_area = [0, 1, 2].map(|a| vec![1.0; held[a].len()]);
        let wall = sst::wall_distance(n, &kind, h);
        let most = held.iter().map(|v| v.len()).max().unwrap_or(0);
        let co = Coefs::new(most);
        let k_amb = 1e-8;
        let w_amb = 1.0;
        let mut f = Flow {
            n,
            h,
            kind,
            wall,
            u,
            held,
            simple,
            wall_area,
            tie,
            edges: [vec![0.0; cells], vec![0.0; cells], vec![0.0; cells]],
            p: vec![0.0; cells],
            k: vec![k_amb; cells],
            w: vec![w_amb; cells],
            nut: vec![0.0; cells],
            t: vec![20.0; cells],
            pushes: Vec::new(),
            rho,
            nu,
            gravity: None,
            beta: 1.0 / 293.15,
            ambient: 20.0,
            turbulence,
            k_amb,
            w_amb,
            tvd: true,
            tvd_turbulence: false,
            relax_u: 0.7,
            relax_p: 1.0,
            relax_k: 1.0,
            relax_push: 0.25,
            sweeps: 2,
            turbulence_every: 2,
            p_tol: 0.2,
            p_max: 60,
            amg_every: 10,
            iterations: 0,
            imbalance: 0.0,
            p_iterations: 0,
            stage_secs: None,
            co,
            co_w: Coefs::default(),
            pc: Pressure::default(),
            cw: sst::Cellwise::default(),
        };
        f.pc = f.pressure_pattern();
        Ok(f)
    }

    #[inline]
    pub fn cell(&self, i: usize, j: usize, k: usize) -> usize {
        i + self.n[0] * (j + self.n[1] * k)
    }

    /// A cell's i, j, k.
    #[inline]
    pub fn coords(&self, c: usize) -> [usize; 3] {
        let (nx, ny) = (self.n[0], self.n[1]);
        [c % nx, (c / nx) % ny, c / (nx * ny)]
    }

    /// The face on axis a below the cell at x (the face above is face_step(a) further).
    #[inline]
    pub fn face_below(&self, a: usize, x: [usize; 3]) -> usize {
        let d = faces_on(self.n, a);
        x[0] + d[0] * (x[1] + d[1] * x[2])
    }

    /// The step between a face on axis a and the next along a.
    #[inline]
    pub fn face_step(&self, a: usize) -> usize {
        let d = faces_on(self.n, a);
        [1, d[0], d[0] * d[1]][a]
    }

    /// The velocity at a cell's centre, m/s.
    pub fn cell_velocity(&self, c: usize) -> [f64; 3] {
        let x = self.coords(c);
        std::array::from_fn(|a| {
            let f = self.face_below(a, x);
            0.5 * (self.u[a][f] + self.u[a][f + self.face_step(a)])
        })
    }

    /// The largest speed in the air, m/s.
    pub fn max_speed(&self) -> f64 {
        let mut m: f64 = 0.0;
        for c in 0..self.kind.len() {
            if self.kind[c] == FLUID {
                let v = self.cell_velocity(c);
                m = m.max((v[0] * v[0] + v[1] * v[1] + v[2] * v[2]).sqrt());
            }
        }
        m
    }

    /// The flow made to add up in every cell, to `tol` of what is out now (one more pressure correction, solved that
    /// far): the outer iterations solve each correction only roughly, and air that does not add up makes or loses
    /// heat where it does not, so the temperatures are solved on this. Returns the mass imbalance before, kg/s.
    pub fn project(&mut self, tol: f64) -> f64 {
        let (was_tol, was_max) = (self.p_tol, self.p_max);
        self.p_tol = tol;
        self.p_max = 500;
        let imb = self.correct();
        (self.p_tol, self.p_max) = (was_tol, was_max);
        imb
    }

    /// The flow through a push now, m³/s.
    pub fn push_flow(&self, ps: &Push) -> f64 {
        let s: f64 = ps.faces.iter().map(|&(a, f, w)| self.u[a as usize][f as usize] * w).sum();
        s * self.h.powi(3) / ps.depth
    }

    /// One outer iteration: the momentum of each axis, the pressure correction, the pushes, the turbulence. Returns
    /// the mass imbalance before the correction, kg/s.
    pub fn iterate(&mut self) -> f64 {
        self.iterations += 1;
        let t0 = self.clock();
        self.edge_viscosity();
        for a in 0..3 {
            self.momentum(a);
        }
        let t1 = self.clock();
        let imb = self.correct();
        let t2 = self.clock();
        self.update_pushes();
        if self.turbulence == Turbulence::Sst && (self.iterations - 1) % self.turbulence_every.max(1) == 0 {
            self.turbulence_step();
        }
        let t3 = self.clock();
        if let Some(s) = self.stage_secs.as_mut() {
            s[0] += t1 - t0;
            s[1] += t2 - t1;
            s[2] += t3 - t2;
        }
        imb
    }

    /// The clock's seconds while the stages are timed (stage_secs), else nothing.
    fn clock(&self) -> f64 {
        if self.stage_secs.is_some() {
            crate::pool::seconds().unwrap_or(0.0)
        } else {
            0.0
        }
    }

    /// The viscosity on every edge (Flow::edges), for the shear across the faces either side of it: the four cells
    /// round it, those that are not solid (a wall's side of an edge takes no part), averaged.
    fn edge_viscosity(&mut self) {
        let n = self.n;
        let cs = [1, n[0], n[0] * n[1]];
        let (kind, nut, nu) = (&self.kind, &self.nut, self.nu);
        for c in 0..3 {
            let (p, q) = ((c + 1) % 3, (c + 2) % 3);
            par::chunks(&mut self.edges[c], &|o, ch| {
                for (i, e) in ch.iter_mut().enumerate() {
                    let cell = o + i;
                    let x = [cell % n[0], (cell / n[0]) % n[1], cell / (n[0] * n[1])];
                    if x[p] == 0 || x[q] == 0 {
                        *e = nu;
                        continue;
                    }
                    let (mut s, mut m) = (0.0, 0u32);
                    for k in [cell, cell - cs[p], cell - cs[q], cell - cs[p] - cs[q]] {
                        if kind[k] != SOLID {
                            s += nu + nut[k];
                            m += 1;
                        }
                    }
                    *e = if m > 0 { s / m as f64 } else { nu };
                }
            });
        }
    }

    /// The inflow's cells along axis a (an INLET cell with air at +a), each with its face into the air, and the cell
    /// and face `by` cells further along (left out where that is not air).
    fn inflow_pairs(&self, a: usize, by: usize) -> Vec<[usize; 4]> {
        let n = self.n;
        let cs = [1, n[0], n[0] * n[1]];
        let mut out = Vec::new();
        for c in 0..self.kind.len() {
            let x = self.coords(c);
            if self.kind[c] != INLET || x[a] + by + 1 >= n[a] || self.kind[c + cs[a]] != FLUID || self.kind[c + by * cs[a]] != FLUID {
                continue;
            }
            let mut xf = x;
            xf[a] += 1;
            let f = self.face_below(a, xf);
            out.push([c, f, c + by * cs[a], f + by * self.face_step(a)]);
        }
        out
    }

    /// A fully developed inflow for a straight duct whose air comes in through INLET cells along +a: the speed on each
    /// inflow face, and each inflow cell's turbulence, copied from `by` cells downstream, the speeds scaled to keep the
    /// flow coming in as it was. Called between iterations, the duct's flow settles to the flow far down a long one.
    pub fn recycle_inflow(&mut self, a: usize, by: usize) {
        let pairs = self.inflow_pairs(a, by);
        let (was, src): (f64, f64) = pairs.iter().fold((0.0, 0.0), |(w, s), p| (w + self.u[a][p[1]], s + self.u[a][p[3]]));
        if !(src.abs() > 0.0) {
            return;
        }
        let scale = was / src;
        for p in pairs {
            self.u[a][p[1]] = scale * self.u[a][p[3]];
            self.k[p[0]] = self.k[p[2]];
            self.w[p[0]] = self.w[p[2]];
        }
        self.inflow_nut();
    }

    /// The same for the temperatures (once the heat is solved): each inflow cell's taken from `by` cells downstream,
    /// less the rise in the bulk (flow-weighted) temperature between, so the air comes in at a bulk of `bulk` (°C).
    pub fn recycle_temperature(&mut self, a: usize, by: usize, bulk: f64) {
        let pairs = self.inflow_pairs(a, by);
        let (ut, us) = pairs.iter().fold((0.0, 0.0), |(t, s), p| (t + self.u[a][p[3]] * self.t[p[2]], s + self.u[a][p[3]]));
        if !(us.abs() > 0.0) {
            return;
        }
        let rise = ut / us - bulk;
        for p in pairs {
            self.t[p[0]] = self.t[p[2]] - rise;
        }
    }

    /// Move each push towards its curve (a fan) or its set flow (a drive).
    fn update_pushes(&mut self) {
        for i in 0..self.pushes.len() {
            let q = self.push_flow(&self.pushes[i]);
            let relax = self.relax_push;
            let ps = &mut self.pushes[i];
            ps.flow = q;
            if !ps.curve.is_empty() {
                ps.rise += relax * (curve_rise(&ps.curve, q) - ps.rise);
            } else if let Some(t) = ps.target {
                if q <= 1e-12 {
                    ps.rise = (ps.rise * 1.3).max(1e-3);
                } else {
                    let ratio = (t / q).powf(1.6).clamp(0.5, 2.0);
                    ps.rise += relax * (ps.rise * ratio - ps.rise);
                }
            }
        }
    }

    /// Assemble axis a's momentum equations (relaxed), then sweep them.
    fn momentum(&mut self, a: usize) {
        let mut co = std::mem::take(&mut self.co);
        let mut ta = std::mem::take(&mut self.tie[a]);
        let n = self.n;
        let fd = faces_on(n, a);
        let fs = [1, fd[0], fd[0] * fd[1]];
        let cs = [1, n[0], n[0] * n[1]];
        let fdb = [faces_on(n, 0), faces_on(n, 1), faces_on(n, 2)];
        let (h, rho, nu) = (self.h, self.rho, self.nu);
        let area = h * h;
        let ra = rho * area;
        // (the diffusion's ρ·ν·A/h as ν·rah)
        let rah = rho * area / h;
        let laminar = self.turbulence == Turbulence::Laminar;
        let (kind, held, u, nut, p, t) = (&self.kind, &self.held[a], &self.u, &self.nut, &self.p, &self.t);
        let wall_area = &self.wall_area;
        let ua = &u[a];
        let tvd = self.tvd;
        let by_relax = 1.0 / self.relax_u;
        let grav = self.gravity.map_or(0.0, |g| -g[a] * rho * self.beta * h * h * h);
        let tamb = self.ambient;
        let nue = |c: usize| if kind[c] == SOLID { nu } else { nu + nut[c] };
        let edges = &self.edges;
        let bo = Out(co.b.as_mut_ptr());
        let ao: [Out<f32>; 6] = std::array::from_fn(|s| Out(co.a[s].as_mut_ptr()));
        let tout = Out(ta.as_mut_ptr());
        // per axis across this one: the axis, its faces' dimensions, the step between its faces along it, and the step
        // from a cell's face on it to the cell's below on this axis
        let cross = [(a + 1) % 3, (a + 2) % 3].map(|b| {
            let db = fdb[b];
            let st = [1, db[0], db[0] * db[1]];
            (b, db, st[b], st[a])
        });
        let simple = &self.simple[a];
        // the steps to a face's neighbours, in the coefficients' order
        let st6 = [fs[a], fs[(a + 1) % 3], fs[(a + 2) % 3]];
        // the pushes' sources on this axis's faces, in the faces' order
        let mut pushed: Vec<(usize, f64)> = Vec::new();
        for ps in &self.pushes {
            let s = ps.rise / ps.depth * h * h * h;
            pushed.extend(ps.faces.iter().filter(|q| q.0 as usize == a).map(|&(_, face, w)| (face as usize, s * w)));
        }
        pushed.sort_by_key(|q| q.0);
        let per = fd[0] * fd[1];
        layers(fd[2], per, &|kz| {
            // the next of the pushes' sources (on this layer's faces or past them)
            let mut next = pushed.partition_point(|q| q.0 < kz * per);
            for j in 0..fd[1] {
                for i in 0..fd[0] {
                    let f = i + fd[0] * (j + fd[1] * kz);
                    let mut push = 0.0;
                    while next < pushed.len() && pushed[next].0 == f {
                        push += pushed[next].1;
                        next += 1;
                    }
                    if held[f] != FREE {
                        // SAFETY: face f is this layer's own
                        unsafe {
                            put(&ao, bo, f, 1.0, [0.0; 6], [0.0; 6], ua[f]);
                            *tout.at().add(f) = 0.0;
                        }
                        continue;
                    }
                    let x = [i, j, kz];
                    let up = i + n[0] * (j + n[1] * kz);
                    let lo = up - cs[a];
                    let uf = ua[f];
                    let mut c6 = [0.0; 6];
                    let (mut ap, mut free, mut net, mut src) = (0.0, 0.0, 0.0, 0.0);
                    let mut walls = 0.0;
                    if simple[f] {
                        // all six neighbours free (most faces): the same sums as below, with nothing held. The TVD
                        // correction through a side: g the face beyond it, back the face behind f, far the face
                        // beyond g (g itself where there is none, its step then nothing), dir the flux out of f
                        // through the side; both ways' steps read and one taken, without a jump
                        let side = |g: usize, back: usize, far: usize, dir: f64| {
                            let (ug, ubk, ufar) = (ua[g], ua[back], ua[far]);
                            let (p, q) = if dir > 0.0 { (uf - ubk, ug - uf) } else { (ug - ufar, uf - ug) };
                            dir * limited(p, q)
                        };
                        let fl = 0.5 * ra * (uf + ua[f + fs[a]]);
                        net += fl;
                        c6[0] = (nu + nut[up]) * rah + (-fl).max(0.0);
                        ap += c6[0];
                        free += c6[0];
                        if tvd {
                            src -= side(f + fs[a], f - fs[a], if x[a] + 2 < fd[a] { f + 2 * fs[a] } else { f + fs[a] }, fl);
                        }
                        let fl = 0.5 * ra * (uf + ua[f - fs[a]]);
                        net -= fl;
                        c6[1] = (nu + nut[lo]) * rah + fl.max(0.0);
                        ap += c6[1];
                        free += c6[1];
                        if tvd {
                            src -= side(f - fs[a], f + fs[a], if x[a] >= 2 { f - 2 * fs[a] } else { f - fs[a] }, -fl);
                        }
                        for (ib, &(b, db, step_b, along)) in cross.iter().enumerate() {
                            let (ub, ev) = (&u[b], &edges[3 - a - b]);
                            let bu = x[0] + db[0] * (x[1] + db[1] * x[2]);
                            let bl = bu - along;
                            let fl = 0.5 * ra * (ub[bl + step_b] + ub[bu + step_b]);
                            net += fl;
                            let cf = ev[up + cs[b]] * rah + (-fl).max(0.0);
                            c6[2 + 2 * ib] = cf;
                            ap += cf;
                            free += cf;
                            if tvd {
                                src -= side(f + fs[b], f - fs[b], if x[b] + 2 < fd[b] { f + 2 * fs[b] } else { f + fs[b] }, fl);
                            }
                            let fl = 0.5 * ra * (ub[bl] + ub[bu]);
                            net -= fl;
                            let cf = ev[up] * rah + fl.max(0.0);
                            c6[3 + 2 * ib] = cf;
                            ap += cf;
                            free += cf;
                            if tvd {
                                src -= side(f - fs[b], f + fs[b], if x[b] >= 2 { f - 2 * fs[b] } else { f - fs[b] }, -fl);
                            }
                        }
                    } else {
                        // along the axis: the + side at up's centre, the − side at lo's
                        for (s, sg) in [(0usize, 1.0f64), (1, -1.0)] {
                            let si = sg as isize;
                            let g = if sg > 0.0 { f + fs[a] } else { f - fs[a] };
                            let hg = held[g];
                            if hg == OPEN {
                                if sg * uf > 0.0 {
                                    // out into the surroundings: the speed carries on as it is
                                    net += ra * uf * sg;
                                } else {
                                    // in from the surroundings: drawn from rest
                                    let fl = 0.5 * ra * uf;
                                    net += sg * fl;
                                    c6[s] = (-sg * fl).max(0.0);
                                    ap += c6[s];
                                }
                                continue;
                            }
                            let fl = 0.5 * ra * (uf + ua[g]);
                            net += sg * fl;
                            c6[s] = nue(if sg > 0.0 { up } else { lo }) * rah + (-sg * fl).max(0.0);
                            ap += c6[s];
                            if hg == FREE {
                                free += c6[s];
                                if tvd {
                                    let inc = if sg * fl > 0.0 {
                                        limited(uf - ua[(f as isize - si * fs[a] as isize) as usize], ua[g] - uf)
                                    } else if inside(x[a], 2 * si, fd[a]) {
                                        let gg = (f as isize + 2 * si * fs[a] as isize) as usize;
                                        limited(ua[g] - ua[gg], uf - ua[g])
                                    } else {
                                        0.0
                                    };
                                    src -= sg * fl * inc;
                                }
                            }
                        }
                        // across the axis
                        for (ib, b) in [(a + 1) % 3, (a + 2) % 3].into_iter().enumerate() {
                            let db = fdb[b];
                            // the edges along the third axis, at the low corner (in a and b) of the cell given
                            let ev = &edges[3 - a - b];
                            let step_b = [1, db[0], db[0] * db[1]][b];
                            let mut xl = x;
                            xl[a] -= 1;
                            let bl = xl[0] + db[0] * (xl[1] + db[1] * xl[2]);
                            let bu = x[0] + db[0] * (x[1] + db[1] * x[2]);
                            for (s, sg) in [(2 + 2 * ib, 1.0f64), (3 + 2 * ib, -1.0)] {
                                let si = sg as isize;
                                let g = if sg > 0.0 { f + fs[b] } else { f - fs[b] };
                                let off = if sg > 0.0 { step_b } else { 0 };
                                let fl = 0.5 * ra * (u[b][bl + off] + u[b][bu + off]);
                                net += sg * fl;
                                let (cl, cu) = if sg > 0.0 { (lo + cs[b], up + cs[b]) } else { (lo - cs[b], up - cs[b]) };
                                let hg = held[g];
                                if hg == FREE {
                                    c6[s] = ev[if sg > 0.0 { cu } else { up }] * rah + (-sg * fl).max(0.0);
                                    ap += c6[s];
                                    free += c6[s];
                                    if tvd {
                                        let inc = if sg * fl > 0.0 {
                                            if inside(x[b], -si, fd[b]) {
                                                limited(uf - ua[(f as isize - si * fs[b] as isize) as usize], ua[g] - uf)
                                            } else {
                                                0.0
                                            }
                                        } else if inside(x[b], 2 * si, fd[b]) {
                                            let gg = (f as isize + 2 * si * fs[b] as isize) as usize;
                                            limited(ua[g] - ua[gg], uf - ua[g])
                                        } else {
                                            0.0
                                        };
                                        src -= sg * fl * inc;
                                    }
                                } else {
                                    // a held side: each half a wall (its shear from the wall law), the plane of a set
                                    // inflow or moving wall (half a cell away, at its set speed), or no shear (a symmetry
                                    // plane, the surroundings, air past a corner); any air coming in through it brings the
                                    // held face's speed
                                    if kind[cl] == SOLID {
                                        walls += wall_area[b][bl + off];
                                    }
                                    if kind[cu] == SOLID {
                                        walls += wall_area[b][bu + off];
                                    }
                                    let inlet = (kind[cl] == INLET) as u32 + (kind[cu] == INLET) as u32;
                                    c6[s] = inlet as f64 * ev[if sg > 0.0 { cu } else { up }] * rah + (-sg * fl).max(0.0);
                                    ap += c6[s];
                                }
                            }
                        }
                    }
                    if walls > 0.0 {
                        let tau = if laminar { rho * nu / (0.5 * h) } else { walls::shear_coeff(uf, 0.5 * h, nu, rho) };
                        ap += 0.5 * walls * area * tau;
                    }
                    ap += net.max(0.0);
                    if !(ap > 0.0) {
                        ap = nu * rah;
                    }
                    src += (p[lo] - p[up]) * area;
                    if grav != 0.0 {
                        let tl = if kind[lo] == FLUID { t[lo] } else { tamb };
                        let tu = if kind[up] == FLUID { t[up] } else { tamb };
                        src += grav * (0.5 * (tl + tu) - tamb);
                    }
                    let apr = ap * by_relax;
                    src += (apr - ap) * uf + push;
                    let x6 = [ua[f + st6[0]], ua[f - st6[0]], ua[f + st6[1]], ua[f - st6[1]], ua[f + st6[2]], ua[f - st6[2]]];
                    // SAFETY: face f is this layer's own
                    unsafe {
                        put(&ao, bo, f, apr, c6, x6, src);
                        *tout.at().add(f) = (ra * area / (apr - free).max(1e-30)) as f32;
                    }
                }
            }
        });
        sweep_layers([&co], fd, st6, held, FREE, [&mut self.u[a]], self.sweeps, &|_, v| v);
        self.co = co;
        self.tie[a] = ta;
    }

    /// The pressure correction's sealed pockets of air.
    fn pressure_pattern(&self) -> Pressure {
        let n = self.n;
        let cells = self.kind.len();
        let cs = [1, n[0], n[0] * n[1]];
        // the pockets: air joined through faces that are solved, open where it reaches the surroundings
        let mut pocket = vec![u32::MAX; cells];
        let mut pins = Vec::new();
        let mut seen = vec![false; cells];
        let mut stack = Vec::new();
        let mut members = Vec::new();
        for c0 in 0..cells {
            if self.kind[c0] != FLUID || seen[c0] {
                continue;
            }
            seen[c0] = true;
            stack.push(c0);
            members.clear();
            let mut open = false;
            while let Some(c) = stack.pop() {
                members.push(c);
                let x = self.coords(c);
                for b in 0..3 {
                    for sg in [-1i32, 1] {
                        let f = self.face_below(b, x) + if sg > 0 { self.face_step(b) } else { 0 };
                        if self.held[b][f] != FREE {
                            continue;
                        }
                        let nb = if sg > 0 { c + cs[b] } else { c - cs[b] };
                        if self.kind[nb] == AMBIENT {
                            open = true;
                        } else if self.kind[nb] == FLUID && !seen[nb] {
                            seen[nb] = true;
                            stack.push(nb);
                        }
                    }
                }
            }
            if !open {
                let id = pins.len() as u32;
                members.sort_unstable();
                for &m in &members {
                    pocket[m] = id;
                }
                pins.push(members[0] as u32);
            }
        }
        Pressure {
            diag: vec![1.0; cells],
            mg: None,
            built: 0,
            every: 0,
            stale: false,
            b: vec![0.0; cells],
            x: vec![0.0; cells],
            cg: acm::Cg::default(),
            pocket,
            pins,
        }
    }

    /// Solve the pressure correction, and correct the velocities and the pressure. Returns the mass imbalance before,
    /// kg/s.
    fn correct(&mut self) -> f64 {
        let mut pc = std::mem::take(&mut self.pc);
        let n = self.n;
        let cells = self.kind.len();
        let per = n[0] * n[1];
        let cs = [1, n[0], per];
        let ra = self.rho * self.h * self.h;
        // each air cell's imbalance (what flows in less what flows out, kg/s) and diagonal (its faces' ties, those to
        // the surroundings too)
        {
            let (u, tie, kind) = (&self.u, &self.tie, &self.kind);
            let (bo, dgo) = (Out(pc.b.as_mut_ptr()), Out(pc.diag.as_mut_ptr()));
            layers(n[2], per, &|k| {
                for j in 0..n[1] {
                    let c0 = n[0] * (j + n[1] * k);
                    // the row's first faces on x and y (the cell at i has the faces at i and i + 1 on x, at i and
                    // i + n0 on y; on z, its own number and one layer on)
                    let (g0, g1) = (c0 + j + n[1] * k, c0 + n[0] * k);
                    for i in 0..n[0] {
                        let c = c0 + i;
                        // SAFETY: cell c is this layer's own
                        let put = |b: f64, d: f64| unsafe {
                            *bo.at().add(c) = b;
                            *dgo.at().add(c) = d;
                        };
                        if kind[c] != FLUID {
                            put(0.0, 1.0);
                            continue;
                        }
                        let s = (u[0][g0 + i] - u[0][g0 + i + 1]) + (u[1][g1 + i] - u[1][g1 + i + n[0]]) + (u[2][c] - u[2][c + per]);
                        let (t0, t1, t2) = (&tie[0], &tie[1], &tie[2]);
                        let t = (t0[g0 + i] as f64 + t0[g0 + i + 1] as f64) + (t1[g1 + i] as f64 + t1[g1 + i + n[0]] as f64) + (t2[c] as f64 + t2[c + per] as f64);
                        put(ra * s, if t > 0.0 { t } else { 1.0 });
                    }
                }
            });
        }
        let imb = {
            let b = &pc.b;
            par::sum(cells, &|s, e| b[s..e].iter().map(|v| v.abs()).sum())
        };
        // a sealed pocket has no level to its pressure: its corrections made to add up, and one cell pinned lightly
        if !pc.pins.is_empty() {
            let m = pc.pins.len();
            let (mut sum, mut cnt) = (vec![0.0; m], vec![0.0; m]);
            for c in 0..cells {
                let q = pc.pocket[c];
                if q != u32::MAX {
                    sum[q as usize] += pc.b[c];
                    cnt[q as usize] += 1.0;
                }
            }
            for c in 0..cells {
                let q = pc.pocket[c];
                if q != u32::MAX {
                    pc.b[c] -= sum[q as usize] / cnt[q as usize];
                }
            }
            for &c in &pc.pins {
                pc.diag[c as usize] *= 1.0 + 1e-3;
            }
        }
        self.imbalance = imb;
        // the multigrid: its levels summed again from these equations, or made again (its groups follow the ties)
        match pc.mg.as_mut() {
            Some(m) if !pc.stale && self.iterations < pc.built + pc.every => m.refill(&self.kind, &self.tie, &pc.diag),
            _ => {
                pc.mg = Some(pressure::GridMg::new(n, &self.kind, &self.held, &self.tie, &pc.diag));
                pc.built = self.iterations;
                pc.every = if pc.every == 0 { self.amg_every.max(1) } else { (2 * pc.every).min(8 * self.amg_every.max(1)) };
            }
        }
        let its = {
            let Pressure { mg, diag, b, x, cg, .. } = &mut pc;
            mg.as_mut().expect("made above").pcg(&self.kind, &self.tie, diag, b, x, self.p_tol, self.p_max, cg)
        };
        self.p_iterations += its;
        pc.stale = its >= self.p_max;
        // the corrections: each solved face's speed by its tie over ρh² times the difference across it (nothing on a
        // face not solved, whose tie is nothing; nothing at a cell not air)
        let x = &pc.x;
        let by = 1.0 / ra;
        for a in 0..3 {
            let fd = faces_on(n, a);
            let (tie, uo) = (&self.tie[a], Out(self.u[a].as_mut_ptr()));
            layers(fd[2], fd[0] * fd[1], &|kz| {
                for j in 0..fd[1] {
                    for i in 0..fd[0] {
                        let f = i + fd[0] * (j + fd[1] * kz);
                        let t = tie[f];
                        if t == 0.0 {
                            continue;
                        }
                        let up = i + n[0] * (j + n[1] * kz);
                        let lo = up - cs[a];
                        // SAFETY: face f is this layer's own
                        unsafe { *uo.at().add(f) += t as f64 * by * (x[lo] - x[up]) };
                    }
                }
            });
        }
        let relax = self.relax_p;
        let po = Out(self.p.as_mut_ptr());
        par::ranges(cells, par::BLOCK, &|s, e| {
            for c in s..e {
                // SAFETY: each block's cells are its own
                unsafe { *po.at().add(c) += relax * x[c] };
            }
        });
        self.pc = pc;
        imb
    }
}

/// Per face on axis a, whether it and its six neighbours along the three axes are all FREE.
fn simple_faces(n: [usize; 3], held: &[u8], a: usize) -> Vec<bool> {
    let d = faces_on(n, a);
    let st = [1, d[0], d[0] * d[1]];
    let mut out = vec![false; held.len()];
    for k in 0..d[2] {
        for j in 0..d[1] {
            for i in 0..d[0] {
                let x = [i, j, k];
                let f = i + d[0] * (j + d[1] * k);
                out[f] = held[f] == FREE && (0..3).all(|c| x[c] >= 1 && x[c] + 1 < d[c] && held[f - st[c]] == FREE && held[f + st[c]] == FREE);
            }
        }
    }
    out
}

/// How each face on axis a is found (FREE, ZERO, OPEN, SET), from the cells either side.
fn held_faces(n: [usize; 3], kind: &[u8], a: usize) -> Vec<u8> {
    let d = faces_on(n, a);
    let cs = [1, n[0], n[0] * n[1]];
    let mut out = vec![FREE; d[0] * d[1] * d[2]];
    for k in 0..d[2] {
        for j in 0..d[1] {
            for i in 0..d[0] {
                let x = [i, j, k];
                let f = i + d[0] * (j + d[1] * k);
                if x[a] == 0 || x[a] == n[a] {
                    out[f] = ZERO;
                    continue;
                }
                let up = i + n[0] * (j + n[1] * k);
                let (kl, ku) = (kind[up - cs[a]], kind[up]);
                out[f] = if kl == SOLID || ku == SOLID || kl == SLIP || ku == SLIP {
                    ZERO
                } else if kl == INLET || ku == INLET {
                    SET
                } else if kl == AMBIENT && ku == AMBIENT {
                    OPEN
                } else {
                    FREE
                };
            }
        }
    }
    out
}
