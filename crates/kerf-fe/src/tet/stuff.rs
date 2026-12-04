//! Tetrahedra filling a part's surface: isosurface stuffing (Labelle and Shewchuk, "Isosurface Stuffing: Fast
//! Tetrahedral Meshes with Good Dihedral Angles", SIGGRAPH 2007) on a body-centred cubic lattice.
//!
//! The lattice is the corners of cubes of side h and the cubes' centres; its tetrahedra (each two corners and two
//! centres) are all alike, with dihedral angles of 60° and 90°. Each lattice point is inside the part or out; where an
//! edge's two ends differ, the surface cuts it at a point found on the part's triangles. A lattice point too near a cut
//! on one of its edges (closer than ALPHA_LONG of an edge between two corners or two centres, the long edges, or
//! ALPHA_SHORT of a corner-to-centre edge) moves onto that cut and lies on the surface from then on, and the cuts on its
//! other edges go. Then each lattice tetrahedron with a point inside is filled to the surface: whole, or the part of it
//! inside the cuts, in one to three tetrahedra. With the paper's ALPHA_LONG and ALPHA_SHORT ("safe", without ordered
//! moves) its tetrahedra have dihedral angles between 9.3° and 161.6°; a face whose corner is cut off becomes a
//! quadrilateral, split along the paper's diagonal where the cut edge is long and along the shorter diagonal where the
//! long edge is whole (the paper's parity rule there was not to hand), which the tests show keeps to the same bounds.
//!
//! The lattice sits a little off the part's round numbers (JITTER), so a flat face at x = 10 does not pass through a
//! row of its points; points near it still move onto it, so the mesh's faces lie on the part's own faces.

use super::fx::FxMap;

use super::surface::Surface;

pub const ALPHA_LONG: f64 = 0.24999;
pub const ALPHA_SHORT: f64 = 0.41189;
const JITTER: [f64; 3] = [0.013_71, 0.029_17, 0.037_93];

/// Tetrahedra (four node numbers each, positive volume) and their nodes.
pub struct TetMesh {
    pub nodes: Vec<[f64; 3]>,
    pub tets: Vec<[u32; 4]>,
    /// per node: the surface triangle it lies on, or NONE for a node inside the part
    pub tri: Vec<u32>,
    /// per tetrahedron: a whole lattice tetrahedron's orientation (0..12: the long corner edge's axis × 4 + which of the
    /// four round it), all of which are copies of 12 shapes, or SHAPED for one cut by the surface or with a moved point
    pub class: Vec<u8>,
    /// the lattice's spacing
    pub h: f64,
    /// lattice edges whose two ends were on opposite sides but along which no crossing was found (a gap in the surface)
    pub missed: usize,
}

pub const NONE: u32 = u32::MAX;
pub const SHAPED: u8 = 255;

struct Lattice {
    o: [f64; 3],
    h: f64,
    /// cubes along each axis (corners one more)
    n: [usize; 3],
    /// how many corners (the centres are numbered after them)
    nc: usize,
}

impl Lattice {
    #[inline]
    fn corner(&self, i: usize, j: usize, k: usize) -> u32 {
        (i + (self.n[0] + 1) * (j + (self.n[1] + 1) * k)) as u32
    }
    #[inline]
    fn centre(&self, i: usize, j: usize, k: usize) -> u32 {
        (self.nc + i + self.n[0] * (j + self.n[1] * k)) as u32
    }
    #[inline]
    fn is_corner(&self, v: u32) -> bool {
        (v as usize) < self.nc
    }
    /// (corner?, its indices)
    #[inline]
    fn ijk(&self, v: u32) -> (bool, [usize; 3]) {
        let v = v as usize;
        if v < self.nc {
            let (a, b) = (self.n[0] + 1, self.n[1] + 1);
            (true, [v % a, (v / a) % b, v / (a * b)])
        } else {
            let w = v - self.nc;
            let (a, b) = (self.n[0], self.n[1]);
            (false, [w % a, (w / a) % b, w / (a * b)])
        }
    }
    #[inline]
    fn pos(&self, v: u32) -> [f64; 3] {
        let (c, q) = self.ijk(v);
        let off = if c { 0.0 } else { 0.5 };
        [self.o[0] + (q[0] as f64 + off) * self.h, self.o[1] + (q[1] as f64 + off) * self.h, self.o[2] + (q[2] as f64 + off) * self.h]
    }
    /// The lattice points joined to v by an edge: 6 of its own kind along the axes, 8 of the other kind diagonally.
    fn neighbours(&self, v: u32, out: &mut Vec<u32>) {
        out.clear();
        let (c, q) = self.ijk(v);
        let lim = if c { [self.n[0] + 1, self.n[1] + 1, self.n[2] + 1] } else { self.n };
        for a in 0..3 {
            for s in [-1i64, 1] {
                let mut r = q;
                let x = q[a] as i64 + s;
                if x < 0 || x >= lim[a] as i64 {
                    continue;
                }
                r[a] = x as usize;
                out.push(if c { self.corner(r[0], r[1], r[2]) } else { self.centre(r[0], r[1], r[2]) });
            }
        }
        for d in 0..8usize {
            let off = [(d & 1) as i64, ((d >> 1) & 1) as i64, ((d >> 2) & 1) as i64];
            if c {
                // the centres of the 8 cubes round this corner
                let r = [q[0] as i64 - 1 + off[0], q[1] as i64 - 1 + off[1], q[2] as i64 - 1 + off[2]];
                if (0..3).all(|a| r[a] >= 0 && r[a] < self.n[a] as i64) {
                    out.push(self.centre(r[0] as usize, r[1] as usize, r[2] as usize));
                }
            } else {
                // the 8 corners of this cube
                out.push(self.corner(q[0] + off[0] as usize, q[1] + off[1] as usize, q[2] + off[2] as usize));
            }
        }
    }
}

