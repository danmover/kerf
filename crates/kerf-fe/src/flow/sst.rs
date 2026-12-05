//! k-ω SST turbulence (Menter, Kuntz and Langtry 2003) on the flow's cells. k and ω are carried with the air (upwind,
//! with the same TVD correction as the momentum) and spread by diffusion; k is made by the shear (at most ten times
//! what it loses) and lost at β*kω; ω is made in proportion to the strain and lost at βω², with the cross diffusion
//! that turns k-ω into k-ε away from walls; F1 and F2 blend the two from the distance to the nearest wall. In a cell
//! next to a wall, ω and the k made there come from the law of the wall (walls.rs), so the cell may sit anywhere from
//! the viscous sublayer to the log layer.

use super::*;

pub const A1: f64 = 0.31;
/// the inner (k-ω) set's and the outer (k-ε) set's constants
const ALPHA: [f64; 2] = [5.0 / 9.0, 0.44];
const BETA: [f64; 2] = [0.075, 0.0828];
const SIGMA_K: [f64; 2] = [0.85, 1.0];
const SIGMA_W: [f64; 2] = [0.5, 0.856];
/// the production limiter: k made at most C1 times β*kω
const C1: f64 = 10.0;
const K_MIN: f64 = 1e-14;
const W_MIN: f64 = 1e-8;
/// the most eddy viscosity, over the molecular
const NUT_MAX: f64 = 1e6;

/// The distance from each cell's centre to the nearest wall (a solid cell's face), m: Felzenszwalb and Huttenlocher's
/// squared distance transform to the solid cells' centres, half a cell taken off, at least half a cell (about 1e10
/// with no solid at all).
pub fn wall_distance(n: [usize; 3], kind: &[u8], h: f64) -> Vec<f64> {
    const FAR: f64 = 1e20;
    let cells = kind.len();
    let mut g: Vec<f64> = kind.iter().map(|&k| if k == SOLID { 0.0 } else { FAR }).collect();
    let m = n[0].max(n[1]).max(n[2]);
    let (mut f, mut d, mut v, mut z) = (vec![0.0; m], vec![0.0; m], vec![0usize; m], vec![0.0; m + 1]);
    let mut pass = |len: usize, count: usize, at: &dyn Fn(usize, usize) -> usize| {
        for line in 0..count {
            for q in 0..len {
                f[q] = g[at(line, q)];
            }
            edt1(&f[..len], &mut d, &mut v, &mut z);
            for q in 0..len {
                g[at(line, q)] = d[q];
            }
        }
    };
    let (nx, ny, nz) = (n[0], n[1], n[2]);
    pass(nx, ny * nz, &|line, q| q + nx * line);
    pass(ny, nx * nz, &|line, q| line % nx + nx * (q + ny * (line / nx)));
    pass(nz, nx * ny, &|line, q| line + nx * ny * q);
    (0..cells).map(|c| if kind[c] == SOLID { 0.0 } else { (g[c].sqrt() - 0.5).max(0.5) * h }).collect()
}

/// The squared distance transform along one line, f "far" as a large number.
fn edt1(f: &[f64], d: &mut [f64], v: &mut [usize], z: &mut [f64]) {
    let n = f.len();
    let mut k = 0usize;
    v[0] = 0;
    z[0] = f64::NEG_INFINITY;
    z[1] = f64::INFINITY;
    let sect = |q: usize, p: usize| (f[q] + (q * q) as f64 - (f[p] + (p * p) as f64)) / (2.0 * q as f64 - 2.0 * p as f64);
    for q in 1..n {
        let mut s = sect(q, v[k]);
        while s <= z[k] {
            k -= 1;
            s = sect(q, v[k]);
        }
        k += 1;
        v[k] = q;
        z[k] = s;
        z[k + 1] = f64::INFINITY;
    }
    k = 0;
    for q in 0..n {
        while z[k + 1] < q as f64 {
            k += 1;
        }
        let dq = q as f64 - v[k] as f64;
        d[q] = dq * dq + f[v[k]];
    }
}

/// What the turbulence step works out per cell before it solves k and ω.
#[derive(Default)]
pub(super) struct Cellwise {
    /// the strain rate squared, 2SᵢⱼSᵢⱼ (1/s²)
    pub(super) s2: Vec<f64>,
    f1: Vec<f64>,
    pub(super) f2: Vec<f64>,
    /// the cross diffusion 2σω₂/ω·∇k·∇ω (1/s²)
    cd: Vec<f64>,
    /// in a cell next to a wall: the k made there (m²/s³), and ω (1/s); nothing elsewhere
    pwall: Vec<f64>,
    wwall: Vec<f64>,
}

