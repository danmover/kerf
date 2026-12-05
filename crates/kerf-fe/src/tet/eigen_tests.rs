//! The eigen search (eigen.rs) on quadratic tetrahedra: the mass, natural frequencies of a cantilever against beam
//! theory, and an Euler column's buckling load, found among the forward modes only.

use super::eigen::{ritz, sym_eigen, Lobpcg};
use super::study::Model;
use super::tests::box_model;
use super::stuff::NONE;

const E: f64 = 210_000.0;
const NU: f64 = 0.3;
/// steel, t/mm³
const RHO: f64 = 7.85e-9;

#[test]
fn jacobi_finds_a_symmetric_matrix_eigenpairs() {
    let n = 7;
    let mut a = vec![0.0; n * n];
    let mut seed = 7u64;
    for i in 0..n {
        for j in i..n {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            let v = ((seed >> 11) as f64 / (1u64 << 53) as f64) - 0.5;
            a[i * n + j] = v;
            a[j * n + i] = v;
        }
    }
    let (vals, vecs) = sym_eigen(&a, n);
    for j in 0..n {
        if j > 0 {
            assert!(vals[j] >= vals[j - 1]);
        }
        for i in 0..n {
            let av: f64 = (0..n).map(|c| a[i * n + c] * vecs[c * n + j]).sum();
            assert!((av - vals[j] * vecs[i * n + j]).abs() < 1e-12, "pair {j}, row {i}");
        }
    }
    // the Ritz step with B the identity gives the same values
    let mut b = vec![0.0; n * n];
    for i in 0..n {
        b[i * n + i] = 1.0;
    }
    let (th, _) = ritz(&a, &b, n, 3).unwrap();
    for j in 0..3 {
        assert!((th[j] - vals[j]).abs() < 1e-12);
    }
}

#[test]
fn lobpcg_finds_the_smallest_behind_larger_ones_of_the_other_sign() {
    // θ: one at −1 (a forward buckling mode, small), the rest from 0.01 up to 50 (backward ones, far larger): the
    // smallest is found, not the largest in size
    let n = 3000;
    let d: Vec<f64> = (0..n).map(|i| if i == 1234 { -1.0 } else { 0.01 + 50.0 * (i as f64 / n as f64).powi(2) }).collect();
    let held = vec![false; n];
    let mut a = |x: &[f64], y: &mut [f64]| {
        for i in 0..x.len() {
            y[i] = d[i] * x[i];
        }
    };
    let mut b = |x: &[f64], y: &mut [f64]| y.copy_from_slice(x);
    let mut t = |x: &[f64], y: &mut [f64]| y.copy_from_slice(x);
    let mut l = Lobpcg::start(n, 1, 3, &[], &mut a, &mut b, &mut t, &held, 1e-8, 300, true);
    while l.step(&mut a, &mut b, &mut t, &held) {}
    println!("smallest θ {:.12} in {} steps, residual {:.1e}", l.theta[0], l.it, l.res[0]);
    assert!(l.converged());
    assert!((l.theta[0] + 1.0).abs() < 1e-10);
}

/// A steel box cantilever (x from 0 to len, a square side across), held at x = 0, meshed at lattice h.
fn cantilever(len: f64, side: f64, h: f64) -> Model {
    let mut m = box_model([0.0, 0.0, 0.0], [len, side, side], h, E, NU);
    let nn = m.t.nodes();
    let mut held = vec![false; 3 * nn];
    for k in 0..m.t.faces.len() {
        if m.face[k] != NONE && m.t.faces[k][..3].iter().all(|&v| m.t.x[v as usize][0].abs() < 1e-9) {
            for &v in &m.t.faces[k] {
                for c in 0..3 {
                    held[3 * v as usize + c] = true;
                }
            }
        }
    }
    m.hold(held);
    m
}

#[test]
fn the_mass_is_the_parts() {
    let m = box_model([0.0, 0.0, 0.0], [40.0, 10.0, 10.0], 2.5, E, NU);
    let n = 3 * m.t.nodes();
    let rho = vec![RHO; m.t.el.len()];
    for d in 0..3 {
        let x: Vec<f64> = (0..n).map(|i| if i % 3 == d { 1.0 } else { 0.0 }).collect();
        let mut y = vec![0.0; n];
        m.mass_apply(&rho, &x, &mut y);
        let total: f64 = x.iter().zip(&y).map(|(a, b)| a * b).sum();
        assert!((total / (RHO * 4000.0) - 1.0).abs() < 1e-12, "axis {d}: {total}");
    }
}

