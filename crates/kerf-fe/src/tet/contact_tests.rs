//! Contact on the exact mesh (joined.rs, Contact): blocks pressed, pulled apart, held from sliding, and pushed till
//! they slide.

use super::joined::{Joined, OPEN, SLIP, STICK, STICK_TOL};
use super::study::Model;
use super::tests::{box_model, cylinder, faces_where, ring, surface_model};
use super::tet10::Tet10;

/// Holds the unknowns marked, solves from x0 and gives the movements (as state() does).
fn solve(j: &mut Joined, ts: &[&Tet10], held: &[bool], b: &[f64], x0: &[f64]) -> (Vec<f64>, usize) {
    j.hold(ts, held.to_vec());
    j.start(ts, b, x0, 1e-12, 4000);
    while j.step(ts, 20) {}
    let (it, res, ok, u) = j.state().unwrap();
    assert!(ok, "{it} iterations, residual {res}");
    (u, it)
}

/// A node's place, over both blocks' nodes.
fn at(a: &Model, b: &Model, g: u32) -> [f64; 3] {
    let o = a.t.nodes();
    if (g as usize) < o {
        a.t.x[g as usize]
    } else {
        b.t.x[g as usize - o]
    }
}

/// The two blocks: a 10 mm cube, and on it one `t` mm tall, meshed apart (the upper finer: its nodes are the
/// contact's).
fn blocks(t: f64, ea: f64, na: f64, eb: f64, nb: f64) -> (Model, Model) {
    (box_model([0.0; 3], [10.0; 3], 2.5, ea, na), box_model([0.0, 0.0, 10.0], [10.0, 10.0, 10.0 + t], 1.9, eb, nb))
}

/// The faces x = 0 and y = 0 of both blocks held across them (where the even press leaves them), and the base held
/// up.
fn rollers(a: &Model, b: &Model) -> Vec<bool> {
    let o = a.t.nodes();
    let mut held = vec![false; 3 * (o + b.t.nodes())];
    for (m, off) in [(a, 0), (b, o)] {
        for (v, x) in m.t.x.iter().enumerate() {
            let g = 3 * (v + off);
            held[g] |= x[0].abs() < 1e-9;
            held[g + 1] |= x[1].abs() < 1e-9;
            held[g + 2] |= x[2].abs() < 1e-9;
        }
    }
    held
}

/// An even push p on the upper block's top (N/mm², along z).
fn press(a: &Model, b: &Model, top: f64, p: f64) -> Vec<f64> {
    let o = a.t.nodes();
    let mut f = vec![0.0; 3 * (o + b.t.nodes())];
    for (q, ar) in faces_where(b, o as u32, &|x| (x[2] - top).abs() < 1e-9) {
        for &v in &q[3..] {
            f[3 * v as usize + 2] += p * ar / 3.0;
        }
    }
    f
}

