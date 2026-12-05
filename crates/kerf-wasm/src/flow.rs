//! The cooling flow's core (kerf_fe::flow) for today's app: a grid of cells kept under a handle, with its fans and set
//! flows and its walls' true areas given once, its flow run a few iterations at a time (so the worker can report
//! progress and stop between them), the heat solved on it, and its fields read back.

use std::cell::RefCell;

use kerf_fe::flow::heat::Heat;
use kerf_fe::flow::{Flow, Push, Turbulence};

struct Model {
    flow: Flow,
    heat: Option<Heat>,
}

thread_local! {
    static FLOWS: RefCell<Vec<Option<Model>>> = const { RefCell::new(Vec::new()) };
}

fn with_flow<T>(handle: u32, f: impl FnOnce(&mut Model) -> T) -> Option<T> {
    FLOWS.with(|all| all.borrow_mut().get_mut(handle as usize).and_then(|m| m.as_mut()).map(f))
}

/// A flow at rest. `head` holds 13 numbers: the cells along x, y and z, their size (m), the fluid's density (kg/m³)
/// and kinematic viscosity (m²/s), its turbulence (0 none, 1 k-ω SST), whether gravity pulls (1) or not (0), gravity
/// (3 numbers, m/s²), the fluid's expansion (1/K) and the ambient temperature (°C). `kind` is one number a cell
/// (kerf_fe::flow's kinds). Returns a handle, or -1 where the kinds do not fit the grid (air on its edge).
///
/// # Safety
/// `head` has 13 numbers and `kind` one a cell.
#[no_mangle]
pub unsafe extern "C" fn flow_new(head: *const f64, kind: *const u8) -> i32 {
    let h = std::slice::from_raw_parts(head, 13);
    let n = [h[0] as usize, h[1] as usize, h[2] as usize];
    let kind = std::slice::from_raw_parts(kind, n[0] * n[1] * n[2]).to_vec();
    let turbulence = if h[6] != 0.0 { Turbulence::Sst } else { Turbulence::Laminar };
    match Flow::new(n, h[3], kind, h[4], h[5], turbulence) {
        Ok(mut f) => {
            if h[7] != 0.0 {
                f.gravity = Some([h[8], h[9], h[10]]);
            }
            f.beta = h[11];
            f.ambient = h[12];
            f.t.fill(h[12]);
            keep(Model { flow: f, heat: None })
        }
        Err(_) => -1,
    }
}

/// Keeps a model in the first free slot; its handle.
fn keep(m: Model) -> i32 {
    FLOWS.with(|all| {
        let mut all = all.borrow_mut();
        match all.iter().position(|slot| slot.is_none()) {
            Some(i) => {
                all[i] = Some(m);
                i as i32
            }
            None => {
                all.push(Some(m));
                all.len() as i32 - 1
            }
        }
    })
}

/// The walls' true areas: `n` faces between air and a solid whose wall is slanted or curved, each its axis, its face
/// (on that axis) and its share of the face's area (Flow::wall_area). Returns how many were taken (faces out of range
/// are left out).
///
/// # Safety
/// `axes`, `faces` and `shares` have `n` numbers each.
#[no_mangle]
pub unsafe extern "C" fn flow_wall_areas(handle: u32, n: usize, axes: *const u8, faces: *const u32, shares: *const f64) -> u32 {
    let (a, f, s) = (std::slice::from_raw_parts(axes, n), std::slice::from_raw_parts(faces, n), std::slice::from_raw_parts(shares, n));
    with_flow(handle, |m| {
        let mut taken = 0;
        for i in 0..n {
            if let Some(w) = m.flow.wall_area.get_mut(a[i] as usize).and_then(|v| v.get_mut(f[i] as usize)) {
                *w = s[i];
                taken += 1;
            }
        }
        taken
    })
    .unwrap_or(0)
}

