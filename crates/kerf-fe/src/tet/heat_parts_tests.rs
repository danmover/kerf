//! Heat through parts that touch against the textbook: two bars end to end, meshed apart at unlike spacings, as one
//! piece and with a contact conductance between them (Fourier's law in series), and warming through the joint.

use super::heat_parts::HeatParts;
use super::study::Model;
use super::tests::box_model;
use super::tet10::Tet10;

/// Parts' heat problems: per part its conductivity and capacity; per face in turn (not lying on another part) its film,
/// film air, emissivity and heat let in from face_of(middle, outward normal); the nodes where held(x) at the
/// temperature it gives.
#[allow(clippy::type_complexity)]
fn heat_on(parts: &[&Model], hc: f64, k: &[f64], rc: &[f64], face_of: &dyn Fn([f64; 3], [f64; 3]) -> (f64, f64, f64, f64), held: &dyn Fn([f64; 3]) -> Option<f64>) -> HeatParts {
    let ts: Vec<&Tet10> = parts.iter().map(|m| &m.t).collect();
    let hs: Vec<f64> = parts.iter().map(|m| m.h).collect();
    let mut j = HeatParts::new(&ts, &hs, &|_, _| hc);
    let (mut h, mut ta, mut eps, mut flux) = (Vec::new(), Vec::new(), Vec::new(), Vec::new());
    let mut fixed = Vec::new();
    let mut fi = 0;
    for t in &ts {
        for f in &t.faces {
            let (a, b, c) = (t.x[f[0] as usize], t.x[f[1] as usize], t.x[f[2] as usize]);
            let mid = [0, 1, 2].map(|d| (a[d] + b[d] + c[d]) / 3.0);
            let u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
            let v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
            let n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
            let l = (n[0] * n[0] + n[1] * n[1] + n[2] * n[2]).sqrt();
            let (fh, ft, fe, fq) = if j.buried[fi] { (0.0, 0.0, 0.0, 0.0) } else { face_of(mid, n.map(|x| x / l)) };
            h.push(fh);
            ta.push(ft);
            eps.push(fe);
            flux.push(fq);
            fi += 1;
        }
        fixed.extend(t.x.iter().map(|&p| held(p).unwrap_or(f64::NAN)));
    }
    let np = parts.len();
    j.heat_set(k, rc, &vec![0.0; np], h, ta, eps, flux, 20.0, &fixed);
    j
}

/// The node nearest p over the parts in turn, and its temperature.
fn at(parts: &[&Model], temps: &[f64], p: [f64; 3]) -> f64 {
    let (mut best, mut d, mut o) = (0, f64::INFINITY, 0);
    for m in parts {
        for (i, x) in m.t.x.iter().enumerate() {
            let e = (x[0] - p[0]).powi(2) + (x[1] - p[1]).powi(2) + (x[2] - p[2]).powi(2);
            if e < d {
                d = e;
                best = o + i;
            }
        }
        o += m.t.nodes();
    }
    temps[best]
}

/// Two bars 50 × 10 × 10 mm end to end (x 0..50, 50..100), meshed at unlike spacings; 5 W in at x = 100, x = 0 held
/// at 20 °C, the sides sealed: per bar k·A/L in series with the joint's h_c·A.
fn bars_in_series(hc: f64, ka: f64, kb: f64) -> (f64, f64, f64, f64, usize) {
    let a = box_model([0.0, 0.0, 0.0], [50.0, 10.0, 10.0], 2.5, 70000.0, 0.3);
    let b = box_model([50.0, 0.0, 0.0], [100.0, 10.0, 10.0], 1.8, 70000.0, 0.3);
    let parts = [&a, &b];
    let mut j = heat_on(&parts, hc, &[ka, kb], &[0.0, 0.0], &|c, n| (0.0, 20.0, 0.0, if n[0] > 0.9 && c[0] > 99.9 { 5.0 / 100.0 } else { 0.0 }), &|p| if p[0].abs() < 1e-9 { Some(20.0) } else { None });
    let t0 = std::time::Instant::now();
    let s = j.heat_steady(&vec![20.0; j.nodes()], 1e-10, 500).unwrap();
    let ms = t0.elapsed().as_secs_f64() * 1e3;
    assert!(s.converged, "{} iterations, residual {}", s.iterations, s.residual);
    let joint = if hc.is_finite() { 5.0 / (hc * 100.0) } else { 0.0 };
    let want_end = 5.0 * 50.0 / (ka * 100.0) + joint + 5.0 * 50.0 / (kb * 100.0);
    let got_end = at(&parts, &s.temps, [100.0, 5.0, 5.0]) - 20.0;
    // the joint's two sides: the bar followed (a, the coarser) and the bar that follows it
    let want_a = 5.0 * 50.0 / (ka * 100.0);
    let got_a = at(&parts[..1], &s.temps[..a.t.nodes()], [50.0, 5.0, 5.0]) - 20.0;
    let got_b = at(&parts[1..], &s.temps[a.t.nodes()..], [50.0, 5.0, 5.0]) - 20.0;
    let bal = j.heat_balance(&s.temps).unwrap();
    println!(
        "bars (h_c {hc}): {} elements, {} followers, {} faces through the joint, {} iterations, {ms:.0} ms; end {got_end:.6} against {want_end:.6} ({:+.2e}), joint {got_a:.6} | {got_b:.6} against {want_a:.6} | {:.6}; balance {bal:?}",
        j.t.el.len(),
        j.followers(),
        j.faces.len(),
        s.iterations,
        got_end / want_end - 1.0,
        want_a + joint
    );
    assert!((bal[3] - 5.0).abs() < 1e-6);
    (got_end / want_end - 1.0, got_a / want_a - 1.0, got_b / (want_a + joint) - 1.0, s.iterations as f64, j.followers())
}

