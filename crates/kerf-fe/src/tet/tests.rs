use std::collections::HashMap;

use super::stuff::{dihedrals, stuff, volume6, TetMesh, NONE};
use super::surface::Surface;

pub fn sphere(c: [f64; 3], r: f64, n: usize) -> Surface {
    let mut p = Vec::new();
    let mut t = Vec::new();
    for i in 0..=n {
        for j in 0..2 * n {
            let th = std::f64::consts::PI * i as f64 / n as f64;
            let ph = std::f64::consts::PI * j as f64 / n as f64;
            p.push([c[0] + r * th.sin() * ph.cos(), c[1] + r * th.sin() * ph.sin(), c[2] + r * th.cos()]);
        }
    }
    let at = |i: usize, j: usize| (i * 2 * n + j % (2 * n)) as u32;
    for i in 0..n {
        for j in 0..2 * n {
            // outward: from the top (θ = 0) down
            if i > 0 {
                t.push([at(i, j), at(i + 1, j), at(i, j + 1)]);
            }
            if i + 1 < n {
                t.push([at(i, j + 1), at(i + 1, j), at(i + 1, j + 1)]);
            }
        }
    }
    // the poles' rows are single points repeated: weld them
    weld(p, t)
}

/// Merges points closer than 1e-9 and drops triangles left with a repeated corner.
pub fn weld(p: Vec<[f64; 3]>, t: Vec<[u32; 3]>) -> Surface {
    let mut map: HashMap<[i64; 3], u32> = HashMap::new();
    let mut q = Vec::new();
    let mut idx = vec![0u32; p.len()];
    for (i, x) in p.iter().enumerate() {
        let k = x.map(|c| (c * 1e9).round() as i64);
        idx[i] = *map.entry(k).or_insert_with(|| {
            q.push(*x);
            q.len() as u32 - 1
        });
    }
    let t: Vec<[u32; 3]> = t.into_iter().map(|f| f.map(|i| idx[i as usize])).filter(|f| f[0] != f[1] && f[1] != f[2] && f[0] != f[2]).collect();
    Surface::new(q, t)
}

pub fn cuboid(lo: [f64; 3], hi: [f64; 3]) -> Surface {
    let p: Vec<[f64; 3]> = (0..8).map(|i| [if i & 1 == 0 { lo[0] } else { hi[0] }, if i & 2 == 0 { lo[1] } else { hi[1] }, if i & 4 == 0 { lo[2] } else { hi[2] }]).collect();
    let quads = [[0, 2, 3, 1], [4, 5, 7, 6], [0, 1, 5, 4], [2, 6, 7, 3], [0, 4, 6, 2], [1, 3, 7, 5]];
    let mut t = Vec::new();
    for q in quads {
        t.push([q[0], q[1], q[2]]);
        t.push([q[0], q[2], q[3]]);
    }
    Surface::new(p, t)
}

/// A thick ring: between radii r0 and r1, z from z0 to z1, n segments round.
pub fn ring(r0: f64, r1: f64, z0: f64, z1: f64, n: usize) -> Surface {
    let mut p = Vec::new();
    for (r, z) in [(r0, z0), (r1, z0), (r0, z1), (r1, z1)] {
        for j in 0..n {
            let a = 2.0 * std::f64::consts::PI * j as f64 / n as f64;
            p.push([r * a.cos(), r * a.sin(), z]);
        }
    }
    let at = |s: usize, j: usize| (s * n + j % n) as u32;
    let mut t = Vec::new();
    for j in 0..n {
        let (a, b) = (j, j + 1);
        // bottom (faces −z): inner 0, outer 1
        t.push([at(0, a), at(0, b), at(1, b)]);
        t.push([at(0, a), at(1, b), at(1, a)]);
        // top (faces +z): inner 2, outer 3
        t.push([at(2, a), at(3, b), at(2, b)]);
        t.push([at(2, a), at(3, a), at(3, b)]);
        // outer wall (faces out)
        t.push([at(1, a), at(1, b), at(3, b)]);
        t.push([at(1, a), at(3, b), at(3, a)]);
        // inner wall (faces the axis)
        t.push([at(0, a), at(2, b), at(0, b)]);
        t.push([at(0, a), at(2, a), at(2, b)]);
    }
    Surface::new(p, t)
}

pub struct Report {
    pub tets: usize,
    pub min: f64,
    pub max: f64,
    pub below10: usize,
    pub volume: f64,
    pub flat: usize,
    pub over: usize,
    pub open_edges: usize,
    pub off_surface: usize,
}

pub fn report(m: &TetMesh) -> Report {
    let mut r = Report { tets: m.tets.len(), min: 180.0, max: 0.0, below10: 0, volume: 0.0, flat: 0, over: 0, open_edges: 0, off_surface: 0 };
    let mut faces: HashMap<[u32; 3], u32> = HashMap::new();
    for t in &m.tets {
        let q = t.map(|i| m.nodes[i as usize]);
        let v = volume6(q[0], q[1], q[2], q[3]) / 6.0;
        if v <= 1e-12 * m.h.powi(3) {
            r.flat += 1;
        }
        r.volume += v;
        let (lo, hi) = dihedrals(q);
        r.min = r.min.min(lo);
        r.max = r.max.max(hi);
        if lo < 10.0 {
            r.below10 += 1;
        }
        for f in [[t[0], t[1], t[2]], [t[0], t[1], t[3]], [t[0], t[2], t[3]], [t[1], t[2], t[3]]] {
            let mut f = f;
            f.sort_unstable();
            *faces.entry(f).or_insert(0) += 1;
        }
    }
    r.over = faces.values().filter(|&&c| c > 2).count();
    let mut edges: HashMap<(u32, u32), u32> = HashMap::new();
    for (f, &c) in &faces {
        if c != 1 {
            continue;
        }
        for (a, b) in [(f[0], f[1]), (f[1], f[2]), (f[0], f[2])] {
            *edges.entry((a, b)).or_insert(0) += 1;
        }
        for &v in f {
            if m.tri[v as usize] == NONE {
                r.off_surface += 1;
            }
        }
    }
    r.open_edges = edges.values().filter(|&&c| c != 2).count();
    r
}

fn show(name: &str, s: &Surface, m: &TetMesh, r: &Report) {
    println!(
        "{name}: {} tets, {} nodes, dihedral {:.2}–{:.2}°, {} under 10°, volume {:.4} of {:.4} ({:+.2}%), flat {}, faces in 3+ tets {}, open edges {}, boundary corners off the surface {}, missed cuts {}",
        r.tets,
        m.nodes.len(),
        r.min,
        r.max,
        r.below10,
        r.volume,
        s.volume(),
        100.0 * (r.volume / s.volume() - 1.0),
        r.flat,
        r.over,
        r.open_edges,
        r.off_surface,
        m.missed
    );
}