#[inline]
fn key(a: u32, b: u32) -> u64 {
    let (a, b) = if a < b { (a, b) } else { (b, a) };
    ((a as u64) << 32) | b as u64
}
#[inline]
fn sub(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}
#[inline]
fn cross(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
}
#[inline]
fn dot(a: [f64; 3], b: [f64; 3]) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}
#[inline]
fn dist2(a: [f64; 3], b: [f64; 3]) -> f64 {
    let d = sub(a, b);
    dot(d, d)
}

/// Six times a tetrahedron's signed volume.
#[inline]
pub fn volume6(a: [f64; 3], b: [f64; 3], c: [f64; 3], d: [f64; 3]) -> f64 {
    dot(sub(b, a), cross(sub(c, a), sub(d, a)))
}

/// A tetrahedron's smallest and largest dihedral angles, in degrees.
pub fn dihedrals(p: [[f64; 3]; 4]) -> (f64, f64) {
    let mut lo: f64 = 180.0;
    let mut hi: f64 = 0.0;
    for (i, j, k, l) in [(0, 1, 2, 3), (0, 2, 1, 3), (0, 3, 1, 2), (1, 2, 0, 3), (1, 3, 0, 2), (2, 3, 0, 1)] {
        // the angle at edge ij between faces ijk and ijl
        let e = sub(p[j], p[i]);
        let n1 = cross(e, sub(p[k], p[i]));
        let n2 = cross(e, sub(p[l], p[i]));
        let c = dot(n1, n2) / (dot(n1, n1) * dot(n2, n2)).sqrt();
        let a = c.clamp(-1.0, 1.0).acos().to_degrees();
        lo = lo.min(a);
        hi = hi.max(a);
    }
    (lo, hi)
}

/// A point of the output: a lattice point (moved onto the surface or not) or a cut on an edge.
#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
enum Pt {
    V(u32),
    C(u32),
}

struct Cut {
    p: [f64; 3],
    tri: u32,
    alive: bool,
}

struct Stuffer<'a> {
    l: Lattice,
    s: &'a Surface,
    /// per lattice point: 1 inside, −1 outside, 0 on the surface (moved there)
    sign: Vec<i8>,
    /// lattice points moved onto the surface: where to, and onto which triangle
    moved: FxMap<u32, ([f64; 3], u32)>,
    cuts: Vec<Cut>,
    cut_of: FxMap<u64, u32>,
}

impl Stuffer<'_> {
    fn at(&self, p: Pt) -> [f64; 3] {
        match p {
            Pt::V(v) => match self.moved.get(&v) {
                Some(&(q, _)) => q,
                None => self.l.pos(v),
            },
            Pt::C(c) => self.cuts[c as usize].p,
        }
    }
    fn cut(&self, a: u32, b: u32) -> u32 {
        self.cut_of[&key(a, b)]
    }
    #[inline]
    fn long(&self, a: u32, b: u32) -> bool {
        self.l.is_corner(a) == self.l.is_corner(b)
    }

    /// The face (x, y, n) with n outside and x, y inside, its corner n cut off at cx (on xn) and cy (on yn): which
    /// diagonal splits the quadrilateral left, true for x–cy and false for y–cx. The paper's rule where the cut edge
    /// at x or y is long (the diagonal through its cut), the shorter diagonal where xy is long; the same from the
    /// tetrahedra on both sides of the face, so their tetrahedra meet face to face.
    fn diagonal(&self, x: u32, y: u32, n: u32, cx: u32, cy: u32) -> bool {
        if self.long(x, n) {
            return false;
        }
        if self.long(y, n) {
            return true;
        }
        let dx = dist2(self.l.pos(x), self.cuts[cy as usize].p);
        let dy = dist2(self.l.pos(y), self.cuts[cx as usize].p);
        if dx != dy {
            dx < dy
        } else {
            x < y
        }
    }

    fn worst(&self, t: &[[Pt; 4]]) -> f64 {
        t.iter().map(|q| dihedrals(q.map(|p| self.at(p))).0).fold(180.0, f64::min)
    }
}

