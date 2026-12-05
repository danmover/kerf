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

/// A box meshed as a part, its triangles with every face's corners its own (as a solid's tessellation comes).
pub(super) fn box_model(lo: [f64; 3], hi: [f64; 3], h: f64, e: f64, nu: f64) -> super::study::Model {
    let s = cuboid(lo, hi);
    let mut pts = Vec::new();
    let mut tris = Vec::new();
    for t in &s.t {
        let b = pts.len() as u32;
        for &v in t {
            pts.push(s.p[v as usize]);
        }
        tris.push([b, b + 1, b + 2]);
    }
    super::study::Model::new(&pts, &tris, None, None, 30.0, h, e, nu).unwrap()
}

/// Solves parts tied together: supports (3 a node over all the parts' nodes in turn) and loads b; the movements.
pub(super) fn joined_solve(parts: &[&super::study::Model], held: Vec<bool>, b: &[f64], tol: f64) -> (super::joined::Joined, Vec<f64>, usize) {
    use super::joined::Joined;
    let ts: Vec<&Tet10> = parts.iter().map(|m| &m.t).collect();
    let hs: Vec<f64> = parts.iter().map(|m| m.h).collect();
    let mut j = Joined::new(&ts, &hs);
    j.hold(&ts, held);
    let n = 3 * j.nodes();
    j.start(&ts, b, &vec![0.0; n], tol, 2000);
    while j.step(&ts, 10) {}
    let (it, res, ok, u) = j.state().unwrap();
    assert!(ok, "{it} iterations, residual {res}");
    (j, u, it)
}

/// Each boundary face of part k (its six nodes, numbered over all the parts) whose corners all satisfy `on`, with its area.
pub(super) fn faces_where(m: &super::study::Model, o: u32, on: &dyn Fn([f64; 3]) -> bool) -> Vec<([u32; 6], f64)> {
    let mut out = Vec::new();
    for f in &m.t.faces {
        if f[..3].iter().all(|&v| on(m.t.x[v as usize])) {
            let (pa, pb, pc) = (m.t.x[f[0] as usize], m.t.x[f[1] as usize], m.t.x[f[2] as usize]);
            let u = [pb[0] - pa[0], pb[1] - pa[1], pb[2] - pa[2]];
            let v = [pc[0] - pa[0], pc[1] - pa[1], pc[2] - pa[2]];
            let c = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
            out.push((f.map(|v| v + o), 0.5 * (c[0] * c[0] + c[1] * c[1] + c[2] * c[2]).sqrt()));
        }
    }
    out
}