fn check(name: &str, s: &Surface, h: f64, vol_tol: f64) -> Report {
    let m = stuff(s, h);
    let r = report(&m);
    show(name, s, &m, &r);
    assert_eq!(r.flat, 0, "{name}: flat tetrahedra");
    assert_eq!(r.over, 0, "{name}: a face in more than two tetrahedra");
    assert_eq!(r.open_edges, 0, "{name}: the boundary is not closed");
    assert_eq!(r.off_surface, 0, "{name}: a boundary node off the surface");
    assert!(r.min > 9.0 && r.max < 162.0, "{name}: dihedral angles {:.2}–{:.2}", r.min, r.max);
    assert!((r.volume / s.volume() - 1.0).abs() < vol_tol, "{name}: volume {} of {}", r.volume, s.volume());
    r
}

#[test]
fn stuffs_a_sphere() {
    let s = sphere([0.3, -0.2, 0.1], 10.0, 48);
    // the surface's points are on the sphere and its faces flat between them: about 3·h²/(8·r²) of the volume short
    for h in [4.0, 2.0, 1.0] {
        check(&format!("sphere h {h}"), &s, h, 0.5 * (h / 10.0f64).powi(2) + 0.002);
    }
}

#[test]
fn stuffs_a_box() {
    let s = cuboid([0.0, 0.0, 0.0], [30.0, 20.0, 10.0]);
    for h in [2.5, 1.25] {
        check(&format!("box h {h}"), &s, h, 0.03);
    }
}

#[test]
fn stuffs_a_ring() {
    let s = ring(10.0, 25.0, -5.0, 5.0, 96);
    for h in [2.0, 1.0] {
        check(&format!("ring h {h}"), &s, h, 0.03);
    }
}

use super::solve::pcg;
use super::tet10::{lame, Tet10};

fn jacobi_solve(t: &Tet10, held: &[bool], b: &[f64], x: &mut [f64], tol: f64) -> (usize, f64) {
    let d = t.diagonal();
    let mut apply = |u: &[f64], y: &mut [f64]| t.apply(u, y);
    let mut m = |r: &[f64], z: &mut [f64]| {
        for i in 0..r.len() {
            z[i] = r[i] / d[i];
        }
    };
    pcg(&mut apply, &mut m, held, b, x, tol, 20000)
}

#[test]
fn quadratic_patch_test() {
    // a linear movement set on the boundary comes back exactly inside, with its constant stress everywhere
    let s = sphere([0.0, 0.0, 0.0], 5.0, 24);
    let m = stuff(&s, 1.5);
    let n = m.tets.len();
    let t = Tet10::new(&m, vec![1000.0; n], vec![0.3; n]);
    let a = [[1e-3, 2e-3, -1e-3], [0.5e-3, -2e-3, 1e-3], [3e-3, 0.0, 1e-3]];
    let field = |p: [f64; 3]| [0, 1, 2].map(|i| 0.1 * i as f64 + a[i][0] * p[0] + a[i][1] * p[1] + a[i][2] * p[2]);
    let nn = t.nodes();
    let mut held = vec![false; 3 * nn];
    let mut x = vec![0.0; 3 * nn];
    for f in &t.faces {
        for &v in f {
            let u = field(t.x[v as usize]);
            for c in 0..3 {
                held[3 * v as usize + c] = true;
                x[3 * v as usize + c] = u[c];
            }
        }
    }
    let b = vec![0.0; 3 * nn];
    let (it, res) = jacobi_solve(&t, &held, &b, &mut x, 1e-13);
    let mut err: f64 = 0.0;
    for v in 0..nn {
        let u = field(t.x[v]);
        for c in 0..3 {
            err = err.max((x[3 * v + c] - u[c]).abs());
        }
    }
    let (lam, mu) = lame(1000.0, 0.3);
    let tr = a[0][0] + a[1][1] + a[2][2];
    let want = [lam * tr + 2.0 * mu * a[0][0], lam * tr + 2.0 * mu * a[1][1], lam * tr + 2.0 * mu * a[2][2], mu * (a[0][1] + a[1][0]), mu * (a[1][2] + a[2][1]), mu * (a[2][0] + a[0][2])];
    let st = t.nodal_stress(&x);
    let serr = st.iter().map(|s| (0..6).map(|c| (s[c] - want[c]).abs()).fold(0.0, f64::max)).fold(0.0, f64::max);
    println!("patch test: {} elements, {it} iterations (residual {res:.1e}), movement off by {err:.2e}, stress off by {serr:.2e}", n);
    assert!(err < 1e-10 && serr < 1e-8);
}

#[test]
fn closed_form_forces() {
    use super::tet10::{shape_grads, GAUSS};
    // each element's forces in closed form against the four-point rule's, for a mixed movement of every node
    let s = cuboid([0.0, 0.0, 0.0], [30.0, 20.0, 10.0]);
    let m = stuff(&s, 4.0);
    let n = m.tets.len();
    let t = Tet10::new(&m, vec![210000.0; n], vec![0.3; n]);
    let u: Vec<f64> = (0..3 * t.nodes()).map(|i| ((i * 7919 % 1013) as f64 / 1013.0 - 0.5) * 1e-3).collect();
    let mut worst: f64 = 0.0;
    for k in 0..n {
        let f = t.element_forces(k, &u);
        let q = &t.el[k];
        let (lam, mu) = lame(t.e[k], t.nu[k]);
        let w = t.vol[k] / 4.0;
        let mut r = [[0.0; 3]; 10];
        for l in GAUSS {
            let d = shape_grads(&t.grad[k], l);
            let mut gu = [[0.0; 3]; 3];
            for a in 0..10 {
                for i in 0..3 {
                    for j in 0..3 {
                        gu[i][j] += u[3 * q[a] as usize + i] * d[a][j];
                    }
                }
            }
            let tr = gu[0][0] + gu[1][1] + gu[2][2];
            let st = [lam * tr + 2.0 * mu * gu[0][0], lam * tr + 2.0 * mu * gu[1][1], lam * tr + 2.0 * mu * gu[2][2], mu * (gu[0][1] + gu[1][0]), mu * (gu[1][2] + gu[2][1]), mu * (gu[2][0] + gu[0][2])];
            for a in 0..10 {
                let g = d[a];
                r[a][0] += w * (g[0] * st[0] + g[1] * st[3] + g[2] * st[5]);
                r[a][1] += w * (g[1] * st[1] + g[0] * st[3] + g[2] * st[4]);
                r[a][2] += w * (g[2] * st[2] + g[1] * st[4] + g[0] * st[5]);
            }
        }
        let scale = r.iter().flatten().fold(0.0f64, |m, v| m.max(v.abs()));
        for a in 0..10 {
            for c in 0..3 {
                worst = worst.max((f[a][c] - r[a][c]).abs() / scale);
            }
        }
    }
    assert!(worst < 1e-12, "closed form off by {worst:e} of the largest force");
}