impl Flow {
    /// The eddy viscosity from k and ω: a1·k / max(a1·ω, S·F2) in the air, the inflow's or the surroundings' k/ω
    /// there, nothing in the solids.
    pub(super) fn update_nut(&mut self, s2: &[f64], f2: &[f64]) {
        let (kind, k, w, nu) = (&self.kind, &self.k, &self.w, self.nu);
        par::chunks(&mut self.nut, &|o, c| {
            for (q, v) in c.iter_mut().enumerate() {
                let i = o + q;
                *v = match kind[i] {
                    SOLID | SLIP => 0.0,
                    FLUID => (A1 * k[i] / (A1 * w[i]).max(s2[i].sqrt() * f2[i]).max(1e-300)).min(NUT_MAX * nu),
                    _ => (k[i] / w[i].max(W_MIN)).min(NUT_MAX * nu),
                };
            }
        });
    }

    /// Turbulence to start from: in the air and its inflows, k from an intensity (a share of `speed`, m/s) and ω from
    /// the eddy viscosity's ratio to the air's own; in the surroundings (what air drawn in from them brings) the same
    /// from their own intensity and ratio. Then the eddy viscosity from them.
    pub fn start_turbulence(&mut self, speed: f64, intensity: f64, ratio: f64, amb_intensity: f64, amb_ratio: f64) {
        let kw = |ti: f64, r: f64| {
            let k = (1.5 * (ti * speed).powi(2)).max(K_MIN);
            (k, (k / (r.max(1e-6) * self.nu)).max(W_MIN))
        };
        let (k, w) = kw(intensity, ratio);
        (self.k_amb, self.w_amb) = kw(amb_intensity, amb_ratio);
        for c in 0..self.kind.len() {
            (self.k[c], self.w[c]) = match self.kind[c] {
                FLUID | INLET => (k, w),
                _ => (self.k_amb, self.w_amb),
            };
        }
        self.init_nut();
    }

    /// The eddy viscosity from k and ω as they are (before the first turbulence step, or after setting k and ω).
    pub fn init_nut(&mut self) {
        let cells = self.kind.len();
        let s2 = vec![0.0; cells];
        let f2 = vec![1.0; cells];
        self.update_nut(&s2, &f2);
    }

    /// The inflow cells' eddy viscosity from their k and ω (as update_nut makes it).
    pub(super) fn inflow_nut(&mut self) {
        for c in 0..self.kind.len() {
            if self.kind[c] == INLET {
                self.nut[c] = (self.k[c] / self.w[c].max(W_MIN)).min(NUT_MAX * self.nu);
            }
        }
    }

    /// One update of k and ω (assembled, relaxed, a few sweeps each) and the eddy viscosity.
    pub(super) fn turbulence_step(&mut self) {
        let mut cw = std::mem::take(&mut self.cw);
        self.cellwise(&mut cw);
        self.transport(&cw);
        self.update_nut(&cw.s2, &cw.f2);
        self.cw = cw;
    }