#[test]
fn glued_blocks_pass_the_patch_test() {
    // two blocks stacked, meshed apart with different lattices (the upper finer, so it follows the lower), pulled
    // evenly: the stress is the pull everywhere, and the movement the exact linear field
    let (e, nu, p) = (70000.0, 0.33, 1.0);
    let a = box_model([0.0, 0.0, 0.0], [10.0, 10.0, 10.0], 2.5, e, nu);
    let b = box_model([0.0, 0.0, 10.0], [10.0, 10.0, 20.0], 1.9, e, nu);
    let o = a.t.nodes() as u32;
    let n = a.t.nodes() + b.t.nodes();
    let mut held = vec![false; 3 * n];
    for (m, off) in [(&a, 0u32), (&b, o)] {
        for (v, x) in m.t.x.iter().enumerate() {
            let g = 3 * (v + off as usize);
            // the base held up, and the faces x = 0 and y = 0 held across them (where the exact field leaves them)
            if x[2].abs() < 1e-9 {
                held[g + 2] = true;
            }
            if x[0].abs() < 1e-9 {
                held[g] = true;
            }
            if x[1].abs() < 1e-9 {
                held[g + 1] = true;
            }
        }
    }
    let mut f = vec![0.0; 3 * n];
    let mut area = 0.0;
    for (q, ar) in faces_where(&b, o, &|x| (x[2] - 20.0).abs() < 1e-9) {
        area += ar;
        for &v in &q[3..] {
            f[3 * v as usize + 2] += p * ar / 3.0;
        }
    }
    assert!((area - 100.0).abs() < 1e-9);
    let (j, u, it) = joined_solve(&[&a, &b], held, &f, 1e-12);
    assert_eq!(j.pairs.len(), 1);
    let pair = j.pairs[0];
    assert_eq!((pair.to, pair.from), (0, 1), "the finer block follows the coarser");
    assert!((pair.area - 100.0).abs() < 1e-6, "glued area {}", pair.area);
    // the exact field: u = (−ν·p·x/E, −ν·p·y/E, p·z/E)
    let mut worst: f64 = 0.0;
    for (m, off) in [(&a, 0usize), (&b, o as usize)] {
        for (v, x) in m.t.x.iter().enumerate() {
            let want = [-nu * p * x[0] / e, -nu * p * x[1] / e, p * x[2] / e];
            for d in 0..3 {
                worst = worst.max((u[3 * (v + off) + d] - want[d]).abs());
            }
        }
    }
    let scale = p * 20.0 / e;
    let mut sworst: f64 = 0.0;
    for (k, (m, off)) in [(&a, 0usize), (&b, o as usize)].into_iter().enumerate() {
        let s = m.t.nodal_stress(&u[3 * off..3 * (off + m.t.nodes())]);
        // the worst by distance from the glued faces, in lattice spacings
        let mut by = [0.0f64; 6];
        for (v, r) in s.iter().enumerate() {
            let want = [0.0, 0.0, p, 0.0, 0.0, 0.0];
            let mut w: f64 = 0.0;
            for c in 0..6 {
                w = w.max((r[c] - want[c]).abs());
            }
            sworst = sworst.max(w);
            let dz = ((m.t.x[v][2] - 10.0).abs() / m.h).floor() as usize;
            by[dz.min(5)] = by[dz.min(5)].max(w);
        }
        println!("part {k}: worst stress error by distance from the glue (lattice spacings 0, 1, ...): {:?}", by.map(|v| (v * 1e4).round() / 1e4));
    }
    println!("glued blocks: {} + {} nodes, {} tied, {it} iterations; movement off by {:.1e} of its size, stress by {:.1e} of the pull", a.t.nodes(), b.t.nodes(), j.ties().len(), worst / scale, sworst / p);
    assert!(worst < 1e-8 * scale, "movement off by {worst}");
    assert!(sworst < 1e-6 * p, "stress off by {sworst}");
}

#[test]
fn glued_halves_bend_as_one_bar() {
    // the cantilever of model_cantilever cut in two at its middle, the halves meshed apart (the outer finer) and glued
    let (e, nu) = (210000.0, 0.3);
    let whole = box_model([0.0, 0.0, 0.0], [100.0, 10.0, 10.0], 2.5, e, nu);
    let a = box_model([0.0, 0.0, 0.0], [50.0, 10.0, 10.0], 2.5, e, nu);
    let b = box_model([50.0, 0.0, 0.0], [100.0, 10.0, 10.0], 2.2, e, nu);
    let tip = |parts: &[&super::study::Model]| -> (f64, usize) {
        let n: usize = parts.iter().map(|m| m.t.nodes()).sum();
        let mut held = vec![false; 3 * n];
        let mut f = vec![0.0; 3 * n];
        let mut off = 0usize;
        for m in parts {
            for (v, x) in m.t.x.iter().enumerate() {
                if x[0].abs() < 1e-9 {
                    for d in 0..3 {
                        held[3 * (v + off) + d] = true;
                    }
                }
            }
            for (q, ar) in faces_where(m, off as u32, &|x| (x[0] - 100.0).abs() < 1e-9) {
                for &v in &q[3..] {
                    f[3 * v as usize + 2] -= ar / 3.0;
                }
            }
            off += m.t.nodes();
        }
        let (_, u, it) = joined_solve(parts, held, &f, 1e-9);
        // the end's movement down, at its middle: the mean over the end face's nodes
        let mut off = 0usize;
        let (mut s, mut c) = (0.0, 0.0);
        for m in parts {
            for (v, x) in m.t.x.iter().enumerate() {
                if (x[0] - 100.0).abs() < 1e-9 {
                    s -= u[3 * (v + off) + 2];
                    c += 1.0;
                }
            }
            off += m.t.nodes();
        }
        (s / c, it)
    };
    let (w, iw) = tip(&[&whole]);
    let (g, ig) = tip(&[&a, &b]);
    println!("glued halves: whole bar's end moves {w:.6} ({iw} iterations), the glued halves' {g:.6} ({ig} iterations), {:+.3}%", 100.0 * (g / w - 1.0));
    assert!((g / w - 1.0).abs() < 0.003);
}