/// A prism with triangles t and b (t[k] over b[k]) cut into three tetrahedra; diag[k] splits the side between corners
/// k and k + 1: true along t[k]–b[k+1], false along t[k+1]–b[k]. None where the sides' diagonals go round in a ring
/// (no three tetrahedra fit them).
fn prism(t: [Pt; 3], b: [Pt; 3], diag: [bool; 3]) -> Option<[[Pt; 4]; 3]> {
    for k in 0..3 {
        let (k1, k2) = ((k + 1) % 3, (k + 2) % 3);
        // the apex: a corner on two diagonals, cut off with the opposite triangle; the rest is a pyramid over side k1
        let (apex, first) = if diag[k] && !diag[k2] {
            (t[k], [t[k], b[0], b[1], b[2]])
        } else if !diag[k] && diag[k2] {
            (b[k], [b[k], t[0], t[1], t[2]])
        } else {
            continue;
        };
        return Some(if diag[k1] {
            [first, [apex, t[k1], t[k2], b[k2]], [apex, t[k1], b[k2], b[k1]]]
        } else {
            [first, [apex, t[k1], t[k2], b[k1]], [apex, t[k2], b[k2], b[k1]]]
        });
    }
    None
}

/// Tetrahedra filling the surface, on a lattice of spacing h.
pub fn stuff(s: &Surface, h: f64) -> TetMesh {
    stuff_in(s, h, s.lo, s.hi)
}

