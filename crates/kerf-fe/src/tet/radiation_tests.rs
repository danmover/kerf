//! Radiation between surfaces against the textbook: the view factor between two facing squares (Hottel's, as tabled
//! by Incropera, Table 13.2), what the faces of a channel's cavity see of one another (the same table's rectangles
//! facing and at a right angle), and a ball warming a hollow ball round it through the gap (Incropera Table 13.3:
//! concentric spheres).

use std::time::Instant;

use super::heat::{K0, SIGMA};
use super::heat_parts::HeatParts;
use super::study::Model;
use super::surface::Surface;
use super::tests::{box_model, sphere, surface_model};
use super::tet10::Tet10;

/// Aligned parallel rectangles x by y, l apart: the share of one's radiation that reaches the other.
fn facing(x: f64, y: f64, l: f64) -> f64 {
    let (a, b) = (x / l, y / l);
    let (a2, b2) = (a * a, b * b);
    2.0 / (std::f64::consts::PI * a * b)
        * ((((1.0 + a2) * (1.0 + b2)) / (1.0 + a2 + b2)).sqrt().ln() + a * (1.0 + b2).sqrt() * (a / (1.0 + b2).sqrt()).atan() + b * (1.0 + a2).sqrt() * (b / (1.0 + a2).sqrt()).atan()
            - a * a.atan()
            - b * b.atan())
}

/// Rectangles at a right angle with a common edge x long, the first y across it and the second z: the share of the
/// first's view the second takes.
fn corner(x: f64, y: f64, z: f64) -> f64 {
    let (h, w) = (z / x, y / x);
    let (h2, w2) = (h * h, w * w);
    let d = (h2 + w2).sqrt();
    let log = (((1.0 + w2) * (1.0 + h2)) / (1.0 + w2 + h2)).ln() + w2 * ((w2 * (1.0 + w2 + h2)) / ((1.0 + w2) * (w2 + h2))).ln() + h2 * ((h2 * (1.0 + h2 + w2)) / ((1.0 + h2) * (h2 + w2))).ln();
    (w * (1.0 / w).atan() + h * (1.0 / h).atan() - d * (1.0 / d).atan() + log / 4.0) / (std::f64::consts::PI * w)
}

/// A hollow ball: the sphere of radius out facing out and the one of radius inn facing in.
fn hollow(c: [f64; 3], inn: f64, out: f64, n: usize) -> Surface {
    let (a, b) = (sphere(c, out, n), sphere(c, inn, n));
    let mut p = a.p.clone();
    let mut t = a.t.clone();
    let o = p.len() as u32;
    p.extend(b.p.iter().copied());
    t.extend(b.t.iter().map(|q| [q[0] + o, q[2] + o, q[1] + o]));
    Surface::new(p, t)
}

/// Each boundary face's middle and outward unit normal over the parts in turn.
fn faces_of(parts: &[&Model]) -> Vec<([f64; 3], [f64; 3], f64)> {
    let mut out = Vec::new();
    for m in parts {
        let t = &m.t;
        for f in &t.faces {
            let (a, b, c) = (t.x[f[0] as usize], t.x[f[1] as usize], t.x[f[2] as usize]);
            let mid = [0, 1, 2].map(|d| (a[d] + b[d] + c[d]) / 3.0);
            let u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
            let v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
            let n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
            let l = (n[0] * n[0] + n[1] * n[1] + n[2] * n[2]).sqrt();
            out.push((mid, n.map(|x| x / l), 0.5 * l));
        }
    }
    out
}