#[test]
fn pressed_blocks_press_evenly() {
    // a steel block pressed on an aluminium one, the faces between them without friction: each widens under the press
    // as its own Poisson's ratio has it, sliding on the other, and the press is even: every contact node, corner and
    // middle alike, reads it to a millionth, with no gap, nothing along the face, and the slip the widths' difference
    let (ea, na, eb, nb, p) = (70000.0, 0.33, 200000.0, 0.29, 10.0);
    let (a, b) = blocks(10.0, ea, na, eb, nb);
    let ts = [&a.t, &b.t];
    let n = a.t.nodes() + b.t.nodes();
    let held = rollers(&a, &b);
    let f = press(&a, &b, 20.0, -p);
    let mut j = Joined::new(&ts, &[a.h, b.h]);
    let nc = j.contacts(&ts, &[(0, 1, 0.0, true)], 1e-9);
    assert!(nc > 0);
    assert!(j.contact_states().iter().all(|&s| s == SLIP), "frictionless and touching: all pressed and free to slide");
    assert!(j.contact.iter().all(|c| c.mortar && c.g0 == 0.0 && c.n[2] < -0.999999));
    let (u, it) = solve(&mut j, &ts, &held, &f, &vec![0.0; 3 * n]);
    let r = j.contact_read(&ts, &u, &f);
    let wide = (nb / eb - na / ea) * p;
    let (mut wp, mut wt, mut wg, mut ws, mut area) = (0.0f64, 0.0f64, 0.0f64, 0.0f64, 0.0);
    for (ci, c) in j.contact.iter().enumerate() {
        let q = &r[8 * ci..8 * ci + 8];
        area += c.d;
        wp = wp.max((q[0] / c.d - p).abs());
        wt = wt.max(q[1..4].iter().fold(0.0f64, |m, x| m.max(x.abs())) / c.d);
        wg = wg.max(q[4].abs());
        let x = at(&a, &b, c.node);
        ws = ws.max((q[5] - wide * x[0]).abs()).max((q[6] - wide * x[1]).abs()).max(q[7].abs());
    }
    // the movement: each block's own even squeeze
    let mut worst: f64 = 0.0;
    for (m, off, e, nu, z0, w0) in [(&a, 0, ea, na, 0.0, 0.0), (&b, a.t.nodes(), eb, nb, 10.0, -p * 10.0 / ea)] {
        for (v, x) in m.t.x.iter().enumerate() {
            let want = [nu * p * x[0] / e, nu * p * x[1] / e, w0 - p * (x[2] - z0) / e];
            for d in 0..3 {
                worst = worst.max((u[3 * (v + off) + d] - want[d]).abs());
            }
        }
    }
    let scale = p * 20.0 / ea;
    println!("pressed blocks: {nc} contact nodes, {it} iterations; press off by {wp:.1e}, along the face {wt:.1e} N/mm², gap {wg:.1e} mm, slip off by {:.1e} of the widening, movement by {:.1e}", ws / (wide.abs() * 10.0), worst / scale);
    assert!((area - 100.0).abs() < 1e-9, "the contact's area {area}");
    assert!(wp < 1e-6 * p, "press off by {wp}");
    assert!(wt < 1e-6 * p, "force along the face {wt}");
    assert!(wg < 1e-12, "gap {wg}");
    assert!(ws < 1e-6 * wide.abs() * 10.0, "slip off by {ws}");
    assert!(worst < 1e-8 * scale, "movement off by {worst}");
    // and the round after changes nothing
    let (changed, moved) = j.contact_update(&r, 1e-9, 1e-6 * p, 70000.0);
    assert_eq!((changed, moved), (0, 0.0));
}

#[test]
fn pulled_blocks_let_go() {
    // the upper block's top drawn up 0.01 mm: pressed (as at the start) the faces pull, evenly, so every node lets go;
    // apart, the gap is the 0.01 mm at every node, nothing presses, and the upper block rides up whole
    let (ea, na, eb, nb, up) = (70000.0, 0.33, 200000.0, 0.29, 0.01);
    let (a, b) = blocks(10.0, ea, na, eb, nb);
    let ts = [&a.t, &b.t];
    let o = a.t.nodes();
    let n = o + b.t.nodes();
    let mut held = rollers(&a, &b);
    let mut x0 = vec![0.0; 3 * n];
    for (v, x) in b.t.x.iter().enumerate() {
        if (x[2] - 20.0).abs() < 1e-9 {
            held[3 * (o + v) + 2] = true;
            x0[3 * (o + v) + 2] = up;
        }
    }
    let f = vec![0.0; 3 * n];
    let mut j = Joined::new(&ts, &[a.h, b.h]);
    let nc = j.contacts(&ts, &[(0, 1, 0.0, true)], 1e-9);
    let (u, _) = solve(&mut j, &ts, &held, &f, &x0);
    let r = j.contact_read(&ts, &u, &f);
    // pressed, the faces pull with the stress of the two blocks drawn out together
    let pull = up / (10.0 / ea + 10.0 / eb);
    let mut wp: f64 = 0.0;
    for (ci, c) in j.contact.iter().enumerate() {
        wp = wp.max((r[8 * ci] / c.d + pull).abs());
    }
    assert!(wp < 1e-6 * pull, "pull off by {wp} of {pull}");
    let (changed, _) = j.contact_update(&r, 1e-9, 1e-6 * pull, 70000.0);
    assert_eq!(changed, nc, "every node lets go");
    assert!(j.contact_states().iter().all(|&s| s == OPEN));
    let (u, _) = solve(&mut j, &ts, &held, &f, &u);
    let r = j.contact_read(&ts, &u, &f);
    let (mut wg, mut wf) = (0.0f64, 0.0f64);
    for (ci, c) in j.contact.iter().enumerate() {
        wg = wg.max((r[8 * ci + 4] - up).abs());
        wf = wf.max(r[8 * ci].abs() / c.d);
    }
    let mut wu: f64 = 0.0;
    for v in 0..b.t.nodes() {
        wu = wu.max(u[3 * (o + v)].abs()).max(u[3 * (o + v) + 1].abs()).max((u[3 * (o + v) + 2] - up).abs());
    }
    println!("pulled blocks: {nc} nodes let go; gap off by {wg:.1e} mm, press {wf:.1e} N/mm², the upper block off its rise by {wu:.1e} mm");
    assert!(wg < 1e-9 * up, "gap off by {wg}");
    assert!(wf < 1e-9 * pull, "press {wf}");
    assert!(wu < 1e-9 * up, "upper block off by {wu}");
    assert_eq!(j.contact_update(&r, 1e-9, 1e-6 * pull, 70000.0), (0, 0.0));
}