#[test]
fn quadratic_cantilever() {
    // 100 × 10 × 10, held at x = 0, 100 N down spread over the end: Timoshenko's beam bends it about 0.1905 mm
    let s = cuboid([0.0, 0.0, 0.0], [100.0, 10.0, 10.0]);
    let (e, nu) = (210000.0, 0.3);
    let i = 10f64.powi(4) / 12.0;
    let want = 100.0 * 100f64.powi(3) / (3.0 * e * i) + 100.0 * 100.0 / ((5.0 / 6.0) * (e / 2.6) * 100.0);
    for h in [2.5, 1.7] {
        let m = stuff(&s, h);
        let n = m.tets.len();
        let t = Tet10::new(&m, vec![e; n], vec![nu; n]);
        let nn = t.nodes();
        let mut held = vec![false; 3 * nn];
        let mut b = vec![0.0; 3 * nn];
        // a face of the end: its middle within a fraction of the spacing of the end's plane (the faces cutting across
        // the box's edges, a little off it, count with the end they mostly lie in)
        let on = |f: &[u32; 6], x0: f64| (f[..3].iter().map(|&v| t.x[v as usize][0]).sum::<f64>() / 3.0 - x0).abs() < 0.25 * h;
        let mut area = 0.0;
        let mut end = Vec::new();
        for f in &t.faces {
            if on(f, 0.0) {
                for &v in f {
                    for c in 0..3 {
                        held[3 * v as usize + c] = true;
                    }
                }
            }
            if on(f, 100.0) {
                let (pa, pb, pc) = (t.x[f[0] as usize], t.x[f[1] as usize], t.x[f[2] as usize]);
                let ab = [pb[0] - pa[0], pb[1] - pa[1], pb[2] - pa[2]];
                let ac = [pc[0] - pa[0], pc[1] - pa[1], pc[2] - pa[2]];
                let cr = [ab[1] * ac[2] - ab[2] * ac[1], ab[2] * ac[0] - ab[0] * ac[2], ab[0] * ac[1] - ab[1] * ac[0]];
                let a = 0.5 * (cr[0] * cr[0] + cr[1] * cr[1] + cr[2] * cr[2]).sqrt();
                area += a;
                end.push((f[3..].to_vec(), a));
                end.extend(std::iter::once((f[..3].to_vec(), 0.0)));
            }
        }
        // a uniform traction on a six-node triangle: nothing at its corners, a third at each middle
        for (vs, a) in &end {
            for &v in vs {
                b[3 * v as usize + 2] -= 100.0 / area * a / 3.0;
            }
        }
        let mut x = vec![0.0; 3 * nn];
        let (it, res) = jacobi_solve(&t, &held, &b, &mut x, 1e-9);
        // the end's movement, averaged over its nodes
        let mut sum = 0.0;
        let mut cnt = 0.0;
        for f in &t.faces {
            if on(f, 100.0) {
                for &v in f {
                    sum += x[3 * v as usize + 2];
                    cnt += 1.0;
                }
            }
        }
        let got = -sum / cnt;
        println!("cantilever h {h}: {n} elements, {nn} nodes, {it} iterations (residual {res:.1e}), end area {area:.2}, end moves {got:.5} mm against {want:.5} ({:+.2}%)", 100.0 * (got / want - 1.0));
        assert!((got / want - 1.0).abs() < 0.03);
    }
}

#[test]
fn snapped_cantilever() {
    let s = cuboid([0.0, 0.0, 0.0], [100.0, 10.0, 10.0]);
    // faces: the cuboid's quads in order (x = 0 is quad 4, x = 100 quad 5)
    let faces: Vec<u32> = (0..12).map(|i| i / 2).collect();
    let (e, nu) = (210000.0, 0.3);
    let i = 10f64.powi(4) / 12.0;
    let want = 100.0 * 100f64.powi(3) / (3.0 * e * i) + 100.0 * 100.0 / ((5.0 / 6.0) * (e / 2.6) * 100.0);
    for h in [2.5, 1.7, 1.25] {
        let mut st = Study::new(&s, &faces, h, e, nu);
        let vol: f64 = st.t.vol.iter().sum();
        for c in 0..3 {
            st.hold(4, c, &|_| true);
        }
        let mut area = 0.0;
        for (k, f) in st.t.faces.iter().enumerate() {
            if st.face[k] == 5 {
                let (pa, pb, pc) = (st.t.x[f[0] as usize], st.t.x[f[1] as usize], st.t.x[f[2] as usize]);
                let ab = [pb[0] - pa[0], pb[1] - pa[1], pb[2] - pa[2]];
                let ac = [pc[0] - pa[0], pc[1] - pa[1], pc[2] - pa[2]];
                area += 0.5 * (ab[0] * ac[1] - ab[1] * ac[0]).hypot(ab[1] * ac[2] - ab[2] * ac[1]).hypot(ab[2] * ac[0] - ab[0] * ac[2]);
            }
        }
        // 100 N down over the end: a shear traction of 100/area
        for (k, f) in st.t.faces.clone().iter().enumerate() {
            if st.face[k] == 5 {
                let (pa, pb, pc) = (st.t.x[f[0] as usize], st.t.x[f[1] as usize], st.t.x[f[2] as usize]);
                let ab = [pb[0] - pa[0], pb[1] - pa[1], pb[2] - pa[2]];
                let ac = [pc[0] - pa[0], pc[1] - pa[1], pc[2] - pa[2]];
                let a = 0.5 * (ab[0] * ac[1] - ab[1] * ac[0]).hypot(ab[1] * ac[2] - ab[2] * ac[1]).hypot(ab[2] * ac[0] - ab[0] * ac[2]);
                for &v in &f[3..] {
                    st.b[3 * v as usize + 2] -= 100.0 / area * a / 3.0;
                }
            }
        }
        let (u, it) = st.solve();
        let mut sum = 0.0;
        let mut cnt = 0.0;
        for (k, f) in st.t.faces.iter().enumerate() {
            if st.face[k] == 5 {
                for &v in f {
                    sum += u[3 * v as usize + 2];
                    cnt += 1.0;
                }
            }
        }
        let got = -sum / cnt;
        println!("snapped cantilever h {h}: {} elements, volume {vol:.3} of 10000, end area {area:.4} of 100, {it} iterations, end moves {got:.5} against {want:.5} ({:+.2}%)", st.t.el.len(), 100.0 * (got / want - 1.0));
    }
}

