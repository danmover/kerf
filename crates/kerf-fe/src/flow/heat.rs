//! The temperatures: steady heat through the parts and the air together (conjugate heat transfer) on the flow's cells.
//! Solids conduct, each cell at its own conductivity, joined in series half a cell each side. The air conducts, more
//! where it is turbulent (ρcp·ν_t/Pr_t), and carries heat with it (upwind with the TVD correction). Where air meets a
//! wall, the film from Kader's law of the wall at k's velocity scale (β*^¼·√k, which holds where the air turns or
//! meets the wall head on) is in series with half a cell of the solid, over the wall's true area. Heat is made in cells
//! (W each). The surroundings, and the air drawn in from them, are at the ambient temperature; an inflow is at its own;
//! a symmetry plane passes no heat; a solid's face to the surroundings loses heat through an outside film. Solid faces
//! that see the surroundings radiate to them (each cell's emissivity times the area it sees them by, linearised about
//! the temperatures as they are, so a few solves in turn settle it). Solved by BiCGSTAB with additive correction
//! multigrid.

use super::acm::{bicgstab, Acm, Bicg, Rows};
use super::*;

pub struct Heat {
    /// the air's specific heat (J/(kg·K)) and conductivity (W/(m·K)); the turbulent Prandtl number
    pub cp: f64,
    pub k_air: f64,
    pub prt: f64,
    /// each cell's conductivity (W/(m·K): a solid's), and the heat made in it (W)
    pub kc: Vec<f64>,
    pub q: Vec<f64>,
    /// the film on a solid's face to the surroundings, W/(m²·K)
    pub outside: f64,
    /// per cell, the area (m²) a solid radiates to the surroundings by: its emissivity times the share of them each of
    /// its faces sees, times the face's area (empty: none radiates)
    pub rad: Vec<f64>,
    /// the last solve's iterations and residual (of its first)
    pub iterations: usize,
    pub residual: f64,
    /// the equations' pattern and multigrid, made at the first solve and kept (the cells' kinds do not change)
    sys: Option<System>,
}

/// The temperatures' equations over the air and solid cells: each row's cell (and the cells' rows), the cells'
/// places for the multigrid's blocks, the equations themselves, and the multigrid with how many solves it has served.
struct System {
    row: Vec<u32>,
    cell: Vec<u32>,
    at: Vec<[u32; 3]>,
    a: Rows,
    b: Vec<f64>,
    acm: Option<Acm>,
    served: usize,
    x: Vec<f64>,
    work: Bicg,
}

/// solves a multigrid is kept for before it is made again (its groups follow the strong ties, which move as the flow
/// does); it is made again at once after a solve that ran to its most iterations
const REMAKE: usize = 8;

impl Heat {
    /// Air (or another fluid) of specific heat cp and conductivity k_air, every solid at conductivity `solid`, no heat
    /// made, for a flow of `cells` cells.
    pub fn new(cells: usize, cp: f64, k_air: f64, solid: f64) -> Heat {
        Heat { cp, k_air, prt: walls::PR_T, kc: vec![solid; cells], q: vec![0.0; cells], outside: 10.0, rad: Vec::new(), iterations: 0, residual: 0.0, sys: None }
    }
}

/// Stefan-Boltzmann, W/(m²·K⁴)
const SIGMA: f64 = 5.670374e-8;

/// Where the heat goes (W): made in the parts, carried off by the air (and the outside films) into the surroundings,
/// radiated to them.
#[derive(Clone, Copy, Debug, Default)]
pub struct Balance {
    pub made: f64,
    pub air: f64,
    pub radiated: f64,
}

impl Flow {
    /// The film coefficient (W/(m²·K)) between the air cell c and a wall half a cell away.
    pub fn film(&self, heat: &Heat, c: usize) -> f64 {
        let y = 0.5 * self.h;
        let pr = self.rho * heat.cp * self.nu / heat.k_air;
        if self.turbulence == Turbulence::Laminar {
            return heat.k_air / y;
        }
        let us = 0.09f64.powf(0.25) * self.k[c].max(0.0).sqrt();
        let yp = y * us / self.nu;
        let tp = walls::t_plus(yp, pr);
        if !(tp > 1e-9) {
            return heat.k_air / y;
        }
        (self.rho * heat.cp * us / tp).max(heat.k_air / y)
    }