/// Two squares 100 mm across facing each other 50 mm apart (the facing sides of two plates 5 mm thick, those sides
/// alone black): the irradiation of one from the other at σT⁴ = 1 and nothing else is the view factor.
#[test]
fn facing_squares_view_factor() {
    let a = box_model([0.0, 0.0, -5.0], [100.0, 100.0, 0.0], 5.0, 1.0, 0.3);
    let b = box_model([0.0, 0.0, 50.0], [100.0, 100.0, 55.0], 5.0, 1.0, 0.3);
    let ts: Vec<&Tet10> = vec![&a.t, &b.t];
    let mut j = HeatParts::new(&ts, &[a.h, b.h], &|_, _| f64::INFINITY);
    let fs = faces_of(&[&a, &b]);
    let nf = fs.len();
    let na = a.t.faces.len();
    // (the top of the lower plate, the bottom of the upper one)
    let lit = |f: usize| if f < na { fs[f].1[2] > 0.99 && fs[f].0[2] > -0.5 } else { fs[f].1[2] < -0.99 && fs[f].0[2] < 50.5 };
    let eps: Vec<f64> = (0..nf).map(|f| if lit(f) { 1.0 } else { 0.0 }).collect();
    let fixed = vec![f64::NAN; j.nodes()];
    j.heat_set(&[0.2, 0.2], &[0.0, 0.0], &[0.0, 0.0], vec![0.0; nf], vec![20.0; nf], eps, vec![0.0; nf], -K0, &fixed);
    for (patches, rays) in [(200, 100_000), (800, 400_000)] {
        let t0 = Instant::now();
        let (np, traced, shared) = j.heat_radiate(patches, rays).expect("the squares see each other");
        let ms = t0.elapsed().as_secs_f64() * 1e3;
        let heat = j.heat.as_ref().unwrap();
        let en = heat.enclosure().unwrap();
        // σT⁴ = 1 on the lower square, nothing on the upper one or round them
        let e: Vec<f64> = (0..nf).map(|f| if f < na && lit(f) { 1.0 } else { 0.0 }).collect();
        let mut g = vec![0.0; nf];
        en.irradiation(&e, 0.0, &mut g);
        let (mut got, mut up) = (0.0, 0.0);
        for f in na..nf {
            if lit(f) {
                got += fs[f].2 * g[f];
                up += fs[f].2;
            }
        }
        let want = facing(100.0, 100.0, 50.0);
        let f12 = got / up;
        println!("facing squares: {np} patches, {traced} rays in {ms:.0} ms, shared {shared:.4}: F = {f12:.5} against {want:.5} ({:+.3}%)", 100.0 * (f12 / want - 1.0));
        assert!((f12 / want - 1.0).abs() < 0.005);
        // the lower square takes in from the upper what the upper sends it (reciprocity), nothing from itself
        let low: f64 = (0..na).filter(|&f| lit(f)).map(|f| fs[f].2 * g[f]).sum();
        assert!(low.abs() < 1e-12 * up, "a flat square sees nothing of itself: {low}");
    }
}

/// A U channel 60 × 50 mm across and 100 long, its walls 10 thick, the cavity between them 40 × 40 open at the top
/// and both ends: from each of its three faces (40 × 100) the share of the view falling on the other two, wall to
/// wall facing and wall to floor at a right angle with a common edge; the part's other faces see nothing of it.
#[test]
fn channel_view_factors() {
    let prof: [[f64; 2]; 8] = [[0.0, 0.0], [60.0, 0.0], [60.0, 50.0], [50.0, 50.0], [50.0, 10.0], [10.0, 10.0], [10.0, 50.0], [0.0, 50.0]];
    let l = 100.0;
    let (mut p, mut t): (Vec<[f64; 3]>, Vec<[u32; 3]>) = (Vec::new(), Vec::new());
    let mut tri = |a: [f64; 3], b: [f64; 3], c: [f64; 3]| {
        t.push([0, 1, 2].map(|k| p.len() as u32 + k));
        p.extend([a, b, c]);
    };
    // the sides along the profile (counter-clockwise from above), then the ends: three quads each, the far one
    // counter-clockwise from above, the near one turned over
    for i in 0..8 {
        let (a, b) = (prof[i], prof[(i + 1) % 8]);
        tri([a[0], a[1], 0.0], [b[0], b[1], 0.0], [b[0], b[1], l]);
        tri([a[0], a[1], 0.0], [b[0], b[1], l], [a[0], a[1], l]);
    }
    for q in [[0, 1, 4, 5], [1, 2, 3, 4], [0, 5, 6, 7]] {
        let at = |k: usize, z: f64| [prof[q[k]][0], prof[q[k]][1], z];
        tri(at(0, l), at(1, l), at(2, l));
        tri(at(0, l), at(2, l), at(3, l));
        tri(at(0, 0.0), at(2, 0.0), at(1, 0.0));
        tri(at(0, 0.0), at(3, 0.0), at(2, 0.0));
    }
    let mut m = Model::new(&p, &t, None, None, 30.0, 8.5, 1.0, 0.3).unwrap();
    let fs = faces_of(&[&m]);
    let nf = fs.len();
    let fixed = vec![f64::NAN; m.t.nodes()];
    m.heat_set(0.4, 3.4e-3, 0.0, vec![0.0; nf], vec![20.0; nf], vec![1.0; nf], vec![0.0; nf], 20.0, fixed);
    // the walls' faces (x 10 facing +x, x 50 facing -x) and the floor's (y 10 facing +y)
    let side = |f: usize| {
        let (c, n) = (fs[f].0, fs[f].1);
        if n[0] > 0.99 && (c[0] - 10.0).abs() < 1e-6 {
            0
        } else if n[0] < -0.99 && (c[0] - 50.0).abs() < 1e-6 {
            1
        } else if n[1] > 0.99 && (c[1] - 10.0).abs() < 1e-6 {
            2
        } else {
            3
        }
    };
    let (wall, floor) = (facing(40.0, 100.0, 40.0) + corner(100.0, 40.0, 40.0), 2.0 * corner(100.0, 40.0, 40.0));
    for ((patches, rays), tol) in [((800, 200_000), 0.005), ((3000, 2_000_000), 0.002)] {
        let t0 = Instant::now();
        let (np, traced, shared) = m.heat_radiate(patches, rays).expect("the cavity's faces see one another");
        let ms = t0.elapsed().as_secs_f64() * 1e3;
        // σT⁴ = 1 on every face and nothing round them: what reaches a face is the share of its view on the part
        let mut g = vec![0.0; nf];
        m.heat.as_ref().unwrap().enclosure().unwrap().irradiation(&vec![1.0; nf], 0.0, &mut g);
        let mut seen = [0.0; 4];
        let mut area = [0.0; 4];
        for f in 0..nf {
            seen[side(f)] += fs[f].2 * g[f];
            area[side(f)] += fs[f].2;
        }
        let got = [0, 1, 2].map(|k| seen[k] / area[k]);
        println!(
            "channel: {np} patches, {traced} rays in {ms:.0} ms, shared {shared:.4}: walls {:.5} {:.5} and floor {:.5} against {wall:.5} and {floor:.5}",
            got[0], got[1], got[2]
        );
        for (k, want) in [wall, wall, floor].into_iter().enumerate() {
            assert!((area[k] - 4000.0).abs() < 1e-6, "the cavity's faces whole: {area:?}");
            assert!((got[k] / want - 1.0).abs() < tol, "the cavity's face {k} sees {} of the others, not {want}", got[k]);
        }
        assert!(seen[3].abs() < 1e-9, "the outside sees nothing of the part: {}", seen[3]);
    }
}