/// A fan or a set flow pushing the air. `head` holds 6 numbers: how many faces it pushes on, its depth along the push
/// (m), its cross-section (m²), the rise it starts at (Pa), its set flow (m³/s; NaN for a fan on its curve) and how
/// many points its curve has. Then per face its axis, its face and its weight (Push::faces), and the curve's points (2
/// numbers each: flow m³/s, rise Pa). Returns the push's index, or -1 for no such flow.
///
/// # Safety
/// Each pointer is to as many numbers as `head` says (`curve` may be null for none).
#[no_mangle]
pub unsafe extern "C" fn flow_push(handle: u32, head: *const f64, axes: *const u8, faces: *const u32, weights: *const f64, curve: *const f64) -> i32 {
    let h = std::slice::from_raw_parts(head, 6);
    let (nf, nc) = (h[0] as usize, h[5] as usize);
    let (a, f, w) = (std::slice::from_raw_parts(axes, nf), std::slice::from_raw_parts(faces, nf), std::slice::from_raw_parts(weights, nf));
    let curve: Vec<[f64; 2]> = if nc > 0 && !curve.is_null() { std::slice::from_raw_parts(curve, 2 * nc).chunks(2).map(|p| [p[0], p[1]]).collect() } else { Vec::new() };
    let push = Push {
        faces: (0..nf).map(|i| (a[i], f[i], w[i])).collect(),
        depth: h[1],
        area: h[2],
        rise: h[3],
        flow: 0.0,
        curve,
        target: if h[4].is_nan() { None } else { Some(h[4]) },
    };
    with_flow(handle, |m| {
        m.flow.pushes.push(push);
        m.flow.pushes.len() as i32 - 1
    })
    .unwrap_or(-1)
}

/// The turbulence to start from (Flow::start_turbulence): a speed (m/s), the air's intensity and eddy viscosity ratio,
/// and the surroundings'. Returns 1, or 0 for no such flow.
#[no_mangle]
pub extern "C" fn flow_start(handle: u32, speed: f64, intensity: f64, ratio: f64, amb_intensity: f64, amb_ratio: f64) -> u32 {
    with_flow(handle, |m| m.flow.start_turbulence(speed, intensity, ratio, amb_intensity, amb_ratio)).is_some() as u32
}

/// How many outer iterations go between updates of the turbulence (Flow::turbulence_every, at least 1). Returns 1, or
/// 0 for no such flow.
#[no_mangle]
pub extern "C" fn flow_turbulence_every(handle: u32, n: u32) -> u32 {
    with_flow(handle, |m| m.flow.turbulence_every = n.max(1) as usize).is_some() as u32
}

/// A fully developed inflow for a straight duct whose air comes in through inflow cells along axis `axis`
/// (Flow::recycle_inflow): each inflow face's speed and cell's turbulence copied from `by` cells downstream, the flow in
/// kept as it was. Returns 1, or 0 for no such flow.
#[no_mangle]
pub extern "C" fn flow_recycle(handle: u32, axis: u32, by: u32) -> u32 {
    with_flow(handle, |m| m.flow.recycle_inflow((axis as usize).min(2), by as usize)).is_some() as u32
}

/// The same for the inflow cells' temperatures (Flow::recycle_temperature), the air coming in at a bulk temperature
/// of `bulk` (°C). Returns 1, or 0 for no such flow.
#[no_mangle]
pub extern "C" fn flow_recycle_heat(handle: u32, axis: u32, by: u32, bulk: f64) -> u32 {
    with_flow(handle, |m| m.flow.recycle_temperature((axis as usize).min(2), by as usize, bulk)).is_some() as u32
}

/// Runs `n` iterations. `out` gets the last one's mass imbalance (kg/s), the iterations so far, the pressure solves'
/// iterations so far, the largest speed (m/s), then each push's flow (m³/s) and rise (Pa). Returns how many numbers
/// it wrote, or 0 for no such flow; a non-finite imbalance stops the run where it is.
///
/// # Safety
/// `out` has room for 4 numbers and 2 a push.
#[no_mangle]
pub unsafe extern "C" fn flow_iterate(handle: u32, n: u32, out: *mut f64) -> u32 {
    with_flow(handle, |m| {
        let f = &mut m.flow;
        let mut imb = f.imbalance;
        for _ in 0..n {
            imb = f.iterate();
            if !imb.is_finite() {
                break;
            }
        }
        let o = std::slice::from_raw_parts_mut(out, 4 + 2 * f.pushes.len());
        o[0] = imb;
        o[1] = f.iterations as f64;
        o[2] = f.p_iterations as f64;
        o[3] = f.max_speed();
        for (i, p) in f.pushes.iter().enumerate() {
            o[4 + 2 * i] = p.flow;
            o[5 + 2 * i] = p.rise;
        }
        o.len() as u32
    })
    .unwrap_or(0)
}

