//! Thermal stress against the textbook: a bar let grow free (α·ΔT·L, no stress) and held at both ends (−E·α·ΔT, and
//! s times it with its moduli s times as stiff); a plate warmed linearly through its thickness, which bends into a
//! sphere with no stress at all (the field exact to the solve's tolerance); and a bimetal strip of two metals glued,
//! meshed apart, against Timoshenko's curvature and its stresses either side of the glue.

use super::tests::{box_model, joined_solve};
use super::study::Model;
use super::tet10::Tet10;

const E: f64 = 200000.0;
const NU: f64 = 0.3;
const ALPHA: f64 = 12e-6;

/// Solves the model held where `held` says (3 a node) under its free strain's load alone: the movements.
fn solve(m: &mut Model, held: Vec<bool>, tol: f64) -> Vec<f64> {
    let n = 3 * m.t.nodes();
    let mut b = vec![0.0; n];
    m.t.warm_load(&mut b);
    for (bi, &h) in b.iter_mut().zip(&held) {
        if h {
            *bi = 0.0;
        }
    }
    m.hold(held);
    m.start(&b, &vec![0.0; n], tol, 4000);
    while m.step(10) {}
    let (it, res, ok, u) = m.state().unwrap();
    assert!(ok, "{it} iterations, residual {res}");
    u.to_vec()
}

/// The largest difference of any stress component from `want` (at the middle, a corner and an edge's middle of each
/// element).
fn stress_off(t: &Tet10, u: &[f64], want: [f64; 6]) -> f64 {
    let mut off = 0.0f64;
    for k in 0..t.el.len() {
        for l in [[0.25; 4], [1.0, 0.0, 0.0, 0.0], [0.0, 0.5, 0.5, 0.0]] {
            let s = t.stress_at(k, l, u);
            for c in 0..6 {
                off = off.max((s[c] - want[c]).abs());
            }
        }
    }
    off
}

#[test]
fn a_bar_warmed_grows_free_and_pushes_when_held() {
    // steel 100 × 10 × 10 warmed by 50 K on rollers (the faces x, y, z = 0 held square to themselves): it grows
    // α·ΔT·L and carries nothing; held at both ends it pushes E·α·ΔT on them all along it; and with every element
    // twice as stiff, twice that
    let dt = 50.0;
    let mut m = box_model([0.0, 0.0, 0.0], [100.0, 10.0, 10.0], 2.5, E, NU);
    let nn = m.t.nodes();
    let temps: Vec<f64> = vec![20.0 + dt; nn];
    let ne = m.t.el.len();
    m.t.set_warm(&temps, &vec![ALPHA; ne], 20.0);
    let rollers = |m: &Model, both: bool| -> Vec<bool> {
        let mut held = vec![false; 3 * nn];
        for (i, x) in m.t.x.iter().enumerate() {
            if x[0].abs() < 1e-9 || (both && (x[0] - 100.0).abs() < 1e-9) {
                held[3 * i] = true;
            }
            if x[1].abs() < 1e-9 {
                held[3 * i + 1] = true;
            }
            if x[2].abs() < 1e-9 {
                held[3 * i + 2] = true;
            }
        }
        held
    };
    let push = E * ALPHA * dt;
    let held = rollers(&m, false);
    let u = solve(&mut m, held, 1e-12);
    let mut worst: f64 = 0.0;
    for (i, x) in m.t.x.iter().enumerate() {
        for d in 0..3 {
            worst = worst.max((u[3 * i + d] - ALPHA * dt * x[d]).abs());
        }
    }
    let free = stress_off(&m.t, &u, [0.0; 6]);
    println!("bar let grow: movement off α·ΔT·x by {:.1e} of its {:.4} mm, stress by {:.1e} of E·α·ΔT", worst / (ALPHA * dt * 100.0), ALPHA * dt * 100.0, free / push);
    assert!(worst < 1e-8 * ALPHA * dt * 100.0, "the bar grows α·ΔT·x: off by {worst}");
    assert!(free < 1e-8 * push, "a bar let grow carries nothing: {free}");
    for s in [1.0, 2.0] {
        m.t.set_moduli(vec![s * E; ne]);
        let held = rollers(&m, true);
        let u = solve(&mut m, held, 1e-12);
        let off = stress_off(&m.t, &u, [-s * push, 0.0, 0.0, 0.0, 0.0, 0.0]);
        let ns = m.t.nodal_stress(&u);
        let nodal = ns.iter().map(|r| (r[0] + s * push).abs()).fold(0.0f64, f64::max);
        println!("bar held at both ends, moduli ×{s}: stress off −E·α·ΔT ({:.1} MPa) by {:.1e} of it in the elements, {:.1e} at the nodes", s * push, off / (s * push), nodal / (s * push));
        assert!(off < 1e-8 * s * push, "held, it pushes E·α·ΔT: off by {off}");
        assert!(nodal < 1e-8 * s * push, "and so at the nodes: off by {nodal}");
    }
    // taken off, nothing
    m.t.set_warm(&temps, &[], 20.0);
    let mut b = vec![0.0; 3 * nn];
    m.t.warm_load(&mut b);
    assert!(b.iter().all(|&v| v == 0.0));
}