#[test]
#[ignore]
fn multigrid_cantilever() {
    use super::solve::Multigrid;
    let s = cuboid([0.0, 0.0, 0.0], [100.0, 10.0, 10.0]);
    let (e, nu) = (210000.0, 0.3);
    for (h, deg) in [(2.5, 1), (2.5, 2), (1.7, 2), (1.0, 2)] {
        let m = stuff(&s, h);
        let n = m.tets.len();
        let t = Tet10::new(&m, vec![e; n], vec![nu; n]);
        let nn = t.nodes();
        let mut held = vec![false; 3 * nn];
        let mut b = vec![0.0; 3 * nn];
        let mid = |f: &[u32; 6]| f[..3].iter().map(|&v| t.x[v as usize][0]).sum::<f64>() / 3.0;
        let mut area = 0.0;
        for f in &t.faces {
            if mid(f) < 0.25 * h {
                for &v in f {
                    for c in 0..3 {
                        held[3 * v as usize + c] = true;
                    }
                }
            }
        }
        for f in &t.faces {
            if mid(f) > 100.0 - 0.25 * h {
                let (pa, pb, pc) = (t.x[f[0] as usize], t.x[f[1] as usize], t.x[f[2] as usize]);
                let ab = [pb[0] - pa[0], pb[1] - pa[1], pb[2] - pa[2]];
                let ac = [pc[0] - pa[0], pc[1] - pa[1], pc[2] - pa[2]];
                let cr = [ab[1] * ac[2] - ab[2] * ac[1], ab[2] * ac[0] - ab[0] * ac[2], ab[0] * ac[1] - ab[1] * ac[0]];
                let a = 0.5 * (cr[0] * cr[0] + cr[1] * cr[1] + cr[2] * cr[2]).sqrt();
                area += a;
                for &v in &f[3..] {
                    b[3 * v as usize + 2] -= a / 3.0;
                }
            }
        }
        for v in b.iter_mut() {
            *v *= 100.0 / area;
        }
        let t0 = std::time::Instant::now();
        let mut mg = Multigrid::new(&t, &held, deg);
        let setup = t0.elapsed().as_secs_f64();
        let mut x = vec![0.0; 3 * nn];
        let t1 = std::time::Instant::now();
        let mut apply = |u: &[f64], y: &mut [f64]| t.apply(u, y);
        let mut pre = |r: &[f64], z: &mut [f64]| mg.apply(&t, &held, r, z);
        let (it, res) = pcg(&mut apply, &mut pre, &held, &b, &mut x, 1e-9, 500);
        let solve = t1.elapsed().as_secs_f64();
        let mut sum = 0.0;
        let mut cnt = 0.0;
        for f in &t.faces {
            if mid(f) > 100.0 - 0.25 * h {
                for &v in f {
                    sum += x[3 * v as usize + 2];
                    cnt += 1.0;
                }
            }
        }
        println!(
            "multigrid h {h} degree {deg}: {n} elements, {} unknowns, levels {:?}, {it} iterations (residual {res:.1e}), setup {setup:.3} s, solve {solve:.3} s, end moves {:.5}",
            3 * nn,
            mg.amg.sizes(),
            -sum / cnt
        );
        assert!(it < 200);
    }
}

/// A plate between two outlines (each from a start edge round to an end edge, as many points each), from z0 to z1:
/// the surface and each triangle's face (0 bottom, 1 top, 2 inner wall, 3 outer wall, 4 start, 5 end), and the outer
/// wall's segments named by `wall` (replacing 3 where it says).
pub fn strip_plate(inner: &[[f64; 2]], outer: &[[f64; 2]], z0: f64, z1: f64, wall: &dyn Fn(usize) -> u32) -> (Surface, Vec<u32>) {
    assert_eq!(inner.len(), outer.len());
    let n = inner.len();
    let mut p = Vec::new();
    for (z, line) in [(z0, inner), (z0, outer), (z1, inner), (z1, outer)] {
        for q in line {
            p.push([q[0], q[1], z]);
        }
    }
    let at = |s: usize, i: usize| (s * n + i) as u32;
    let mut t = Vec::new();
    let mut f = Vec::new();
    // the outlines run counter-clockwise round the plate's middle seen from +z when inner→outer→… is the way round
    for i in 0..n - 1 {
        // bottom (−z) and top (+z)
        t.push([at(0, i), at(1, i + 1), at(1, i)]);
        t.push([at(0, i), at(0, i + 1), at(1, i + 1)]);
        f.extend([0, 0]);
        t.push([at(2, i), at(3, i), at(3, i + 1)]);
        t.push([at(2, i), at(3, i + 1), at(2, i + 1)]);
        f.extend([1, 1]);
        // inner wall (faces the hole) and outer wall
        t.push([at(0, i), at(2, i), at(2, i + 1)]);
        t.push([at(0, i), at(2, i + 1), at(0, i + 1)]);
        f.extend([2, 2]);
        t.push([at(1, i), at(1, i + 1), at(3, i + 1)]);
        t.push([at(1, i), at(3, i + 1), at(3, i)]);
        let w = wall(i);
        f.extend([w, w]);
    }
    // the start (inner[0] → outer[0]) and end (inner[n−1] → outer[n−1]) walls
    t.push([at(0, 0), at(1, 0), at(3, 0)]);
    t.push([at(0, 0), at(3, 0), at(2, 0)]);
    f.extend([4, 4]);
    let e = n - 1;
    t.push([at(0, e), at(3, e), at(1, e)]);
    t.push([at(0, e), at(2, e), at(3, e)]);
    f.extend([5, 5]);
    let mut s = Surface::new(p, t);
    // turn every triangle out if the whole came out inside out
    if s.volume() < 0.0 {
        let t: Vec<[u32; 3]> = s.t.iter().map(|q| [q[0], q[2], q[1]]).collect();
        s = Surface::new(s.p.clone(), t);
    }
    (s, f)
}

fn quarter_ellipse(a: f64, b: f64, n: usize) -> Vec<[f64; 2]> {
    (0..=n).map(|i| {
        let t = std::f64::consts::FRAC_PI_2 * i as f64 / n as f64;
        [a * t.cos(), b * t.sin()]
    }).collect()
}