/// A Timoshenko cantilever's bending frequencies (Hz), from a fine one-dimensional model (linear elements, shear taken
/// at their middles, consistent mass with the sections' turning inertia), two meshes' answers extrapolated (Richardson,
/// the error falling as the square of the element's length): the reference the solid's bending is held to.
fn timoshenko(len: f64, area: f64, i: f64, kappa: f64, modes: usize) -> Vec<f64> {
    let g = E / (2.0 * (1.0 + NU));
    let solve = |ne: usize| -> Vec<f64> {
        let n = 2 * ne;
        let l = len / ne as f64;
        let mut k = vec![0.0; n * n];
        let mut m = vec![0.0; n * n];
        // dofs: node j (1..=ne) has w at 2(j−1), ψ at 2(j−1)+1; node 0 held
        let dof = |node: usize, c: usize| if node == 0 { None } else { Some(2 * (node - 1) + c) };
        for e in 0..ne {
            let d = [dof(e, 0), dof(e, 1), dof(e + 1, 0), dof(e + 1, 1)];
            let bs = [-1.0 / l, -0.5, 1.0 / l, -0.5];
            let mut ke = [[0.0; 4]; 4];
            let mut me = [[0.0; 4]; 4];
            for a in 0..4 {
                for b in 0..4 {
                    ke[a][b] = kappa * g * area * l * bs[a] * bs[b];
                }
            }
            let eil = E * i / l;
            ke[1][1] += eil;
            ke[3][3] += eil;
            ke[1][3] -= eil;
            ke[3][1] -= eil;
            for (a, b, c) in [(0, 2, RHO * area * l / 6.0), (1, 3, RHO * i * l / 6.0)] {
                me[a][a] += 2.0 * c;
                me[b][b] += 2.0 * c;
                me[a][b] += c;
                me[b][a] += c;
            }
            for a in 0..4 {
                for b in 0..4 {
                    if let (Some(p), Some(q)) = (d[a], d[b]) {
                        k[p * n + q] += ke[a][b];
                        m[p * n + q] += me[a][b];
                    }
                }
            }
        }
        // Cholesky of M, then L⁻¹·K·L⁻ᵀ
        let mut lc = vec![0.0; n * n];
        for r in 0..n {
            for c in 0..=r {
                let mut v = m[r * n + c];
                for q in 0..c {
                    v -= lc[r * n + q] * lc[c * n + q];
                }
                lc[r * n + c] = if r == c { v.sqrt() } else { v / lc[c * n + c] };
            }
        }
        let fwd = |b: &mut [f64], stride: usize, col: usize| {
            for r in 0..n {
                let mut v = b[r * stride + col];
                for q in 0..r {
                    v -= lc[r * n + q] * b[q * stride + col];
                }
                b[r * stride + col] = v / lc[r * n + r];
            }
        };
        let mut c1 = k.clone();
        for col in 0..n {
            fwd(&mut c1, n, col);
        }
        let mut c2 = vec![0.0; n * n];
        for r in 0..n {
            for c in 0..n {
                c2[r * n + c] = c1[c * n + r];
            }
        }
        for col in 0..n {
            fwd(&mut c2, n, col);
        }
        let (vals, _) = sym_eigen(&c2, n);
        vals[..modes].iter().map(|&w2| w2.sqrt() / (2.0 * std::f64::consts::PI)).collect()
    };
    let (a, b) = (solve(60), solve(120));
    a.iter().zip(&b).map(|(x, y)| (4.0 * y - x) / 3.0).collect()
}

