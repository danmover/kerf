//! The shell benchmarks on clean meshes of their middle surfaces (and of a face, with the wall behind it), against
//! their published answers and the numbers a TypeScript prototype of the same triangle gave on the same meshes.

use super::element::{Section, Shell, V3};
use super::model::ShellModel;
use super::sparse::{factor, node_links, Structure};
use std::f64::consts::PI;

struct Mesh {
    p: Vec<f64>,
    t: Vec<[u32; 3]>,
}

/// nu × nv cells over (u, v) mapped by f, each split in two (the diagonal alternating when cross)
fn grid(nu: usize, nv: usize, f: &dyn Fn(f64, f64) -> V3, cross: bool) -> Mesh {
    let mut p = Vec::new();
    for j in 0..=nv {
        for i in 0..=nu {
            p.extend_from_slice(&f(i as f64 / nu as f64, j as f64 / nv as f64));
        }
    }
    let id = |i: usize, j: usize| (j * (nu + 1) + i) as u32;
    let mut t = Vec::new();
    for j in 0..nv {
        for i in 0..nu {
            let (a, b, c, d) = (id(i, j), id(i + 1, j), id(i + 1, j + 1), id(i, j + 1));
            if cross && (i + j) % 2 == 1 {
                t.push([a, b, d]);
                t.push([b, c, d]);
            } else {
                t.push([a, b, c]);
                t.push([a, c, d]);
            }
        }
    }
    Mesh { p, t }
}

/// the grid closed round u (u = 0 and u = 1 welded), and its node (i, j)
fn ring(nu: usize, nv: usize, f: &dyn Fn(f64, f64) -> V3) -> (Mesh, impl Fn(usize, usize) -> u32) {
    let m0 = grid(nu, nv, f, true);
    let nn0 = m0.p.len() / 3;
    let map: Vec<usize> = (0..nn0).map(|k| if k % (nu + 1) == nu { k - nu } else { k }).collect();
    let mut re = vec![u32::MAX; nn0];
    let mut p = Vec::new();
    for k in 0..nn0 {
        if map[k] == k {
            re[k] = (p.len() / 3) as u32;
            p.extend_from_slice(&m0.p[3 * k..3 * k + 3]);
        }
    }
    let t = m0.t.iter().map(|e| e.map(|k| re[map[k as usize]])).collect();
    let node = move |i: usize, j: usize| re[map[j * (nu + 1) + i % nu]];
    (Mesh { p, t }, node)
}

fn area(m: &Mesh, e: usize) -> f64 {
    let q = |k: u32| [m.p[3 * k as usize], m.p[3 * k as usize + 1], m.p[3 * k as usize + 2]];
    let [a, b, c] = m.t[e].map(q);
    let u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    let w = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    0.5 * ((u[1] * w[2] - u[2] * w[1]).powi(2) + (u[2] * w[0] - u[0] * w[2]).powi(2) + (u[0] * w[1] - u[1] * w[0]).powi(2)).sqrt()
}

/// The walls of mesh m (the section's surface), normals dir(p) at the corners, held where `fixed` says (at 0),
/// under F: their movements.
fn solve(m: &Mesh, dir: &dyn Fn(V3) -> V3, sec: Section, fixed: &dyn Fn(usize, usize) -> bool, f: &[f64]) -> Vec<f64> {
    let nn = m.p.len() / 3;
    let t0 = std::time::Instant::now();
    let dirs: Vec<[V3; 3]> = m.t.iter().map(|e| e.map(|k| dir([m.p[3 * k as usize], m.p[3 * k as usize + 1], m.p[3 * k as usize + 2]]))).collect();
    let secs = vec![sec; m.t.len()];
    let mut model = ShellModel::new(&m.p, &m.t, Some(&dirs), &secs, &[]);
    let t1 = std::time::Instant::now();
    let held: Vec<bool> = (0..6 * nn).map(|g| fixed(g / 6, g % 6)).collect();
    model.hold(&held, &[]).expect("held enough");
    let t2 = std::time::Instant::now();
    let mut u: Vec<f64> = f.iter().enumerate().map(|(g, &x)| if held[g] { 0.0 } else { x }).collect();
    model.solve(&mut u);
    let t3 = std::time::Instant::now();
    if std::env::var("SHELL_TIMES").is_ok() {
        let (w, big) = model.work();
        let ms = |a: std::time::Instant, b: std::time::Instant| (b - a).as_secs_f64() * 1e3;
        println!(
            "  {} nodes: model {:.1} ms, hold+factor {:.1} ms ({:.2} G mult-adds, {:.2} G/s; {} supernodes, largest front {}), solve {:.1} ms",
            nn,
            ms(t0, t1),
            ms(t1, t2),
            w / 1e9,
            w / 1e9 / (t2 - t1).as_secs_f64(),
            model.factor_size().0,
            big,
            ms(t2, t3)
        );
    }
    u
}

