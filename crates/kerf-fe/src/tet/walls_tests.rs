//! Thin walls and frame members joined to solids (walls.rs), against models of the same thing that need no joint: a
//! wall all shell, a wall all solid, and the exact answer of a stretch.

use super::joined::Joined;
use super::study::Model;
use super::tests::{box_model, faces_where};
use super::tet10::Tet10;
use super::walls::{Footing, Spot};
use crate::shell::element::Section;
use crate::shell::model::ShellModel;

/// A flat wall: nu × nv cells over the rectangle from o along a (length la) and b (length lb), each split in two,
/// diagonals alternating: its nodes (3 a node) and triangles (counter-clockwise about a × b).
fn plate(o: [f64; 3], a: [f64; 3], b: [f64; 3], la: f64, lb: f64, nu: usize, nv: usize) -> (Vec<f64>, Vec<[u32; 3]>) {
    let mut p = Vec::new();
    for j in 0..=nv {
        for i in 0..=nu {
            let (s, t) = (la * i as f64 / nu as f64, lb * j as f64 / nv as f64);
            for d in 0..3 {
                p.push(o[d] + s * a[d] + t * b[d]);
            }
        }
    }
    let id = |i: usize, j: usize| (j * (nu + 1) + i) as u32;
    let mut t = Vec::new();
    for j in 0..nv {
        for i in 0..nu {
            let (q0, q1, q2, q3) = (id(i, j), id(i + 1, j), id(i + 1, j + 1), id(i, j + 1));
            if (i + j) % 2 == 1 {
                t.push([q0, q1, q3]);
                t.push([q1, q2, q3]);
            } else {
                t.push([q0, q1, q2]);
                t.push([q0, q2, q3]);
            }
        }
    }
    (p, t)
}

fn at(p: &[f64], v: usize) -> [f64; 3] {
    [p[3 * v], p[3 * v + 1], p[3 * v + 2]]
}

/// The solids `parts` with the walls joined at `spots`: supports `held` (3 a solid node, at nothing), the solids'
/// loads b and the walls' f; the solids' movements, the walls', and the iterations.
fn solve_joined(parts: &[&Model], model: ShellModel, pos: &[f64], spots: &[Spot], held: Vec<bool>, b: &[f64], wheld: &[bool], f: &[f64]) -> (Vec<f64>, Vec<f64>, usize) {
    let ts: Vec<&Tet10> = parts.iter().map(|m| &m.t).collect();
    let hs: Vec<f64> = parts.iter().map(|m| m.h).collect();
    let nw = model.nodes;
    let mut j = Joined::new(&ts, &hs);
    if j.attach(&ts, model, pos, spots, wheld, &vec![0.0; 6 * nw], f, &[]).is_err() {
        panic!("the walls are not held");
    }
    println!("  {} wall nodes rest on the solids", j.walls().unwrap().rests.len());
    j.hold(&ts, held);
    let n = 3 * j.nodes();
    j.start(&ts, b, &vec![0.0; n], 1e-10, 3000);
    while j.step(&ts, 10) {}
    let (it, res, ok, u) = j.state().unwrap();
    assert!(ok, "{it} iterations, residual {res}");
    let w = j.walls().unwrap().moves(&u);
    (u, w, it)
}

/// The walls alone: held where `held` says (6 a node, at nothing), under f.
fn solve_walls(mut model: ShellModel, held: &[bool], f: &[f64]) -> Vec<f64> {
    model.hold(held, &[]).expect("held enough");
    let mut u: Vec<f64> = f.iter().enumerate().map(|(g, &x)| if held[g] { 0.0 } else { x }).collect();
    model.solve(&mut u);
    u
}

/// The solids alone (glued where they touch).
fn solve_solids(parts: &[&Model], held: Vec<bool>, b: &[f64]) -> (Vec<f64>, usize) {
    let ts: Vec<&Tet10> = parts.iter().map(|m| &m.t).collect();
    let hs: Vec<f64> = parts.iter().map(|m| m.h).collect();
    let mut j = Joined::new(&ts, &hs);
    j.hold(&ts, held);
    let n = 3 * j.nodes();
    j.start(&ts, b, &vec![0.0; n], 1e-10, 3000);
    while j.step(&ts, 10) {}
    let (it, res, ok, u) = j.state().unwrap();
    assert!(ok, "{it} iterations, residual {res}");
    (u, it)
}