/// A solid round bar's surface: radius r, z from z0 to z1, n sides.
pub fn cylinder(r: f64, z0: f64, z1: f64, n: usize) -> Surface {
    let mut p = vec![[0.0, 0.0, z0], [0.0, 0.0, z1]];
    for z in [z0, z1] {
        for j in 0..n {
            let a = 2.0 * std::f64::consts::PI * j as f64 / n as f64;
            p.push([r * a.cos(), r * a.sin(), z]);
        }
    }
    let at = |s: usize, j: usize| (2 + s * n + j % n) as u32;
    let mut t = Vec::new();
    for j in 0..n {
        t.push([0, at(0, j + 1), at(0, j)]);
        t.push([1, at(1, j), at(1, j + 1)]);
        t.push([at(0, j), at(0, j + 1), at(1, j + 1)]);
        t.push([at(0, j), at(1, j + 1), at(1, j)]);
    }
    Surface::new(p, t)
}

/// A surface meshed as a part, its triangles' corners each their own.
pub fn surface_model(s: &Surface, h: f64, e: f64, nu: f64) -> super::study::Model {
    let mut pts = Vec::new();
    let mut tris = Vec::new();
    for t in &s.t {
        let b = pts.len() as u32;
        for &v in t {
            pts.push(s.p[v as usize]);
        }
        tris.push([b, b + 1, b + 2]);
    }
    super::study::Model::new(&pts, &tris, None, None, 30.0, h, e, nu).unwrap()
}

#[test]
fn glued_round_bar_bends_as_one() {
    // a round bar of radius 10 as a core of radius 5 glued in a tube (their lattices each on its own box, so unlike
    // where they meet), held at its foot and pushed sideways at its top: as the bar in one piece at the same spacing
    // (-0.05%; -0.002% with a spacing of 1)
    let (e, nu) = (70000.0, 0.33);
    let whole = surface_model(&cylinder(10.0, 0.0, 40.0, 48), 1.6, e, nu);
    let core = surface_model(&cylinder(5.0, 0.0, 40.0, 48), 1.6, e, nu);
    let tube = surface_model(&ring(5.0, 10.0, 0.0, 40.0, 48), 1.6, e, nu);
    let run = |parts: &[&super::study::Model]| -> (f64, Vec<f64>, usize, usize) {
        let n: usize = parts.iter().map(|m| m.t.nodes()).sum();
        let mut held = vec![false; 3 * n];
        let mut f = vec![0.0; 3 * n];
        let mut off = 0usize;
        let mut area = 0.0;
        for m in parts {
            for (v, x) in m.t.x.iter().enumerate() {
                if x[2].abs() < 1e-9 {
                    for d in 0..3 {
                        held[3 * (v + off) + d] = true;
                    }
                }
            }
            for (q, ar) in faces_where(m, off as u32, &|x| (x[2] - 40.0).abs() < 1e-9) {
                area += ar;
                for &v in &q[3..] {
                    f[3 * v as usize] += 1000.0 * ar / 3.0;
                }
            }
            off += m.t.nodes();
        }
        for v in f.iter_mut() {
            *v /= area;
        }
        let (j, u, it) = joined_solve(parts, held, &f, 1e-9);
        // the top's mean movement sideways, and the bending stress at points either side of the glue
        let (mut s, mut c) = (0.0, 0.0);
        let mut off = 0usize;
        for m in parts {
            for (v, x) in m.t.x.iter().enumerate() {
                if (x[2] - 40.0).abs() < 1e-9 {
                    s += u[3 * (v + off)];
                    c += 1.0;
                }
            }
            off += m.t.nodes();
        }
        let pts = [[4.2, 0.0, 15.0], [5.8, 0.0, 15.0], [0.0, 4.2, 15.0], [7.5, 0.0, 15.0]];
        let mut sig = vec![f64::NAN; pts.len()];
        let mut off = 0usize;
        for m in parts {
            let um = &u[3 * off..3 * (off + m.t.nodes())];
            let ns = m.t.nodal_stress(um);
            for (i, p) in pts.iter().enumerate() {
                if let Some((k, l)) = locate_in(m, *p) {
                    let n = super::tet10::shapes(l);
                    sig[i] = (0..10).map(|a| n[a] * ns[m.t.el[k][a] as usize][2]).sum();
                }
            }
            off += m.t.nodes();
        }
        (s / c, sig, it, j.ties().len())
    };
    let (dw, sw, iw, _) = run(&[&whole]);
    let (dg, sg, ig, nt) = run(&[&core, &tube]);
    println!("glued round bar: whole top moves {dw:.6} ({iw} iterations), glued {dg:.6} ({ig} iterations, {nt} tied), {:+.3}%", 100.0 * (dg / dw - 1.0));
    for i in 0..sw.len() {
        println!("  σzz at point {i}: whole {:.4}, glued {:.4}", sw[i], sg[i]);
    }
    assert!((dg / dw - 1.0).abs() < 0.002);
    let peak = sw.iter().fold(0.0f64, |m, v| m.max(v.abs()));
    for i in 0..sw.len() {
        assert!((sg[i] - sw[i]).abs() < 0.005 * peak, "point {i}");
    }
}