    /// The conductance (W/K) through the face f on axis b between air cell `air` and solid cell `solid`: the film in
    /// series with half a cell of the solid, over the wall's true area.
    pub(super) fn wall_conductance(&self, heat: &Heat, air: usize, solid: usize, b: usize, f: usize) -> f64 {
        let area = self.h * self.h * self.wall_area[b][f];
        let ks = heat.kc[solid].max(1e-12);
        area / (1.0 / self.film(heat, air) + 0.5 * self.h / ks)
    }

    /// The temperatures' unknowns (air and solid cells, in order) and their equations' pattern: a tie to each
    /// neighbour that is one.
    fn heat_system(&self) -> System {
        let n = self.n;
        let cells = self.kind.len();
        let cs = [1, n[0], n[0] * n[1]];
        let mut row = vec![u32::MAX; cells];
        let mut cell = Vec::new();
        let mut at = Vec::new();
        for c in 0..cells {
            if self.kind[c] == FLUID || self.kind[c] == SOLID {
                row[c] = cell.len() as u32;
                cell.push(c as u32);
                let x = self.coords(c);
                at.push([x[0] as u32, x[1] as u32, x[2] as u32]);
            }
        }
        let m = cell.len();
        let mut ptr = vec![0u32; m + 1];
        let mut col = Vec::with_capacity(6 * m);
        for (r, &c) in cell.iter().enumerate() {
            let c = c as usize;
            let x = self.coords(c);
            for bx in 0..3 {
                for side in 0..2 {
                    if (side == 0 && x[bx] == 0) || (side == 1 && x[bx] + 1 == n[bx]) {
                        continue;
                    }
                    let nb = if side == 1 { c + cs[bx] } else { c - cs[bx] };
                    if row[nb] != u32::MAX {
                        col.push(row[nb]);
                    }
                }
            }
            ptr[r + 1] = col.len() as u32;
        }
        let e = col.len();
        System { row, cell, at, a: Rows { n: m, diag: vec![0.0; m], ptr, col, val: vec![0.0; e] }, b: vec![0.0; m], acm: None, served: 0, x: Vec::new(), work: Bicg::default() }
    }

    /// Solve the temperatures for the flow as it is (to `tol` of the first residual, at most `max` iterations), into
    /// t. The surroundings' cells are put at the ambient temperature first; an inflow's cells keep theirs.
    pub fn solve_heat(&mut self, heat: &mut Heat, tol: f64, max: usize) {
        let t0 = self.clock();
        self.heat_on(heat, tol, max);
        let t1 = self.clock();
        if let Some(s) = self.stage_secs.as_mut() {
            s[3] += t1 - t0;
        }
    }

