//! Thin walls bent far (Shell::large, ShellModel's path): the triangle against its own small-movement stiffness and
//! its forces' differences, and a square plate drawn a little off true and pushed past its buckling load against
//! Southwell and against von Kármán's plate (Marguerre's one-term solution, exact as the ripple starts).

use super::element::{Section, Shell, V3};
use super::model::{Entry, ShellModel};
use crate::path::PathEnd;
use std::f64::consts::PI;

fn rel(a: &[f64], b: &[f64]) -> f64 {
    let d: f64 = a.iter().zip(b).map(|(x, y)| (x - y) * (x - y)).sum::<f64>().sqrt();
    let n: f64 = b.iter().map(|y| y * y).sum::<f64>().sqrt();
    d / n.max(1e-300)
}

/// A triangle off every axis, its wall behind the face it is given on, with a laminate's coupling.
fn tilted() -> Shell {
    let x: [V3; 3] = [[1.0, 2.0, 0.5], [13.0, 4.0, 2.5], [4.0, 12.0, -1.5]];
    let mut sec = Section::isotropic(70000.0, 0.3, -2.0, 0.0);
    // a little coupling, as a laminate's plies give
    for i in 0..9 {
        sec.b[i] += 0.05 * sec.a[i];
    }
    Shell::new(x, None, &sec)
}

#[test]
fn bent_far_it_is_its_own_stiffness_at_rest_and_the_derivative_of_its_forces() {
    let s = tilted();
    let z = [0.0; 18];
    // at rest: the tangent is k
    let (f0, k0) = s.large(&z, &z, true);
    let k0 = k0.unwrap();
    let dk = rel(&k0, &s.k);
    println!("tangent at rest against k: {dk:.1e}; forces at rest {:.1e}", f0.iter().map(|v| v.abs()).fold(0.0, f64::max));
    assert!(dk < 1e-12 && f0.iter().all(|v| v.abs() < 1e-9));
    // a tiny movement: the forces are k·w
    let w: Vec<f64> = (0..18).map(|i| 1e-7 * ((i as f64 * 1.7).sin() + 0.3)).collect();
    let (f, _) = s.large(&w, &z, false);
    let kw: Vec<f64> = (0..18).map(|i| (0..18).map(|j| s.k[18 * i + j] * w[j]).sum()).collect();
    let dw = rel(&f, &kw);
    println!("forces of a tiny movement against k·w: {dw:.1e}");
    assert!(dw < 1e-5);
    // bent well along, drawn off true: the tangent against the forces' central difference
    let w: Vec<f64> = (0..18).map(|i| 0.05 * ((i as f64 * 2.3).cos() + 0.2 * (i % 3) as f64)).collect();
    let w0: Vec<f64> = (0..18).map(|i| 0.02 * ((i as f64 * 0.9).sin())).collect();
    let (_, kt) = s.large(&w, &w0, true);
    let kt = kt.unwrap();
    let h = 1e-6;
    let mut worst: f64 = 0.0;
    for j in 0..18 {
        let mut wp = w.clone();
        let mut wm = w.clone();
        wp[j] += h;
        wm[j] -= h;
        let (fp, _) = s.large(&wp, &w0, false);
        let (fm, _) = s.large(&wm, &w0, false);
        let col: Vec<f64> = (0..18).map(|i| (fp[i] - fm[i]) / (2.0 * h)).collect();
        let kc: Vec<f64> = (0..18).map(|i| kt[18 * i + j]).collect();
        worst = worst.max(rel(&kc, &col));
    }
    println!("tangent against the forces' central difference: {worst:.1e}");
    assert!(worst < 1e-6);
    // symmetric
    let mut asym: f64 = 0.0;
    for i in 0..18 {
        for j in 0..18 {
            asym = asym.max((kt[18 * i + j] - kt[18 * j + i]).abs());
        }
    }
    let big = kt.iter().map(|v| v.abs()).fold(0.0, f64::max);
    assert!(asym < 1e-10 * big, "{asym:e} of {big:e}");
}