/// The sheet of the patch test pulled along x at its edge x = 40 by q a length: by trapezia, with the turns at the
/// edge's ends that Allman's in-plane turns take (q·L²/12 from each element's edge, L = 2.5).
fn sheet_pull(pos: &[f64], q: f64) -> Vec<f64> {
    let nw = pos.len() / 3;
    let mut f = vec![0.0; 6 * nw];
    for v in 0..nw {
        let x = at(pos, v);
        if (x[0] - 40.0).abs() > 1e-9 {
            continue;
        }
        let end = x[1].abs() < 1e-9 || (x[1] - 20.0).abs() < 1e-9;
        f[6 * v] += q * if end { 1.25 } else { 2.5 };
        if end {
            f[6 * v + 5] += if x[1].abs() < 1e-9 { -1.0 } else { 1.0 } * q * 2.5 * 2.5 / 12.0;
        }
    }
    f
}

#[test]
fn a_wall_stretched_with_the_block_it_lies_on_passes_the_patch_test() {
    // a 1.5 mm sheet lying on a block's top face, the two stretched along x together, each pulled at its far end and
    // held at its near one: the exact movement is the same stretch in both, the sheet as plane stress following the
    // block's face (ν alike)
    let (e, nu, eps, t) = (70000.0, 0.3, 1e-3, 1.5);
    let block = box_model([0.0, 0.0, 0.0], [40.0, 20.0, 10.0], 2.5, e, nu);
    let (pos, tris) = plate([0.0, 0.0, 10.0 + t / 2.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0], 40.0, 20.0, 16, 8);
    let secs = vec![Section::isotropic(e, nu, -t / 2.0, t / 2.0); tris.len()];
    let model = ShellModel::new(&pos, &tris, None, &secs, &[]);
    let nw = model.nodes;
    // every node's fibre through the sheet, from the face it lies on the block with to its top
    let spots: Vec<Spot> = (0..nw)
        .map(|v| {
            let p = at(&pos, v);
            Spot { node: v as u32, foot: Footing::Wall { a: [p[0], p[1], p[2] - t / 2.0], b: [p[0], p[1], p[2] + t / 2.0], ends: None } }
        })
        .collect();
    let n = block.t.nodes();
    let mut held = vec![false; 3 * n];
    let mut b = vec![0.0; 3 * n];
    for (v, x) in block.t.x.iter().enumerate() {
        if x[0].abs() < 1e-9 {
            held[3 * v] = true;
        }
        if x[1].abs() < 1e-9 {
            held[3 * v + 1] = true;
        }
        if x[2].abs() < 1e-9 {
            held[3 * v + 2] = true;
        }
    }
    // the stretch as forces on the far ends: the block's face, and the sheet's edge (its line force by trapezia)
    for (q, ar) in faces_where(&block, 0, &|x| (x[0] - 40.0).abs() < 1e-9) {
        for &v in &q[3..] {
            b[3 * v as usize] += e * eps * ar / 3.0;
        }
    }
    let f = sheet_pull(&pos, e * eps * t);
    // the sheet's end at x = 0 held along x too, at its middle (as the block's end is): its pull at the other end, at
    // its middle t/2 off the block's face, then turns nothing; and held from turning in its plane (Allman's turns move
    // its edge between the nodes)
    let wheld: Vec<bool> = (0..6 * nw).map(|g| (g % 6 == 0 || g % 6 == 5) && at(&pos, g / 6)[0].abs() < 1e-9).collect();
    let (u, w, it) = solve_joined(&[&block], model, &pos, &spots, held, &b, &wheld, &f);
    let mut worst: f64 = 0.0;
    for (v, x) in block.t.x.iter().enumerate() {
        let want = [eps * x[0], -nu * eps * x[1], -nu * eps * x[2]];
        for d in 0..3 {
            worst = worst.max((u[3 * v + d] - want[d]).abs());
        }
    }
    let mut wworst: f64 = 0.0;
    for v in 0..nw {
        let x = at(&pos, v);
        // the sheet keeps its thickness: its middle moves as the block's face under it
        let want = [eps * x[0], -nu * eps * x[1], -nu * eps * 10.0, 0.0, 0.0, 0.0];
        for d in 0..6 {
            wworst = wworst.max((w[6 * v + d] - want[d]).abs() * if d < 3 { 1.0 } else { 40.0 });
        }
    }
    println!("sheet on a block, stretched: {it} iterations; block off by {:.1e}, sheet by {:.1e} of the stretch", worst / (eps * 40.0), wworst / (eps * 40.0));
    assert!(worst < 1e-7 * eps * 40.0);
    assert!(wworst < 1e-7 * eps * 40.0);
}