/// The element a point is in (by a search over every element) and its barycentric coordinates.
fn locate_in(m: &super::study::Model, p: [f64; 3]) -> Option<(usize, [f64; 4])> {
    for (k, q) in m.t.el.iter().enumerate() {
        let g = &m.t.grad[k];
        let x0 = m.t.x[q[0] as usize];
        let r = [p[0] - x0[0], p[1] - x0[1], p[2] - x0[2]];
        let l1 = g[1][0] * r[0] + g[1][1] * r[1] + g[1][2] * r[2];
        let l2 = g[2][0] * r[0] + g[2][1] * r[1] + g[2][2] * r[2];
        let l3 = g[3][0] * r[0] + g[3][1] * r[1] + g[3][2] * r[2];
        let l = [1.0 - l1 - l2 - l3, l1, l2, l3];
        if l.iter().all(|&v| v >= -1e-9) {
            return Some((k, l));
        }
    }
    None
}

#[test]
fn three_glued_blocks_pass_the_patch_test() {
    // a base with two blocks on it side by side, each touching the other: the right block follows both the base and
    // its neighbour, whose nodes along the line the three meet follow the base in turn
    let (e, nu, p) = (70000.0, 0.33, 1.0);
    let a = box_model([0.0, 0.0, 0.0], [20.0, 10.0, 5.0], 2.5, e, nu);
    let b = box_model([0.0, 0.0, 5.0], [10.0, 10.0, 15.0], 2.2, e, nu);
    let c = box_model([10.0, 0.0, 5.0], [20.0, 10.0, 15.0], 1.9, e, nu);
    let parts = [&a, &b, &c];
    let n: usize = parts.iter().map(|m| m.t.nodes()).sum();
    let mut held = vec![false; 3 * n];
    let mut f = vec![0.0; 3 * n];
    let mut off = 0usize;
    for m in parts {
        for (v, x) in m.t.x.iter().enumerate() {
            let g = 3 * (v + off);
            if x[2].abs() < 1e-9 {
                held[g + 2] = true;
            }
            if x[0].abs() < 1e-9 {
                held[g] = true;
            }
            if x[1].abs() < 1e-9 {
                held[g + 1] = true;
            }
        }
        for (q, ar) in faces_where(m, off as u32, &|x| (x[2] - 15.0).abs() < 1e-9) {
            for &v in &q[3..] {
                f[3 * v as usize + 2] += p * ar / 3.0;
            }
        }
        off += m.t.nodes();
    }
    let (j, u, it) = joined_solve(&parts, held, &f, 1e-12);
    let mut worst: f64 = 0.0;
    let mut off = 0usize;
    for m in parts {
        let s = m.t.nodal_stress(&u[3 * off..3 * (off + m.t.nodes())]);
        for r in &s {
            let want = [0.0, 0.0, p, 0.0, 0.0, 0.0];
            for k in 0..6 {
                worst = worst.max((r[k] - want[k]).abs());
            }
        }
        off += m.t.nodes();
    }
    println!("three glued blocks: pairs {:?}, {} tied, {it} iterations, stress off by {:.1e} of the pull", j.pairs.iter().map(|p| (p.to, p.from, p.nodes, (p.area * 10.0).round() / 10.0)).collect::<Vec<_>>(), j.ties().len(), worst / p);
    assert_eq!(j.pairs.len(), 3);
    assert!(worst < 1e-6 * p, "stress off by {worst}");
}