#[test]
fn stretched_in_its_plane_its_tangent_grows_by_kg() {
    // a flat triangle stretched evenly (a membrane strain alone): the tangent is k + kg(N) but for the strains' own
    // squares' share (second order in the strain)
    let x: [V3; 3] = [[0.0, 0.0, 0.0], [10.0, 1.0, 0.0], [3.0, 9.0, 0.0]];
    let sec = Section::isotropic(70000.0, 0.3, -1.0, 1.0);
    let s = Shell::new(x, None, &sec);
    let e = 1e-4;
    let mut w = vec![0.0; 18];
    for c in 0..3 {
        // ε_x = e, ε_y = −e/2 (world axes; the triangle lies in the xy plane)
        w[6 * c] = e * x[c][0];
        w[6 * c + 1] = -0.5 * e * x[c][1];
    }
    let (_, kt) = s.large(&w, &[0.0; 18], true);
    let kt = kt.unwrap();
    // N in the triangle's own axes (x along its first edge)
    let r = s.r;
    let (cx, sx) = (r[0], r[1]);
    let q = super::element::plane_q(70000.0, 0.3);
    let (ex, ey) = (e, -0.5 * e);
    let (nx_w, ny_w) = (2.0 * (q[0] * ex + q[1] * ey), 2.0 * (q[3] * ex + q[4] * ey));
    let n = [nx_w * cx * cx + ny_w * sx * sx, nx_w * sx * sx + ny_w * cx * cx, (ny_w - nx_w) * cx * sx];
    let kg = s.kg(n);
    // across the wall (its corners' lift and two turns: no in-plane gradient reaches them, nor do its own stretch's
    // squares beyond second order)
    let across = |m: &[f64]| -> Vec<f64> {
        let ix: Vec<usize> = (0..3).flat_map(|c| [6 * c + 2, 6 * c + 3, 6 * c + 4]).collect();
        ix.iter().flat_map(|&i| ix.iter().map(move |&j| m[18 * i + j])).collect()
    };
    let want: Vec<f64> = (0..324).map(|i| s.k[i] + kg[i]).collect();
    let d = rel(&across(&kt), &across(&want));
    let dk = rel(&across(&kt), &across(&s.k));
    println!("stretched: tangent across the wall against k + kg {d:.1e} (against k alone {dk:.1e})");
    assert!(d < 1e-3 * dk);
}

struct Plate {
    m: ShellModel,
    n: usize,
    e: f64,
    nu: f64,
    centre: usize,
    tip: usize,
}

/// A square plate a × a, t thick, n × n cells, simply supported all round with its edges kept straight (the loaded
/// edges' and the unloaded edges' movements across them tied to one), held at x = 0, pushed along x at x = a.
fn plate(n: usize, a: f64, t: f64) -> (Plate, Vec<f64>) {
    let (e, nu) = (200000.0, 0.3);
    let id = |i: usize, j: usize| j * (n + 1) + i;
    let mut p = Vec::new();
    for j in 0..=n {
        for i in 0..=n {
            p.extend_from_slice(&[a * i as f64 / n as f64, a * j as f64 / n as f64, 0.0]);
        }
    }
    let mut tris = Vec::new();
    for j in 0..n {
        for i in 0..n {
            let (q0, q1, q2, q3) = (id(i, j) as u32, id(i + 1, j) as u32, id(i + 1, j + 1) as u32, id(i, j + 1) as u32);
            if (i + j) % 2 == 1 {
                tris.push([q0, q1, q3]);
                tris.push([q1, q2, q3]);
            } else {
                tris.push([q0, q1, q2]);
                tris.push([q0, q2, q3]);
            }
        }
    }
    // the straight edges: each edge node's movement across the edge tied to the edge's middle node's
    let mid = n / 2;
    let (tip, low, high) = (id(n, mid), id(mid, 0), id(mid, n));
    let mut ties: Vec<(usize, usize, u8)> = Vec::new();
    for k in 0..=n {
        if id(n, k) != tip {
            ties.push((id(n, k), tip, 0));
        }
        if id(k, 0) != low {
            ties.push((id(k, 0), low, 1));
        }
        if id(k, n) != high {
            ties.push((id(k, n), high, 1));
        }
    }
    let links: Vec<(u32, u32)> = ties.iter().map(|&(x, y, _)| (x as u32, y as u32)).collect();
    let secs = vec![Section::isotropic(e, nu, -t / 2.0, t / 2.0); tris.len()];
    let mut m = ShellModel::new(&p, &tris, None, &secs, &links);
    let nn = (n + 1) * (n + 1);
    let mut fixed = vec![false; 6 * nn];
    for k in 0..=n {
        for v in [id(0, k), id(n, k), id(k, 0), id(k, n)] {
            fixed[6 * v + 2] = true;
        }
        fixed[6 * id(0, k)] = true;
    }
    fixed[6 * id(0, mid) + 1] = true;
    let kt = 1e4 * m.scale;
    let mut entries = Vec::new();
    for &(x, y, d) in &ties {
        entries.push(Entry { a: x as u32, r: d, b: x as u32, c: d, k: kt });
        entries.push(Entry { a: y as u32, r: d, b: y as u32, c: d, k: kt });
        entries.push(Entry { a: x as u32, r: d, b: y as u32, c: d, k: -kt });
    }
    m.hold(&fixed, &entries).expect("held enough");
    // 1 N/mm along the loaded edge, as its nodes share it
    let mut b = vec![0.0; 6 * nn];
    for k in 0..=n {
        b[6 * id(n, k)] = -(a / n as f64) * if k == 0 || k == n { 0.5 } else { 1.0 };
    }
    (Plate { m, n, e, nu, centre: id(mid, mid), tip }, b)
}