#[test]
fn a_wall_carried_on_from_a_solid_root_bends_as_a_wall_all_shell() {
    // a 2 mm plate 100 long and 20 wide held at x = 0, its first 20 mm a solid block, the rest a wall standing on the
    // block's end face; loaded down at its end, it bends as the same plate all solid (and all shell, which is 0.3%
    // stiffer). The wall's edge nodes end at the block's edges, where its faces meet the block's top and bottom and
    // its corners the block's sides: each must still rest on the end face, or it follows a corner and the joint gives.
    let (e, nu, t, p) = (210000.0, 0.3, 2.0, 10.0);
    let root = box_model([0.0, 0.0, 0.0], [20.0, 20.0, t], 0.5, e, nu);
    let wall = |x0: f64| {
        let (pos, tris) = plate([x0, 0.0, t / 2.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0], 100.0 - x0, 20.0, ((100.0 - x0) / 2.0).round() as usize, 10);
        let secs = vec![Section::isotropic(e, nu, -t / 2.0, t / 2.0); tris.len()];
        (ShellModel::new(&pos, &tris, None, &secs, &[]), pos)
    };
    // the end's line load, by trapezia
    let load = |pos: &[f64]| {
        let nw = pos.len() / 3;
        let mut f = vec![0.0; 6 * nw];
        for v in 0..nw {
            let x = at(pos, v);
            if (x[0] - 100.0).abs() < 1e-9 {
                let len = if x[1].abs() < 1e-9 || (x[1] - 20.0).abs() < 1e-9 { 1.0 } else { 2.0 };
                f[6 * v + 2] -= p * len / 20.0;
            }
        }
        f
    };
    let tip = |pos: &[f64], w: &[f64]| {
        let nw = pos.len() / 3;
        let ends: Vec<usize> = (0..nw).filter(|&v| (at(pos, v)[0] - 100.0).abs() < 1e-9).collect();
        -ends.iter().map(|&v| w[6 * v + 2]).sum::<f64>() / ends.len() as f64
    };
    // all shell
    let (m0, pos0) = wall(0.0);
    let held0: Vec<bool> = (0..6 * m0.nodes).map(|g| at(&pos0, g / 6)[0].abs() < 1e-9).collect();
    let f0 = load(&pos0);
    let w0 = solve_walls(m0, &held0, &f0);
    let shell = tip(&pos0, &w0);
    // solid root, wall on
    let (m1, pos1) = wall(20.0);
    let nw = m1.nodes;
    let spots: Vec<Spot> = (0..nw)
        .filter(|&v| at(&pos1, v)[0] < 20.0 + 1e-9)
        .map(|v| {
            let p = at(&pos1, v);
            // its share of the edge: to the middles of its edges (to itself at an end)
            let ends = [[p[0], (p[1] - 1.0).max(0.0), p[2]], [p[0], (p[1] + 1.0).min(20.0), p[2]]];
            Spot { node: v as u32, foot: Footing::Wall { a: [p[0], p[1], p[2] - t / 2.0], b: [p[0], p[1], p[2] + t / 2.0], ends: Some(ends) } }
        })
        .collect();
    let n = root.t.nodes();
    let held: Vec<bool> = (0..3 * n).map(|g| root.t.x[g / 3][0].abs() < 1e-9).collect();
    let f1 = load(&pos1);
    let (_, w1, it) = solve_joined(&[&root], m1, &pos1, &spots, held, &vec![0.0; 3 * n], &vec![false; 6 * nw], &f1);
    let joined = tip(&pos1, &w1);
    // all solid
    let whole = box_model([0.0, 0.0, 0.0], [100.0, 20.0, t], 0.5, e, nu);
    let nn = whole.t.nodes();
    let held: Vec<bool> = (0..3 * nn).map(|g| whole.t.x[g / 3][0].abs() < 1e-9).collect();
    let mut b = vec![0.0; 3 * nn];
    for (q, ar) in faces_where(&whole, 0, &|x| (x[0] - 100.0).abs() < 1e-9) {
        for &v in &q[3..] {
            b[3 * v as usize + 2] -= p * ar / (20.0 * t) / 3.0;
        }
    }
    let (us, its) = solve_solids(&[&whole], held, &b);
    let ends: Vec<usize> = (0..nn).filter(|&v| (whole.t.x[v][0] - 100.0).abs() < 1e-9).collect();
    let solid = -ends.iter().map(|&v| us[3 * v + 2]).sum::<f64>() / ends.len() as f64;
    let beam = p * 100f64.powi(3) / (3.0 * e * 20.0 * t.powi(3) / 12.0);
    println!(
        "plate on a solid root: end moves {joined:.5} ({it} iterations), all shell {shell:.5} ({:+.2}%), all solid {solid:.5} ({:+.2}%, {its} iterations), beam theory {beam:.5}",
        100.0 * (joined / shell - 1.0),
        100.0 * (joined / solid - 1.0)
    );
    assert!((joined / shell - 1.0).abs() < 0.01);
    assert!((joined / solid - 1.0).abs() < 0.0025);
}