#[test]
fn a_cantilever_rings_at_its_beam_frequencies() {
    // 200 long, 10 square, held at one end: its three bending pairs (either way across alike) against a Timoshenko
    // beam's (Cowper's shear coefficient for a rectangle, 10(1 + ν)/(12 + 11ν)), its twist against Saint-Venant's
    // (a square's J = 0.1406·a⁴, the section's polar inertia a⁴/6) and its stretch against a rod's, 1/(4L)·√(E/ρ)
    let (len, a): (f64, f64) = (200.0, 10.0);
    let mut m = cantilever(len, a, 2.5);
    let ne = m.t.el.len();
    let n = 3 * m.t.nodes();
    let i = a.powi(4) / 12.0;
    let beam = timoshenko(len, a * a, i, 10.0 * (1.0 + NU) / (12.0 + 11.0 * NU), 3);
    let stretch = (E / RHO).sqrt() / (4.0 * len);
    let g = E / (2.0 * (1.0 + NU));
    let twist = (g * 0.1406 * a.powi(4) / (RHO * a.powi(4) / 6.0)).sqrt() / (4.0 * len);
    let rho = vec![RHO; ne];
    let t0 = std::time::Instant::now();
    m.modes_start(rho.clone(), None, 10, &[], 1e-4, 300);
    while m.eig_step(1) {}
    let (it, res, ok, th) = m.eig_state().unwrap();
    println!("cantilever: {ne} elements, {n} unknowns, {it} steps ({:.2} s), residual {res:.1e}", t0.elapsed().as_secs_f64());
    assert!(ok, "{it} steps, residual {res}");
    let f: Vec<f64> = th.iter().map(|&w2| w2.max(0.0).sqrt() / (2.0 * std::f64::consts::PI)).collect();
    // each shape's likeness to a twist about the bar's axis, and to a stretch along it (mass-weighted)
    let axis = [a / 2.0, a / 2.0];
    let field = |twist: bool| -> Vec<f64> {
        let mut v = vec![0.0; n];
        for (k, p) in m.t.x.iter().enumerate() {
            if twist {
                v[3 * k + 1] = -(p[2] - axis[1]);
                v[3 * k + 2] = p[1] - axis[0];
            } else {
                v[3 * k] = 1.0;
            }
        }
        v
    };
    let like = |phi: &[f64], v: &[f64]| {
        let mut y = vec![0.0; n];
        m.mass_apply(&rho, v, &mut y);
        let pv: f64 = phi.iter().zip(&y).map(|(a, b)| a * b).sum();
        let vv: f64 = v.iter().zip(&y).map(|(a, b)| a * b).sum();
        pv * pv / vv
    };
    let (tw, st) = (field(true), field(false));
    let mut bends = Vec::new();
    let (mut ftwist, mut fstretch) = (None, None);
    // each mode's participation along x, y and z (φᵀ·M·r), and the mass that moves with the supports along each
    let (mr, along) = m.mass_along(&rho);
    let total = RHO * len * a * a;
    println!("  moving mass along x, y, z: {:.6}, {:.6}, {:.6} of the bar's", along[0] / total, along[1] / total, along[2] / total);
    let mut gam = Vec::new();
    for j in 0..10 {
        let phi = m.eig_vector(j).unwrap();
        let (ct, cs) = (like(&phi, &tw), like(&phi, &st));
        let g: Vec<f64> = (0..3).map(|d| phi.iter().zip(&mr[d * n..(d + 1) * n]).map(|(a, b)| a * b).sum::<f64>()).collect();
        println!("  mode {}: {:.3} Hz, like a twist {ct:.3}, a stretch {cs:.3}, effective mass shares {:.4} {:.4} {:.4}", j + 1, f[j], g[0] * g[0] / along[0], g[1] * g[1] / along[1], g[2] * g[2] / along[2]);
        gam.push(g);
        if ct > 0.5 {
            ftwist = Some(f[j]);
        } else if cs > 0.5 {
            fstretch = Some((f[j], j));
        } else {
            bends.push((f[j], j));
        }
    }
    // the supports hold the end face's nodes: all of the bar's mass moves with them but that face's own share
    for d in 0..3 {
        assert!(along[d] < total && along[d] > 0.98 * total, "moving mass along {d}: {} of {total}", along[d]);
    }
    // a cantilever's bending pairs move 0.6131, 0.1883 and 0.0647 of its mass (Euler–Bernoulli), each pair alike
    // either way across (summed over the pair, which may lean any way between y and z); its stretch 8/π²
    for (q, want) in [0.6131, 0.1883, 0.0647].iter().enumerate() {
        for d in 1..3 {
            let got: f64 = bends[2 * q..2 * q + 2].iter().map(|&(_, j)| gam[j][d] * gam[j][d]).sum::<f64>() / along[d];
            println!("  bending pair {} along {}: {got:.4} of the moving mass against {want}", q + 1, ["x", "y", "z"][d]);
            assert!((got / want - 1.0).abs() < 0.03, "bending pair {} along {d}: {got} against {want}", q + 1);
        }
    }
    let (_, js) = fstretch.expect("a stretch among the first ten");
    let got = gam[js][0] * gam[js][0] / along[0];
    let want = 8.0 / std::f64::consts::PI.powi(2);
    println!("  stretch along x: {got:.4} of the moving mass against 8/π² {want:.4}");
    assert!((got / want - 1.0).abs() < 0.01);
    let bends: Vec<f64> = bends.iter().map(|b| b.0).collect();
    let fstretch = fstretch.map(|b| b.0);
    for (q, &fb) in bends.iter().take(6).enumerate() {
        let want = beam[q / 2];
        println!("  bending {}: {fb:.3} Hz against Timoshenko's {want:.3} ({:+.3}%)", q + 1, 100.0 * (fb / want - 1.0));
        assert!((fb / want - 1.0).abs() < 0.004, "bending {}: {fb} against {want}", q + 1);
    }
    let (ft, fs) = (ftwist.expect("a twist among the first ten"), fstretch.expect("a stretch among the first ten"));
    println!("  twist {ft:.2} Hz against {twist:.2} ({:+.3}%), stretch {fs:.2} against {stretch:.2} ({:+.3}%)", 100.0 * (ft / twist - 1.0), 100.0 * (fs / stretch - 1.0));
    // the held end keeps its section from warping, which stiffens the twist a little
    assert!((ft / twist - 1.0).abs() < 0.01);
    assert!((fs / stretch - 1.0).abs() < 0.003);
    // each shape mass-normal
    let phi = m.eig_vector(0).unwrap();
    let mut y = vec![0.0; n];
    m.mass_apply(&rho, &phi, &mut y);
    let mn: f64 = phi.iter().zip(&y).map(|(a, b)| a * b).sum();
    assert!((mn - 1.0).abs() < 1e-8, "φᵀMφ {mn}");
}