/// Times the flow's stages (Flow::stage_secs) from now on, from nothing (`on` 1), or no longer (0), or leaves them as
/// they are (2); `out` (when not null) gets the seconds so far: the momentum, the pressure correction, the turbulence
/// and the heat; then the thread pool's counts (pool::counts: jobs, its threads stopping waiting awake, sleeps).
/// Returns 1 where there is a clock to time them by, or 0 (no such flow, or no clock).
///
/// # Safety
/// `out` is null or has room for 7 numbers.
#[no_mangle]
pub unsafe extern "C" fn flow_stage_times(handle: u32, on: u32, out: *mut f64) -> u32 {
    with_flow(handle, |m| {
        let f = &mut m.flow;
        match on {
            0 => f.stage_secs = None,
            1 => f.stage_secs = Some([0.0; 4]),
            _ => {}
        }
        if !out.is_null() {
            let o = std::slice::from_raw_parts_mut(out, 7);
            o[..4].copy_from_slice(&f.stage_secs.unwrap_or_default());
            for (v, c) in o[4..].iter_mut().zip(kerf_fe::pool::counts()) {
                *v = c as f64;
            }
        }
        kerf_fe::pool::seconds().is_some() as u32
    })
    .unwrap_or(0)
}

/// A field: 0, 1, 2 the face velocities on that axis (m/s), 3 the pressure (Pa), 4 the eddy viscosity (m²/s), 5 the
/// temperature (°C), 6 k (m²/s²), 7 ω (1/s); one number a face or a cell.
fn field(f: &mut Flow, what: u32) -> Option<&mut Vec<f64>> {
    Some(match what {
        0..=2 => &mut f.u[what as usize],
        3 => &mut f.p,
        4 => &mut f.nut,
        5 => &mut f.t,
        6 => &mut f.k,
        7 => &mut f.w,
        _ => return None,
    })
}

/// How many numbers a field has (flow_get), or 0 for no such flow or field.
#[no_mangle]
pub extern "C" fn flow_len(handle: u32, what: u32) -> u32 {
    with_flow(handle, |m| field(&mut m.flow, what).map_or(0, |v| v.len() as u32)).unwrap_or(0)
}

/// Copies a field (see `field`) out. Returns how many numbers, or 0 for no such flow or field.
///
/// # Safety
/// `out` has room for flow_len's numbers.
#[no_mangle]
pub unsafe extern "C" fn flow_get(handle: u32, what: u32, out: *mut f64) -> u32 {
    with_flow(handle, |m| {
        field(&mut m.flow, what).map_or(0, |v| {
            std::slice::from_raw_parts_mut(out, v.len()).copy_from_slice(v);
            v.len() as u32
        })
    })
    .unwrap_or(0)
}

/// Copies a field (see `field`) in: an inflow's speeds and turbulence, temperatures to rise by. Setting k or ω sets
/// the eddy viscosity from them. Returns how many numbers, or 0 for no such flow or field.
///
/// # Safety
/// `from` has flow_len's numbers.
#[no_mangle]
pub unsafe extern "C" fn flow_put(handle: u32, what: u32, from: *const f64) -> u32 {
    with_flow(handle, |m| {
        let len = field(&mut m.flow, what).map_or(0, |v| {
            let len = v.len();
            v.copy_from_slice(std::slice::from_raw_parts(from, len));
            len as u32
        });
        if len > 0 && (what == 6 || what == 7) {
            m.flow.init_nut();
        }
        len
    })
    .unwrap_or(0)
}

