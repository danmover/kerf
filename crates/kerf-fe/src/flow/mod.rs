//! Steady incompressible flow on a box of equal cubes (step 5.9 of Kerf v2, the cooling flow's solve): SIMPLEC (Van
//! Doormaal and Raithby 1984) on a staggered grid, the velocities on the cell faces and the pressure at the centres.
//! Momentum carried with the flow goes upwind, with a TVD correction (van Leer's limiter) put in as a source: second
//! order where the flow is smooth, with no wiggles where it is not. Turbulence is k-ω SST (Menter 2003, sst.rs) with
//! the wall treatment that holds at any distance from a wall (walls.rs). The pressure correction is solved by
//! conjugate gradients with an additive correction multigrid (acm.rs).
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
#[inline]
pub fn limited(up: f64, down: f64) -> f64 {
    if up * down > 0.0 {
        up * down / (up + down)
    } else {
        0.0
    }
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

/// Gauss-Seidel sweeps of the equations of a grid of dimensions d (the faces of an axis, or the cells), solving those
/// whose `mask` is `want`: x = fin((b + each neighbour's a·x) · ap), the neighbours of coefficients 2k and 2k + 1 at
/// +st[k] and −st[k]. A sweep goes a z layer at a time in two turns, the even layers and then the odd, each layer in
/// order on a thread of its own: a layer's neighbours either side are of the other turn, so it sees them as that turn
/// left them whichever thread does it and when (the same answers on any number of threads), and each sweep reads the
/// equations once (sweeping by colours of a checkerboard reads them twice, and memory is what a sweep waits on).
fn sweep_layers(co: &Coefs, d: [usize; 3], st: [usize; 3], mask: &[u8], want: u8, x: &mut [f64], sweeps: usize, fin: &(dyn Fn(f64) -> f64 + Sync)) {
    let xo = Out(x.as_mut_ptr());
    let per = d[0] * d[1];
    let (b, ap) = (&co.b, &co.ap);
    // the neighbours along the row last: the one just before is the only one this sweep has only now moved, so the
    // others' terms are summed while it is still being worked out
    let row = (0..3).find(|&k| st[k] == 1).unwrap_or(2);
    let [k0, k1, k2] = match row {
        0 => [1, 2, 0],
        1 => [0, 2, 1],
        _ => [0, 1, 2],
    };
    let pair = |k: usize| (&co.a[2 * k], &co.a[2 * k + 1], st[k]);
    let ((a0, b0, s0), (a1, b1, s1), (a2, b2, s2)) = (pair(k0), pair(k1), pair(k2));
    for _ in 0..sweeps {
        for turn in 0..2 {
            layers((d[2] + 1 - turn) / 2, per, &|q| {
                let kz = 2 * q + turn;
                for f in kz * per..(kz + 1) * per {
                    if mask[f] == want {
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
                            *xo.at().add(f) = fin(s * ap[f]);
                        }
                    }
                }
            });
        }
    }
}

/// The momentum equations of one axis (or k's or ω's): per face (cell) one over its diagonal (relaxed), its six
/// neighbours' coefficients (+axis, −axis, then + and − along the next two axes), and its source. The neighbours'
/// are kept in single precision (a sweep waits on memory, not on sums), and what that rounds off, times the
/// neighbours' values as they stand, goes in the source: the values the iterations settle to solve the equations in
/// double precision (else a part in ten million off in every coefficient holds the air's imbalance at a few
/// millionths of its flow, short of where a settled flow stops).
#[derive(Default)]
struct Coefs {
    ap: Vec<f64>,
    a: [Vec<f32>; 6],
    b: Vec<f64>,
}