#[test]
fn the_kept_geometric_stiffness_is_the_one_worked_out() {
    // a bar held at one end, pushed and bent at the other: K_G kept element by element (in 4-byte numbers, on the
    // movements' differences) against worked out each time, and a part moving bodily free of it exactly
    let mut m = cantilever(60.0, 10.0, 2.5);
    let nn = m.t.nodes();
    let mut b = vec![0.0; 3 * nn];
    for (i, p) in m.t.x.iter().enumerate() {
        if (p[0] - 60.0).abs() < 1e-9 {
            b[3 * i] = -10.0;
            b[3 * i + 2] = 3.0;
        }
    }
    m.start(&b, &vec![0.0; 3 * nn], 1e-10, 2000);
    while m.step(20) {}
    let u = m.state().unwrap().3.to_vec();
    let sig = m.t.corner_stresses(&u);
    let g = m.t.geometric_blocks(&sig);
    let mut seed = 7u64;
    let x: Vec<f64> = (0..3 * nn).map(|_| {
        seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        (seed >> 11) as f64 / (1u64 << 53) as f64 - 0.5
    }).collect();
    let (mut y1, mut y2) = (vec![0.0; 3 * nn], vec![0.0; 3 * nn]);
    m.t.geometric_apply(&sig, &x, &mut y1);
    m.t.geometric_apply_blocks(&g, &x, &mut y2);
    let (d, n): (f64, f64) = y1.iter().zip(&y2).fold((0.0, 0.0), |(d, n), (a, b)| (d + (a - b) * (a - b), n + a * a));
    println!("kept against worked out: {:.1e} of its size", (d / n).sqrt());
    assert!((d / n).sqrt() < 1e-6);
    for axis in 0..3 {
        let r: Vec<f64> = (0..3 * nn).map(|i| if i % 3 == axis { 1.0 } else { 0.0 }).collect();
        m.t.geometric_apply_blocks(&g, &r, &mut y2);
        assert!(y2.iter().all(|&v| v == 0.0), "moving bodily along {axis}");
    }
}

#[test]
fn an_euler_column_buckles_forward_and_not_pulled() {
    // 10 square, 200 tall, held at its foot, 1000 N on its top: pushed it buckles at P = π²EI/(4L²) (Timoshenko and
    // Gere), either way across alike; pulled nothing buckles, and the loads reversed (pushing it) buckle it there
    let (len, a, p): (f64, f64, f64) = (200.0, 10.0, 1000.0);
    let want = std::f64::consts::PI.powi(2) * E * a.powi(4) / 12.0 / (4.0 * len * len) / p;
    for pull in [false, true] {
        let mut m = cantilever(len, a, 2.5);
        let nn = m.t.nodes();
        let mut b = vec![0.0; 3 * nn];
        for k in 0..m.t.faces.len() {
            let f = m.t.faces[k];
            if m.face[k] != NONE && f[..3].iter().all(|&v| (m.t.x[v as usize][0] - len).abs() < 1e-9) {
                let (pa, pb, pc) = (m.t.x[f[0] as usize], m.t.x[f[1] as usize], m.t.x[f[2] as usize]);
                let area = 0.5 * ((pb[1] - pa[1]) * (pc[2] - pa[2]) - (pb[2] - pa[2]) * (pc[1] - pa[1])).abs();
                for &v in &f[3..] {
                    b[3 * v as usize] += if pull { 1.0 } else { -1.0 } * p / (a * a) * area / 3.0;
                }
            }
        }
        m.start(&b, &vec![0.0; 3 * nn], 1e-10, 2000);
        while m.step(20) {}
        let u = m.state().unwrap().3.to_vec();
        let t0 = std::time::Instant::now();
        m.buckle_start(&u, false, 2, &[], 1e-4, 200, 1000.0);
        while m.eig_step(1) {}
        let (it, res, ok, th) = m.eig_state().unwrap();
        let lam: Vec<f64> = th.iter().map(|&t| -1.0 / t).collect();
        println!("column {}: θ {th:?}, factors {lam:?} against {want:.4} ({it} steps, {:.2} s, residual {res:.1e})", if pull { "pulled" } else { "pushed" }, t0.elapsed().as_secs_f64());
        assert!(ok);
        if pull {
            // nothing below a thousand times the loads: θ above −1/1000, found in the fewest steps the search takes
            assert!(th.iter().all(|&t| t > -1e-3), "{th:?}");
            assert!(it <= super::study::BUCKLE_STEPS + 1, "{it} steps");
            m.buckle_start(&u, true, 1, &[], 1e-4, 200, 1000.0);
            while m.eig_step(1) {}
            let (it, _, ok, th) = m.eig_state().unwrap();
            println!("  reversed: factor {:.4} ({it} steps)", -1.0 / th[0]);
            assert!(ok && (-1.0 / th[0] / want - 1.0).abs() < 0.005);
        } else {
            // within 0.5% of Euler's (the column's shear takes a little off it)
            for &l in &lam {
                assert!((l / want - 1.0).abs() < 0.005, "{l} against {want}");
            }
        }
    }
}