/// An L-shaped bar: the outline (x, z) of points pts, counter-clockwise, extruded along y from 0 to w; caps from the
/// triangles given (by the outline's points).
fn prism(pts: &[[f64; 2]], caps: &[[usize; 3]], w: f64) -> Surface {
    let n = pts.len();
    let mut p = Vec::new();
    for y in [0.0, w] {
        for q in pts {
            p.push([q[0], y, q[1]]);
        }
    }
    let mut t = Vec::new();
    // the outline runs counter-clockwise seen from −y (x right, z up), so the cap at y = 0 (facing −y) turns as it does
    for c in caps {
        t.push([c[0] as u32, c[1] as u32, c[2] as u32]);
        t.push([(n + c[0]) as u32, (n + c[2]) as u32, (n + c[1]) as u32]);
    }
    for i in 0..n {
        let j = (i + 1) % n;
        t.push([i as u32, (n + j) as u32, j as u32]);
        t.push([i as u32, (n + i) as u32, (n + j) as u32]);
    }
    let s = Surface::new(p, t);
    assert!(s.volume() > 0.0, "the prism faces in");
    s
}

#[test]
fn block_glued_in_a_corner_passes_the_patch_test() {
    // a block seated in the inside corner of an L, glued on its foot and its back to the same part. Pulled up, the
    // stress is the pull everywhere. Pulled sideways it is off along the corner's edge: the nodes there take the
    // foot's stretch (the larger), whose multipliers cannot carry the back's pull too (4% at the edge, 1.2% a spacing
    // off, as the dual mortar method gives at its crosspoints)
    let (e, nu, p) = (70000.0, 0.33, 1.0);
    let l = prism(&[[0.0, 0.0], [20.0, 0.0], [20.0, 5.0], [5.0, 5.0], [5.0, 15.0], [0.0, 15.0]], &[[0, 1, 2], [0, 2, 3], [0, 3, 4], [0, 4, 5]], 10.0);
    let a = surface_model(&l, 2.3, e, nu);
    let b = box_model([5.0, 0.0, 5.0], [20.0, 10.0, 15.0], 1.9, e, nu);
    let parts = [&a, &b];
    for axis in [2usize, 0] {
        let n: usize = parts.iter().map(|m| m.t.nodes()).sum();
        let mut held = vec![false; 3 * n];
        let mut f = vec![0.0; 3 * n];
        let mut off = 0usize;
        let far = if axis == 2 { 15.0 } else { 20.0 };
        for m in parts {
            for (v, x) in m.t.x.iter().enumerate() {
                for d in 0..3 {
                    if x[d].abs() < 1e-9 {
                        held[3 * (v + off) + d] = true;
                    }
                }
            }
            for (q, ar) in faces_where(m, off as u32, &|x| (x[axis] - far).abs() < 1e-9) {
                for &v in &q[3..] {
                    f[3 * v as usize + axis] += p * ar / 3.0;
                }
            }
            off += m.t.nodes();
        }
        let (j, u, it) = joined_solve(&parts, held, &f, 1e-12);
        let mut worst: f64 = 0.0;
        // and the worst a lattice spacing or more from the corner's edge (x = 5, z = 5)
        let mut away: f64 = 0.0;
        let mut off = 0usize;
        for m in parts {
            let s = m.t.nodal_stress(&u[3 * off..3 * (off + m.t.nodes())]);
            for (v, r) in s.iter().enumerate() {
                let mut want = [0.0; 6];
                want[axis] = p;
                let x = m.t.x[v];
                let edge = ((x[0] - 5.0).powi(2) + (x[2] - 5.0).powi(2)).sqrt();
                for k in 0..6 {
                    worst = worst.max((r[k] - want[k]).abs());
                    if edge >= m.h {
                        away = away.max((r[k] - want[k]).abs());
                    }
                }
            }
            off += m.t.nodes();
        }
        println!("block in a corner, pulled along {axis}: {} tied, {it} iterations, stress off by {:.1e} of the pull, {:.1e} a spacing from the corner's edge", j.ties().len(), worst / p, away / p);
        if axis == 2 {
            assert!(worst < 1e-6 * p);
        } else {
            assert!(worst < 0.05 * p && away < 0.015 * p);
        }
    }
}

