//! Heat on quadratic tetrahedra against the textbook: a bar heated at one end and held at the other (Fourier's law), a
//! cooling fin, a block cooled by radiation alone, and a bar warming from a held end (the exact series).

use super::heat::{Heat, K0, SIGMA};
use super::study::Model;
use super::tests::box_model;

/// A box part 100 × 10 × 10 mm meshed at spacing h.
fn bar(h: f64) -> Model {
    box_model([0.0, 0.0, 0.0], [100.0, 10.0, 10.0], h, 70000.0, 0.3)
}

/// The heat problem on m with conductivity k and capacity rc everywhere, and per face its film, film air, emissivity and
/// heat let in from face_of(middle, outward normal); the nodes where held(x) at the temperature it gives.
fn heat_on(m: &Model, k: f64, rc: f64, q: f64, amb: f64, face_of: &dyn Fn([f64; 3], [f64; 3]) -> (f64, f64, f64, f64), held: &dyn Fn([f64; 3]) -> Option<f64>) -> Heat {
    let t = &m.t;
    let ne = t.el.len();
    let (mut h, mut ta, mut eps, mut flux) = (Vec::new(), Vec::new(), Vec::new(), Vec::new());
    for f in &t.faces {
        let (a, b, c) = (t.x[f[0] as usize], t.x[f[1] as usize], t.x[f[2] as usize]);
        let mid = [0, 1, 2].map(|d| (a[d] + b[d] + c[d]) / 3.0);
        let u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
        let v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
        let n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
        let l = (n[0] * n[0] + n[1] * n[1] + n[2] * n[2]).sqrt();
        let (fh, ft, fe, fq) = face_of(mid, n.map(|x| x / l));
        h.push(fh);
        ta.push(ft);
        eps.push(fe);
        flux.push(fq);
    }
    let fixed: Vec<f64> = t.x.iter().map(|&p| held(p).unwrap_or(f64::NAN)).collect();
    Heat::new(t, vec![k; ne], vec![rc; ne], vec![q; ne], h, ta, eps, flux, Vec::new(), amb, fixed)
}

/// The node nearest p, and its temperature.
fn at(m: &Model, temps: &[f64], p: [f64; 3]) -> f64 {
    let (mut best, mut d) = (0, f64::INFINITY);
    for (i, x) in m.t.x.iter().enumerate() {
        let e = (x[0] - p[0]).powi(2) + (x[1] - p[1]).powi(2) + (x[2] - p[2]).powi(2);
        if e < d {
            d = e;
            best = i;
        }
    }
    temps[best]
}

#[test]
fn bar_heated_at_one_end() {
    // 5 W in at x = 100 over 100 mm², x = 0 held at 20 °C, the sides sealed: ΔT = Q·L/(k·A)
    let m = bar(2.5);
    let k = 0.167;
    let mut heat = heat_on(&m, k, 0.0, 0.0, 20.0, &|_, n| (0.0, 20.0, 0.0, if n[0] > 0.9 { 5.0 / 100.0 } else { 0.0 }), &|p| if p[0].abs() < 1e-9 { Some(20.0) } else { None });
    let t0 = std::time::Instant::now();
    let s = heat.steady(&m.t, &vec![20.0; m.t.nodes()], 1e-10, 500);
    let ms = t0.elapsed().as_secs_f64() * 1e3;
    let want = 5.0 * 100.0 / (k * 100.0);
    let got = s.temps.iter().cloned().fold(f64::NEG_INFINITY, f64::max) - 20.0;
    let bal = heat.balance(&m.t, &s.temps);
    println!("bar: {} elements, {} iterations, {ms:.0} ms; rise {got:.6} against {want:.6} ({:+.2e}); balance {bal:?}", m.t.el.len(), s.iterations, got / want - 1.0);
    assert!(s.converged);
    assert!((got / want - 1.0).abs() < 1e-6);
    assert!((bal[3] - 5.0).abs() < 1e-6);
}