struct Got {
    value: f64,
    reference: f64,
    tris: usize,
}

/// The Scordelis–Lo roof under its weight, held by diaphragms at its ends (y, z and the turn about x). `face`: meshed
/// on its inner face (the triangles' side) with the wall behind it, its weight put on the middle (a force and the
/// turn that takes it there), read in the middle. Also gives the free edge's sag on that face.
fn roof_with(n: usize, face: bool) -> (Got, f64) {
    let (r, l, t, th) = (25.0, 50.0, 0.25, 40.0 * PI / 180.0);
    let rm = if face { r - t / 2.0 } else { r };
    let m = grid(n, n, &|u, v| [l * v, rm * (-th + 2.0 * th * u).sin(), rm * (-th + 2.0 * th * u).cos()], true);
    let nn = m.p.len() / 3;
    // from each node to the middle of the wall
    let o: Vec<V3> = (0..nn).map(|i| if face { [0.0, t / 2.0 * m.p[3 * i + 1] / rm, t / 2.0 * m.p[3 * i + 2] / rm] } else { [0.0; 3] }).collect();
    let mut f = vec![0.0; 6 * nn];
    for e in 0..m.t.len() {
        // the weight of the middle surface's area
        let a = area(&m, e) * r / rm;
        for k in 0..3 {
            let i = m.t[e][k] as usize;
            let fz = -90.0 * a / 3.0;
            f[6 * i + 2] += fz;
            // o × F
            f[6 * i + 3] += o[i][1] * fz;
            f[6 * i + 4] -= o[i][0] * fz;
        }
    }
    let mid = (n / 2) * (n + 1) + n / 2;
    let p = m.p.clone();
    let fixed = move |i: usize, k: usize| {
        let x = p[3 * i];
        ((x < 1e-9 || x > l - 1e-9) && (k == 1 || k == 2 || k == 3)) || (i == mid && k == 0)
    };
    let sec = if face { Section::isotropic(4.32e8, 0.0, -t, 0.0) } else { Section::isotropic(4.32e8, 0.0, -t / 2.0, t / 2.0) };
    let u = solve(&m, &|q| [0.0, q[1] / rm, q[2] / rm], sec, &fixed, &f);
    let e = (n / 2) * (n + 1) + n;
    // the middle's movement: u + θ × o
    let wz = u[6 * e + 2] + u[6 * e + 3] * o[e][1] - u[6 * e + 4] * o[e][0];
    (Got { value: -wz, reference: 0.3024, tris: m.t.len() }, -u[6 * e + 2])
}

/// The roof as the TypeScript prototype made it: its middle surface, its ends held along y and z.
fn roof(n: usize) -> Got {
    let (r, l, t, th) = (25.0, 50.0, 0.25, 40.0 * PI / 180.0);
    let m = grid(n, n, &|u, v| [l * v, r * (-th + 2.0 * th * u).sin(), r * (-th + 2.0 * th * u).cos()], true);
    let nn = m.p.len() / 3;
    let mut f = vec![0.0; 6 * nn];
    for e in 0..m.t.len() {
        let a = area(&m, e);
        for k in 0..3 {
            f[6 * m.t[e][k] as usize + 2] -= 90.0 * a / 3.0;
        }
    }
    let mid = (n / 2) * (n + 1) + n / 2;
    let p = m.p.clone();
    let fixed = move |i: usize, k: usize| {
        let x = p[3 * i];
        ((x < 1e-9 || x > l - 1e-9) && (k == 1 || k == 2)) || (i == mid && k == 0)
    };
    let u = solve(&m, &|q| [0.0, q[1] / r, q[2] / r], Section::isotropic(4.32e8, 0.0, -t / 2.0, t / 2.0), &fixed, &f);
    let edge = (n / 2) * (n + 1) + n;
    Got { value: -u[6 * edge + 2], reference: 0.3024, tris: m.t.len() }
}