#[test]
fn a_bar_glued_from_two_pieces_rings_and_buckles_as_one() {
    // the cantilever of a_cantilever_rings_at_its_beam_frequencies in two halves meshed apart (the outer half finer,
    // so its nodes on the joint follow the inner half's faces), glued: its modes and its moving mass as the one-piece
    // bar's, and pushed at its end, its buckling load Euler's and its first frequency under that push lowered as the
    // load's share of the buckling load says (f² ≈ f0²·(1 − P/Pcr))
    use super::joined::Joined;
    use super::tet10::Tet10;
    let (len, a, p): (f64, f64, f64) = (200.0, 10.0, 1000.0);
    let rho_of = |m: &Model| vec![RHO; m.t.el.len()];
    let freqs = |th: &[f64]| th.iter().map(|&w2| w2.max(0.0).sqrt() / (2.0 * std::f64::consts::PI)).collect::<Vec<f64>>();
    // the bar in one piece
    let mut one = cantilever(len, a, 2.5);
    let t1 = std::time::Instant::now();
    one.modes_start(rho_of(&one), None, 6, &[], 1e-4, 300);
    while one.eig_step(1) {}
    let (it1, _, _, th1) = one.eig_state().unwrap();
    let f1 = freqs(&th1);
    println!("one piece: {} elements, {it1} steps ({:.2} s)", one.t.el.len(), t1.elapsed().as_secs_f64());
    // in two
    let pa = box_model([0.0, 0.0, 0.0], [len / 2.0, a, a], 2.5, E, NU);
    let pb = box_model([len / 2.0, 0.0, 0.0], [len, a, a], 1.9, E, NU);
    let ts: Vec<&Tet10> = vec![&pa.t, &pb.t];
    let mut j = Joined::new(&ts, &[pa.h, pb.h]);
    assert_eq!(j.pairs.len(), 1);
    let (na, n) = (pa.t.nodes(), pa.t.nodes() + pb.t.nodes());
    let mut held = vec![false; 3 * n];
    for (k, f) in pa.t.faces.iter().enumerate() {
        if pa.face[k] != NONE && f[..3].iter().all(|&v| pa.t.x[v as usize][0].abs() < 1e-9) {
            for &v in f {
                for c in 0..3 {
                    held[3 * v as usize + c] = true;
                }
            }
        }
    }
    j.hold(&ts, held);
    let rho = vec![rho_of(&pa), rho_of(&pb)];
    let t0 = std::time::Instant::now();
    j.modes_start(&ts, rho.clone(), None, 6, &[], 1e-4, 300);
    while j.eig_step(&ts, 1) {}
    let (it, res, ok, th) = j.eig_state().unwrap();
    assert!(ok, "{it} steps, residual {res}");
    let f2 = freqs(&th);
    let start: Vec<Vec<f64>> = (0..6).map(|q| j.eig_vector(q).unwrap()).collect();
    println!("glued bar: {} + {} elements, {it} steps ({:.2} s); frequencies {f2:.3?} against one piece's {f1:.3?}", pa.t.el.len(), pb.t.el.len(), t0.elapsed().as_secs_f64());
    for (x, y) in f2.iter().zip(&f1) {
        assert!((x / y - 1.0).abs() < 0.003, "{x} against {y}");
    }
    // the shapes whole (the tied nodes filled in) and mass-normal; the moving mass all the bar's but what the support
    // holds; the bending pairs' mass shares as the one piece's
    let (mr, along) = j.mass_along(&ts, &rho);
    let total = RHO * len * a * a;
    println!("  moving mass along x, y, z: {:.6}, {:.6}, {:.6} of the bar's", along[0] / total, along[1] / total, along[2] / total);
    let (mr1, along1) = one.mass_along(&rho_of(&one));
    let n1 = 3 * one.t.nodes();
    for d in 0..3 {
        assert!(along[d] / total > 0.98 && along[d] / total < 1.0, "axis {d}: {}", along[d] / total);
        // the shares of the first bending pair (modes 1 and 2) across d, summed: as the one piece's
        let share = |phi: &[f64], mr: &[f64], al: f64| {
            let g: f64 = phi.iter().zip(mr).map(|(x, y)| x * y).sum();
            g * g / al
        };
        let s2: f64 = (0..2).map(|q| share(&j.eig_vector(q).unwrap(), &mr[3 * n * d..3 * n * (d + 1)], along[d])).sum();
        let s1: f64 = (0..2).map(|q| share(&one.eig_vector(q).unwrap(), &mr1[n1 * d..n1 * (d + 1)], along1[d])).sum();
        println!("  axis {d}: the first pair's share {s2:.4} (one piece {s1:.4})");
        assert!((s2 - s1).abs() < 0.005, "axis {d}: {s2} against {s1}");
    }
    let phi = j.eig_vector(0).unwrap();
    let mut mphi = vec![0.0; 3 * n];
    j.mass_apply(&ts, &rho, &phi, &mut mphi);
    let norm: f64 = phi.iter().zip(&mphi).map(|(x, y)| x * y).sum();
    assert!((norm - 1.0).abs() < 1e-8, "φᵀ·M·φ {norm}");
    // pushed at its end (the outer half's face at x = len)
    let mut b = vec![0.0; 3 * n];
    for (k, f) in pb.t.faces.iter().enumerate() {
        if pb.face[k] != NONE && f[..3].iter().all(|&v| (pb.t.x[v as usize][0] - len).abs() < 1e-9) {
            let (q0, q1, q2) = (pb.t.x[f[0] as usize], pb.t.x[f[1] as usize], pb.t.x[f[2] as usize]);
            let area = 0.5 * ((q1[1] - q0[1]) * (q2[2] - q0[2]) - (q1[2] - q0[2]) * (q2[1] - q0[1])).abs();
            for &v in &f[3..] {
                b[3 * (na + v as usize)] -= p / (a * a) * area / 3.0;
            }
        }
    }
    j.start(&ts, &b, &vec![0.0; 3 * n], 1e-10, 2000);
    while j.step(&ts, 20) {}
    let u = j.state().unwrap().3;
    let want = std::f64::consts::PI.powi(2) * E * a.powi(4) / 12.0 / (4.0 * len * len) / p;
    j.buckle_start(&ts, &u, false, 2, &[], 1e-4, 200, 1000.0);
    while j.eig_step(&ts, 1) {}
    let (it, res, ok, th) = j.eig_state().unwrap();
    let lam: Vec<f64> = th.iter().map(|&t| -1.0 / t).collect();
    println!("  pushed: factors {lam:.4?} against {want:.4} ({it} steps, residual {res:.1e})");
    assert!(ok);
    for &l in &lam {
        assert!((l / want - 1.0).abs() < 0.005, "{l} against {want}");
    }
    // under the push, from the unloaded shapes
    j.modes_start(&ts, rho.clone(), Some(&u), 6, &start, 1e-4, 300);
    while j.eig_step(&ts, 1) {}
    let (it, _, ok, th) = j.eig_state().unwrap();
    let fu = freqs(&th);
    let ratio = (fu[0] / f2[0]).powi(2);
    println!("  under the push: {fu:.3?} ({it} steps), the first's square {ratio:.4} of unloaded's, 1 − P/Pcr {:.4}", 1.0 - 1.0 / lam[0]);
    assert!(ok && (ratio - (1.0 - 1.0 / lam[0])).abs() < 0.01, "{ratio}");
}