#[test]
fn stuck_blocks_move_as_glued() {
    // never sliding and never lifting, the contact is a glued joint: the movements those of the blocks glued (their
    // ties met by another road: a middle node's through its ends'), to a ten-billionth, and the pull read at every
    // node
    let (ea, na, eb, nb, p) = (70000.0, 0.33, 200000.0, 0.29, 1.0);
    let (a, b) = blocks(10.0, ea, na, eb, nb);
    let ts = [&a.t, &b.t];
    let n = a.t.nodes() + b.t.nodes();
    let mut held = vec![false; 3 * n];
    for (v, x) in a.t.x.iter().enumerate() {
        if x[2].abs() < 1e-9 {
            held[3 * v..3 * v + 3].fill(true);
        }
    }
    // pulled up and across (the upper block sheared, the base held)
    let mut f = press(&a, &b, 20.0, p);
    for (q, ar) in faces_where(&b, a.t.nodes() as u32, &|x| (x[2] - 20.0).abs() < 1e-9) {
        for &v in &q[3..] {
            f[3 * v as usize] += 0.5 * p * ar / 3.0;
        }
    }
    let mut g = Joined::new(&ts, &[a.h, b.h]);
    let (ug, _) = solve(&mut g, &ts, &held, &f, &vec![0.0; 3 * n]);
    let mut j = Joined::new(&ts, &[a.h, b.h]);
    j.contacts(&ts, &[(0, 1, f64::INFINITY, false)], 1e-9);
    assert!(j.contact_states().iter().all(|&s| s == STICK));
    let (u, _) = solve(&mut j, &ts, &held, &f, &vec![0.0; 3 * n]);
    let worst = u.iter().zip(&ug).fold(0.0f64, |m, (x, y)| m.max((x - y).abs()));
    let scale = ug.iter().fold(0.0f64, |m, x| m.max(x.abs()));
    let r = j.contact_read(&ts, &u, &f);
    let (mut sn, mut st) = (0.0, [0.0; 3]);
    for ci in 0..j.contact.len() {
        sn += r[8 * ci];
        for d in 0..3 {
            st[d] += r[8 * ci + 1 + d];
        }
    }
    println!("stuck blocks: the movement off the glued by {:.1e} of its size; the faces carry {sn:.6} N pulling, {:.6} N across", worst / scale, st[0]);
    assert!(worst < 1e-10 * scale, "off the glued by {worst}");
    // the whole pull and shear through the faces (the pull pulls: less than nothing pressing)
    assert!((sn + 100.0 * p).abs() < 1e-6 * p * 100.0, "pressing {sn}");
    assert!((st[0] + 50.0 * p).abs() < 1e-6 * p * 100.0 && st[1].abs() < 1e-6 && st[2].abs() < 1e-6, "across {st:?}");
    // pulled but never lifting, and never sliding: the round after changes nothing
    assert_eq!(j.contact_update(&r, 1e-9, 1e-6 * p, 70000.0).0, 0);
}

/// The upper block (5 mm tall) pressed with p and its top pushed across by `push` mm: the contact rounds till its
/// states settle; the force across that holds the top, the press, and per node what it read.
fn pushed(push: f64, mu: f64, p: f64) -> (f64, f64, Vec<f64>, Vec<u8>, Joined, usize) {
    pushed_as(push, mu, p, None).0
}