/// The hemisphere with an 18° hole pinched by four loads at its rim, held only where the loads leave it still.
fn hemi(n: usize) -> Got {
    let (r, t, hi, na) = (10.0, 0.04, 72.0 * PI / 180.0, 4 * n);
    let (m, node) = ring(na, n, &|u, v| {
        let (az, la) = (2.0 * PI * u, hi * v);
        [r * la.cos() * az.cos(), r * la.cos() * az.sin(), r * la.sin()]
    });
    let nn = m.p.len() / 3;
    let mut f = vec![0.0; 6 * nn];
    let at = |q: usize| node(q * n, 0) as usize;
    for (i, s) in [(at(0), 2.0), (at(1), -2.0), (at(2), 2.0), (at(3), -2.0)] {
        let (x, y) = (m.p[3 * i], m.p[3 * i + 1]);
        let rr = (x * x + y * y).sqrt();
        f[6 * i] += s * x / rr;
        f[6 * i + 1] += s * y / rr;
    }
    let (a45, a135, a225) = (node(n / 2, 0) as usize, node(3 * n / 2, 0) as usize, node(5 * n / 2, 0) as usize);
    let (a0, a1, a2) = (at(0), at(1), at(2));
    let fixed = move |i: usize, k: usize| ((i == a45 || i == a135 || i == a225) && k == 2) || ((i == a0 || i == a2) && k == 1) || (i == a1 && k == 0);
    let u = solve(&m, &|q| [q[0] / r, q[1] / r, q[2] / r], Section::isotropic(6.825e7, 0.3, -t / 2.0, t / 2.0), &fixed, &f);
    let i0 = at(0);
    // MacNeal and Harder's answer for the hemisphere with the hole (0.0924 is the one without)
    Got { value: (u[6 * i0] * m.p[3 * i0] + u[6 * i0 + 1] * m.p[3 * i0 + 1]) / r, reference: 0.094, tris: m.t.len() }
}

/// The pinched cylinder with diaphragms at its ends, pinched at its middle.
fn cyl(n: usize) -> Got {
    let (r, l, t) = (300.0, 600.0, 3.0);
    let (na, nl) = (4 * n, 2 * n);
    let (m, node) = ring(na, nl, &|u, v| [l * v, r * (2.0 * PI * u).cos(), r * (2.0 * PI * u).sin()]);
    let nn = m.p.len() / 3;
    let mut f = vec![0.0; 6 * nn];
    let (top, bot) = (node(0, n) as usize, node(na / 2, n) as usize);
    f[6 * top + 1] -= 1.0;
    f[6 * bot + 1] += 1.0;
    let hold = node(na / 4, n) as usize;
    let p = m.p.clone();
    let fixed = move |i: usize, k: usize| {
        let x = p[3 * i];
        ((x < 1e-9 || x > l - 1e-9) && (k == 1 || k == 2)) || (i == hold && k == 0)
    };
    let u = solve(&m, &|q| [0.0, q[1] / r, q[2] / r], Section::isotropic(3e6, 0.3, -t / 2.0, t / 2.0), &fixed, &f);
    Got { value: -u[6 * top + 1], reference: 1.8248e-5, tris: m.t.len() }
}

/// A short tube pinched along its length (a ring in plane strain).
fn pinched_ring(n: usize) -> Got {
    let (r, t, e, l, pl) = (10.0, 0.1, 1e6, 4.0, 0.01);
    let (na, nl) = (4 * n, 2.max((n as f64 / 4.0).round() as usize));
    let (m, node) = ring(na, nl, &|u, v| [l * v, r * (2.0 * PI * u).cos(), r * (2.0 * PI * u).sin()]);
    let nn = m.p.len() / 3;
    let mut f = vec![0.0; 6 * nn];
    for j in 0..=nl {
        let w = (l / nl as f64) * if j == 0 || j == nl { 0.5 } else { 1.0 } * pl;
        f[6 * node(0, j) as usize + 1] -= w;
        f[6 * node(na / 2, j) as usize + 1] += w;
    }
    let (a, b, c) = (node(na / 4, 0) as usize, node(3 * na / 4, 0) as usize, node(na / 4, nl) as usize);
    let fixed = move |i: usize, k: usize| (i == a && k <= 2) || (i == b && (k == 1 || k == 0)) || (i == c && k == 1);
    let u = solve(&m, &|q| [0.0, q[1] / r, q[2] / r], Section::isotropic(e, 0.0, -t / 2.0, t / 2.0), &fixed, &f);
    let (top, bot) = (node(0, nl / 2) as usize, node(na / 2, nl / 2) as usize);
    let reference = (PI / 4.0 - 2.0 / PI) * pl * r.powi(3) / (e * t.powi(3) / 12.0);
    Got { value: u[6 * bot + 1] - u[6 * top + 1], reference, tris: m.t.len() }
}