#[test]
fn a_plate_drawn_off_true_ripples_as_southwell_and_von_karman_say() {
    let t0 = std::time::Instant::now();
    let (a, t) = (200.0, 2.0);
    let (mut pl, b) = plate(std::env::var("PLATE_N").ok().and_then(|v| v.parse().ok()).unwrap_or(24), a, t);
    let (e, nu, n) = (pl.e, pl.nu, pl.n);
    // its buckling load (N per mm of edge): k = 4, σ = 4π²D/(t·a²)
    let d = e * t * t * t / (12.0 * (1.0 - nu * nu));
    let lcr = 4.0 * PI * PI * d / (a * a);
    // drawn off true by a thousandth of its side in its first ripple
    let w0 = a / 1000.0;
    let nn = (n + 1) * (n + 1);
    let mut shape = vec![0.0; 6 * nn];
    for j in 0..=n {
        for i in 0..=n {
            let (x, y) = (a * i as f64 / n as f64, a * j as f64 / n as f64);
            let v = j * (n + 1) + i;
            let (sx, cx, sy, cy) = ((PI * x / a).sin(), (PI * x / a).cos(), (PI * y / a).sin(), (PI * y / a).cos());
            shape[6 * v + 2] = sx * sy;
            shape[6 * v + 3] = PI / a * sx * cy;
            shape[6 * v + 4] = -PI / a * cx * sy;
        }
    }
    pl.m.imperfect(&shape, w0);
    pl.m.large_begin(&b, pl.centre, [0.0, 0.0, 1.0], 0.4 * lcr, 4.0 * lcr, 1.6 * t, 1e-7);
    // the loaded edge's movement at each settled step
    let mut ends = vec![0.0];
    loop {
        let going = pl.m.large_step();
        let r = pl.m.path.as_ref().unwrap();
        if r.path.len() > ends.len() {
            ends.push(r.last.0[6 * pl.tip]);
        }
        if !going {
            break;
        }
    }
    let run = pl.m.path.as_ref().unwrap();
    println!("{:?} after {} steps ({} thrown back), {} Newton iterations, {:.1} s ({} triangles)", run.end, run.steps, run.rejected, run.newtons, t0.elapsed().as_secs_f64(), pl.m.tris.len());
    assert_eq!(run.end, Some(PathEnd::Far));
    // Southwell, over the steps below the buckling load
    let pts: Vec<(f64, f64)> = run.path.iter().filter(|q| q.lam > 0.0 && q.lam < 0.9 * lcr).map(|q| (q.along, q.along / q.lam)).collect();
    let nq = pts.len() as f64;
    let (sx, sy) = (pts.iter().map(|q| q.0).sum::<f64>() / nq, pts.iter().map(|q| q.1).sum::<f64>() / nq);
    let slope = pts.iter().map(|q| (q.0 - sx) * (q.1 - sy)).sum::<f64>() / pts.iter().map(|q| (q.0 - sx).powi(2)).sum::<f64>();
    let southwell = 1.0 / slope;
    // (a plate stiffens as it ripples, so Southwell's line bends up even below its buckling load: it reads high)
    println!("Southwell's buckling load {southwell:.3} N/mm against {lcr:.3} ({:+.2}%, {} points)", 100.0 * (southwell / lcr - 1.0), pts.len());
    // von Kármán (Marguerre's one term): λ/λcr = 1 − W0/W + (3(1 − ν²)/8)·(W² − W0²)/t², W the middle's whole bow;
    // the end's shortening Δ/a = σ/E + π²(W² − W0²)/(8a²)
    let b2 = 3.0 * (1.0 - nu * nu) / 8.0;
    let mut worst: f64 = 0.0;
    for (k, q) in run.path.iter().enumerate().skip(1) {
        let w = w0 + q.along;
        let want = 1.0 - w0 / w + b2 * (w * w - w0 * w0) / (t * t);
        let got = q.lam / lcr;
        let short = -ends[k];
        let want_short = q.lam * a / (e * t) + PI * PI * (w * w - w0 * w0) / (8.0 * a);
        println!("  W/t {:.3}: load {:.4}× (von Kármán {:.4}×, {:+.2}%); the end in {:.4} mm ({:.4}, {:+.2}%)", w / t, got, want, 100.0 * (got / want - 1.0), short, want_short, 100.0 * (short / want_short - 1.0));
        // as far as the one term holds (a bow of about the wall's thickness; past it the ripple's other terms tell)
        if w <= 1.2 * t {
            worst = worst.max((got / want - 1.0).abs()).max((short / want_short - 1.0).abs());
        }
    }
    // the buckling load read off the path by von Kármán's form, λ = λcr·(1 − W0/W) + β·(W² − W0²), least squares
    // over the path up to a bow of the wall's thickness (Southwell's line bends there as the plate stiffens)
    let (mut s11, mut s12, mut s22, mut r1, mut r2) = (0.0, 0.0, 0.0, 0.0, 0.0);
    for q in &run.path[1..] {
        let w = w0 + q.along;
        if w > t {
            continue;
        }
        let (x1, x2) = (1.0 - w0 / w, w * w - w0 * w0);
        s11 += x1 * x1;
        s12 += x1 * x2;
        s22 += x2 * x2;
        r1 += x1 * q.lam;
        r2 += x2 * q.lam;
    }
    let det = s11 * s22 - s12 * s12;
    let read = (r1 * s22 - r2 * s12) / det;
    println!("read off the path by von Kármán's form: {read:.3} N/mm ({:+.2}%)", 100.0 * (read / lcr - 1.0));
    assert!((read / lcr - 1.0).abs() < 0.005);
    assert!(worst < 0.015, "{worst}");
}
