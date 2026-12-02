//! Times stress recovery natively on what a strength study gave the core, written to a folder by the scratch capture
//! (head.f64, u.f64, active.u8, cls.u8, owner.i16, fill/kfac/kprint/sprint.f32, mats.f64, extrap.f64, partmat.i16,
//! e.f64, and the answer the core gave: s.f64, e_out.f64), and checks it gives the same answer:
//!   cargo run --release -p kerf-fe --example stress -- <folder> [threads]
use kerf_fe::pool::set_threads;
use kerf_fe::stress::{recover, Cells, Nodal, Setup, StressMats};
use std::time::Instant;

fn read(dir: &str, name: &str) -> Vec<u8> {
    std::fs::read(format!("{dir}/{name}")).unwrap_or_else(|e| panic!("{name}: {e}"))
}

fn f64s(b: &[u8]) -> Vec<f64> {
    b.chunks_exact(8).map(|c| f64::from_le_bytes(c.try_into().unwrap())).collect()
}

fn f32s(b: &[u8]) -> Vec<f32> {
    b.chunks_exact(4).map(|c| f32::from_le_bytes(c.try_into().unwrap())).collect()
}

fn i16s(b: &[u8]) -> Vec<i16> {
    b.chunks_exact(2).map(|c| i16::from_le_bytes(c.try_into().unwrap())).collect()
}

fn main() {
    let a: Vec<String> = std::env::args().skip(1).collect();
    let dir = a.first().expect("a folder").as_str();
    let threads = set_threads(a.get(1).map_or(1, |s| s.parse().unwrap()));
    let h = f64s(&read(dir, "head.f64"));
    let n = [h[0] as usize, h[1] as usize, h[2] as usize];
    let n_cls = h[3] as usize;
    let u = f64s(&read(dir, "u.f64"));
    let (active, cls) = (read(dir, "active.u8"), read(dir, "cls.u8"));
    let owner = i16s(&read(dir, "owner.i16"));
    let (fill, kfac, kprint, sprint) = (f32s(&read(dir, "fill.f32")), f32s(&read(dir, "kfac.f32")), f32s(&read(dir, "kprint.f32")), f32s(&read(dir, "sprint.f32")));
    let m = f64s(&read(dir, "mats.f64"));
    let mats: Vec<StressMats> = (0..n_cls).map(|k| StressMats { strain_gauss: m[1188 * k..1188 * k + 1152].to_vec(), d: m[1188 * k + 1152..1188 * k + 1188].to_vec() }).collect();
    let (extrap, part_mat, e_mod) = (f64s(&read(dir, "extrap.f64")), i16s(&read(dir, "partmat.i16")), f64s(&read(dir, "e.f64")));
    let c = Cells { n, active: &active, cls: &cls, owner: &owner, fill: &fill, kfac: &kfac, kprint: &kprint, sprint: &sprint, eth: None, loose: None };
    let s = Setup { mats: &mats, extrap: &extrap, part_mat: &part_mat, e_mod: &e_mod, adds: &[] };
    let nn = (n[0] + 1) * (n[1] + 1) * (n[2] + 1);
    let (mut ns, mut ne, mut w, mut st, mut mw, mut mt, mut pt) = (vec![0.0; 6 * nn], vec![0.0; 6 * nn], vec![0.0; nn], vec![0.0; nn], vec![0f32; nn], vec![0i16; nn], vec![0i16; nn]);
    let cells = active.iter().filter(|&&x| x != 0).count();
    let (mut list, mut cs) = (vec![0i32; cells], vec![0.0; 6 * cells]);
    for rep in 0..std::env::var("REPS").map_or(3, |s| s.parse().unwrap()) {
        let t = Instant::now();
        let mut out = Nodal { s: &mut ns, e: &mut ne, w: &mut w, we: None, ee: None, strength: &mut st, mat_w: &mut mw, mat: &mut mt, part: &mut pt, cells: Some((&mut list, &mut cs)) };
        recover(&c, &s, &u, &mut out);
        println!("{threads} threads, {cells} cells: {:.1} ms{}", t.elapsed().as_secs_f64() * 1e3, if rep == 0 { " (first)" } else { "" });
    }
    let same = |got: &[f64], file: &str| {
        let want = f64s(&read(dir, file));
        got.iter().zip(&want).position(|(a, b)| a.to_bits() != b.to_bits()).map_or_else(|| "the same".to_string(), |i| format!("differs at {i}: {} against {}", got[i], want[i]))
    };
    println!("stresses {}, strains {}", same(&ns, "s.f64"), same(&ne, "e_out.f64"));
}