    fn heat_on(&mut self, heat: &mut Heat, tol: f64, max: usize) {
        let n = self.n;
        let cs = [1, n[0], n[0] * n[1]];
        let h = self.h;
        let area = h * h;
        let rc = self.rho * heat.cp;
        let fdn = [faces_on(n, 0), faces_on(n, 1), faces_on(n, 2)];
        let steps = [1, fdn[1][0], fdn[2][0] * fdn[2][1]];
        {
            let (kind, ambient) = (&self.kind, self.ambient);
            par::chunks(&mut self.t, &|o, ch| {
                for (q, t) in ch.iter_mut().enumerate() {
                    if kind[o + q] == AMBIENT {
                        *t = ambient;
                    }
                }
            });
        }
        let mut sys = heat.sys.take().unwrap_or_else(|| self.heat_system());
        let m = sys.cell.len();
        if m == 0 {
            heat.sys = Some(sys);
            return;
        }
        // each row's equation, on the threads: its ties in the pattern's order, the rest into its source
        {
            let (t, row, cell) = (&self.t, &sys.row, &sys.cell);
            let (ptr, vo, bo) = (&sys.a.ptr, Out(sys.a.val.as_mut_ptr()), Out(sys.b.as_mut_ptr()));
            let heat = &*heat;
            par::chunks(&mut sys.a.diag, &|o, ch| {
                for (q, dv) in ch.iter_mut().enumerate() {
                    let r = o + q;
                    let c = cell[r] as usize;
                    let x = [c % n[0], (c / n[0]) % n[1], c / (n[0] * n[1])];
                    let air = self.kind[c] == FLUID;
                    let (mut ap, mut net, mut src) = (0.0, 0.0, heat.q[c]);
                    let mut e = ptr[r] as usize;
                    for bx in 0..3 {
                        let f0 = x[0] + fdn[bx][0] * (x[1] + fdn[bx][1] * x[2]);
                        for (side, sg) in [(0usize, -1.0f64), (1, 1.0)] {
                            if (side == 0 && x[bx] == 0) || (side == 1 && x[bx] + 1 == n[bx]) {
                                continue;
                            }
                            let f = f0 + side * steps[bx];
                            let nb = if side == 1 { c + cs[bx] } else { c - cs[bx] };
                            let kn = self.kind[nb];
                            // the tie to the neighbour (W/K), and whether it is an unknown or a set temperature
                            let mut tie = 0.0;
                            if air {
                                let fl = rc * sg * self.u[bx][f] * area;
                                match kn {
                                    FLUID => {
                                        net += fl;
                                        let kt = heat.k_air + rc * 0.5 * (self.nut[c] + self.nut[nb]) / heat.prt;
                                        tie = kt * area / h + (-fl).max(0.0);
                                        if self.tvd {
                                            let far = |by: isize| -> Option<usize> {
                                                let y = x[bx] as isize + by;
                                                if y < 0 || y >= n[bx] as isize {
                                                    return None;
                                                }
                                                let q = (c as isize + by * cs[bx] as isize) as usize;
                                                (self.kind[q] == FLUID).then_some(q)
                                            };
                                            let si = sg as isize;
                                            let inc = if fl > 0.0 {
                                                far(-si).map_or(0.0, |q| limited(t[c] - t[q], t[nb] - t[c]))
                                            } else {
                                                far(2 * si).map_or(0.0, |q| limited(t[nb] - t[q], t[c] - t[nb]))
                                            };
                                            src -= fl * inc;
                                        }
                                    }
                                    SOLID => tie = self.wall_conductance(heat, c, nb, bx, f),
                                    AMBIENT => {
                                        net += fl;
                                        tie = (heat.k_air + rc * self.nut[c] / heat.prt) * area / h + (-fl).max(0.0);
                                    }
                                    INLET => {
                                        net += fl;
                                        let kt = heat.k_air + rc * self.nut[c] / heat.prt;
                                        tie = 2.0 * kt * area / h + (-fl).max(0.0);
                                    }
                                    _ => {}
                                }
                            } else {
                                let kc = heat.kc[c].max(1e-12);
                                tie = match kn {
                                    SOLID => area / (0.5 * h / kc + 0.5 * h / heat.kc[nb].max(1e-12)),
                                    FLUID => self.wall_conductance(heat, nb, c, bx, f),
                                    AMBIENT => area / (1.0 / heat.outside.max(1e-12) + 0.5 * h / kc),
                                    _ => 0.0,
                                };
                            }
                            ap += tie;
                            if row[nb] != u32::MAX {
                                // SAFETY: row r's entries are this row's own
                                unsafe { *vo.at().add(e) = tie };
                                e += 1;
                            } else {
                                src += tie * t[nb];
                            }
                        }
                    }
                    if air {
                        ap += net.max(0.0);
                    } else if heat.rad.get(c).is_some_and(|&r| r > 0.0) {
                        // radiated σA(T⁴ − Ta⁴) on its tangent at the temperature as it is (Newton's: the next round
                        // starts much nearer than on the chord through the surroundings' temperature)
                        let (tk, ta) = (t[c] + 273.15, self.ambient + 273.15);
                        let sa = SIGMA * heat.rad[c];
                        let slope = 4.0 * sa * tk * tk * tk;
                        ap += slope;
                        src += slope * t[c] - sa * (tk.powi(4) - ta.powi(4));
                    }
                    *dv = if ap > 0.0 { ap } else { 1.0 };
                    // SAFETY: as above
                    unsafe { *bo.at().add(r) = src };
                }
            });
        }
        match sys.acm.as_mut() {
            Some(acm) if sys.served < REMAKE => acm.refill(&sys.a),
            _ => {
                sys.acm = Some(Acm::new(sys.a.clone(), sys.at.clone()));
                sys.served = 0;
            }
        }
        let mut x = std::mem::take(&mut sys.x);
        x.resize(m, 0.0);
        {
            let (t, cell) = (&self.t, &sys.cell);
            par::chunks(&mut x, &|o, c| {
                for (q, v) in c.iter_mut().enumerate() {
                    *v = t[cell[o + q] as usize];
                }
            });
        }
        let (its, res) = bicgstab(&sys.a, sys.acm.as_mut().expect("made above"), &sys.b, &mut x, tol, max, &mut sys.work);
        sys.served = if its >= max { REMAKE } else { sys.served + 1 };
        heat.iterations = its;
        heat.residual = res;
        {
            let (cell, x, to) = (&sys.cell, &x, Out(self.t.as_mut_ptr()));
            par::ranges(m, par::BLOCK, &|s, e| {
                for r in s..e {
                    // SAFETY: each row's cell is its own
                    unsafe { *to.at().add(cell[r] as usize) = x[r] };
                }
            });
        }
        sys.x = x;
        heat.sys = Some(sys);
    }
    /// Where the heat goes for the temperatures as they are: made, carried off through the cells beside the
    /// surroundings (the air leaving, the air's conduction, a solid's outside film) and radiated.
    pub fn heat_balance(&self, heat: &Heat) -> Balance {
        let n = self.n;
        let cs = [1, n[0], n[0] * n[1]];
        let (h, area) = (self.h, self.h * self.h);
        let rc = self.rho * heat.cp;
        let fdn = [faces_on(n, 0), faces_on(n, 1), faces_on(n, 2)];
        let steps = [1, fdn[1][0], fdn[2][0] * fdn[2][1]];
        let ta = self.ambient;
        let mut out = Balance::default();
        for c in 0..self.kind.len() {
            out.made += heat.q[c];
            let kc = self.kind[c];
            if kc != FLUID && kc != SOLID {
                continue;
            }
            if kc == SOLID && heat.rad.get(c).is_some_and(|&r| r > 0.0) {
                let (tk, tak) = (self.t[c] + 273.15, ta + 273.15);
                out.radiated += SIGMA * heat.rad[c] * (tk.powi(4) - tak.powi(4));
            }
            let x = self.coords(c);
            for b in 0..3 {
                if x[b] == 0 || x[b] + 1 == n[b] {
                    continue;
                }
                let f0 = x[0] + fdn[b][0] * (x[1] + fdn[b][1] * x[2]);
                for (side, sg) in [(0usize, -1.0f64), (1, 1.0)] {
                    let nb = if side == 1 { c + cs[b] } else { c - cs[b] };
                    if self.kind[nb] != AMBIENT {
                        continue;
                    }
                    let dt = self.t[c] - ta;
                    out.air += if kc == SOLID {
                        area / (1.0 / heat.outside.max(1e-12) + 0.5 * h / heat.kc[c].max(1e-12)) * dt
                    } else {
                        // what leaves carries this cell's temperature; what comes in is at the ambient
                        let fl = rc * sg * self.u[b][f0 + side * steps[b]] * area;
                        (heat.k_air + rc * self.nut[c] / heat.prt) * area / h * dt + fl.max(0.0) * dt
                    };
                }
            }
        }
        out
    }
}