/// The ball and the hollow round it: the ball of radius 20 mm (copper, making q watts, heat capacity rc1) inside the
/// hollow of radii 40 and 46 mm (conductivity k2, heat capacity rc2), the hollow's outside held at 20 °C (no radiation
/// there), the ball's surface and the hollow's inside radiating with emissivities e1 and e2, the gap empty. Returns
/// the parts with their heat problem and radiation between them set, and per face whether it is the ball's, the
/// hollow's inside's, and its area.
#[allow(clippy::type_complexity)]
fn balls(e1: f64, e2: f64, q: f64, k2: f64, rc1: f64, rc2: f64, patches: usize, rays: usize) -> (HeatParts, Vec<(bool, bool, f64)>, f64, (usize, usize, f64, f64)) {
    let (r1, r2, r3) = (R1, R2, R3);
    let ball = surface_model(&sphere([0.0; 3], r1, 32), 2.5, 1.0, 0.3);
    let shell = surface_model(&hollow([0.0; 3], r2, r3, 48), 3.0, 1.0, 0.3);
    let ts: Vec<&Tet10> = vec![&ball.t, &shell.t];
    let mut j = HeatParts::new(&ts, &[ball.h, shell.h], &|_, _| f64::INFINITY);
    assert_eq!(j.pairs.len(), 0, "the balls do not touch");
    let fs = faces_of(&[&ball, &shell]);
    let nf = fs.len();
    let nb = ball.t.faces.len();
    let r = |p: [f64; 3]| (p[0] * p[0] + p[1] * p[1] + p[2] * p[2]).sqrt();
    let outside = |f: usize| f >= nb && r(fs[f].0) > 0.5 * (r2 + r3);
    let eps: Vec<f64> = (0..nf).map(|f| if f < nb { e1 } else if outside(f) { 0.0 } else { e2 }).collect();
    let mut fixed = vec![f64::NAN; ball.t.nodes()];
    fixed.extend(shell.t.x.iter().map(|&p| if r(p) > 0.5 * (r2 + r3) { 20.0 } else { f64::NAN }));
    let v1 = ball.t.vol.iter().sum::<f64>();
    j.heat_set(&[K1, k2], &[rc1, rc2], &[q / v1, 0.0], vec![0.0; nf], vec![20.0; nf], eps, vec![0.0; nf], 20.0, &fixed);
    let t0 = Instant::now();
    let (np, traced, shared) = j.heat_radiate(patches, rays).expect("the balls see each other");
    let which = (0..nf).map(|f| (f < nb, f >= nb && !outside(f), fs[f].2)).collect();
    (j, which, v1, (np, traced, shared, t0.elapsed().as_secs_f64()))
}