#[test]
fn a_plate_warmed_linearly_through_bends_unstressed() {
    // a plate 100 × 20 × 4 warmed 10 K a mm through its thickness, held only against moving off as a whole (a corner
    // fully, the next along x across, the next along y up): it bends into the sphere κ = α·G with no stress at all,
    // its movement the exact quadratic (u = α·G·(x·z, y·z, (z² − x² − y²)/2) and the turn the holds give)
    let g = 10.0;
    let (lx, ly, lz) = (100.0, 20.0, 4.0);
    let mut m = box_model([0.0, 0.0, 0.0], [lx, ly, lz], 2.0, E, NU);
    let nn = m.t.nodes();
    let temps: Vec<f64> = m.t.x.iter().map(|p| 20.0 + g * p[2]).collect();
    let ne = m.t.el.len();
    m.t.set_warm(&temps, &vec![ALPHA; ne], 20.0);
    let at = |p: [f64; 3]| m.t.x.iter().position(|x| (0..3).all(|d| (x[d] - p[d]).abs() < 1e-9)).expect("a corner node");
    let (a, b, c) = (at([0.0, 0.0, 0.0]), at([lx, 0.0, 0.0]), at([0.0, ly, 0.0]));
    let mut held = vec![false; 3 * nn];
    held[3 * a..3 * a + 3].fill(true);
    held[3 * b + 1] = true;
    held[3 * b + 2] = true;
    held[3 * c + 2] = true;
    let u = solve(&mut m, held, 1e-13);
    // the exact field with the turn ω = α·G·(ly/2, −lx/2, 0) that keeps b and c where they are held
    let k = ALPHA * g;
    let om = [k * ly / 2.0, -k * lx / 2.0, 0.0];
    let exact = |p: &[f64; 3]| {
        let (x, y, z) = (p[0], p[1], p[2]);
        [k * x * z + om[1] * z - om[2] * y, k * y * z + om[2] * x - om[0] * z, k * (z * z - x * x - y * y) / 2.0 + om[0] * y - om[1] * x]
    };
    let mut worst: f64 = 0.0;
    for (i, p) in m.t.x.iter().enumerate() {
        let w = exact(p);
        for d in 0..3 {
            worst = worst.max((u[3 * i + d] - w[d]).abs());
        }
    }
    let scale = k * (lx * lx + ly * ly) / 8.0;
    let off = stress_off(&m.t, &u, [0.0; 6]);
    let ns = m.t.nodal_stress(&u);
    let nodal = ns.iter().map(|r| r.iter().fold(0.0f64, |a, v| a.max(v.abs()))).fold(0.0f64, f64::max);
    let held_push = E * ALPHA * g * lz / (1.0 - 2.0 * NU);
    println!("plate warmed linearly through: {ne} elements; movement off the sphere by {:.1e} of its {scale:.4} mm bulge, stress {:.1e} and {:.1e} at the nodes (of the {held_push:.0} MPa it would push held)", worst / scale, off / held_push, nodal / held_push);
    assert!(worst < 1e-7 * scale, "the exact sphere: off by {worst}");
    assert!(off < 1e-7 * held_push && nodal < 1e-7 * held_push, "no stress: {off} and {nodal}");
}