    /// The strain, the blending, the cross diffusion and the wall cells' k made and ω, per air cell (cw kept from
    /// one step to the next: the cells that are not air keep the values it starts with).
    pub(super) fn cellwise(&self, cw: &mut Cellwise) {
        let n = self.n;
        let cells = self.kind.len();
        if cw.s2.len() != cells {
            *cw = Cellwise {
                s2: vec![0.0; cells],
                f1: vec![1.0; cells],
                f2: vec![1.0; cells],
                cd: vec![0.0; cells],
                pwall: vec![0.0; cells],
                wwall: vec![0.0; cells],
            };
        }
        let cs = [1, n[0], n[0] * n[1]];
        let (h, nu) = (self.h, self.nu);
        let fdn = [faces_on(n, 0), faces_on(n, 1), faces_on(n, 2)];
        let steps = [1, fdn[1][0], fdn[2][0] * fdn[2][1]];
        let (kind, u, k, w, wall) = (&self.kind, &self.u, &self.k, &self.w, &self.wall);
        let wall_area = &self.wall_area;
        // the steps between the faces on each axis along each axis, and the velocity along axis m at the centre of the
        // cell whose face below on that axis is f (worked out where wanted: kept for every cell, it was more memory to
        // write and read again than sums to do)
        let fst = fdn.map(|d| [1, d[0], d[0] * d[1]]);
        let centre = |m: usize, f: usize| 0.5 * (u[m][f] + u[m][f + steps[m]]);
        let outs = [Out(cw.s2.as_mut_ptr()), Out(cw.f1.as_mut_ptr()), Out(cw.f2.as_mut_ptr()), Out(cw.cd.as_mut_ptr()), Out(cw.pwall.as_mut_ptr()), Out(cw.wwall.as_mut_ptr())];
        layers(n[2], n[0] * n[1], &|kz| {
            for j in 0..n[1] {
                for i in 0..n[0] {
                    let c = i + n[0] * (j + n[1] * kz);
                    if kind[c] != FLUID {
                        continue;
                    }
                    let x = [i, j, kz];
                    // the cell's faces below on each axis, and its velocity
                    let fb = [0, 1, 2].map(|a| x[0] + fdn[a][0] * (x[1] + fdn[a][1] * x[2]));
                    let v = [centre(0, fb[0]), centre(1, fb[1]), centre(2, fb[2])];
                    // per wall beside the cell: the gradient over the speed along it (the law of the wall), and the
                    // k made and ω there
                    let mut wf = [[0.0f64; 2]; 3];
                    let (mut pw, mut aw) = (0.0, 0.0);
                    for b in 0..3 {
                        for (side, nb) in [(0usize, c - cs[b]), (1, c + cs[b])] {
                            if kind[nb] != SOLID {
                                continue;
                            }
                            let upar = ((0..3).filter(|&m| m != b).map(|m| v[m] * v[m]).sum::<f64>()).sqrt();
                            let y = 0.5 * h;
                            wf[b][side] = if upar > 1e-12 { walls::wall_gradient(upar, y, nu) / upar } else { 1.0 / y };
                            let fw = fb[b] + side * steps[b];
                            pw += wall_area[b][fw] * walls::wall_production(upar, y, nu);
                            aw += wall_area[b][fw];
                        }
                    }
                    // ω from k's velocity scale, β*^¼·√k, not the shear's: the same in equilibrium, but a cell beside
                    // a wall in a shear layer, or where the air meets a wall and turns, keeps the ω its own turbulence
                    // needs. At the distance (h/2)/A for the cell's wall area A (in faces), as the k made sums over
                    // its walls: a cell on a staircase standing for a slanted wall is nearer the true wall, and sees
                    // more of it, than a face's width, and with both ω and the k made for that it keeps k = u_τ²/√β*
                    // as on a flat wall (at h/2 for ω, a 45° wall's cells came out with k a quarter too high).
                    let ww = if aw > 0.0 { walls::omega_wall(0.09f64.powf(0.25) * k[c].max(K_MIN).sqrt(), 0.5 * h / aw, nu) } else { 0.0 };
                    // the velocity gradient: along its own axis from the faces, across from the neighbours (a wall by
                    // its law, a symmetry plane as a mirror, the surroundings and inflows left out)
                    let mut gr = [[0.0f64; 3]; 3];
                    for b in 0..3 {
                        gr[b][b] = (u[b][fb[b] + steps[b]] - u[b][fb[b]]) / h;
                    }
                    for b in 0..3 {
                        for m in 0..3 {
                            if m == b {
                                continue;
                            }
                            let (mut s, mut cnt) = (0.0, 0.0);
                            for (side, nb, sg) in [(0usize, c - cs[b], -1.0f64), (1, c + cs[b], 1.0)] {
                                match kind[nb] {
                                    FLUID => {
                                        let fm = if side == 1 { fb[m] + fst[m][b] } else { fb[m] - fst[m][b] };
                                        s += sg * (centre(m, fm) - v[m]) / h;
                                        cnt += 1.0;
                                    }
                                    SOLID => {
                                        s += -sg * v[m] * wf[b][side];
                                        cnt += 1.0;
                                    }
                                    SLIP => cnt += 1.0,
                                    _ => {}
                                }
                            }
                            // (gr[m][b] = ∂u_m/∂x_b)
                            gr[m][b] = if cnt > 0.0 { s / cnt } else { 0.0 };
                        }
                    }
                    let mut s2 = 0.0;
                    for a in 0..3 {
                        s2 += 2.0 * gr[a][a] * gr[a][a];
                        for b in a + 1..3 {
                            let t = gr[a][b] + gr[b][a];
                            s2 += t * t;
                        }
                    }
                    // ∇k·∇ω, from the air cells beside
                    let mut kw = 0.0;
                    for b in 0..3 {
                        let (lo, hi) = (c - cs[b], c + cs[b]);
                        let grad = |f: &[f64]| match (kind[lo] == FLUID, kind[hi] == FLUID) {
                            (true, true) => (f[hi] - f[lo]) / (2.0 * h),
                            (true, false) => (f[c] - f[lo]) / h,
                            (false, true) => (f[hi] - f[c]) / h,
                            _ => 0.0,
                        };
                        kw += grad(k) * grad(w);
                    }
                    let (kc, wc, y) = (k[c].max(K_MIN), w[c].max(W_MIN), wall[c]);
                    let cd = 2.0 * SIGMA_W[1] / wc * kw;
                    let cdp = cd.max(1e-10);
                    let a1 = (kc.sqrt() / (0.09 * wc * y)).max(500.0 * nu / (y * y * wc));
                    let arg1 = a1.min(4.0 * SIGMA_W[1] * kc / (cdp * y * y));
                    let arg2 = (2.0 * kc.sqrt() / (0.09 * wc * y)).max(500.0 * nu / (y * y * wc));
                    // SAFETY: cell c is this layer's own
                    unsafe {
                        *outs[0].at().add(c) = s2;
                        *outs[1].at().add(c) = arg1.powi(4).tanh();
                        *outs[2].at().add(c) = (arg2 * arg2).tanh();
                        *outs[3].at().add(c) = cd;
                        *outs[4].at().add(c) = pw;
                        *outs[5].at().add(c) = ww;
                    }
                }
            }
        });
    }