/// The pressure correction: its equations over the air cells (a row each, in cell order, its ties in column order:
/// −z, −y, −x, +x, +y, +z), their multigrid, and the sealed pockets of air.
#[derive(Default)]
struct Pressure {
    /// each cell's row (u32::MAX: not air), and each row's cell
    row: Vec<u32>,
    cell: Vec<u32>,
    a: acm::Rows,
    acm: Option<acm::Acm>,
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
    /// each row's sealed pocket (u32::MAX: open to the surroundings), and one row of each pocket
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
    /// SIMPLEC's velocity change per pressure difference across each face
    d: [Vec<f64>; 3],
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
    co: Coefs,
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
        let d = [0, 1, 2].map(|a| vec![0.0; held[a].len()]);
        let wall_area = [0, 1, 2].map(|a| vec![1.0; held[a].len()]);
        let wall = sst::wall_distance(n, &kind, h);
        let most = held.iter().map(|v| v.len()).max().unwrap_or(0);
        let co = Coefs { ap: vec![0.0; most], a: std::array::from_fn(|_| vec![0.0; most]), b: vec![0.0; most] };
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
            d,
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
            relax_k: 0.7,
            relax_push: 0.25,
            sweeps: 2,
            p_tol: 0.2,
            p_max: 60,
            amg_every: 10,
            iterations: 0,
            imbalance: 0.0,
            p_iterations: 0,
            co,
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
        self.edge_viscosity();
        for a in 0..3 {
            self.momentum(a);
        }
        let imb = self.correct();
        self.update_pushes();
        if self.turbulence == Turbulence::Sst {
            self.turbulence_step();
        }
        imb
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
        let mut da = std::mem::take(&mut self.d[a]);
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
        let apo = Out(co.ap.as_mut_ptr());
        let bo = Out(co.b.as_mut_ptr());
        let ao: [Out<f32>; 6] = std::array::from_fn(|s| Out(co.a[s].as_mut_ptr()));
        let dout = Out(da.as_mut_ptr());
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
        layers(fd[2], fd[0] * fd[1], &|kz| {
            for j in 0..fd[1] {
                for i in 0..fd[0] {
                    let f = i + fd[0] * (j + fd[1] * kz);
                    // SAFETY: face f is this layer's own
                    let put = |ap: f64, c6: [f64; 6], b: f64, d: f64| unsafe {
                        *apo.at().add(f) = ap;
                        for s in 0..6 {
                            *ao[s].at().add(f) = c6[s] as f32;
                        }
                        *bo.at().add(f) = b;
                        *dout.at().add(f) = d;
                    };
                    if held[f] != FREE {
                        put(1.0, [0.0; 6], ua[f], 0.0);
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
                        // all six neighbours free (most faces): the same sums as below, with nothing held
                        let fl = 0.5 * ra * (uf + ua[f + fs[a]]);
                        net += fl;
                        c6[0] = (nu + nut[up]) * rah + (-fl).max(0.0);
                        ap += c6[0];
                        free += c6[0];
                        if tvd {
                            let inc = if fl > 0.0 {
                                limited(uf - ua[f - fs[a]], ua[f + fs[a]] - uf)
                            } else if x[a] + 2 < fd[a] {
                                limited(ua[f + fs[a]] - ua[f + 2 * fs[a]], uf - ua[f + fs[a]])
                            } else {
                                0.0
                            };
                            src -= fl * inc;
                        }
                        let fl = 0.5 * ra * (uf + ua[f - fs[a]]);
                        net -= fl;
                        c6[1] = (nu + nut[lo]) * rah + fl.max(0.0);
                        ap += c6[1];
                        free += c6[1];
                        if tvd {
                            let inc = if fl < 0.0 {
                                limited(uf - ua[f + fs[a]], ua[f - fs[a]] - uf)
                            } else if x[a] >= 2 {
                                limited(ua[f - fs[a]] - ua[f - 2 * fs[a]], uf - ua[f - fs[a]])
                            } else {
                                0.0
                            };
                            src += fl * inc;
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
                                let g = f + fs[b];
                                let inc = if fl > 0.0 {
                                    if x[b] >= 1 {
                                        limited(uf - ua[f - fs[b]], ua[g] - uf)
                                    } else {
                                        0.0
                                    }
                                } else if x[b] + 2 < fd[b] {
                                    limited(ua[g] - ua[f + 2 * fs[b]], uf - ua[g])
                                } else {
                                    0.0
                                };
                                src -= fl * inc;
                            }
                            let fl = 0.5 * ra * (ub[bl] + ub[bu]);
                            net -= fl;
                            let cf = ev[up] * rah + fl.max(0.0);
                            c6[3 + 2 * ib] = cf;
                            ap += cf;
                            free += cf;
                            if tvd {
                                let g = f - fs[b];
                                let inc = if fl < 0.0 {
                                    if x[b] + 1 < fd[b] {
                                        limited(uf - ua[f + fs[b]], ua[g] - uf)
                                    } else {
                                        0.0
                                    }
                                } else if x[b] >= 2 {
                                    limited(ua[g] - ua[f - 2 * fs[b]], uf - ua[g])
                                } else {
                                    0.0
                                };
                                src += fl * inc;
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
                    src += (apr - ap) * uf;
                    // (what the coefficients' single precision rounds off: see Coefs)
                    for s in 0..6 {
                        let g = if s % 2 == 0 { f + st6[s / 2] } else { f - st6[s / 2] };
                        src += (c6[s] - c6[s] as f32 as f64) * ua[g];
                    }
                    put(1.0 / apr, c6, src, area / (apr - free).max(1e-30));
                }
            }
        });
        for ps in &self.pushes {
            let s = ps.rise / ps.depth * h * h * h;
            for &(ax, face, w) in &ps.faces {
                if ax as usize == a && held[face as usize] == FREE {
                    co.b[face as usize] += s * w;
                }
            }
        }
        sweep_layers(&co, fd, st6, held, FREE, &mut self.u[a], self.sweeps, &|v| v);
        self.co = co;
        self.d[a] = da;
    }

    /// The pressure correction's matrix pattern over the air cells, and the sealed pockets of air.
    fn pressure_pattern(&self) -> Pressure {
        let n = self.n;
        let cells = self.kind.len();
        let cs = [1, n[0], n[0] * n[1]];
        let mut row = vec![u32::MAX; cells];
        let mut cell = Vec::new();
        for c in 0..cells {
            if self.kind[c] == FLUID {
                row[c] = cell.len() as u32;
                cell.push(c as u32);
            }
        }
        let rows = cell.len();
        let mut ptr = vec![0u32; rows + 1];
        let mut col = Vec::with_capacity(rows * 6);
        for (r, &c) in cell.iter().enumerate() {
            let c = c as usize;
            let x = self.coords(c);
            for (b, sg) in [(2, -1), (1, -1), (0, -1), (0, 1), (1, 1), (2, 1)] {
                let f = self.face_below(b, x) + if sg > 0 { self.face_step(b) } else { 0 };
                let nb = if sg > 0 { c + cs[b] } else { c - cs[b] };
                if self.held[b][f] == FREE && self.kind[nb] == FLUID {
                    col.push(row[nb]);
                }
            }
            ptr[r + 1] = col.len() as u32;
        }
        let val = vec![0.0; col.len()];
        // the pockets: air joined through faces that are solved, open where it reaches the surroundings
        let mut pocket = vec![u32::MAX; rows];
        let mut pins = Vec::new();
        let mut seen = vec![false; rows];
        let mut stack = Vec::new();
        let mut members = Vec::new();
        for r0 in 0..rows {
            if seen[r0] {
                continue;
            }
            seen[r0] = true;
            stack.push(r0);
            members.clear();
            let mut open = false;
            while let Some(r) = stack.pop() {
                members.push(r);
                let c = cell[r] as usize;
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
                        } else if self.kind[nb] == FLUID && !seen[row[nb] as usize] {
                            seen[row[nb] as usize] = true;
                            stack.push(row[nb] as usize);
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
            row,
            cell,
            a: acm::Rows { n: rows, diag: vec![0.0; rows], ptr, col, val },
            acm: None,
            built: 0,
            every: 0,
            stale: false,
            b: vec![0.0; rows],
            x: vec![0.0; rows],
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
        let cs = [1, n[0], n[0] * n[1]];
        let ra = self.rho * self.h * self.h;
        let rows = pc.cell.len();
        if rows == 0 {
            self.pc = pc;
            return 0.0;
        }
        let steps = [self.face_step(0), self.face_step(1), self.face_step(2)];
        let fdn = [faces_on(n, 0), faces_on(n, 1), faces_on(n, 2)];
        {
            let (u, d, held, kind) = (&self.u, &self.d, &self.held, &self.kind);
            let (cell, ptr) = (&pc.cell, &pc.a.ptr);
            let (vo, dgo) = (Out(pc.a.val.as_mut_ptr()), Out(pc.a.diag.as_mut_ptr()));
            par::chunks(&mut pc.b, &|o, chunk| {
                for (q, bv) in chunk.iter_mut().enumerate() {
                    let r = o + q;
                    let c = cell[r] as usize;
                    let x = [c % n[0], (c / n[0]) % n[1], c / (n[0] * n[1])];
                    let mut kf = [0.0; 6];
                    let mut sum = 0.0;
                    let mut s = 0.0;
                    for b in 0..3 {
                        let f0 = x[0] + fdn[b][0] * (x[1] + fdn[b][1] * x[2]);
                        let f1 = f0 + steps[b];
                        s += u[b][f0] - u[b][f1];
                        if held[b][f0] == FREE {
                            kf[2 * b] = ra * d[b][f0];
                        }
                        if held[b][f1] == FREE {
                            kf[2 * b + 1] = ra * d[b][f1];
                        }
                        sum += kf[2 * b] + kf[2 * b + 1];
                    }
                    *bv = ra * s;
                    // SAFETY: row r's diagonal and ties are this row's own
                    unsafe {
                        *dgo.at().add(r) = if sum > 0.0 { sum } else { 1.0 };
                        let mut e = ptr[r] as usize;
                        for (b, side) in [(2usize, 0usize), (1, 0), (0, 0), (0, 1), (1, 1), (2, 1)] {
                            let f = x[0] + fdn[b][0] * (x[1] + fdn[b][1] * x[2]) + side * steps[b];
                            let nb = if side == 1 { c + cs[b] } else { c - cs[b] };
                            if held[b][f] == FREE && kind[nb] == FLUID {
                                *vo.at().add(e) = kf[2 * b + side];
                                e += 1;
                            }
                        }
                    }
                }
            });
        }
        let imb = {
            let b = &pc.b;
            par::sum(rows, &|s, e| b[s..e].iter().map(|v| v.abs()).sum())
        };
        // a sealed pocket has no level to its pressure: its corrections made to add up, and one cell pinned lightly
        if !pc.pins.is_empty() {
            let m = pc.pins.len();
            let (mut sum, mut cnt) = (vec![0.0; m], vec![0.0; m]);
            for r in 0..rows {
                let q = pc.pocket[r];
                if q != u32::MAX {
                    sum[q as usize] += pc.b[r];
                    cnt[q as usize] += 1.0;
                }
            }
            for r in 0..rows {
                let q = pc.pocket[r];
                if q != u32::MAX {
                    pc.b[r] -= sum[q as usize] / cnt[q as usize];
                }
            }
            for &r in &pc.pins {
                pc.a.diag[r as usize] *= 1.0 + 1e-3;
            }
        }
        self.imbalance = imb;
        // the multigrid: its levels summed again from these equations, or made again (its groups follow the ties)
        match pc.acm.as_mut() {
            Some(m) if !pc.stale && self.iterations < pc.built + pc.every => m.refill_swap(&mut pc.a),
            _ => {
                let at = pc.cell.iter().map(|&c| self.coords(c as usize).map(|v| v as u32)).collect();
                pc.acm = Some(acm::Acm::new(pc.a.clone(), at));
                pc.built = self.iterations;
                pc.every = if pc.every == 0 { self.amg_every.max(1) } else { (2 * pc.every).min(8 * self.amg_every.max(1)) };
            }
        }
        let its = {
            let Pressure { acm: m, b, x, cg, .. } = &mut pc;
            m.as_mut().expect("made above").pcg(b, x, self.p_tol, self.p_max, cg)
        };
        self.p_iterations += its;
        pc.stale = its >= self.p_max;
        // the corrections
        let (row, x) = (&pc.row, &pc.x);
        let kind = &self.kind;
        let pv = |c: usize| if kind[c] == FLUID { x[row[c] as usize] } else { 0.0 };
        for a in 0..3 {
            let fd = fdn[a];
            let (held, d) = (&self.held[a], &self.d[a]);
            let uo = Out(self.u[a].as_mut_ptr());
            layers(fd[2], fd[0] * fd[1], &|kz| {
                for j in 0..fd[1] {
                    for i in 0..fd[0] {
                        let f = i + fd[0] * (j + fd[1] * kz);
                        if held[f] != FREE {
                            continue;
                        }
                        let up = i + n[0] * (j + n[1] * kz);
                        let lo = up - cs[a];
                        // SAFETY: face f is this layer's own
                        unsafe { *uo.at().add(f) += d[f] * (pv(lo) - pv(up)) };
                    }
                }
            });
        }
        let relax = self.relax_p;
        let (cell, x, po) = (&pc.cell, &pc.x, Out(self.p.as_mut_ptr()));
        par::ranges(rows, par::BLOCK, &|s, e| {
            for r in s..e {
                // SAFETY: each row's cell is its own
                unsafe { *po.at().add(cell[r] as usize) += relax * x[r] };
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