#[test]
fn overlapping_halves_join_through_the_overlap() {
    // the glued halves drawn overlapping by 4 mm (the outer one's end inside the inner one, deeper than the reach): the
    // outer half's nodes in the overlap follow the inner one's elements round them, so the bar bends as one, a little
    // stiffer for the overlap's double material (about 1.5% at the tip, from the bending moment there), and the faces
    // inside the other part are buried
    let (e, nu) = (210000.0, 0.3);
    let whole = box_model([0.0, 0.0, 0.0], [100.0, 10.0, 10.0], 2.5, e, nu);
    let a = box_model([0.0, 0.0, 0.0], [52.0, 10.0, 10.0], 2.5, e, nu);
    let b = box_model([48.0, 0.0, 0.0], [100.0, 10.0, 10.0], 2.2, e, nu);
    let tip = |parts: &[&super::study::Model]| -> (f64, super::joined::Joined) {
        let n: usize = parts.iter().map(|m| m.t.nodes()).sum();
        let mut held = vec![false; 3 * n];
        let mut f = vec![0.0; 3 * n];
        let mut off = 0usize;
        for m in parts {
            for (v, x) in m.t.x.iter().enumerate() {
                if x[0].abs() < 1e-9 {
                    for d in 0..3 {
                        held[3 * (v + off) + d] = true;
                    }
                }
            }
            for (q, ar) in faces_where(m, off as u32, &|x| (x[0] - 100.0).abs() < 1e-9) {
                for &v in &q[3..] {
                    f[3 * v as usize + 2] -= ar / 3.0;
                }
            }
            off += m.t.nodes();
        }
        let (j, u, _) = joined_solve(parts, held, &f, 1e-9);
        let mut off = 0usize;
        let (mut s, mut c) = (0.0, 0.0);
        for m in parts {
            for (v, x) in m.t.x.iter().enumerate() {
                if (x[0] - 100.0).abs() < 1e-9 {
                    s -= u[3 * (v + off) + 2];
                    c += 1.0;
                }
            }
            off += m.t.nodes();
        }
        (s / c, j)
    };
    let (w, _) = tip(&[&whole]);
    let (g, j) = tip(&[&a, &b]);
    println!("overlapping halves: whole bar's end moves {w:.6}, the overlapping halves' {g:.6}, {:+.3}%; {} nodes inside the other part", 100.0 * (g / w - 1.0), j.inside.len());
    assert!(!j.inside.is_empty() && j.inside.iter().all(|t| t.part == 0));
    assert!(g < w && g / w > 0.97);
    // the faces inside the other part: the outer half's end at x = 48 and the inner half's at x = 52, and no other
    for (k, m) in [&a, &b].iter().enumerate() {
        let end = if k == 0 { 52.0 } else { 48.0 };
        for (f, q) in m.t.faces.iter().enumerate() {
            let c = [0, 1, 2].map(|d| (m.t.x[q[0] as usize][d] + m.t.x[q[1] as usize][d] + m.t.x[q[2] as usize][d]) / 3.0);
            let at_end = q[..3].iter().all(|&v| (m.t.x[v as usize][0] - end).abs() < 1e-9);
            let within = c[0] > 48.0 + 1e-6 && c[0] < 52.0 - 1e-6;
            if at_end {
                assert!(j.buried[k][f], "part {k}'s face at x = {end} is inside the other part");
            } else if !within {
                assert!(!j.buried[k][f], "part {k}'s face at {c:?} is on the outside");
            }
        }
    }
}