    /// Assemble k's and ω's equations over the air cells, relaxed, and sweep them: both in one pass over the cells (ω's
    /// equations take nothing from k's solve, so solved together they come out as solved one after the other, and the
    /// cells' flows, kinds and blending are read once for both).
    pub(super) fn transport(&mut self, cw: &Cellwise) {
        let mut cok = std::mem::take(&mut self.co);
        let mut cow = std::mem::take(&mut self.co_w);
        let n = self.n;
        let cells = self.kind.len();
        if cow.b.len() != cells {
            cow = Coefs { ap: vec![0.0; cells], a: std::array::from_fn(|_| vec![0.0; cells]), b: vec![0.0; cells] };
        }
        let cs = [1, n[0], n[0] * n[1]];
        let (h, nu) = (self.h, self.nu);
        let (area, vol) = (h * h, h * h * h);
        let fdn = [faces_on(n, 0), faces_on(n, 1), faces_on(n, 2)];
        let steps = [1, fdn[1][0], fdn[2][0] * fdn[2][1]];
        let (kind, u, held, nut, k, w) = (&self.kind, &self.u, &self.held, &self.nut, &self.k, &self.w);
        // (each of the two: k's first, then ω's)
        let phi: [&[f64]; 2] = [k, w];
        let sig = [SIGMA_K, SIGMA_W];
        let (by_relax, tvd) = (1.0 / self.relax_k, self.tvd_turbulence);
        let ah = area / h;
        let apo = [Out(cok.ap.as_mut_ptr()), Out(cow.ap.as_mut_ptr())];
        let bo = [Out(cok.b.as_mut_ptr()), Out(cow.b.as_mut_ptr())];
        let ao: [[Out<f32>; 6]; 2] = [std::array::from_fn(|s| Out(cok.a[s].as_mut_ptr())), std::array::from_fn(|s| Out(cow.a[s].as_mut_ptr()))];
        layers(n[2], n[0] * n[1], &|kz| {
            for j in 0..n[1] {
                for i in 0..n[0] {
                    let c = i + n[0] * (j + n[1] * kz);
                    // SAFETY: cell c is this layer's own
                    let put = |e: usize, ap: f64, c6: [f64; 6], b: f64| unsafe {
                        *apo[e].at().add(c) = ap;
                        for s in 0..6 {
                            *ao[e][s].at().add(c) = c6[s] as f32;
                        }
                        *bo[e].at().add(c) = b;
                    };
                    if kind[c] != FLUID {
                        put(0, 1.0, [0.0; 6], k[c]);
                        put(1, 1.0, [0.0; 6], w[c]);
                        continue;
                    }
                    let x = [i, j, kz];
                    let f1 = cw.f1[c];
                    let sg_c = sig.map(|sg| f1 * sg[0] + (1.0 - f1) * sg[1]);
                    let pc = [k[c], w[c]];
                    let mut c6 = [[0.0; 6]; 2];
                    let (mut ap, mut net, mut src) = ([0.0; 2], 0.0, [0.0; 2]);
                    for b in 0..3 {
                        let f0 = x[0] + fdn[b][0] * (x[1] + fdn[b][1] * x[2]);
                        for (side, sg) in [(0usize, -1.0f64), (1, 1.0)] {
                            // (the coefficient slots: +x, −x, +y, −y, +z, −z)
                            let slot = 2 * b + (1 - side);
                            let f = f0 + side * steps[b];
                            let nb = if side == 1 { c + cs[b] } else { c - cs[b] };
                            let fl = sg * u[b][f] * area;
                            match held[b][f] {
                                FREE => {
                                    net += fl;
                                    if kind[nb] == FLUID {
                                        let f1f = 0.5 * (f1 + cw.f1[nb]);
                                        for e in 0..2 {
                                            let sgf = f1f * sig[e][0] + (1.0 - f1f) * sig[e][1];
                                            let gam = nu + sgf * 0.5 * (nut[c] + nut[nb]);
                                            c6[e][slot] = gam * ah + (-fl).max(0.0);
                                            ap[e] += c6[e][slot];
                                        }
                                        if tvd {
                                            let far = |by: isize| -> Option<usize> {
                                                let y = x[b] as isize + by;
                                                if y < 0 || y >= n[b] as isize {
                                                    return None;
                                                }
                                                let q = (c as isize + by * cs[b] as isize) as usize;
                                                (kind[q] == FLUID).then_some(q)
                                            };
                                            let si = sg as isize;
                                            for e in 0..2 {
                                                let (ph, pc) = (phi[e], pc[e]);
                                                let inc = if fl > 0.0 {
                                                    far(-si).map_or(0.0, |q| limited(pc - ph[q], ph[nb] - pc))
                                                } else {
                                                    far(2 * si).map_or(0.0, |q| limited(ph[nb] - ph[q], pc - ph[nb]))
                                                };
                                                src[e] -= fl * inc;
                                            }
                                        }
                                    } else {
                                        // the surroundings: drawn in with theirs, or left into them
                                        for e in 0..2 {
                                            c6[e][slot] = (-fl).max(0.0);
                                            ap[e] += c6[e][slot];
                                        }
                                    }
                                }
                                SET => {
                                    // an inflow's plane, half a cell away, at its own
                                    net += fl;
                                    for e in 0..2 {
                                        let gam = nu + sg_c[e] * nut[c];
                                        c6[e][slot] = 2.0 * gam * ah + (-fl).max(0.0);
                                        ap[e] += c6[e][slot];
                                    }
                                }
                                _ => {}
                            }
                        }
                    }
                    for a in &mut ap {
                        *a += net.max(0.0);
                    }
                    let (kc, wc) = (k[c].max(K_MIN), w[c].max(W_MIN));
                    let s2 = cw.s2[c];
                    // k: (next to a wall, the law of the wall's, or the shear's where that is more: a cell beside a
                    // wall may sit in a shear layer)
                    let pk = (nut[c] * s2).min(C1 * 0.09 * kc * wc).max(cw.pwall[c]);
                    src[0] += pk * vol;
                    ap[0] += 0.09 * wc * vol;
                    // ω
                    let alpha = f1 * ALPHA[0] + (1.0 - f1) * ALPHA[1];
                    let beta = f1 * BETA[0] + (1.0 - f1) * BETA[1];
                    let s2w = s2.min(C1 * 0.09 * wc * (A1 * wc).max(cw.f2[c] * s2.sqrt()) / A1);
                    src[1] += (alpha * s2w + beta * wc * wc) * vol;
                    ap[1] += 2.0 * beta * wc * vol;
                    let cd = (1.0 - f1) * cw.cd[c];
                    if cd > 0.0 {
                        src[1] += cd * vol;
                    } else {
                        ap[1] += -cd / wc * vol;
                    }
                    for e in 0..2 {
                        if e == 1 && cw.wwall[c] > 0.0 {
                            // next to a wall: ω from the law of the wall
                            put(1, 1.0, [0.0; 6], cw.wwall[c]);
                            continue;
                        }
                        let apr = ap[e] * by_relax;
                        let mut src = src[e] + (apr - ap[e]) * pc[e];
                        // (what the coefficients' single precision rounds off: see Coefs)
                        for s in 0..6 {
                            let q = if s % 2 == 0 { c + cs[s / 2] } else { c - cs[s / 2] };
                            src += (c6[e][s] - c6[e][s] as f32 as f64) * phi[e][q];
                        }
                        put(e, 1.0 / apr, c6[e], src);
                    }
                }
            }
        });
        sweep_layers([&cok, &cow], n, cs, &self.kind, FLUID, [&mut self.k, &mut self.w], self.sweeps, &|e, v| v.max(if e == 0 { K_MIN } else { W_MIN }));
        self.co = cok;
        self.co_w = cow;
    }
}