#[test]
#[ignore]
fn modes_perf() {
    use super::solve::Multigrid;
    use std::cell::Cell;
    use std::time::Instant;
    let h: f64 = std::env::var("PERF_H").ok().and_then(|v| v.parse().ok()).unwrap_or(1.25);
    let k: usize = std::env::var("PERF_K").ok().and_then(|v| v.parse().ok()).unwrap_or(6);
    let threads = crate::pool::set_threads(std::env::var("PERF_THREADS").ok().and_then(|v| v.parse().ok()).unwrap_or(4));
    let t0 = Instant::now();
    let m = cantilever(200.0, 10.0, h);
    let ne = m.t.el.len();
    let n = 3 * m.t.nodes();
    println!("{ne} elements, {n} unknowns, on {threads} threads; meshed and held in {:.2} s", t0.elapsed().as_secs_f64());
    let t0 = Instant::now();
    let mut mg = Multigrid::new(&m.t, &m.held, 2);
    println!("preconditioner made in {:.2} s", t0.elapsed().as_secs_f64());
    let rho = vec![RHO; ne];
    let (ta, tb, tt) = (Cell::new(0.0), Cell::new(0.0), Cell::new(0.0));
    let (na, nb, nt) = (Cell::new(0usize), Cell::new(0usize), Cell::new(0usize));
    let (t, held) = (&m.t, &m.held);
    let mut a = |x: &[f64], y: &mut [f64]| {
        let s = Instant::now();
        t.apply(x, y);
        ta.set(ta.get() + s.elapsed().as_secs_f64());
        na.set(na.get() + 1);
    };
    let mut b = |x: &[f64], y: &mut [f64]| {
        let s = Instant::now();
        t.mass_apply(&rho, x, y);
        tb.set(tb.get() + s.elapsed().as_secs_f64());
        nb.set(nb.get() + 1);
    };
    let mut p = |x: &[f64], y: &mut [f64]| {
        let s = Instant::now();
        mg.apply(t, held, x, y);
        tt.set(tt.get() + s.elapsed().as_secs_f64());
        nt.set(nt.get() + 1);
    };
    let t0 = Instant::now();
    let mut l = Lobpcg::start(n, k, super::study::eig_block(k), &[], &mut a, &mut b, &mut p, held, 1e-4, 300, false);
    let mut trace = Vec::new();
    let mut thetas = Vec::new();
    let mut trace2 = Vec::new();
    while l.step(&mut a, &mut b, &mut p, held) {
        trace.push(l.res[..k].iter().cloned().fold(0.0, f64::max));
        trace2.push(l.res2[..k].iter().cloned().fold(0.0, f64::max));
        thetas.push(l.theta[..k].to_vec());
    }
    thetas.push(l.theta[..k].to_vec());
    let last = thetas.last().unwrap().clone();
    let errs: Vec<String> = thetas.iter().map(|t| format!("{:.0e}", t.iter().zip(&last).map(|(a, b)| (a / b - 1.0).abs()).fold(0.0, f64::max))).collect();
    println!("  worst θ off its last by step {errs:?}");
    let all = t0.elapsed().as_secs_f64();
    let f: Vec<f64> = l.theta[..k].iter().map(|&w2| w2.sqrt() / (2.0 * std::f64::consts::PI)).collect();
    println!("k {k}, block {}: {} steps in {all:.2} s, converged {}; Hz {f:.3?}", l.m, l.it, l.converged());
    println!("  A {} × {:.2} ms, B {} × {:.2} ms, preconditioner {} × {:.2} ms, the rest {:.2} s",
        na.get(), 1e3 * ta.get() / na.get() as f64, nb.get(), 1e3 * tb.get() / nb.get() as f64, nt.get(), 1e3 * tt.get() / nt.get() as f64, all - ta.get() - tb.get() - tt.get());
    println!("  worst residual by step {:?}", trace.iter().map(|r| format!("{r:.1e}")).collect::<Vec<_>>());
    println!("  worst plain residual by step {:?}", trace2.iter().map(|r| format!("{r:.1e}")).collect::<Vec<_>>());
}