#[test]
fn a_block_held_only_through_a_wall_solves_in_a_few_iterations() {
    // the plate of the test above, a solid block at each end: held at x = 0, loaded down at x = 100. The far block is
    // held only through the wall, which the solver's corners' model does not have; with the wall's hold on the
    // block's rigid movements put on that model's coarsest level it solves in 59 iterations (737 without), and the
    // plate bends as it does all solid.
    let (e, nu, t, p) = (210000.0, 0.3, 2.0, 10.0);
    let root = box_model([0.0, 0.0, 0.0], [20.0, 20.0, t], 0.5, e, nu);
    let end = box_model([80.0, 0.0, 0.0], [100.0, 20.0, t], 0.5, e, nu);
    let (pos, tris) = plate([20.0, 0.0, t / 2.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0], 60.0, 20.0, 30, 10);
    let secs = vec![Section::isotropic(e, nu, -t / 2.0, t / 2.0); tris.len()];
    let model = ShellModel::new(&pos, &tris, None, &secs, &[]);
    let nw = model.nodes;
    let spots: Vec<Spot> = (0..nw)
        .filter(|&v| {
            let x = at(&pos, v)[0];
            x < 20.0 + 1e-9 || x > 80.0 - 1e-9
        })
        .map(|v| {
            let p = at(&pos, v);
            let ends = [[p[0], (p[1] - 1.0).max(0.0), p[2]], [p[0], (p[1] + 1.0).min(20.0), p[2]]];
            Spot { node: v as u32, foot: Footing::Wall { a: [p[0], p[1], p[2] - t / 2.0], b: [p[0], p[1], p[2] + t / 2.0], ends: Some(ends) } }
        })
        .collect();
    let (n0, n1) = (root.t.nodes(), end.t.nodes());
    let mut held: Vec<bool> = (0..3 * n0).map(|g| root.t.x[g / 3][0].abs() < 1e-9).collect();
    held.extend(std::iter::repeat_n(false, 3 * n1));
    let mut b = vec![0.0; 3 * (n0 + n1)];
    for (q, ar) in faces_where(&end, n0 as u32, &|x| (x[0] - 100.0).abs() < 1e-9) {
        for &v in &q[3..] {
            b[3 * v as usize + 2] -= p * ar / (20.0 * t) / 3.0;
        }
    }
    let (u, _, it) = solve_joined(&[&root, &end], model, &pos, &spots, held, &b, &vec![false; 6 * nw], &vec![0.0; 6 * nw]);
    let tip: Vec<usize> = (0..n1).filter(|&v| (end.t.x[v][0] - 100.0).abs() < 1e-9).collect();
    let joined = -tip.iter().map(|&v| u[3 * (n0 + v) + 2]).sum::<f64>() / tip.len() as f64;
    // all solid
    let whole = box_model([0.0, 0.0, 0.0], [100.0, 20.0, t], 0.5, e, nu);
    let nn = whole.t.nodes();
    let held: Vec<bool> = (0..3 * nn).map(|g| whole.t.x[g / 3][0].abs() < 1e-9).collect();
    let mut b = vec![0.0; 3 * nn];
    for (q, ar) in faces_where(&whole, 0, &|x| (x[0] - 100.0).abs() < 1e-9) {
        for &v in &q[3..] {
            b[3 * v as usize + 2] -= p * ar / (20.0 * t) / 3.0;
        }
    }
    let (us, its) = solve_solids(&[&whole], held, &b);
    let ends: Vec<usize> = (0..nn).filter(|&v| (whole.t.x[v][0] - 100.0).abs() < 1e-9).collect();
    let solid = -ends.iter().map(|&v| us[3 * v + 2]).sum::<f64>() / ends.len() as f64;
    println!("a block held through a wall: its end moves {joined:.5} ({it} iterations), all solid {solid:.5} ({its} iterations), {:+.2}%", 100.0 * (joined / solid - 1.0));
    assert!(it < 120);
    assert!((joined / solid - 1.0).abs() < 0.005);
}

