//! Current through conductors against the textbook: a bar's resistance ρL/A and its current density I/A, two bars of
//! different metals end to end meshed apart at unlike spacings (resistances in series), a thermal pad between them
//! that carries none; and heat made that grows as the part warms (a current's, as its conductor's resistance rises):
//! a bar held at both ends against the exact cosine, and a sealed block warming against the exact exponential.

use super::heat::Heat;
use super::heat_parts::HeatParts;
use super::study::Model;
use super::tests::box_model;
use super::tet10::Tet10;

/// Copper's conductivity, S/mm (ρ = 1.72e-8 Ω·m), and aluminium 6061's (3.99e-8 Ω·m).
const COPPER: f64 = 1.0 / 1.72e-5;
const ALUMINIUM: f64 = 1.0 / 3.99e-5;

/// The nodes of t where on(x).
fn nodes(t: &Tet10, on: &dyn Fn([f64; 3]) -> bool) -> Vec<u32> {
    (0..t.nodes() as u32).filter(|&v| on(t.x[v as usize])).collect()
}

#[test]
fn bar_resistance() {
    // copper 100 × 10 × 10 mm, its ends the terminals: R = ρL/A, the current density I/A all along
    let mut m = box_model([0.0, 0.0, 0.0], [100.0, 10.0, 10.0], 5.0, 1.0, 0.3);
    let ne = m.t.el.len();
    m.current_sigma(vec![COPPER; ne]);
    let (from, to) = (nodes(&m.t, &|p| p[0] < 1e-9), nodes(&m.t, &|p| p[0] > 100.0 - 1e-9));
    let i = m.current_add(&from, &to).expect("the bar joins its ends");
    let (phi, g, it, ok) = m.current_solve(i, 1e-12, 500).unwrap();
    let want = COPPER * 100.0 / 100.0;
    println!("bar: {ne} elements, {it} iterations: {:.6} µΩ against {:.6} µΩ", 1e6 / g, 1e6 / want);
    assert!(ok);
    assert!((g / want - 1.0).abs() < 1e-9, "the conductance σA/L: {g} against {want}");
    // 100 A: 100/G volts across; each element's heat its share of I²R by volume, the density 1 A/mm² everywhere
    let v = 100.0 / g;
    let phi100: Vec<f64> = phi.iter().map(|x| x * v).collect();
    let (p, d) = m.current_power(&phi100).unwrap();
    let total: f64 = p.iter().sum();
    assert!((total / (100.0 * 100.0 / g) - 1.0).abs() < 1e-9, "I²R: {total}");
    for (k, (&pk, &dk)) in p.iter().zip(&d).enumerate() {
        assert!((pk / (total * m.t.vol[k] / 10000.0) - 1.0).abs() < 1e-6, "element {k}'s heat by its volume");
        assert!((dk - 1.0).abs() < 1e-9, "element {k}'s current density: {dk}");
    }
    // warm start: the same answer at once
    let (_, g2, it2, _) = m.current_solve(i, 1e-12, 500).unwrap();
    assert!((g2 / g - 1.0).abs() < 1e-12 && it2 <= 1, "{it2} iterations from the last answer");
}

#[test]
fn bars_in_series_and_a_pad_between() {
    // copper x 0..50 and aluminium x 50..100, 10 × 10, meshed apart at unlike spacings: ρL/A of each in series
    let a = box_model([0.0, 0.0, 0.0], [50.0, 10.0, 10.0], 5.0, 1.0, 0.3);
    let b = box_model([50.0, 0.0, 0.0], [100.0, 10.0, 10.0], 3.5, 1.0, 0.3);
    let ts: Vec<&Tet10> = vec![&a.t, &b.t];
    let hs = [a.h, b.h];
    let sigma: Vec<f64> = std::iter::repeat_n(COPPER, a.t.el.len()).chain(std::iter::repeat_n(ALUMINIUM, b.t.el.len())).collect();
    // (the nodes over the parts in turn)
    let x: Vec<[f64; 3]> = a.t.x.iter().chain(&b.t.x).copied().collect();
    let ends = || {
        let f: Vec<u32> = (0..x.len() as u32).filter(|&v| x[v as usize][0] < 1e-9).collect();
        let t: Vec<u32> = (0..x.len() as u32).filter(|&v| x[v as usize][0] > 100.0 - 1e-9).collect();
        (f, t)
    };
    // (a contact conductance for heat does not hold the current back: it passes as through one piece)
    let mut j = HeatParts::new_with(&ts, &hs, &|_, _| 2e-3, Some(&|_, _| f64::INFINITY));
    j.current_sigma(sigma.clone());
    let (f, t) = ends();
    let i = j.current_add(&f, &t).expect("the bars join the ends");
    let (_, g, it, ok) = j.current_solve(i, 1e-12, 500).unwrap();
    let want = 1.0 / (50.0 / (COPPER * 100.0) + 50.0 / (ALUMINIUM * 100.0));
    println!("bars in series: {it} iterations, {:.6} µΩ against {:.6} µΩ", 1e6 / g, 1e6 / want);
    assert!(ok);
    assert!((g / want - 1.0).abs() < 1e-9, "the resistances in series: {g} against {want}");
    // a thermal pad between them: no current passes
    let mut pad = HeatParts::new_with(&ts, &hs, &|_, _| 5e-3, Some(&|_, _| 0.0));
    pad.current_sigma(sigma);
    let (f, t) = ends();
    assert!(pad.current_add(&f, &t).is_none(), "a pad carries no current");
}