#[test]
fn cooling_fin() {
    // a steel bar's base held at 80 °C in 20 °C air at 25 W/(m²·K) on every other face: the fin with a cooled tip
    let m = bar(2.5);
    let (k, hc) = (0.05, 25e-6);
    // (the held base pressed against what holds it: no film there)
    let mut heat = heat_on(&m, k, 0.0, 0.0, 20.0, &|c, _| (if c[0].abs() < 1e-9 { 0.0 } else { hc }, 20.0, 0.0, 0.0), &|p| if p[0].abs() < 1e-9 { Some(80.0) } else { None });
    let s = heat.steady(&m.t, &vec![20.0; m.t.nodes()], 1e-10, 500);
    let (area, perim, len) = (100.0f64, 40.0f64, 100.0f64);
    let mm = (hc * perim / (k * area)).sqrt();
    let (c, sh, b) = ((mm * len).cosh(), (mm * len).sinh(), hc / (mm * k));
    let q_want = (hc * perim * k * area).sqrt() * 60.0 * (sh + b * c) / (c + b * sh);
    let tip_want = 60.0 / (c + b * sh);
    let bal = heat.balance(&m.t, &s.temps);
    let tip = at(&m, &s.temps, [100.0, 5.0, 5.0]) - 20.0;
    println!("fin: {} iterations; heat {:.6} against {q_want:.6} ({:+.3}%), tip {tip:.5} against {tip_want:.5} ({:+.3}%); held takes {:.6}", s.iterations, bal[1], 100.0 * (bal[1] / q_want - 1.0), 100.0 * (tip / tip_want - 1.0), -bal[3]);
    assert!((bal[1] / q_want - 1.0).abs() < 0.003);
    assert!((tip / tip_want - 1.0).abs() < 0.003);
    // what the held base takes in is what the films give off
    assert!((bal[1] + bal[3]).abs() < 1e-6 * bal[1]);
}

#[test]
fn block_cooled_by_radiation() {
    // a copper cube 20 mm on a side making 10 W, emissivity 0.9, in surroundings at 20 °C: Q = εσA(T⁴ − T∞⁴)
    let m = box_model([0.0, 0.0, 0.0], [20.0, 20.0, 20.0], 2.0, 120000.0, 0.3);
    let q = 10.0 / 8000.0;
    let mut heat = heat_on(&m, 0.4, 0.0, q, 20.0, &|_, _| (0.0, 20.0, 0.9, 0.0), &|_| None);
    let s = heat.steady(&m.t, &vec![20.0; m.t.nodes()], 1e-10, 500);
    let want = (10.0 / (0.9 * SIGMA * 2400.0) + (20.0 + K0).powi(4)).powf(0.25) - K0 - 20.0;
    let lo = s.temps.iter().cloned().fold(f64::INFINITY, f64::min) - 20.0;
    let hi = s.temps.iter().cloned().fold(f64::NEG_INFINITY, f64::max) - 20.0;
    let bal = heat.balance(&m.t, &s.temps);
    println!("radiation: {} Newton passes, {} iterations; rise {lo:.4}..{hi:.4} against {want:.4} ({:+.3}%); balance {bal:?}", s.newtons, s.iterations, 100.0 * (hi / want - 1.0));
    assert!(s.converged);
    assert!((hi / want - 1.0).abs() < 0.001 && (lo / want - 1.0).abs() < 0.001);
    assert!((bal[2] - 10.0).abs() < 1e-6);
}

/// The temperature at the sealed end x = L of a bar whose end x = 0 is held at t1 from a start at t0, as a share of
/// the way from t0 to t1: 1 − Σ 4/((2n+1)π)·(−1)ⁿ·exp(−λₙ²·αt), λₙ = (2n+1)π/(2L).
fn sealed_end(alpha_t: f64, len: f64) -> f64 {
    let mut s = 0.0;
    for n in 0..200 {
        let l = (2 * n + 1) as f64 * std::f64::consts::PI / (2.0 * len);
        let term = 4.0 / ((2 * n + 1) as f64 * std::f64::consts::PI) * if n % 2 == 0 { 1.0 } else { -1.0 } * (-l * l * alpha_t).exp();
        s += term;
        if term.abs() < 1e-16 {
            break;
        }
    }
    1.0 - s
}