#[test]
fn a_rib_standing_on_a_block_bends_as_the_rib_all_solid() {
    // a 2 mm rib 30 wide and 30 tall standing on a block's top face, pushed sideways at its top edge: the rib as a
    // wall joined to the block bends as the rib as a solid glued to it. Its foot spreads its moment over the strip it
    // stands on as the rib's stress is: within 1% of the glued rib at every block mesh tried (0.07% at 4 mm, 0.7% at
    // 2, 1.0% at 1.25, 0.8% at 0.9, as the glued rib's own foot settles too); here at 2 mm, as thick as the rib.
    let (e, nu, t, p) = (210000.0, 0.3, 2.0, 100.0);
    let block = box_model([0.0, 0.0, 0.0], [40.0, 40.0, 20.0], 2.0, e, nu);
    let n = block.t.nodes();
    let held_block: Vec<bool> = (0..3 * n).map(|g| block.t.x[g / 3][2].abs() < 1e-9).collect();
    // the rib as a wall: its middle on x = 20
    let (pos, tris) = plate([20.0, 5.0, 20.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0], 30.0, 30.0, 15, 15);
    let secs = vec![Section::isotropic(e, nu, -t / 2.0, t / 2.0); tris.len()];
    let model = ShellModel::new(&pos, &tris, None, &secs, &[]);
    let nw = model.nodes;
    let spots: Vec<Spot> = (0..nw)
        .map(|v| {
            let p = at(&pos, v);
            let ends = [[p[0], (p[1] - 1.0).max(5.0), p[2]], [p[0], (p[1] + 1.0).min(35.0), p[2]]];
            Spot { node: v as u32, foot: Footing::Wall { a: [p[0] - t / 2.0, p[1], p[2]], b: [p[0] + t / 2.0, p[1], p[2]], ends: Some(ends) } }
        })
        .collect();
    let mut f = vec![0.0; 6 * nw];
    let top: Vec<usize> = (0..nw).filter(|&v| (at(&pos, v)[2] - 50.0).abs() < 1e-9).collect();
    for &v in &top {
        let y = at(&pos, v)[1];
        let len = if (y - 5.0).abs() < 1e-9 || (y - 35.0).abs() < 1e-9 { 1.0 } else { 2.0 };
        f[6 * v] += p * len / 30.0;
    }
    let (_, w, it) = solve_joined(&[&block], model, &pos, &spots, held_block.clone(), &vec![0.0; 3 * n], &vec![false; 6 * nw], &f);
    let joined = top.iter().map(|&v| w[6 * v]).sum::<f64>() / top.len() as f64;
    // the rib as a solid, glued on
    let rib = box_model([20.0 - t / 2.0, 5.0, 20.0], [20.0 + t / 2.0, 35.0, 50.0], 0.5, e, nu);
    let nr = rib.t.nodes();
    let mut held = held_block;
    held.extend(std::iter::repeat_n(false, 3 * nr));
    let mut b = vec![0.0; 3 * (n + nr)];
    for (q, ar) in faces_where(&rib, n as u32, &|x| (x[2] - 50.0).abs() < 1e-9) {
        for &v in &q[3..] {
            b[3 * v as usize] += p * ar / (30.0 * t) / 3.0;
        }
    }
    let (u, its) = solve_solids(&[&block, &rib], held, &b);
    let ends: Vec<usize> = (0..nr).filter(|&v| (rib.t.x[v][2] - 50.0).abs() < 1e-9).collect();
    let solid = ends.iter().map(|&v| u[3 * (n + v)]).sum::<f64>() / ends.len() as f64;
    println!("rib on a block: top moves {joined:.5} ({it} iterations), as a glued solid {solid:.5} ({its} iterations), {:+.2}%", 100.0 * (joined / solid - 1.0));
    assert!((joined / solid - 1.0).abs() < 0.015);
}