/// As stuff, with the lattice only over the box lo..hi (and a cell round it): where the part goes on past the box, the
/// mesh ends there in the lattice's own faces, so a region of the part can be meshed alone (a submodel).
pub fn stuff_in(s: &Surface, h: f64, lo: [f64; 3], hi: [f64; 3]) -> TetMesh {
    let mut o = [0.0; 3];
    let mut n = [0usize; 3];
    for a in 0..3 {
        let (l, u) = (lo[a].max(s.lo[a]), hi[a].min(s.hi[a]));
        o[a] = l - h * (1.0 - JITTER[a]);
        n[a] = ((u - o[a]) / h).ceil().max(1.0) as usize + 1;
    }
    let nc = (n[0] + 1) * (n[1] + 1) * (n[2] + 1);
    let l = Lattice { o, h, n, nc };
    let total = nc + n[0] * n[1] * n[2];

    // inside or out: crossings along lines of the lattice, each axis a vote
    let mut votes = vec![0u8; total];
    for a in 0..3 {
        let (u, v) = ((a + 1) % 3, (a + 2) % 3);
        for corners in [true, false] {
            let off = if corners { 0.0 } else { 0.5 };
            let cnt = if corners { [n[u] + 1, n[v] + 1, n[a] + 1] } else { [n[u], n[v], n[a]] };
            let (first, at) = s.line_crossings(a, [o[u] + off * h, o[v] + off * h], h, [cnt[0], cnt[1]]);
            for j in 0..cnt[1] {
                for i in 0..cnt[0] {
                    let line = i + cnt[0] * j;
                    let hits = &at[first[line] as usize..first[line + 1] as usize];
                    let mut m = 0;
                    for k in 0..cnt[2] {
                        let x = o[a] + (k as f64 + off) * h;
                        while m < hits.len() && hits[m] < x {
                            m += 1;
                        }
                        if m % 2 == 1 {
                            let mut q = [0usize; 3];
                            q[a] = k;
                            q[u] = i;
                            q[v] = j;
                            let id = if corners { l.corner(q[0], q[1], q[2]) } else { l.centre(q[0], q[1], q[2]) };
                            votes[id as usize] += 1;
                        }
                    }
                }
            }
        }
    }
    let sign: Vec<i8> = votes.iter().map(|&v| if v >= 2 { 1 } else { -1 }).collect();
    drop(votes);

    let mut st = Stuffer { l, s, sign, moved: FxMap::default(), cuts: Vec::new(), cut_of: FxMap::default() };

    // the cuts: where each edge from a point inside to one outside crosses the surface, nearest the inside end
    let mut nb = Vec::new();
    let mut hits = Vec::new();
    let mut missed = 0;
    for v in 0..total as u32 {
        if st.sign[v as usize] != 1 {
            continue;
        }
        st.l.neighbours(v, &mut nb);
        for &w in &nb {
            if st.sign[w as usize] != -1 {
                continue;
            }
            let (a, b) = (st.l.pos(v), st.l.pos(w));
            s.crossings(a, b, &mut hits);
            let (t, tri) = match hits.iter().min_by(|x, y| x.0.total_cmp(&y.0)) {
                Some(&(t, tri)) => (t, tri),
                None => {
                    missed += 1;
                    (0.5, NONE)
                }
            };
            let p = [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1]), a[2] + t * (b[2] - a[2])];
            st.cut_of.insert(key(v, w), st.cuts.len() as u32);
            st.cuts.push(Cut { p, tri, alive: true });
        }
    }

    // move each lattice point too near a cut on one of its edges onto the nearest such cut (in the points' order)
    let near = |long: bool| (if long { ALPHA_LONG } else { ALPHA_SHORT * 0.75f64.sqrt() } * h).powi(2);
    let mut ends: Vec<u32> = st.cut_of.keys().flat_map(|&k| [(k >> 32) as u32, k as u32]).collect();
    ends.sort_unstable();
    ends.dedup();
    for v in ends {
        if st.sign[v as usize] == 0 {
            continue;
        }
        st.l.neighbours(v, &mut nb);
        let pv = st.l.pos(v);
        let mut best: Option<(f64, u32)> = None;
        for &w in &nb {
            if let Some(&c) = st.cut_of.get(&key(v, w)) {
                let cut = &st.cuts[c as usize];
                if !cut.alive {
                    continue;
                }
                let d = dist2(cut.p, pv);
                if d < near(st.long(v, w)) && best.is_none_or(|(e, _)| d < e) {
                    best = Some((d, c));
                }
            }
        }
        if let Some((_, c)) = best {
            let (p, tri) = (st.cuts[c as usize].p, st.cuts[c as usize].tri);
            st.moved.insert(v, (p, tri));
            st.sign[v as usize] = 0;
            for &w in &nb {
                if let Some(&c) = st.cut_of.get(&key(v, w)) {
                    st.cuts[c as usize].alive = false;
                }
            }
        }
    }

    // fill each lattice tetrahedron that has a point inside
    let mut node_of: FxMap<Pt, u32> = FxMap::default();
    let mut mesh = TetMesh { nodes: Vec::new(), tets: Vec::new(), tri: Vec::new(), class: Vec::new(), h, missed };
    let mut emit = |st: &Stuffer, t: [Pt; 4], class: u8, mesh: &mut TetMesh| {
        let ids = t.map(|p| {
            *node_of.entry(p).or_insert_with(|| {
                mesh.nodes.push(st.at(p));
                mesh.tri.push(match p {
                    Pt::V(v) => st.moved.get(&v).map_or(NONE, |m| m.1),
                    Pt::C(c) => st.cuts[c as usize].tri,
                });
                mesh.nodes.len() as u32 - 1
            })
        });
        let q = ids.map(|i| mesh.nodes[i as usize]);
        mesh.tets.push(if volume6(q[0], q[1], q[2], q[3]) < 0.0 { [ids[0], ids[2], ids[1], ids[3]] } else { ids });
        mesh.class.push(class);
    };
    let l = &st.l;
    for k in 0..=n[2] {
        for j in 0..=n[1] {
            for i in 0..=n[0] {
                let c0 = l.corner(i, j, k);
                for a in 0..3 {
                    let (u, v) = ((a + 1) % 3, (a + 2) % 3);
                    let q = [i, j, k];
                    if q[a] + 1 > n[a] {
                        continue;
                    }
                    let mut q1 = q;
                    q1[a] += 1;
                    let c1 = l.corner(q1[0], q1[1], q1[2]);
                    // the four centres round the edge's middle, in turn round the axis
                    let mut ring = [0u32; 4];
                    let mut ok = true;
                    for (r, (du, dv)) in [(0i64, 0i64), (1, 0), (1, 1), (0, 1)].into_iter().enumerate() {
                        let mut c = [q[0] as i64, q[1] as i64, q[2] as i64];
                        c[u] += du - 1;
                        c[v] += dv - 1;
                        if (0..3).any(|x| c[x] < 0 || c[x] >= n[x] as i64) {
                            ok = false;
                            break;
                        }
                        ring[r] = l.centre(c[0] as usize, c[1] as usize, c[2] as usize);
                    }
                    if !ok {
                        continue;
                    }
                    for r in 0..4 {
                        let vs = [c0, c1, ring[r], ring[(r + 1) % 4]];
                        tetrahedron(&st, vs, (a * 4 + r) as u8, &mut |t, cl| emit(&st, t, cl, &mut mesh));
                    }
                }
            }
        }
    }
    mesh
}

