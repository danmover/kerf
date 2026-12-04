//! The mesh's boundary on the smooth surface a part's triangles stand for. A part comes as flat triangles, each a
//! chord of its curved faces, so a fine mesh of a round hole or a fillet sees a corner at every one of their edges
//! (one of 10° makes the stress there grow about 4% at each halving of the elements); here each boundary node moves
//! from its triangle onto the smooth surface through the triangles' corners with the faces' normals there, as Phong's
//! tessellation lays it (Boubekeur and Alexa, "Phong Tessellation", SIGGRAPH Asia 2008) with a shape factor of a half:
//! on a circle's chord that is the parabola through its ends along the circle's tangents there, within the circle's
//! own bulge to the fourth power of the chord's angle. A node on an edge between two faces moves along the edge's own
//! curve the same way, the curve's tangent at each of its points across the two faces' normals. Flat faces and
//! straight edges stay as they are, node for node.

use super::fx::{map, FxMap};
use super::features::FaceSet;
use super::stuff::{dihedrals, volume6, TetMesh, NONE};
use super::surface::Surface;

fn sub(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}
fn cross(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
}
fn dot(a: [f64; 3], b: [f64; 3]) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}
fn len(a: [f64; 3]) -> f64 {
    dot(a, a).sqrt()
}
fn unit(a: [f64; 3]) -> [f64; 3] {
    let l = len(a);
    if l > 0.0 {
        [a[0] / l, a[1] / l, a[2] / l]
    } else {
        a
    }
}

/// The angle whose sine and cosine are as s to c (s ≥ 0, as atan2(s, c)) in plain arithmetic, within 1e-10 of it: the
/// same to the last bit in every build, where atan2 comes from each build's own maths library.
fn angle(s: f64, c: f64) -> f64 {
    use std::f64::consts::{FRAC_PI_2, FRAC_PI_4, PI};
    let (a, b) = (s.abs(), c.abs());
    if a == 0.0 && b == 0.0 {
        return 0.0;
    }
    // the tangent of the angle folded to 0..45°, then to within 22.5° of 0 by atan(t) = 45° + atan((t − 1) / (t + 1))
    let t = if a <= b { a / b } else { b / a };
    let (u, off) = if t > 0.414_213_562_373_095_03 { ((t - 1.0) / (t + 1.0), FRAC_PI_4) } else { (t, 0.0) };
    // atan's series to the 21st power, u (1 − u²/3 + u⁴/5 − …) (|u| ≤ tan 22.5°, so what is left is under 1e-10)
    let q = u * u;
    let mut p = 1.0 / 21.0;
    for k in (0..10).rev() {
        p = 1.0 / (2 * k + 1) as f64 - q * p;
    }
    let r = off + u * p;
    let r = if a <= b { r } else { FRAC_PI_2 - r };
    if c < 0.0 { PI - r } else { r }
}

/// Each surface triangle's normal at each of its corners, of the smooth face it is part of: the one given there (per
/// triangle corner, as `given`), where it is within 45° of the face's own, else the face's own: the mean of the
/// normals of the face's triangles round the point, each by its angle there. At a point where a curved face meets a
/// flat one at a right angle (within 6°, as a hole through a plate or a face on a plane of symmetry), the curved
/// face's own normal is turned to lie along the flat face, as the shape it stands for does there (the mean of the
/// triangles on one side of the point alone leans half a triangle's turn).
pub fn corner_normals(s: &Surface, face: &[u32], given: Option<&[[[f64; 3]; 3]]>) -> Vec<[[f64; 3]; 3]> {
    let mut acc: FxMap<(u32, u32), [f64; 3]> = map(3 * s.t.len());
    // each face's normal while all its triangles face one way (a flat face), else none
    let mut plane: FxMap<u32, Option<[f64; 3]>> = FxMap::default();
    // the faces round each point, in turn
    let mut round: Vec<Vec<u32>> = vec![Vec::new(); s.p.len()];
    for (k, t) in s.t.iter().enumerate() {
        let q = t.map(|i| s.p[i as usize]);
        let n = unit(cross(sub(q[1], q[0]), sub(q[2], q[0])));
        let f = face[k];
        let e = plane.entry(f).or_insert(Some(n));
        if let Some(m) = *e {
            if dot(m, n) < 1.0 - 1e-12 {
                *e = None;
            }
        }
        for c in 0..3 {
            let (a, b) = (sub(q[(c + 1) % 3], q[c]), sub(q[(c + 2) % 3], q[c]));
            let w = angle(len(cross(a, b)), dot(a, b));
            let e = acc.entry((t[c], f)).or_insert([0.0; 3]);
            for d in 0..3 {
                e[d] += w * n[d];
            }
            if !round[t[c] as usize].contains(&f) {
                round[t[c] as usize].push(f);
            }
        }
    }
    for v in acc.values_mut() {
        *v = unit(*v);
    }
    // sin 6°
    let square = 0.104_528_463_267_653_47;
    for (v, fs) in round.iter().enumerate() {
        if fs.len() < 2 {
            continue;
        }
        for &a in fs {
            if plane[&a].is_some() {
                continue;
            }
            for &b in fs {
                let Some(nb) = plane[&b] else { continue };
                let na = acc[&(v as u32, a)];
                let c = dot(na, nb);
                if c.abs() < square {
                    acc.insert((v as u32, a), unit([na[0] - c * nb[0], na[1] - c * nb[1], na[2] - c * nb[2]]));
                }
            }
        }
    }
    s.t.iter()
        .enumerate()
        .map(|(k, t)| {
            let mut out = [[0.0; 3]; 3];
            for c in 0..3 {
                let own = acc[&(t[c], face[k])];
                out[c] = match given.map(|g| unit(g[k][c])) {
                    Some(g) if dot(g, own) > std::f64::consts::FRAC_1_SQRT_2 => g,
                    _ => own,
                };
            }
            out
        })
        .collect()
}