/// A straight member's stiffness along x (Euler–Bernoulli, six freedoms an end): area, the second moments about y
/// and z, the torsion constant, length.
fn member_k(e: f64, g: f64, a: f64, iy: f64, iz: f64, j: f64, l: f64) -> Vec<f64> {
    let mut k = vec![0.0; 144];
    let mut s = |i: usize, jj: usize, v: f64| {
        k[12 * i + jj] += v;
        if i != jj {
            k[12 * jj + i] += v;
        }
    };
    let (ea, gj) = (e * a / l, g * j / l);
    s(0, 0, ea);
    s(6, 6, ea);
    s(0, 6, -ea);
    s(3, 3, gj);
    s(9, 9, gj);
    s(3, 9, -gj);
    let (l2, l3) = (l * l, l * l * l);
    // v and θz (bending in x-y, about z)
    let z = e * iz;
    s(1, 1, 12.0 * z / l3);
    s(1, 5, 6.0 * z / l2);
    s(1, 7, -12.0 * z / l3);
    s(1, 11, 6.0 * z / l2);
    s(5, 5, 4.0 * z / l);
    s(5, 7, -6.0 * z / l2);
    s(5, 11, 2.0 * z / l);
    s(7, 7, 12.0 * z / l3);
    s(7, 11, -6.0 * z / l2);
    s(11, 11, 4.0 * z / l);
    // w and θy (bending in x-z, about y)
    let y = e * iy;
    s(2, 2, 12.0 * y / l3);
    s(2, 4, -6.0 * y / l2);
    s(2, 8, -12.0 * y / l3);
    s(2, 10, -6.0 * y / l2);
    s(4, 4, 4.0 * y / l);
    s(4, 8, 6.0 * y / l2);
    s(4, 10, 2.0 * y / l);
    s(8, 8, 12.0 * y / l3);
    s(8, 10, 6.0 * y / l2);
    s(10, 10, 4.0 * y / l);
    k
}

#[test]
fn a_member_welded_to_a_stiff_block_bends_as_one_built_in() {
    // a 20 × 20 × 2 square tube 200 long standing out of a block's face, its end following the face over its
    // footprint; with the block far stiffer than the tube, the end bends as built in; as stiff as the tube, a little
    // more (the face gives under the footprint)
    let (e, nu, p, l) = (210000.0, 0.3, 100.0, 200.0);
    let g = e / (2.0 * (1.0 + nu));
    let (a, i, j) = (20.0f64 * 20.0 - 16.0 * 16.0, (20.0f64.powi(4) - 16.0f64.powi(4)) / 12.0, 2.0 * 18.0f64.powi(3));
    let ne = 20;
    let pos: Vec<f64> = (0..=ne).flat_map(|k| [20.0 + l * k as f64 / ne as f64, 0.0, 0.0]).collect();
    let bars: Vec<[u32; 2]> = (0..ne as u32).map(|k| [k, k + 1]).collect();
    let kb: Vec<f64> = (0..ne).flat_map(|_| member_k(e, g, a, i, i, j, l / ne as f64)).collect();
    let built_in = p * l.powi(3) / (3.0 * e * i);
    let mut moved = Vec::new();
    for stiff in [1000.0, 1.0] {
        let block = box_model([0.0, -20.0, -20.0], [20.0, 20.0, 20.0], 2.5, e * stiff, nu);
        let model = ShellModel::with_bars(&pos, &[], None, &[], &[], &bars, &kb);
        let nw = model.nodes;
        // the footprint: the tube's wall round its middle line, 9 mm out
        let pts: Vec<[f64; 3]> = (0..32)
            .map(|k| {
                let s = k as f64 / 32.0 * 72.0;
                let (y, z) = match (s / 18.0) as usize {
                    0 => (-9.0 + s, -9.0),
                    1 => (9.0, -9.0 + (s - 18.0)),
                    2 => (9.0 - (s - 36.0), 9.0),
                    _ => (-9.0, 9.0 - (s - 54.0)),
                };
                [20.0, y, z]
            })
            .collect();
        let spots = vec![Spot { node: 0, foot: Footing::Member { w: vec![1.0; pts.len()], pts } }];
        let n = block.t.nodes();
        let held: Vec<bool> = (0..3 * n).map(|q| block.t.x[q / 3][0].abs() < 1e-9).collect();
        let mut f = vec![0.0; 6 * nw];
        f[6 * ne + 2] = -p;
        let (_, w, it) = solve_joined(&[&block], model, &pos, &spots, held, &vec![0.0; 3 * n], &vec![false; 6 * nw], &f);
        let d = -w[6 * ne + 2];
        println!("member on a block {stiff}× as stiff: end moves {d:.5} ({it} iterations), built in {built_in:.5} ({:+.2}%)", 100.0 * (d / built_in - 1.0));
        moved.push(d);
    }
    assert!((moved[0] / built_in - 1.0).abs() < 0.005);
    assert!(moved[1] > moved[0] && moved[1] < 1.1 * built_in);
}


