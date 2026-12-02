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

/// The pool is the process's, and the tests run at once: each takes its turn with it (else one would set the threads
/// while the other builds a hierarchy for its own count).
static POOL: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[test]
fn the_same_numbers_on_any_number_of_threads() {
    let _turn = POOL.lock().unwrap_or_else(|e| e.into_inner());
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

/// Everything stress recovery gives, from one run.
#[derive(PartialEq, Debug)]
struct Recovered {
    s: Vec<u64>,
    e: Vec<u64>,
    w: Vec<u64>,
    we: Vec<u64>,
    ee: Vec<u64>,
    strength: Vec<u64>,
    mat_w: Vec<u32>,
    mat: Vec<i16>,
    part: Vec<i16>,
    list: Vec<i32>,
    cells: Vec<u64>,
}

fn bits(v: &[f64]) -> Vec<u64> {
    v.iter().map(|x| x.to_bits()).collect()
}

#[test]
fn stresses_the_same_on_any_number_of_threads() {
    let _turn = POOL.lock().unwrap_or_else(|e| e.into_inner());
    use kerf_fe::stress::{recover, Cells, Nodal, Setup, StressMats};
    let m = bracket();
    set_threads(1);
    let mut h = hierarchy(&m);
    let f: Vec<f64> = m.f.iter().zip(&h.levels[0].free).map(|(&f, &k)| if k != 0 { f } else { 0.0 }).collect();
    let u = solve(&mut h, &f).u;
    let cells = m.nx * m.ny * m.nz;
    let nn = (m.nx + 1) * (m.ny + 1) * (m.nz + 1);
    let mut seed = 11u64;
    let mut rnd = move || {
        seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        (seed >> 11) as f64 / (1u64 << 53) as f64
    };
    let active: Vec<u8> = m.dense.iter().map(|&d| (d > 0.0) as u8).collect();
    let owner: Vec<i16> = (0..cells).map(|e| if active[e] != 0 { (e % m.nx >= 14) as i16 } else { -1 }).collect();
    let fill: Vec<f32> = (0..cells).map(|_| (0.2 + 0.8 * rnd()) as f32).collect();
    let kfac: Vec<f32> = (0..cells).map(|_| (0.5 + rnd()) as f32).collect();
    let kprint: Vec<f32> = (0..cells).map(|_| (0.7 + 0.3 * rnd()) as f32).collect();
    let sprint: Vec<f32> = (0..cells).map(|_| (0.6 + 0.4 * rnd()) as f32).collect();
    let eth: Vec<f64> = (0..cells).map(|_| 1e-4 * (rnd() - 0.5)).collect();
    let loose: Vec<u8> = (0..cells).map(|e| (e % 13 == 0) as u8).collect();
    let mats: Vec<StressMats> = (0..3).map(|_| StressMats { strain_gauss: (0..1152).map(|_| rnd() - 0.5).collect(), d: (0..36).map(|_| rnd()).collect() }).collect();
    let extrap: Vec<f64> = (0..64).map(|_| rnd() - 0.3).collect();
    let mut adds = Vec::new();
    for e in (0..cells).filter(|&e| active[e] != 0 && e % 17 == 3) {
        adds.push((e, [rnd(), rnd(), rnd(), rnd(), rnd(), rnd()]));
        if e % 2 == 0 {
            adds.push((e, [rnd(), -rnd(), rnd(), 0.0, rnd(), -rnd()]));
        }
    }
    let c = Cells { n: [m.nx, m.ny, m.nz], active: &active, cls: &m.cls, owner: &owner, fill: &fill, kfac: &kfac, kprint: &kprint, sprint: &sprint, eth: Some(&eth), loose: Some(&loose) };
    let s = Setup { mats: &mats, extrap: &extrap, part_mat: &[1, 0], e_mod: &[70000.0, 200000.0], adds: &adds };
    let run = || {
        let n_act = active.iter().filter(|&&a| a != 0).count();
        let (mut ns, mut ne, mut w, mut we, mut ee, mut st) = (vec![9.0; 6 * nn], vec![9.0; 6 * nn], vec![9.0; nn], vec![9.0; nn], vec![9.0; nn], vec![9.0; nn]);
        let (mut mw, mut mt, mut pt) = (vec![9f32; nn], vec![9i16; nn], vec![9i16; nn]);
        // room for all but the last few active cells
        let (mut list, mut cs) = (vec![0i32; n_act - 3], vec![0.0; 6 * (n_act - 3)]);
        let mut out = Nodal { s: &mut ns, e: &mut ne, w: &mut w, we: Some(&mut we), ee: Some(&mut ee), strength: &mut st, mat_w: &mut mw, mat: &mut mt, part: &mut pt, cells: Some((&mut list, &mut cs)) };
        recover(&c, &s, &u, &mut out);
        Recovered { s: bits(&ns), e: bits(&ne), w: bits(&w), we: bits(&we), ee: bits(&ee), strength: bits(&st), mat_w: mw.iter().map(|x| x.to_bits()).collect(), mat: mt, part: pt, list, cells: bits(&cs) }
    };
    let one = run();
    assert!(one.w.iter().any(|&x| f64::from_bits(x) > 0.0) && one.mat.iter().all(|&x| x == -1 || x == 0 || x == 1));
    for threads in [2, 3, 4, 7] {
        set_threads(threads);
        assert!(run() == one, "{threads} threads: stresses differ");
    }
    set_threads(1);
}