/// The ball's radius, the hollow's inside and outside radii (mm), and the ball's conductivity (copper, W/(mm·K)).
const R1: f64 = 20.0;
const R2: f64 = 40.0;
const R3: f64 = 46.0;
const K1: f64 = 0.4;

/// The ball's and the hollow's inside's surface temperatures, kelvin (σT⁴ over each: the faces' middles' T⁴ by area),
/// and their areas, at the temperatures temps (one a node of the whole mesh).
fn surfaces(j: &HeatParts, which: &[(bool, bool, f64)], temps: &[f64]) -> (f64, f64, f64, f64) {
    let (mut a1, mut a2, mut w1, mut w2) = (0.0, 0.0, 0.0, 0.0);
    for (f, &(b, h, a)) in which.iter().enumerate() {
        let fc = &j.t.faces[f];
        // ∫T⁴ dA on the face's middles (a third of its area at each)
        let t4: f64 = (3..6).map(|m| (temps[fc[m] as usize] + K0).powi(4)).sum::<f64>() / 3.0;
        if b {
            a1 += a;
            w1 += a * t4;
        } else if h {
            a2 += a;
            w2 += a * t4;
        }
    }
    ((w1 / a1).powf(0.25), (w2 / a2).powf(0.25), a1, a2)
}

/// The ball making q watts at the steady state: the heat leaves it by radiation alone across the gap, so
/// σA₁(T₁⁴ − T₂⁴)/(1/ε₁ + (1 − ε₂)/ε₂·(r₁/r₂)²) = q, T₁ and T₂ the ball's and the hollow's inside's. Returns the radiated
/// heat by that formula (from the solve's surface temperatures and the meshes' own areas) over q, and the ball's
/// surface temperature, °C, against the exact one (the spheres' own areas, the hollow's conduction in closed form).
fn nested(e1: f64, e2: f64, q: f64, patches: usize, rays: usize) -> (f64, f64, f64, usize) {
    let k2 = 0.2;
    let (mut j, which, _, (np, traced, shared, tr)) = balls(e1, e2, q, k2, 0.0, 0.0, patches, rays);
    let t1 = Instant::now();
    let s = j.heat_steady(&vec![20.0; j.nodes()], 1e-10, 4000).unwrap();
    let ts_ = t1.elapsed().as_secs_f64();
    let (t1k, t2k, a1, a2) = surfaces(&j, &which, &j.to_whole(&s.temps));
    let model = SIGMA * a1 * (t1k.powi(4) - t2k.powi(4)) / (1.0 / e1 + (1.0 - e2) / e2 * (a1 / a2));
    // exactly: the hollow's inside from conduction through it, the ball's surface from the radiation formula
    let t2x = 20.0 + K0 + q / (4.0 * std::f64::consts::PI * k2) * (1.0 / R2 - 1.0 / R3);
    let ax = 4.0 * std::f64::consts::PI * R1 * R1;
    let t1x = (t2x.powi(4) + q * (1.0 / e1 + (1.0 - e2) / e2 * (R1 / R2).powi(2)) / (SIGMA * ax)).powf(0.25);
    let bal = j.heat_balance(&s.temps).unwrap();
    println!(
        "nested ε {e1}/{e2}: {np} patches, {traced} rays in {:.0} ms (shared {shared:.3}); steady {:.0} ms, {} passes, {} iterations, converged {}; radiated by the formula {:.5} W of {q} ({:+.3}%); ball {:.3} °C against {:.3} (areas {:+.3}%/{:+.3}%); balance {:?}",
        1e3 * tr,
        1e3 * ts_,
        s.newtons,
        s.iterations,
        s.converged,
        model,
        100.0 * (model / q - 1.0),
        t1k - K0,
        t1x - K0,
        100.0 * (a1 / ax - 1.0),
        100.0 * (a2 / (4.0 * std::f64::consts::PI * R2 * R2) - 1.0),
        bal
    );
    assert!(s.converged);
    // nothing reaches the surroundings from inside the hollow, and the held outside takes all the heat
    assert!(bal[2].abs() < 1e-9 * q && (bal[3] / q - 1.0).abs() < 1e-9, "balance {bal:?}");
    (model / q, t1k - K0, t1x - K0, s.newtons)
}

