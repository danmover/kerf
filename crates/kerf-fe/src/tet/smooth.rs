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
use super::tet10::boundary;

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

/// The smooth surface's unit normal at p on surface triangle k (its corners' normals, `cn`, blended by where p is on it).
fn normal_on(p: [f64; 3], s: &Surface, k: u32, cn: &[[[f64; 3]; 3]]) -> [f64; 3] {
    let n = &cn[k as usize];
    if flat(n) {
        return n[0];
    }
    let q = s.t[k as usize].map(|i| s.p[i as usize]);
    let b = barycentric(p, q).map(|b| b.map(|x| x.max(0.0))).unwrap_or([1.0 / 3.0; 3]);
    let sum = (b[0] + b[1] + b[2]).max(1e-300);
    unit([0, 1, 2].map(|d| (b[0] * n[0][d] + b[1] * n[1][d] + b[2] * n[2][d]) / sum))
}

/// The mesh's boundary triangles, each turned to face out of the part (the faces of one tetrahedron), in a fixed order.
fn boundary_faces(m: &TetMesh) -> Vec<[u32; 3]> {
    boundary(&m.tets)
        .into_iter()
        .map(|kf| {
            let (t, f) = (m.tets[kf / 4], kf % 4);
            let [a, b, c] = [t[(f + 1) % 4], t[(f + 2) % 4], t[(f + 3) % 4]];
            let q = [a, b, c].map(|i| m.nodes[i as usize]);
            // out of the tetrahedron is away from the corner the face lacks
            if dot(cross(sub(q[1], q[0]), sub(q[2], q[0])), sub(q[0], m.nodes[t[f] as usize])) < 0.0 { [b, a, c] } else { [a, b, c] }
        })
        .collect()
}

/// How much the smooth surface a part's triangles stand for (corner normals `cn`, as round_off lays a mesh's boundary
/// on it) holds past the triangles themselves, mm³: over each triangle its face bulges out of it (into it where
/// hollow) by a third of its edges' (n_b − n_a)·(p_b − p_a)/8 on average, the volume secant takes a mesh out to.
pub fn bulge(s: &Surface, cn: &[[[f64; 3]; 3]]) -> f64 {
    s.t.iter()
        .zip(cn)
        .map(|(t, n)| {
            let q = t.map(|i| s.p[i as usize]);
            let area = 0.5 * len(cross(sub(q[1], q[0]), sub(q[2], q[0])));
            area * [(0, 1), (1, 2), (2, 0)].iter().map(|&(a, b)| dot(sub(n[b], n[a]), sub(q[b], q[a])) / 8.0).sum::<f64>() / 3.0
        })
        .sum()
}

