//! Times the solve natively on an L-bracket of voxels (the same model as the scratch TS bench):
//!   cargo run --release -p kerf-fe --example bracket -- 110 40 44 [threads]
use kerf_fe::grid::{apply_k, coarsening_plan, make_level};
use kerf_fe::pool::set_threads;
use kerf_fe::solve::{build_hierarchy, precondition, Pcg};
use std::time::Instant;

fn main() {
    let a: Vec<usize> = std::env::args().skip(1).map(|s| s.parse().unwrap()).collect();
    let n = [*a.first().unwrap_or(&110), *a.get(1).unwrap_or(&40), *a.get(2).unwrap_or(&44)];
    let threads = set_threads(*a.get(3).unwrap_or(&1));
    let h = [1.0, 1.0, 1.0];
    let (shifts, padded) = coarsening_plan(n, h, 2e8, 8);
    let [nx, ny, nz] = padded;
    let mut dense = vec![0.0; nx * ny * nz];
    let mut cells = 0;
    for k in 0..n[2] {
        for j in 0..n[1] {
            for i in 0..n[0] {
                if !((i as f64) < 0.3 * n[0] as f64 || (k as f64) < 0.36 * n[2] as f64) {
                    continue;
                }
                dense[i + nx * (j + ny * k)] = 200000.0;
                cells += 1;
            }
        }
    }
    let (nxn, nyn, nzn) = (nx + 1, ny + 1, nz + 1);
    let mut bc = vec![0u8; 3 * nxn * nyn * nzn];
    let ktop = n[2];
    for j in 0..=n[1] {
        for i in 0..=((0.3 * n[0] as f64).floor() as usize) {
            let b = 3 * (i + nxn * (j + nyn * ktop));
            bc[b..b + 3].fill(1);
        }
    }
    let t0 = Instant::now();
    let fine = make_level(nx, ny, nz, h, 0.3, dense, bc, [0, 0, 0], None, None);
    let mut f = vec![0.0; fine.dofs()];
    let kload = (0.36 * n[2] as f64).floor() as usize;
    for j in 0..=n[1] {
        let d = 3 * (n[0] + nxn * (j + nyn * kload)) + 2;
        if fine.free[d] != 0 {
            f[d] = -50.0;
        }
    }
    let mut hier = build_hierarchy(fine, &shifts, 0.3, 2);
    let t1 = Instant::now();
    let mut s = Pcg::start(&mut hier, &f, 1e-6, 300, None);
    while s.step(&mut hier) {}
    let t2 = Instant::now();
    println!("{threads} threads, {cells} elements, {} levels: build {:.0} ms, solve {:.0} ms, {} iterations ({:.1} ms each)", hier.levels.len(), (t1 - t0).as_secs_f64() * 1e3, (t2 - t1).as_secs_f64() * 1e3, s.iterations, (t2 - t1).as_secs_f64() * 1e3 / s.iterations as f64);
    // the parts of an iteration
    let l = &hier.levels[0];
    let x: Vec<f64> = (0..l.dofs()).map(|i| if l.free[i] != 0 { (i % 7) as f64 - 3.0 } else { 0.0 }).collect();
    let mut y = vec![0.0; l.dofs()];
    let t3 = Instant::now();
    for _ in 0..10 {
        apply_k(l, &x, &mut y, true);
    }
    let t4 = Instant::now();
    let mut out = vec![0.0; l.dofs()];
    for _ in 0..5 {
        precondition(&mut hier, &x, &mut out);
    }
    let t5 = Instant::now();
    println!("fine K·x {:.1} ms, a V-cycle {:.1} ms", (t4 - t3).as_secs_f64() * 1e2, (t5 - t4).as_secs_f64() * 1e3 / 5.0);
    parts(&mut hier);
}

/// The V-cycle's parts on each level, to see what is left on one thread.
#[allow(dead_code)]
pub fn parts(h: &mut kerf_fe::solve::Hierarchy) {
    use kerf_fe::grid::{jacobi, prolong_add, restrict};
    let reps = 10;
    for li in 0..h.levels.len() - 1 {
        let (fine, rest) = h.levels.split_at_mut(li + 1);
        let f = &fine[li];
        let c = &rest[0];
        let n = f.dofs();
        let x: Vec<f64> = (0..n).map(|i| if f.free[i] != 0 { (i % 7) as f64 - 3.0 } else { 0.0 }).collect();
        let mut y = vec![0.0; n];
        let mut out = vec![0.0; n];
        let mut rc = vec![0.0; c.dofs()];
        let mut time = |what: &str, g: &mut dyn FnMut()| {
            let t = Instant::now();
            for _ in 0..reps {
                g();
            }
            print!("{what} {:.2} ms  ", t.elapsed().as_secs_f64() * 1e3 / reps as f64);
        };
        print!("level {li} ({} dofs): ", n);
        time("K·x", &mut || apply_k(f, &x, &mut y, true));
        time("jacobi", &mut || jacobi(f, &x, Some(&y), &mut out, true, 0.5));
        time("restrict", &mut || restrict(f, c, &x, &mut rc));
        let ec = rc.clone();
        time("prolong", &mut || prolong_add(f, c, &ec, &mut out));
        time("residual", &mut || {
            for i in 0..n {
                out[i] = x[i] - y[i];
            }
        });
        println!();
    }
    let last = h.levels.len() - 1;
    let l = &h.levels[last];
    let b: Vec<f64> = (0..l.dofs()).map(|i| (i % 5) as f64).collect();
    let mut o = vec![0.0; l.dofs()];
    let t = Instant::now();
    for _ in 0..reps {
        h.coarse.solve(&h.levels[last], &b, &mut o);
    }
    println!("coarse solve ({} unknowns, band {}): {:.2} ms", h.coarse.n, h.coarse.bw, t.elapsed().as_secs_f64() * 1e3 / reps as f64);
}