/// The heat on the flow: `head` holds 3 numbers, the fluid's specific heat (J/(kg·K)) and conductivity (W/(m·K)) and
/// the film on a solid's face to the surroundings (W/(m²·K)); per cell a solid's conductivity (W/(m·K)), the heat made
/// in it (W) and the area it radiates to the surroundings by (m², emissivity and view in it; null for none). Returns
/// 1, or 0 for no such flow.
///
/// # Safety
/// `head` has 3 numbers, the others one a cell (`rad` may be null).
#[no_mangle]
pub unsafe extern "C" fn flow_heat(handle: u32, head: *const f64, kc: *const f64, q: *const f64, rad: *const f64) -> u32 {
    let h = std::slice::from_raw_parts(head, 3);
    with_flow(handle, |m| {
        let cells = m.flow.kind.len();
        let mut heat = Heat::new(cells, h[0], h[1], 0.0);
        heat.outside = h[2];
        heat.kc.copy_from_slice(std::slice::from_raw_parts(kc, cells));
        heat.q.copy_from_slice(std::slice::from_raw_parts(q, cells));
        if !rad.is_null() {
            heat.rad = std::slice::from_raw_parts(rad, cells).to_vec();
        }
        m.heat = Some(heat);
    })
    .is_some() as u32
}

/// Solves the temperatures for the flow as it is (Flow::solve_heat), `rounds` times in turn (radiation linearised
/// about the last, the air's carrying of heat corrected about the last): the last to `tol` of its first residual, the
/// others (which only bring the corrections nearer) to a thousandth or `tol`, each in at most `max` iterations; then
/// moves them only `relax` of the way there from where they were (warm air rising with the flow solved alongside: under
/// 1 keeps the two from rocking each other). `out` gets the last solve's iterations and residual, and the most a
/// solid's temperature moved (K, with relax under 1; else 0). Returns 1, or 0 for no such flow or no heat on it.
///
/// # Safety
/// `out` has room for 3 numbers.
#[no_mangle]
pub unsafe extern "C" fn flow_heat_solve(handle: u32, rounds: u32, tol: f64, max: u32, relax: f64, out: *mut f64) -> u32 {
    with_flow(handle, |m| {
        let Some(heat) = m.heat.as_mut() else { return 0 };
        let was = (relax < 1.0).then(|| m.flow.t.clone());
        let rounds = rounds.max(1);
        for round in 0..rounds {
            m.flow.solve_heat(heat, if round + 1 < rounds { tol.max(1e-3) } else { tol }, max as usize);
        }
        let mut moved = 0.0f64;
        if let Some(was) = was {
            for (c, (t, w)) in m.flow.t.iter_mut().zip(&was).enumerate() {
                *t = w + relax * (*t - w);
                if m.flow.kind[c] == kerf_fe::flow::SOLID {
                    moved = moved.max((*t - w).abs());
                }
            }
        }
        let o = std::slice::from_raw_parts_mut(out, 3);
        o[0] = heat.iterations as f64;
        o[1] = heat.residual;
        o[2] = moved;
        1
    })
    .unwrap_or(0)
}

/// Where the heat goes (Flow::heat_balance): `out` gets the heat made, carried off by the air and radiated (W).
/// Returns 1, or 0 for no such flow or no heat on it.
///
/// # Safety
/// `out` has room for 3 numbers.
#[no_mangle]
pub unsafe extern "C" fn flow_heat_balance(handle: u32, out: *mut f64) -> u32 {
    with_flow(handle, |m| {
        let Some(heat) = m.heat.as_ref() else { return 0 };
        let b = m.flow.heat_balance(heat);
        std::slice::from_raw_parts_mut(out, 3).copy_from_slice(&[b.made, b.air, b.radiated]);
        1
    })
    .unwrap_or(0)
}

/// One more pressure correction solved to `tol` (Flow::project), so the air adds up in every cell before the
/// temperatures are solved on it. Returns the mass imbalance it took out (kg/s), or −1 for no such flow.
#[no_mangle]
pub extern "C" fn flow_project(handle: u32, tol: f64) -> f64 {
    with_flow(handle, |m| m.flow.project(tol)).unwrap_or(-1.0)
}

#[no_mangle]
pub extern "C" fn flow_drop(handle: u32) {
    FLOWS.with(|all| {
        if let Some(slot) = all.borrow_mut().get_mut(handle as usize) {
            *slot = None;
        }
    });
}