/// A model to solve: the mesh, its quadratic elements, held unknowns and loads.
pub struct Study {
    pub t: Tet10,
    pub held: Vec<bool>,
    pub b: Vec<f64>,
    /// per boundary face (as t.faces): its surface face (the face of the triangle under most of its corners)
    pub face: Vec<u32>,
}

impl Study {
    pub fn new(s: &Surface, faces: &[u32], h: f64, e: f64, nu: f64) -> Study {
        let mut m = stuff(s, h);
        let (fset, rep) = super::features::snap(&mut m, s, faces, 5.0);
        println!("  snapped: {} corners ({} missed), {} edge nodes, {} edges still across", rep.corners, rep.corners_missed, rep.edge_nodes, rep.crossing);
        let n = m.tets.len();
        let t = Tet10::new(&m, vec![e; n], vec![nu; n]);
        // a face's surface face: the one face all its corners are on, else what most of them say
        let face = t
            .faces
            .iter()
            .map(|f| {
                let common: Vec<u32> = fset[f[0] as usize].iter().filter(|&&x| x != super::stuff::NONE && fset[f[1] as usize].contains(&x) && fset[f[2] as usize].contains(&x)).cloned().collect();
                if common.len() == 1 {
                    return common[0];
                }
                let ids: Vec<u32> = f[..3].iter().map(|&v| t.tri[v as usize]).filter(|&x| x != super::stuff::NONE).map(|x| faces[x as usize]).collect();
                let mut best = (0, u32::MAX);
                for &x in &ids {
                    let c = ids.iter().filter(|&&y| y == x).count();
                    if c > best.0 {
                        best = (c, x);
                    }
                }
                best.1
            })
            .collect();
        let nn = t.nodes();
        Study { t, held: vec![false; 3 * nn], b: vec![0.0; 3 * nn], face }
    }
    pub fn hold(&mut self, face: u32, c: usize, keep: &dyn Fn([f64; 3]) -> bool) {
        for (k, f) in self.t.faces.iter().enumerate() {
            if self.face[k] == face {
                for &v in f {
                    if keep(self.t.x[v as usize]) {
                        self.held[3 * v as usize + c] = true;
                    }
                }
            }
        }
    }
    /// A pressure p (positive pushes in) on a face.
    pub fn pressure(&mut self, face: u32, p: f64) {
        for (k, f) in self.t.faces.iter().enumerate() {
            if self.face[k] != face {
                continue;
            }
            let (pa, pb, pc) = (self.t.x[f[0] as usize], self.t.x[f[1] as usize], self.t.x[f[2] as usize]);
            let ab = [pb[0] - pa[0], pb[1] - pa[1], pb[2] - pa[2]];
            let ac = [pc[0] - pa[0], pc[1] - pa[1], pc[2] - pa[2]];
            // the outward normal times twice the area
            let cr = [ab[1] * ac[2] - ab[2] * ac[1], ab[2] * ac[0] - ab[0] * ac[2], ab[0] * ac[1] - ab[1] * ac[0]];
            for &v in &f[3..] {
                for c in 0..3 {
                    self.b[3 * v as usize + c] -= p * 0.5 * cr[c] / 3.0;
                }
            }
        }
    }
    pub fn solve(&self) -> (Vec<f64>, usize) {
        let mut mg = super::solve::Multigrid::new(&self.t, &self.held, 1);
        let mut x = vec![0.0; self.b.len()];
        let mut apply = |u: &[f64], y: &mut [f64]| self.t.apply(u, y);
        let mut pre = |r: &[f64], z: &mut [f64]| mg.apply(&self.t, &self.held, r, z);
        let (it, _) = pcg(&mut apply, &mut pre, &self.held, &self.b, &mut x, 1e-10, 1000);
        (x, it)
    }
    /// The stress at a point: the field of the element it is in, or of the one it is least outside.
    pub fn stress_at(&self, p: [f64; 3], u: &[f64]) -> [f64; 6] {
        let mut best = (f64::INFINITY, 0usize, [0.0; 4]);
        for k in 0..self.t.el.len() {
            let g = &self.t.grad[k];
            let x0 = self.t.x[self.t.el[k][0] as usize];
            let d = [p[0] - x0[0], p[1] - x0[1], p[2] - x0[2]];
            let l1 = g[1][0] * d[0] + g[1][1] * d[1] + g[1][2] * d[2];
            let l2 = g[2][0] * d[0] + g[2][1] * d[1] + g[2][2] * d[2];
            let l3 = g[3][0] * d[0] + g[3][1] * d[1] + g[3][2] * d[2];
            let l = [1.0 - l1 - l2 - l3, l1, l2, l3];
            let out = -l.iter().cloned().fold(0.0, f64::min);
            if out < best.0 {
                best = (out, k, l);
            }
        }
        self.t.stress_at(best.1, best.2, u)
    }
    /// The element a point is in (or least outside) and its barycentric coordinates there.
    pub fn locate(&self, p: [f64; 3]) -> (usize, [f64; 4]) {
        let mut best = (f64::INFINITY, 0usize, [0.0; 4]);
        for k in 0..self.t.el.len() {
            let g = &self.t.grad[k];
            let x0 = self.t.x[self.t.el[k][0] as usize];
            let d = [p[0] - x0[0], p[1] - x0[1], p[2] - x0[2]];
            let l1 = g[1][0] * d[0] + g[1][1] * d[1] + g[1][2] * d[2];
            let l2 = g[2][0] * d[0] + g[2][1] * d[1] + g[2][2] * d[2];
            let l3 = g[3][0] * d[0] + g[3][1] * d[1] + g[3][2] * d[2];
            let l = [1.0 - l1 - l2 - l3, l1, l2, l3];
            let out = -l.iter().cloned().fold(0.0, f64::min);
            if out < best.0 {
                best = (out, k, l);
            }
        }
        (best.1, best.2)
    }
    /// The averaged (nodal) stress field at a point, through the quadratic shapes of the element it is in.
    pub fn smooth_at(&self, p: [f64; 3], ns: &[[f64; 6]]) -> [f64; 6] {
        let (k, l) = self.locate(p);
        let n = super::tet10::shapes(l);
        let mut s = [0.0; 6];
        for (i, &v) in self.t.el[k].iter().enumerate() {
            for c in 0..6 {
                s[c] += n[i] * ns[v as usize][c];
            }
        }
        s
    }
}

