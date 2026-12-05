//! Large deflection on quadratic tetrahedra (large.rs): the tangent is the internal forces' derivative, nothing
//! strains a part turned bodily however far, the small-movement forces and stiffness are the linear ones; and a column
//! drawn a thousandth of its length off straight, its load stepped up by Newton's method, bows as Southwell's line says
//! up to its buckling load and on past it as the elastica does.

use super::stuff::NONE;
use super::tests::box_model;

const E: f64 = 210_000.0;
const NU: f64 = 0.3;

fn dot(a: &[f64], b: &[f64]) -> f64 {
    a.iter().zip(b).map(|(x, y)| x * y).sum()
}

/// A pseudo-random vector in [-0.5, 0.5).
fn noise(n: usize, seed: u64) -> Vec<f64> {
    let mut s = seed;
    (0..n)
        .map(|_| {
            s = s.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            ((s >> 11) as f64 / (1u64 << 53) as f64) - 0.5
        })
        .collect()
}

#[test]
fn the_tangent_is_the_forces_derivative_and_nothing_strains_a_part_turned_bodily() {
    let mut m = box_model([0.0, 0.0, 0.0], [30.0, 10.0, 8.0], 2.5, E, NU);
    let nn = m.t.nodes();
    // turned 50° about a slanted axis and bent and stretched a little on top: large turns, small strains
    let (ax, th) = ([0.36f64, 0.48, 0.8], 50f64.to_radians());
    let (c, s) = (th.cos(), th.sin());
    let k = [[0.0, -ax[2], ax[1]], [ax[2], 0.0, -ax[0]], [-ax[1], ax[0], 0.0]];
    let mut r = [[0.0; 3]; 3];
    for i in 0..3 {
        for j in 0..3 {
            let kk: f64 = (0..3).map(|l| k[i][l] * k[l][j]).sum();
            r[i][j] = if i == j { 1.0 } else { 0.0 } + s * k[i][j] + (1.0 - c) * kk;
        }
    }
    let turn: Vec<f64> = (0..nn)
        .flat_map(|n| {
            let p = m.t.x[n];
            (0..3).map(move |i| r[i][0] * p[0] + r[i][1] * p[1] + r[i][2] * p[2] - p[i]).collect::<Vec<_>>()
        })
        .collect();
    let f = m.large_at(&turn);
    let big = f.iter().fold(0.0f64, |a, &v| a.max(v.abs()));
    println!("turned bodily 50°: largest force {big:.2e} N");
    assert!(big < 1e-6, "{big}");
    // small strains on top of the turn: K_T·x against the central difference of the forces
    let bend: Vec<f64> = (0..nn).flat_map(|n| {
        let p = m.t.x[n];
        [0.002 * p[0] + 1e-4 * p[0] * p[0], 0.0005 * p[1], -2e-4 * p[0] * p[0]]
    }).collect();
    let u: Vec<f64> = turn.iter().zip(&bend).map(|(a, b)| a + b).collect();
    let x = noise(3 * nn, 11);
    let _ = m.large_at(&u);
    let mut kx = vec![0.0; 3 * nn];
    {
        let st = m.t.large_state(&u, &mut vec![0.0; 3 * nn]);
        m.t.large_apply(&st, &x, &mut kx);
    }
    let eps = 1e-6;
    let up: Vec<f64> = u.iter().zip(&x).map(|(a, b)| a + eps * b).collect();
    let dn: Vec<f64> = u.iter().zip(&x).map(|(a, b)| a - eps * b).collect();
    let (fp, fm) = (m.large_at(&up), m.large_at(&dn));
    let fd: Vec<f64> = fp.iter().zip(&fm).map(|(a, b)| (a - b) / (2.0 * eps)).collect();
    let err = kx.iter().zip(&fd).map(|(a, b)| (a - b).powi(2)).sum::<f64>().sqrt() / fd.iter().map(|v| v * v).sum::<f64>().sqrt();
    println!("tangent against the forces' central difference: {err:.2e}");
    assert!(err < 1e-6, "{err}");
    // symmetric: yᵀ·K_T·x = xᵀ·K_T·y
    let y = noise(3 * nn, 23);
    let st = m.t.large_state(&u, &mut vec![0.0; 3 * nn]);
    let mut ky = vec![0.0; 3 * nn];
    m.t.large_apply(&st, &y, &mut ky);
    let (a, b) = (dot(&y, &kx), dot(&x, &ky));
    assert!((a - b).abs() < 1e-9 * a.abs().max(b.abs()), "{a} {b}");
}