/// As pushed, each round's hold keeping the preconditioner's corners' model while no more than `lag` of the contact
/// nodes have changed (None: as hold() keeps it), each round's solve rough (to a thousandth) and the last one to the
/// end; with the movements, and how many rounds' solves ran on a corners' model kept.
#[allow(clippy::type_complexity)]
fn pushed_as(push: f64, mu: f64, p: f64, lag: Option<f64>) -> ((f64, f64, Vec<f64>, Vec<u8>, Joined, usize), Vec<f64>, usize) {
    let (a, b) = blocks(5.0, 70000.0, 0.33, 200000.0, 0.29);
    let ts = [&a.t, &b.t];
    let o = a.t.nodes();
    let n = o + b.t.nodes();
    let mut held = vec![false; 3 * n];
    let mut x0 = vec![0.0; 3 * n];
    for (v, x) in a.t.x.iter().enumerate() {
        if x[2].abs() < 1e-9 {
            held[3 * v..3 * v + 3].fill(true);
        }
    }
    let mut top = Vec::new();
    for (v, x) in b.t.x.iter().enumerate() {
        if (x[2] - 15.0).abs() < 1e-9 {
            held[3 * (o + v)] = true;
            held[3 * (o + v) + 1] = true;
            x0[3 * (o + v)] = push;
            top.push(o + v);
        }
    }
    let f = press(&a, &b, 15.0, -p);
    let mut j = Joined::new(&ts, &[a.h, b.h]);
    j.contacts(&ts, &[(0, 1, mu, true)], 1e-9);
    let mut u = x0.clone();
    let mut rounds = 0;
    let mut kept = 0;
    loop {
        rounds += 1;
        match lag {
            None => u = solve(&mut j, &ts, &held, &f, &u).0,
            Some(l) => {
                j.hold_lagging(&ts, held.clone(), l);
                j.start(&ts, &f, &u, 1e-3, 4000);
                while j.step(&ts, 20) {}
                u = j.state().unwrap().3;
                kept += (j.drift() > 0.0) as usize;
            }
        }
        let r = j.contact_read(&ts, &u, &f);
        let (changed, moved) = j.contact_update(&r, 1e-10, 1e-6 * p, 70000.0);
        if (changed == 0 && moved < 1e-9) || rounds == 80 {
            break;
        }
    }
    if lag.is_some() {
        j.hold_lagging(&ts, held.clone(), lag.unwrap());
        j.start(&ts, &f, &u, 1e-12, 4000);
        while j.step(&ts, 20) {}
        let (it, res, ok, uu) = j.state().unwrap();
        assert!(ok, "{it} iterations, residual {res}");
        u = uu;
    }
    let r = j.contact_read(&ts, &u, &f);
    let mut ku = vec![0.0; 3 * n];
    j.apply(&ts, &u, &mut ku);
    let fb = j.fold(&f);
    let across: f64 = top.iter().map(|&v| ku[3 * v] - fb[3 * v]).sum();
    let pressing: f64 = (0..j.contact.len()).map(|ci| r[8 * ci]).sum();
    let states = j.contact_states().to_vec();
    ((across, pressing, r, states, j, rounds), u, kept)
}

/// Checks the nodes keep to the rules: stuck ones within their friction (a hundredth past it where they flicked to
/// and fro), sliding ones at it and against their slip, apart ones not in the other. Returns how many of each.
fn keeps_to_friction(j: &Joined, r: &[f64], states: &[u8], mu: f64, p: f64) -> [usize; 3] {
    let mut count = [0; 3];
    for (ci, c) in j.contact.iter().enumerate() {
        let q = &r[8 * ci..8 * ci + 8];
        let t = (q[1] * q[1] + q[2] * q[2] + q[3] * q[3]).sqrt();
        let s = (q[5] * q[5] + q[6] * q[6] + q[7] * q[7]).sqrt();
        count[states[ci] as usize] += 1;
        match states[ci] {
            STICK => assert!(t <= mu * q[0] * (1.0 + STICK_TOL + 1e-6) + 1e-9 * p * c.d, "node {ci} stuck past its friction: {t} > {}", mu * q[0]),
            SLIP => {
                assert!((t - mu * q[0]).abs() <= 1e-6 * p * c.d, "node {ci} sliding off its friction: {t} against {}", mu * q[0]);
                assert!(s == 0.0 || (q[1] * q[5] + q[2] * q[6] + q[3] * q[7]) <= 1e-9 * t * s, "node {ci}'s friction with its slip");
            }
            _ => assert!(q[4] >= -1e-9, "node {ci} apart and in the other by {}", -q[4]),
        }
    }
    count
}

