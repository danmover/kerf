//! Times the solve natively on a model a strength study gave the core, written to a folder by the scratch capture
//! (the fine level as fe_new takes it: head.f64, dense.f64, bc.u8, cls.u8 + mats.f64, spr_node.u32 + spr_k.f64,
//! shifts.u32; and the solve's f.f64 and opts.f64), and shows where an iteration's time goes:
//!   cargo run --release -p kerf-fe --example study -- <folder> [threads]
use kerf_fe::band::BandCholesky;
use kerf_fe::grid::{apply_k, coarsen, compute_diag, estimate_lambda, jacobi, make_level, prolong_add, restrict, Classes, Springs};
use kerf_fe::pool::set_threads;
use kerf_fe::solve::{build_hierarchy, precondition, Hierarchy, Pcg};
use std::time::Instant;

fn read(dir: &str, name: &str) -> Option<Vec<u8>> {
    std::fs::read(format!("{dir}/{name}")).ok()
}

fn f64s(b: &[u8]) -> Vec<f64> {
    b.chunks_exact(8).map(|c| f64::from_le_bytes(c.try_into().unwrap())).collect()
}

fn u32s(b: &[u8]) -> Vec<u32> {
    b.chunks_exact(4).map(|c| u32::from_le_bytes(c.try_into().unwrap())).collect()
}

fn ms(t: Instant) -> f64 {
    t.elapsed().as_secs_f64() * 1e3
}

fn main() {
    let a: Vec<String> = std::env::args().skip(1).collect();
    let dir = a.first().expect("a folder").as_str();
    let threads = set_threads(a.get(1).map_or(1, |s| s.parse().unwrap()));
    let h = f64s(&read(dir, "head.f64").unwrap());
    let (nx, ny, nz) = (h[0] as usize, h[1] as usize, h[2] as usize);
    let dims = [h[3], h[4], h[5]];
    let (nu, n_mats) = (h[6], h[7] as usize);
    let smooth = std::env::var("SMOOTH").ok().map_or(h[9] as usize, |s| s.parse().unwrap());
    let dense = f64s(&read(dir, "dense.f64").unwrap());
    let bc = read(dir, "bc.u8").unwrap();
    let cls = read(dir, "cls.u8");
    let mats = read(dir, "mats.f64").map(|b| f64s(&b));
    let springs = read(dir, "spr_node.u32").map(|n| Springs { node: u32s(&n), k: f64s(&read(dir, "spr_k.f64").unwrap()) });
    let shifts: Vec<[u32; 3]> = u32s(&read(dir, "shifts.u32").unwrap()).chunks(3).map(|c| [c[0], c[1], c[2]]).collect();
    let f = f64s(&read(dir, "f.f64").unwrap());
    let opts = f64s(&read(dir, "opts.f64").unwrap());
    let cells = dense.iter().filter(|&&v| v > 0.0).count();

    let t0 = Instant::now();
    let classes = cls.as_ref().map(|c| Classes { cls: c, mats: (0..n_mats).map(|m| (mats.as_ref().unwrap()[600 * m..600 * m + 576].to_vec(), mats.as_ref().unwrap()[600 * m + 576..600 * m + 600].to_vec())).collect() });
    let fine = make_level(nx, ny, nz, dims, nu, dense, bc, [0, 0, 0], classes, springs);
    let t_level = ms(t0);
    // the hierarchy's parts, as build_hierarchy makes them (then the real thing, timed whole)
    {
        let t = Instant::now();
        let mut levels = vec![fine.clone()];
        for &s in &shifts {
            let c = coarsen(levels.last().unwrap(), s, nu);
            levels.push(c);
        }
        let t_coarsen = ms(t);
        let (mut t_diag, mut t_lambda) = (0.0, 0.0);
        let last = levels.len() - 1;
        for l in levels.iter_mut().take(last) {
            let t = Instant::now();
            compute_diag(l);
            t_diag += ms(t);
            let t = Instant::now();
            estimate_lambda(l);
            t_lambda += ms(t);
        }
        let t = Instant::now();
        let _ = BandCholesky::new(&levels[last]);
        println!("hierarchy parts: coarsen {t_coarsen:.0} ms, diagonals {t_diag:.0} ms, damping estimates {t_lambda:.0} ms, coarse factor {:.0} ms", ms(t));
    }
    let t1 = Instant::now();
    let mut hier = build_hierarchy(fine, &shifts, nu, smooth);
    let t_hier = ms(t1);
    let free: usize = hier.levels[0].free.iter().map(|&v| v as usize).sum();
    println!(
        "{threads} threads; {nx}×{ny}×{nz} cells, {cells} in use; {} dofs, {free} free; {} levels; coarse {} unknowns, band {}",
        hier.levels[0].dofs(),
        hier.levels.len(),
        hier.coarse.n,
        hier.coarse.bw
    );
    println!("setup: fine level {t_level:.0} ms, hierarchy {t_hier:.0} ms");

    let t2 = Instant::now();
    let mut s = Pcg::start(&mut hier, &f, opts[0], opts[1] as usize, None);
    while s.step(&mut hier) {}
    let t_solve = ms(t2);
    println!("solve: {t_solve:.0} ms, {} iterations, {:.1} ms each", s.iterations, t_solve / s.iterations as f64);

    // an iteration's parts: the product, a V-cycle, and the rest (the vector steps on the fine level)
    let l = &hier.levels[0];
    let x: Vec<f64> = (0..l.dofs()).map(|i| if l.free[i] != 0 { (i % 7) as f64 - 3.0 } else { 0.0 }).collect();
    let mut y = vec![0.0; l.dofs()];
    let reps = 5;
    let t3 = Instant::now();
    for _ in 0..reps {
        apply_k(l, &x, &mut y, true);
    }
    let kx = ms(t3) / reps as f64;
    let mut out = vec![0.0; l.dofs()];
    let t4 = Instant::now();
    for _ in 0..reps {
        precondition(&mut hier, &x, &mut out);
    }
    let vc = ms(t4) / reps as f64;
    println!("an iteration: fine K·x {kx:.1} ms, V-cycle {vc:.1} ms, the rest {:.1} ms", t_solve / s.iterations as f64 - kx - vc);
    parts(&mut hier);
}