/// Timoshenko's curvature of a bimetal strip (1925): layer 1 below, t1 thick, modulus e1 and expansion a1; layer 2
/// above; warmed by dt. 1/ρ = 6·(a2 − a1)·ΔT·(1 + m)² / (h·(3·(1 + m)² + (1 + m·n)·(m² + 1/(m·n)))), m = t1/t2, n = e1/e2.
pub fn timoshenko(t1: f64, t2: f64, e1: f64, e2: f64, a1: f64, a2: f64, dt: f64) -> f64 {
    let (m, n, h) = (t1 / t2, e1 / e2, t1 + t2);
    6.0 * (a2 - a1) * dt * (1.0 + m).powi(2) / (h * (3.0 * (1.0 + m).powi(2) + (1.0 + m * n) * (m * m + 1.0 / (m * n))))
}

#[test]
fn a_bimetal_strip_bends_as_timoshenko_says() {
    // steel (12e-6) under brass (19e-6), 1 mm each, 60 × 12, glued and meshed apart at unlike spacings, warmed 100 K
    // and held only against moving off as a whole: it curls into a sphere (a plate's moduli E/(1 − ν), the same
    // ratio with one ν: Timoshenko's curvature both ways) away from its edges, the steel's bottom face fitted by a
    // quadratic over the middle; and the stress either side of the glue as the strip's stretch and bend give it
    let (lx, ly, t1, t2, dt) = (60.0, 12.0, 1.0, 1.0, 100.0);
    let (e1, a1, e2, a2) = (200000.0, 12e-6, 100000.0, 19e-6);
    let want = timoshenko(t1, t2, e1, e2, a1, a2, dt);
    for (h1, h2) in [(1.0, 0.9), (0.7, 0.6)] {
        let mut lo = box_model([0.0, 0.0, 0.0], [lx, ly, t1], h1, e1, NU);
        let mut hi = box_model([0.0, 0.0, t1], [lx, ly, t1 + t2], h2, e2, NU);
        for (m, a) in [(&mut lo, a1), (&mut hi, a2)] {
            let temps = vec![20.0 + dt; m.t.nodes()];
            let ne = m.t.el.len();
            m.t.set_warm(&temps, &vec![a; ne], 20.0);
        }
        let (n1, n2) = (lo.t.nodes(), hi.t.nodes());
        let at = |p: [f64; 3]| lo.t.x.iter().position(|x| (0..3).all(|d| (x[d] - p[d]).abs() < 1e-9)).expect("a corner node");
        let (a, b, c) = (at([0.0, 0.0, 0.0]), at([lx, 0.0, 0.0]), at([0.0, ly, 0.0]));
        let mut held = vec![false; 3 * (n1 + n2)];
        held[3 * a..3 * a + 3].fill(true);
        held[3 * b + 1] = true;
        held[3 * b + 2] = true;
        held[3 * c + 2] = true;
        let mut f = vec![0.0; 3 * (n1 + n2)];
        lo.t.warm_load(&mut f[..3 * n1]);
        hi.t.warm_load(&mut f[3 * n1..]);
        for (fi, &h) in f.iter_mut().zip(&held) {
            if h {
                *fi = 0.0;
            }
        }
        let (_, u, it) = joined_solve(&[&lo, &hi], held, &f, 1e-12);
        // the bottom face's lift over the middle (2 mm and more in from the edges), fitted by a quadratic in x and y
        let mut ata = [[0.0f64; 6]; 6];
        let mut atb = [0.0f64; 6];
        let mut count = 0;
        for (i, p) in lo.t.x.iter().enumerate() {
            if p[2].abs() > 1e-9 || p[0] < 6.0 || p[0] > lx - 6.0 || p[1] < 4.0 || p[1] > ly - 4.0 {
                continue;
            }
            let row = [1.0, p[0], p[1], p[0] * p[0], p[0] * p[1], p[1] * p[1]];
            for r in 0..6 {
                for s in 0..6 {
                    ata[r][s] += row[r] * row[s];
                }
                atb[r] += row[r] * u[3 * i + 2];
            }
            count += 1;
        }
        let c = solve6(ata, atb);
        let (kx, ky) = (-2.0 * c[3], -2.0 * c[5]);
        // the stretch e0 and bend κ of the strip as plates: ∫E'·(e0 + κ·z − α·ΔT)·(1, z) dz = 0 over both layers
        let ep = |e: f64| e / (1.0 - NU);
        let layers = [(0.0, t1, ep(e1), a1), (t1, t1 + t2, ep(e2), a2)];
        let mut mat = [[0.0f64; 2]; 2];
        let mut rhs = [0.0f64; 2];
        for &(z0, z1, e, a) in &layers {
            let (i0, i1, i2) = (z1 - z0, (z1 * z1 - z0 * z0) / 2.0, (z1 * z1 * z1 - z0 * z0 * z0) / 3.0);
            mat[0][0] += e * i0;
            mat[0][1] += e * i1;
            mat[1][0] += e * i1;
            mat[1][1] += e * i2;
            rhs[0] += e * a * dt * i0;
            rhs[1] += e * a * dt * i1;
        }
        let det = mat[0][0] * mat[1][1] - mat[0][1] * mat[1][0];
        let (e0, kap) = ((rhs[0] * mat[1][1] - mat[0][1] * rhs[1]) / det, (mat[0][0] * rhs[1] - mat[1][0] * rhs[0]) / det);
        // (the lift is −κ·(x² + y²)/2 for a bend that stretches the top: κ > 0 here, the brass above growing more)
        let (s_lo, s_hi) = (ep(e1) * (e0 + kap * t1 - a1 * dt), ep(e2) * (e0 + kap * t1 - a2 * dt));
        // the stress either side of the glue, at the middle of the strip: from the elements there
        let mid = |m: &Model, off: usize| -> f64 {
            let us = &u[3 * off..3 * (off + m.t.nodes())];
            let ns = m.t.nodal_stress(us);
            let (mut s, mut n) = (0.0, 0.0);
            for (i, p) in m.t.x.iter().enumerate() {
                if (p[2] - t1).abs() < 1e-9 && (p[0] - lx / 2.0).abs() < 6.0 && (p[1] - ly / 2.0).abs() < 2.0 {
                    s += ns[i][0];
                    n += 1.0;
                }
            }
            s / n
        };
        let (g_lo, g_hi) = (mid(&lo, 0), mid(&hi, n1));
        println!(
            "bimetal strip (spacings {h1} and {h2}): {} + {} elements, {it} iterations; curvature {:.6e} along and {:.6e} across ({count} nodes fitted) against Timoshenko's {want:.6e} ({:+.1e}, {:+.1e}); its own plate balance {kap:.6e}; stress at the glue {g_lo:.4} and {g_hi:.4} MPa against {s_lo:.4} and {s_hi:.4}",
            lo.t.el.len(),
            hi.t.el.len(),
            kx,
            ky,
            kx / want - 1.0,
            ky / want - 1.0
        );
        assert!((kap / want - 1.0).abs() < 1e-12, "one ν: the plate's balance is Timoshenko's");
        assert!((kx / want - 1.0).abs() < 1e-4, "curvature along: {kx} against {want}");
        assert!((ky / want - 1.0).abs() < 1e-4, "curvature across: {ky} against {want}");
        assert!((g_lo / s_lo - 1.0).abs() < 1e-4 && (g_hi / s_hi - 1.0).abs() < 1e-4, "the stress at the glue: {g_lo} and {g_hi} against {s_lo} and {s_hi}");
    }
}

/// x for a·x = b (6 × 6, by elimination with the largest pivot).
fn solve6(mut a: [[f64; 6]; 6], mut b: [f64; 6]) -> [f64; 6] {
    for c in 0..6 {
        let p = (c..6).max_by(|&i, &j| a[i][c].abs().total_cmp(&a[j][c].abs())).unwrap();
        a.swap(c, p);
        b.swap(c, p);
        for r in c + 1..6 {
            let f = a[r][c] / a[c][c];
            for k in c..6 {
                a[r][k] -= f * a[c][k];
            }
            b[r] -= f * b[c];
        }
    }
    let mut x = [0.0; 6];
    for c in (0..6).rev() {
        let s: f64 = (c + 1..6).map(|k| a[c][k] * x[k]).sum();
        x[c] = (b[c] - s) / a[c][c];
    }
    x
}