#[test]
fn a_member_lying_on_a_block_converges_in_a_few_dozen_iterations() {
    // a 10 mm square bar lying along a 100 × 20 × 10 block's top face, each of its nodes there following the face
    // over a strip of it 2.5 mm long, and standing out 50 mm past it, pushed down at its end: the strips' turns along
    // the bar are fitted over 2.5 mm, so through them the bar is far stiffer than any unknown of the block's alone, and
    // the smoothing takes the bar whole (joined.rs Grip): 104 iterations, by the diagonal alone 719
    let (e, nu, p) = (210000.0, 0.3, 10.0);
    let g = e / (2.0 * (1.0 + nu));
    let (a, i, j) = (100.0, 1e4 / 12.0, 0.141 * 1e4);
    let mut xs: Vec<f64> = (0..=40).map(|k| 2.5 * k as f64).collect();
    xs.extend((1..=10).map(|k| 100.0 + 5.0 * k as f64));
    let pos: Vec<f64> = xs.iter().flat_map(|&x| [x, 0.0, 5.0]).collect();
    let bars: Vec<[u32; 2]> = (0..xs.len() as u32 - 1).map(|k| [k, k + 1]).collect();
    let kb: Vec<f64> = bars.iter().flat_map(|b| member_k(e, g, a, i, i, j, xs[b[1] as usize] - xs[b[0] as usize])).collect();
    let block = box_model([0.0, -10.0, -10.0], [100.0, 10.0, 0.0], 2.5, e, nu);
    let model = ShellModel::with_bars(&pos, &[], None, &[], &[], &bars, &kb);
    let nw = model.nodes;
    // each node over the block: its strip of the bar's underside to the middles of its elements
    let spots: Vec<Spot> = (0..=40)
        .map(|k| {
            let x = xs[k];
            let mut pts = Vec::new();
            for s in 0..6 {
                for t in 0..21 {
                    pts.push([(x - 1.25 + 0.5 * s as f64).clamp(0.0, 100.0), -5.0 + 0.5 * t as f64, 0.0]);
                }
            }
            Spot { node: k as u32, foot: Footing::Member { w: vec![1.0; pts.len()], pts } }
        })
        .collect();
    let n = block.t.nodes();
    let held: Vec<bool> = (0..3 * n).map(|q| (block.t.x[q / 3][2] + 10.0).abs() < 1e-9).collect();
    let mut f = vec![0.0; 6 * nw];
    f[6 * (nw - 1) + 2] = -p;
    let (_, w, it) = solve_joined(&[&block], model, &pos, &spots, held, &vec![0.0; 3 * n], &vec![false; 6 * nw], &f);
    let d = -w[6 * (nw - 1) + 2];
    let built_in = p * 50.0f64.powi(3) / (3.0 * e * i);
    println!("bar lying on a block: end moves {d:.6} ({it} iterations), built in at the block's end {built_in:.6} ({:+.2}%)", 100.0 * (d / built_in - 1.0));
    assert!(it < 150, "{it} iterations");
    assert!(d > built_in && d < 1.5 * built_in);
}