#[test]
#[ignore]
fn nafems_benchmarks() {
    let le = |z0: f64, z1: f64| strip_plate(&quarter_ellipse(2000.0, 1000.0, 64), &quarter_ellipse(3250.0, 2750.0, 64), z0, z1, &|_| 3);
    // LE1: pulled out round the outer edge at 10 MPa; σyy at D (2000, 0) is 92.7
    let (s, f) = le(-50.0, 50.0);
    for h in std::env::var("LE1_H").map(|v| v.split(',').filter_map(|x| x.parse().ok()).collect::<Vec<f64>>()).unwrap_or(vec![40.0, 25.0]) {
        let mut st = Study::new(&s, &f, h, 210000.0, 0.3);
        st.hold(4, 1, &|_| true);
        st.hold(5, 0, &|_| true);
        // the middle plane: the nodes on the straight walls nearest it
        let zmin = st.t.x.iter().map(|p| p[2].abs()).fold(f64::INFINITY, f64::min);
        st.hold(4, 2, &|p| (p[2].abs() - zmin).abs() < 1e-9);
        st.hold(5, 2, &|p| p[2].abs() < 0.5 * h);
        st.pressure(3, -10.0);
        let (u, it) = st.solve();
        let sy = st.stress_at([2000.0, 0.0, 0.0], &u)[1];
        println!("LE1 h {h}: {} elements, {it} iterations, σyy at D {sy:.2} MPa against 92.7 ({:+.2}%)", st.t.el.len(), 100.0 * (sy / 92.7 - 1.0));
    }
    // LE10: 1 MPa on top, outer wall held across and along, its middle line held up and down; σyy at D (2000, 0, 300) −5.38
    let (s, f) = le(-300.0, 300.0);
    let hs: Vec<f64> = std::env::var("LE10_H").map(|v| v.split(',').filter_map(|x| x.parse().ok()).collect()).unwrap_or(vec![120.0, 80.0, 50.0]);
    for h in hs {
        let mut st = Study::new(&s, &f, h, 210000.0, 0.3);
        st.hold(4, 1, &|_| true);
        st.hold(5, 0, &|_| true);
        st.hold(3, 0, &|_| true);
        st.hold(3, 1, &|_| true);
        st.hold(3, 2, &|p| p[2].abs() < 0.3 * h);
        st.pressure(1, 1.0);
        let (u, it) = st.solve();
        let sy = st.stress_at([2000.0, 0.0, 300.0], &u)[1];
        let ns = st.t.nodal_stress(&u);
        let sm = st.smooth_at([2000.0, 0.0, 300.0], &ns)[1];
        println!("LE10 h {h}: {} elements, {it} iterations, σyy at D {sy:.3} MPa against −5.38 ({:+.2}%); smoothed {sm:.3} ({:+.2}%)", st.t.el.len(), 100.0 * (sy / -5.38 - 1.0), 100.0 * (sm / -5.38 - 1.0));
    }
}

#[test]
#[ignore]
fn le1_study() {
    // a half of the plate's thickness, held on its middle plane: the plane-stress answer's 3D counterpart
    for segs in [64usize, 256] {
        let (s, f) = strip_plate(&quarter_ellipse(2000.0, 1000.0, segs), &quarter_ellipse(3250.0, 2750.0, segs), 0.0, 50.0, &|_| 3);
        for h in [40.0, 25.0, 16.0] {
            if segs == 64 && h < 20.0 {
                continue;
            }
            let mut st = Study::new(&s, &f, h, 210000.0, 0.3);
            st.hold(4, 1, &|_| true);
            st.hold(5, 0, &|_| true);
            st.hold(0, 2, &|_| true);
            st.pressure(3, -10.0);
            let (u, it) = st.solve();
            let ns = st.t.nodal_stress(&u);
            let el: Vec<String> = [0.0, 25.0, 50.0].iter().map(|&z| format!("{:.2}", st.stress_at([2000.0, 0.0, z], &u)[1])).collect();
            let sm: Vec<String> = [0.0, 25.0, 50.0].iter().map(|&z| format!("{:.2}", st.smooth_at([2000.0, 0.0, z], &ns)[1])).collect();
            // through the thickness, the average of the smoothed field
            let avg = (0..=20).map(|i| st.smooth_at([2000.0, 0.0, 2.5 * i as f64], &ns)[1] * if i == 0 || i == 20 { 0.5 } else { 1.0 }).sum::<f64>() / 20.0;
            println!("LE1 half, {segs} segments, h {h}: {} elements, {it} iterations; σyy at D, z 0/25/50: element {}, smoothed {}; average {avg:.2} ({:+.2}%)", st.t.el.len(), el.join(" "), sm.join(" "), 100.0 * (avg / 92.7 - 1.0));
        }
    }
}

/// Points every `step` along a path of straight runs, from its start to its end (n + 1 points for n steps).
fn along_path(path: &[[f64; 2]], n: usize) -> Vec<[f64; 2]> {
    let lens: Vec<f64> = path.windows(2).map(|w| (w[1][0] - w[0][0]).hypot(w[1][1] - w[0][1])).collect();
    let total: f64 = lens.iter().sum();
    (0..=n).map(|i| {
        let mut d = total * i as f64 / n as f64;
        for (k, &l) in lens.iter().enumerate() {
            if d <= l + 1e-12 || k + 1 == lens.len() {
                let t = (d / l).min(1.0);
                return [path[k][0] + t * (path[k + 1][0] - path[k][0]), path[k][1] + t * (path[k + 1][1] - path[k][1])];
            }
            d -= l;
        }
        unreachable!()
    }).collect()
}