#[test]
fn small_movements_take_the_linear_forces_and_stiffness() {
    let mut m = box_model([0.0, 0.0, 0.0], [30.0, 10.0, 8.0], 2.5, E, NU);
    let n = 3 * m.t.nodes();
    let x = noise(n, 5);
    let mut kx = vec![0.0; n];
    m.t.apply(&x, &mut kx);
    let norm = kx.iter().map(|v| v * v).sum::<f64>().sqrt();
    // the tangent where nothing has moved is the stiffness
    let st = m.t.large_state(&vec![0.0; n], &mut vec![0.0; n]);
    let mut kt = vec![0.0; n];
    m.t.large_apply(&st, &x, &mut kt);
    let e0 = kt.iter().zip(&kx).map(|(a, b)| (a - b).powi(2)).sum::<f64>().sqrt() / norm;
    // the forces of a tiny movement are the stiffness's, to the square of its size
    let tiny: Vec<f64> = x.iter().map(|v| 1e-7 * v).collect();
    let f = m.large_at(&tiny);
    let e1 = f.iter().zip(&kx).map(|(a, b)| (a - 1e-7 * b).powi(2)).sum::<f64>().sqrt() / (1e-7 * norm);
    println!("tangent at rest against K: {e0:.1e}; forces of a tiny movement against K·u: {e1:.1e}");
    assert!(e0 < 1e-12 && e1 < 1e-5, "{e0} {e1}");
    // drawn imperfect and back: the same to the last bit
    let (x0, g0, v0) = (m.t.x.clone(), m.t.grad.clone(), m.t.vol.clone());
    m.imperfect(&noise(n, 9), 0.3);
    assert!(m.t.x != x0);
    m.imperfect(&vec![0.0; n], 0.0);
    assert!(m.t.x == x0 && m.t.grad == g0 && m.t.vol == v0);
}

/// The complete elliptic integrals K(k) and E(k), by the arithmetic-geometric mean.
fn elliptic(k: f64) -> (f64, f64) {
    let (mut a, mut b, mut c) = (1.0f64, (1.0 - k * k).sqrt(), k);
    let mut sum = 0.5 * c * c;
    let mut p = 0.5;
    for _ in 0..30 {
        let an = (a + b) / 2.0;
        c = (a - b) / 2.0;
        b = (a * b).sqrt();
        a = an;
        p *= 2.0;
        sum += p * c * c;
        if c.abs() < 1e-16 {
            break;
        }
    }
    let kk = std::f64::consts::PI / (2.0 * a);
    (kk, kk * (1.0 - sum))
}

/// The cantilever elastica whose end moves c of its length across (its tip angle 2·asin k with 2k/K(k) = c): its load
/// as a share of the buckling load, (2K/π)², and how far its end drops, 2(1 − E/K), as a share of its length.
fn elastica_at(c: f64) -> (f64, f64, f64) {
    let (mut lo, mut hi) = (0.0f64, 0.9f64);
    for _ in 0..80 {
        let k = 0.5 * (lo + hi);
        if 2.0 * k / elliptic(k).0 < c {
            lo = k;
        } else {
            hi = k;
        }
    }
    let k = 0.5 * (lo + hi);
    let (kk, ee) = elliptic(k);
    ((2.0 * kk / std::f64::consts::PI).powi(2), 2.0 * (1.0 - ee / kk), 2.0 * k.asin())
}