#[test]
fn bar_warming_from_a_held_end() {
    // aluminium: k 0.167 W/(mm·K), ρc 2.42e-3 J/(mm³·K); held at 100 °C at x = 0 from a start at 20 °C
    let m = bar(2.5);
    let (k, rc) = (0.167, 2.7e-3 * 0.896);
    let alpha = k / rc;
    let end = 100.0f64.powi(2) / alpha;
    let mut heat = heat_on(&m, k, rc, 0.0, 20.0, &|_, _| (0.0, 20.0, 0.0, 0.0), &|p| if p[0].abs() < 1e-9 { Some(100.0) } else { None });
    let fo = [0.05, 0.1, 0.2, 0.3, 0.5, 0.7, 1.0];
    let mut w = heat.warm_begin(&m.t, end, 20.0, 1e-3);
    w.stops = fo.iter().map(|f| f * end).collect();
    let t0 = std::time::Instant::now();
    let mut worst: f64 = 0.0;
    let mut said = Vec::new();
    loop {
        let more = heat.warm_step(&m.t, &mut w, 1e-12, 500);
        if let Some(i) = fo.iter().position(|f| (f * end - w.t).abs() < 1e-9 * end) {
            let got = (at(&m, w.temps(), [100.0, 5.0, 5.0]) - 20.0) / 80.0;
            let want = sealed_end(fo[i] * end * alpha, 100.0);
            worst = worst.max((got - want).abs());
            said.push(format!("Fo {}: {got:.5} against {want:.5}", fo[i]));
        }
        if !more {
            break;
        }
    }
    let ms = t0.elapsed().as_secs_f64() * 1e3;
    println!("warm-up: {} elements, {} steps ({} taken again), {} iterations, preconditioner made {} times, {ms:.0} ms; worst {worst:.2e} of the change; {}", m.t.el.len(), w.steps, w.rejected, w.iterations, heat.made, said.join(", "));
    assert_eq!(said.len(), fo.len());
    assert!(worst < 2e-3);
}

#[test]
fn a_grid_read_element_by_element_as_point_by_point() {
    // a box 20 × 10 × 6 mm and a quadratic field on it (which its elements hold exactly), read on a grid reaching 3 mm
    // past it all round: inside, the field itself (as reading each point on its own gives it); just outside, within
    // reach of an element, the nearest element's value clamped into it; further out, nothing
    let mut m = box_model([0.0, 0.0, 0.0], [20.0, 10.0, 6.0], 2.0, 70000.0, 0.3);
    let f = |p: [f64; 3]| 3.0 + 0.5 * p[0] - 0.2 * p[1] + 0.1 * p[2] + 0.01 * p[0] * p[0] + 0.02 * p[1] * p[2];
    let v: Vec<f64> = m.t.x.iter().map(|&p| f(p)).collect();
    let (lo, top) = v.iter().fold((f64::INFINITY, f64::NEG_INFINITY), |(a, b), &x| (a.min(x), b.max(x)));
    let (origin, step, n, reach) = ([-3.0, -3.0, -3.0], [0.7, 0.65, 0.6], [40usize, 25, 21], 0.7);
    crate::pool::set_threads(3);
    let (vals, off) = m.scalar_grid(&v, origin, step, n, reach);
    crate::pool::set_threads(1);
    let (one, off1) = m.scalar_grid(&v, origin, step, n, reach);
    assert!(vals.iter().zip(&one).all(|(a, b)| a.to_bits() == b.to_bits()), "the same on any number of threads");
    assert!(off.iter().zip(&off1).all(|(a, b)| a.to_bits() == b.to_bits()));
    let mut pts = Vec::new();
    let mut idx = Vec::new();
    let (mut inside, mut near, mut far) = (0, 0, 0);
    for iz in 0..n[2] {
        for iy in 0..n[1] {
            for ix in 0..n[0] {
                let i = ix + n[0] * (iy + n[1] * iz);
                let p = [origin[0] + ix as f64 * step[0], origin[1] + iy as f64 * step[1], origin[2] + iz as f64 * step[2]];
                let hi = [20.0, 10.0, 6.0];
                // how far outside the box it is along each axis
                let d = [0, 1, 2].map(|a| (-p[a]).max(p[a] - hi[a]).max(0.0));
                if d.iter().all(|&x| x <= 1e-9) {
                    inside += 1;
                    assert!(off[i] <= 1e-12, "inside: {p:?} {}", off[i]);
                    assert!((vals[i] - f(p)).abs() < 1e-9, "{p:?}: {} against {}", vals[i], f(p));
                    pts.extend_from_slice(&p);
                    idx.push(i);
                } else if d.iter().all(|&x| x <= reach - 1e-9) {
                    near += 1;
                    assert!(off[i] > 0.0 && vals[i].is_finite(), "near: {p:?}");
                    // (clamped into the element it is least outside of: the field at a point of that element)
                    assert!(vals[i] >= lo - 1e-9 && vals[i] <= top + 1e-9, "{p:?}: {}", vals[i]);
                } else if d.iter().any(|&x| x > reach + 1e-9) {
                    far += 1;
                    assert!(vals[i].is_nan() && off[i].is_nan(), "far: {p:?}");
                }
            }
        }
    }
    assert!(inside > 2000 && near > 1000 && far > 5000, "{inside} {near} {far}");
    // inside, as each point read on its own
    let (each, _) = m.scalar_at_outside(&pts, &v, 1);
    for (j, &i) in idx.iter().enumerate() {
        assert!((each[j] - vals[i]).abs() < 1e-12);
    }
}