#[test]
#[ignore]
fn hole_study() {
    // a plate 100 wide and 5 thick with a 25 hole, pulled at 100 MPa: a quarter, and half its thickness held at its middle
    let (r0, w, l, n) = (12.5, 50.0, 150.0, 96usize);
    let hole: Vec<[f64; 2]> = (0..=n).map(|i| {
        let t = std::f64::consts::FRAC_PI_2 * i as f64 / n as f64;
        [r0 * t.cos(), r0 * t.sin()]
    }).collect();
    let outline = along_path(&[[l, 0.0], [l, w], [0.0, w]], n);
    let far = |i: usize| if (outline[i][0] + outline[i + 1][0]) / 2.0 > l - 1e-6 { 6 } else { 3 };
    let kt2 = 2.0 + 0.284 * 0.75 - 0.6 * 0.75f64.powi(2) + 1.32 * 0.75f64.powi(3);
    let want = kt2 / 0.75;
    let (s, f) = strip_plate(&hole, &outline, 0.0, 2.5, &far);
    let hs: Vec<f64> = std::env::var("HOLE_H").map(|v| v.split(',').filter_map(|x| x.parse().ok()).collect()).unwrap_or(vec![1.25, 0.9, 0.65]);
    for h in hs {
        let mut st = Study::new(&s, &f, h, 210000.0, 0.3);
        st.hold(4, 1, &|_| true);
        st.hold(5, 0, &|_| true);
        st.hold(0, 2, &|_| true);
        st.pressure(6, -100.0);
        let t0 = std::time::Instant::now();
        let (u, it) = st.solve();
        let secs = t0.elapsed().as_secs_f64();
        let ns = st.t.nodal_stress(&u);
        let el: Vec<String> = [0.0, 1.25, 2.5].iter().map(|&z| format!("{:.3}", st.stress_at([0.0, r0, z], &u)[0] / 100.0)).collect();
        let sm: Vec<String> = [0.0, 1.25, 2.5].iter().map(|&z| format!("{:.3}", st.smooth_at([0.0, r0, z], &ns)[0] / 100.0)).collect();
        let avg = (0..=20).map(|i| st.smooth_at([0.0, r0, 0.125 * i as f64], &ns)[0] * if i == 0 || i == 20 { 0.5 } else { 1.0 }).sum::<f64>() / 20.0 / 100.0;
        println!("hole h {h}: {} elements, {it} iterations in {secs:.1} s; Kt at z 0/1.25/2.5: element {}, smoothed {}; average {avg:.3} against {want:.3} ({:+.2}%)", st.t.el.len(), el.join(" "), sm.join(" "), 100.0 * (avg / want - 1.0));
    }
}

#[test]
#[ignore]
fn perf_breakdown() {
    use super::solve::Multigrid;
    use std::time::Instant;
    let (s, f) = strip_plate(&quarter_ellipse(2000.0, 1000.0, 64), &quarter_ellipse(3250.0, 2750.0, 64), -300.0, 300.0, &|_| 3);
    let h: f64 = std::env::var("PERF_H").ok().and_then(|v| v.parse().ok()).unwrap_or(70.0);
    let threads = crate::pool::set_threads(std::env::var("PERF_THREADS").ok().and_then(|v| v.parse().ok()).unwrap_or(1));
    println!("on {threads} threads");
    let t0 = Instant::now();
    let mut m = stuff(&s, h);
    let t_stuff = t0.elapsed().as_secs_f64();
    let t0 = Instant::now();
    let _ = super::features::snap(&mut m, &s, &f, 5.0);
    let t_snap = t0.elapsed().as_secs_f64();
    let n = m.tets.len();
    let t0 = Instant::now();
    let t = Tet10::new(&m, vec![210000.0; n], vec![0.3; n]);
    let t_tet10 = t0.elapsed().as_secs_f64();
    let nn = t.nodes();
    let mut held = vec![false; 3 * nn];
    for (i, p) in t.x.iter().enumerate() {
        // the outer wall held (roughly: beyond the outer ellipse's 99%)
        if (p[0] / 3250.0).powi(2) + (p[1] / 2750.0).powi(2) > 0.99 {
            for c in 0..3 {
                held[3 * i + c] = true;
            }
        }
    }
    let mut b = vec![0.0; 3 * nn];
    for i in 0..nn {
        if t.x[i][2] > 300.0 - 1e-6 && !held[3 * i + 2] {
            b[3 * i + 2] = -1.0;
        }
    }
    let mut u = vec![0.0; 3 * nn];
    let t0 = Instant::now();
    t.apply(&b, &mut u);
    let t_apply = t0.elapsed().as_secs_f64();
    let t0 = Instant::now();
    let d = t.diagonal();
    let t_diag = t0.elapsed().as_secs_f64();
    let dinv: Vec<f64> = (0..3 * nn).map(|i| if held[i] { 0.0 } else { 1.0 / d[i] }).collect();
    let t0 = Instant::now();
    let a2 = |u: &[f64], y: &mut [f64]| {
        t.apply(u, y);
        for i in 0..y.len() {
            if held[i] {
                y[i] = 0.0;
            }
        }
    };
    let top = super::amg::top(&a2, &dinv, None, 12);
    let t_top = t0.elapsed().as_secs_f64();
    if std::env::var("PERF_TOPS").is_ok() {
        let power = |steps: usize| {
            let n = dinv.len();
            let mut x: Vec<f64> = (0..n).map(|i| 1.0 + ((i * 7919) % 101) as f64 / 101.0).collect();
            let mut y = vec![0.0; n];
            let mut lam = 1.0;
            for _ in 0..steps {
                let nx = x.iter().map(|v| v * v).sum::<f64>().sqrt();
                for v in x.iter_mut() {
                    *v /= nx;
                }
                a2(&x, &mut y);
                for i in 0..n {
                    y[i] *= dinv[i];
                }
                lam = x.iter().zip(&y).map(|(a, b)| a * b).sum::<f64>();
                std::mem::swap(&mut x, &mut y);
            }
            lam
        };
        println!("top of D⁻¹A: power 12 {:.4}, power 60 {:.4}; Lanczos (×1.05) 6 {:.4}, 10 {:.4}, 20 {:.4}, 40 {:.4}", power(12), power(60), super::amg::top(&a2, &dinv, None, 6), super::amg::top(&a2, &dinv, None, 10), super::amg::top(&a2, &dinv, None, 20), super::amg::top(&a2, &dinv, None, 40));
    }
    let t0 = Instant::now();
    let mut dof1 = vec![u32::MAX; 3 * t.corners];
    let mut k = 0;
    for i in 0..3 * t.corners {
        if !held[i] {
            dof1[i] = k;
            k += 1;
        }
    }
    let a1 = super::solve::linear_stiffness(&t, &dof1, k as usize);
    let t_lin = t0.elapsed().as_secs_f64();
    let t0 = Instant::now();
    let mut mg = Multigrid::new(&t, &held, 2);
    let t_mg = t0.elapsed().as_secs_f64();
    let mut x = vec![0.0; 3 * nn];
    let t0 = Instant::now();
    let mut z = vec![0.0; 3 * nn];
    mg.apply(&t, &held, &b, &mut z);
    let t_pre = t0.elapsed().as_secs_f64();
    let t0 = Instant::now();
    let mut apply = |u: &[f64], y: &mut [f64]| t.apply(u, y);
    let mut pre = |r: &[f64], z: &mut [f64]| mg.apply(&t, &held, r, z);
    let (it, res) = super::solve::pcg(&mut apply, &mut pre, &held, &b, &mut x, 1e-6, 1000);
    let t_pcg = t0.elapsed().as_secs_f64();
    println!(
        "h {h}: {n} elements, {nn} nodes, {} corner-model nonzeros; stuff {t_stuff:.3} s, snap {t_snap:.3}, tet10 {t_tet10:.3}, one apply {t_apply:.3}, diagonal {t_diag:.3}, top {top:.3} in {t_top:.3}, linear stiffness {t_lin:.3}, multigrid setup {t_mg:.3} (levels {:?}), one preconditioner {t_pre:.3}; pcg to 1e-6: {it} iterations (residual {res:.1e}) in {t_pcg:.3} s ({:.3} s each)",
        a1.val.len(),
        mg.amg.sizes(),
        t_pcg / it.max(1) as f64
    );
    let sum: f64 = x.iter().map(|v| v.abs()).sum();
    println!("check: Σ|u| = {sum:e} ({:016x})", sum.to_bits());
    let t0 = Instant::now();
    let ns = t.nodal_stress(&x);
    let t_spr = t0.elapsed().as_secs_f64();
    let t0 = Instant::now();
    let nm = t.nodal_mean(&x);
    let t_mean = t0.elapsed().as_secs_f64();
    let sig: f64 = ns.iter().map(|v| v.iter().map(|c| c.abs()).sum::<f64>()).sum();
    println!("stresses at the nodes: patch recovery {t_spr:.3} s, plain means {t_mean:.3} s ({} nodes); Σ|σ| {sig:e} ({:016x})", nm.len(), sig.to_bits());
    crate::pool::set_threads(1);
}