#[test]
fn pushed_block_slides_at_its_friction() {
    // the steel block pressed on the aluminium one and its top pushed across 0.05 mm, far past where it holds: every
    // pressed node slides, and the force across is the friction's, μ·N, to a millionth
    let (mu, p) = (0.2, 10.0);
    let (across, pressing, r, states, j, rounds) = pushed(0.05, mu, p);
    let count = keeps_to_friction(&j, &r, &states, mu, p);
    let rub: f64 = (0..j.contact.len()).map(|ci| (r[8 * ci + 1].powi(2) + r[8 * ci + 2].powi(2) + r[8 * ci + 3].powi(2)).sqrt()).sum();
    println!("pushed far: {rounds} rounds, {count:?} stuck, sliding, apart; friction {rub:.6} N, across {across:.6} N, for μ·N {:.6} N (pressing {pressing:.6} N)", mu * p * 100.0);
    assert!((pressing - p * 100.0).abs() < 1e-6 * p * 100.0, "pressing {pressing}");
    assert_eq!(count[STICK as usize], 0, "all slide");
    assert!(rounds < 30, "{rounds} rounds");
    assert!((rub - mu * p * 100.0).abs() < 1e-6 * mu * p * 100.0, "friction {rub}");
    // (along the push less a hair: the faces also slide apart as the blocks widen unlike under the press)
    assert!(across < mu * p * 100.0 && across > (1.0 - 1e-4) * mu * p * 100.0, "across {across}");
}

#[test]
fn nudged_block_holds_at_its_middle() {
    // the top pushed only 0.3 µm: the middle of the face holds while its edges slide, and the force across is less than
    // the friction's whole
    let (mu, p) = (0.2, 10.0);
    let (across, pressing, r, states, j, rounds) = pushed(3e-4, mu, p);
    let count = keeps_to_friction(&j, &r, &states, mu, p);
    println!("nudged: {rounds} rounds, {count:?} stuck, sliding, apart; across {across:.6} N, under μ·N {:.6} N (pressing {pressing:.6} N)", mu * p * 100.0);
    assert!(count[STICK as usize] > 0 && count[SLIP as usize] > 0, "{count:?}");
    assert!(rounds < 30, "{rounds} rounds");
    assert!(across > 0.0 && across < mu * p * 100.0, "across {across}");
    assert!((pressing - p * 100.0).abs() < 1e-6 * p * 100.0, "pressing {pressing}");
}

#[test]
fn contact_rounds_keep_the_corners_model() {
    // the nudged block's rounds with the preconditioner's corners' model kept while few nodes change, and made afresh
    // at every round: the same states, and movements to a ten-thousandth of the most (the sliding nodes' friction is
    // read off each round's rough solve, which the preconditioner takes a slightly other way), with the model kept in
    // most rounds
    let (mu, p) = (0.2, 10.0);
    let ((_, _, _, kept_states, _, kept_rounds), uk, kept) = pushed_as(3e-4, mu, p, Some(1.0));
    let ((_, _, _, fresh_states, _, fresh_rounds), uf, fresh) = pushed_as(3e-4, mu, p, Some(0.0));
    println!("nudged, rounds kept {kept} of {kept_rounds}, afresh {fresh} of {fresh_rounds}");
    assert_eq!(fresh, 0);
    assert!(kept + 2 >= kept_rounds && kept > 0, "{kept} of {kept_rounds}");
    assert_eq!(kept_states, fresh_states);
    let most = uf.iter().fold(0.0f64, |m, x| m.max(x.abs()));
    let off = uk.iter().zip(&uf).fold(0.0f64, |m, (a, b)| m.max((a - b).abs()));
    assert!(off < 1e-4 * most, "{off} of {most}");
}