#[test]
fn an_imperfect_column_bows_as_southwell_says_and_on_past_its_load_as_the_elastica() {
    // 10 square, 200 tall, held at its foot (x = 0), 1000 N along it on its free end
    let (len, a, p): (f64, f64, f64) = (200.0, 10.0, 1000.0);
    let mut m = box_model([0.0, 0.0, 0.0], [len, a, a], 5.0, E, NU);
    let nn = m.t.nodes();
    let mut held = vec![false; 3 * nn];
    let mut b = vec![0.0; 3 * nn];
    for k in 0..m.t.faces.len() {
        let f = m.t.faces[k];
        if m.face[k] == NONE {
            continue;
        }
        if f[..3].iter().all(|&v| m.t.x[v as usize][0].abs() < 1e-9) {
            for &v in &f {
                for c in 0..3 {
                    held[3 * v as usize + c] = true;
                }
            }
        }
        if f[..3].iter().all(|&v| (m.t.x[v as usize][0] - len).abs() < 1e-9) {
            let (pa, pb, pc) = (m.t.x[f[0] as usize], m.t.x[f[1] as usize], m.t.x[f[2] as usize]);
            let area = 0.5 * ((pb[1] - pa[1]) * (pc[2] - pa[2]) - (pb[2] - pa[2]) * (pc[1] - pa[1])).abs();
            for &v in &f[3..] {
                b[3 * v as usize] -= p / (a * a) * area / 3.0;
            }
        }
    }
    m.hold(held);
    let t0 = std::time::Instant::now();
    m.start(&b, &vec![0.0; 3 * nn], 1e-10, 2000);
    while m.step(20) {}
    let ulin = m.state().unwrap().3.to_vec();
    m.buckle_start(&ulin, false, 1, &[], 1e-6, 300, 1000.0);
    while m.eig_step(1) {}
    let lcr = -1.0 / m.eig_state().unwrap().3[0];
    let mut phi = m.eig_vector(0).unwrap();
    // the shape a unit at its peak, and where and which way that is
    let (mut pk, mut big) = (0, 0.0);
    for n in 0..nn {
        let s = (phi[3 * n].powi(2) + phi[3 * n + 1].powi(2) + phi[3 * n + 2].powi(2)).sqrt();
        if s > big {
            (pk, big) = (n, s);
        }
    }
    phi.iter_mut().for_each(|v| *v /= big);
    let dir = [phi[3 * pk], phi[3 * pk + 1], phi[3 * pk + 2]];
    let euler = std::f64::consts::PI.powi(2) * E * a.powi(4) / 12.0 / (4.0 * len * len) / p;
    println!("{} elements; buckles at {lcr:.4} (Euler {euler:.4}), its peak at {:?} along {dir:.3?}", m.t.el.len(), m.t.x[pk]);
    // the end's nodes, for the middle of the end's movement
    let ends: Vec<usize> = (0..nn).filter(|&n| (m.t.x[n][0] - len).abs() < 1e-9).collect();
    let mean = |u: &[f64]| [0, 1, 2].map(|d| ends.iter().map(|&n| u[3 * n + d]).sum::<f64>() / ends.len() as f64);
    // drawn a thousandth of its length off straight in that shape, then loaded in steps: by the load to 0.4 of its
    // buckling load, then in how far its peak bows, on past its buckling load to the elastica's at 60° at its end
    let amp = len / 1000.0;
    m.imperfect(&phi, amp);
    let drawn = mean(&phi).map(|v| amp * v);
    let (k60, _) = elliptic((30f64).to_radians().sin());
    let upto = (2.0 * k60 / std::f64::consts::PI).powi(2);
    m.large_begin(&b, pk, dir, 0.4 * lcr, upto * lcr, 1e9, 1e-6);
    while m.large_step() {}
    let run = m.path.as_ref().unwrap();
    println!("{:?} after {} steps ({} thrown back), {} Newton iterations, {} CG iterations ({} for K_T⁻¹·b), preconditioner drawn again {} times, {:.1} s", run.end, run.steps, run.rejected, run.newtons, run.cgs, run.cgs_b, run.redrawn, t0.elapsed().as_secs_f64());
    assert_eq!(run.end, Some(super::large::PathEnd::Reached));
    // Southwell: δ/λ against δ is a line of slope 1/λcr, over the steps below the buckling load
    let pts: Vec<(f64, f64)> = run.path.iter().filter(|q| q.lam > 0.0 && q.lam < 0.97 * lcr).map(|q| (q.along, q.along / q.lam)).collect();
    let nq = pts.len() as f64;
    let (sx, sy) = (pts.iter().map(|q| q.0).sum::<f64>() / nq, pts.iter().map(|q| q.1).sum::<f64>() / nq);
    let slope = pts.iter().map(|q| (q.0 - sx) * (q.1 - sy)).sum::<f64>() / pts.iter().map(|q| (q.0 - sx).powi(2)).sum::<f64>();
    let southwell = 1.0 / slope;
    println!("Southwell's buckling load {southwell:.4} against {lcr:.4} ({:+.3}%, {} points)", 100.0 * (southwell / lcr - 1.0), pts.len());
    assert!((southwell / lcr - 1.0).abs() < 0.01);
    // past it, at the end: its load against the elastica's whose end moves as far across as this one's middle does
    // (from straight: the movement drawn in counted), and how far its end drops against the elastica's
    let u = &run.u;
    let mu = mean(u);
    let across = ((mu[1] + drawn[1]).powi(2) + (mu[2] + drawn[2]).powi(2)).sqrt() / len;
    let drop = -(mu[0] + drawn[0]) / len;
    let (want, want_drop, angle) = elastica_at(across);
    let lam = run.lam / lcr;
    let last = (lam / want - 1.0, drop / want_drop - 1.0);
    println!("at {lam:.4}× its end's middle has moved {across:.4} of its length across: the elastica's {:.1}° end, whose load is {want:.4}× ({:+.2}%; the rise past it {:+.1}%), drops {want_drop:.4} of it ({drop:.4}, {:+.2}%)", angle.to_degrees(), 100.0 * last.0, 100.0 * ((lam - 1.0) / (want - 1.0) - 1.0), 100.0 * last.1);
    for q in &run.path {
        println!("  {:.4}×: bows {:.3} mm, peak stress {:.0} MPa; {} Newton, {} CG so far", q.lam / lcr, q.along, q.peak, q.newtons, q.cgs);
    }
    assert!(last.0.abs() < 0.005 && ((lam - 1.0) / (want - 1.0) - 1.0).abs() < 0.05 && last.1.abs() < 0.02, "{last:?}");
}