/// Heat q0 + qt·(T − 20) W/mm³ through a copper part (k 0.4 W/(mm·K), ρc 3.45e-3 J/(mm³·K)), as q + qt·T.
fn growing(m: &Model, q0: f64, qt: f64, held: &dyn Fn([f64; 3]) -> bool) -> Heat {
    let t = &m.t;
    let (ne, nf) = (t.el.len(), t.faces.len());
    let fixed: Vec<f64> = t.x.iter().map(|&p| if held(p) { 20.0 } else { f64::NAN }).collect();
    let z = || vec![0.0; nf];
    let mut h = Heat::new(t, vec![0.4; ne], vec![3.45e-3; ne], vec![0.0; ne], z(), vec![20.0; nf], z(), z(), Vec::new(), 20.0, fixed);
    h.set_made(vec![q0 - 20.0 * qt; ne], vec![qt; ne]);
    h
}

#[test]
fn heat_that_grows_with_temperature() {
    // a bar 100 long, its sides sealed and both ends held at 20 °C: θ'' + (qt/k)·θ = −q0/k, so
    // θ = (q0/qt)·(cos(m·(x − 50))/cos(50·m) − 1), m² = qt/k (3% over the 3.125 K it would rise without qt)
    let m = box_model([0.0, 0.0, 0.0], [100.0, 10.0, 10.0], 5.0, 1.0, 0.3);
    let (q0, qt, k) = (1e-3, 1e-5, 0.4);
    let mut h = growing(&m, q0, qt, &|p| p[0] < 1e-9 || p[0] > 100.0 - 1e-9);
    let s = h.steady(&m.t, &vec![20.0; m.t.nodes()], 1e-12, 500);
    let mm = (qt / k).sqrt();
    let exact = |x: f64| (q0 / qt) * ((mm * (x - 50.0)).cos() / (50.0 * mm).cos() - 1.0);
    let mut worst: f64 = 0.0;
    for (v, p) in m.t.x.iter().enumerate() {
        worst = worst.max((s.temps[v] - 20.0 - exact(p[0])).abs());
    }
    let mid = exact(50.0);
    println!("heat that grows: middle {mid:.5} K over 20 °C, worst {worst:.2e} K off");
    assert!(worst < 1e-6 * mid, "the cosine within a millionth: {worst}");
    // what it makes, at the temperatures it reaches, all leaves through the held ends
    let b = h.balance(&m.t, &s.temps);
    // (∫cos(m·(x − 50)) dx over the bar: 2·sin(50·m)/m)
    let made = q0 * 10000.0 + qt * 100.0 * (q0 / qt) * (2.0 * (50.0 * mm).tan() / mm - 100.0);
    assert!((b[0] / made - 1.0).abs() < 1e-6, "made {} against {made}", b[0]);
    assert!((b[3] / b[0] - 1.0).abs() < 1e-9, "into the held ends {} of {}", b[3], b[0]);
}

#[test]
fn sealed_block_warming_by_heat_that_grows() {
    // a sealed copper block making q0 + qt·θ: ρc·θ' = q0 + qt·θ, θ = (q0/qt)·(exp(qt·t/ρc) − 1); over one e-fold
    let m = box_model([0.0, 0.0, 0.0], [20.0, 20.0, 20.0], 5.0, 1.0, 0.3);
    let (q0, qt, rc) = (1e-3, 1e-5, 3.45e-3);
    let mut h = growing(&m, q0, qt, &|_| false);
    let end = rc / qt;
    let stops = [0.25, 0.5, 0.75, 1.0];
    let mut w = h.warm_begin(&m.t, end, 20.0, 1e-3);
    w.stops = stops.iter().map(|f| f * end).collect();
    let exact = |t: f64| (q0 / qt) * ((qt * t / rc).exp() - 1.0);
    let mut worst: f64 = 0.0;
    let mut seen = 0;
    loop {
        let more = h.warm_step(&m.t, &mut w, 1e-12, 500);
        if stops.iter().any(|f| (f * end - w.t).abs() < 1e-9 * end) {
            seen += 1;
            let got = w.temps().iter().sum::<f64>() / w.temps().len() as f64 - 20.0;
            worst = worst.max((got / exact(w.t) - 1.0).abs());
        }
        if !more {
            break;
        }
    }
    println!("sealed block: {} steps ({} taken again), worst {worst:.2e} of the rise ({:.3} K at the end)", w.steps, w.rejected, exact(end));
    assert_eq!(seen, stops.len());
    assert!(worst < 2e-3, "the exponential within 0.2%: {worst}");
}