/// The V-cycle's parts on each level.
fn parts(h: &mut Hierarchy) {
    let reps = 5;
    for li in 0..h.levels.len() - 1 {
        let (fine, rest) = h.levels.split_at_mut(li + 1);
        let f = &fine[li];
        let c = &rest[0];
        let n = f.dofs();
        // (single precision, as the V-cycle has them; the conjugate gradients' product in f64 for comparison)
        let x: Vec<f32> = (0..n).map(|i| if f.free[i] != 0 { (i % 7) as f32 - 3.0 } else { 0.0 }).collect();
        let x64: Vec<f64> = x.iter().map(|&v| v as f64).collect();
        let mut y64 = vec![0.0f64; n];
        let mut y = vec![0.0f32; n];
        let mut out = vec![0.0f32; n];
        let mut rc = vec![0.0f32; c.dofs()];
        let time = |what: &str, g: &mut dyn FnMut()| {
            let t = Instant::now();
            for _ in 0..reps {
                g();
            }
            print!("{what} {:.2}  ", ms(t) / reps as f64);
        };
        print!("level {li} ({n} dofs) ms: ");
        time("K·x f64", &mut || apply_k(f, &x64, &mut y64, true));
        time("K·x", &mut || apply_k(f, &x, &mut y, true));
        time("jacobi", &mut || jacobi(f, &x, Some(&y), &mut out, true, 0.5));
        time("restrict", &mut || restrict(f, c, &x, &mut rc));
        let ec = rc.clone();
        time("prolong", &mut || prolong_add(f, c, &ec, &mut out));
        time("residual", &mut || {
            for i in 0..n {
                out[i] = (x[i] as f64 - y[i] as f64) as f32;
            }
        });
        println!();
    }
    let last = h.levels.len() - 1;
    let l = &h.levels[last];
    let b: Vec<f32> = (0..l.dofs()).map(|i| (i % 5) as f32).collect();
    let mut o = vec![0.0f32; l.dofs()];
    let t = Instant::now();
    for _ in 0..reps {
        h.coarse.solve(&h.levels[last], &b, &mut o);
    }
    println!("coarse solve ({} unknowns, band {}): {:.2} ms", h.coarse.n, h.coarse.bw, ms(t) / reps as f64);
}