#[test]
fn nested_spheres() {
    for (e1, e2) in [(0.8, 0.8), (0.5, 0.2)] {
        let (ratio, got, want, passes) = nested(e1, e2, 5.0, 1500, 600_000);
        assert!((ratio - 1.0).abs() < 0.002, "the radiation between the balls within 0.2%: {ratio}");
        assert!(((got - 20.0) / (want - 20.0) - 1.0).abs() < 0.002, "the ball's rise within 0.2%: {got} against {want}");
        assert!(passes <= 10, "Newton's passes, the exchange in its tangent: {passes}");
    }
}

/// The ball warming from 20 °C for an hour (its own time to settle about 80 minutes) against the ball taken as one
/// temperature (its copper evens it out within a few hundredths of a kelvin; the hollow, copper and holding no heat,
/// stays within a hundredth of a kelvin of 20 °C inside) by Runge and Kutta in fine steps: C·dT₁/dt = q − σA₁(T₁⁴ −
/// T₂⁴)/(1/ε₁ + (1 − ε₂)/ε₂·A₁/A₂), on the meshes' own areas and volume.
#[test]
fn nested_spheres_warming() {
    let (e1, e2, q, rc) = (0.5, 0.2, 5.0, 3.45e-3);
    let (mut j, which, v1, _) = balls(e1, e2, q, 0.4, rc, 0.0, 800, 200_000);
    let stops = vec![600.0, 1800.0, 3600.0];
    let t0 = Instant::now();
    assert!(j.warm_begin(3600.0, 20.0, 1e-3, stops.clone()));
    let mut seen = Vec::new();
    loop {
        let more = j.warm_step(1, 1e-10, 4000);
        let w = j.warm.as_ref().unwrap();
        if stops.iter().any(|&s| (w.t - s).abs() < 1e-9 * s) {
            let (t1k, _, a1, a2) = surfaces(&j, &which, &j.to_whole(&j.warm_temps().unwrap()));
            seen.push((w.t, t1k, a1, a2));
        }
        if !more {
            break;
        }
    }
    let w = j.warm.as_ref().unwrap();
    let (steps, iterations) = (w.steps, w.iterations);
    let ms = t0.elapsed().as_secs_f64() * 1e3;
    assert_eq!(seen.len(), 3, "the warm-up lands on each moment asked for");
    let (a1, a2) = (seen[0].2, seen[0].3);
    let c = rc * v1;
    let rr = 1.0 / e1 + (1.0 - e2) / e2 * (a1 / a2);
    let f = |tk: f64| (q - SIGMA * a1 * (tk.powi(4) - (20.0 + K0).powi(4)) / rr) / c;
    let (mut tk, mut now) = (20.0 + K0, 0.0);
    let dt: f64 = 0.5;
    for &(at, got, _, _) in &seen {
        while now < at - 1e-9 {
            let h = dt.min(at - now);
            let k1 = f(tk);
            let k2 = f(tk + 0.5 * h * k1);
            let k3 = f(tk + 0.5 * h * k2);
            let k4 = f(tk + h * k3);
            tk += h / 6.0 * (k1 + 2.0 * k2 + 2.0 * k3 + k4);
            now += h;
        }
        let rise = (got - K0 - 20.0, tk - K0 - 20.0);
        println!("warming at {at:.0} s: ball {:.4} °C against {:.4} ({:+.3}% of the rise); {steps} steps, {iterations} iterations, {ms:.0} ms", got - K0, tk - K0, 100.0 * (rise.0 / rise.1 - 1.0));
        assert!((rise.0 / rise.1 - 1.0).abs() < 0.005, "within 0.5% of the rise at {at} s");
    }
}

/// A box radiates to its surroundings alone: none of its faces sees another.
#[test]
fn a_box_sees_nothing_of_itself() {
    let mut m = box_model([0.0; 3], [40.0, 20.0, 10.0], 2.5, 1.0, 0.3);
    let nf = m.t.faces.len();
    m.heat_set(0.2, 0.0, 0.0, vec![0.0; nf], vec![20.0; nf], vec![0.9; nf], vec![0.0; nf], 20.0, vec![f64::NAN; m.t.nodes()]);
    assert!(m.heat_radiate(200, 50_000).is_none());
}