#[test]
#[ignore]
fn snapped_angles() {
    let (r0, w, l, n) = (12.5, 50.0, 150.0, 96usize);
    let hole: Vec<[f64; 2]> = (0..=n).map(|i| {
        let t = std::f64::consts::FRAC_PI_2 * i as f64 / n as f64;
        [r0 * t.cos(), r0 * t.sin()]
    }).collect();
    let outline = along_path(&[[l, 0.0], [l, w], [0.0, w]], n);
    let far = |i: usize| if (outline[i][0] + outline[i + 1][0]) / 2.0 > l - 1e-6 { 6 } else { 3 };
    let (s, f) = strip_plate(&hole, &outline, 0.0, 2.5, &far);
    for h in [0.9, 0.65] {
        let mut m = stuff(&s, h);
        let before = hist(&m);
        let _ = super::features::snap(&mut m, &s, &f, 5.0);
        println!("hole h {h}: {} tets; smallest dihedral, before snapping {before:?}; after {:?}", m.tets.len(), hist(&m));
    }
    fn hist(m: &TetMesh) -> Vec<(u32, usize)> {
        let mut c = [0usize; 8];
        let edges = [5.0, 7.5, 10.0, 12.5, 15.0, 20.0, 30.0, 180.0];
        for t in &m.tets {
            let p = t.map(|i| m.nodes[i as usize]);
            let a = dihedrals(p).0;
            let k = edges.iter().position(|&e| a < e).unwrap_or(7);
            c[k] += 1;
        }
        edges.iter().zip(c).map(|(&e, n)| (e as u32, n)).collect()
    }
}

#[test]
fn model_cantilever() {
    use super::study::Model;
    // the cuboid's triangles with every face's corners its own (as a solid's tessellation comes, face by face)
    let s = cuboid([0.0, 0.0, 0.0], [100.0, 10.0, 10.0]);
    let mut pts = Vec::new();
    let mut tris = Vec::new();
    for t in &s.t {
        let b = pts.len() as u32;
        for &v in t {
            pts.push(s.p[v as usize]);
        }
        tris.push([b, b + 1, b + 2]);
    }
    let (e, nu) = (210000.0, 0.3);
    let mut m = Model::new(&pts, &tris, None, None, 30.0, 2.5, e, nu).unwrap();
    assert_eq!(m.open_edges, 0);
    assert_eq!(m.report.corners, 8);
    assert!((m.volume - 10000.0).abs() < 1e-6, "volume {}", m.volume);
    let nn = m.t.nodes();
    // the faces at x = 0 and x = 100, by where their triangles are
    let at_x = |m: &Model, k: usize, x: f64| m.face[k] != NONE && m.t.faces[k][..3].iter().all(|&v| (m.t.x[v as usize][0] - x).abs() < 1e-9);
    let mut held = vec![false; 3 * nn];
    for k in 0..m.t.faces.len() {
        if at_x(&m, k, 0.0) {
            for &v in &m.t.faces[k] {
                for c in 0..3 {
                    held[3 * v as usize + c] = true;
                }
            }
        }
    }
    let mut b = vec![0.0; 3 * nn];
    let mut area = 0.0;
    for k in 0..m.t.faces.len() {
        if at_x(&m, k, 100.0) {
            let f = m.t.faces[k];
            let (pa, pb, pc) = (m.t.x[f[0] as usize], m.t.x[f[1] as usize], m.t.x[f[2] as usize]);
            let a = 0.5 * ((pb[1] - pa[1]) * (pc[2] - pa[2]) - (pb[2] - pa[2]) * (pc[1] - pa[1])).abs();
            area += a;
            for &v in &f[3..] {
                b[3 * v as usize + 2] -= a / 3.0;
            }
        }
    }
    assert!((area - 100.0).abs() < 1e-9, "end area {area}");
    m.hold(held);
    m.start(&b, &vec![0.0; 3 * nn], 1e-8, 500);
    let mut steps = 0;
    while m.step(5) {
        steps += 1;
    }
    let (it, res, ok, u) = m.state().unwrap();
    assert!(ok, "{it} iterations, residual {res}");
    let u = u.to_vec();
    let ns = m.t.nodal_stress(&u);
    let i = 10f64.powi(4) / 12.0;
    let want = 100.0 * 100f64.powi(3) / (3.0 * e * i) + 100.0 * 100.0 / ((5.0 / 6.0) * (e / 2.6) * 100.0);
    let (d, _) = m.sample([100.0, 5.0, 5.0], &u, &ns).unwrap();
    // the bending stress at the top of the root, a little way in: M·c/I
    let (_, s) = m.sample([20.0, 5.0, 10.0], &u, &ns).unwrap();
    let want_s = 100.0 * 80.0 * 5.0 / i;
    println!("model cantilever: {} elements, {it} iterations ({steps} calls), levels {:?}; end moves {:.5} against {want:.5} ({:+.2}%), σxx at x 20 top {:.2} against {want_s:.2} ({:+.2}%)", m.t.el.len(), m.levels(), -d[2], 100.0 * (-d[2] / want - 1.0), s[0], 100.0 * (s[0] / want_s - 1.0));
    assert!((-d[2] / want - 1.0).abs() < 0.01);
    assert!((s[0] / want_s - 1.0).abs() < 0.02);
}
