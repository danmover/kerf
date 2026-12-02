//! The solve on several threads gives the same numbers, to the last bit, as on one: the product, the smoothing, the
//! grid transfers and a whole solve, on a model with every feature (part-full cells, two more element matrices,
//! held faces, springs coupling a node's directions, several grids), for thread counts that split it evenly and not.

use kerf_fe::element::element;
use kerf_fe::grid::{apply_k, coarsening_plan, make_level, Classes, Level, Springs};
use kerf_fe::pool::set_threads;
use kerf_fe::solve::{build_hierarchy, precondition, Hierarchy, Pcg};

struct Model {
    nx: usize,
    ny: usize,
    nz: usize,
    dims: [f64; 3],
    dense: Vec<f64>,
    bc: Vec<u8>,
    cls: Vec<u8>,
    springs: Springs,
    shifts: Vec<[u32; 3]>,
    f: Vec<f64>,
}

/// An L-shaped bracket, some cells part full, two layered materials, held at one end, on springs at the other.
fn bracket() -> Model {
    let n = [30, 9, 11];
    let dims = [1.5, 1.0, 0.75];
    let (shifts, [nx, ny, nz]) = coarsening_plan(n, dims, 2e4, 8);
    let mut seed = 7u64;
    let mut rnd = move || {
        seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        (seed >> 11) as f64 / (1u64 << 53) as f64
    };
    let mut dense = vec![0.0; nx * ny * nz];
    let mut cls = vec![0u8; nx * ny * nz];
    for k in 0..n[2] {
        for j in 0..n[1] {
            for i in 0..n[0] {
                if !(i < 7 || k < 4) {
                    continue;
                }
                let e = i + nx * (j + ny * k);
                dense[e] = 70000.0 * if rnd() < 0.15 { 0.2 + 0.6 * rnd() } else { 1.0 };
                if i >= 14 {
                    cls[e] = 1 + (j % 2) as u8;
                }
            }
        }
    }
    let (nxn, nyn, nzn) = (nx + 1, ny + 1, nz + 1);
    let mut bc = vec![0u8; 3 * nxn * nyn * nzn];
    for k in 0..nzn {
        for j in 0..nyn {
            let b = 3 * nxn * (j + nyn * k);
            bc[b..b + 3].fill(1);
        }
    }
    let mut node = Vec::new();
    let mut k6 = Vec::new();
    for j in (0..=n[1]).step_by(2) {
        node.push((n[0] + nxn * (j + nyn * 4)) as u32);
        k6.extend_from_slice(&if j % 4 != 0 { [900.0, 300.0, 50.0, 0.0, 0.0, 0.0] } else { [800.0, 500.0, 200.0, 120.0, -60.0, 40.0] });
    }
    let mut f = vec![0.0; 3 * nxn * nyn * nzn];
    for j in 0..=n[1] {
        f[3 * (n[0] + nxn * (j + nyn * 4)) + 2] = -10.0;
    }
    f[3 * (n[0] + nxn * (2 + nyn)) + 1] = 4.0;
    Model { nx, ny, nz, dims, dense, bc, cls, springs: Springs { node, k: k6 }, shifts, f }
}

fn fine(m: &Model) -> Level {
    let mats = [element(0.2, m.dims[0], m.dims[1], m.dims[2]), element(0.4, m.dims[0], m.dims[1], m.dims[2])];
    let classes = Classes { cls: &m.cls, mats: mats.into_iter().map(|e| (e.k, e.diag)).collect() };
    make_level(m.nx, m.ny, m.nz, m.dims, 0.33, m.dense.clone(), m.bc.clone(), [0, 0, 0], Some(classes), Some(m.springs.clone()))
}

fn hierarchy(m: &Model) -> Hierarchy {
    build_hierarchy(fine(m), &m.shifts, 0.33, 2)
}

fn same(a: &[f64], b: &[f64], what: &str) {
    assert_eq!(a.len(), b.len(), "{what}: lengths");
    if let Some(i) = (0..a.len()).find(|&i| a[i].to_bits() != b[i].to_bits()) {
        panic!("{what}: first differs at {i}: {} against {}", a[i], b[i]);
    }
}

fn solve(h: &mut Hierarchy, f: &[f64]) -> Pcg {
    let mut s = Pcg::start(h, f, 1e-9, 300, None);
    while s.step(h) {}
    s
}

#[test]
fn the_same_numbers_on_any_number_of_threads() {
    let m = bracket();
    assert_eq!(set_threads(1), 1);
    let mut h1 = hierarchy(&m);
    assert!(h1.levels.len() >= 3, "the test wants several grids");
    let l1 = &h1.levels[0];
    let n = l1.dofs();
    let x: Vec<f64> = (0..n).map(|i| ((i * 7919) % 1000) as f64 / 500.0 - 1.0).collect();
    let xf: Vec<f64> = (0..n).map(|i| if l1.free[i] != 0 { x[i] } else { 0.0 }).collect();
    let f: Vec<f64> = (0..n).map(|i| if l1.free[i] != 0 { m.f[i] } else { 0.0 }).collect();
    let mut k1 = [vec![0.0; n], vec![0.0; n]];
    apply_k(l1, &x, &mut k1[0], false);
    apply_k(l1, &xf, &mut k1[1], true);
    let mut v1 = vec![0.0; n];
    precondition(&mut h1, &f, &mut v1);
    let s1 = solve(&mut h1, &f);
    assert!(s1.converged);

    for threads in [2, 3, 4, 7] {
        let got = set_threads(threads);
        let mut h = hierarchy(&m);
        let l = &h.levels[0];
        assert_eq!(l.split.pieces(), got, "the fine grid is split for the pool");
        for (a, b) in h.levels.iter().zip(&h1.levels) {
            assert_eq!(a.omega.to_bits(), b.omega.to_bits(), "{threads} threads: damping");
        }
        let mut k = vec![0.0; n];
        apply_k(l, &x, &mut k, false);
        same(&k, &k1[0], &format!("{threads} threads: K·x"));
        apply_k(l, &xf, &mut k, true);
        same(&k, &k1[1], &format!("{threads} threads: K·x masked"));
        let mut v = vec![0.0; n];
        precondition(&mut h, &f, &mut v);
        same(&v, &v1, &format!("{threads} threads: a V-cycle"));
        let s = solve(&mut h, &f);
        assert_eq!(s.iterations, s1.iterations, "{threads} threads: iterations");
        same(&s.u, &s1.u, &format!("{threads} threads: the answer"));
    }
    set_threads(1);
}