#[test]
fn loose_blocks_are_held_where_they_touch() {
    // the upper block held by nothing but the lower one: pressed without friction it could slide off either way or
    // turn, so it is pinned along those three ways only, where it moves most in them, and the pins carry nothing (nothing
    // pushes it across); pulled up, it lets go everywhere, and is held by pins all six ways, which carry the whole pull
    let (ea, na, eb, nb, p) = (70000.0, 0.33, 200000.0, 0.29, 10.0);
    let (a, b) = blocks(10.0, ea, na, eb, nb);
    let ts = [&a.t, &b.t];
    let n = a.t.nodes() + b.t.nodes();
    let mut held = vec![false; 3 * n];
    for (v, x) in a.t.x.iter().enumerate() {
        if x[2].abs() < 1e-9 {
            held[3 * v..3 * v + 3].fill(true);
        }
    }
    for (mu, push, sign) in [(0.0, -p, "pressed"), (0.3, p, "pulled")] {
        let f = press(&a, &b, 20.0, push);
        let mut j = Joined::new(&ts, &[a.h, b.h]);
        j.contacts(&ts, &[(0, 1, mu, true)], 1e-9);
        let mut u = vec![0.0; 3 * n];
        let mut fixed = Vec::new();
        for _ in 0..10 {
            fixed.extend(j.contact_hold_loose(&ts, &held));
            u = solve(&mut j, &ts, &held, &f, &u).0;
            let r = j.contact_read(&ts, &u, &f);
            if j.contact_update(&r, 1e-10, 1e-6 * p, 70000.0).0 == 0 {
                break;
            }
        }
        let r = j.contact_read(&ts, &u, &f);
        assert_eq!(fixed.len(), 1, "{sign}: one group held");
        let on: Vec<usize> = fixed[0].iter().map(|&c| c as usize).collect();
        let (mut fn_, mut ft) = (0.0, [0.0; 3]);
        for &ci in &on {
            fn_ += r[8 * ci];
            for d in 0..3 {
                ft[d] += r[8 * ci + 1 + d];
            }
        }
        let across = (ft[0] * ft[0] + ft[1] * ft[1] + ft[2] * ft[2]).sqrt();
        let pins: usize = on.iter().map(|&ci| j.contact_pins(ci).len()).sum();
        println!("{sign} loose block: pinned {pins} ways at nodes {on:?}, which press {fn_:.6} N and carry {across:.2e} N across");
        assert_eq!(pins, if mu == 0.0 { 3 } else { 6 }, "{sign}: pinned only the ways nothing holds");
        if mu == 0.0 {
            assert!(across < 1e-6 * p * 100.0, "across {across}");
        } else {
            assert!(j.contact_states().iter().enumerate().all(|(ci, &s)| on.contains(&ci) || s == OPEN));
            assert!((fn_ + p * 100.0).abs() < 1e-6 * p * 100.0, "the three carry {fn_}");
        }
    }
}

#[test]
fn pin_in_its_hole_touches_all_round() {
    // a round pin in a tube's hole, each meshed alone (its own spacing) on the round face its 48 sides stand for: their
    // elements' faces are flat, chords of it, so where they meet the two stand off or into each other by up to how
    // far each one's chords stand off the round face (0.16 mm, as the mortar reads it, before they were taken so); a
    // face bulging out in one hollow is taken as touching within that, so the pin touches all round as drawn (where a
    // ball on a flat, both bulging or one flat, touches only at a point)
    let (e, nu) = (210000.0, 0.3);
    let pin = surface_model(&cylinder(5.0, 0.0, 20.0, 48), 1.6, e, nu);
    let tube = surface_model(&ring(5.0, 10.0, 0.0, 20.0, 48), 2.1, e, nu);
    let ts = [&pin.t, &tube.t];
    let mut j = Joined::new(&ts, &[pin.h, tube.h]);
    let nc = j.contacts(&ts, &[(0, 1, 0.3, true)], 1e-9);
    // the pin's round face (finer: its nodes are the contact's), each node facing out from the axis
    let round = j.contact.iter().filter(|c| c.n[2].abs() < 0.5).count();
    let all = j.contact.iter().filter(|c| c.n[2].abs() < 0.5 && c.g0 == 0.0).count();
    let worst = j.contact.iter().map(|c| c.g0).fold(0.0f64, f64::max);
    println!("pin in its hole: {nc} contact nodes, {round} on the round face, {all} of them touching as drawn (widest gap {worst:.1e} mm)");
    assert!(round > 200, "{round} contact nodes on the round face");
    assert_eq!(all, round, "every node round the pin touches as drawn");
    assert!(j.contact_states().iter().all(|&s| s == STICK), "touching with friction: all stuck to begin with");
}