#[test]
#[ignore]
fn buckle_perf() {
    use super::solve::Multigrid;
    use std::cell::Cell;
    use std::time::Instant;
    let h: f64 = std::env::var("PERF_H").ok().and_then(|v| v.parse().ok()).unwrap_or(1.25);
    let k: usize = std::env::var("PERF_K").ok().and_then(|v| v.parse().ok()).unwrap_or(2);
    let threads = crate::pool::set_threads(std::env::var("PERF_THREADS").ok().and_then(|v| v.parse().ok()).unwrap_or(4));
    let (len, a) = (200.0, 10.0);
    let mut m = cantilever(len, a, h);
    let ne = m.t.el.len();
    let nn = m.t.nodes();
    let n = 3 * nn;
    let mut b0 = vec![0.0; n];
    for (i, p) in m.t.x.iter().enumerate() {
        if (p[0] - len).abs() < 1e-9 {
            b0[3 * i] = -1.0;
        }
    }
    m.start(&b0, &vec![0.0; n], 1e-8, 2000);
    while m.step(20) {}
    let u = m.state().unwrap().3.to_vec();
    let t0 = Instant::now();
    let sig = m.t.corner_stresses(&u);
    let t1 = Instant::now();
    let g = m.t.geometric_blocks(&sig);
    println!("{ne} elements, {n} unknowns, on {threads} threads; corner stresses {:.3} s, blocks {:.3} s", (t1 - t0).as_secs_f64(), t1.elapsed().as_secs_f64());
    let mut mg = Multigrid::new(&m.t, &m.held, 2);
    let (ta, tb, tt) = (Cell::new(0.0), Cell::new(0.0), Cell::new(0.0));
    let (na, nb, nt) = (Cell::new(0usize), Cell::new(0usize), Cell::new(0usize));
    let (t, held) = (&m.t, &m.held);
    let worked = std::env::var("PERF_WORKED").is_ok();
    let mut fa = |x: &[f64], y: &mut [f64]| {
        let s = Instant::now();
        if worked {
            t.geometric_apply(&sig, x, y);
        } else {
            t.geometric_apply_blocks(&g, x, y);
        }
        ta.set(ta.get() + s.elapsed().as_secs_f64());
        na.set(na.get() + 1);
    };
    let mut fb = |x: &[f64], y: &mut [f64]| {
        let s = Instant::now();
        t.apply(x, y);
        tb.set(tb.get() + s.elapsed().as_secs_f64());
        nb.set(nb.get() + 1);
    };
    let mut p = |x: &[f64], y: &mut [f64]| {
        let s = Instant::now();
        mg.apply(t, held, x, y);
        tt.set(tt.get() + s.elapsed().as_secs_f64());
        nt.set(nt.get() + 1);
    };
    let t0 = Instant::now();
    let mut l = Lobpcg::start(n, k, super::study::eig_block(k), &[], &mut fa, &mut fb, &mut p, held, 1e-3, 300, true);
    let ts = t0.elapsed().as_secs_f64();
    while l.step(&mut fa, &mut fb, &mut p, held) {}
    let all = t0.elapsed().as_secs_f64();
    println!("k {k}, block {}: start {ts:.2} s, {} steps in {all:.2} s, converged {}; factors {:?}", l.m, l.it, l.converged(), l.theta[..k].iter().map(|t| -1.0 / t).collect::<Vec<_>>());
    println!("  K_G {} × {:.2} ms, K {} × {:.2} ms, preconditioner {} × {:.2} ms, the rest {:.2} s",
        na.get(), 1e3 * ta.get() / na.get() as f64, nb.get(), 1e3 * tb.get() / nb.get() as f64, nt.get(), 1e3 * tt.get() / nt.get() as f64, all - ta.get() - tb.get() - tt.get());
}