/// p's barycentric coordinates on the triangle q (in its plane), or None for a triangle with no area.
fn barycentric(p: [f64; 3], q: [[f64; 3]; 3]) -> Option<[f64; 3]> {
    let (v0, v1, v2) = (sub(q[1], q[0]), sub(q[2], q[0]), sub(p, q[0]));
    let (d00, d01, d11, d20, d21) = (dot(v0, v0), dot(v0, v1), dot(v1, v1), dot(v2, v0), dot(v2, v1));
    let den = d00 * d11 - d01 * d01;
    if den.abs() <= 1e-300 {
        return None;
    }
    let b1 = (d11 * d20 - d01 * d21) / den;
    let b2 = (d00 * d21 - d01 * d20) / den;
    Some([1.0 - b1 - b2, b1, b2])
}

/// Whether three normals are one (the triangle is on a flat stretch of its face).
fn flat(n: &[[f64; 3]; 3]) -> bool {
    n[0] == n[1] && n[1] == n[2]
}

/// The point p of triangle k on the smooth face its corner normals give (Phong's tessellation, a shape factor of a
/// half); None where the face is flat there or p is not on the triangle.
fn on_face(p: [f64; 3], s: &Surface, k: u32, cn: &[[[f64; 3]; 3]]) -> Option<[f64; 3]> {
    let n = &cn[k as usize];
    if flat(n) {
        return None;
    }
    let q = s.t[k as usize].map(|i| s.p[i as usize]);
    let b = barycentric(p, q)?;
    if b.iter().any(|&x| x < -1e-6) {
        return None;
    }
    let b = b.map(|x| x.max(0.0));
    let sum = b[0] + b[1] + b[2];
    let mut out = p;
    for i in 0..3 {
        let k = 0.5 * (b[i] / sum) * dot(sub(p, q[i]), n[i]);
        for d in 0..3 {
            out[d] -= k * n[i][d];
        }
    }
    Some(out)
}