/// Moves the boundary nodes on curved faces out of the smooth surface (into it on hollow ones) by as much as the
/// straight-sided elements between them cut inside it on average, so the mesh keeps the part's volume and the way it
/// is spread round its faces. Straight-sided elements' faces are chords of a curved face: a chord of length l cuts
/// κl²/8 inside it at its middle, and a flat triangle on a curved face lies a third of its three edges' such cuts
/// inside it on average (the mean of the quadratic between them). Each node moves along its face's normal by the
/// mean of that over the triangles round it, by area, which takes the whole surface out to the volume it stands for
/// (to the fourth power of the elements' turn): a round bar meshed with elements a quarter of its radius keeps its
/// area and its second moment within a few hundredths of a percent, where on the surface it keeps 1 % and 3 % less.
/// A node on an edge between two faces moves as both faces ask (the least squares of the two), one at a corner of
/// three or more stays, and so does one whose move would leave a tetrahedron round it inside out or flatter than
/// `min_angle` (or than it was). Returns how far each node moved (empty: none did), for what reads the part as drawn
/// (where two parts drawn touching on a round face meet: Joined::contacts).
pub fn secant(m: &mut TetMesh, s: &Surface, face: &[u32], fset: &[FaceSet], cn: &[[[f64; 3]; 3]], min_angle: f64) -> Vec<[f64; 3]> {
    let n = m.nodes.len();
    let count = |f: &FaceSet| f.iter().filter(|&&x| x != NONE).count();
    // the surface triangle of face f a node is on (its own, or the face's nearest)
    let tri_of = |v: u32, f: u32| -> Option<u32> {
        let t = m.tri[v as usize];
        if t != NONE && face[t as usize] == f {
            return Some(t);
        }
        s.closest(m.nodes[v as usize], &|k| face[k as usize] == f).map(|(k, _, _)| k)
    };
    // per corner of each boundary triangle on one face: that face, the triangle's mean cut times its area, its area
    // and the face's normal at the corner, listed per node (head, then each one's next)
    let mut asks: Vec<(u32, f64, f64, [f64; 3], u32)> = Vec::new();
    let mut head = vec![NONE; n];
    'faces: for f in boundary_faces(m) {
        // the face the triangle is on: the one all its corners are on
        let Some(&fc) = fset[f[0] as usize].iter().find(|&&x| x != NONE && fset[f[1] as usize].contains(&x) && fset[f[2] as usize].contains(&x)) else { continue };
        let q = f.map(|i| m.nodes[i as usize]);
        let area = 0.5 * len(cross(sub(q[1], q[0]), sub(q[2], q[0])));
        if area <= 0.0 {
            continue;
        }
        let mut nr = [[0.0; 3]; 3];
        for c in 0..3 {
            let Some(k) = tri_of(f[c], fc) else { continue 'faces };
            nr[c] = normal_on(q[c], s, k, cn);
        }
        // each edge's cut at its middle, (n_b − n_a)·(p_b − p_a)/8, and the triangle's mean, a third of their sum
        let cut = [(0, 1), (1, 2), (2, 0)].iter().map(|&(a, b)| dot(sub(nr[b], nr[a]), sub(q[b], q[a])) / 8.0).sum::<f64>() / 3.0;
        for c in 0..3 {
            asks.push((fc, area * cut, area, nr[c], head[f[c] as usize]));
            head[f[c] as usize] = (asks.len() - 1) as u32;
        }
    }
    // each node's move: along its face's normal by the mean cut round it (by area); on an edge, what both faces ask
    let mut moves: Vec<(u32, [f64; 3])> = Vec::new();
    for v in 0..n {
        // (a node on an edge moves only as both its faces ask, so it stays on both)
        let k = count(&fset[v]);
        if k == 0 || k > 2 {
            continue;
        }
        let mut per = [(NONE, 0.0, 0.0, [0.0; 3]); 2];
        let mut i = head[v];
        while i != NONE {
            let (fc, w, a, nv, next) = asks[i as usize];
            let Some(j) = per.iter().position(|p| p.0 == fc || p.0 == NONE) else { break };
            if per[j].0 == NONE {
                per[j] = (fc, 0.0, 0.0, nv);
            }
            per[j].1 += w;
            per[j].2 += a;
            i = next;
        }
        if per.iter().filter(|p| p.0 != NONE).count() != k {
            continue;
        }
        let d = if k == 1 {
            let (_, w, a, nv) = per[0];
            nv.map(|x| w / a * x)
        } else {
            // x = α·n1 + β·n2 with x·n1 = c1 and x·n2 = c2; faces meeting nearly flat ask the mean of the two
            let ((_, w1, a1, n1), (_, w2, a2, n2)) = (per[0], per[1]);
            let (c1, c2) = (w1 / a1, w2 / a2);
            let g = dot(n1, n2);
            if 1.0 - g * g < 1e-3 {
                let nm = unit([n1[0] + n2[0], n1[1] + n2[1], n1[2] + n2[2]]);
                nm.map(|x| 0.5 * (c1 + c2) * x)
            } else {
                let det = 1.0 - g * g;
                let (al, be) = ((c1 - g * c2) / det, (c2 - g * c1) / det);
                [0, 1, 2].map(|i| al * n1[i] + be * n2[i])
            }
        };
        let e = len(d);
        if e > 1e-9 * m.h && e < 0.25 * m.h {
            let p = m.nodes[v];
            moves.push((v as u32, [p[0] + d[0], p[1] + d[1], p[2] + d[2]]));
        }
    }
    if moves.is_empty() {
        return Vec::new();
    }
    let mut round: Vec<Vec<u32>> = vec![Vec::new(); n];
    for (k, t) in m.tets.iter().enumerate() {
        for &v in t {
            round[v as usize].push(k as u32);
        }
    }
    let mut done = vec![[0.0; 3]; n];
    for (v, q) in moves {
        let keeps = round[v as usize].iter().all(|&k| {
            let t = m.tets[k as usize];
            let was = t.map(|i| m.nodes[i as usize]);
            let now = t.map(|i| if i == v { q } else { m.nodes[i as usize] });
            volume6(now[0], now[1], now[2], now[3]) > 0.0 && dihedrals(now).0 >= min_angle.min(dihedrals(was).0)
        });
        if keeps {
            let p = m.nodes[v as usize];
            done[v as usize] = [q[0] - p[0], q[1] - p[1], q[2] - p[2]];
            m.nodes[v as usize] = q;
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