/// The part of the lattice tetrahedron vs inside the surface, as tetrahedra handed to `out`.
fn tetrahedron(st: &Stuffer, vs: [u32; 4], class: u8, out: &mut dyn FnMut([Pt; 4], u8)) {
    let sg = vs.map(|v| st.sign[v as usize]);
    if !sg.contains(&1) {
        // nothing inside, unless all four points were moved onto the surface (from both sides of a thin wall, say):
        // then it is inside if its middle is
        if sg == [0; 4] {
            let p = vs.map(|v| st.at(Pt::V(v)));
            let mid = [0, 1, 2].map(|a| (p[0][a] + p[1][a] + p[2][a] + p[3][a]) / 4.0);
            if st.s.inside(mid) {
                out(vs.map(Pt::V), SHAPED);
            }
        }
        return;
    }
    let pos: Vec<u32> = (0..4).filter(|&i| sg[i] == 1).map(|i| vs[i]).collect();
    let neg: Vec<u32> = (0..4).filter(|&i| sg[i] == -1).map(|i| vs[i]).collect();
    let zero: Vec<u32> = (0..4).filter(|&i| sg[i] == 0).map(|i| vs[i]).collect();
    let v = Pt::V;
    let c = |a: u32, b: u32| Pt::C(st.cut(a, b));
    match (neg.len(), pos.len()) {
        (0, _) => {
            let moved = zero.iter().any(|z| st.moved.contains_key(z));
            out(vs.map(v), if moved { SHAPED } else { class });
        }
        (1, 3) => {
            let nn = neg[0];
            let t = [v(pos[0]), v(pos[1]), v(pos[2])];
            let cs = [st.cut(pos[0], nn), st.cut(pos[1], nn), st.cut(pos[2], nn)];
            let b = cs.map(Pt::C);
            let diag = [0, 1, 2].map(|k| st.diagonal(pos[k], pos[(k + 1) % 3], nn, cs[k], cs[(k + 1) % 3]));
            for q in prism(t, b, diag).expect("a corner's two long-edge sides share its cut") {
                out(q, SHAPED);
            }
        }
        (1, 2) => {
            // a pyramid: the point on the surface over the quadrilateral left of the face (pos, pos, neg)
            let nn = neg[0];
            let (k0, k1) = (st.cut(pos[0], nn), st.cut(pos[1], nn));
            let z = v(zero[0]);
            let (p0, p1) = (v(pos[0]), v(pos[1]));
            let (c0, c1) = (Pt::C(k0), Pt::C(k1));
            if st.diagonal(pos[0], pos[1], nn, k0, k1) {
                out([z, p0, p1, c1], SHAPED);
                out([z, p0, c1, c0], SHAPED);
            } else {
                out([z, p0, p1, c0], SHAPED);
                out([z, p1, c1, c0], SHAPED);
            }
        }
        (1, 1) => out([v(pos[0]), v(zero[0]), v(zero[1]), c(pos[0], neg[0])], SHAPED),
        (2, 2) => {
            let (p0, p1, n0, n1) = (pos[0], pos[1], neg[0], neg[1]);
            let (c00, c01, c10, c11) = (st.cut(p0, n0), st.cut(p0, n1), st.cut(p1, n0), st.cut(p1, n1));
            let t = [v(p0), Pt::C(c00), Pt::C(c01)];
            let b = [v(p1), Pt::C(c10), Pt::C(c11)];
            let d0 = st.diagonal(p0, p1, n0, c00, c10);
            let d2 = !st.diagonal(p0, p1, n1, c01, c11);
            // the side on the surface is free: whichever way fits, the better tetrahedra where both do
            let best = [true, false]
                .into_iter()
                .filter_map(|d1| prism(t, b, [d0, d1, d2]))
                .max_by(|x, y| st.worst(x).total_cmp(&st.worst(y)))
                .expect("one of the two ways fits");
            for q in best {
                out(q, SHAPED);
            }
        }
        (2, 1) => out([v(pos[0]), v(zero[0]), c(pos[0], neg[0]), c(pos[0], neg[1])], SHAPED),
        (3, 1) => out([v(pos[0]), c(pos[0], neg[0]), c(pos[0], neg[1]), c(pos[0], neg[2])], SHAPED),
        _ => {}
    }
}