/// Moves the boundary nodes from the surface's flat triangles onto the smooth surface they stand for (`cn`, each
/// triangle's normals at its corners, corner_normals): a node inside a face (`fset`, from snap) on its triangle, a node
/// on an edge between two faces along the edge's curve; a node at a corner, or where a move would leave a tetrahedron
/// round it inside out or flatter than `min_angle` (or than it was), stays. Returns how many moved.
pub fn round_off(m: &mut TetMesh, s: &Surface, face: &[u32], fset: &[FaceSet], cn: &[[[f64; 3]; 3]], min_angle: f64) -> usize {
    let n = m.nodes.len();
    let count = |f: &FaceSet| f.iter().filter(|&&x| x != NONE).count();
    // the edges between faces: each pair of faces' segments, and the triangles on each segment
    let edges = (0..n).any(|v| count(&fset[v]) == 2);
    let mut seg_tris: FxMap<(u32, u32), Vec<u32>> = FxMap::default();
    let mut curves: FxMap<(u32, u32), Vec<(u32, u32)>> = FxMap::default();
    if edges {
        seg_tris = map(2 * s.t.len());
        for (k, t) in s.t.iter().enumerate() {
            for (a, b) in [(t[0], t[1]), (t[1], t[2]), (t[2], t[0])] {
                seg_tris.entry((a.min(b), a.max(b))).or_default().push(k as u32);
            }
        }
        let mut segs: Vec<(&(u32, u32), &Vec<u32>)> = seg_tris.iter().collect();
        segs.sort_unstable_by_key(|x| *x.0);
        for (&(a, b), tris) in segs {
            let mut fs: Vec<u32> = tris.iter().map(|&t| face[t as usize]).collect();
            fs.sort_unstable();
            fs.dedup();
            if fs.len() == 2 {
                curves.entry((fs[0], fs[1])).or_default().push((a, b));
            }
        }
    }
    // the normal of face f at point v, from a triangle of f on segment (v, w)
    let normal_at = |v: u32, w: u32, f: u32| -> Option<[f64; 3]> {
        let tris = seg_tris.get(&(v.min(w), v.max(w)))?;
        let k = *tris.iter().find(|&&t| face[t as usize] == f)?;
        let c = s.t[k as usize].iter().position(|&x| x == v)?;
        Some(cn[k as usize][c])
    };
    let mut moves: Vec<(u32, [f64; 3])> = Vec::new();
    for (v, &fs) in fset.iter().enumerate().take(n) {
        let p = m.nodes[v];
        let q = match count(&fs) {
            1 => {
                let t = m.tri[v];
                if t == NONE || face[t as usize] != fs[0] {
                    None
                } else {
                    on_face(p, s, t, cn).or_else(|| {
                        // (off its triangle: the face's triangle nearest it)
                        if flat(&cn[t as usize]) {
                            return None;
                        }
                        let f = fs[0];
                        s.closest(p, &|k| face[k as usize] == f).and_then(|(k, _, _)| on_face(p, s, k, cn))
                    })
                }
            }
            2 => {
                let (a, b) = (fs[0].min(fs[1]), fs[0].max(fs[1]));
                curves.get(&(a, b)).and_then(|segs| {
                    // the segment of the curve nearest p, and where along it
                    let mut best = (f64::INFINITY, 0u32, 0u32, 0.0);
                    for &(i, j) in segs {
                        let (pi, pj) = (s.p[i as usize], s.p[j as usize]);
                        let d = sub(pj, pi);
                        let l2 = dot(d, d);
                        let t = if l2 > 0.0 { (dot(sub(p, pi), d) / l2).clamp(0.0, 1.0) } else { 0.0 };
                        let x = [pi[0] + t * d[0], pi[1] + t * d[1], pi[2] + t * d[2]];
                        let e = dot(sub(p, x), sub(p, x));
                        if e < best.0 {
                            best = (e, i, j, t);
                        }
                    }
                    let (_, i, j, t) = best;
                    let (pi, pj) = (s.p[i as usize], s.p[j as usize]);
                    let d = unit(sub(pj, pi));
                    // the curve's tangent at each end: across both faces' normals there, along the segment
                    let tangent = |v: u32| -> Option<[f64; 3]> {
                        let c = cross(normal_at(v, if v == i { j } else { i }, a)?, normal_at(v, if v == i { j } else { i }, b)?);
                        if len(c) < 0.17 {
                            return None;
                        }
                        let c = unit(c);
                        Some(if dot(c, d) < 0.0 { [-c[0], -c[1], -c[2]] } else { c })
                    };
                    let (ti, tj) = (tangent(i)?, tangent(j)?);
                    if ti == d && tj == d {
                        return None;
                    }
                    let (ui, uj) = (dot(sub(p, pi), ti), dot(sub(p, pj), tj));
                    let mut out = p;
                    for k in 0..3 {
                        let (ai, aj) = (pi[k] + ui * ti[k], pj[k] + uj * tj[k]);
                        out[k] = 0.5 * p[k] + 0.5 * ((1.0 - t) * ai + t * aj);
                    }
                    Some(out)
                })
            }
            _ => None,
        };
        let Some(q) = q else { continue };
        let e = len(sub(q, p));
        if e > 1e-9 * m.h && e < 0.25 * m.h {
            moves.push((v as u32, q));
        }
    }
    if moves.is_empty() {
        return 0;
    }
    let mut round: Vec<Vec<u32>> = vec![Vec::new(); n];
    for (k, t) in m.tets.iter().enumerate() {
        for &v in t {
            round[v as usize].push(k as u32);
        }
    }
    let mut done = 0;
    for (v, q) in moves {
        let keeps = round[v as usize].iter().all(|&k| {
            let t = m.tets[k as usize];
            let was = t.map(|i| m.nodes[i as usize]);
            let now = t.map(|i| if i == v { q } else { m.nodes[i as usize] });
            volume6(now[0], now[1], now[2], now[3]) > 0.0 && dihedrals(now).0 >= min_angle.min(dihedrals(was).0)
        });
        if keeps {
            m.nodes[v as usize] = q;
            done += 1;
        }
    }
    done
}

#[cfg(test)]
mod tests {
    use std::f64::consts::PI;

    #[test]
    fn angle_is_atan2_in_plain_arithmetic() {
        for i in 0..=3000 {
            let th = PI * i as f64 / 3000.0;
            for r in [1e-3, 1.0, 7.5e3] {
                let (s, c) = (r * th.sin(), r * th.cos());
                assert!((super::angle(s.abs(), c) - s.abs().atan2(c)).abs() < 1e-10, "{th}");
            }
        }
        assert_eq!(super::angle(0.0, 0.0), 0.0);
        assert_eq!(super::angle(0.0, 2.0), 0.0);
        assert_eq!(super::angle(0.0, -1.0), PI);
        assert_eq!(super::angle(3.0, 0.0), PI / 2.0);
    }
}