/// A round rod's surface along z (radius r, length len): its round face in rings of `round` points with the cylinder's
/// normals, and its ends fanned from their middles with points of their own (their own normals).
fn rod_surface(r: f64, len: f64, round: usize, rings: usize) -> (Vec<[f64; 3]>, Vec<[u32; 3]>, Vec<[f64; 3]>) {
    let (mut p, mut t, mut nr) = (Vec::new(), Vec::new(), Vec::new());
    let ring = |z: f64, n: Option<[f64; 3]>, p: &mut Vec<[f64; 3]>, nr: &mut Vec<[f64; 3]>| -> Vec<u32> {
        (0..round)
            .map(|i| {
                let a = 2.0 * std::f64::consts::PI * i as f64 / round as f64;
                p.push([r * a.cos(), r * a.sin(), z]);
                nr.push(n.unwrap_or([a.cos(), a.sin(), 0.0]));
                p.len() as u32 - 1
            })
            .collect()
    };
    let side: Vec<Vec<u32>> = (0..=rings).map(|k| ring(len * k as f64 / rings as f64, None, &mut p, &mut nr)).collect();
    for k in 0..rings {
        for i in 0..round {
            let j = (i + 1) % round;
            t.push([side[k][i], side[k][j], side[k + 1][j]]);
            t.push([side[k][i], side[k + 1][j], side[k + 1][i]]);
        }
    }
    p.push([0.0, 0.0, 0.0]);
    nr.push([0.0, 0.0, -1.0]);
    let foot = p.len() as u32 - 1;
    let f = ring(0.0, Some([0.0, 0.0, -1.0]), &mut p, &mut nr);
    p.push([0.0, 0.0, len]);
    nr.push([0.0, 0.0, 1.0]);
    let top = p.len() as u32 - 1;
    let tp = ring(len, Some([0.0, 0.0, 1.0]), &mut p, &mut nr);
    for i in 0..round {
        let j = (i + 1) % round;
        t.push([foot, f[j], f[i]]);
        t.push([top, tp[i], tp[j]]);
    }
    (p, t, nr)
}

#[test]
fn a_round_rod_keeps_its_volume_and_rings_at_its_beam_frequencies() {
    // 10 across and 400 long, meshed with elements about a half and a quarter of its radius: the straight-sided
    // elements' faces, chords of its round face, moved out by as much as they cut inside it (smooth::secant), keep its
    // volume, and its bending pairs ring at a Timoshenko beam's (Cowper's shear coefficient for a circle,
    // 6(1 + ν)/(7 + 6ν))
    let (r, len) = (5.0, 400.0);
    let (p, t, nr) = rod_surface(r, len, 64, 200);
    let area = std::f64::consts::PI * r * r;
    let beam = timoshenko(len, area, std::f64::consts::PI * r.powi(4) / 4.0, 6.0 * (1.0 + NU) / (7.0 + 6.0 * NU), 2);
    for h in [2.16, 1.36] {
        let mut m = Model::new(&p, &t, None, Some(&nr), 30.0, h, E, NU).unwrap();
        let vol: f64 = m.t.vol.iter().sum();
        let nn = m.t.nodes();
        let mut held = vec![false; 3 * nn];
        for (k, x) in m.t.x.iter().enumerate() {
            if x[2].abs() < 1e-9 {
                held[3 * k..3 * k + 3].iter_mut().for_each(|v| *v = true);
            }
        }
        m.hold(held);
        let rho = vec![RHO; m.t.el.len()];
        m.modes_start(rho, None, 4, &[], 1e-4, 300);
        while m.eig_step(1) {}
        let (it, _, ok, th) = m.eig_state().unwrap();
        assert!(ok);
        let f: Vec<f64> = th.iter().map(|&w2| w2.max(0.0).sqrt() / (2.0 * std::f64::consts::PI)).collect();
        let off = [(f[0] / beam[0] - 1.0) * 100.0, (f[1] / beam[0] - 1.0) * 100.0, (f[2] / beam[1] - 1.0) * 100.0, (f[3] / beam[1] - 1.0) * 100.0];
        println!("rod at h {h}: {} elements, volume {:+.3}%, {it} steps; bending {:.3?} Hz against {:.3?} ({:+.3?}%)", m.t.el.len(), (vol / (area * len) - 1.0) * 100.0, f, beam, off);
        assert!((vol / (area * len) - 1.0).abs() < 1e-3, "volume {vol}");
        for o in off {
            assert!(o.abs() < 0.2, "{off:?}");
        }
    }
}