fn close(got: f64, want: f64, rel: f64) -> bool {
    ((got - want) / want).abs() <= rel
}

#[test]
fn the_same_triangle_as_in_typescript() {
    // the same meshes (on the middle surface, so no links) through the app's fallback, shellElement.ts, printed to
    // six figures
    let r16 = roof(16);
    assert!(close(r16.value, 0.294514, 2e-6), "roof 16: {}", r16.value);
    let h16 = hemi(16);
    assert!(close(h16.value, 0.0819166, 2e-6), "hemisphere 16: {}", h16.value);
    let c8 = cyl(8);
    assert!(close(c8.value, 1.64978e-5, 3e-6), "cylinder 8: {}", c8.value);
    let g16 = pinched_ring(16);
    assert!(close(g16.value, 0.0178356, 3e-6), "ring 16: {}", g16.value);
}

#[test]
fn a_wall_given_by_its_face_is_the_wall_in_the_middle() {
    // the same roof meshed on its middle surface and on its inner face: the same triangles in the middle, so the
    // same movements there (to rounding)
    for n in [8, 16] {
        let (a, b) = (roof_with(n, false).0.value, roof_with(n, true).0.value);
        assert!(close(b, a, 1e-9), "roof {n}: middle {a}, face {b}");
    }
}

#[test]
fn moves_and_turns_freely_as_a_rigid_body() {
    // a curved triangle off its face: any rigid movement of its corners (moves and turns together) strains nothing
    let x = [[0.3, 0.1, 2.0], [1.4, 0.2, 2.3], [0.5, 1.2, 1.9]];
    let d = [[-0.2, 0.1, 1.0], [0.3, -0.1, 1.0], [0.1, 0.4, 1.0]].map(|v: V3| {
        let l = (v[0] * v[0] + v[1] * v[1] + v[2] * v[2]).sqrt();
        [v[0] / l, v[1] / l, v[2] / l]
    });
    let s = Shell::new(x, Some(d), &Section::isotropic(1000.0, 0.3, -0.2, 0.0));
    for (mv, tn) in [([1.0, -2.0, 0.5], [0.0, 0.0, 0.0]), ([0.0, 0.0, 0.0], [0.3, -0.2, 0.7]), ([0.4, 0.1, -0.3], [-0.5, 0.6, 0.2])] {
        let mut w = [0.0; 18];
        for c in 0..3 {
            let p = x[c];
            let turn = [tn[1] * p[2] - tn[2] * p[1], tn[2] * p[0] - tn[0] * p[2], tn[0] * p[1] - tn[1] * p[0]];
            for k in 0..3 {
                w[6 * c + k] = mv[k] + turn[k];
                w[6 * c + 3 + k] = tn[k];
            }
        }
        let mut worst = 0.0f64;
        for i in 0..18 {
            let f: f64 = (0..18).map(|j| s.k[18 * i + j] * w[j]).sum();
            worst = worst.max(f.abs());
        }
        let kmax = s.k.iter().fold(0.0f64, |a, &b| a.max(b.abs()));
        assert!(worst < 1e-9 * kmax, "rigid movement {mv:?} turn {tn:?}: force {worst} against stiffness {kmax}");
    }
}