#[test]
fn bars_glued_end_to_end() {
    // as one piece: aluminium and steel
    let (end, a, b, _, followers) = bars_in_series(f64::INFINITY, 0.167, 0.05);
    assert!(followers > 0);
    assert!(end.abs() < 1e-6 && a.abs() < 1e-6 && b.abs() < 1e-6);
}

#[test]
fn bars_through_a_contact_conductance() {
    // a dry metal joint, 2000 W/(m²·K): its jump h_c·A·ΔT carries the 5 W
    let (end, a, b, _, followers) = bars_in_series(2000e-6, 0.167, 0.05);
    assert_eq!(followers, 0);
    assert!(end.abs() < 1e-6 && a.abs() < 1e-6 && b.abs() < 1e-6);
}

/// The temperature at the sealed end x = L of a bar whose end x = 0 is held at t1 from a start at t0, as a share of
/// the way from t0 to t1 (heat_tests.rs).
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
fn bar_in_two_warming_through_the_joint() {
    // the bar of heat_tests' warm-up in two pieces glued end to end, meshed apart: its far end within 0.2% of the
    // exact series throughout
    let a = box_model([0.0, 0.0, 0.0], [50.0, 10.0, 10.0], 2.5, 70000.0, 0.3);
    let b = box_model([50.0, 0.0, 0.0], [100.0, 10.0, 10.0], 2.0, 70000.0, 0.3);
    let parts = [&a, &b];
    let (k, rc) = (0.167, 2.7e-3 * 0.896);
    let alpha = k / rc;
    let end = 100.0f64.powi(2) / alpha;
    let mut j = heat_on(&parts, f64::INFINITY, &[k, k], &[rc, rc], &|_, _| (0.0, 20.0, 0.0, 0.0), &|p| if p[0].abs() < 1e-9 { Some(100.0) } else { None });
    let fo = [0.05, 0.1, 0.2, 0.3, 0.5, 0.7, 1.0];
    assert!(j.warm_begin(end, 20.0, 1e-3, fo.iter().map(|f| f * end).collect()));
    let mut worst: f64 = 0.0;
    let mut said = Vec::new();
    loop {
        let more = j.warm_step(1, 1e-12, 500);
        let w = j.warm.as_ref().unwrap();
        if let Some(i) = fo.iter().position(|f| (f * end - w.t).abs() < 1e-9 * end) {
            let temps = j.warm_temps().unwrap();
            let got = (at(&parts, &temps, [100.0, 5.0, 5.0]) - 20.0) / 80.0;
            let want = sealed_end(fo[i] * end * alpha, 100.0);
            worst = worst.max((got - want).abs());
            said.push(format!("Fo {}: {got:.5} against {want:.5}", fo[i]));
        }
        if !more {
            break;
        }
    }
    let w = j.warm.as_ref().unwrap();
    println!("warm-up in two: {} steps ({} taken again), {} iterations; worst {worst:.2e}; {}", w.steps, w.rejected, w.iterations, said.join(", "));
    assert_eq!(said.len(), fo.len());
    assert!(worst < 2e-3);
}