#[test]
fn a_bar_shrunk_and_held_at_both_ends_pulls_evenly() {
    // a steel bar 100 long, 10 × 10, shrunk by delta between x = 41.3 and 58.9 (across the elements, as a tightened
    // bolt's free length is): held at both ends it is a bar delta short stretched to fit, a tension E·A·delta/L all
    // along it and nothing else anywhere (however the mesh crosses where the shrink starts and ends); let go at one
    // end, it is shorter by delta and carries nothing. Then shrunk all at once at x = 50 (from one node to the next):
    // the same
    let (e, nu, delta) = (210000.0, 0.3, 0.01);
    let mut m = box_model([0.0, 0.0, 0.0], [100.0, 10.0, 10.0], 2.5, e, nu);
    let nn = m.t.nodes();
    let want_n = e * 100.0 * delta / 100.0;
    for (t0, t1) in [(41.3, 58.9), (50.0, 50.0)] {
        m.t.set_shrink([0.0, 5.0, 5.0], [1.0, 0.0, 0.0], t0, t1, delta);
        for both in [true, false] {
            // rollers: the ends along x (one or both), the faces y = 0 and z = 0 across them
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
            let mut b = vec![0.0; 3 * nn];
            m.t.shrink_load(&mut b);
            for (bi, &h) in b.iter_mut().zip(&held) {
                if h {
                    *bi = 0.0;
                }
            }
            m.hold(held);
            m.start(&b, &vec![0.0; 3 * nn], 1e-11, 4000);
            while m.step(10) {}
            let (it, res, ok, u) = m.state().unwrap();
            assert!(ok, "{it} iterations, residual {res}");
            let u = u.to_vec();
            let want = if both { want_n } else { 0.0 };
            let sec: Vec<([f64; 3], f64)> = [20.3, 41.3, 50.3, 58.0, 80.3].iter().map(|&x| m.t.section(&u, [x, 5.0, 5.0], [1.0, 0.0, 0.0])).collect();
            let ends: Vec<usize> = (0..nn).filter(|&i| (m.t.x[i][0] - 100.0).abs() < 1e-9).collect();
            let end = ends.iter().map(|&i| u[3 * i]).sum::<f64>() / ends.len() as f64;
            // the stress anywhere: a tension want/A along the bar and nothing else
            let mut off = 0.0f64;
            for k in 0..m.t.el.len() {
                for l in [[0.25; 4], [1.0, 0.0, 0.0, 0.0], [0.0, 0.5, 0.5, 0.0]] {
                    let s = m.t.stress_at(k, l, &u);
                    let d = [s[0] - want / 100.0, s[1], s[2], s[3], s[4], s[5]];
                    off = off.max(d.iter().fold(0.0f64, |a, &x| a.max(x.abs())));
                }
            }
            println!("bar shrunk {t0}..{t1} (both ends held: {both}): {it} iterations; tension {:?} against {want:.4}, shear {:?}, far end moves {end:.7}, stress off a plain tension by at most {off:.2e} MPa (of {:.1})", sec.iter().map(|s| format!("{:.4}", s.0[0])).collect::<Vec<_>>(), sec.iter().map(|s| format!("{:.1e}", s.0[1].abs().max(s.0[2].abs()))).collect::<Vec<_>>(), want_n / 100.0);
            for (f, a) in &sec {
                assert!((a - 100.0).abs() < 1e-9, "cut area {a}");
                assert!((f[0] - want).abs() < 1e-6 * want_n, "tension {} against {want}", f[0]);
                assert!(f[1].abs().max(f[2].abs()) < 1e-6 * want_n, "shear across the bar {f:?}");
            }
            assert!(off < 1e-6 * want_n / 100.0, "the stress is off a plain tension by {off} MPa");
            if !both {
                assert!((end / -delta - 1.0).abs() < 1e-6, "free end moves {end}");
            }
        }
    }
}