#[test]
fn the_sparse_solve_is_exact() {
    // a strip of triangles with a random symmetric positive definite matrix per element
    let m = grid(9, 5, &|u, v| [u * 9.0, v * 5.0, 0.0], true);
    let nn = m.p.len() / 3;
    let (ptr, idx) = node_links(nn, &m.t, &[]);
    let st = Structure::new(nn, 6, &m.p, &ptr, &idx);
    let mut val = st.zeros();
    let mut seed = 7u64;
    let mut rnd = || {
        seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        ((seed >> 11) as f64 / (1u64 << 53) as f64) - 0.5
    };
    for e in &m.t {
        let a: Vec<f64> = (0..18 * 18).map(|_| rnd()).collect();
        let mut ke = vec![0.0; 324];
        for i in 0..18 {
            for j in 0..18 {
                ke[18 * i + j] = (0..18).map(|k| a[18 * i + k] * a[18 * j + k]).sum::<f64>() + if i == j { 0.5 } else { 0.0 };
            }
        }
        st.add_element(&mut val, e, &ke);
    }
    let x: Vec<f64> = (0..6 * nn).map(|_| rnd()).collect();
    let mut b = vec![0.0; 6 * nn];
    st.mul(&val, &x, &mut b);
    let fac = factor(&st, &val).expect("positive definite");
    fac.solve(&st, &mut b);
    let err = b.iter().zip(&x).fold(0.0f64, |a, (p, q)| a.max((p - q).abs()));
    assert!(err < 1e-9, "error {err}");
}

#[test]
fn the_same_answer_on_any_threads() {
    let one = hemi(8).value;
    crate::pool::set_threads(3);
    let three = hemi(8).value;
    crate::pool::set_threads(1);
    assert_eq!(one.to_bits(), three.to_bits());
}

/// The roof as the app's study makes it: meshed on its outer face with the wall behind (inside) it, its weight on the
/// face's area at the face, held at the face (y, z and the turn about x at the ends), read at the face.
fn roof_app(n: usize) -> f64 {
    let (r, l, t, th) = (25.0, 50.0, 0.25, 40.0 * PI / 180.0);
    let ro = r + t / 2.0;
    // the triangles turned to face out
    let m0 = grid(n, n, &|u, v| [l * v, ro * (-th + 2.0 * th * u).sin(), ro * (-th + 2.0 * th * u).cos()], true);
    let m = Mesh { p: m0.p.clone(), t: m0.t.iter().map(|e| [e[0], e[2], e[1]]).collect() };
    let nn = m.p.len() / 3;
    let mut f = vec![0.0; 6 * nn];
    for e in 0..m.t.len() {
        let a = area(&m, e);
        for k in 0..3 {
            f[6 * m.t[e][k] as usize + 2] -= 90.0 * a / 3.0;
        }
    }
    let mid = (n / 2) * (n + 1) + n / 2;
    let p = m.p.clone();
    let fixed = move |i: usize, k: usize| {
        let x = p[3 * i];
        ((x < 1e-9 || x > l - 1e-9) && (k == 1 || k == 2 || k == 3)) || (i == mid && k == 0)
    };
    let u = solve(&m, &|q| [0.0, q[1] / ro, q[2] / ro], Section::isotropic(4.32e8, 0.0, -t, 0.0), &fixed, &f);
    -u[6 * ((n / 2) * (n + 1) + n) + 2]
}

#[test]
#[ignore]
fn benchmarks() {
    // cargo test -p kerf-fe --release shell::tests::benchmarks -- --ignored --nocapture (SHELL_THREADS=4 on 4 threads)
    if let Ok(n) = std::env::var("SHELL_THREADS") {
        crate::pool::set_threads(n.parse().unwrap_or(1));
    }
    for (name, f) in [("roof", &roof as &dyn Fn(usize) -> Got), ("roof held turning", &|n| roof_with(n, false).0), ("hemisphere", &hemi), ("cylinder", &cyl), ("ring", &pinched_ring)] {
        for n in [8, 16, 32, 64] {
            let t0 = std::time::Instant::now();
            let g = f(n);
            println!("{name} n {n}: {} triangles, {:.6} ({:+.2}% of {}) in {:.0} ms", g.tris, g.value, 100.0 * (g.value / g.reference - 1.0), g.reference, t0.elapsed().as_secs_f64() * 1e3);
        }
    }
    for n in [16, 32, 50, 64] {
        println!("roof as the app makes it n {n}: {:.6}", roof_app(n));
    }
    for n in [16, 32] {
        let (g, on_face) = roof_with(n, true);
        println!("roof on its face n {n}: middle {:.6}, inner face {:.6} ({:+.2}%)", g.value, on_face, 100.0 * (on_face / g.value - 1.0));
    }
}
